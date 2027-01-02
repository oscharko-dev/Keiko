import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";

import {
  OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS,
  OPENCODE_NATIVE_POLICY_MAX_RESOURCES,
} from "./opencodeNativePolicyPlugin.js";

export type ShellLineUnread = "not-seen" | "ambiguous" | "unshowable" | "too-long" | "part-missing";

/**
 * What one shell call runs. The runtime's permission question names only the simple commands it
 * found in the line: assignments, declarations and the structure around them are missing. So a
 * person is shown, and the policy judges, the whole line the call was made with (ADR-0124 D2).
 */
export interface NativeShellCommand {
  /** The whole line, cut at line breaks into pieces that fit the review. */
  readonly resources: readonly string[];
  /** The parts the runtime reported; every one of them is judged as well. */
  readonly reportedCommands: readonly string[];
  /** Set when the whole line is not known, so nobody can be shown what would run. */
  readonly shellLineUnread?: ShellLineUnread;
}

/** The pieces of a line, each within one review resource; joined by "\n" they are the line. */
function piecesOf(line: string): readonly string[] | undefined {
  const pieces: string[] = [];
  let current: string | undefined;
  for (const row of line.split("\n")) {
    if (row.length > OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS) return undefined;
    const joined: string = current === undefined ? row : `${current}\n${row}`;
    if (joined.length <= OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS) {
      current = joined;
      continue;
    }
    if (current !== undefined) pieces.push(current);
    current = row;
  }
  if (current !== undefined) pieces.push(current);
  return pieces.length <= OPENCODE_NATIVE_POLICY_MAX_RESOURCES ? pieces : undefined;
}

// Joiners, fillers, selectors and tags render as nothing; the shared list does not hold them.
const INVISIBLE =
  /\u00ad|\u034f|\u115f|\u1160|\u180e|\u2800|\u3164|\uffa0|[\ufe00-\ufe0d]|[\u{e0000}-\u{e007f}]|[\u{e0100}-\u{e01ef}]/u;
// An emoji selector is part of the emoji or keycap it follows, and hides nothing there.
const EMOJI_SELECTOR = /(?<=[\p{Extended_Pictographic}0-9#*])[\ufe0e\ufe0f]/gu;
const STRAY_SELECTOR = /[\ufe0e\ufe0f]/u;
// A carriage return on its own renders as a space but may end a line for the shell.
const LONE_RETURN = /\r(?!\n)/u;

/** Characters that would make the text a person reads differ from what runs. */
function showable(line: string): boolean {
  return (
    stripUnsafeFormatChars(line) === line &&
    !INVISIBLE.test(line) &&
    !STRAY_SELECTOR.test(line.replaceAll(EMOJI_SELECTOR, "")) &&
    !LONE_RETURN.test(line)
  );
}

// A producer part may drop the escapes of a backquoted substitution.
function unescaped(text: string): string {
  return text.replaceAll(/\\\n?/gu, "");
}

function unreadReason(
  line: string | undefined,
  others: number,
  reported: readonly string[],
): ShellLineUnread | undefined {
  if (line === undefined || line.trim() === "") return "not-seen";
  if (others > 0) return "ambiguous";
  if (!showable(line)) return "unshowable";
  const whole = unescaped(line);
  return reported.every((part) => whole.includes(unescaped(part))) ? undefined : "part-missing";
}

/**
 * The command of one shell call. It is read only when exactly one line was seen, that line can be
 * shown as it is and it holds every reported part: anything else leaves it unread, which the policy
 * refuses.
 */
export function wholeShellCommand(
  reportedCommands: readonly string[],
  lines: readonly string[] | undefined,
): NativeShellCommand {
  const [line, ...others] = lines ?? [];
  const reason = unreadReason(line, others.length, reportedCommands);
  const pieces = reason === undefined && line !== undefined ? piecesOf(line) : undefined;
  if (pieces === undefined)
    return {
      resources: reportedCommands,
      reportedCommands,
      shellLineUnread: reason ?? "too-long",
    };
  return { resources: pieces, reportedCommands };
}

interface JudgedScan {
  text: string;
  quote: "" | "'" | '"';
  /** Only the start of the line and an unescaped, unquoted metacharacter end a word. */
  atWordStart: boolean;
}

const METACHARACTERS = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

// A backslash and what it escapes: a continuation disappears, any other pair is part of a word.
function escaped(scan: JudgedScan, next: string): void {
  if (next === "\n") return;
  scan.text += `\\${next}`;
  scan.atWordStart = false;
}

function plain(scan: JudgedScan, char: string): number {
  const quoted = scan.quote !== "";
  if (char === scan.quote) scan.quote = "";
  else if (!quoted && (char === "'" || char === '"')) scan.quote = char;
  scan.atWordStart = !quoted && METACHARACTERS.has(char);
  scan.text += char;
  return 1;
}

// The characters one step consumes; the comment it skips ends before its line break.
function step(scan: JudgedScan, line: string, index: number): number {
  const char = line.charAt(index);
  if (char === "\\" && scan.quote !== "'") {
    escaped(scan, line.charAt(index + 1));
    return 2;
  }
  if (char !== "#" || scan.quote !== "" || !scan.atWordStart) return plain(scan, char);
  const end = line.indexOf("\n", index);
  return (end < 0 ? line.length : end) - index;
}

/**
 * A POSIX line as it is judged: without its comments and line continuations. The person is still
 * shown the line as written. Wherever this reading could lose track of a quote (`$'`, `$(`,
 * backquotes, a here-document), the character that caused it stays in the text before anything
 * that is left out, and no command holding one runs unasked.
 */
export function judgedShellText(line: string): string {
  const scan: JudgedScan = { text: "", quote: "", atWordStart: true };
  for (let index = 0; index < line.length;) index += step(scan, line, index);
  return scan.text;
}
