import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { redactContent } from "@oscharko-dev/keiko-security";

/**
 * The text of one shown change, line by line. A person approves what these lines say, so every rule
 * here keeps the lines, their order and their signs: a credential loses its characters and nothing
 * beside it, and a character that cannot be seen is written out instead of dropped.
 */
export interface NativeEditLine {
  /** The sign of a changed or an unchanged line, `@` for a hunk header, `\` for a note. */
  readonly sign: "+" | "-" | " " | "@" | "\\";
  /** The line without its sign; a header and a note keep their whole text. */
  readonly content: string;
}

export interface NativeEditHunk {
  /** 1-based first line of the old side; the line before the hunk when it has no old line. */
  readonly oldStart: number;
  readonly lines: readonly NativeEditLine[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** `undefined` when the text is not what its own headers say: such a change cannot be judged. */
export function parseNativeEditHunks(text: string): readonly NativeEditHunk[] | undefined {
  if (text === "") return [];
  if (!text.endsWith("\n")) return undefined;
  const rows = text.slice(0, -1).split("\n");
  const hunks: NativeEditHunk[] = [];
  let at = 0;
  while (at < rows.length) {
    const hunk = parseHunk(rows, at);
    if (hunk === undefined) return undefined;
    hunks.push(hunk);
    at += hunk.lines.length;
  }
  return hunks;
}

function parseHunk(rows: readonly string[], start: number): NativeEditHunk | undefined {
  const header = rows[start] ?? "";
  const match = HUNK_HEADER.exec(header);
  if (match === null) return undefined;
  const body = hunkBody(rows, start + 1, Number(match[2] ?? 1), Number(match[4] ?? 1));
  if (body === undefined) return undefined;
  return { oldStart: Number(match[1]), lines: [{ sign: "@", content: header }, ...body] };
}

/** Exactly the lines the header counts, with the notes between and right behind them. */
function hunkBody(
  rows: readonly string[],
  start: number,
  oldLines: number,
  newLines: number,
): readonly NativeEditLine[] | undefined {
  const lines: NativeEditLine[] = [];
  // An unchanged line counts on both sides, a changed one on its own.
  let open = oldLines + newLines;
  let ahead = newLines - oldLines;
  for (let at = start; at < rows.length; at += 1) {
    const line = parseLine(rows[at] ?? "");
    if (open === 0 && line?.sign !== "\\") break;
    if (line === undefined) return undefined;
    const weight = SIGN_WEIGHTS[line.sign];
    open -= weight.added + weight.removed;
    ahead -= weight.added - weight.removed;
    lines.push(line);
  }
  return open === 0 && ahead === 0 ? lines : undefined;
}

const SIGN_WEIGHTS: Readonly<
  Record<NativeEditLine["sign"], { readonly added: number; readonly removed: number }>
> = {
  "+": { added: 1, removed: 0 },
  "-": { added: 0, removed: 1 },
  " ": { added: 1, removed: 1 },
  "@": { added: 0, removed: 0 },
  "\\": { added: 0, removed: 0 },
};

function parseLine(row: string): NativeEditLine | undefined {
  const sign = row.charAt(0);
  if (sign === "\\") return { sign, content: row };
  if (sign === "+" || sign === "-" || sign === " ") return { sign, content: row.slice(1) };
  return undefined;
}

/** The shown text of the hunks, and whether a credential in it was masked. */
export function projectNativeEditHunks(hunks: readonly NativeEditHunk[]): {
  readonly text: string;
  readonly masked: boolean;
} {
  const lines = hunks.flatMap((hunk) => hunk.lines);
  const contents = maskedContents(lines);
  const everyReturn = !keepsWindowsLineEndings(lines);
  const text = lines.map(({ sign }, index) => {
    const lineEnd = lines[index + 1]?.sign !== "\\";
    const show = lineEnd && !everyReturn ? lineKeepingReturn : visibleFormatChars;
    const shown = show(contents[index] ?? "");
    return sign === "@" || sign === "\\" ? shown : sign + shown;
  });
  return {
    text: text.length === 0 ? "" : `${text.join("\n")}\n`,
    masked: lines.some((line, index) => line.content !== contents[index]),
  };
}

// ─── Credentials ────────────────────────────────────────────────────────────────────────────────

const KEY_MARKER = /(-----(?:BEGIN|END) (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----)/iu;
/** One character of key material; the `\n` of a string literal belongs to it. */
const KEY_CHAR = /[A-Za-z0-9+/=\\]/u;
const KEY_RUN_MIN = 40;
/** The short last line of a key body, always directly before the END marker. */
const KEY_TAIL = /^[\s"']*[A-Za-z0-9+/]{1,39}={0,2}(?:\\[nr]){0,4}[\s"',+]*$/u;

function maskedContents(lines: readonly NativeEditLine[]): readonly string[] {
  const contents = lines.map((line) => line.content);
  const joined = contents.join("\n");
  if (floor(joined) === joined) return contents;
  const inKey = keyLines(contents);
  return contents.map((content, index) => maskedContent(content, inKey.has(index)));
}

function floor(text: string): string {
  return redactContent(text, "preserve", [], { preserveSourceLineBreaks: true });
}

/**
 * The lines that carry a private key's body. A marker alone hides nothing: only a line of key
 * material next to it does, so ordinary code after a stray marker stays readable.
 */
function keyLines(contents: readonly string[]): ReadonlySet<number> {
  const markers = contents.flatMap((content, index) => (KEY_MARKER.test(content) ? [index] : []));
  return new Set(
    markers.flatMap((marker) => [
      marker,
      ...keyBody(contents, marker, 1),
      ...keyBody(contents, marker, -1),
    ]),
  );
}

/** The lines of key material next to a marker, read downwards (`1`) or upwards (`-1`) from it. */
function keyBody(contents: readonly string[], marker: number, step: 1 | -1): readonly number[] {
  const found: number[] = [];
  let at = marker + step;
  if (step === -1 && endsKeyBody(contents, at)) {
    found.push(at);
    at -= 1;
  }
  for (; hasKeyRun(contents[at] ?? ""); at += step) found.push(at);
  return found;
}

function endsKeyBody(contents: readonly string[], at: number): boolean {
  return KEY_TAIL.test(contents[at] ?? "") && hasKeyRun(contents[at - 1] ?? "");
}

function hasKeyRun(content: string): boolean {
  return withoutKeyRuns(content) !== content;
}

/** A scan instead of one greedy pattern: a single line may be as long as the largest change. */
function withoutKeyRuns(text: string): string {
  let out = "";
  let from = 0;
  for (let at = 0; at <= text.length; at += 1) {
    if (at < text.length && KEY_CHAR.test(text.charAt(at))) continue;
    const run = text.slice(from, at);
    out += (isKeyMaterial(run) ? HIDDEN : run) + text.charAt(at);
    from = at + 1;
  }
  return out;
}

/** Key material mixes all of its alphabet; a long path or an identifier does not. */
function isKeyMaterial(run: string): boolean {
  if (run.length < KEY_RUN_MIN) return false;
  const slashes = run.split("/").length - 1;
  return /[a-z]/u.test(run) && /[A-Z]/u.test(run) && /\d/u.test(run) && slashes * 10 < run.length;
}

function maskedContent(content: string, inKey: boolean): string {
  return content
    .split(KEY_MARKER)
    .map((piece, index) => {
      if (index % 2 === 1) return piece;
      return maskedShapes(inKey ? withoutKeyMaterial(piece) : piece);
    })
    .join("");
}

function withoutKeyMaterial(piece: string): string {
  const masked = withoutKeyRuns(piece);
  return masked === piece && KEY_TAIL.test(piece)
    ? piece.replace(/[A-Za-z0-9+/]+={0,2}/u, HIDDEN)
    : masked;
}

const HIDDEN = "[REDACTED]";

/** The credential floor for one piece of a line; code inside a masked value stays readable. */
function maskedShapes(piece: string): string {
  const masked = floor(piece);
  if (masked === piece) return piece;
  const kept = masked.split(HIDDEN);
  let out = kept[0] ?? "";
  let from = out.length;
  for (const next of kept.slice(1)) {
    const end = next === "" ? piece.length : piece.indexOf(next, from);
    // The floor changed more than it hid; its own result is then the only safe one.
    if (end === -1) return masked;
    out += HIDDEN + codeIn(piece.slice(from, end)) + next;
    from = end + next.length;
  }
  return out;
}

/**
 * What can run code ends the hidden part: a call, a command separator, a redirection, `${…}`,
 * `#{…}`, `$(…)`, `{{…}}` and backticks. A credential that contains such a character shows its rest;
 * the other way round a credential could carry a command past the person who approves the line.
 */
const CODE_START = /[;|&<>()`]|[$#]\{|\{\{/u;

function codeIn(hidden: string): string {
  const start = CODE_START.exec(hidden)?.index;
  return start === undefined ? "" : hidden.slice(start);
}

// ─── Characters nobody can see ──────────────────────────────────────────────────────────────────

/**
 * Characters no font draws (ignorable ones, every format character, the empty braille cell), and
 * every space except the ordinary one, which a program tells apart and a person does not.
 */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]|(?! )\p{Zs}/u;
const EMOJI_FORM = "\uFE0F";
const KEYCAP = "\u20E3";

/**
 * Characters that are invisible or reorder the line they stand in, written out as their code point,
 * so a reviewer sees that they are there; dropping them would hide a part of the change.
 */
export function visibleFormatChars(text: string): string {
  if (stripUnsafeFormatChars(text) === text && !UNSEEN.test(text) && !text.includes("\r"))
    return text;
  const chars = Array.from(text);
  return chars
    .map((char, at) =>
      isUnseen(char, chars[at - 1] ?? "", chars[at + 1] ?? "") ? codePoint(char) : char,
    )
    .join("");
}

/** An emoji or a keycap asks for its coloured form with U+FE0F; that is no hidden character. */
function asksForEmoji(before: string, after: string): boolean {
  return /\p{Extended_Pictographic}/u.test(before) || (/[\d#*]/u.test(before) && after === KEYCAP);
}

function isUnseen(char: string, before: string, after: string): boolean {
  if (char === EMOJI_FORM && asksForEmoji(before, after)) return false;
  return char === "\r" || stripUnsafeFormatChars(char) !== char || UNSEEN.test(char);
}

export function codePoint(char: string): string {
  return `‹U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}›`;
}

/** The carriage return of a Windows line ending is only news where the line endings differ. */
function lineKeepingReturn(content: string): string {
  return content.endsWith("\r")
    ? `${visibleFormatChars(content.slice(0, -1))}\r`
    : visibleFormatChars(content);
}

/**
 * Every shown line ends the Windows way, and the file already had such a line: a new file, an empty
 * one or a single line without its end has no line ending yet, so the one it would get is news.
 */
function keepsWindowsLineEndings(lines: readonly NativeEditLine[]): boolean {
  const ended = lines.filter(
    ({ sign }, index) => sign !== "@" && sign !== "\\" && lines[index + 1]?.sign !== "\\",
  );
  return (
    ended.some(({ sign }) => sign !== "+") && ended.every(({ content }) => content.endsWith("\r"))
  );
}
