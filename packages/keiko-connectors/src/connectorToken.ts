export const CONNECTOR_TOKEN_MIN_CHARS = 8;
export const CONNECTOR_TOKEN_MAX_CHARS = 1024;
const PRINTABLE_TOKEN = /^[\x21-\x7E]+$/u;

/** Credentials used in Authorization headers cannot contain whitespace or control characters. */
export function isSafeConnectorToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= CONNECTOR_TOKEN_MIN_CHARS &&
    value.length <= CONNECTOR_TOKEN_MAX_CHARS &&
    PRINTABLE_TOKEN.test(value)
  );
}
