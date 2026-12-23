import type { z } from "zod";
import { readCapped } from "../adapters/capped-body";
import { PAGE_LIMIT } from "../constants";
import { AppError } from "../errors";

/** For the whole body: one that trickles in would hold a connection, and a stopping server, for ever. */
const BODY_TIMEOUT_MS = 60_000;
/** Far more than any call needs. Parsing and checking millions of tiny ones costs a hundred times the memory of the body. */
const MAX_JSON_PARTS = 200_000;
const MAX_CURSOR_LENGTH = 16_384;

const refuse = (param: string | undefined, detail: string) =>
  new AppError("invalid_request", { param, detail });

/** The first problem, by the field it is in. Never the value. */
export function parsed<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  name?: string,
): z.infer<Schema> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  const isUnknownField = issue?.code === "unrecognized_keys";
  const field = isUnknownField ? issue.keys[0] : undefined;
  const path = [...(issue?.path ?? []), field].filter(
    (part) => part !== undefined,
  );
  const param = path.length > 0 ? path.join(".") : name;
  if (isUnknownField) {
    throw refuse(param, `\`${param}\` is not a field this server takes.`);
  }
  const where = param === undefined ? "The body" : `\`${param}\``;
  throw refuse(param, `${where} is not valid: ${issue?.message}`);
}

async function bytesOf(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new AppError("request_too_large");
  const deadline = AbortSignal.timeout(BODY_TIMEOUT_MS);
  const bytes = await readCapped(request, maxBytes, deadline).catch((cause) => {
    throw deadline.aborted ? new AppError("request_timeout") : cause;
  });
  if (bytes === null) throw new AppError("request_too_large");
  return bytes;
}

const [QUOTE, BACKSLASH, ...PART_STARTS] = Buffer.from('"\\,[{');

/** Whether the JSON holds more members, items and brackets than allowed, read without building any of it. */
function hasTooManyParts(json: Uint8Array): boolean {
  let parts = 0;
  let isInString = false;
  for (let index = 0; index < json.length; index += 1) {
    const byte = json[index];
    if (byte === QUOTE) isInString = !isInString;
    else if (isInString && byte === BACKSLASH) index += 1;
    else if (!isInString && PART_STARTS.includes(byte ?? 0)) parts += 1;
    if (parts > MAX_JSON_PARTS) return true;
  }
  return false;
}

/** An empty body reads as `{}`, for calls whose fields are all optional. */
export async function jsonBody<Schema extends z.ZodType>(
  request: Request,
  schema: Schema,
  maxBytes: number,
): Promise<z.infer<Schema>> {
  const bytes = await bytesOf(request, maxBytes);
  if (hasTooManyParts(bytes)) {
    throw refuse(undefined, `The body has over ${MAX_JSON_PARTS} parts.`);
  }
  const text = new TextDecoder().decode(bytes);
  let value: unknown;
  try {
    value = text === "" ? {} : JSON.parse(text);
  } catch {
    throw refuse(undefined, "The body must be JSON.");
  }
  return parsed(schema, value);
}

export function limitOf(query: URLSearchParams): number {
  const limit = Number(query.get("limit") ?? PAGE_LIMIT.default);
  if (Number.isInteger(limit) && limit >= 1 && limit <= PAGE_LIMIT.maximum) {
    return limit;
  }
  throw refuse("limit", `\`limit\` is 1 to ${PAGE_LIMIT.maximum}.`);
}

/** What the last page ended with; `isPosition` says whether this list could have given it. */
export function afterOf(
  query: URLSearchParams,
  isPosition: (after: string) => boolean,
): string | null {
  const cursor = query.get("cursor");
  if (cursor === null) return null;
  const after = Buffer.from(cursor, "base64url").toString("utf8");
  if (cursor.length <= MAX_CURSOR_LENGTH && isPosition(after)) return after;
  throw refuse("cursor", "`cursor` is not one this server gave.");
}

export const pageOf = (
  query: URLSearchParams,
  isPosition: (after: string) => boolean,
) => ({ limit: limitOf(query), after: afterOf(query, isPosition) });

export const cursorOf = (last: string): string =>
  Buffer.from(last).toString("base64url");
