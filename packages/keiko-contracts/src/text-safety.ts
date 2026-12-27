// Shared text-safety primitive (Epic #177/#189 grounding hardening, GRD-001).
//
// Removes Unicode code points that are invisible or that can reorder a display surface's
// reading order ("Trojan-source" class) plus C0/C1/DEL control characters. Untrusted
// repository / document evidence flows into (a) the LLM prompt — where reordered or hidden
// instructions can subvert the answer — and (b) the browser-rendered answer/citation wire —
// where React escapes HTML but NOT bidi reordering. Stripping at the surface chokepoints
// (excerpt → prompt/wire) neutralises both without touching persisted offsets.
//
// Whitespace policy: TAB (U+0009), LF (U+000A), and CR (U+000D) are preserved so legitimate
// formatting of evidence survives; every other control code point is removed.
//
// This lives in keiko-contracts (the base layer) so both keiko-local-knowledge and
// keiko-server can compose it; it mirrors the QI-domain `stripUnsafeFormatChars` without
// creating a dependency on the QI package.

const POSIX_ABSOLUTE_PATH_PATTERN =
  /(^|[^A-Za-z0-9._~:/-])\/(?!\/)(?=[^\n\r"'`<>]*\/)[^\n\r"'`<>]+/gu;
const WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN =
  /(^|[^A-Za-z0-9._~:/-])[A-Za-z]:[\\/](?=[^\n\r"'`<>]*[\\/])[^\n\r"'`<>]+/gu;
const WINDOWS_UNC_ABSOLUTE_PATH_PATTERN =
  /(^|[^A-Za-z0-9._~:/-])(?:\\\\|\/\/)(?=[^\n\r"'`<>]*[\\/])[^\n\r"'`<>]+/gu;
const CHAT_ROLE_MARKERS = ["user", "assistant", "system"] as const;

// True for an invisible / text-reordering code point: bidi override/embedding/isolate,
// zero-width joiners, BOM, LRM/RLM, the Arabic letter mark, and the U+2060..U+206F block
// (word joiner, invisible math operators, and the deprecated format characters). The last
// range makes this canonical stripper a true superset of the keiko-tools git-ref sanitizer
// (GEN-DUP-NEAR-003 case B); it is additive — it can only remove more. Numeric scan keeps the
// set auditable and avoids embedding invisible literals in the source.
// Exported so no consumer needs a private copy: two had already drifted from this canonical set
// (the QI source-envelope guard was missing the whole U+2060-U+206F block, and the QI branded-id
// validator had no bidi check at all). One definition, one behaviour.
export function containsBidiOrZeroWidth(value: string): boolean {
  for (const ch of value) {
    if (isBidiOrZeroWidthCodePoint(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

function isBidiOrZeroWidthCodePoint(cp: number): boolean {
  return (
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

// The raw C0/DEL/C1 control range (0x00–0x1F, 0x7F–0x9F), no exception.
function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

/**
 * True if `value` contains any C0/DEL/C1 control code point, INCLUDING TAB/LF/CR. Unlike
 * `stripUnsafeFormatChars` (which preserves TAB/LF/CR for legitimate multi-line text content),
 * this is the check for values that must be a single token — branded identifiers, keys, short
 * path-like segments — where an embedded newline or tab is itself the defect: it can smuggle a
 * forged extra record into a line-oriented export, or make two ids that render differently
 * compare equal once something downstream normalises whitespace.
 */
export function hasControlCharacter(value: string): boolean {
  for (const ch of value) {
    if (isControlCodePoint(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

// Every class stripUnsafeFormatChars removes, as one native pattern: the bidi/zero-width/BOM/format
// overrides of isBidiOrZeroWidthCodePoint, the C0/DEL/C1 controls except TAB/LF/CR, and the U+2028/
// U+2029 separators. Native, because this runs over whole patches of several MiB: a JavaScript loop
// over their code points holds the event loop. The test compares it with the list, code point by
// code point.
const UNSAFE_FORMAT_PATTERN =
  // eslint-disable-next-line no-control-regex -- the control characters are what is removed
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu;

/**
 * Remove Unicode bidi/zero-width/BOM/format spoofing code points, the U+2028/U+2029 line and
 * paragraph separators, and C0/C1/DEL control characters from `value`, preserving TAB/LF/CR.
 * Pure; returns the input unchanged (a no-op, byte-identical) when it contains no unsafe code
 * points.
 */
export function stripUnsafeFormatChars(value: string): string {
  return value.replace(UNSAFE_FORMAT_PATTERN, "");
}

/**
 * Redact filesystem-looking absolute paths, including paths whose directory names contain spaces.
 * This intentionally favours over-redaction after an absolute path over leaking a private path tail.
 */
export function redactAbsolutePaths(value: string): string {
  return value
    .replace(POSIX_ABSOLUTE_PATH_PATTERN, (_match, prefix: string) => `${prefix}[REDACTED_PATH]`)
    .replace(
      WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN,
      (_match, prefix: string) => `${prefix}[REDACTED_PATH]`,
    )
    .replace(
      WINDOWS_UNC_ABSOLUTE_PATH_PATTERN,
      (_match, prefix: string) => `${prefix}[REDACTED_PATH]`,
    );
}

export function containsAbsolutePath(value: string): boolean {
  return redactAbsolutePaths(value) !== value;
}

/**
 * A local absolute path on either supported host: POSIX-rooted or a Windows drive path. UNC shares,
 * POSIX `//` roots and Windows device namespaces (`\\?\`, `\\.\`) remain refused, including
 * any mix of two leading separators (`/\host\share`), which Windows normalizes to a share.
 */
export function isLocalAbsolutePath(value: string): boolean {
  return (value.startsWith("/") && !/^[\\/]{2}/u.test(value)) || /^[A-Za-z]:[\\/]/u.test(value);
}

export function containsPseudoRoleMarker(value: string): boolean {
  let lineStart = 0;
  for (let cursor = 0; cursor <= value.length; cursor += 1) {
    if (!isPseudoRoleLineEnd(value, cursor)) continue;
    if (lineContainsPseudoRoleMarker(value, lineStart, cursor)) return true;
    if (isCrLfAt(value, cursor)) cursor += 1;
    lineStart = cursor + 1;
  }
  return false;
}

function isPseudoRoleLineEnd(value: string, cursor: number): boolean {
  if (cursor === value.length) return true;
  const current = value[cursor];
  return current === "\n" || current === "\r";
}

function isCrLfAt(value: string, cursor: number): boolean {
  return cursor + 1 < value.length && value[cursor] === "\r" && value[cursor + 1] === "\n";
}

function lineContainsPseudoRoleMarker(value: string, start: number, end: number): boolean {
  let cursor = skipInlineWhitespace(value, start, end);
  if (hasDirectRoleMarker(value, cursor, end)) return true;
  if (!startsWithAsciiInsensitive(value, cursor, end, "role")) return false;

  cursor = skipInlineWhitespace(value, cursor + "role".length, end);
  if (cursor >= end || value[cursor] !== ":") return false;
  cursor = skipInlineWhitespace(value, cursor + 1, end);

  return CHAT_ROLE_MARKERS.some(
    (role) =>
      startsWithAsciiInsensitive(value, cursor, end, role) &&
      hasAsciiWordBoundary(value, cursor + role.length, end),
  );
}

function hasDirectRoleMarker(value: string, start: number, end: number): boolean {
  return CHAT_ROLE_MARKERS.some((role) => {
    if (!startsWithAsciiInsensitive(value, start, end, role)) return false;
    const cursor = skipInlineWhitespace(value, start + role.length, end);
    return cursor < end && value[cursor] === ":";
  });
}

function skipInlineWhitespace(value: string, start: number, end: number): number {
  let cursor = start;
  while (cursor < end) {
    const ch = value[cursor];
    if (ch !== " " && ch !== "\t" && ch !== "\f" && ch !== "\v") break;
    cursor += 1;
  }
  return cursor;
}

function startsWithAsciiInsensitive(
  value: string,
  start: number,
  end: number,
  prefix: string,
): boolean {
  if (start + prefix.length > end) return false;
  return value.slice(start, start + prefix.length).toLowerCase() === prefix;
}

function hasAsciiWordBoundary(value: string, cursor: number, end: number): boolean {
  if (cursor >= end) return true;
  const code = value.codePointAt(cursor) ?? 0;
  return (
    !(code >= 48 && code <= 57) &&
    !(code >= 65 && code <= 90) &&
    code !== 95 &&
    !(code >= 97 && code <= 122)
  );
}

// The ending that says what a file is; a document sent as its text has more than one
// (`report.docx.txt`).
const FILE_NAME_ENDING = /(?:\.[\p{L}\p{N}_-]{1,12}){1,3}$/u;

/**
 * `name` within `maxChars` UTF-16 units. A longer name is cut before its ending and marked with an
 * ellipsis, so it still says what kind of file it is; no character is split. Pure.
 */
export function boundedFileName(name: string, maxChars: number): string {
  if (name.length <= maxChars) return name;
  const ending = FILE_NAME_ENDING.exec(name)?.[0] ?? "";
  const kept = ending.length + 1 < maxChars ? `…${ending}` : "…";
  let start = "";
  for (const character of name) {
    if (start.length + character.length + kept.length > maxChars) break;
    start += character;
  }
  return start + kept;
}
