import { lookup } from "node:dns/promises";
import { isPublicAddress } from "fetchwarden";
import { AppError } from "../errors";
import { bareHost } from "./postgres-endpoint";

/**
 * The one address to dial for a host someone else chose. The name is looked
 * up here once and the address handed on, so it cannot answer differently
 * when it is dialled. A name with any private address is refused.
 */
export async function importAddress(
  host: string,
  port: number,
  privateHosts: readonly string[],
): Promise<string> {
  const addresses = await lookup(bareHost(host), {
    all: true,
    verbatim: true,
  }).catch(() => []);
  const [first] = addresses;
  if (first === undefined) {
    throw new AppError("import_address_refused", {
      param: "source_url",
      detail: "The source's host name has no address.",
    });
  }
  const isAllowed =
    privateHosts.includes(`${host}:${port}`) ||
    addresses.every(({ address }) => isPublicAddress(address));
  if (!isAllowed) {
    throw new AppError("import_address_refused", { param: "source_url" });
  }
  return first.address;
}
