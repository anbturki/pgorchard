import type { Warning } from "../../../client/src/types";
import { AppError } from "../errors";

const MAX_TOLD = 10;

/** For something that cannot be undone: the caller repeats the name of what it is done to. */
export function requireConfirmation(
  confirm: string | null,
  name: string,
  effect: string,
): void {
  if (confirm === name) return;
  throw new AppError("confirmation_required", {
    param: "confirm",
    detail: `This ${effect}. Send \`confirm\` with the value \`${name}\`.`,
  });
}

export function requireAgreement(
  confirm: boolean | undefined,
  warnings: readonly Warning[],
): void {
  if (warnings.length === 0 || confirm === true) return;
  const told = warnings.slice(0, MAX_TOLD).map(({ detail }) => detail);
  throw new AppError("confirmation_required", {
    param: "confirm",
    detail: `${told.join(" ")} Send \`confirm: true\` to go on.`,
  });
}
