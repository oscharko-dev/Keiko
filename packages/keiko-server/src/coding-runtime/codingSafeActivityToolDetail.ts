import {
  type CodingSafeActivityOutputShortened,
  type CodingSafeActivityProgramKind,
  CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_COMMAND_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_AGENT_NAME_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_ERROR_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_TASK_DESCRIPTION_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_TASK_PROMPT_CHARS,
  CODING_SAFE_ACTIVITY_TOOL_OUTPUT_HEAD_LINES,
  CODING_SAFE_ACTIVITY_TOOL_OUTPUT_TAIL_LINES,
  isCodingSafeActivityFullDiff,
  type CodingSafeActivityToolFailureOrigin,
  type CodingSafeActivityToolOutput,
  type CodingSafeActivityToolPresentation,
  type CodingSafeActivityToolState,
  type CodingSafeActivityToolText,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { GIT_EDITOR_DIFF_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/git-editor";
import { CODING_MEMORY_RECALL_SERVER_NAME } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { redactContent } from "@oscharko-dev/keiko-security";

// A failed tool row has to say what failed and who caused it: the command, the error the tool
// handed the model, the end of what the command printed, and a closed origin. That text is the
// person's own workspace output: it keeps only the credential floor (owner decision 2026-11-04),
// is rendered as text, and never reaches the Activity Log, Coding History or any evidence — the
// log carries the closed origin and counts alone.

type ToolDetail = Pick<
  CodingSafeActivityToolPresentation,
  | "failureOrigin"
  | "durationMs"
  | "command"
  | "input"
  | "output"
  | "errorText"
  | "outputShortened"
  | "agentName"
  | "taskDescription"
  | "taskPrompt"
  | "programKind"
  | "mcpTool"
  | "addedLineCount"
  | "removedLineCount"
  | "memoryRecallCount"
  | "textsWithheld"
>;

/** What the projection knows about the run's tools beyond the row itself. */
export interface OpenCodeToolDetailContext {
  /** `keiko-memory_` rows are Keiko's own recall, not a server the run configured under that name. */
  readonly managedMemoryRecall: boolean;
  /** The policy action names of the run's MCP tools; absent names no call an MCP call. */
  readonly mcpToolNames?: ReadonlySet<string> | undefined;
}

/** What one finished or running OpenCode tool part shows beside its state. */
export function openCodeToolDetail(
  name: string,
  part: Readonly<Record<string, unknown>>,
  state: Readonly<Record<string, unknown>>,
  displayState: CodingSafeActivityToolState,
  context?: OpenCodeToolDetailContext,
): ToolDetail {
  // Absent context reads as Keiko's own recall: fail closed, no memory text on the row.
  if (context?.managedMemoryRecall !== false) {
    if (normalizedToolName(name).startsWith(NESTED_RECALL_PREFIX))
      return memoryRecallDetail(part, state);
    if (name === "execute" && programMayRecall(state))
      return recallingProgramDetail(name, part, state, displayState);
  }
  // A Code Mode `execute` row is named by the nested calls the runtime reports it made
  // (`metadata.toolCalls`), never by the program's source text, which names what it mentions, not
  // what ran (#4491).
  return {
    ...programDetail(name, state),
    ...present("mcpTool", mcpToolText(name, state, context?.mcpToolNames)),
    ...present("outputShortened", shortenedOutput(state)),
    ...present("failureOrigin", failureOrigin(name, state, displayState)),
    ...present("durationMs", partDuration(part)),
    ...toolTexts(name, state),
    ...subagentDetail(name, state),
    ...diffLineCounts(name, state),
  };
}

/**
 * A Keiko-managed recall row (#4698 review): its state, timing and the closed count, never the
 * recalled text and never the model-written question, which can quote remembered text from the
 * run's context. That text stays in the run's revalidated Memory view, so a Forget, an edit or
 * Memory switched off takes it off the screen everywhere (ADR-0141). No result or error text is
 * shown at all, so no path through the runtime's error message can carry a memory either; the
 * failed state alone says that the recall failed.
 */
function memoryRecallDetail(
  part: Readonly<Record<string, unknown>>,
  state: Readonly<Record<string, unknown>>,
): ToolDetail {
  return {
    ...present("durationMs", partDuration(part)),
    ...present("memoryRecallCount", recalledMemoryCount(state)),
    textsWithheld: true,
  };
}

/**
 * A Code Mode program that may have recalled memory shows its kind, state and timing only: its
 * result, error and source can carry what a nested managed recall returned (#4698 review). The
 * runtime reports every nested call a program made (`metadata.toolCalls`); a program that reports
 * a call to Keiko's recall server is held body-free. Before the runtime reports its calls, a
 * pending or running program whose source names that server is held as well, since its row would
 * otherwise show the source until it settles. Every other program keeps its input and output
 * (owner decision 2026-11-30).
 */
function recallingProgramDetail(
  name: string,
  part: Readonly<Record<string, unknown>>,
  state: Readonly<Record<string, unknown>>,
  displayState: CodingSafeActivityToolState,
): ToolDetail {
  return {
    ...programDetail(name, state),
    ...present("failureOrigin", failureOrigin(name, state, displayState)),
    ...present("durationMs", partDuration(part)),
    textsWithheld: true,
  };
}

// Every spelling the runtime may give a nested call to Keiko's recall server (`keiko-memory_…`,
// `keiko-memory.…`, `keiko_memory_…`) normalizes to this prefix.
const NESTED_RECALL_PREFIX = `${CODING_MEMORY_RECALL_SERVER_NAME.replaceAll("-", "_")}_`;

function programMayRecall(state: Readonly<Record<string, unknown>>): boolean {
  const calls = record(state.metadata)?.toolCalls;
  if (Array.isArray(calls) && calls.some((call) => namesRecallServer(record(call)?.tool)))
    return true;
  if (state.status !== "pending" && state.status !== "running") return false;
  const code = record(state.input)?.code;
  return typeof code === "string" && normalizedToolName(code).includes(NESTED_RECALL_PREFIX);
}

function namesRecallServer(tool: unknown): boolean {
  return typeof tool === "string" && normalizedToolName(tool).startsWith(NESTED_RECALL_PREFIX);
}

function normalizedToolName(text: string): string {
  return text.toLowerCase().replaceAll(/[^a-z0-9]/gu, "_");
}

// The count the recall reported in its own serialized result. Memory text inside it is JSON-escaped,
// so this unescaped key sequence can only be the result's own; anything else names no count.
const RECALL_COUNT = /"contentTrust":"untrusted-memory-text","memoryCount":(\d{1,9}),/u;

function recalledMemoryCount(state: Readonly<Record<string, unknown>>): number | undefined {
  if (state.status !== "completed") return undefined;
  const digits = RECALL_COUNT.exec(openCodeToolContentText(state) ?? "")?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** The native tools whose result is the diff they made. */
const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);

/**
 * A native file change's added and removed lines, counted on the whole diff the runtime reported:
 * the row's preview keeps only the diff's ends, so the counts cannot come from it. Each hunk is read
 * for exactly the old and new line counts its `@@ -a,b +c,d @@` header declares, so a file header
 * (`--- a`, `+++ b`) after it is never taken for a changed line.
 */
function diffLineCounts(
  name: string,
  state: Readonly<Record<string, unknown>>,
): Pick<ToolDetail, "addedLineCount" | "removedLineCount"> {
  const diff = record(state.metadata)?.diff;
  if (!FILE_CHANGE_TOOLS.has(name) || typeof diff !== "string") return {};
  const hunk = { old: 0, new: 0, added: 0, removed: 0 };
  for (const line of diff.split("\n")) {
    if (hunk.old > 0 || hunk.new > 0) countHunkLine(line, hunk);
    else openHunk(line, hunk);
  }
  return hunk.added + hunk.removed === 0
    ? {}
    : { addedLineCount: hunk.added, removedLineCount: hunk.removed };
}

interface HunkCount {
  old: number;
  new: number;
  added: number;
  removed: number;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

function openHunk(line: string, hunk: HunkCount): void {
  const header = HUNK_HEADER.exec(line);
  if (header === null) return;
  hunk.old = Number(header[1] ?? "1");
  hunk.new = Number(header[2] ?? "1");
}

function countHunkLine(line: string, hunk: HunkCount): void {
  if (line.startsWith("+")) {
    hunk.added += 1;
    hunk.new -= 1;
  } else if (line.startsWith("-")) {
    hunk.removed += 1;
    hunk.old -= 1;
  } else if (!line.startsWith("\\")) {
    hunk.old -= 1;
    hunk.new -= 1;
  }
}

// Every call opens to what the model sent and what came back (#4586): a shell's command line, any
// other tool's arguments, its result and the error it returned. A subagent's arguments are its own
// agent, task and prompt facts.
function toolTexts(
  name: string,
  state: Readonly<Record<string, unknown>>,
): Pick<ToolDetail, "command" | "input" | "output" | "errorText"> {
  // A question's arguments and answers are the person's own exchange, shown in its question card.
  if (name === "question") return present("errorText", errorTextOf(state));
  const shell = name === "shell";
  return {
    ...present("command", shell ? shellCommand(state) : undefined),
    ...present("input", shell || name === "subagent" ? undefined : toolInput(state)),
    ...present("output", shell ? toolOutput(state) : toolResult(state)),
    ...present("errorText", errorTextOf(state)),
  };
}

function errorTextOf(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityToolText | undefined {
  return state.status === "error" ? toolErrorText(state.error) : undefined;
}

function present<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;
}

// The arguments as the model wrote them, as indented JSON. A call without arguments shows none.
function toolInput(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityToolText | undefined {
  const input = record(state.input);
  if (input === undefined || Object.keys(input).length === 0) return undefined;
  return boundedToolText(JSON.stringify(input, null, 2), CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS);
}

// A file change reports the diff it made (`metadata.diff`); that is its result a reader checks, not
// the runtime's one-line confirmation. Any other call shows the result it returned; only a shell
// streams printed text while it runs.
function toolResult(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityToolOutput | undefined {
  const diff = record(state.metadata)?.diff;
  const shown =
    typeof diff === "string" && diff.trim() !== "" ? diff : openCodeToolContentText(state);
  return shown === undefined ? undefined : toolOutputPreview(shown);
}

/** Retain the originating file change only when its feed preview cannot show the whole diff. */
export function openCodeFullToolDiff(
  name: string,
  state: Readonly<Record<string, unknown>>,
  presentation: ToolDetail,
): string | undefined {
  const preview = presentation.output;
  if (!FILE_CHANGE_TOOLS.has(name) || state.status !== "completed" || preview === undefined)
    return undefined;
  if (!preview.truncated && preview.hiddenLineCount === 0) return undefined;
  const raw = record(state.metadata)?.diff;
  return typeof raw === "string" ? presentFullToolDiff(raw) : undefined;
}

export function presentFullToolDiff(raw: string, secrets?: readonly string[]): string | undefined {
  if (raw.length > GIT_EDITOR_DIFF_MAX_BYTES) return undefined;
  const text = cleanToolText(raw, secrets).replaceAll("\r\n", "\n");
  return /^@@ -\d/mu.test(text) && isCodingSafeActivityFullDiff(text) ? text : undefined;
}

function programDetail(
  name: string,
  state: Readonly<Record<string, unknown>>,
): Pick<ToolDetail, "programKind"> {
  const programKind = name === "execute" ? reportedProgramKind(state) : undefined;
  return programKind === undefined ? {} : { programKind };
}

/** The automation calls that only read; a program made of them changed no schedule. */
const AUTOMATION_READS: ReadonlySet<string> = new Set(["automation.list", "automation.get"]);

/**
 * What a Code Mode program did, from the runtime's own list of the nested calls it made: a schedule
 * change if one call was an automation, a command if one ran a shell, else a tool. No reported call
 * names no kind, and the row keeps the neutral label. The whole admitted list is read: the pinned
 * runtime sets no nested-call limit, so a schedule write may follow any number of other calls.
 */
function reportedProgramKind(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityProgramKind | undefined {
  const calls = record(state.metadata)?.toolCalls;
  if (!Array.isArray(calls)) return undefined;
  let kind: CodingSafeActivityProgramKind | undefined;
  for (const call of calls) {
    const callKind = nestedCallKind(record(call));
    if (callKind === "schedule") return "schedule";
    if (callKind === "command") kind = "command";
    else if (callKind === "tool") kind ??= "tool";
  }
  return kind;
}

/**
 * One reported nested call's kind; an entry without a tool name counts as nothing. An automation
 * write changed a schedule only when that call itself completed: a denied or failed one is a tool.
 */
function nestedCallKind(
  call: Readonly<Record<string, unknown>> | undefined,
): CodingSafeActivityProgramKind | undefined {
  const tool = call?.tool;
  if (typeof tool !== "string") return undefined;
  if (tool.startsWith("automation.") && !AUTOMATION_READS.has(tool)) {
    return call?.status === "completed" ? "schedule" : "tool";
  }
  return tool === "shell" || tool === "bash" ? "command" : "tool";
}

/**
 * The MCP tool a call ran, in both profiles: a mapped run calls it by its action name, a native run
 * from a Code Mode program whose nested calls the runtime reports. Only a name of the run's own
 * servers counts. A program that also ran a command or changed a schedule is named by that.
 */
function mcpToolText(
  name: string,
  state: Readonly<Record<string, unknown>>,
  known: ReadonlySet<string> | undefined,
): CodingSafeActivityToolText | undefined {
  if (known === undefined || known.size === 0) return undefined;
  if (name !== "execute") {
    return known.has(name)
      ? boundedToolText(name, CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS)
      : undefined;
  }
  if (reportedProgramKind(state) !== "tool") return undefined;
  const calls = record(state.metadata)?.toolCalls;
  if (!Array.isArray(calls)) return undefined;
  const ran = new Set(calls.flatMap((call) => nestedMcpTool(record(call)?.tool, known) ?? []));
  return ran.size === 0
    ? undefined
    : boundedToolText([...ran].join(", "), CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS);
}

// The runtime reports a nested call as `<server>.<tool>`; the policy decided it as
// `<server>_<tool>` (`mcpToolAction`), a name that never holds a dot.
function nestedMcpTool(tool: unknown, known: ReadonlySet<string>): string | undefined {
  if (typeof tool !== "string") return undefined;
  const action = tool.replaceAll(".", "_");
  return known.has(action) ? action : undefined;
}

// A subagent call says which agent it started, for what and with which prompt: the model's own
// arguments, with the credential floor applied and each bounded like every other tool text.
function subagentDetail(
  name: string,
  state: Readonly<Record<string, unknown>>,
): Pick<ToolDetail, "agentName" | "taskDescription" | "taskPrompt"> {
  if (name !== "subagent") return {};
  const input = record(state.input);
  const agentName = inputText(input?.agent, CODING_SAFE_ACTIVITY_MAX_TOOL_AGENT_NAME_CHARS);
  const taskDescription = inputText(
    input?.description,
    CODING_SAFE_ACTIVITY_MAX_TOOL_TASK_DESCRIPTION_CHARS,
  );
  const taskPrompt = inputText(input?.prompt, CODING_SAFE_ACTIVITY_MAX_TOOL_TASK_PROMPT_CHARS);
  return {
    ...(agentName === undefined ? {} : { agentName }),
    ...(taskDescription === undefined ? {} : { taskDescription }),
    ...(taskPrompt === undefined ? {} : { taskPrompt }),
  };
}

function inputText(value: unknown, maxChars: number): CodingSafeActivityToolText | undefined {
  return typeof value === "string" ? boundedToolText(value, maxChars) : undefined;
}

/**
 * The origin of a call that did not succeed, from the runtime's own status facts: Keiko's permission
 * decision, a shell's timeout, kill signal or exit status, or the tool's own error.
 */
function failureOrigin(
  name: string,
  state: Readonly<Record<string, unknown>>,
  displayState: CodingSafeActivityToolState,
): CodingSafeActivityToolFailureOrigin | undefined {
  if (displayState === "denied") return "keiko-refused";
  if (displayState === "cancelled") return "cancelled";
  if (displayState !== "failed") return undefined;
  if (unreadableArguments(state)) return "invalid-arguments";
  return name === "shell" && state.status === "completed"
    ? shellFailureOrigin(record(state.metadata) ?? {})
    : "tool-error";
}

// The runtime's own closed error type for a call whose arguments it could not read as JSON, or that
// the model's output ended in the middle of: the tool never ran. Only this type is a fact; an unknown
// tool or arguments that miss the tool's schema share `tool.execution` with every other tool error,
// and the row shows the runtime's own message for them.
function unreadableArguments(state: Readonly<Record<string, unknown>>): boolean {
  if (state.status !== "error") return false;
  const type = record(state.error)?.type;
  return type === "tool.input-json" || type === "tool.input-incomplete";
}

// A shell that ran to its end failed by its clock or by the command itself: its own exit status or
// a signal that killed it (the system's memory guard, a crash). A person's Stop never lands here; it
// settles the call as cancelled.
function shellFailureOrigin(
  metadata: Readonly<Record<string, unknown>>,
): CodingSafeActivityToolFailureOrigin {
  if (metadata.timeout === true) return "timed-out";
  if (typeof metadata.signal === "string") return "command-failed";
  return Number.isInteger(metadata.exit) ? "command-failed" : "tool-error";
}

function shellCommand(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityToolText | undefined {
  const command = record(state.input)?.command;
  return typeof command === "string"
    ? boundedToolText(command, CODING_SAFE_ACTIVITY_MAX_TOOL_COMMAND_CHARS)
    : undefined;
}

// The runtime reports a structured error; only its message is the text the model was handed. The
// provider's response body and every other field stay out.
function toolErrorText(error: unknown): CodingSafeActivityToolText | undefined {
  const message = typeof error === "string" ? error : record(error)?.message;
  return typeof message === "string"
    ? boundedToolText(message, CODING_SAFE_ACTIVITY_MAX_TOOL_ERROR_CHARS)
    : undefined;
}

export function openCodeToolContentText(
  state: Readonly<Record<string, unknown>>,
): string | undefined {
  const content = state.content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((item) => {
      const entry = record(item);
      return entry?.type === "text" && typeof entry.text === "string" ? entry.text : "";
    })
    .join("");
}

// A finished call's result is its `content`. A running shell has no content yet: the runtime streams
// what the command printed so far into `metadata.output`, and keeps it when a Stop or an error ends
// the call, so the same text is the row's output until (and unless) a content result replaces it.
function toolOutput(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityToolOutput | undefined {
  const text = openCodeToolContentText(state);
  const streamed = record(state.metadata)?.output;
  const shown = text === undefined || text.trim() === "" ? streamed : text;
  return typeof shown === "string" ? toolOutputPreview(shown) : undefined;
}

// The runtime ends a result it shortened with `[showing lines 1-N of M; full output saved to
// <path>]` and reports `metadata.truncated`. Only the counts are read; the path stays out.
const SHORTENING_MARKER =
  /\n?\[showing (?:lines 1-(\d+)|0 lines) of (\d+); full output saved to [^\]\n]*\]\s*$/u;

/** What the runtime kept of a result it shortened for the model, as counts alone. */
export function shortenedOutput(
  state: Readonly<Record<string, unknown>>,
): CodingSafeActivityOutputShortened | undefined {
  if (record(state.metadata)?.truncated !== true) return undefined;
  const text = openCodeToolContentText(state) ?? "";
  const marker = SHORTENING_MARKER.exec(text);
  const keptBytes = Buffer.byteLength(marker === null ? text : text.slice(0, marker.index), "utf8");
  if (marker === null) return { keptBytes };
  const totalLines = Number(marker[2]);
  const keptLines = Number(marker[1] ?? 0);
  return Number.isSafeInteger(totalLines) && keptLines < totalLines
    ? { keptBytes, keptLines, totalLines }
    : { keptBytes };
}

/**
 * An output's first and last lines with the lines between counted. Console control output is made
 * readable first: CRLF and bare-CR progress rewrites keep only what the line finally showed.
 */
export function toolOutputPreview(raw: string): CodingSafeActivityToolOutput | undefined {
  const lines = displayLines(cleanToolText(raw));
  if (lines.length === 0) return undefined;
  const head = CODING_SAFE_ACTIVITY_TOOL_OUTPUT_HEAD_LINES;
  const tail = CODING_SAFE_ACTIVITY_TOOL_OUTPUT_TAIL_LINES;
  const whole = lines.length <= head + tail;
  const headPart = boundedLines(whole ? lines : lines.slice(0, head));
  const tailPart = whole ? { text: "", truncated: false } : boundedLines(lines.slice(-tail));
  return {
    head: headPart.text,
    tail: tailPart.text,
    lineCount: lines.length,
    hiddenLineCount: whole ? 0 : lines.length - head - tail,
    truncated: headPart.truncated || tailPart.truncated,
  };
}

function displayLines(text: string): readonly string[] {
  const lines = text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => finalConsoleState(line));
  // One slice, never a shift per line: a large blank prefix stays linear.
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first === -1) return [];
  let end = lines.length;
  while (lines[end - 1]?.trim() === "") end -= 1;
  return lines.slice(first, end);
}

// What a console line finally showed: the last segment a carriage return left, skipping the empty
// one a trailing "\r" leaves, so "Downloading...\r" keeps its text.
function finalConsoleState(line: string): string {
  let end = line.length;
  while (end > 0 && line.codePointAt(end - 1) === CARRIAGE_RETURN) end -= 1;
  return line.slice(line.lastIndexOf("\r", end - 1) + 1, end);
}

const CARRIAGE_RETURN = 13;

function boundedLines(lines: readonly string[]): {
  readonly text: string;
  readonly truncated: boolean;
} {
  const joined = lines.join("\n");
  const text = wholeCharacterPrefix(joined, CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS);
  return { text, truncated: text.length < joined.length };
}

/** A tool text with the credential floor applied, cut on a whole character to `maxChars`. */
export function boundedToolText(
  raw: string,
  maxChars: number,
): CodingSafeActivityToolText | undefined {
  const cleaned = cleanToolText(raw).trim();
  if (cleaned === "") return undefined;
  const text = wholeCharacterPrefix(cleaned, maxChars);
  return { text, truncated: text.length < cleaned.length };
}

function cleanToolText(raw: string, secrets?: readonly string[]): string {
  // ANSI colour and cursor sequences carry no text a reader needs, and a bidi or zero-width mark
  // inside a token would hide it from the credential patterns: both go before the redactor runs.
  const plain = stripUnsafeFormatChars(stripTerminalSequences(raw));
  return redactContent(plain, "preserve", secrets);
}

const ESC = "\u001b";
const BEL = "\u0007";

/**
 * Removes terminal escape sequences (ECMA-48) in one forward scan, without a regex: CSI (`ESC [`,
 * its parameter and intermediate bytes and its final byte), the control strings OSC, DCS, SOS, PM
 * and APC (`ESC ]`, `ESC P`, `ESC X`, `ESC ^`, `ESC _`, each up to BEL or `ESC \\`) and the
 * two-character `ESC` forms. A sequence cut off early ends at the first byte that cannot belong
 * to it, so it never swallows the next line.
 */
function stripTerminalSequences(text: string): string {
  if (!text.includes(ESC)) return text;
  let out = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf(ESC, index);
    if (start === -1) return out + text.slice(index);
    out += text.slice(index, start);
    index = terminalSequenceEnd(text, start);
  }
  return out;
}

// The index just past the escape sequence that starts at `start`.
function terminalSequenceEnd(text: string, start: number): number {
  const kind = text.charAt(start + 1);
  if (kind === "[") return csiEnd(text, start + 2);
  if (CONTROL_STRING_INTRODUCERS.has(kind)) return controlStringEnd(text, start + 2);
  const code = text.codePointAt(start + 1) ?? 0;
  return code >= 0x30 && code <= 0x7e ? start + 2 : start + 1;
}

// Parameter bytes are 0x30–0x3F, intermediate bytes 0x20–0x2F and the final byte 0x40–0x7E.
function csiEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const code = text.codePointAt(index) ?? 0;
    if (code >= 0x40 && code <= 0x7e) return index + 1;
    if (code < 0x20 || code > 0x3f) return index;
  }
  return text.length;
}

// OSC, DCS, SOS, PM and APC carry a payload up to their string terminator.
const CONTROL_STRING_INTRODUCERS: ReadonlySet<string> = new Set(["]", "P", "X", "^", "_"]);

function controlStringEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === BEL) return index + 1;
    if (char === "\n") return index;
    if (char === ESC) return text.charAt(index + 1) === "\\" ? index + 2 : index;
  }
  return text.length;
}

function wholeCharacterPrefix(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // The unit before the cut on its own: a high surrogate there would be left without its pair.
  const code = text.slice(maxChars - 1, maxChars).codePointAt(0) ?? 0;
  return text.slice(0, code >= 0xd8_00 && code <= 0xdb_ff ? maxChars - 1 : maxChars);
}

function partDuration(part: Readonly<Record<string, unknown>>): number | undefined {
  const time = record(part.time);
  const ran = time?.ran;
  const completed = time?.completed;
  if (typeof ran !== "number" || typeof completed !== "number") return undefined;
  const duration = Math.round(completed - ran);
  return Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

/**
 * Applies the deployment's own secret values (its gateway keys, configured tokens) to every tool
 * text a live update carries, on top of the credential shapes removed at the source: a command that
 * printed a deployment secret shows it redacted. Each text stays inside its bound.
 */
export function redactToolTexts(
  presentation: CodingSafeActivityToolPresentation,
  secrets: readonly string[],
): CodingSafeActivityToolPresentation {
  if (secrets.length === 0) return presentation;
  const { command, input, output, errorText, mcpTool, agentName, taskDescription, taskPrompt } =
    presentation;
  const texts = [
    command,
    input,
    output,
    errorText,
    mcpTool,
    agentName,
    taskDescription,
    taskPrompt,
  ];
  if (texts.every((text) => text === undefined)) return presentation;
  return {
    ...presentation,
    ...redacted("command", command, CODING_SAFE_ACTIVITY_MAX_TOOL_COMMAND_CHARS, secrets),
    ...redacted("input", input, CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS, secrets),
    ...redacted("errorText", errorText, CODING_SAFE_ACTIVITY_MAX_TOOL_ERROR_CHARS, secrets),
    ...redacted("mcpTool", mcpTool, CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS, secrets),
    ...redacted("agentName", agentName, CODING_SAFE_ACTIVITY_MAX_TOOL_AGENT_NAME_CHARS, secrets),
    ...redacted(
      "taskDescription",
      taskDescription,
      CODING_SAFE_ACTIVITY_MAX_TOOL_TASK_DESCRIPTION_CHARS,
      secrets,
    ),
    ...redacted("taskPrompt", taskPrompt, CODING_SAFE_ACTIVITY_MAX_TOOL_TASK_PROMPT_CHARS, secrets),
    ...(output === undefined ? {} : { output: secretFreeOutput(output, secrets) }),
  };
}

function redacted<K extends string>(
  key: K,
  value: CodingSafeActivityToolText | undefined,
  maxChars: number,
  secrets: readonly string[],
): Partial<Record<K, CodingSafeActivityToolText>> {
  return (value === undefined ? {} : { [key]: secretFree(value, maxChars, secrets) }) as Partial<
    Record<K, CodingSafeActivityToolText>
  >;
}

function secretFree(
  value: CodingSafeActivityToolText,
  maxChars: number,
  secrets: readonly string[],
): CodingSafeActivityToolText {
  const whole = redactContent(value.text, "preserve", secrets);
  // A text the source cut may end in the first characters of a secret the cut split; those go too.
  const redacted = value.truncated ? withoutCutSecretStart(whole, secrets) : whole;
  if (redacted === value.text) return value;
  const text = wholeCharacterPrefix(redacted, maxChars);
  return { text, truncated: value.truncated || text.length < redacted.length };
}

/**
 * The text without a trailing fragment that is the start of one of the secrets: the cut that ended
 * the text may have split a secret, and its first characters must not stay readable.
 */
export function withoutCutSecretStart(text: string, secrets: readonly string[]): string {
  let longest = 0;
  for (const secret of secrets) {
    for (let length = Math.min(secret.length - 1, text.length); length > longest; length -= 1) {
      if (text.endsWith(secret.slice(0, length))) {
        longest = length;
        break;
      }
    }
  }
  return longest === 0 ? text : text.slice(0, text.length - longest);
}

function secretFreeOutput(
  output: CodingSafeActivityToolOutput,
  secrets: readonly string[],
): CodingSafeActivityToolOutput {
  // Either part may be the one the source cut; both lose a split secret's start.
  const head = secretFree(
    { text: output.head, truncated: output.truncated },
    CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS,
    secrets,
  );
  const tail =
    output.tail === ""
      ? { text: "", truncated: false }
      : secretFree(
          { text: output.tail, truncated: output.truncated },
          CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS,
          secrets,
        );
  return {
    ...output,
    head: head.text,
    tail: tail.text,
    truncated: output.truncated || head.truncated || tail.truncated,
  };
}
