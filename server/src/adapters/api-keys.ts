import { createHash, timingSafeEqual } from "node:crypto";

export const ACCESS = ["read", "admin"] as const;
export type Access = (typeof ACCESS)[number];

const hashOf = (key: string): Uint8Array =>
  createHash("sha256").update(key).digest();

/** What a key may do, or `null` for one that is not known. */
export function createKeyCheck(adminKey: string, readKey: string | undefined) {
  const admin = hashOf(adminKey);
  const read = readKey === undefined ? null : hashOf(readKey);
  return (key: string): Access | null => {
    const hash = hashOf(key);
    if (timingSafeEqual(hash, admin)) return "admin";
    if (read !== null && timingSafeEqual(hash, read)) return "read";
    return null;
  };
}
