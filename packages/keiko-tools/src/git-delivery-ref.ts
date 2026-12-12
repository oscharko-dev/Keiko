// eslint-disable-next-line no-control-regex -- reject NUL, the C0 control range, and DEL
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;

/** Validate a ref before it can become a CLI operand or provider input. */
export function gitDeliveryRefArgumentError(
  value: string,
  label: string,
  colonReason = "",
): string | undefined {
  if (value.length === 0) return `${label} must not be empty`;
  if (CONTROL_CHAR.test(value)) return `${label} must not contain control characters`;
  if (/\s/u.test(value)) return `${label} must not contain whitespace`;
  if (value.startsWith("-")) return `${label} must not start with "-" (flag-injection guard)`;
  if (value.includes(":")) return `${label} must not contain ":"${colonReason}`;
  return undefined;
}
