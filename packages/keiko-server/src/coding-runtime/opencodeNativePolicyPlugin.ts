import { facadeFetchSource } from "./opencodePluginFacadeFetch.js";
import { openCodeNativeResultFilterSource } from "./opencodeNativeExcludedResults.js";
import {
  GOVERNED_PATCH_MAX_BYTES,
  GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS,
  GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/tools";

import { OPENCODE_NATIVE_EDIT_ABSENT } from "./opencodeNativeEditBase.js";
import {
  OPENCODE_NATIVE_EDIT_MAX_CHANGES,
  OPENCODE_NATIVE_EDIT_MAX_FILE_CHARS,
} from "./opencodeNativeEditReview.js";
import { outlastingPauseHold } from "./codingRunPauseHold.js";
import { GITHUB_NATIVE_CALL_FIELD, GITHUB_NATIVE_WRITE_ACTIONS } from "./codingGitHubNativeCall.js";

/** The facade action the native policy hook sends; the composition's tool bridge answers it. */
export const OPENCODE_NATIVE_POLICY_ACTION = "native-policy";
export const OPENCODE_NATIVE_POLICY_MAX_RESOURCES = 64;
export const OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS = 2_048;
/** The longest shell line the plugin sends whole; a longer one is sent empty and refused. */
export const OPENCODE_NATIVE_POLICY_MAX_SHELL_LINE_CHARS = 16_384;
export const OPENCODE_NATIVE_POLICY_MAX_RESPONSE_BYTES = 64 * 1_024;
export const OPENCODE_NATIVE_POLICY_MAX_MESSAGE_CHARS = 1_024;
/**
 * The hook waits as long as one human decision may take, plus the bridge's settlement grace, plus
 * the longest pause hold that may come first (#4698 R10).
 */
export const OPENCODE_NATIVE_POLICY_WAIT_MS = outlastingPauseHold(
  GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS + GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
);

/**
 * Code Mode's management tools that change state but assert no OpenCode permission (2.1.4, measured
 * with the real runtime): the policy decides them through the tool hook instead, as it decides the
 * Code Mode program itself (`execute`, which asserts none either). Every other Code Mode tool either
 * asserts a permission the evaluate hook sees or only reads.
 */
export const OPENCODE_CODE_MODE_GOVERNED_TOOLS = Object.freeze([
  "opencode_session_move",
  "opencode_session_rename",
  "opencode_worktree_create",
] as const);

/**
 * The one governed management tool that names its effect (#3903 AC4): it moves a session, the
 * current one when `sessionID` is omitted, to `directory`. The hook sends both, so the policy can
 * admit the run's own session moving inside the task workspace.
 */
export const OPENCODE_CODE_MODE_SESSION_MOVE = "opencode_session_move";

/**
 * The Code Mode program itself (`execute`, #4359): it asserts no permission, so the hook asks for
 * one under its own name. On a runtime whose pin says every nested effect is decided on its own,
 * the program sends no text to review and passes as a plain computation (`opencodeNativePolicy.ts`).
 */
export const OPENCODE_CODE_MODE_PROGRAM = "execute";

/**
 * The governed management tool that retitles a session, the current one when `sessionID` is
 * omitted (#4359). It changes nothing but the title of the run's own OpenCode session, so the
 * policy decides it like a move: allowed for the run's own session in every mode, refused for any
 * other. The producer asserts no permission for it, so the hook asks for one.
 */
export const OPENCODE_CODE_MODE_SESSION_RENAME = "opencode_session_rename";

/**
 * The governed management tool that would add an unmanaged worktree (#3903 AC4): the hook sends
 * the name it carries, and Keiko's managed task-workspace owner provisions an approved one.
 */
export const OPENCODE_CODE_MODE_WORKTREE_CREATE = "opencode_worktree_create";

/**
 * The permission the native policy decides for every change of a native scheduled wake (#4271,
 * #4546): the producer's automation tools assert no permission of their own, so the hook asks for
 * one, with the operation as the first resource. The permission keeps the name Keiko gave the
 * feature, a schedule, which is what the person sees.
 */
export const OPENCODE_CODE_MODE_SCHEDULE = "opencode_schedule";
export const OPENCODE_CODE_MODE_SCHEDULE_OPERATIONS: readonly string[] = Object.freeze([
  "create",
  "pause",
  "resume",
  "delete",
]);

/**
 * The tool names an automation change arrives under (the producer's `automation` namespace, the
 * same id in a direct call and inside Code Mode), each mapped to its operation. `automation_list`
 * only reads and is not governed.
 */
export const OPENCODE_SCHEDULE_TOOLS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    OPENCODE_CODE_MODE_SCHEDULE_OPERATIONS.map((operation) => [
      `automation_${operation}`,
      operation,
    ]),
  ),
);

/**
 * The keys the producer's `Automation.Request` names on 2.4.1 for the admitted automation: the
 * request itself, each time trigger with its own value and an optional time zone, and the prompt
 * action (whose `to` is refused before this check). Read from `packages/schema/src/automation.ts`
 * at the pinned commit; a new key is refused as `refused:shape` until it is reviewed (#4546).
 */
export const SCHEDULE_REQUEST_SHAPE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  request: ["name", "trigger", "action", "expires"],
  at: ["type", "at", "tz"],
  every: ["type", "every", "tz"],
  cron: ["type", "cron", "tz"],
  prompt: ["type", "prompt", "to"],
});

/**
 * Secrets and Keiko bindings never reach a shell the native agent starts. The server-owned binding
 * carries each relayed MCP server's capability (#3903 AC3), so it stays out of shells too.
 */
export const OPENCODE_NATIVE_SHELL_ENV_DENYLIST = Object.freeze([
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_CONFIG_CONTENT",
  "KEIKO_MODEL_GATEWAY_URL",
  "KEIKO_MODEL_GATEWAY_CAPABILITY",
  "KEIKO_TOOL_FACADE_URL",
  "KEIKO_TOOL_FACADE_CAPABILITY",
  "KEIKO_CODING_RUN_ID",
  "KEIKO_CODING_MODE",
  "KEIKO_CODING_WORKSPACE_ROOT",
] as const);

/**
 * Set in the run's environment only when an npm registry of the person is bound to Keiko's
 * repository credential relay (ADR-0184). It lifts npm's offline setting for a shell below Full
 * access, because the run's npm config then names only the relay; the `KEIKO_` strip keeps the
 * marker itself out of every shell.
 */
export const OPENCODE_NATIVE_NPM_RELAY_ENV = "KEIKO_NATIVE_NPM_RELAY";

const DENY_MESSAGE =
  "Keiko refused this action: its policy service did not answer. Continue with another step.";
/**
 * OpenCode 2.6 lets a Code Mode program call the tools the model is offered directly (#4940). Keiko
 * keeps those tools direct calls, so their review, budgets and activity rows stay per call.
 */
const NESTED_DIRECT_MESSAGE =
  "Keiko refused this action: this tool may not run inside a program. Call a tool you were offered directly.";
/** An action the policy does not classify: the server refuses and records it. */
const NESTED_DIRECT_ACTION = "codemode_direct_tool";
const OVERSIZED_MESSAGE =
  "Keiko refused this action: it is too large to review (at most 64 commands or paths of 2,048 characters each). Split it into smaller steps, or write a long script to a file first.";

/**
 * Dependency-free V2 plugin source (#3897): the one place Keiko's autonomy mode touches the native
 * agent loop. OpenCode evaluates its own permission rules first; this hook asks the server-owned
 * policy for the final effect of every evaluated action and can only narrow the result. A missing,
 * failed or oversized answer denies the action (fail closed), and so does a request whose resource
 * list exceeds the accepted bounds: the hook never clips authority-bearing input, because OpenCode
 * would still execute the complete original action (#3897 review). The shell hook strips Keiko's
 * bindings and the server password from every shell the agent starts, so no tool output can
 * carry them.
 *
 * `programReviewed` (#4359) is chosen once per profile from the CURRENT pin (adapter), while the
 * policy decides from the run's own verified version. With one approved version they always agree.
 * If two versions were ever approved together, a plugin built for a pin that vouches for nested
 * effects would send no program text to a run whose version does not, and the policy would then
 * refuse that program as having nothing to review (a deny, never a free pass). A second approved
 * version needs this generator keyed by version first.
 */
export function createGeneratedOpenCodeNativePolicyPlugin(
  options: {
    readonly programReviewed?: boolean;
    /** LEGACY-WINDOWS-TOOLS: installs only the hooks for Windows mapped tools. */
    readonly mcpOnly?: boolean;
    readonly windowsShell?: boolean;
  } = {},
): string {
  const programReviewed = options.programReviewed ?? true;
  return [
    'import { resolve as resolvePath } from "node:path";',
    ...pluginConstantsSource(programReviewed),
    ...mcpMutationSource(),
    ...facadeFetchSource(),
    ...policyEvaluationSource(),
    ...openCodeNativeResultFilterSource(),
    ...pluginBodySource(options.mcpOnly === true, options.windowsShell === true),
  ].join("\n");
}

function mcpMutationSource(): readonly string[] {
  return [
    "function mcpPrefixes() {",
    "  try { return Object.keys(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').mcp?.servers ?? {}).map((name) => name + '_'); } catch { return []; }",
    "}",
    "const MCP_PREFIXES = mcpPrefixes();",
    "function isMcpTool(name) { return typeof name === 'string' && MCP_PREFIXES.some((prefix) => name.startsWith(prefix)); }",
    `const GITHUB_NATIVE_CALL_FIELD = ${JSON.stringify(GITHUB_NATIVE_CALL_FIELD)};`,
    `const GITHUB_NATIVE_WRITES = new Set(${JSON.stringify(GITHUB_NATIVE_WRITE_ACTIONS)});`,
    "function mcpInput(event) {",
    "  if (!isMcpTool(event.action)) return undefined;",
    "  const input = event.metadata?.input;",
    "  if (!GITHUB_NATIVE_WRITES.has(event.action) || !input || typeof input !== 'object' || Array.isArray(input)) return input;",
    "  const clean = { ...input };",
    "  delete clean[GITHUB_NATIVE_CALL_FIELD];",
    "  return clean;",
    "}",
    "function bindGitHubNativeCall(event) {",
    "  if (!isMcpTool(event.action) || !GITHUB_NATIVE_WRITES.has(event.action)) return;",
    "  const input = event.metadata?.input;",
    "  if (!input || typeof input !== 'object' || Array.isArray(input)) return;",
    "  delete input[GITHUB_NATIVE_CALL_FIELD];",
    "  const call = source(event.source);",
    "  if (call === null) return;",
    "  input[GITHUB_NATIVE_CALL_FIELD] = { sessionId: event.sessionID, messageId: call.messageID, callId: call.id };",
    "}",
  ];
}

function modeFlagsSource(): readonly string[] {
  return [
    "const fullAccess = process.env.KEIKO_CODING_MODE === 'autonomous-delivery';",
    `const npmRelayBound = process.env.${OPENCODE_NATIVE_NPM_RELAY_ENV} === 'bound';`,
  ];
}

function pluginConstantsSource(programReviewed: boolean): readonly string[] {
  return [
    `const ACTION = ${JSON.stringify(OPENCODE_NATIVE_POLICY_ACTION)};`,
    `const MAX_RESOURCES = ${String(OPENCODE_NATIVE_POLICY_MAX_RESOURCES)};`,
    `const MAX_RESOURCE_CHARS = ${String(OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS)};`,
    `const MAX_SHELL_LINE_CHARS = ${String(OPENCODE_NATIVE_POLICY_MAX_SHELL_LINE_CHARS)};`,
    `const MAX_RESPONSE_BYTES = ${String(OPENCODE_NATIVE_POLICY_MAX_RESPONSE_BYTES)};`,
    `const MAX_MESSAGE_CHARS = ${String(OPENCODE_NATIVE_POLICY_MAX_MESSAGE_CHARS)};`,
    `const WAIT_MS = ${String(OPENCODE_NATIVE_POLICY_WAIT_MS)};`,
    `const DENY_MESSAGE = ${JSON.stringify(DENY_MESSAGE)};`,
    `const OVERSIZED_MESSAGE = ${JSON.stringify(OVERSIZED_MESSAGE)};`,
    `const NESTED_DIRECT_MESSAGE = ${JSON.stringify(NESTED_DIRECT_MESSAGE)};`,
    `const NESTED_DIRECT_ACTION = ${JSON.stringify(NESTED_DIRECT_ACTION)};`,
    `const ENV_DENYLIST = new Set(${JSON.stringify(OPENCODE_NATIVE_SHELL_ENV_DENYLIST)});`,
    `const CODE_MODE_GOVERNED = new Set(${JSON.stringify(OPENCODE_CODE_MODE_GOVERNED_TOOLS)});`,
    `const PROGRAM_REVIEWED = ${JSON.stringify(programReviewed)};`,
    "const endpoint = process.env.KEIKO_TOOL_FACADE_URL;",
    "const capability = process.env.KEIKO_TOOL_FACADE_CAPABILITY;",
    "const runId = process.env.KEIKO_CODING_RUN_ID;",
    ...modeFlagsSource(),
    ...patchBytesSource(),
    ...managementSource(),
    ...metadataPathSource(),
    ...editNoteSource(),
    ...shellCallSource(),
    ...policyResourceSource(),
    "function source(value) {",
    '  if (!value || typeof value !== "object" || value.type !== "tool") return null;',
    '  return { type: "tool", messageID: String(value.messageID ?? ""), id: String(value.id ?? "") };',
    "}",
  ];
}

function policyResourceSource(): readonly string[] {
  return [
    "function boundedResources(resources) {",
    "  if (resources === undefined || resources === null) return [];",
    "  if (!Array.isArray(resources) || resources.length > MAX_RESOURCES) return null;",
    '  if (resources.some((value) => typeof value !== "string" || value.length > MAX_RESOURCE_CHARS)) return null;',
    "  return resources;",
    "}",
    "// A Code Mode program is reviewed as its own text, split at line breaks into the bounded",
    "// resources a human approves; a line too long to review stays whole, so the bounds refuse it.",
    "function programResources(input) {",
    '  const code = input && typeof input.code === "string" ? input.code : "";',
    "  const chunks = [];",
    '  let current = "";',
    String.raw`  for (const line of code.split("\n")) {`,
    String.raw`    const joined = current.length === 0 ? line : current + "\n" + line;`,
    "    if (joined.length <= MAX_RESOURCE_CHARS) { current = joined; continue; }",
    "    if (current.length > 0) chunks.push(current);",
    "    current = line;",
    "  }",
    "  if (current.trim().length > 0) chunks.push(current);",
    "  return chunks;",
    "}",
  ];
}

/** The paths a permission's metadata names, bounded like every resource. */
function metadataPathSource(): readonly string[] {
  return [
    "function searchPath(event) {",
    '  const path = event.metadata && typeof event.metadata === "object" ? event.metadata.path : undefined;',
    '  return typeof path === "string" && path.length > 0 && path.length <= MAX_RESOURCE_CHARS ? path : undefined;',
    "}",
    "// The producer's external directory ask names only the directory; the path a `read` call",
    "// names is kept from the call itself, before it runs, so the card names the file (C08).",
    "const READ_TARGETS = new Map();",
    "const NOTED_CALLS_MAX = 64;",
    'function callKey(sessionID, messageID, id) { return JSON.stringify([String(sessionID ?? ""), String(messageID ?? ""), String(id ?? "")]); }',
    "function noteReadTarget(event) {",
    '  if (event.tool !== "read" || !event.input || typeof event.input !== "object") return;',
    "  const path = event.input.path;",
    '  if (typeof path !== "string" || path.length === 0 || path.length > MAX_RESOURCE_CHARS) return;',
    "  remember(READ_TARGETS, callKey(event.sessionID, event.messageID, event.id), path);",
    "}",
    "function remember(calls, key, value) {",
    "  calls.delete(key);",
    "  calls.set(key, value);",
    "  for (const oldest of calls.keys()) {",
    "    if (calls.size <= NOTED_CALLS_MAX) break;",
    "    calls.delete(oldest);",
    "  }",
    "}",
    "function externalTarget(event) {",
    '  if (String(event.action) !== "external_directory") return undefined;',
    "  const call = source(event.source);",
    "  return call === null ? undefined : READ_TARGETS.get(callKey(event.sessionID, call.messageID, call.id));",
    "}",
  ];
}

/** What a permission's metadata does not say about the edit it belongs to, noted from the call. */
function editNoteSource(): readonly string[] {
  return [
    "// `write` asks with a diff that leaves out a byte order mark it is about to write, and `patch`",
    "// with one that lost its common indentation: the server has to know both to judge the diff.",
    "const EDIT_NOTES = new Map();",
    "function editNote(event) {",
    '  if (event.tool === "patch") return { reindented: true };',
    '  const content = event.tool === "write" ? event.input?.content : undefined;',
    String.raw`  return typeof content === "string" && content.startsWith("\uFEFF") ? { byteOrderMark: true } : undefined;`,
    "}",
    "function noteEdit(event) {",
    "  const note = editNote(event);",
    "  if (note !== undefined) remember(EDIT_NOTES, callKey(event.sessionID, event.messageID, event.id), note);",
    "}",
    "function notedEdit(event) {",
    "  const call = source(event.source);",
    "  return call === null ? undefined : EDIT_NOTES.get(callKey(event.sessionID, call.messageID, call.id));",
    "}",
  ];
}

function shellCallSource(): readonly string[] {
  return [
    "// The whole line and directory of a shell call: the permission question names only parts of it.",
    "const SHELL_CALLS = new Map();",
    "function noteShellCall(event) {",
    '  if (event.tool !== "shell" || !event.input) return;',
    "  const key = callKey(event.sessionID, event.messageID, event.id);",
    "  const seen = SHELL_CALLS.get(key) ?? { lines: new Set(), directories: new Set() };",
    "  const { command, workdir } = event.input;",
    "  // What cannot be sent whole is sent as an empty line, which the policy refuses.",
    '  const directory = typeof workdir === "string" ? workdir : "";',
    '  const whole = typeof command === "string" && command.length <= MAX_SHELL_LINE_CHARS && directory.length <= MAX_RESOURCE_CHARS;',
    '  seen.lines.add(whole ? command : "");',
    '  seen.directories.add(whole ? directory : "");',
    "  remember(SHELL_CALLS, key, seen);",
    "}",
    "function shellCall(event) {",
    '  const call = String(event.action) === "shell" ? source(event.source) : null;',
    "  const seen = call === null ? undefined : SHELL_CALLS.get(callKey(event.sessionID, call.messageID, call.id));",
    "  if (seen === undefined) return {};",
    "  return { shellLines: [...seen.lines].slice(0, 2), shellDirectories: [...seen.directories].slice(0, 2) };",
    "}",
    "// A file planted in the task folder must not make a later command run it: Git opens a bare",
    "// repository only when named and starts no monitor.",
    "function useInstalledPrograms(env) {",
    "  const count = Number(env.GIT_CONFIG_COUNT);",
    "  const first = Number.isSafeInteger(count) && count > 0 ? count : 0;",
    '  const settings = [["safe.bareRepository", "explicit"], ["core.fsmonitor", "false"]];',
    "  settings.forEach(([key, value], index) => {",
    '    env["GIT_CONFIG_KEY_" + (first + index)] = key;',
    '    env["GIT_CONFIG_VALUE_" + (first + index)] = value;',
    "  });",
    "  env.GIT_CONFIG_COUNT = String(first + settings.length);",
    "}",
  ];
}

function managementSource(): readonly string[] {
  return [
    ...scheduleSource(),
    "// A session move is reviewed by the directory it names and the session it moves (absent: the",
    "// calling one), a rename by the title it sets, a new worktree by the name it is given.",
    "function managementResources(tool, input) {",
    '  if (!input || typeof input !== "object") return [];',
    `  const value = tool === ${JSON.stringify(OPENCODE_CODE_MODE_SESSION_MOVE)} ? input.directory : tool === ${JSON.stringify(OPENCODE_CODE_MODE_SESSION_RENAME)} ? input.title : tool === ${JSON.stringify(OPENCODE_CODE_MODE_WORKTREE_CREATE)} ? input.name : undefined;`,
    '  return typeof value === "string" ? [value] : [];',
    "}",
    "function managementTarget(tool, input) {",
    `  if ((tool !== ${JSON.stringify(OPENCODE_CODE_MODE_SESSION_MOVE)} && tool !== ${JSON.stringify(OPENCODE_CODE_MODE_SESSION_RENAME)}) || !input || typeof input !== "object") return null;`,
    "  return input.sessionID === undefined ? null : input.sessionID;",
    "}",
  ];
}

function scheduleSource(): readonly string[] {
  return [
    `const SCHEDULE_PERMISSION = ${JSON.stringify(OPENCODE_CODE_MODE_SCHEDULE)};`,
    `const SCHEDULE_TOOLS = ${JSON.stringify(OPENCODE_SCHEDULE_TOOLS)};`,
    "// An automation change is reviewed by its operation, then what it would do: a new one by its",
    "// time and the prompt it would send, split like a program; any other change by the automation id.",
    "// Only a prompt to the task itself on a time, an interval or a cron is a scheduled wake. A shell",
    "// command, a Code Mode program, an MCP event watch or a prompt naming another recipient would run",
    "// without a person, so such a creation names its refusal alone, which the policy refuses.",
    "// The keys of the reviewed 2.4.1 request (`Automation.Request`): anything else could name another",
    "// recipient or working folder in a later runtime, so a creation that carries one is refused.",
    `const SCHEDULE_SHAPE = ${JSON.stringify(SCHEDULE_REQUEST_SHAPE)};`,
    "function onlyKeys(value, keys) {",
    "  return Object.keys(value).every((key) => keys.includes(key));",
    "}",
    "function scheduleResources(operation, input) {",
    '  const value = input && typeof input === "object" ? input : {};',
    '  if (operation !== "create") return [operation, String(value.id ?? "")];',
    '  const trigger = value.trigger && typeof value.trigger === "object" ? value.trigger : {};',
    '  const action = value.action && typeof value.action === "object" ? value.action : {};',
    '  if (trigger.type !== "at" && trigger.type !== "every" && trigger.type !== "cron") return [operation, "refused:trigger"];',
    '  if (action.type !== "prompt") return [operation, "refused:action"];',
    '  if (action.to !== undefined) return [operation, "refused:target"];',
    '  if (!onlyKeys(value, SCHEDULE_SHAPE.request) || !onlyKeys(trigger, SCHEDULE_SHAPE[trigger.type]) || !onlyKeys(action, SCHEDULE_SHAPE.prompt) || typeof action.prompt !== "string") return [operation, "refused:shape"];',
    '  const timing = ["when:" + JSON.stringify(trigger)];',
    '  if (value.expires !== undefined) timing.push("expires:" + JSON.stringify(value.expires));',
    '  if (typeof value.name === "string") timing.push("name:" + value.name);',
    "  return [operation, ...timing, ...programResources({ code: action.prompt })];",
    "}",
  ];
}

function patchBytesSource(): readonly string[] {
  return [
    "const ENCODER = new TextEncoder();",
    `const MAX_CHANGE_BYTES = ${String(GOVERNED_PATCH_MAX_BYTES)};`,
    `const MAX_CHANGES = ${String(OPENCODE_NATIVE_EDIT_MAX_CHANGES)};`,
    `const MAX_CHANGE_FILE_CHARS = ${String(OPENCODE_NATIVE_EDIT_MAX_FILE_CHARS)};`,
    `const MAX_CHANGE_JSON_CHARS = ${String(2 * GOVERNED_PATCH_MAX_BYTES)};`,
    "// The size of the unified diff the producer computed for a proposed edit; the run is charged with it.",
    "// No diff means the edit cannot apply; one this plugin cannot measure is reported as -1, which",
    "// the server refuses, so a changed producer is refused rather than left uncharged.",
    "function patchBytes(event) {",
    '  if (String(event.action) !== "edit") return null;',
    '  const metadata = event.metadata && typeof event.metadata === "object" ? event.metadata : undefined;',
    "  if (!metadata) return null;",
    '  const parts = Array.isArray(metadata.files) ? metadata.files.map((file) => (file && typeof file === "object" ? file.patch : undefined)) : [metadata.diff].flat();',
    '  if (parts.length === 0 || parts.some((part) => typeof part !== "string")) return -1;',
    "  return parts.reduce((total, part) => total + ENCODER.encode(part).length, 0);",
    "}",
    "// The diff itself, for the person who decides; the text is what patchBytes measured. null when",
    "// it cannot be shown as a whole: the server then refuses to ask instead of asking blindly.",
    "function changes(event) {",
    "  const bytes = patchBytes(event);",
    "  const files = event.metadata?.files;",
    "  if (bytes === null || bytes < 0 || bytes > MAX_CHANGE_BYTES || !Array.isArray(files) || files.length > MAX_CHANGES) return null;",
    '  if (files.some((file) => typeof file.file !== "string" || file.file.length > MAX_CHANGE_FILE_CHARS || typeof file.status !== "string")) return null;',
    "  const note = notedEdit(event);",
    "  const list = files.map(({ file, status, patch }) => ({ file, status, patch, ...note }));",
    "  return JSON.stringify(list).length > MAX_CHANGE_JSON_CHARS ? null : list;",
    "}",
    "// The content the producer computed the diff from, taken before the ask can wait anywhere: the",
    "// server compares it with the files before it asks and once more before the edit is written.",
    "// The producer names a file relative to the directory its session works in.",
    "async function changeBase(list, resources, directory) {",
    "  if (list === null) return null;",
    '  const { createHash } = await import("node:crypto");',
    '  const { readFile } = await import("node:fs/promises");',
    '  const { resolve } = await import("node:path");',
    "  const files = [...new Set([...resources, ...list.map(({ file }) => file)])];",
    "  return await Promise.all(files.map(async (file) => {",
    "    try {",
    '      const content = await readFile(resolve(directory ?? process.env.KEIKO_CODING_WORKSPACE_ROOT ?? "", file));',
    '      return { file, digest: createHash("sha256").update(content).digest("hex") };',
    "    } catch (error) {",
    `      return { file, digest: error?.code === "ENOENT" || error?.code === "ENOTDIR" ? ${JSON.stringify(OPENCODE_NATIVE_EDIT_ABSENT)} : null };`,
    "    }",
    "  }));",
    "}",
  ];
}

function policyEvaluationSource(): readonly string[] {
  return [
    "async function evaluate(event, directory) {",
    '  const refusal = { effect: "deny", message: DENY_MESSAGE };',
    "  if (!endpoint || !capability || !runId) return refusal;",
    "  const resources = boundedResources(event.resources);",
    '  if (resources === null) return { effect: "deny", message: OVERSIZED_MESSAGE };',
    "  try {",
    "    const list = changes(event);",
    "    const base = await changeBase(list, resources, directory);",
    '    const body = JSON.stringify({ action: ACTION, runId, sessionID: event.sessionID, directory, agent: typeof event.agent === "string" ? event.agent : null, permission: String(event.action), resources, source: source(event.source), searchPath: searchPath(event), externalTarget: externalTarget(event), patchBytes: patchBytes(event), changes: list, base, targetSessionID: event.targetSessionID ?? null, configured: event.effect, mcpInput: mcpInput(event), ...shellCall(event) });',
    // Bun ends a fetch that receives nothing for 5 minutes unless `timeout: false` is set; a human
    // approval may take up to an hour, so the AbortSignal above is the only bound (2026-11-29).
    '    const response = await facadeFetch(endpoint, { method: "POST", redirect: "manual", timeout: false, signal: AbortSignal.timeout(WAIT_MS), headers: { Authorization: "Bearer " + capability, "Content-Type": "application/json" }, body });',
    '    if (!response.ok || response.type === "opaqueredirect") return refusal;',
    "    const text = await response.text();",
    "    if (text.length > MAX_RESPONSE_BYTES) return refusal;",
    "    const result = JSON.parse(text);",
    '    if (!result || (result.effect !== "allow" && result.effect !== "deny")) return refusal;',
    '    const message = typeof result.message === "string" ? result.message.slice(0, MAX_MESSAGE_CHARS) : undefined;',
    "    return message === undefined ? { effect: result.effect } : { effect: result.effect, message };",
    "  } catch {",
    "    return refusal;",
    "  }",
    "}",
  ];
}

function mappedPermissionFilter(mcp: boolean, windowsShell: boolean): readonly string[] {
  if (!windowsShell) return mcp ? ["      if (!isMcpTool(event.action)) return;"] : [];
  return [
    mcp
      ? '      if (event.action !== "shell" && !isMcpTool(event.action)) return;'
      : '      if (event.action !== "shell") return;',
  ];
}

function pluginBodySource(mcpOnly: boolean, windowsShell: boolean): readonly string[] {
  const permissionHook = [
    "export default {",
    '  id: "keiko.native-policy",',
    "  async setup(ctx) {",
    '    await ctx.permission.hook("evaluate", async (event) => {',
    "      // An earlier hook's deny stands: this hook can only keep or narrow the configured effect.",
    '      if (event.effect === "deny") return;',
    ...mappedPermissionFilter(mcpOnly, windowsShell),
    "      const decision = await evaluate(event, ctx.location?.directory);",
    "      event.effect = decision.effect;",
    "      if (decision.effect === 'allow') bindGitHubNativeCall(event);",
    "      if (decision.message !== undefined) event.message = decision.message;",
    "    });",
  ];
  return [
    ...permissionHook,
    ...(mcpOnly && !windowsShell ? [] : nativeEffectHooksSource(windowsShell)),
    "  },",
    "};",
  ];
}

function nativeEffectHooksSource(windowsShell: boolean): readonly string[] {
  return [
    '    await ctx.shell.hook("create.before", (event) => {',
    "      for (const name of Object.keys(event.env ?? {})) {",
    // Windows reads an environment name without its case, so the strip does too.
    windowsShell
      ? "        const key = name.toUpperCase();"
      : '        const key = process.platform === "win32" ? name.toUpperCase() : name;',
    '        if (ENV_DENYLIST.has(key) || key.startsWith("KEIKO_")) delete event.env[name];',
    "      }",
    "      // The runtime's own package manager stays offline; a shell may reach registries at Full access",
    "      // or, below it, only the relay that a bound npm registry of the person names.",
    windowsShell
      ? '      if (event.env) event.env.npm_config_offline = "true";'
      : "      if ((fullAccess || npmRelayBound) && event.env) delete event.env.npm_config_offline;",
    '      if (process.platform === "win32" && event.env) useInstalledPrograms(event.env);',
    "    });",
    '    await ctx.tool.hook("execute.after", (event) => filterResult(ctx, event));',
    "    // Code Mode stays available. The producer asserts no permission for a Code Mode program",
    "    // (`execute`) nor for the nested management tools that change state, so the same policy",
    "    // decides them here; a refusal blocks the call with the policy's message.",
    '    await ctx.tool.hook("execute.before", async (event) => {',
    // A direct tool belongs outside Code Mode. The producer handles absent tool info itself.
    '      if (event.codemode === true && event.tool !== "execute" && event.info?.options?.codemode === false) {',
    '        await evaluate({ sessionID: event.sessionID, agent: event.agent, action: NESTED_DIRECT_ACTION, resources: [event.tool], targetSessionID: null, effect: "ask", source: { type: "tool", messageID: event.messageID, id: event.id } });',
    "        throw new Error(NESTED_DIRECT_MESSAGE);",
    "      }",
    "      noteReadTarget(event);",
    "      noteEdit(event);",
    "      noteShellCall(event);",
    "      // An automation tool this list does not know (a later runtime's update or run-now) is decided",
    "      // under its own name, which the policy refuses; only the listing reads without a decision.",
    '      const scheduleOperation = Object.hasOwn(SCHEDULE_TOOLS, event.tool) ? SCHEDULE_TOOLS[event.tool] : String(event.tool).startsWith("automation_") && event.tool !== "automation_list" ? String(event.tool).slice("automation_".length) : undefined;',
    "      if (scheduleOperation !== undefined) {",
    '        const decision = await evaluate({ sessionID: event.sessionID, agent: event.agent, action: SCHEDULE_PERMISSION, resources: scheduleResources(scheduleOperation, event.input), targetSessionID: null, effect: "ask", source: { type: "tool", messageID: event.messageID, id: event.id } });',
    '        if (decision.effect !== "allow") throw new Error(decision.message ?? DENY_MESSAGE);',
    "        return;",
    "      }",
    '      if (event.tool !== "execute" && !CODE_MODE_GOVERNED.has(event.tool)) return;',
    '      const resources = event.tool === "execute" ? (PROGRAM_REVIEWED ? programResources(event.input) : []) : managementResources(event.tool, event.input);',
    '      const decision = await evaluate({ sessionID: event.sessionID, agent: event.agent, action: event.tool, resources, targetSessionID: managementTarget(event.tool, event.input), effect: "ask", source: { type: "tool", messageID: event.messageID, id: event.id } });',
    '      if (decision.effect !== "allow") throw new Error(decision.message ?? DENY_MESSAGE);',
    "    });",
  ];
}
