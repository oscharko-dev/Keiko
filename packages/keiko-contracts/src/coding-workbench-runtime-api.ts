import {
  CODING_WORKBENCH_MODEL_SOURCES,
  type CodingWorkbenchConnectorScope,
  CODING_WORKBENCH_MODES,
  CODING_WORKBENCH_OPERATOR_DECISIONS,
  CODING_WORKBENCH_RUNTIME_SOURCES,
  isCodingWorkbenchModeWidening,
  isCodingWorkbenchRefusedProjectAgents,
  isCodingWorkbenchReplacedAgentModels,
  resolveEffectiveCodingWorkbenchMode,
  type CodingWorkbenchAuxiliaryStatus,
  type CodingWorkbenchContentTrust,
  type CodingWorkbenchModelSource,
  type CodingWorkbenchOperatorDecision,
  type CodingWorkbenchMode,
  type CodingWorkbenchPermissionRequest,
  type CodingWorkbenchRuntimeEventKind,
  type CodingWorkbenchRuntimeSource,
  type CodingWorkbenchValidationResult,
  type CodingWorkbenchVerificationSummary,
  type CodingWorkbenchNativeRetry,
  type CodingWorkbenchRefusedProjectAgent,
  type CodingWorkbenchReplacedAgentModel,
} from "./coding-workbench.js";
import { validateCodingWorkbenchPermissionRequest } from "./coding-workbench-validation.js";
import {
  exactKeys,
  invalid,
  isCodingWorkbenchVerificationSummary,
  isOneOf,
  isRecord,
  result,
  sseEventKeys,
  validateSafeId,
  validateSseEventFields,
  validateStrictUtcInstant,
  validateUntrustedDisplayText,
  channelEnvelopeErrors,
  boundedListErrors,
} from "./coding-workbench-runtime-api-validation.js";
import { EDITOR_VERIFICATION_KINDS } from "./editor-verification.js";
import {
  CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
  CODING_WORKBENCH_RUNTIME_FAILURE_CODES,
  CODING_WORKBENCH_RUNTIME_STATE_NAMES,
  type CodingWorkbenchIssueBinding,
  type CodingWorkbenchRuntimeFailureCode,
  type CodingWorkbenchRuntimeStateName,
} from "./coding-workbench-runtime.js";
import {
  CODING_WORKBENCH_STOP_CAUSES,
  CODING_WORKBENCH_UNPROTECTED_REASONS,
  CODING_WORKBENCH_VERIFICATION_GAP_DETAILS,
  CODING_WORKBENCH_VERIFICATION_GAPS,
  type CodingWorkbenchGatewayEventKind,
  type CodingWorkbenchStopCause,
  type CodingWorkbenchTurnFailureCode,
  type CodingWorkbenchUnprotectedReason,
  type CodingWorkbenchVerificationGap,
  type CodingWorkbenchVerificationGapDetail,
} from "./coding-workbench-runtime-constants.js";
import { MODEL_REASONING_EFFORTS, type ModelReasoningEffort } from "./gateway.js";
import { isChatJiraPodId, MAX_LOCAL_KNOWLEDGE_SOURCES } from "./bff-wire.js";
import { isMcpServerName, MCP_SERVER_MAX } from "./mcp-servers.js";
export {
  CODING_SESSION_READ_FAILURE_CODES,
  CODING_WORKBENCH_GATEWAY_EVENT_KINDS,
  CODING_WORKBENCH_STOP_CAUSES,
  CODING_WORKBENCH_UNPROTECTED_REASONS,
  CODING_WORKBENCH_VERIFICATION_GAP_DETAILS,
  CODING_WORKBENCH_VERIFICATION_GAPS,
  type CodingWorkbenchGatewayEventKind,
  type CodingWorkbenchStopCause,
  type CodingWorkbenchTurnFailureCode,
  type CodingWorkbenchUnprotectedReason,
  type CodingWorkbenchVerificationGap,
  type CodingWorkbenchVerificationGapDetail,
} from "./coding-workbench-runtime-constants.js";
import { validateCodingWorkbenchIssueBinding } from "./coding-workbench-issue-binding.js";
export { CODING_WORKBENCH_ISSUE_NUMBER_MAX } from "./coding-workbench-issue-binding.js";
import { GITHUB_ISSUE_REFERENCE_MAX_CHARS } from "./github-issue-reference.js";
import { isVerifiedCommitResult, type VerifiedCommitResult } from "./verified-commit.js";
import {
  isDraftDeliveryIssueBinding,
  isDraftDeliveryRecord,
  isIssueBoundDraftDeliveryRecord,
  type DraftDeliveryBinding,
  type DraftDeliveryRecord,
} from "./draft-delivery.js";
import { isReadinessSnapshot, type ReadinessSnapshot } from "./git-ci-readiness.js";
import {
  isWorkbenchDescriptionStatus,
  type WorkbenchDescriptionStatus,
} from "./workbench-description-status.js";

/** Browser-level preference, deliberately not an adapter, model, profile, or endpoint selector. */
export type CodingWorkbenchRuntimePreference = "managed-gateway" | "codex-subscription";

export const CODING_WORKBENCH_RUNTIME_PREFERENCES: readonly CodingWorkbenchRuntimePreference[] =
  Object.freeze(["managed-gateway", "codex-subscription"] as const);

/**
 * The built-in primary agents an operator may select for a Coding Workbench turn, as in standalone
 * OpenCode (Tab switches between them). `build` is the default agent every run starts under; `plan`
 * is OpenCode's own read-only agent: its shipped policy denies edits except its own plan file, so
 * it narrows what the turn may do and never widens authority.
 */
export type CodingWorkbenchBuiltInAgent = "build" | "plan";

export const CODING_WORKBENCH_AGENTS: readonly CodingWorkbenchBuiltInAgent[] = Object.freeze([
  "build",
  "plan",
] as const);

/**
 * The primary agent a turn runs under: a built-in, or on the native profile a custom primary agent
 * the run's runtime lists right now (#3903 AC1), a repository or configured agent whose mode is
 * `primary` or `all`. A custom one is named by its bounded agent name and the server confirms it
 * against the run's live listing before it switches; the run's mode still decides every action.
 * The intersection keeps the built-in names as literals beside every other name.
 */
export type CodingWorkbenchAgent = CodingWorkbenchBuiltInAgent | (string & Record<never, never>);

/** The agent every run starts under and the one an absent `agent` field means. */
export const DEFAULT_CODING_WORKBENCH_AGENT: CodingWorkbenchBuiltInAgent = "build";

export function isCodingWorkbenchBuiltInAgent(
  value: unknown,
): value is CodingWorkbenchBuiltInAgent {
  return isOneOf(value, CODING_WORKBENCH_AGENTS);
}

// Names a custom primary agent can never carry: the runtime's built-in subagents and hidden agents,
// and any spelling of a built-in primary agent other than its own. Selecting one of them as the
// primary agent is never a choice the runtime offers (#3897).
const CODING_WORKBENCH_RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set([
  "build",
  "plan",
  "general",
  "explore",
  "compaction",
  "title",
  "summary",
]);

/**
 * A built-in agent, or a well-formed custom primary agent name that no built-in or reserved agent
 * carries in any spelling. Whether such an agent exists is the run's own live listing.
 */
export function isCodingWorkbenchAgent(value: unknown): value is CodingWorkbenchAgent {
  if (isCodingWorkbenchBuiltInAgent(value)) return true;
  return (
    isCodingWorkbenchMentionName(value) &&
    !CODING_WORKBENCH_RESERVED_AGENT_NAMES.has(value.toLowerCase())
  );
}

/**
 * How a message sent WHILE a turn runs reaches the run's session, as in standalone OpenCode
 * (`POST /api/session/{sessionID}/prompt`, `delivery`). `steer` injects it into the running turn at
 * its next step boundary; `queue` delivers it after the turn's current work. A closed vocabulary:
 * the browser cannot name an arbitrary OpenCode delivery mode. Absent means an ordinary follow-up.
 */
export type CodingWorkbenchPromptDelivery = "steer" | "queue";

export const CODING_WORKBENCH_PROMPT_DELIVERIES: readonly CodingWorkbenchPromptDelivery[] =
  Object.freeze(["steer", "queue"] as const);

export function isCodingWorkbenchPromptDelivery(
  value: unknown,
): value is CodingWorkbenchPromptDelivery {
  return isOneOf(value, CODING_WORKBENCH_PROMPT_DELIVERIES);
}

/**
 * A workspace file the human attached to a prompt with `@`. The browser names the file by its path
 * RELATIVE to the run's workspace root and never sends an absolute path or a URI: the server
 * resolves it against the run's own workspace, refuses anything that is not a plain, contained,
 * non-sensitive text file, and only then maps it to the runtime's attachment (ADR-0137 D10).
 */
export interface CodingWorkbenchPromptWorkspaceReference {
  readonly path: string;
}

/**
 * An image or PDF the human added to a prompt from outside the workspace (a button, a drop or a
 * paste): its bytes inline, base64, and the file's own name. The browser's type claim is never sent:
 * the server decides the medium from the bytes' signature, and refuses anything that is not an image
 * or PDF the run's model declares it accepts, within the same per-file and per-run bounds as `@`.
 */
export interface CodingWorkbenchPromptAttachedFile {
  readonly attached: {
    readonly name: string;
    readonly data: string;
  };
}

/** One file a prompt carries: a workspace file named with `@`, or an attached image or PDF. */
export type CodingWorkbenchPromptReference =
  CodingWorkbenchPromptWorkspaceReference | CodingWorkbenchPromptAttachedFile;

export function isCodingWorkbenchPromptAttachedFile(
  reference: CodingWorkbenchPromptReference,
): reference is CodingWorkbenchPromptAttachedFile {
  return "attached" in reference;
}

/** One attached file's bound, before base64: the runtime's own bound for one image or PDF. */
export const CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES = 512 * 1024;
/**
 * One attached file sent as its text (any file that is not an image or a PDF the model reads), in
 * UTF-8 bytes: the bound of one `@` workspace text file. What one prompt's text files add up to is
 * three of them.
 */
export const CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES = 64 * 1024;
export const CODING_WORKBENCH_PROMPT_TEXT_MAX_BYTES =
  3 * CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES;
/**
 * What all the files a run's prompts attach may add up to. Every attachment stays in the session's
 * history and the Workbench reads that history back whole, so the sum is bounded; the browser checks
 * it before sending, the server decides.
 */
export const CODING_WORKBENCH_PROMPT_RUN_FILES_MAX_BYTES = 1024 * 1024;
export const CODING_WORKBENCH_PROMPT_ATTACHMENT_NAME_MAX_CHARS = 255;
const CODING_WORKBENCH_PROMPT_ATTACHMENT_DATA_MAX_CHARS =
  4 * Math.ceil(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES / 3);
/**
 * The body a request that carries a prompt (start, retry, follow-up) may have. A run's attached
 * files are bounded at 1 MiB by the server; base64 and the JSON around it fit in twice that.
 */
export const CODING_WORKBENCH_PROMPT_REQUEST_MAX_BYTES = 2 * 1024 * 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

/** A file's own name: one bounded path segment without a separator or a control character. */
export function isCodingWorkbenchPromptAttachmentName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= CODING_WORKBENCH_PROMPT_ATTACHMENT_NAME_MAX_CHARS &&
    !value.includes("/") &&
    !value.includes("\\") &&
    value !== "." &&
    value !== ".." &&
    !containsControlCharacter(value)
  );
}

// The bound is on the decoded bytes: 512 KiB and 512 KiB + 1 both encode to the same length, so the
// length alone admits one byte too many. The decoded size follows from the length and the padding.
function isAttachmentData(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CODING_WORKBENCH_PROMPT_ATTACHMENT_DATA_MAX_CHARS &&
    BASE64.test(value) &&
    decodedBase64Bytes(value) <= CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES
  );
}

function decodedBase64Bytes(encoded: string): number {
  let padding = 0;
  if (encoded.endsWith("==")) padding = 2;
  else if (encoded.endsWith("=")) padding = 1;
  return (encoded.length / 4) * 3 - padding;
}

/** At most this many files ride on one prompt. */
export const CODING_WORKBENCH_PROMPT_REFERENCES_MAX = 16;
export const CODING_WORKBENCH_PROMPT_REFERENCE_PATH_MAX_CHARS = 1024;
const CODING_WORKBENCH_PROMPT_REFERENCE_SEGMENT_MAX_CHARS = 255;
const DRIVE_LETTER_PREFIX = /^[A-Za-z]:/u;

function referenceSegmentAdmitted(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= CODING_WORKBENCH_PROMPT_REFERENCE_SEGMENT_MAX_CHARS &&
    segment !== "." &&
    segment !== ".."
  );
}

/**
 * Transport shape of one reference path, decided without touching a filesystem: a bounded POSIX
 * path relative to the workspace root, with no empty, `.` or `..` segment, no backslash, no control
 * character and no absolute or drive-letter spelling. Whether the path names a contained, readable
 * text file is the server's decision against the run's workspace.
 */
export function isCodingWorkbenchPromptReferencePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CODING_WORKBENCH_PROMPT_REFERENCE_PATH_MAX_CHARS &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !DRIVE_LETTER_PREFIX.test(value) &&
    !containsControlCharacter(value) &&
    value.split("/").every(referenceSegmentAdmitted)
  );
}

export function parseCodingWorkbenchPromptReferences(
  value: unknown,
): CodingWorkbenchValidationResult<readonly CodingWorkbenchPromptReference[]> {
  if (!Array.isArray(value)) return invalid("references must be an array");
  const errors: string[] = [];
  if (value.length === 0 || value.length > CODING_WORKBENCH_PROMPT_REFERENCES_MAX) {
    errors.push(
      `references must hold 1 to ${String(CODING_WORKBENCH_PROMPT_REFERENCES_MAX)} files`,
    );
  }
  const seen = new Set<string>();
  value.forEach((entry: unknown, index) => {
    errors.push(...referenceEntryErrors(entry, index, seen));
  });
  return result(value, errors);
}

function referenceEntryErrors(entry: unknown, index: number, seen: Set<string>): string[] {
  const path = `references[${String(index)}]`;
  if (!isRecord(entry)) return [`${path} must be an object`];
  if (Object.hasOwn(entry, "attached")) return attachedEntryErrors(entry, path);
  const errors = exactKeys(entry, ["path"], path);
  if (!isCodingWorkbenchPromptReferencePath(entry.path)) {
    errors.push(`${path}.path must be a bounded workspace-relative path`);
  } else if (seen.has(entry.path)) {
    errors.push(`${path}.path repeats an earlier reference`);
  } else {
    seen.add(entry.path);
  }
  return errors;
}

function attachedEntryErrors(entry: Record<string, unknown>, path: string): string[] {
  const errors = exactKeys(entry, ["attached"], path);
  const attached = entry.attached;
  if (!isRecord(attached)) return [...errors, `${path}.attached must be an object`];
  errors.push(...exactKeys(attached, ["name", "data"], `${path}.attached`));
  if (!isCodingWorkbenchPromptAttachmentName(attached.name)) {
    errors.push(`${path}.attached.name must be a bounded file name`);
  }
  if (!isAttachmentData(attached.data)) {
    errors.push(`${path}.attached.data must be bounded base64`);
  }
  return errors;
}

/**
 * A slash command a native run offers, as the runtime lists it (`GET /api/command`, ADR-0137 D10):
 * the name the operator types after `/` and the one-line description the runtime gives it. Both are
 * untrusted display text from the runtime, bounded here so a hostile or malformed listing can never
 * reach the browser unbounded. A command is a server-authored prompt template; naming one grants
 * nothing, and every effect it causes still passes the run's own policy.
 */
export interface CodingWorkbenchCommand {
  readonly name: string;
  readonly description?: string | undefined;
}

/** At most this many commands ride one listing. */
export const CODING_WORKBENCH_COMMANDS_MAX = 64;
export const CODING_WORKBENCH_COMMAND_NAME_MAX_CHARS = 64;
export const CODING_WORKBENCH_COMMAND_DESCRIPTION_MAX_CHARS = 200;
const CODING_WORKBENCH_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

/**
 * The commands every native run starts with: the runtime's own built-ins (`init`, guided AGENTS.md
 * setup, and `review`, review of the changes), pinned by the original-runtime proof. They let the
 * composer of a new task offer a `/` menu before any run, and so any runtime, exists to list
 * commands; the run's own listing stays the authority once it does.
 */
export const CODING_WORKBENCH_BUILT_IN_COMMAND_NAMES: readonly string[] = Object.freeze([
  "init",
  "review",
]);

/** Transport shape of a command name: bounded, no whitespace, no path or control character. */
export function isCodingWorkbenchCommandName(value: unknown): value is string {
  return typeof value === "string" && CODING_WORKBENCH_COMMAND_NAME.test(value);
}

/**
 * The command a start or a follow-up names: only the name, never the template. The text after the
 * command is the request's `taskIntent`. Whether the run's runtime lists the name is the server's
 * decision when the turn is dispatched.
 */
export interface CodingWorkbenchCommandRequest {
  readonly name: string;
}

export function parseCodingWorkbenchCommandRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchCommandRequest> {
  if (!isRecord(value)) return invalid("command must be an object");
  const errors = exactKeys(value, ["name"], "command");
  if (!isCodingWorkbenchCommandName(value.name)) {
    errors.push("command.name must be a bounded command name");
  }
  return result(value, errors);
}

function commandEntryErrors(entry: unknown, index: number, seen: Set<string>): string[] {
  const path = `commands[${String(index)}]`;
  if (!isRecord(entry)) return [`${path} must be an object`];
  const errors = exactKeys(entry, ["name", "description"], path);
  if (!isCodingWorkbenchCommandName(entry.name)) {
    errors.push(`${path}.name must be a bounded command name`);
  } else if (seen.has(entry.name)) {
    errors.push(`${path}.name repeats an earlier command`);
  } else {
    seen.add(entry.name);
  }
  if (
    entry.description !== undefined &&
    !validateUntrustedDisplayText(entry.description, CODING_WORKBENCH_COMMAND_DESCRIPTION_MAX_CHARS)
  ) {
    errors.push(`${path}.description must be bounded display text`);
  }
  return errors;
}

/**
 * The native agents and skills a prompt may mention (S15, #3906), as the run's runtime lists them:
 * `@name` names a subagent the runtime offers, `$id` one of its skills. An entry is the runtime's
 * own untrusted display text, bounded here like a command. Mentioning one asks the runtime to
 * involve it, exactly as its own interface does; it grants nothing, and every effect it causes
 * still passes the run's native policy.
 */
export interface CodingWorkbenchMentionableAgent {
  readonly name: string;
  readonly description?: string | undefined;
}

export interface CodingWorkbenchMentionableSkill {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
}

/**
 * The subagents every native run starts with (`general`, `explore`), pinned by the original-runtime
 * listing of 2.1.4. They let the composer of a new task offer `@` before any run exists to list
 * them; the run's own listing is the authority once it does, and the server confirms every mention.
 */
export const CODING_WORKBENCH_BUILT_IN_SUBAGENTS: readonly CodingWorkbenchMentionableAgent[] =
  Object.freeze([{ name: "general" }, { name: "explore" }]);

/** At most this many agents or skills ride one listing, and this many mentions one prompt. */
export const CODING_WORKBENCH_MENTIONABLES_MAX = 64;
export const CODING_WORKBENCH_PROMPT_MENTIONS_MAX = 8;
export const CODING_WORKBENCH_MENTION_DESCRIPTION_MAX_CHARS = 200;
const CODING_WORKBENCH_MENTION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** Transport shape of an agent name or a skill id: bounded, no whitespace, path or control. */
export function isCodingWorkbenchMentionName(value: unknown): value is string {
  return typeof value === "string" && CODING_WORKBENCH_MENTION_NAME.test(value);
}

/**
 * Where a mention stands in the prompt's text, as the runtime records it: the half-open range
 * `[start, end)` of `text`, the token as typed (`@general`, `$review-method`).
 */
export interface CodingWorkbenchPromptMentionSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface CodingWorkbenchAgentMention {
  readonly name: string;
  readonly mention?: CodingWorkbenchPromptMentionSpan | undefined;
}

export interface CodingWorkbenchSkillMention {
  readonly id: string;
  readonly mention?: CodingWorkbenchPromptMentionSpan | undefined;
}

/** The agents and skills a start or a follow-up mentions; whether the run lists them is the server's call. */
export interface CodingWorkbenchPromptMentions {
  readonly agents?: readonly CodingWorkbenchAgentMention[] | undefined;
  readonly skills?: readonly CodingWorkbenchSkillMention[] | undefined;
}

/** Bound of a mention span's offsets: the prompt text is bounded far below this. */
const MENTION_OFFSET_MAX = 1_000_000;

function isMentionOffset(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MENTION_OFFSET_MAX
  );
}

function mentionSpanErrors(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!isRecord(value)) return [`${path} must be an object`];
  const errors = exactKeys(value, ["start", "end", "text"], path);
  const { start, end, text } = value;
  if (!isMentionOffset(start) || !isMentionOffset(end) || end <= start) {
    errors.push(`${path} must be a bounded half-open range`);
  } else if (typeof text !== "string" || text.length !== end - start) {
    errors.push(`${path}.text must be the mentioned token`);
  }
  return errors;
}

function mentionListErrors(
  value: unknown,
  key: "agents" | "skills",
  field: "name" | "id",
): string[] {
  if (value === undefined) return [];
  const path = `mentions.${key}`;
  if (!Array.isArray(value)) return [`${path} must be an array`];
  const errors: string[] = [];
  if (value.length === 0 || value.length > CODING_WORKBENCH_PROMPT_MENTIONS_MAX) {
    errors.push(`${path} must hold 1 to ${String(CODING_WORKBENCH_PROMPT_MENTIONS_MAX)} entries`);
  }
  const seen = new Set<string>();
  value.forEach((entry: unknown, index) => {
    const at = `${path}[${String(index)}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object`);
      return;
    }
    errors.push(...exactKeys(entry, [field, "mention"], at));
    const identity = entry[field];
    if (!isCodingWorkbenchMentionName(identity)) errors.push(`${at}.${field} is invalid`);
    else if (seen.has(identity)) errors.push(`${at}.${field} repeats an earlier mention`);
    else seen.add(identity);
    errors.push(...mentionSpanErrors(entry.mention, `${at}.mention`));
  });
  return errors;
}

export function parseCodingWorkbenchPromptMentions(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchPromptMentions> {
  if (!isRecord(value)) return invalid("mentions must be an object");
  const errors = exactKeys(value, ["agents", "skills"], "mentions");
  if (value.agents === undefined && value.skills === undefined) {
    errors.push("mentions must name an agent or a skill");
  }
  errors.push(
    ...mentionListErrors(value.agents, "agents", "name"),
    ...mentionListErrors(value.skills, "skills", "id"),
  );
  return result(value, errors);
}

function mentionableErrors(
  entry: unknown,
  path: string,
  keys: readonly string[],
  seen: Set<string>,
): string[] {
  if (!isRecord(entry)) return [`${path} must be an object`];
  const errors = exactKeys(entry, keys, path);
  const identity = keys[0] === "id" ? entry.id : entry.name;
  if (!isCodingWorkbenchMentionName(identity)) errors.push(`${path} identity is invalid`);
  else if (seen.has(identity)) errors.push(`${path} repeats an earlier entry`);
  else seen.add(identity);
  if (keys[0] === "id" && !validateUntrustedDisplayText(entry.name, 64)) {
    errors.push(`${path}.name must be bounded display text`);
  }
  if (
    entry.description !== undefined &&
    !validateUntrustedDisplayText(entry.description, CODING_WORKBENCH_MENTION_DESCRIPTION_MAX_CHARS)
  ) {
    errors.push(`${path}.description must be bounded display text`);
  }
  return errors;
}

function mentionablesErrors(
  value: unknown,
  key: "agents" | "primaryAgents" | "skills",
  keys: readonly string[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [`commandsChannelPayload.${key} must be an array`];
  const errors: string[] = [];
  if (value.length > CODING_WORKBENCH_MENTIONABLES_MAX) {
    errors.push(`${key} must hold at most ${String(CODING_WORKBENCH_MENTIONABLES_MAX)} entries`);
  }
  const seen = new Set<string>();
  value.forEach((entry: unknown, index) => {
    errors.push(...mentionableErrors(entry, `${key}[${String(index)}]`, keys, seen));
  });
  return errors;
}

/** Session facet of the commands channel: the status of the presented cookie only (ADR-0141). */
export const CODING_WORKBENCH_RUNTIME_COMMANDS_SESSION_STATES = ["active", "unpaired"] as const;

export type CodingWorkbenchRuntimeCommandsSession =
  (typeof CODING_WORKBENCH_RUNTIME_COMMANDS_SESSION_STATES)[number];

/**
 * `GET /runs/:runId/commands`: the commands the run's runtime lists right now. Absent `commands`
 * means the run offers none (a mapped profile, a run that is not live, or a listing the runtime
 * could not give). An unpaired caller receives the constant `{ session: "unpaired" }` regardless
 * of the run, so the route is not an existence oracle.
 */
export interface CodingWorkbenchRuntimeCommandsChannelPayload {
  readonly session: CodingWorkbenchRuntimeCommandsSession;
  readonly commands?: readonly CodingWorkbenchCommand[] | undefined;
  /** The subagents a prompt may mention with `@` (#3906); absent, the run offers none. */
  readonly agents?: readonly CodingWorkbenchMentionableAgent[] | undefined;
  /**
   * The custom primary agents the run may switch to beside `build` and `plan` (#3903 AC1), as the
   * runtime lists them; absent, it offers none.
   */
  readonly primaryAgents?: readonly CodingWorkbenchMentionableAgent[] | undefined;
  /** The skills a prompt may mention with `$` (#3906); absent, the run offers none. */
  readonly skills?: readonly CodingWorkbenchMentionableSkill[] | undefined;
}

export function unpairedCodingWorkbenchRuntimeCommandsChannelPayload(): CodingWorkbenchRuntimeCommandsChannelPayload {
  return { session: "unpaired" };
}

/** Exact keys, a valid session facet, a bounded duplicate-free listing, none when unpaired. */
export function validateCodingWorkbenchRuntimeCommandsChannelPayload(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeCommandsChannelPayload> {
  if (!isRecord(value)) return invalid("commands channel payload must be an object");
  const errors = exactKeys(
    value,
    ["session", "commands", "agents", "primaryAgents", "skills"],
    "commandsChannelPayload",
  );
  if (!isOneOf(value.session, CODING_WORKBENCH_RUNTIME_COMMANDS_SESSION_STATES)) {
    errors.push("commandsChannelPayload.session is invalid");
  }
  const listed = [value.commands, value.agents, value.primaryAgents, value.skills].some(
    (list) => list !== undefined,
  );
  if (value.session === "unpaired" && listed) {
    errors.push("commandsChannelPayload listings must be absent when the session is unpaired");
  }
  errors.push(
    ...(value.commands === undefined ? [] : commandListErrors(value.commands)),
    ...mentionablesErrors(value.agents, "agents", ["name", "description"]),
    ...mentionablesErrors(value.primaryAgents, "primaryAgents", ["name", "description"]),
    ...mentionablesErrors(value.skills, "skills", ["id", "name", "description"]),
  );
  return result(value, errors);
}

function commandListErrors(commands: unknown): string[] {
  return boundedListErrors(
    commands,
    "commandsChannelPayload.commands",
    CODING_WORKBENCH_COMMANDS_MAX,
    commandEntryErrors,
  );
}

export const CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS = 128;
export const CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS = 200;
export const CODING_WORKBENCH_RUNTIME_SSE_CURSOR_MAX_CHARS = 128;

export interface CodingWorkbenchRuntimeReadinessRequest {
  readonly requestedMode: CodingWorkbenchMode;
}

/**
 * Closed, content-free reason vocabulary for `runtimeAvailable: false`. Codes name the first
 * failed activation prerequisite; they never carry paths, digests, or environment values.
 */
export type CodingWorkbenchRuntimeUnavailableReason =
  | "runtime-disabled"
  | "platform-unqualified"
  // An npm installation without the coding-runtime package for this computer: the person installs
  // the desktop package for this computer instead (#4068).
  | "npm-runtime-package-missing"
  // The same, for an npm folder package that declares itself managed outside the app: it exists for
  // workplaces where nothing may be installed, so the person's administrator provides a package that
  // includes the runtime instead of the person installing the desktop package.
  | "managed-runtime-package-missing"
  // A desktop (portable) installation whose bundled runtime did not verify: the person updates or
  // reinstalls Keiko from its release page.
  | "portable-runtime-unverified"
  // The same, for an installation that declares itself managed outside the app (the standalone
  // folder package, an IT-managed deployment): it offers no in-app update and the person installs
  // nothing there, so the administrator provides a fresh package.
  | "managed-runtime-unverified"
  | "dev-lane-refused"
  | "payload-missing"
  | "payload-unapproved"
  | "payload-tampered"
  // The installed runtime is an earlier, retired OpenCode (#4359): the person updates Keiko.
  | "runtime-outdated"
  | "secure-read-unavailable"
  | "loopback-unavailable"
  | "runtime-unqualified"
  // A Windows runtime without a verified supervisor pin: nothing can confine its runs (ADR-0043 D21).
  | "gateway-service-unqualified"
  // The Windows installation folder is not on a local disk, or Windows could not check it now.
  | "install-volume-not-local"
  | "install-volume-unverified";

export const CODING_WORKBENCH_RUNTIME_UNAVAILABLE_REASONS: readonly CodingWorkbenchRuntimeUnavailableReason[] =
  Object.freeze([
    "runtime-disabled",
    "platform-unqualified",
    "npm-runtime-package-missing",
    "managed-runtime-package-missing",
    "portable-runtime-unverified",
    "managed-runtime-unverified",
    "dev-lane-refused",
    "payload-missing",
    "payload-unapproved",
    "payload-tampered",
    "runtime-outdated",
    "secure-read-unavailable",
    "loopback-unavailable",
    "runtime-unqualified",
    "gateway-service-unqualified",
    "install-volume-not-local",
    "install-volume-unverified",
  ] as const);

/**
 * How much evidence backs an AVAILABLE runtime. `platform-qualified` is the release-signed,
 * notarized/Authenticode-attested packaged artifact. `functional-not-platform-qualified` covers
 * every runtime whose integrity is proven by recomputed digests alone and that carries no platform
 * signature chain — the supported dev lane (ADR-0140) and the packaged evaluation lane (ADR-0163 D9).
 */
export type CodingWorkbenchRuntimeEvidenceClass =
  "platform-qualified" | "functional-not-platform-qualified";

export const CODING_WORKBENCH_RUNTIME_EVIDENCE_CLASSES: readonly CodingWorkbenchRuntimeEvidenceClass[] =
  Object.freeze(["platform-qualified", "functional-not-platform-qualified"] as const);

/** Content-free server authority and runtime-composition projection used before Start is enabled. */
export interface CodingWorkbenchRuntimeReadiness {
  readonly schemaVersion: typeof CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION;
  readonly requestedMode: CodingWorkbenchMode;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
  /**
   * `true` only while a live run holds a minted Authority Envelope and `effectiveMode` is that
   * run's own posture rather than the clamp of `requestedMode`. A reloaded window that selects a
   * lower mode than its live run must be told the truth (the run still holds the wider authority),
   * so only an anchored answer may exceed `requestedMode`; it never exceeds `deploymentCeiling`.
   */
  readonly liveRunAnchored?: true | undefined;
  readonly runtimeAvailable: boolean;
  /** Present exactly when `runtimeAvailable` is false; names the first failed prerequisite. */
  readonly runtimeUnavailableReason?: CodingWorkbenchRuntimeUnavailableReason | undefined;
  /**
   * Present exactly when `runtimeAvailable` is true. An available runtime must always say how
   * strong its evidence is: an absent field that read as "verified" would be a fail-open default
   * and would reproduce the green-readiness-over-an-unverified-runtime class (audit F-01).
   */
  readonly runtimeEvidenceClass?: CodingWorkbenchRuntimeEvidenceClass | undefined;
  /**
   * The primary agents this deployment's OpenCode tool profile can honour, computed server-side
   * (#3897). Always carries the default agent (`build`). Plan requires either the native agent
   * policy or the Windows Workbench's read-only controls on mapped tools.
   * The browser offers an agent switch only for what is listed here, and the
   * server refuses (`invalid-intent`) any start or follow-up that names an agent outside it.
   */
  readonly selectableAgents: readonly CodingWorkbenchBuiltInAgent[];
  /**
   * What the composed OpenCode tool profile can do with a prompt's inputs, computed server-side
   * (#3897). Absent reads as nothing: the browser offers Send now, Queue and the `@` file picker
   * only where this says so, and the server refuses (`invalid-intent`) a follow-up that uses one
   * the run's runtime cannot honour, exactly as it refuses a `plan` request.
   */
  readonly promptInputs?: CodingWorkbenchRuntimePromptInputs | undefined;
  /**
   * Which tools the composed OpenCode profile runs (#4068 W12): OpenCode's own (`native`), or
   * Keiko's mapped equivalents (`mapped`), which never amount to complete native parity. Absent
   * reads as not reported, never as native.
   */
  readonly toolProfile?: CodingWorkbenchRuntimeToolProfile | undefined;
  /** Native Windows Workbench runs execute as the signed-in person. */
  readonly windowsNativeCommands?: true | undefined;
  /**
   * The full Pod set (Jira, GitHub and Knowledge) on the native sidecar. A subscription run
   * never serves Pods. The mapped sidecar reports Knowledge separately.
   */
  readonly podTools?: boolean | undefined;
  /** A qualified mapped sidecar may offer selected Knowledge Pods for read-only context. */
  readonly knowledgePodTools?: boolean | undefined;
  /**
   * Configured MCP choice reported by the qualified backend. Implicit starts with the enabled
   * registry, explicit starts with no picks, and unavailable offers no configured servers.
   */
  readonly configuredMcpSelection?: "implicit" | "explicit" | "unavailable" | undefined;
  /**
   * The version facts of the activated runtime (#3904 AC4), only when it is available. Absent reads
   * as not reported, never as the pinned version: a server that cannot name the runtime it
   * verified must not let the browser claim one.
   */
  readonly runtimeVersion?: CodingWorkbenchRuntimeVersion | undefined;
  /**
   * The work locations this deployment's runtime can confine (#4068). Absent reads as both. A
   * confined Windows runtime reads only what it is granted, and Keiko grants a workspace only as a
   * Keiko-managed worktree (ADR-0043 D18), so it lists `worktree` alone: the browser then preselects
   * a new worktree and does not offer the operator's own checkout, which the server would refuse
   * (`workspace-location-unsupported`).
   */
  readonly executionLocations?: readonly CodingWorkbenchExecutionLocation[] | undefined;
}

/** See `CodingWorkbenchRuntimeReadiness.executionLocations`. */
export type CodingWorkbenchExecutionLocation = "local" | "worktree";

export const CODING_WORKBENCH_EXECUTION_LOCATIONS: readonly CodingWorkbenchExecutionLocation[] =
  Object.freeze(["local", "worktree"] as const);

/** See `CodingWorkbenchRuntimeReadiness.toolProfile`. */
export type CodingWorkbenchRuntimeToolProfile = "native" | "mapped";

export const CODING_WORKBENCH_RUNTIME_TOOL_PROFILES: readonly CodingWorkbenchRuntimeToolProfile[] =
  Object.freeze(["native", "mapped"] as const);

/** Where the activated runtime came from (#3904 AC4); see `CodingWorkbenchRuntimeVersion`. */
export type CodingWorkbenchRuntimeOrigin =
  "portable-release" | "npm-runtime-package" | "dev-checkout";

export const CODING_WORKBENCH_RUNTIME_ORIGINS: readonly CodingWorkbenchRuntimeOrigin[] =
  Object.freeze(["portable-release", "npm-runtime-package", "dev-checkout"] as const);

/**
 * What runs and what this build expects (#3904 AC4). `opencode` is the version the verified
 * runtime's approved release metadata names; `pinned` is the version this Keiko build stages. They
 * differ while an earlier approved runtime package is still installed. A newer runtime arrives only
 * with a Keiko update; the runtime never updates itself.
 */
export interface CodingWorkbenchRuntimeVersion {
  readonly opencode: string;
  readonly pinned: string;
  readonly origin: CodingWorkbenchRuntimeOrigin;
}

/** The prompt inputs a runtime can honour; see `CodingWorkbenchRuntimeReadiness.promptInputs`. */
export interface CodingWorkbenchRuntimePromptInputs {
  /** A message may be sent while a turn runs, as `steer` or `queue`. */
  readonly delivery: boolean;
  /**
   * Workspace files may be referenced with `@` and attached to a prompt: to a follow-up and, as the
   * run's workspace is resolved when its first turn is dispatched, to the start.
   */
  readonly references: boolean;
  /**
   * A turn may be started by one of the runtime's slash commands (`/init`, `/review`): a start or
   * a follow-up may carry `command`. Absent reads as false, like any prompt input an older server
   * never offered.
   */
  readonly commands?: boolean | undefined;
  /**
   * A prompt may mention the runtime's subagents with `@` and its skills with `$` (S15, #3906): a
   * start or a follow-up may carry `mentions`. Absent reads as false.
   */
  readonly mentions?: boolean | undefined;
}

export interface CodingWorkbenchRuntimeProjectMemoryRequest {
  readonly enabled: boolean;
}

/**
 * Starts a new task as a fork of another Coding History task (S03, #3904): the new task begins from
 * the source task's saved native session, in the same workspace, and shows the source's conversation
 * up to the fork point as its own earlier history. It names a task and optionally a message of it,
 * nothing else: the fork is minted, bounded and approved like any other start, so it carries none of
 * the source run's authority. A server that holds no saved session for the source still starts the
 * task, with the source's history as context, exactly as a follow-up does.
 */
export interface CodingWorkbenchRuntimeForkRequest {
  /** The Coding History task to fork; it must belong to the active workspace. */
  readonly taskId: string;
  /**
   * The user message of that task (an id from its Coding History) to fork just before, so the new
   * task carries what came ahead of it and not the message or anything after. Absent forks the task
   * as it ended.
   */
  readonly beforeMessageId?: string | undefined;
}

export interface CodingWorkbenchExpectedWorkspace {
  readonly root: string;
  /**
   * The branch the Workbench showed the checkout on (#4681): another Workbench may switch a shared
   * Local checkout, so the server refuses the start with `workspace-selection-mismatch` when its
   * binding now names another branch. Absent when the window knows no bound branch.
   */
  readonly branch?: string | undefined;
}

const CODING_WORKBENCH_EXPECTED_WORKSPACE_ROOT_MAX_BYTES = 4096;

function validateExpectedWorkspace(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push("expectedWorkspace must be an object");
    return;
  }
  errors.push(...exactKeys(value, ["root", "branch"], "expectedWorkspace"));
  if (!isBoundedExpectedText(value.root)) {
    errors.push("expectedWorkspace.root must be a bounded, non-empty path");
  }
  if (value.branch !== undefined && !isBoundedExpectedText(value.branch)) {
    errors.push("expectedWorkspace.branch must be a bounded, non-empty name");
  }
}

function isBoundedExpectedText(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !value.includes("\0") &&
    new TextEncoder().encode(value).length <= CODING_WORKBENCH_EXPECTED_WORKSPACE_ROOT_MAX_BYTES
  );
}

/** A local Knowledge Pod a Coding run may read: one capsule or one capsule set, by id. */
export type CodingWorkbenchKnowledgeScope =
  | { readonly kind: "capsule"; readonly capsuleId: string }
  | { readonly kind: "capsule-set"; readonly capsuleSetId: string };

/** At most as many Knowledge Pods as a Chat may connect. */
export const CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX = MAX_LOCAL_KNOWLEDGE_SOURCES;

/** How a run came to use a memory: in its start context, or by asking MemoriaViva mid-run. */
export type CodingWorkbenchRunMemoryVia = "start" | "recall";

/** One memory a Coding run used, as the person reads it now; deleted memories drop out. */
export interface CodingWorkbenchRunMemoryEntry {
  readonly memoryId: string;
  readonly bodyExcerpt: string;
  readonly via: CodingWorkbenchRunMemoryVia;
}

/**
 * `GET /api/coding-workbench/runtime/runs/:runId/memories` over the AUTHENTICATED app-session
 * channel. `session` reflects only the caller's own cookie, never whether a run or a memory exists,
 * so an unpaired caller gets one constant content-free payload (ADR-0141 D6).
 */
export interface CodingWorkbenchRunMemoriesChannelPayload {
  readonly session: "active" | "unpaired";
  readonly memories?: readonly CodingWorkbenchRunMemoryEntry[] | undefined;
  /** True when the run used more memories than the list keeps: the list is not the whole count. */
  readonly partial?: true | undefined;
  /**
   * True when Keiko no longer knows which memories the run used (it ran before a restart, or its
   * record gave way): an empty list then never reads as "the run used no memory". Only beside an
   * empty list.
   */
  readonly unavailable?: true | undefined;
}

/**
 * The memories a run used as the server reads them now, whether the list is cut, and whether the
 * server still knows the run's memory use at all.
 */
export interface CodingWorkbenchRunMemoriesUsed {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
  readonly partial: boolean;
  readonly unavailable: boolean;
}

/** The managed MCP server through which a run recalls MemoriaViva mid-run. */
export const CODING_MEMORY_RECALL_SERVER_NAME = "keiko-memory";

export function unpairedCodingWorkbenchRunMemoriesChannelPayload(): CodingWorkbenchRunMemoriesChannelPayload {
  return { session: "unpaired" };
}

const RUN_MEMORY_VIAS: ReadonlySet<unknown> = new Set<CodingWorkbenchRunMemoryVia>([
  "start",
  "recall",
]);

function isRunMemoryEntry(value: unknown): value is CodingWorkbenchRunMemoryEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).length === 3 &&
    typeof entry.memoryId === "string" &&
    entry.memoryId.length > 0 &&
    typeof entry.bodyExcerpt === "string" &&
    RUN_MEMORY_VIAS.has(entry.via)
  );
}

/** Reads a channel payload; an `unpaired` one never carries memories. */
export function parseCodingWorkbenchRunMemoriesChannelPayload(
  value: unknown,
): CodingWorkbenchRunMemoriesChannelPayload | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const payload = value as Record<string, unknown>;
  if (payload.session === "unpaired") return unpairedRunMemoriesPayload(payload);
  if (payload.session !== "active") return undefined;
  return activeRunMemoriesPayload(payload);
}

function unpairedRunMemoriesPayload(
  payload: Record<string, unknown>,
): CodingWorkbenchRunMemoriesChannelPayload | undefined {
  return payload.memories === undefined &&
    payload.partial === undefined &&
    payload.unavailable === undefined
    ? { session: "unpaired" }
    : undefined;
}

// `partial` and `unavailable` are only ever `true`, and only beside a list they qualify:
// `unavailable` only beside an empty list and never with `partial`.
function activeRunMemoriesPayload(
  payload: Record<string, unknown>,
): CodingWorkbenchRunMemoriesChannelPayload | undefined {
  const { memories, partial, unavailable } = payload;
  if (!isAbsentOrTrue(partial) || !isAbsentOrTrue(unavailable)) return undefined;
  if (memories === undefined) {
    return partial === undefined && unavailable === undefined ? { session: "active" } : undefined;
  }
  if (!Array.isArray(memories) || !memories.every(isRunMemoryEntry)) return undefined;
  if (unavailable === true) return unavailableRunMemoriesPayload(memories, partial);
  return { session: "active", memories, ...(partial === true ? { partial: true } : {}) };
}

function isAbsentOrTrue(flag: unknown): boolean {
  return flag === undefined || flag === true;
}

function unavailableRunMemoriesPayload(
  memories: readonly CodingWorkbenchRunMemoryEntry[],
  partial: unknown,
): CodingWorkbenchRunMemoriesChannelPayload | undefined {
  return memories.length === 0 && partial === undefined
    ? { session: "active", memories: [], unavailable: true }
    : undefined;
}

const KNOWLEDGE_SCOPE_ID_MAX_CHARS = 200;

export interface CodingWorkbenchRuntimeStartRequest {
  readonly requestId: string;
  /** Transient model input; no response, snapshot, SSE projection, or evidence may retain it. */
  readonly taskIntent: string;
  /** Durable conversation identity; never grants execution authority. */
  readonly conversationId?: string | undefined;
  /** Forks another task into a new one; never combined with `conversationId`. */
  readonly fork?: CodingWorkbenchRuntimeForkRequest | undefined;
  readonly requestedMode: CodingWorkbenchMode;
  /**
   * The repository the person sees when they start: the root the Workbench shows, as the client
   * knows it. The server launches in its own active workspace and refuses the start with
   * `workspace-selection-mismatch` when that is another folder, so a run starts in exactly the
   * repository on screen or not at all. A statement, never authority: it cannot select, widen or
   * replace the server's binding.
   */
  readonly expectedWorkspace: CodingWorkbenchExpectedWorkspace;
  readonly runtimePreference?: CodingWorkbenchRuntimePreference | undefined;
  readonly modelId?: string | undefined;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  /**
   * The GitHub issue the run must be bound to (#3385): the raw text the user pasted — an issue URL,
   * `owner/repo#n` or `#n` — never a structured repository/number pair the browser could author.
   * The server resolves it against the ACTIVE workspace's own repository into a content-free
   * `CodingWorkbenchIssueBinding` before any run is minted; a deployment without that resolver
   * refuses the field outright, so supplying it can never silently start a generic run. Transient
   * intent like `taskIntent`: it is parsed, never persisted.
   */
  readonly issueRef?: string | undefined;
  /** Optimistic precondition from the accepted preview; never authority. */
  readonly expectedIssueBindingDigest?: string | undefined;
  /** A prompt link supplies context; only an explicit delivery request binds the run to delivery. */
  readonly issuePurpose?: "context" | "delivery" | undefined;
  /**
   * Operator preference only. The browser can turn project memory context on/off for this run, but
   * it cannot choose scopes, paths, user memory, or credentials. The server derives those from the
   * active workspace binding and defaults an omitted field to enabled for older clients.
   */
  readonly projectMemory?: CodingWorkbenchRuntimeProjectMemoryRequest | undefined;
  /**
   * The primary agent the run's first turn runs under. Absent means the default (`build`), exactly
   * as before. Selecting `plan` needs a runtime that can honour it; the server refuses the start
   * (`invalid-intent`) rather than run a read-only request as `build`. A start names a built-in.
   */
  readonly agent?: CodingWorkbenchBuiltInAgent | undefined;
  /**
   * Workspace files the first prompt references with `@`, by path relative to the workspace root
   * (ADR-0137 D10). They are resolved against the run's own canonical workspace root when the
   * first turn is dispatched, through the same admission as a follow-up's; a reference that is
   * refused refuses the start (`invalid-intent`) instead of starting without it.
   */
  readonly references?: readonly CodingWorkbenchPromptReference[] | undefined;
  /**
   * Starts the run's first turn with one of the runtime's slash commands, the text being
   * `taskIntent` (which may then be empty). A native runtime only; it cannot be combined with an
   * issue reference, whose context a command turn does not carry.
   */
  readonly command?: CodingWorkbenchCommandRequest | undefined;
  /**
   * The subagents and skills the first prompt mentions (S15, #3906). Like `references`, they are
   * checked against the run's own runtime when its first turn is dispatched; a mention the runtime
   * does not list refuses the start (`invalid-intent`) instead of starting without it.
   */
  readonly mentions?: CodingWorkbenchPromptMentions | undefined;
  /**
   * The Jira Pod the human picked for this run in the composer (owner decision 2026-10-30). The
   * selection is the run's Jira read grant: the server checks that the Pod is the caller's own and
   * ready before the start confirmation is consumed, binds its current generation into that
   * confirmation, and offers the run the Jira tools through Keiko's managed MCP relay. Absent keeps
   * the run exactly as before. An id, never a name, URL or credential.
   */
  readonly jiraPodId?: string | undefined;
  /** Human selection of a repository-scoped GitHub Pod for this native run. */
  readonly githubPodId?: string | undefined;
  /**
   * The Knowledge Pods the human picked for this native run. The selection is the run's read grant
   * for exactly these local capsules or capsule sets: the server checks each still exists before the
   * start confirmation is consumed and offers the run Keiko's read-only Knowledge tools through the
   * managed MCP relay. Absent or [] keeps the run exactly as before. Ids only, never content.
   */
  readonly knowledgeScopes?: readonly CodingWorkbenchKnowledgeScope[] | undefined;
  /**
   * Additional human-selected connector grants for this start. Currently only
   * issue-tracker.admin is accepted, and only with jiraPodId. Absent or [] adds nothing;
   * the server still derives ordinary scopes from the selected mode and verified Pod.
   */
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
  /**
   * The centrally configured MCP servers the human selected for this run (owner decision
   * 2026-11-02). An empty list offers none. An omitted list offers every enabled server when the
   * runtime permits implicit selection. An explicit-only runtime requires names. The selection
   * narrows the operator's registry. An unknown or disabled name offers nothing.
   */
  readonly mcpServers?: readonly string[] | undefined;
}

/**
 * Body of `POST /runs/:runId/follow-up`. `agent` selects the primary agent for this and the
 * following turns; absent keeps the run's current agent.
 *
 * `delivery` makes the message a steering or queued message for the turn that is running right now
 * (it never starts a turn, so it cannot name an `agent`); `references` attaches workspace files to
 * the prompt, by path relative to the run's workspace (ADR-0137 D10).
 */
export interface CodingWorkbenchRuntimeFollowUpRequest {
  readonly requestId: string;
  readonly expectedRevision: number;
  /** Transient model input; no response, snapshot, SSE projection, or evidence may retain it. */
  readonly taskIntent: string;
  readonly agent?: CodingWorkbenchAgent | undefined;
  readonly delivery?: CodingWorkbenchPromptDelivery | undefined;
  readonly references?: readonly CodingWorkbenchPromptReference[] | undefined;
  /**
   * Runs the turn as one of the runtime's slash commands, the text being `taskIntent` (which may
   * then be empty). It starts a turn like any follow-up, so it cannot also be a `delivery`.
   */
  readonly command?: CodingWorkbenchCommandRequest | undefined;
  /** The subagents and skills this message mentions (S15, #3906), checked against the run's listing. */
  readonly mentions?: CodingWorkbenchPromptMentions | undefined;
}

/**
 * The turn-revert actions of a live native run (B3, S04). `undo` stops the turn in flight, when
 * there is one, and restores the workspace files the run's newest turn changed; `restore` re-applies
 * them while the undo is still staged. Closed, so the browser can name nothing else.
 */
export type CodingWorkbenchRuntimeRevertAction = "undo" | "restore";

export const CODING_WORKBENCH_RUNTIME_REVERT_ACTIONS: readonly CodingWorkbenchRuntimeRevertAction[] =
  Object.freeze(["undo", "restore"] as const);

/**
 * The run states a revert is admitted in, one owner for the server's admission and the browser's
 * gate (U-41): a live run (`running`, `paused`) and a settled run whose healthy runtime the server
 * holds for the post-completion undo window (`succeeded`, `failed`, #3904 AC3). A failed run keeps
 * its edits, so it keeps the undo too.
 */
export const CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES: readonly CodingWorkbenchRuntimeStateName[] =
  Object.freeze(["running", "paused"] as const);

export const CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES: readonly CodingWorkbenchRuntimeStateName[] =
  Object.freeze(["succeeded", "failed"] as const);

/**
 * The end states a run without a runtime can be in when a crash, or its own end, cut off an Undo or
 * Restore. Such a run takes no new one; the same action only finishes the one that began.
 */
export const CODING_WORKBENCH_RUNTIME_REVERT_INTERRUPTED_STATES: readonly CodingWorkbenchRuntimeStateName[] =
  Object.freeze(["succeeded", "failed", "cancelled", "taken-over", "recovery-required"] as const);

export function isCodingWorkbenchRuntimeRevertAction(
  value: unknown,
): value is CodingWorkbenchRuntimeRevertAction {
  return isOneOf(value, CODING_WORKBENCH_RUNTIME_REVERT_ACTIONS);
}

/** The answers to a cut-off Undo or Restore: finish it, or hear no more of it. */
export const CODING_WORKBENCH_RUNTIME_INTERRUPTED_REVERT_ACTIONS = [
  ...CODING_WORKBENCH_RUNTIME_REVERT_ACTIONS,
  "dismiss",
] as const;
export type CodingWorkbenchRuntimeInterruptedRevertAction =
  (typeof CODING_WORKBENCH_RUNTIME_INTERRUPTED_REVERT_ACTIONS)[number];

export function isCodingWorkbenchRuntimeInterruptedRevertAction(
  value: unknown,
): value is CodingWorkbenchRuntimeInterruptedRevertAction {
  return isOneOf(value, CODING_WORKBENCH_RUNTIME_INTERRUPTED_REVERT_ACTIONS);
}

/** Body of `POST /runs/:runId/revert`: the usual revision-bound envelope plus the closed action. */
export interface CodingWorkbenchRuntimeRevertRequest {
  readonly requestId: string;
  readonly expectedRevision: number;
  /** `dismiss` only answers a cut-off write of an ended run. */
  readonly action: CodingWorkbenchRuntimeInterruptedRevertAction;
  readonly includePaths?: readonly string[] | undefined;
}

/** Upper bound on a revert file or line count; matches the approval-review count bound. */
export const CODING_WORKBENCH_RUNTIME_REVERT_MAX_COUNT = 1_000_000;

/** The most files one turn names; `fileCount` stays the whole count. */
export const CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES = 100;
export const CODING_WORKBENCH_RUNTIME_REVERT_MAX_PATH_CHARS = 1_024;

/** One file the turn changed, by its path in the workspace and its changed lines. */
export interface CodingWorkbenchRuntimeTurnFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * Files of the newest turn that somebody besides the turn's own edits may have changed while it
 * ran: a command, an agent, another run or a program outside Keiko. Keiko cannot tell which, and an
 * undo leaves them alone unless the person explicitly selects them. `count` is the whole number;
 * `paths` leaves out those past the bound and those a list cannot show.
 */
export interface CodingWorkbenchRuntimeUnattributedFiles {
  readonly count: number;
  readonly paths: readonly string[];
}

/**
 * What an undo would do or has done. `staged` says an undo is in place. Otherwise the counts and
 * files describe the run's newest turn. No patch or
 * message ever rides this projection; the paths reach only the paired browser that reads the run.
 */
export interface CodingWorkbenchRuntimeRevertState {
  readonly staged: boolean;
  /** The staged undo lacks the file witness needed for Restore. */
  readonly restoreUnavailable?: true | undefined;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  /** The first files of the newest turn, in the runtime's order; absent for a staged undo. */
  readonly files?: readonly CodingWorkbenchRuntimeTurnFile[] | undefined;
  /** Absent when the turn's own edits explain every file, and for a staged undo. */
  readonly unattributed?: CodingWorkbenchRuntimeUnattributedFiles | undefined;
  /** What the undo did to the Git index; absent when the turn staged nothing (U-34b). */
  readonly index?: CodingWorkbenchRuntimeRevertIndexOutcome | undefined;
  /**
   * How many Git index paths the newest turn staged through Keiko's governed staging and an undo
   * can still take back; absent when none. A turn that only changed the index has no file change,
   * and this count is what keeps its Undo available.
   */
  readonly indexPathCount?: number | undefined;
  /**
   * Keiko could not record every index path the newest turn staged. Undo stays offered, restores no
   * index path for it and reports the index as unavailable; absent when the record is complete.
   */
  readonly indexIncomplete?: boolean | undefined;
  /**
   * An Undo or Restore left the files in neither the state before nor after it, so the runtime may
   * hold a staged revert that its next prompt would commit. No undo or restore is offered and a
   * new turn is refused until the files show one of the two states or the run ends. Absent when
   * nothing is unsettled.
   */
  readonly unsettled?: boolean | undefined;
  /** What is left of an Undo or Restore that Keiko's own end cut off; absent when none was. */
  readonly interrupted?: CodingWorkbenchRuntimeInterruptedRevert | undefined;
  /**
   * The run's newest settled turn changed files, and this run offers no Undo for them:
   * `windows` for a sandboxed Windows run, `state-path-too-long` for a missing Windows
   * record under a deep state directory, or `turn-not-recorded` for other unrecorded edits.
   * The reason survives runtime shutdown.
   */
  readonly unavailable?: CodingWorkbenchRuntimeRevertUnavailable | undefined;
}

/** Files of a cut-off write in one state: the whole number, and those a list can show. */
export interface CodingWorkbenchRuntimeInterruptedFiles {
  readonly count: number;
  readonly paths: readonly string[];
}

/**
 * An Undo or Restore that was writing files when Keiko ended. Every file is compared with the two
 * states the write knows, now and not then: `written` shows the new one, `outstanding` the old one,
 * and `unclear` neither, so it may be half written or changed since. Nothing is ever guessed.
 */
export interface CodingWorkbenchRuntimeInterruptedRevert {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly written: CodingWorkbenchRuntimeInterruptedFiles;
  /** Asking for `action` again finishes every one of these. */
  readonly outstanding: CodingWorkbenchRuntimeInterruptedFiles;
  /** Still in the old state, but nothing proves that Keiko would write them right. */
  readonly byHand: CodingWorkbenchRuntimeInterruptedFiles;
  /** In neither state: half written, or changed since. */
  readonly unclear: CodingWorkbenchRuntimeInterruptedFiles;
  /** The turn staged Git paths; whether they were put back is not known, and finishing does not. */
  readonly staged?: true | undefined;
}

/**
 * What an undo did to the paths the undone turn staged through Keiko's governed staging (U-34b).
 * `restored`: they are unstaged again, back to their state when the turn began. `partial`: some
 * could not be put back. `changed-after-turn`: the index changed after the turn, so it was left as
 * it is. `head-moved`: a commit was made since the turn began, so the index was left as it is. `unavailable`: the index
 * could not be read or written. `index-flags-changed`: a person or a sparse checkout set a flag (such
 * as skip-worktree) on an entry after the turn, so that entry was not touched. Everything but `restored` means staged changes may remain.
 */
export const CODING_WORKBENCH_RUNTIME_REVERT_INDEX_OUTCOMES = [
  "restored",
  "partial",
  "changed-after-turn",
  "head-moved",
  "unavailable",
  "index-flags-changed",
] as const;

export type CodingWorkbenchRuntimeRevertIndexOutcome =
  (typeof CODING_WORKBENCH_RUNTIME_REVERT_INDEX_OUTCOMES)[number];

/** Session facet of the revert channel: the status of the presented cookie only (ADR-0141). */
export const CODING_WORKBENCH_RUNTIME_REVERT_SESSION_STATES = ["active", "unpaired"] as const;

export type CodingWorkbenchRuntimeRevertSession =
  (typeof CODING_WORKBENCH_RUNTIME_REVERT_SESSION_STATES)[number];

/** Closed reasons a run offers no Undo for the newest turn. */
export const CODING_WORKBENCH_RUNTIME_REVERT_UNAVAILABLE = [
  "windows",
  "state-path-too-long",
  "turn-not-recorded",
  "undo-record-damaged",
] as const;

/**
 * Why a run has no Undo whatever its newest turn did: `windows` on a delivered system without it,
 * `keiko-restarted` for a run that ended before Keiko was started again. Its runtime, and with it
 * the record an undo is proven against, lived only as long as that Keiko did.
 */
export const CODING_WORKBENCH_RUNTIME_REVERT_RUN_UNAVAILABLE = [
  "windows",
  "keiko-restarted",
  "run-stopped",
] as const;

export type CodingWorkbenchRuntimeRevertRunUnavailable =
  (typeof CODING_WORKBENCH_RUNTIME_REVERT_RUN_UNAVAILABLE)[number];

export type CodingWorkbenchRuntimeRevertUnavailable =
  (typeof CODING_WORKBENCH_RUNTIME_REVERT_UNAVAILABLE)[number];

/**
 * `GET /runs/:runId/revert`: absent `revert` means no undo is available for the run (a runtime
 * without snapshots, a run that is not live, or a session the runtime cannot read). An unpaired
 * caller receives the constant `{ session: "unpaired" }` regardless of the run.
 */
export interface CodingWorkbenchRuntimeRevertChannelPayload {
  readonly session: CodingWorkbenchRuntimeRevertSession;
  readonly revert?: CodingWorkbenchRuntimeRevertState | undefined;
  /** What Git holds after the newest turn; absent without Git or a turn Keiko saw begin. */
  readonly git?: CodingWorkbenchRuntimeGitOutcome | undefined;
  /** Set while the run has no Undo at all; the Workbench says it beside changed files only. */
  readonly unavailable?: CodingWorkbenchRuntimeRevertRunUnavailable | undefined;
}

/**
 * Git's own answer after a turn: the commit Keiko made in it, if any, and the files that are not
 * committed, with those that already were so before the turn. `uncounted` states that there were
 * too many of those files to list, before the turn or after it, or that the read at the end of the
 * run failed, in Git or on a file, so that its files can no longer be told from later ones;
 * `unreadable` that this read of Git or of a file failed, or the one before the turn, without which
 * nothing can be stated about it. So the Workbench never guesses.
 */
export type CodingWorkbenchRuntimeGitOutcome =
  | {
      readonly state: "read";
      /** Whether the turn committed or wrote anything; a turn that did neither gets no line. */
      readonly changed: boolean;
      readonly commit?: CodingWorkbenchRuntimeGitCommit | undefined;
      readonly uncommittedCount: number;
      readonly uncommittedBeforeCount: number;
    }
  | { readonly state: "uncounted"; readonly commit?: CodingWorkbenchRuntimeGitCommit | undefined }
  | { readonly state: "unreadable" };

export interface CodingWorkbenchRuntimeGitCommit {
  readonly sha: string;
  readonly branch?: string;
}

export function unpairedCodingWorkbenchRuntimeRevertChannelPayload(): CodingWorkbenchRuntimeRevertChannelPayload {
  return { session: "unpaired" };
}

function revertCountValid(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= CODING_WORKBENCH_RUNTIME_REVERT_MAX_COUNT
  );
}

function validateRevertState(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push("revertChannelPayload.revert must be an object");
    return;
  }
  errors.push(
    ...exactKeys(
      value,
      [
        "staged",
        "restoreUnavailable",
        "fileCount",
        "additions",
        "deletions",
        "files",
        "unattributed",
        "index",
        "indexPathCount",
        "indexIncomplete",
        "unsettled",
        "interrupted",
        "unavailable",
      ],
      "revertChannelPayload",
    ),
  );
  if (typeof value.staged !== "boolean") errors.push("revertChannelPayload.staged is invalid");
  if (
    value.index !== undefined &&
    !isOneOf(value.index, CODING_WORKBENCH_RUNTIME_REVERT_INDEX_OUTCOMES)
  )
    errors.push("revertChannelPayload.index is invalid");
  for (const key of ["fileCount", "additions", "deletions"] as const) {
    if (!revertCountValid(value[key])) errors.push(`revertChannelPayload.${key} is invalid`);
  }
  if (value.indexPathCount !== undefined && !revertCountValid(value.indexPathCount))
    errors.push("revertChannelPayload.indexPathCount is invalid");
  validateRevertFiles(value, errors);
  validateRevertFlags(value, errors);
}

function validateRevertFiles(value: Record<string, unknown>, errors: string[]): void {
  if (value.files !== undefined && !turnFilesValid(value.files, value.fileCount))
    errors.push("revertChannelPayload.files is invalid");
  if (value.interrupted !== undefined && !interruptedRevertValid(value.interrupted))
    errors.push("revertChannelPayload.interrupted is invalid");
  if (value.unattributed !== undefined && !unattributedValid(value.unattributed, value.fileCount))
    errors.push("revertChannelPayload.unattributed is invalid");
}

function interruptedRevertValid(value: unknown): boolean {
  return (
    isRecord(value) &&
    exactKeys(
      value,
      ["action", "written", "outstanding", "byHand", "unclear", "staged"],
      "interrupted",
    ).length === 0 &&
    isCodingWorkbenchRuntimeRevertAction(value.action) &&
    [value.written, value.outstanding, value.byHand, value.unclear].every(interruptedFilesValid) &&
    (value.staged === undefined || value.staged === true)
  );
}

function interruptedFilesValid(value: unknown): boolean {
  return (
    isRecord(value) &&
    exactKeys(value, ["count", "paths"], "files").length === 0 &&
    revertCountValid(value.count) &&
    Array.isArray(value.paths) &&
    value.paths.length <= CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES &&
    value.paths.length <= Number(value.count) &&
    value.paths.every(isCodingWorkbenchTurnFilePath)
  );
}

function unattributedValid(value: unknown, fileCount: unknown): boolean {
  return (
    isRecord(value) &&
    exactKeys(value, ["count", "paths"], "unattributed").length === 0 &&
    revertCountValid(value.count) &&
    Number(value.count) > 0 &&
    Number(value.count) <= Number(fileCount) &&
    Array.isArray(value.paths) &&
    value.paths.length <= CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES &&
    value.paths.length <= Number(value.count) &&
    value.paths.every(isCodingWorkbenchTurnFilePath)
  );
}

function turnFilesValid(value: unknown, fileCount: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES &&
    value.length <= Number(fileCount) &&
    value.every(turnFileValid)
  );
}

function turnFileValid(value: unknown): boolean {
  return (
    isRecord(value) &&
    exactKeys(value, ["path", "additions", "deletions"], "file").length === 0 &&
    isCodingWorkbenchTurnFilePath(value.path) &&
    revertCountValid(value.additions) &&
    revertCountValid(value.deletions)
  );
}

// What a reader of a path cannot see. Joiners and the two emoji presentation marks stay: Persian
// words and emoji are written with them.
const HIDDEN_IN_PATH =
  /(?![\u200c\u200d]|[\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** A path a list can show on one line as what it is: bounded, and with nothing hidden in it. */
export function isCodingWorkbenchTurnFilePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CODING_WORKBENCH_RUNTIME_REVERT_MAX_PATH_CHARS &&
    !HIDDEN_IN_PATH.test(value)
  );
}

function validateRevertFlags(value: Readonly<Record<string, unknown>>, errors: string[]): void {
  if (
    value.restoreUnavailable !== undefined &&
    (value.restoreUnavailable !== true || value.staged !== true || value.unsettled === true)
  )
    errors.push("revertChannelPayload.restoreUnavailable is invalid");
  if (
    value.unavailable !== undefined &&
    !isOneOf(value.unavailable, CODING_WORKBENCH_RUNTIME_REVERT_UNAVAILABLE)
  )
    errors.push("revertChannelPayload.unavailable is invalid");
  for (const key of ["indexIncomplete", "unsettled"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "boolean")
      errors.push(`revertChannelPayload.${key} is invalid`);
  }
}

function isGitCommit(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === "sha" || key === "branch") &&
    typeof value.sha === "string" &&
    /^[0-9a-f]{7,64}$/u.test(value.sha) &&
    (value.branch === undefined ||
      (typeof value.branch === "string" && value.branch.length > 0 && value.branch.length <= 255))
  );
}

function isGitCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

const GIT_OUTCOME_KEYS: ReadonlyMap<unknown, readonly string[]> = new Map([
  ["read", ["state", "changed", "commit", "uncommittedCount", "uncommittedBeforeCount"]],
  ["uncounted", ["state", "commit"]],
  ["unreadable", ["state"]],
]);

function isGitOutcome(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = GIT_OUTCOME_KEYS.get(value.state);
  if (keys === undefined || !Object.keys(value).every((key) => keys.includes(key))) return false;
  if (value.commit !== undefined && !isGitCommit(value.commit)) return false;
  return (
    value.state !== "read" ||
    (typeof value.changed === "boolean" &&
      isGitCount(value.uncommittedCount) &&
      isGitCount(value.uncommittedBeforeCount))
  );
}

/** Exact keys, a valid session facet, bounded counts, and no revert state for an unpaired caller. */
export function validateCodingWorkbenchRuntimeRevertChannelPayload(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeRevertChannelPayload> {
  if (!isRecord(value)) return invalid("revert channel payload must be an object");
  const errors = channelEnvelopeErrors(
    value,
    "revertChannelPayload",
    CODING_WORKBENCH_RUNTIME_REVERT_SESSION_STATES,
    ["revert", "git", "unavailable"],
  );
  if (
    value.unavailable !== undefined &&
    !isOneOf(value.unavailable, CODING_WORKBENCH_RUNTIME_REVERT_RUN_UNAVAILABLE)
  ) {
    errors.push("revertChannelPayload.unavailable is invalid");
  }
  if (value.revert !== undefined) validateRevertState(value.revert, errors);
  if (value.git !== undefined && !isGitOutcome(value.git)) {
    errors.push("revertChannelPayload.git is invalid");
  }
  return result(value, errors);
}

/**
 * The actions on a message Keiko delivered into a running turn and the runtime has not handed to the
 * model yet (S07, ADR-0137 D10): `cancel` withdraws it, `promote` changes a queued message to `steer`
 * so it joins the turn at its next step (Send now). Closed, so the browser can name nothing else.
 */
export type CodingWorkbenchRuntimeInboxAction = "cancel" | "promote";

export const CODING_WORKBENCH_RUNTIME_INBOX_ACTIONS: readonly CodingWorkbenchRuntimeInboxAction[] =
  Object.freeze(["cancel", "promote"] as const);

export function isCodingWorkbenchRuntimeInboxAction(
  value: unknown,
): value is CodingWorkbenchRuntimeInboxAction {
  return isOneOf(value, CODING_WORKBENCH_RUNTIME_INBOX_ACTIONS);
}

/** At most this many pending messages ride one listing: the most a run retains (ADR-0137 D10). */
export const CODING_WORKBENCH_RUNTIME_INBOX_ITEMS_MAX = 32;
/** The operator's own text as a one-line preview; longer text ends in an ellipsis. */
export const CODING_WORKBENCH_RUNTIME_INBOX_PREVIEW_MAX_CHARS = 200;
const CODING_WORKBENCH_RUNTIME_INBOX_ITEM_ID = /^msg_[A-Za-z0-9_-]{1,251}$/u;

/**
 * Transport shape of a pending message's id (the runtime's own message id, which Keiko minted when it
 * delivered the message). Whether the id names a message of THIS run's turn that is still pending is
 * the server's decision; the browser only hands back an id it was listed.
 */
export function isCodingWorkbenchRuntimeInboxItemId(value: unknown): value is string {
  return typeof value === "string" && CODING_WORKBENCH_RUNTIME_INBOX_ITEM_ID.test(value);
}

/** Body of `POST /runs/:runId/inbox`: the usual revision-bound envelope, the action and the item. */
export interface CodingWorkbenchRuntimeInboxRequest {
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly action: CodingWorkbenchRuntimeInboxAction;
  readonly itemId: string;
}

export function parseCodingWorkbenchRuntimeInboxRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeInboxRequest> {
  if (!isRecord(value)) return invalid("inbox request must be an object");
  const errors = exactKeys(
    value,
    ["requestId", "expectedRevision", "action", "itemId"],
    "inboxRequest",
  );
  validateRequestId(value.requestId, errors);
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    errors.push("expectedRevision must be a non-negative safe integer");
  }
  if (!isCodingWorkbenchRuntimeInboxAction(value.action)) errors.push("action is invalid");
  if (!isCodingWorkbenchRuntimeInboxItemId(value.itemId)) errors.push("itemId is invalid");
  return result(value, errors);
}

/**
 * One message Keiko delivered into the running turn that is still waiting: how it will be delivered
 * and the operator's own text as a one-line preview (control and invisible characters removed,
 * whitespace collapsed, at most `CODING_WORKBENCH_RUNTIME_INBOX_PREVIEW_MAX_CHARS`). Nothing the
 * runtime holds about the message beside its id and delivery ever rides this projection.
 */
export interface CodingWorkbenchRuntimeInboxItem {
  readonly itemId: string;
  readonly delivery: CodingWorkbenchPromptDelivery;
  readonly preview: string;
}

/** Session facet of the inbox channel: the status of the presented cookie only (ADR-0141). */
export const CODING_WORKBENCH_RUNTIME_INBOX_SESSION_STATES = ["active", "unpaired"] as const;

export type CodingWorkbenchRuntimeInboxSession =
  (typeof CODING_WORKBENCH_RUNTIME_INBOX_SESSION_STATES)[number];

/**
 * `GET /runs/:runId/inbox`: the pending messages of the turn that is running, in the order the
 * runtime will hand them to the model (every `steer` message, then every `queue` message, each in
 * the order it was delivered). Absent `items` means the run offers none (a mapped profile, a run
 * whose turn is not in flight, a listing the runtime could not give); present and empty means
 * nothing is waiting. An unpaired caller receives the constant `{ session: "unpaired" }` regardless
 * of the run, so the route is not an existence oracle.
 */
export interface CodingWorkbenchRuntimeInboxChannelPayload {
  readonly session: CodingWorkbenchRuntimeInboxSession;
  readonly items?: readonly CodingWorkbenchRuntimeInboxItem[] | undefined;
}

export function unpairedCodingWorkbenchRuntimeInboxChannelPayload(): CodingWorkbenchRuntimeInboxChannelPayload {
  return { session: "unpaired" };
}

function inboxItemErrors(entry: unknown, index: number, seen: Set<string>): string[] {
  const path = `items[${String(index)}]`;
  if (!isRecord(entry)) return [`${path} must be an object`];
  const errors = exactKeys(entry, ["itemId", "delivery", "preview"], path);
  if (!isCodingWorkbenchRuntimeInboxItemId(entry.itemId)) {
    errors.push(`${path}.itemId is invalid`);
  } else if (seen.has(entry.itemId)) {
    errors.push(`${path}.itemId repeats an earlier item`);
  } else {
    seen.add(entry.itemId);
  }
  if (!isCodingWorkbenchPromptDelivery(entry.delivery)) errors.push(`${path}.delivery is invalid`);
  if (
    !validateUntrustedDisplayText(entry.preview, CODING_WORKBENCH_RUNTIME_INBOX_PREVIEW_MAX_CHARS, {
      minChars: 0,
    })
  ) {
    errors.push(`${path}.preview must be bounded display text`);
  }
  return errors;
}

function inboxListErrors(items: unknown): string[] {
  return boundedListErrors(
    items,
    "inboxChannelPayload.items",
    CODING_WORKBENCH_RUNTIME_INBOX_ITEMS_MAX,
    inboxItemErrors,
  );
}

/** Exact keys, a valid session facet, a bounded duplicate-free listing, none when unpaired. */
export function validateCodingWorkbenchRuntimeInboxChannelPayload(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeInboxChannelPayload> {
  if (!isRecord(value)) return invalid("inbox channel payload must be an object");
  const errors = channelEnvelopeErrors(
    value,
    "inboxChannelPayload",
    CODING_WORKBENCH_RUNTIME_INBOX_SESSION_STATES,
    ["items"],
  );
  if (value.items !== undefined) errors.push(...inboxListErrors(value.items));
  return result(value, errors);
}

export interface CodingWorkbenchRuntimeStopRequest {
  readonly requestId: string;
}

export interface CodingWorkbenchRuntimeResumeRequest {
  readonly requestId: string;
  /** Omitted means retain the run's current mode; supplied values may only narrow it. */
  readonly requestedMode?: CodingWorkbenchMode | undefined;
}

export interface CodingWorkbenchRuntimeTakeoverRequest {
  readonly requestId: string;
}

export type CodingWorkbenchRuntimeApprovalDecision = "approved" | "denied";

export const CODING_WORKBENCH_RUNTIME_APPROVAL_DECISIONS: readonly CodingWorkbenchRuntimeApprovalDecision[] =
  Object.freeze(["approved", "denied"] as const);

/**
 * The bounded, content-free permission fact required to bind an approval decision to a snapshot.
 * This deliberately reuses the existing validated public permission vocabulary.
 */
export type CodingWorkbenchRuntimePendingPermission = Pick<
  CodingWorkbenchPermissionRequest,
  | "requestId"
  | "kind"
  | "actionClass"
  | "reasonCode"
  | "actionKind"
  | "scopeLabel"
  | "risk"
  | "policyReason"
  | "connectorScopes"
  | "commandLabel"
  | "nativePermission"
  | "callId"
  | "expiresAt"
>;

export interface CodingWorkbenchRuntimeApprovalDecisionRequest {
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly decision: CodingWorkbenchRuntimeApprovalDecision;
  readonly grantScope?: "once" | "task" | undefined;
  readonly commandTemplateId?: string | undefined;
  readonly safeArgumentClasses?: readonly string[] | undefined;
}

// Body for POST /runs/:runId/research/revoke (#2387). Bound to the observed revision and the exact
// grant id so a stale or forged revoke fails closed; the server drops the grant for the parent AND
// every child and answers with the revision-bumped, grant-absent snapshot.
export interface CodingWorkbenchRuntimeResearchRevokeRequest {
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly grantId: string;
}

export type CodingWorkbenchRuntimeResultStatus = "cancelled" | "failed" | "signalled" | "succeeded";

export interface CodingWorkbenchRuntimeProcessSummary {
  readonly byteCount: number;
  readonly lineCount: number;
  readonly sha256: string;
  readonly truncated: boolean;
}

export interface CodingWorkbenchRuntimeResult {
  readonly status: CodingWorkbenchRuntimeResultStatus;
  readonly exitCode: number | null;
  readonly output: CodingWorkbenchRuntimeProcessSummary;
  readonly error: CodingWorkbenchRuntimeProcessSummary;
}

export type CodingWorkbenchContextUsageSource = "estimated" | "provider-reported";

/** Optional measured attribution. Omitted categories were not reported and must not be inferred. */
export interface CodingWorkbenchContextUsageBreakdown {
  readonly conversationMessagesTokens?: number | undefined;
  readonly systemContextTokens?: number | undefined;
  readonly toolDefinitionTokens?: number | undefined;
  readonly providerAccountingAdjustmentTokens?: number | undefined;
}

export interface CodingWorkbenchContextCompaction {
  readonly count: number;
  readonly lastCompactedAt?: string | undefined;
  readonly thresholdTokens?: number | undefined;
}

export type CodingWorkbenchContextUsage =
  | {
      readonly state: "unavailable";
      readonly updatedAt: string;
    }
  | {
      readonly state: "available";
      readonly source: CodingWorkbenchContextUsageSource;
      readonly capacityTokens: number;
      readonly usedInputTokens: number;
      readonly reservedOutputTokens: number;
      readonly freeTokens: number;
      readonly breakdown?: CodingWorkbenchContextUsageBreakdown | undefined;
      readonly cumulativePromptTokens: number;
      readonly runPromptBudgetTokens?: number | undefined;
      readonly compaction?: CodingWorkbenchContextCompaction | undefined;
      readonly updatedAt: string;
    };

const CODING_WORKBENCH_STARTUP_MEMORY_WAIT_REASONS = [
  "memory-pressure",
  "os-memory-pressure",
  "in-flight-starts",
  "observation-unavailable",
] as const;
export type CodingWorkbenchStartupMemoryWaitReason =
  (typeof CODING_WORKBENCH_STARTUP_MEMORY_WAIT_REASONS)[number];

/**
 * Why a run that asked to continue its task's runtime session started a fresh one instead: the
 * task's Coding History is its context, and every change in the workspace stays. A closed,
 * content-free class of the server's continuity reason; absent when the session continued, when
 * nothing was asked, or when retention is switched off by configuration.
 */
export const CODING_WORKBENCH_FRESH_SESSION_REASONS = [
  "previous-session-not-kept",
  "wake-predecessor-fenced",
  "runtime-changed",
  "workspace-changed",
  "previous-session-unusable",
  "memory-changed",
  "model-keeps-no-history",
] as const;
export type CodingWorkbenchFreshSessionReason =
  (typeof CODING_WORKBENCH_FRESH_SESSION_REASONS)[number];

/**
 * Why a recovered run offers no Retry (#4698 review): `start-selection-unreadable` says the stored
 * selection it was admitted with cannot be read, so a Retry has nothing to inherit and could only
 * guess; the Workbench offers a new task instead. Closed and content-free.
 */
export const CODING_WORKBENCH_RETRY_UNAVAILABLE_REASONS = ["start-selection-unreadable"] as const;
export type CodingWorkbenchRetryUnavailableReason =
  (typeof CODING_WORKBENCH_RETRY_UNAVAILABLE_REASONS)[number];

/**
 * Content-free status projection. `runId` is intentionally optional for unbound availability
 * states; task/workspace/authority/process/model content never crosses this boundary.
 */
export interface CodingWorkbenchRuntimeSnapshot {
  readonly schemaVersion: typeof CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION;
  readonly state: CodingWorkbenchRuntimeStateName;
  readonly revision: number;
  readonly updatedAt: string;
  /** When the run settled. Present only when `updatedAt` has moved on since, as after an undo. */
  readonly settledAt?: string | undefined;
  /** Latest measured attempts by verifier in this live server's completed run. No delivery authority. */
  readonly latestChecks?: readonly CodingWorkbenchVerificationSummary[] | undefined;
  /**
   * What this run does not offer of the project, and which agents run on another model than they ask
   * for: the two facts the event stream tells once. The server process that started the run holds
   * them, so that a page loaded again still tells the person, also after the run has ended.
   */
  readonly refusedProjectAgents?: readonly CodingWorkbenchRefusedProjectAgent[] | undefined;
  readonly replacedAgentModels?: readonly CodingWorkbenchReplacedAgentModel[] | undefined;
  /** Present only on the owning paired browser's status read for its pending admission. */
  readonly startupMemoryWait?: CodingWorkbenchStartupMemoryWaitReason | undefined;
  /** The optional supervisor was unavailable. Existing macOS receipts use Seatbelt. */
  readonly processGuardUnavailable?: true | undefined;
  /** A confirmed incomplete rollback is independent of the run's terminal reason. */
  readonly rollbackIncomplete?: true | undefined;
  /** Present only for the Windows process-tree fallback. */
  readonly windowsProcessTracking?: true | undefined;
  /** The guard is missing because the person chose that for the project, not because it can't start. */
  readonly windowsSandboxDeclined?: true | undefined;
  /** The guard is missing because its start check gave no answer, not because a start was refused. */
  readonly processGuardUnanswered?: true | undefined;
  /** The run's project checks wait for the person: they could only run without the sandbox. */
  readonly unprotectedCheck?: CodingWorkbenchUnprotectedReason | undefined;
  /** Set when the run asked to continue its task's session and started a fresh one instead. */
  readonly freshSessionReason?: CodingWorkbenchFreshSessionReason | undefined;
  /** The native runtime acknowledged a prompt carrying an excerpt of the earlier conversation. */
  readonly freshSessionHistoryDispatched?: true | undefined;
  readonly runId?: string | undefined;
  /** Original start/retry intent; never rewritten by a narrower resume. */
  readonly requestedMode?: CodingWorkbenchMode | undefined;
  /** Server-confirmed live authority after ceiling and resume narrowing. */
  readonly effectiveMode?: CodingWorkbenchMode | undefined;
  readonly runtimeSource?: CodingWorkbenchRuntimeSource | undefined;
  readonly modelSource?: CodingWorkbenchModelSource | undefined;
  /**
   * The model this run was started with and the primary agent of its latest accepted turn
   * (#4068 W12). The server process that started the run holds them; absent reads as not reported,
   * never as the browser's current selection.
   */
  readonly modelId?: string | undefined;
  readonly agent?: CodingWorkbenchAgent | undefined;
  readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
  /**
   * Present exactly when `failureCode` is `verification-not-evidenced` and the server recorded the
   * concrete gap (#4491); absent on a run settled by an older Keiko, which reads as a generic gap.
   */
  readonly verificationGap?: CodingWorkbenchVerificationGap | undefined;
  /**
   * Present only with the `check-failed` gap when Keiko asked the model to look at the failing check
   * and the model changed no code afterwards (U-38): the check is still red and this run did not
   * change it. Absent on every other settlement.
   */
  readonly verificationGapDetail?: CodingWorkbenchVerificationGapDetail | undefined;
  /**
   * Present only on a `cancelled` run that Keiko's own shutdown ended (U-31): the person did not
   * press Stop, so the Workbench says Keiko was closed and whether work was in flight. Absent on a
   * person's own Stop and on a run settled by an older Keiko.
   */
  readonly stopCause?: CodingWorkbenchStopCause | undefined;
  /**
   * A Build run that ended `succeeded` although the model never called a tool: no file was changed
   * and no command ran (FU-1221-08.1). The server states it; the outcome stays what the turn was.
   */
  readonly noToolsUsed?: true | undefined;
  /**
   * Present only on a `recovery-required` run whose first cause is on record (#4944): what ended the
   * run before its process end could not be confirmed. `failureCode` keeps naming the open question.
   */
  readonly recoveryCause?: CodingWorkbenchRuntimeFailureCode | undefined;
  /** Honest runtime/provider accounting; unavailable never implies a guessed model limit. */
  readonly contextUsage?: CodingWorkbenchContextUsage | undefined;
  /**
   * Present only on an ended run whose programs were not proven to be gone. It never changes the
   * result, and a later proof removes it. The process identity stays in the server ledger.
   */
  readonly processEnd?: "unconfirmed" | undefined;
  /** The person closed the note of this ended run; every window then leaves it out. */
  readonly noteClosed?: true | undefined;
  /** Present exactly while the runtime is awaiting an operator decision. */
  readonly pendingPermission?: CodingWorkbenchRuntimePendingPermission | undefined;
  /**
   * Why the run is `paused`. Absent means an operator paused it from the Workbench, which is what
   * `paused` used to mean unconditionally. A value names a decision only a local human can make and
   * a governed tool is waiting in place for; the run resumes itself once that decision lands, so
   * the operator's action is the decision, not a Resume click.
   */
  readonly pauseReason?: CodingWorkbenchOperatorDecision | undefined;
  /** Terminal, body-free process outcome; never contains stdout or stderr content. */
  readonly result?: CodingWorkbenchRuntimeResult | undefined;
  /**
   * Present exactly when the run was started from an accepted GitHub issue (#3385). Digests, a
   * number and a branch name only — the issue's text never crosses this boundary.
   */
  readonly issueBinding?: CodingWorkbenchIssueBinding | undefined;
  /** Latest durable commit receipt; no message, paths, command or approval token. */
  readonly verifiedCommitResult?: VerifiedCommitResult | undefined;
  /** Durable repository delivery facts; no authored text, command, credentials or approval grant. */
  readonly draftDelivery?: DraftDeliveryRecord | undefined;
  /** Last bounded CI observation. Its timestamp and head binding confer no execution authority. */
  readonly ciReadiness?: ReadinessSnapshot | undefined;
  /**
   * Present exactly when a stable succeeded head has an automatic description-draft attempt
   * (#3401). No title, body, diff or model text ever crosses this boundary — see
   * `WorkbenchDescriptionStatus`. Generation grants no remote-write authority: applying the draft
   * still uses #3399's existing PR preview, policy and one-use approval.
   */
  readonly descriptionStatus?: WorkbenchDescriptionStatus | undefined;
  readonly conversationId?: string | undefined;
  /**
   * The task workspace the server bound this run to at its start: the same opaque id the task
   * workspace API reports. A window freezes a run's root only from a binding with this id, so a
   * run never opens files in another task's checkout (#4698).
   */
  readonly workspaceId?: string | undefined;
  /**
   * The selection the run was admitted with, which a Retry inherits whole (#4698). Absent for a run
   * admitted before selections were frozen; such a run offers no Retry.
   */
  readonly startSelection?: CodingWorkbenchRunStartSelection | undefined;
  /** Present when this run cannot be retried; the Workbench offers a new task instead. */
  readonly retryUnavailable?: CodingWorkbenchRetryUnavailableReason | undefined;
  /**
   * The mode this run was last allowed (a Resume may have narrowed it): the most a Retry may ask
   * for (#4698 lab audit). The server states it for every run, `governed-assist` for a run recorded
   * before the mode was (`lastAllowedCodingRunMode`).
   */
  readonly allowedMode?: CodingWorkbenchMode | undefined;
}

export type CodingWorkbenchRuntimeStatus = CodingWorkbenchRuntimeSnapshot;

/**
 * The ONE answer to "which mode was this run last allowed" (#4698 lab audit): the mode its launch
 * granted, narrowed by any accepted Resume. A run recorded before that record existed proves no
 * granted mode, and its stored request cannot establish one once the ceiling may have changed, so
 * it is capped at the narrowest mode, `governed-assist` (#4698 review). The Retry cap, the scheduled
 * wake, a Resume, the readiness answer for a live run and the Workbench Retry all read it, so none
 * reports or starts broader than the run held.
 */
export function lastAllowedCodingRunMode(
  snapshot: Pick<CodingWorkbenchRuntimeSnapshot, "allowedMode">,
): CodingWorkbenchMode {
  return snapshot.allowedMode ?? "governed-assist";
}

export type CodingWorkbenchRuntimeSseEventKind = "status" | "runtime-event";

export const CODING_WORKBENCH_RUNTIME_SSE_EVENT_KINDS: readonly CodingWorkbenchRuntimeSseEventKind[] =
  Object.freeze(["status", "runtime-event"] as const);

/**
 * Bounded SSE projection. It reports only the lifecycle vocabulary, a monotonic revision, and a
 * safe cursor; raw prompt/model/process/workspace content remains on the server's transient path.
 */
export type CodingWorkbenchRuntimeSseEvent =
  | {
      readonly schemaVersion: typeof CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION;
      readonly cursor: string;
      readonly sequence: number;
      readonly occurredAt: string;
      readonly kind: "status";
      readonly runId: string;
      readonly state: CodingWorkbenchRuntimeStateName;
      readonly revision: number;
      readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
      /** See `CodingWorkbenchRuntimeSnapshot.verificationGap`. */
      readonly verificationGap?: CodingWorkbenchVerificationGap | undefined;
    }
  | {
      readonly schemaVersion: typeof CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION;
      readonly cursor: string;
      readonly sequence: number;
      readonly occurredAt: string;
      readonly kind: "runtime-event";
      readonly runId: string;
      readonly state: CodingWorkbenchRuntimeStateName;
      readonly revision: number;
      // An adapter event kind, or one of the SSE-only gateway facts (#3873 review).
      readonly eventKind: CodingWorkbenchRuntimeEventKind | CodingWorkbenchGatewayEventKind;
      readonly failureCode?:
        CodingWorkbenchRuntimeFailureCode | CodingWorkbenchTurnFailureCode | undefined;
      /**
       * The normalized #2387 outcome for a research-performed / skill-invoked / child-run-* frame.
       * `limit-reached` and `stopped` stay distinct from `denied` so the timeline never mislabels an
       * exhausted budget or a cascaded stop as a failure. Absent for every other event kind.
       */
      readonly auxiliaryOutcome?: CodingWorkbenchAuxiliaryStatus | undefined;
      /**
       * #2637: present as `untrusted` on an accepted `research-performed` frame, so the timeline can
       * tell the operator that the page text the run just took in is quarantined third-party data.
       * A constant marker — it names the channel's trust, never a byte of the page. Absent on every
       * other frame.
       */
      readonly contentTrust?: CodingWorkbenchContentTrust | undefined;
      /** Optional measured check metadata on verification-summarized events only. */
      readonly verificationSummary?: CodingWorkbenchVerificationSummary | undefined;
      /** Required only on native-retry-changed; null reports the native producer's clear. */
      readonly nativeRetry?: CodingWorkbenchNativeRetry | null | undefined;
      /** Required only on native-subagents-changed (U-52): the run's active subagent sessions. */
      readonly activeSubagentCount?: number | undefined;
      /** Required only on native-mcp-starting-changed: selected MCP servers still starting. */
      readonly startingMcpServerCount?: number | undefined;
      /** Required only on native-agent-models-refused (U-53): settings for agents the run lacks. */
      readonly refusedAgentModelCount?: number | undefined;
      /** Required only on native-project-agents-refused: what the run does not offer of the project. */
      readonly refusedProjectAgents?: readonly CodingWorkbenchRefusedProjectAgent[] | undefined;
      /** Required only on native-agent-models-refused: agents that run on another model. */
      readonly replacedAgentModels?: readonly CodingWorkbenchReplacedAgentModel[] | undefined;
    };

// The text of a request. A slash command takes its arguments from it, and a command such as
// `/review` needs none, so only a request that names a command may carry an empty text.
function validateTaskIntent(value: unknown, errors: string[], commandNamed = false): void {
  const minimum = commandNamed ? 0 : 1;
  if (typeof value !== "string" || value.length < minimum || value.length > 65_536) {
    errors.push(
      commandNamed
        ? "taskIntent must be a bounded string"
        : "taskIntent must be a bounded non-empty string",
    );
  }
}

// Mentions are supplementary like a command: an absent field adds no key.
function validateMentions(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  const mentions = parseCodingWorkbenchPromptMentions(value);
  if (!mentions.ok) errors.push(...mentions.errors);
}

// A command is a supplementary field like `agent`: an absent one adds no key, an invalid one
// reports the command parser's own reasons.
function validateCommandRequest(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  const command = parseCodingWorkbenchCommandRequest(value);
  if (!command.ok) errors.push(...command.errors);
}

function validateAgent(value: unknown, errors: string[]): void {
  if (value !== undefined && !isCodingWorkbenchAgent(value)) errors.push("agent is invalid");
}

// A start names a built-in agent only: a custom primary agent exists in a run's own listing, so it
// can be chosen for a follow-up once that run lists it, never for a run that does not exist yet.
function validateStartAgent(value: unknown, errors: string[]): void {
  if (value !== undefined && !isCodingWorkbenchBuiltInAgent(value)) errors.push("agent is invalid");
}

function validateRuntimePreference(value: unknown, errors: string[]): void {
  if (value !== undefined && !isOneOf(value, CODING_WORKBENCH_RUNTIME_PREFERENCES)) {
    errors.push("runtimePreference is invalid");
  }
}

function containsControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 31 || code === 127;
  });
}

function validateRuntimeModelId(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS ||
    containsControlCharacter(value)
  ) {
    errors.push("modelId must be bounded safe text");
  }
}

function validateReasoningEffort(value: unknown, errors: string[]): void {
  if (value !== undefined && !isOneOf(value, MODEL_REASONING_EFFORTS)) {
    errors.push("reasoningEffort is invalid");
  }
}

// Transport shape only: one bounded, control-character-free string, sharing the parser's own
// length bound so a reference the contract admits is never one the parser refuses for size. What
// the text MEANS is decided by the server-side resolver against the active repository.
function validateIssueRef(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > GITHUB_ISSUE_REFERENCE_MAX_CHARS ||
    containsControlCharacter(value)
  ) {
    errors.push("issueRef must be bounded safe text");
  }
}

function validateIssuePurpose(value: unknown, issueRef: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (issueRef === undefined || (value !== "context" && value !== "delivery")) {
    errors.push("issuePurpose requires an issue reference and a supported purpose");
  }
}

function validateProjectMemoryRequest(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push("projectMemory must be an object");
    return;
  }
  errors.push(...exactKeys(value, ["enabled"], "projectMemory"));
  if (typeof value.enabled !== "boolean") errors.push("projectMemory.enabled must be boolean");
}

export function parseCodingWorkbenchRuntimeStartRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeStartRequest> {
  if (!isRecord(value)) return invalid("start request must be an object");
  const errors = exactKeys(value, START_REQUEST_KEYS, "startRequest");
  validateRequestId(value.requestId, errors);
  validateTaskIntent(value.taskIntent, errors, value.command !== undefined);
  if (value.conversationId !== undefined)
    validateSafeId(value.conversationId, "conversationId", errors, 128);
  if (!isOneOf(value.requestedMode, CODING_WORKBENCH_MODES)) {
    errors.push("requestedMode is invalid");
  }
  validateExpectedWorkspace(value.expectedWorkspace, errors);
  validateRuntimePreference(value.runtimePreference, errors);
  validateRuntimeModelId(value.modelId, errors);
  validateReasoningEffort(value.reasoningEffort, errors);
  validateIssueRef(value.issueRef, errors);
  validateIssuePurpose(value.issuePurpose, value.issueRef, errors);
  validateProjectMemoryRequest(value.projectMemory, errors);
  validateStartAgent(value.agent, errors);
  validateJiraPodId(value.jiraPodId, errors);
  if (value.githubPodId !== undefined && !isChatJiraPodId(value.githubPodId))
    errors.push("githubPodId is invalid");
  validateStartConnectorScopes(value.connectorScopes, value.jiraPodId, errors);
  validateKnowledgeScopes(value.knowledgeScopes, errors);
  validateMcpServerSelection(value.mcpServers, errors);
  validateStartPromptInputs(value, errors);
  if (
    value.expectedIssueBindingDigest !== undefined &&
    (value.issueRef === undefined ||
      typeof value.expectedIssueBindingDigest !== "string" ||
      !/^[a-f0-9]{64}$/u.test(value.expectedIssueBindingDigest))
  ) {
    errors.push("expectedIssueBindingDigest requires an issue reference and sha256 digest");
  }
  return result(value, errors);
}

const START_REQUEST_KEYS: readonly string[] = [
  "requestId",
  "taskIntent",
  "conversationId",
  "requestedMode",
  "expectedWorkspace",
  "runtimePreference",
  "modelId",
  "reasoningEffort",
  "issueRef",
  "expectedIssueBindingDigest",
  "issuePurpose",
  "projectMemory",
  "agent",
  "references",
  "command",
  "mentions",
  "fork",
  "jiraPodId",
  "githubPodId",
  "knowledgeScopes",
  "connectorScopes",
  "mcpServers",
];

// The Pod is named by the id Jira Pod custody minted; what it is allowed to do is decided by the
// server against the caller's own, ready Pods, never by this shape.
function validateJiraPodId(value: unknown, errors: string[]): void {
  if (value !== undefined && !isChatJiraPodId(value)) errors.push("jiraPodId is invalid");
}

function knowledgeScopeId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= KNOWLEDGE_SCOPE_ID_MAX_CHARS &&
    value.trim() === value
    ? value
    : undefined;
}

// Each selection kind names exactly one id field next to `kind`.
const KNOWLEDGE_SCOPE_ID_FIELD = { capsule: "capsuleId", "capsule-set": "capsuleSetId" } as const;

/** The canonical key of one Knowledge Pod selection, or `undefined` for a malformed entry. */
export function codingWorkbenchKnowledgeScopeKey(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const kind = entry.kind;
  if (kind !== "capsule" && kind !== "capsule-set") return undefined;
  const field = KNOWLEDGE_SCOPE_ID_FIELD[kind];
  if (Object.keys(entry).length !== 2 || !(field in entry)) return undefined;
  const id = knowledgeScopeId(entry[field]);
  return id === undefined ? undefined : `${kind}:${id}`;
}

function validateKnowledgeScopes(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX) {
    errors.push("knowledgeScopes is invalid");
    return;
  }
  const keys = value.map(codingWorkbenchKnowledgeScopeKey);
  if (keys.includes(undefined) || new Set(keys).size !== keys.length)
    errors.push("knowledgeScopes is invalid");
}

/** Start selections cannot invent scopes; Jira grants require an explicit Pod selection. */
function validateStartConnectorScopes(value: unknown, podId: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.length > 1 ||
    !value.every((scope) => scope === "issue-tracker.admin") ||
    new Set(value).size !== value.length
  ) {
    errors.push("connectorScopes is invalid");
    return;
  }
  if (value.length > 0 && !isChatJiraPodId(podId))
    errors.push("Jira connectorScopes require jiraPodId");
}

// Names only; which of them a run may use is decided by the server against its registry.
function validateMcpServerSelection(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.length > MCP_SERVER_MAX ||
    !value.every(isMcpServerName) ||
    new Set(value).size !== value.length
  )
    errors.push("mcpServers is invalid");
}

// A fork names the task to fork and, optionally, the message to fork before; it starts a NEW task, so
// it cannot also continue one.
function validateForkRequest(value: Record<string, unknown>, errors: string[]): void {
  if (value.fork === undefined) return;
  if (value.conversationId !== undefined) errors.push("fork cannot continue a conversation");
  if (!isRecord(value.fork)) {
    errors.push("fork must be an object");
    return;
  }
  errors.push(...exactKeys(value.fork, ["taskId", "beforeMessageId"], "fork"));
  validateSafeId(value.fork.taskId, "fork.taskId", errors, 128);
  if (value.fork.beforeMessageId !== undefined) {
    validateSafeId(value.fork.beforeMessageId, "fork.beforeMessageId", errors, 128);
  }
}

// The first prompt's references and command (ADR-0137 D10): the same bounds as a follow-up's, and a
// command turn carries none of an issue's context, so the two never combine.
function validateStartPromptInputs(value: Record<string, unknown>, errors: string[]): void {
  if (value.references !== undefined) {
    const references = parseCodingWorkbenchPromptReferences(value.references);
    if (!references.ok) errors.push(...references.errors);
  }
  validateMentions(value.mentions, errors);
  validateCommandRequest(value.command, errors);
  if (value.command !== undefined && value.issueRef !== undefined) {
    errors.push("command cannot be combined with an issue reference");
  }
  validateForkRequest(value, errors);
}

/** The MCP servers a run may reach: every enabled one, or exactly the listed names. */
export type CodingWorkbenchMcpServerSelection = "all-enabled" | readonly string[];

/**
 * What a run was admitted with that a person consented to: Project Memory and the Pods, Knowledge
 * scopes, connector scopes and MCP servers it may reach (#4698). Every field is stated and nothing
 * means something by being absent: `null` is no Pod, `[]` no scope, `"all-enabled"` every enabled
 * MCP server. Frozen at admission and persisted with the run, projected on its snapshot so the
 * Workbench shows it, and stated whole by a Workbench Retry.
 */
export interface CodingWorkbenchRunStartSelection {
  readonly projectMemory: CodingWorkbenchRuntimeProjectMemoryRequest;
  readonly jiraPodId: string | null;
  readonly githubPodId: string | null;
  readonly knowledgeScopes: readonly CodingWorkbenchKnowledgeScope[];
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[];
  readonly mcpServers: CodingWorkbenchMcpServerSelection;
}

/** The selection fields, in order: every field a start states and a Retry never does. */
export const CODING_WORKBENCH_RUN_SELECTION_FIELDS = [
  "projectMemory",
  "jiraPodId",
  "githubPodId",
  "knowledgeScopes",
  "connectorScopes",
  "mcpServers",
] as const;
export type CodingWorkbenchRunSelectionField =
  (typeof CODING_WORKBENCH_RUN_SELECTION_FIELDS)[number];

/**
 * What a refused Retry can name: `requestedMode`, when the Retry asks for a broader autonomy mode
 * than its predecessor was last allowed (#4698 review). A Retry states no selection, so no
 * selection field can widen.
 */
export const CODING_WORKBENCH_RETRY_WIDENED_FIELDS = ["requestedMode"] as const;
export type CodingWorkbenchRetryWidenedField =
  (typeof CODING_WORKBENCH_RETRY_WIDENED_FIELDS)[number];

/**
 * Why an undo or restore changed no file, carried beside the `invalid-intent` failure code as
 * `revertRefusalReason`, so the Workbench can say it instead of the sentence of a refused start:
 * a file cannot be confirmed unchanged (changed since, written by a command, or in use by
 * another run), the Git index changed, nothing is left to
 * undo or restore, this run's changes cannot be taken back, or another Git step, such as the
 * person's own commit or push, uses the checkout right now.
 */
export const CODING_WORKBENCH_REVERT_REFUSAL_REASONS = [
  "checkout-busy",
  "files-changed",
  "index-changed",
  "nothing-left",
  "not-possible",
] as const;

export type CodingWorkbenchRevertRefusalReason =
  (typeof CODING_WORKBENCH_REVERT_REFUSAL_REASONS)[number];

/** Closed causes shared by admission, the Activity Log and the Workbench. */
export const CODING_WORKBENCH_SLOT_HOLDS = [
  "runtime-slot-held",
  "action-finishing",
  "run-executing",
  "run-starting",
  "task-held-elsewhere",
  "checkout-switching",
  "undo-open",
] as const;
export type CodingWorkbenchSlotHold = (typeof CODING_WORKBENCH_SLOT_HOLDS)[number];

/** The selection an admitted start request froze; an absent start field is its stated default. */
export function codingWorkbenchRunStartSelection(
  request: CodingWorkbenchRuntimeStartRequest,
): CodingWorkbenchRunStartSelection {
  return {
    projectMemory: { enabled: request.projectMemory?.enabled !== false },
    jiraPodId: request.jiraPodId ?? null,
    githubPodId: request.githubPodId ?? null,
    knowledgeScopes: request.knowledgeScopes ?? [],
    connectorScopes: request.connectorScopes ?? [],
    mcpServers: request.mcpServers ?? "all-enabled",
  };
}

/** The start request fields that admit exactly `selection`. */
export function codingWorkbenchRunSelectionFields(
  selection: CodingWorkbenchRunStartSelection,
): Pick<CodingWorkbenchRuntimeStartRequest, CodingWorkbenchRunSelectionField> {
  return {
    projectMemory: { enabled: selection.projectMemory.enabled },
    ...(selection.jiraPodId === null ? {} : { jiraPodId: selection.jiraPodId }),
    ...(selection.githubPodId === null ? {} : { githubPodId: selection.githubPodId }),
    ...(selection.knowledgeScopes.length === 0
      ? {}
      : { knowledgeScopes: selection.knowledgeScopes }),
    ...(selection.connectorScopes.length === 0
      ? {}
      : { connectorScopes: selection.connectorScopes }),
    ...(selection.mcpServers === "all-enabled" ? {} : { mcpServers: selection.mcpServers }),
  };
}

function validateNullablePodId(value: unknown, path: string, errors: string[]): void {
  if (value !== null && !isChatJiraPodId(value)) errors.push(`${path} is invalid`);
}

/** Validates an explicit selection with the very field rules a start request passes. */
export function parseCodingWorkbenchRunStartSelection(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRunStartSelection> {
  if (!isRecord(value)) return invalid("start selection must be an object");
  const errors = exactKeys(value, CODING_WORKBENCH_RUN_SELECTION_FIELDS, "startSelection");
  for (const key of CODING_WORKBENCH_RUN_SELECTION_FIELDS) {
    if (value[key] === undefined) errors.push(`startSelection.${key} is required`);
  }
  if (errors.length > 0) return { ok: false, errors };
  validateProjectMemoryRequest(value.projectMemory, errors);
  validateNullablePodId(value.jiraPodId, "jiraPodId", errors);
  validateNullablePodId(value.githubPodId, "githubPodId", errors);
  validateStartConnectorScopes(value.connectorScopes, value.jiraPodId ?? undefined, errors);
  validateKnowledgeScopes(value.knowledgeScopes, errors);
  if (value.mcpServers !== "all-enabled") validateMcpServerSelection(value.mcpServers, errors);
  return result(value, errors);
}

/**
 * A Retry body: the start's fresh intent and mode, and no selection field at all. A Retry inherits
 * its predecessor's frozen selection whole, as that run was admitted (#4698 review); a different
 * selection is a new task's decision.
 */
export type CodingWorkbenchRuntimeRetryRequest = Omit<
  CodingWorkbenchRuntimeStartRequest,
  CodingWorkbenchRunSelectionField
>;

/**
 * The shape of a Retry body: a start request that states none of the selection fields. A selection
 * field, or any other key a start does not know, is refused as invalid. Nothing is ever read from a
 * field's absence.
 */
export function parseCodingWorkbenchRuntimeRetryRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeStartRequest> {
  if (!isRecord(value)) return invalid("retry request must be an object");
  const stated = CODING_WORKBENCH_RUN_SELECTION_FIELDS.filter((key) => value[key] !== undefined);
  if (stated.length > 0) {
    return invalid(`a retry inherits its selection and states none: ${stated.join(", ")}`);
  }
  return parseCodingWorkbenchRuntimeStartRequest(value);
}

/** How a Retry body resolves against its predecessor's frozen selection. */
export type CodingWorkbenchRuntimeRetryResolution =
  | { readonly ok: true; readonly value: CodingWorkbenchRuntimeStartRequest }
  | { readonly ok: false; readonly kind: "invalid"; readonly errors: readonly string[] }
  | {
      readonly ok: false;
      readonly kind: "selection-widened";
      readonly field: CodingWorkbenchRetryWidenedField;
    };

/**
 * A recovery Retry starts from the predecessor's frozen selection, inherited whole. The autonomy
 * mode may keep or narrow the mode its predecessor was last allowed, never broaden it; a broader
 * mode is a new task's decision (#4698 review). A predecessor without a readable frozen selection
 * is refused before this, by the server, as having nothing to inherit.
 */
export function resolveCodingWorkbenchRuntimeRetryRequest(
  value: unknown,
  frozen: CodingWorkbenchRunStartSelection,
  predecessorMode: CodingWorkbenchMode,
): CodingWorkbenchRuntimeRetryResolution {
  const parsed = parseCodingWorkbenchRuntimeRetryRequest(value);
  if (!parsed.ok) return { ok: false, kind: "invalid", errors: parsed.errors };
  const request = parsed.value;
  if (isCodingWorkbenchModeWidening(predecessorMode, request.requestedMode))
    return { ok: false, kind: "selection-widened", field: "requestedMode" };
  return { ok: true, value: { ...request, ...codingWorkbenchRunSelectionFields(frozen) } };
}

export function parseCodingWorkbenchRuntimeFollowUpRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeFollowUpRequest> {
  if (!isRecord(value)) return invalid("follow-up request must be an object");
  const errors = exactKeys(
    value,
    [
      "requestId",
      "expectedRevision",
      "taskIntent",
      "agent",
      "delivery",
      "references",
      "command",
      "mentions",
    ],
    "followUpRequest",
  );
  validateRequestId(value.requestId, errors);
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    errors.push("expectedRevision must be a non-negative safe integer");
  }
  validateTaskIntent(value.taskIntent, errors, value.command !== undefined);
  validateAgent(value.agent, errors);
  validatePromptDelivery(value, errors);
  validateCommandRequest(value.command, errors);
  validateMentions(value.mentions, errors);
  if (value.references !== undefined) {
    const references = parseCodingWorkbenchPromptReferences(value.references);
    if (!references.ok) errors.push(...references.errors);
  }
  return result(value, errors);
}

// A delivered message joins the turn that is running, so it cannot also switch that turn's agent.
function validatePromptDelivery(value: Record<string, unknown>, errors: string[]): void {
  if (value.delivery === undefined) return;
  if (!isCodingWorkbenchPromptDelivery(value.delivery)) errors.push("delivery is invalid");
  else if (value.agent !== undefined) errors.push("delivery cannot select an agent");
  else if (value.command !== undefined) errors.push("delivery cannot run a command");
}

export function parseCodingWorkbenchRuntimeReadinessRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeReadinessRequest> {
  if (!isRecord(value)) return invalid("runtime readiness request must be an object");
  const errors = exactKeys(value, ["requestedMode"], "runtimeReadinessRequest");
  if (!isOneOf(value.requestedMode, CODING_WORKBENCH_MODES)) {
    errors.push("requestedMode is invalid");
  }
  return result(value, errors);
}

export function isCodingWorkbenchRuntimeRequestId(value: unknown): value is string {
  const errors: string[] = [];
  validateRequestId(value, errors);
  return errors.length === 0;
}

export function parseCodingWorkbenchRuntimeStopRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeStopRequest> {
  return parseRequestIdOnly(value, "stopRequest");
}

export function parseCodingWorkbenchRuntimeResumeRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeResumeRequest> {
  if (!isRecord(value)) return invalid("runtime resume request must be an object");
  const errors = exactKeys(value, ["requestId", "requestedMode"], "runtimeResume");
  validateRequestId(value.requestId, errors);
  if (value.requestedMode !== undefined && !isOneOf(value.requestedMode, CODING_WORKBENCH_MODES)) {
    errors.push("requestedMode is invalid");
  }
  return result(value, errors);
}

export function parseCodingWorkbenchRuntimeTakeoverRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeTakeoverRequest> {
  return parseRequestIdOnly(value, "takeoverRequest");
}

export function parseCodingWorkbenchRuntimeApprovalDecisionRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeApprovalDecisionRequest> {
  if (!isRecord(value)) return invalid("approval decision must be an object");
  const errors = exactKeys(
    value,
    [
      "requestId",
      "expectedRevision",
      "decision",
      "grantScope",
      "commandTemplateId",
      "safeArgumentClasses",
    ],
    "approvalDecision",
  );
  validateRequestId(value.requestId, errors);
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    errors.push("expectedRevision must be a non-negative safe integer");
  }
  if (!isOneOf(value.decision, CODING_WORKBENCH_RUNTIME_APPROVAL_DECISIONS)) {
    errors.push("decision is invalid");
  }
  validateApprovalGrantFields(value, errors);
  return result(value, errors);
}

function validateApprovalGrantFields(value: Record<string, unknown>, errors: string[]): void {
  if (
    value.grantScope !== undefined &&
    value.grantScope !== "once" &&
    value.grantScope !== "task"
  ) {
    errors.push("grantScope is invalid");
  }
  if (value.commandTemplateId !== undefined) {
    validateSafeId(
      value.commandTemplateId,
      "commandTemplateId",
      errors,
      CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS,
    );
  }
  validateSafeArgumentClasses(value.safeArgumentClasses, errors);
  if (
    value.decision !== "approved" &&
    (value.grantScope !== undefined ||
      value.commandTemplateId !== undefined ||
      value.safeArgumentClasses !== undefined)
  ) {
    errors.push("denied decisions cannot carry grant fields");
  }
}

function validateSafeArgumentClasses(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    if (value !== undefined) errors.push("safeArgumentClasses must be an array");
  } else if (value.length > 16) {
    errors.push("safeArgumentClasses exceeds 16 entries");
  } else {
    value.forEach((entry, index) => {
      validateSafeId(
        entry,
        `safeArgumentClasses[${String(index)}]`,
        errors,
        CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS,
      );
    });
  }
}

export function parseCodingWorkbenchRuntimeResearchRevokeRequest(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeResearchRevokeRequest> {
  if (!isRecord(value)) return invalid("research revoke request must be an object");
  const errors = exactKeys(value, ["requestId", "expectedRevision", "grantId"], "researchRevoke");
  validateRequestId(value.requestId, errors);
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    errors.push("expectedRevision must be a non-negative safe integer");
  }
  validateSafeId(value.grantId, "grantId", errors, CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS);
  return result(value, errors);
}

const CODING_WORKBENCH_RUNTIME_SNAPSHOT_KEYS = [
  "schemaVersion",
  "state",
  "revision",
  "updatedAt",
  "settledAt",
  "latestChecks",
  "refusedProjectAgents",
  "replacedAgentModels",
  "startupMemoryWait",
  "processGuardUnavailable",
  "rollbackIncomplete",
  "windowsProcessTracking",
  "windowsSandboxDeclined",
  "processGuardUnanswered",
  "unprotectedCheck",
  "freshSessionReason",
  "freshSessionHistoryDispatched",
  "runId",
  "requestedMode",
  "effectiveMode",
  "runtimeSource",
  "modelSource",
  "modelId",
  "agent",
  "failureCode",
  "verificationGap",
  "verificationGapDetail",
  "stopCause",
  "noToolsUsed",
  "recoveryCause",
  "contextUsage",
  "processEnd",
  "noteClosed",
  "pendingPermission",
  "pauseReason",
  "result",
  "issueBinding",
  "verifiedCommitResult",
  "draftDelivery",
  "ciReadiness",
  "descriptionStatus",
  "conversationId",
  "workspaceId",
  "startSelection",
  "retryUnavailable",
  "allowedMode",
] as const;

/** A statement about a missing guard needs the run's missing guard marker. */
function validateGuardMarker(
  value: Record<string, unknown>,
  field: "windowsProcessTracking" | "windowsSandboxDeclined" | "processGuardUnanswered",
  errors: string[],
): void {
  if (
    value[field] !== undefined &&
    (value[field] !== true || value.processGuardUnavailable !== true)
  )
    errors.push(`${field} requires the run's missing guard marker`);
}

function validateGuardStatus(value: Record<string, unknown>, errors: string[]): void {
  if (
    value.processGuardUnavailable !== undefined &&
    (value.processGuardUnavailable !== true || value.runId === undefined || value.state === "idle")
  )
    errors.push("processGuardUnavailable must be true and bound to a run");
  for (const marker of ["windowsProcessTracking", "windowsSandboxDeclined"] as const)
    validateGuardMarker(value, marker, errors);
  validateGuardMarker(value, "processGuardUnanswered", errors);
  validateOptionalEnum(
    value.unprotectedCheck,
    CODING_WORKBENCH_UNPROTECTED_REASONS,
    "unprotectedCheck",
    errors,
  );
  if (value.unprotectedCheck !== undefined && value.runId === undefined)
    errors.push("unprotectedCheck must be bound to a run");
}

/** The snapshot's closed reason fields: each absent or one of its own vocabulary. */
function validateSnapshotReasons(value: Record<string, unknown>, errors: string[]): void {
  validateGuardStatus(value, errors);
  if (
    value.rollbackIncomplete !== undefined &&
    (value.rollbackIncomplete !== true || value.runId === undefined || value.state === "idle")
  )
    errors.push("rollbackIncomplete must be true and bound to a run");
  validateOptionalEnum(
    value.startupMemoryWait,
    CODING_WORKBENCH_STARTUP_MEMORY_WAIT_REASONS,
    "startupMemoryWait",
    errors,
  );
  validateOptionalEnum(
    value.freshSessionReason,
    CODING_WORKBENCH_FRESH_SESSION_REASONS,
    "freshSessionReason",
    errors,
  );
  if (
    value.freshSessionHistoryDispatched !== undefined &&
    (value.freshSessionHistoryDispatched !== true || value.freshSessionReason === undefined)
  ) {
    errors.push("freshSessionHistoryDispatched must be true and requires a freshSessionReason");
  }
  validateOptionalEnum(
    value.retryUnavailable,
    CODING_WORKBENCH_RETRY_UNAVAILABLE_REASONS,
    "retryUnavailable",
    errors,
  );
  validateOptionalEnum(value.allowedMode, CODING_WORKBENCH_MODES, "allowedMode", errors);
}

export function validateCodingWorkbenchRuntimeSnapshot(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeSnapshot> {
  if (!isRecord(value)) return invalid("runtime snapshot must be an object");
  const errors = exactKeys(value, CODING_WORKBENCH_RUNTIME_SNAPSHOT_KEYS, "runtimeSnapshot");
  validateSnapshotFields(value, errors);
  validateSnapshotReasons(value, errors);
  validateLatestChecks(value, errors);
  validateAgentFacts(value, errors);
  if (value.conversationId !== undefined)
    validateSafeId(value.conversationId, "conversationId", errors, 128);
  if (value.workspaceId !== undefined)
    validateSafeId(value.workspaceId, "workspaceId", errors, 128);
  if (value.startSelection !== undefined) {
    const selection = parseCodingWorkbenchRunStartSelection(value.startSelection);
    if (!selection.ok) errors.push(...selection.errors);
  }
  validateContextUsage(value.contextUsage, errors);
  validateIssueBinding(value.issueBinding, errors);
  validateSnapshotVerifiedCommit(value, errors);
  validateSnapshotDraftDelivery(value, errors);
  validateSnapshotCiReadiness(value, errors);
  validateSnapshotDescriptionStatus(value, errors);
  validateRuntimeResult(value.result, errors);
  if (
    value.result !== undefined &&
    !["succeeded", "failed", "cancelled", "taken-over"].includes(String(value.state))
  ) {
    errors.push("result is permitted only on a terminal snapshot");
  }
  return result(value, errors);
}

function canShowLatestChecks(snapshot: Record<string, unknown>): boolean {
  return (
    snapshot.state === "succeeded" &&
    snapshot.rollbackIncomplete !== true &&
    snapshot.runId !== undefined
  );
}

function validateAgentFacts(snapshot: Record<string, unknown>, errors: string[]): void {
  const { runId, refusedProjectAgents: refused, replacedAgentModels: replaced } = snapshot;
  if (refused === undefined && replaced === undefined) return;
  if (runId === undefined) errors.push("agent facts require a run");
  if (refused !== undefined && !isCodingWorkbenchRefusedProjectAgents(refused))
    errors.push("refusedProjectAgents is invalid");
  if (replaced !== undefined && !isCodingWorkbenchReplacedAgentModels(replaced))
    errors.push("replacedAgentModels is invalid");
}

function validateLatestChecks(snapshot: Record<string, unknown>, errors: string[]): void {
  const checks = snapshot.latestChecks;
  if (checks === undefined) return;
  if (
    !canShowLatestChecks(snapshot) ||
    !Array.isArray(checks) ||
    checks.length === 0 ||
    checks.length > EDITOR_VERIFICATION_KINDS.length
  ) {
    errors.push("latestChecks requires a completed run and a bounded list");
    return;
  }
  const seen = new Set<string>();
  for (const check of checks) {
    if (!isCodingWorkbenchVerificationSummary(check) || seen.has(check.verifierId)) {
      errors.push("latestChecks requires distinct measured verifier summaries");
      return;
    }
    seen.add(check.verifierId);
  }
}

function validateContextUsage(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push("contextUsage must be an object");
    return;
  }
  if (value.state === "unavailable") {
    errors.push(...exactKeys(value, ["state", "updatedAt"], "contextUsage"));
    validateStrictUtcInstant(value.updatedAt, "contextUsage.updatedAt", errors);
    return;
  }
  validateAvailableContextUsage(value, errors);
}

function validateAvailableContextUsage(value: Record<string, unknown>, errors: string[]): void {
  errors.push(
    ...exactKeys(
      value,
      [
        "state",
        "source",
        "capacityTokens",
        "usedInputTokens",
        "reservedOutputTokens",
        "freeTokens",
        "breakdown",
        "cumulativePromptTokens",
        "runPromptBudgetTokens",
        "compaction",
        "updatedAt",
      ],
      "contextUsage",
    ),
  );
  if (value.state !== "available") errors.push("contextUsage.state is invalid");
  if (value.source !== "estimated" && value.source !== "provider-reported") {
    errors.push("contextUsage.source is invalid");
  }
  validateContextCounts(value, errors);
  validateContextBreakdown(value.breakdown, Number(value.usedInputTokens), errors);
  validateContextCompaction(value.compaction, errors);
  validateStrictUtcInstant(value.updatedAt, "contextUsage.updatedAt", errors);
}

function validateContextCounts(value: Record<string, unknown>, errors: string[]): void {
  const fields = [
    "capacityTokens",
    "usedInputTokens",
    "reservedOutputTokens",
    "freeTokens",
    "cumulativePromptTokens",
  ] as const;
  for (const field of fields) {
    if (!validBoundedCount(value[field], Number.MAX_SAFE_INTEGER)) {
      errors.push(`contextUsage.${field} is invalid`);
    }
  }
  if (
    fields.every((field) => validBoundedCount(value[field], Number.MAX_SAFE_INTEGER)) &&
    Number(value.capacityTokens) !==
      Number(value.usedInputTokens) + Number(value.reservedOutputTokens) + Number(value.freeTokens)
  ) {
    errors.push("contextUsage token geometry is inconsistent");
  }
  if (
    value.runPromptBudgetTokens !== undefined &&
    (!validBoundedCount(value.runPromptBudgetTokens, Number.MAX_SAFE_INTEGER) ||
      Number(value.runPromptBudgetTokens) < Number(value.cumulativePromptTokens))
  ) {
    errors.push("contextUsage.runPromptBudgetTokens is invalid");
  }
}

function validateContextBreakdown(value: unknown, usedTokens: number, errors: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push("contextUsage.breakdown must be an object");
    return;
  }
  const fields = [
    "conversationMessagesTokens",
    "systemContextTokens",
    "toolDefinitionTokens",
    "providerAccountingAdjustmentTokens",
  ] as const;
  errors.push(...exactKeys(value, fields, "contextUsage.breakdown"));
  const reported: unknown[] = fields.flatMap((field) =>
    value[field] === undefined ? [] : [value[field]],
  );
  if (!reported.every((count) => validBoundedCount(count, Number.MAX_SAFE_INTEGER))) {
    errors.push("contextUsage.breakdown contains an invalid count");
  } else if (reported.reduce<number>((sum, count) => sum + Number(count), 0) > usedTokens) {
    errors.push("contextUsage.breakdown exceeds usedInputTokens");
  }
}

function validateContextCompaction(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push("contextUsage.compaction must be an object");
    return;
  }
  errors.push(
    ...exactKeys(value, ["count", "lastCompactedAt", "thresholdTokens"], "contextUsage.compaction"),
  );
  if (!validBoundedCount(value.count, Number.MAX_SAFE_INTEGER)) {
    errors.push("contextUsage.compaction.count is invalid");
  }
  if (value.lastCompactedAt !== undefined) {
    validateStrictUtcInstant(
      value.lastCompactedAt,
      "contextUsage.compaction.lastCompactedAt",
      errors,
    );
  }
  if (
    value.thresholdTokens !== undefined &&
    !validBoundedCount(value.thresholdTokens, Number.MAX_SAFE_INTEGER)
  ) {
    errors.push("contextUsage.compaction.thresholdTokens is invalid");
  }
}

function validateIssueBinding(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  const validated = validateCodingWorkbenchIssueBinding(value);
  if (!validated.ok) errors.push(...validated.errors);
}

function validateSnapshotVerifiedCommit(snapshot: Record<string, unknown>, errors: string[]): void {
  const receipt = snapshot.verifiedCommitResult;
  if (receipt === undefined) return;
  if (!isVerifiedCommitResult(receipt)) {
    errors.push("verifiedCommitResult must be a closed verified commit receipt");
    return;
  }
  const issue = snapshot.issueBinding;
  const issueDigest = isRecord(issue) ? issue.bindingDigest : undefined;
  if (receipt.runId !== snapshot.runId || receipt.issueBindingDigest !== issueDigest) {
    errors.push("verifiedCommitResult must match the snapshot run and issue binding");
  }
}

function validateSnapshotDraftDelivery(snapshot: Record<string, unknown>, errors: string[]): void {
  const delivery = snapshot.draftDelivery;
  if (delivery === undefined) return;
  if (!isDraftDeliveryRecord(delivery)) {
    errors.push("draftDelivery must be a closed durable delivery record");
    return;
  }
  if (!draftDeliveryMatchesSnapshot(snapshot, delivery.binding)) {
    errors.push("draftDelivery must match the snapshot run and frozen issue binding");
  }
}

// An issue-bound record must agree with the run's frozen issue on every fact. An issue-free branch
// push (ADR-0085 D1b) is bound to a run that has no issue, so it agrees only with an absent one.
function draftDeliveryMatchesSnapshot(
  snapshot: Record<string, unknown>,
  target: DraftDeliveryBinding,
): boolean {
  const issue = snapshot.issueBinding;
  if (!isDraftDeliveryIssueBinding(target))
    return target.runId === snapshot.runId && issue === undefined;
  return (
    isRecord(issue) &&
    [
      target.runId === snapshot.runId,
      target.issueBindingDigest === issue.bindingDigest,
      target.remoteDigest === issue.remoteDigest,
      target.issueIdDigest === issue.issueIdDigest,
      target.issueNumber === issue.issueNumber,
      target.baseRef === issue.defaultBaseRef,
    ].every(Boolean)
  );
}

function validateSnapshotCiReadiness(snapshot: Record<string, unknown>, errors: string[]): void {
  const readiness = snapshot.ciReadiness;
  if (readiness === undefined) return;
  const draft = snapshot.draftDelivery;
  if (
    !isReadinessSnapshot(readiness) ||
    !isDraftDeliveryRecord(draft) ||
    !isIssueBoundDraftDeliveryRecord(draft)
  ) {
    errors.push("ciReadiness must be a closed observation of a confirmed delivery");
    return;
  }
  if (
    ![
      readiness.runId === snapshot.runId,
      readiness.remoteDigest === draft.binding.remoteDigest,
      readiness.repository.toLowerCase() === draft.binding.repository.toLowerCase(),
      readiness.prNumber === draft.pullRequest?.number,
      readiness.headRef === draft.binding.headRef,
      readiness.headSha === draft.binding.headSha,
      readiness.baseRef === draft.binding.baseRef,
    ].every(Boolean)
  )
    errors.push("ciReadiness must match the snapshot run and confirmed delivery target");
}

// The status can outlive the LATEST `verifiedCommitResult` shown on the snapshot (that field
// reflects the most recent proposal attempt, which may be a later failed/blocked one, while the
// description job binds the last SUCCESSFUL head — codingRuntimeVerifiedCommitAuthorityStore.ts /
// epic #3384 correction 5), so only the run identity is cross-checked here.
function validateSnapshotDescriptionStatus(
  snapshot: Record<string, unknown>,
  errors: string[],
): void {
  const status = snapshot.descriptionStatus;
  if (status === undefined) return;
  if (!isWorkbenchDescriptionStatus(status)) {
    errors.push("descriptionStatus must be a closed durable description status");
    return;
  }
  if (status.runId !== snapshot.runId) {
    errors.push("descriptionStatus must match the snapshot run");
  }
}

function validateRuntimeResult(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push("result must be an object");
    return;
  }
  errors.push(...exactKeys(value, ["status", "exitCode", "output", "error"], "result"));
  if (!["cancelled", "failed", "signalled", "succeeded"].includes(String(value.status))) {
    errors.push("result.status is invalid");
  }
  if (
    value.exitCode !== null &&
    (!Number.isSafeInteger(value.exitCode) ||
      Number(value.exitCode) < 0 ||
      Number(value.exitCode) > 255)
  ) {
    errors.push("result.exitCode is invalid");
  }
  validateProcessSummary(value.output, "result.output", errors);
  validateProcessSummary(value.error, "result.error", errors);
}

function validateProcessSummary(value: unknown, path: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  errors.push(...exactKeys(value, ["byteCount", "lineCount", "sha256", "truncated"], path));
  if (!validBoundedCount(value.byteCount, 1_073_741_824)) {
    errors.push(`${path}.byteCount is invalid`);
  }
  if (!validBoundedCount(value.lineCount, 1_000_000)) {
    errors.push(`${path}.lineCount is invalid`);
  }
  if (typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.sha256)) {
    errors.push(`${path}.sha256 is invalid`);
  }
  if (typeof value.truncated !== "boolean") errors.push(`${path}.truncated is invalid`);
}

function validBoundedCount(value: unknown, maximum: number): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= maximum;
}

// A status read validates the identical snapshot shape; the distinct name documents the read call
// site's intent to readers without duplicating the validation logic.
export function validateCodingWorkbenchRuntimeStatus(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeSnapshot> {
  return validateCodingWorkbenchRuntimeSnapshot(value);
}

const CODING_WORKBENCH_RUNTIME_READINESS_KEYS = [
  "schemaVersion",
  "requestedMode",
  "deploymentCeiling",
  "effectiveMode",
  "liveRunAnchored",
  "runtimeAvailable",
  "runtimeUnavailableReason",
  "runtimeEvidenceClass",
  "selectableAgents",
  "promptInputs",
  "toolProfile",
  "windowsNativeCommands",
  "podTools",
  "knowledgePodTools",
  "configuredMcpSelection",
  "runtimeVersion",
  "executionLocations",
] as const;

export function validateCodingWorkbenchRuntimeReadiness(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeReadiness> {
  if (!isRecord(value)) return invalid("runtime readiness must be an object");
  const errors = exactKeys(value, CODING_WORKBENCH_RUNTIME_READINESS_KEYS, "runtimeReadiness");
  if (value.schemaVersion !== CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION) {
    errors.push("schemaVersion is invalid");
  }
  for (const field of ["requestedMode", "deploymentCeiling", "effectiveMode"] as const) {
    if (!isOneOf(value[field], CODING_WORKBENCH_MODES)) errors.push(`${field} is invalid`);
  }
  validateRuntimeUnavailableReason(value, errors);
  validateRuntimeEvidenceClass(value, errors);
  validateSelectableAgents(value, errors);
  validatePromptInputs(value.promptInputs, errors);
  validateOptionalEnum(
    value.toolProfile,
    CODING_WORKBENCH_RUNTIME_TOOL_PROFILES,
    "toolProfile",
    errors,
  );
  validateWindowsCommands(value, errors);
  for (const key of ["podTools", "knowledgePodTools"]) {
    if (value[key] !== undefined && typeof value[key] !== "boolean")
      errors.push(`${key} is invalid`);
  }
  validateOptionalEnum(
    value.configuredMcpSelection,
    ["implicit", "explicit", "unavailable"],
    "configuredMcpSelection",
    errors,
  );
  validateRuntimeVersion(value, errors);
  validateExecutionLocations(value.executionLocations, errors);
  validateReadinessEffectiveMode(value, errors);
  if (typeof value.runtimeAvailable !== "boolean") errors.push("runtimeAvailable is invalid");
  return result(value, errors);
}

// The confirmed mode never exceeds the deployment ceiling, and never widens past the request unless
// the server says the answer is anchored to the live run's own minted envelope (#2386, 0.3.0 audit):
// a window reloaded with a lower selection than its live run is told what the run actually holds.
function validateReadinessEffectiveMode(value: Record<string, unknown>, errors: string[]): void {
  if (value.liveRunAnchored !== undefined && value.liveRunAnchored !== true) {
    errors.push("liveRunAnchored is invalid");
  }
  const { requestedMode, deploymentCeiling, effectiveMode } = value;
  if (
    !isOneOf(requestedMode, CODING_WORKBENCH_MODES) ||
    !isOneOf(deploymentCeiling, CODING_WORKBENCH_MODES) ||
    !isOneOf(effectiveMode, CODING_WORKBENCH_MODES)
  ) {
    return;
  }
  const bound =
    value.liveRunAnchored === true
      ? deploymentCeiling
      : resolveEffectiveCodingWorkbenchMode(requestedMode, deploymentCeiling);
  if (isCodingWorkbenchModeWidening(bound, effectiveMode)) {
    errors.push("effectiveMode must not widen past requestedMode and deploymentCeiling");
  }
}

/** A nonempty list of distinct known work locations, when present. */
function validateExecutionLocations(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set(value).size !== value.length ||
    !value.every((location) => isOneOf(location, CODING_WORKBENCH_EXECUTION_LOCATIONS))
  ) {
    errors.push("executionLocations is invalid");
  }
}

/**
 * The unavailable reason is bound to the availability boolean in both directions: an available
 * runtime must not carry a reason, and an unavailable runtime must name one — a bare `false`
 * would reintroduce the unexplained-unavailability posture this field exists to end.
 */
function validateRuntimeUnavailableReason(value: Record<string, unknown>, errors: string[]): void {
  const reason = value.runtimeUnavailableReason;
  if (reason !== undefined && !isOneOf(reason, CODING_WORKBENCH_RUNTIME_UNAVAILABLE_REASONS)) {
    errors.push("runtimeUnavailableReason is invalid");
    return;
  }
  if (value.runtimeAvailable === true && reason !== undefined) {
    errors.push("runtimeUnavailableReason must be absent when the runtime is available");
  }
  if (value.runtimeAvailable === false && reason === undefined) {
    errors.push("runtimeUnavailableReason is required when the runtime is unavailable");
  }
}

function validateWindowsCommands(value: Record<string, unknown>, errors: string[]): void {
  if (
    value.windowsNativeCommands !== undefined &&
    (value.windowsNativeCommands !== true || value.toolProfile !== "native")
  )
    errors.push("windowsNativeCommands is invalid");
}

/**
 * The exact mirror of the unavailable reason, bound to the AVAILABLE branch. Requiring it there is
 * the load-bearing half: an optional field whose absence reads as "verified" would let an
 * unverified runtime render as plain green.
 */
function validateRuntimeEvidenceClass(value: Record<string, unknown>, errors: string[]): void {
  const evidenceClass = value.runtimeEvidenceClass;
  if (
    evidenceClass !== undefined &&
    !isOneOf(evidenceClass, CODING_WORKBENCH_RUNTIME_EVIDENCE_CLASSES)
  ) {
    errors.push("runtimeEvidenceClass is invalid");
    return;
  }
  if (value.runtimeAvailable === true && evidenceClass === undefined) {
    errors.push("runtimeEvidenceClass is required when the runtime is available");
  }
  if (value.runtimeAvailable === false && evidenceClass !== undefined) {
    errors.push("runtimeEvidenceClass must be absent when the runtime is unavailable");
  }
}

/**
 * The selectable agents are a closed, duplicate-free list that keeps the default agent. An absent,
 * unknown or default-less list is refused rather than read as "build only": a payload that could
 * advertise an agent this contract does not know must never reach the browser's agent switch.
 */
function validateSelectableAgents(value: Record<string, unknown>, errors: string[]): void {
  const agents = value.selectableAgents;
  if (
    !Array.isArray(agents) ||
    agents.length > CODING_WORKBENCH_AGENTS.length ||
    !agents.every(isCodingWorkbenchBuiltInAgent) ||
    new Set<unknown>(agents).size !== agents.length
  ) {
    errors.push("selectableAgents is invalid");
    return;
  }
  if (!agents.includes(DEFAULT_CODING_WORKBENCH_AGENT)) {
    errors.push("selectableAgents must include the default agent");
  }
}

// A release version: numeric core and an optional bounded pre-release, never a path or a range.
const RUNTIME_VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/u;

function isRuntimeVersionText(value: unknown): value is string {
  return typeof value === "string" && RUNTIME_VERSION_PATTERN.test(value);
}

/**
 * Absent reads as not reported. A present value names two release versions and a closed origin,
 * and only an available runtime may carry one.
 */
function validateRuntimeVersion(value: Record<string, unknown>, errors: string[]): void {
  const version = value.runtimeVersion;
  if (version === undefined) return;
  if (!isRecord(version)) {
    errors.push("runtimeVersion must be an object");
    return;
  }
  errors.push(...exactKeys(version, ["opencode", "pinned", "origin"], "runtimeVersion"));
  for (const field of ["opencode", "pinned"] as const) {
    if (!isRuntimeVersionText(version[field])) errors.push(`runtimeVersion.${field} is invalid`);
  }
  if (!isOneOf(version.origin, CODING_WORKBENCH_RUNTIME_ORIGINS)) {
    errors.push("runtimeVersion.origin is invalid");
  }
  if (value.runtimeAvailable !== true) {
    errors.push("runtimeVersion must be absent when the runtime is unavailable");
  }
}

/**
 * Absent reads as no prompt input; a present value is the booleans and nothing else. `delivery` and
 * `references` are always stated, `commands` may be absent (a server older than the command
 * surface never states it, which reads as false).
 */
function validatePromptInputs(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push("promptInputs must be an object");
    return;
  }
  errors.push(
    ...exactKeys(value, ["delivery", "references", "commands", "mentions"], "promptInputs"),
  );
  for (const field of ["delivery", "references"] as const) {
    if (typeof value[field] !== "boolean") errors.push(`promptInputs.${field} must be boolean`);
  }
  for (const field of ["commands", "mentions"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "boolean") {
      errors.push(`promptInputs.${field} must be boolean`);
    }
  }
}

export function validateCodingWorkbenchRuntimeSseEvent(
  value: unknown,
): CodingWorkbenchValidationResult<CodingWorkbenchRuntimeSseEvent> {
  if (!isRecord(value)) return invalid("runtime SSE event must be an object");
  const errors = exactKeys(value, sseEventKeys(value.kind), "runtimeSseEvent");
  validateSseEventFields(
    value,
    errors,
    CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS,
    CODING_WORKBENCH_RUNTIME_SSE_EVENT_KINDS,
  );
  return result(value, errors);
}

function parseRequestIdOnly<T>(value: unknown, path: string): CodingWorkbenchValidationResult<T> {
  if (!isRecord(value)) return invalid(`${path} must be an object`);
  const errors = exactKeys(value, ["requestId"], path);
  validateRequestId(value.requestId, errors);
  return result(value, errors);
}

function validateSnapshotFields(value: Record<string, unknown>, errors: string[]): void {
  if (value.schemaVersion !== CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION) {
    errors.push("schemaVersion is invalid");
  }
  if (!isOneOf(value.state, CODING_WORKBENCH_RUNTIME_STATE_NAMES)) errors.push("state is invalid");
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0) {
    errors.push("revision must be a non-negative safe integer");
  }
  validateStrictUtcInstant(value.updatedAt, "updatedAt", errors);
  if (value.settledAt !== undefined) {
    validateStrictUtcInstant(value.settledAt, "settledAt", errors);
  }
  validateOptionalSnapshotFields(value, errors);
  validateFailureCode(value.failureCode, errors);
  validateVerificationGap(value, errors);
  validateVerificationGapDetail(value, errors);
  validateStopCause(value, errors);
  validateNoToolsUsed(value, errors);
  validateRecoveryCause(value, errors);
  validateProcessEnd(value, errors);
  validateNoteClosed(value, errors);
  validatePendingPermission(value, errors);
  validatePauseReason(value, errors);
}

// A pause reason outside `paused` would describe a state the run is not in. The converse is
// deliberately permitted: an operator-initiated pause carries no reason, which is what `paused`
// meant before a governed tool could ask for a decision.
function validatePauseReason(value: Record<string, unknown>, errors: string[]): void {
  if (value.pauseReason === undefined) return;
  if (!isOneOf(value.pauseReason, CODING_WORKBENCH_OPERATOR_DECISIONS)) {
    errors.push("pauseReason is invalid");
    return;
  }
  if (value.state !== "paused") errors.push("pauseReason is only allowed when state is paused");
}

const ENDED_RUN_STATES = [
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  "recovery-required",
] as const satisfies readonly CodingWorkbenchRuntimeStateName[];

function validateProcessEnd(value: Record<string, unknown>, errors: string[]): void {
  if (value.processEnd === undefined) return;
  if (!isOneOf(value.state, ENDED_RUN_STATES) || value.processEnd !== "unconfirmed")
    errors.push("processEnd requires an ended run");
}

function validateNoteClosed(value: Record<string, unknown>, errors: string[]): void {
  if (value.noteClosed === undefined) return;
  if (!isOneOf(value.state, ENDED_RUN_STATES) || value.noteClosed !== true)
    errors.push("noteClosed requires an ended run");
}

function validateOptionalSnapshotFields(value: Record<string, unknown>, errors: string[]): void {
  if (value.runId !== undefined) {
    validateSafeId(value.runId, "runId", errors, CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS);
  }
  validateOptionalEnum(value.requestedMode, CODING_WORKBENCH_MODES, "requestedMode", errors);
  validateOptionalEnum(value.effectiveMode, CODING_WORKBENCH_MODES, "effectiveMode", errors);
  validateSnapshotModeRelationship(value, errors);
  validateOptionalEnum(
    value.runtimeSource,
    CODING_WORKBENCH_RUNTIME_SOURCES,
    "runtimeSource",
    errors,
  );
  validateOptionalEnum(value.modelSource, CODING_WORKBENCH_MODEL_SOURCES, "modelSource", errors);
  validateRuntimeModelId(value.modelId, errors);
  validateAgent(value.agent, errors);
}

function validateSnapshotModeRelationship(value: Record<string, unknown>, errors: string[]): void {
  const requested = value.requestedMode;
  const effective = value.effectiveMode;
  if (effective === undefined) return;
  if (!isOneOf(requested, CODING_WORKBENCH_MODES)) {
    errors.push("requestedMode is required when effectiveMode is present");
    return;
  }
  if (
    isOneOf(effective, CODING_WORKBENCH_MODES) &&
    isCodingWorkbenchModeWidening(requested, effective)
  ) {
    errors.push("effectiveMode must not widen past requestedMode");
  }
}

function validateOptionalEnum(
  value: unknown,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  if (value !== undefined && !isOneOf(value, allowed)) errors.push(`${path} is invalid`);
}

function validatePendingPermission(value: Record<string, unknown>, errors: string[]): void {
  const awaitingApproval = value.state === "awaiting-approval";
  if (awaitingApproval && value.pendingPermission === undefined) {
    errors.push("pendingPermission is required when state is awaiting-approval");
    return;
  }
  if (!awaitingApproval && value.pendingPermission !== undefined) {
    errors.push("pendingPermission is only allowed when state is awaiting-approval");
    return;
  }
  if (value.pendingPermission === undefined) return;

  const validation = validateCodingWorkbenchPermissionRequest(value.pendingPermission);
  if (!validation.ok) {
    errors.push(...validation.errors.map((error) => `pendingPermission.${error}`));
  }
}

// A gap names why a run ended `verification-not-evidenced`; on any other code it would describe a
// failure the run did not have.
function validateVerificationGap(value: Record<string, unknown>, errors: string[]): void {
  if (value.verificationGap === undefined) return;
  if (!isOneOf(value.verificationGap, CODING_WORKBENCH_VERIFICATION_GAPS)) {
    errors.push("verificationGap is invalid");
    return;
  }
  if (value.failureCode !== "verification-not-evidenced") {
    errors.push("verificationGap is only allowed with failureCode verification-not-evidenced");
  }
}

// A gap detail refines the `check-failed` gap alone; beside any other gap it would contradict it.
function validateVerificationGapDetail(value: Record<string, unknown>, errors: string[]): void {
  if (value.verificationGapDetail === undefined) return;
  if (!isOneOf(value.verificationGapDetail, CODING_WORKBENCH_VERIFICATION_GAP_DETAILS)) {
    errors.push("verificationGapDetail is invalid");
    return;
  }
  if (value.verificationGap !== "check-failed")
    errors.push("verificationGapDetail is only allowed with verificationGap check-failed");
}

// A stop cause explains a cancellation; on any other state it would describe an ending the run did
// not have.
function validateStopCause(value: Record<string, unknown>, errors: string[]): void {
  if (value.stopCause === undefined) return;
  if (!isOneOf(value.stopCause, CODING_WORKBENCH_STOP_CAUSES)) {
    errors.push("stopCause is invalid");
    return;
  }
  if (value.state !== "cancelled") errors.push("stopCause is only allowed on a cancelled run");
}

function validateNoToolsUsed(value: Record<string, unknown>, errors: string[]): void {
  if (value.noToolsUsed === undefined) return;
  if (value.noToolsUsed !== true) errors.push("noToolsUsed is invalid");
  else if (value.state !== "succeeded")
    errors.push("noToolsUsed is only allowed on a succeeded run");
}

// The first cause explains an open recovery; on any other state `failureCode` already is the cause.
function validateRecoveryCause(value: Record<string, unknown>, errors: string[]): void {
  if (value.recoveryCause === undefined) return;
  if (
    value.recoveryCause === "recovery-required" ||
    !isOneOf(value.recoveryCause, CODING_WORKBENCH_RUNTIME_FAILURE_CODES)
  )
    errors.push("recoveryCause is invalid");
  if (value.state !== "recovery-required")
    errors.push("recoveryCause is only allowed when state is recovery-required");
}

function validateFailureCode(value: unknown, errors: string[]): void {
  if (value !== undefined && !isOneOf(value, CODING_WORKBENCH_RUNTIME_FAILURE_CODES)) {
    errors.push("failureCode is invalid");
  }
}

function validateRequestId(value: unknown, errors: string[]): void {
  validateSafeId(value, "requestId", errors, CODING_WORKBENCH_RUNTIME_API_ID_MAX_CHARS);
}
