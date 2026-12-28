import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";

/**
 * A search, a file listing and a directory read return files the run never named, so no permission
 * question covers them. The plugin asks the server which of the returned paths a `read` would refuse
 * and removes those before the model (or a Code Mode program) sees the result. The rule stays the
 * one of `read`; this module only carries the question. Without an answer the whole result is
 * withheld.
 */
export const OPENCODE_NATIVE_RESULT_PATHS_ACTION = "native-result-paths";
export const OPENCODE_NATIVE_RESULT_PATHS_MAX = 64;
export const OPENCODE_NATIVE_RESULT_PATH_MAX_CHARS = 2_048;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,251}$/u;
const RUN_ID = /^[\w.:-]{1,256}$/u;

export interface OpenCodeNativeResultPathsRequest {
  readonly runId: string;
  readonly sessionID: string;
  readonly paths: readonly string[];
}

function isPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= OPENCODE_NATIVE_RESULT_PATH_MAX_CHARS
  );
}

export function parseOpenCodeNativeResultPaths(
  value: unknown,
): OpenCodeNativeResultPathsRequest | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { action, runId, sessionID, paths } = value as Readonly<Record<string, unknown>>;
  if (action !== OPENCODE_NATIVE_RESULT_PATHS_ACTION) return undefined;
  if (!matches(RUN_ID, runId) || !matches(SESSION_ID, sessionID)) return undefined;
  return isPathList(paths) ? { runId, sessionID, paths } : undefined;
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === "string" && pattern.test(value);
}

function isPathList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length <= OPENCODE_NATIVE_RESULT_PATHS_MAX && value.every(isPath)
  );
}

export const CODING_RUNTIME_NATIVE_RESULT_FILTERED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-result.filtered",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeNativeExcludedResults.recordOpenCodeNativeFilteredResult",
  fields: {
    checkedCount: { type: "integer", dataClass: "count", required: true },
    excludedCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-result.filtered.emitted-line"],
  releaseImpact: "minor",
});

/** One line for a result that lost files; a result with none says nothing. */
export function recordOpenCodeNativeFilteredResult(
  sink: ServerLogSink,
  runId: string,
  counts: { readonly checkedCount: number; readonly excludedCount: number },
): void {
  if (counts.excludedCount === 0) return;
  sink.write(
    activityLogEvent(
      CODING_RUNTIME_NATIVE_RESULT_FILTERED_OPERATION,
      { correlationId: runId, level: "info" },
      counts,
    ),
  );
}

/**
 * The plugin's side: the pinned runtime's `execute.after` hook may replace a result
 * (`ToolHooks["execute.after"]`, 2.5.1). Appended to the policy plugin, which supplies
 * `facadeFetch`, `endpoint`, `capability`, `runId` and `WAIT_MS`.
 */
export function openCodeNativeResultFilterSource(): readonly string[] {
  return [
    ...resultQuestionSource(),
    ...resultRenderSource(),
    "async function filterResult(ctx, event) {",
    '  if (event.status !== "completed" || !FILTERED_TOOLS.has(event.tool)) return;',
    "  const directory = ctx.location.directory;",
    "  const output = event.result.output;",
    '  if (event.tool === "read") {',
    '    if (!output || output.type !== "directory") return;',
    '    const base = resolvePath(directory, String(event.input?.path ?? "."));',
    "    const kept = await keptItems(event.sessionID, output.entries, (name) => resolvePath(base, String(name)));",
    "    if (kept === output.entries) return;",
    "    event.result = kept === null ? withheld({ ...output, entries: [] }) : { ...event.result, output: { ...output, entries: kept }, content: renderEntries(kept, output.next) };",
    "    return;",
    "  }",
    '  const pathOf = (item) => resolvePath(directory, String(item?.entry?.path ?? item?.path ?? ""));',
    "  const kept = Array.isArray(output) ? await keptItems(event.sessionID, output, pathOf) : null;",
    "  if (kept === output) return;",
    "  if (kept === null) { event.result = withheld([]); return; }",
    '  const content = event.tool === "grep" ? renderMatches(kept, pathOf, event.result) : renderFiles(kept.map(pathOf), event.result);',
    "  event.result = { ...event.result, output: kept, content };",
    "}",
  ];
}

function resultQuestionSource(): readonly string[] {
  return [
    `const RESULT_ACTION = ${JSON.stringify(OPENCODE_NATIVE_RESULT_PATHS_ACTION)};`,
    `const RESULT_BATCH = ${String(OPENCODE_NATIVE_RESULT_PATHS_MAX)};`,
    `const RESULT_PATH_MAX = ${String(OPENCODE_NATIVE_RESULT_PATH_MAX_CHARS)};`,
    'const FILTERED_TOOLS = new Set(["glob", "grep", "read"]);',
    "async function excludedIndexes(sessionID, paths) {",
    "  if (!endpoint || !capability || !runId) return null;",
    "  try {",
    "    const body = JSON.stringify({ action: RESULT_ACTION, runId, sessionID, paths });",
    '    const response = await facadeFetch(endpoint, { method: "POST", redirect: "manual", timeout: false, signal: AbortSignal.timeout(WAIT_MS), headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" }, body });',
    '    if (!response.ok || response.type === "opaqueredirect") return null;',
    "    const answer = JSON.parse(await response.text());",
    "    const excluded = answer && Array.isArray(answer.excluded) ? answer.excluded : null;",
    "    // Anything but places in the question is no answer: the result is withheld.",
    "    return excluded && excluded.every((index) => Number.isInteger(index) && index >= 0 && index < paths.length) ? excluded : null;",
    "  } catch {",
    "    return null;",
    "  }",
    "}",
    "// The same list when nothing is excluded; `null` when the question could not be answered.",
    "async function keptItems(sessionID, items, pathOf) {",
    "  const asked = [...new Set(items.map(pathOf))].filter((path) => path.length <= RESULT_PATH_MAX);",
    "  const allowed = new Set(asked);",
    "  for (let at = 0; at < asked.length; at += RESULT_BATCH) {",
    "    const batch = asked.slice(at, at + RESULT_BATCH);",
    "    const excluded = await excludedIndexes(sessionID, batch);",
    "    if (excluded === null) return null;",
    "    for (const index of excluded) allowed.delete(batch[index]);",
    "  }",
    "  const kept = items.filter((item) => allowed.has(pathOf(item)));",
    "  return kept.length === items.length ? items : kept;",
    "}",
  ];
}

function resultRenderSource(): readonly string[] {
  return [
    'const WITHHELD = "Keiko withheld this result: it could not be checked against the files this run may not read. Try again, or read a named file.";',
    "function withheld(output) {",
    "  return { output, content: WITHHELD };",
    "}",
    "function renderEntries(entries, next) {",
    '  const lines = ["Read directory, " + entries.length + " entries", ...entries];',
    '  if (next !== undefined) lines.push("[Output truncated. Continue reading with offset: " + next + "]");',
    String.raw`  return lines.join("\n");`,
    "}",
    ...fileListRenderSource(),
    ...matchRenderSource(),
  ];
}

function fileListRenderSource(): readonly string[] {
  return [
    "function renderFiles(paths, result) {",
    String.raw`  const listed = paths.length === 0 ? "No files found" : paths.join("\n");`,
    String.raw`  return result.metadata?.truncated === true ? listed + "\n\n(Results are truncated. Consider using a more specific path or pattern.)" : listed;`,
    "}",
  ];
}

/**
 * The rebuilt search text is never longer than the one the tool rendered within its own output
 * limit (at least 8 KB, so a short result is not cut by a few bytes of difference).
 */
function matchRenderSource(): readonly string[] {
  return [
    "function byteLength(text) {",
    "  return new TextEncoder().encode(text).length;",
    "}",
    "function outputBudget(content) {",
    '  return Math.max(byteLength(typeof content === "string" ? content : JSON.stringify(content ?? "")), 8192);',
    "}",
    "function renderMatches(matches, pathOf, result) {",
    "  const budget = outputBudget(result.content);",
    '  const lines = [matches.length === 0 ? "No matches found" : "Found " + matches.length + " matches"];',
    "  let size = byteLength(lines[0]);",
    '  let current = "";',
    "  let shown = 0;",
    "  for (const match of matches) {",
    "    const path = pathOf(match);",
    '    const next = path === current ? [] : [...(current ? [""] : []), path + ":"];',
    '    next.push("  Line " + match.line + ": " + match.text);',
    "    size += next.reduce((total, line) => total + byteLength(line) + 1, 0);",
    "    if (size > budget) break;",
    "    lines.push(...next);",
    "    current = path;",
    "    shown += 1;",
    "  }",
    "  if (shown < matches.length || result.metadata?.truncated === true)",
    '    lines.push("", "(Results are truncated: showing first " + shown + " results. Consider using a more specific path or pattern.)");',
    String.raw`  return lines.join("\n");`,
    "}",
  ];
}
