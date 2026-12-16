// Shape checks shared by Keiko's signed trust documents (portable release trust, OpenCode runtime
// approval): a plain object with exactly the expected keys, a canonical ISO instant and one
// canonical base64 Ed25519 signature. Each parser keeps its own field rules on top of these.

const BASE64_ED25519_SIGNATURE = /^[A-Za-z0-9+/]{86}==$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the object has exactly these keys, in any order. */
export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort((left, right) => left.localeCompare(right, "en-US"));
  const expected = [...keys].sort((left, right) => left.localeCompare(right, "en-US"));
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/** A valid instant written exactly as `Date.prototype.toISOString` writes it. */
export function isCanonicalInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const instant = new Date(value);
  return Number.isFinite(instant.valueOf()) && instant.toISOString() === value;
}

/** One Ed25519 signature in canonical base64 (64 bytes, padded, no other spelling). */
export function isCanonicalSignature(value: unknown): value is string {
  if (typeof value !== "string" || !BASE64_ED25519_SIGNATURE.test(value)) return false;
  return Buffer.from(value, "base64").toString("base64") === value;
}
