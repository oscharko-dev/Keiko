/**
 * True when SBPL reads `JSON.stringify(value)` back as `value` (#4673 L-4). SBPL takes the `\"` and
 * `\\` escapes, but not the `\uXXXX` or `\n` forms that a control character or an unpaired
 * surrogate becomes, so those would reach the kernel as a different path than the rule names.
 */
export function isSbplSafe(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

/** A path or pattern as an SBPL string literal; a value SBPL would misread is refused. */
export function sbplString(value: string): string {
  if (!isSbplSafe(value)) throw new TypeError("seatbelt-path-invalid");
  return JSON.stringify(value);
}
