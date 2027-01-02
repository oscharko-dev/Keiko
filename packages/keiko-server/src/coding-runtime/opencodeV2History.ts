import type { NativeShellEvent } from "./codingToolFacadePorts.js";
import type { CodingHistoryMessage } from "./codingRuntimeHistory.js";
import { createHash } from "node:crypto";

import type {
  CodingSafeActivityMessageAttachment,
  VerificationKind,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_SAFE_ACTIVITY_MAX_ATTACHMENTS_PER_MESSAGE,
  CODING_SAFE_ACTIVITY_MAX_ATTACHMENT_NAME_CHARS,
  isCodingSafeActivityPictureBase64,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import {
  boundedFileName,
  hasControlCharacter,
} from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { toolArgumentLimitsByToolName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  isCodingWorkbenchNativeRetry,
  type CodingWorkbenchNativeRetry,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { CodingSafeActivitySignal } from "./codingSafeActivityProjection.js";
import type {
  OpenCodeCompactionActivity,
  OpenCodeReconciliationEvent,
} from "./opencodeReconciler.js";
import {
  createOpenCodeV2LiveText,
  fittingUtf8Prefix,
  MAX_LIVE_REASONING_UTF8_BYTES,
  MAX_LIVE_TEXT_UTF8_BYTES,
  type LiveTextKind,
  type OpenCodeV2LiveText,
} from "./opencodeV2LiveText.js";
import {
  type OpenCodeToolProfile,
  openCodeVisibleToolNames,
  OPENCODE_MODEL_VISIBLE_TOOL_NAMES,
} from "./opencodeToolSchemas.js";
import {
  isAdmissibleOpenCodeToolName,
  isOpenCodePermissionRejection,
  isOpenCodeToolExecutionFailure,
} from "./opencodeNativeTools.js";
import {
  openCodeNativeCheckDigest,
  openCodeNativeVerificationKind,
} from "./opencodeNativePolicy.js";
import {
  boundedToolText,
  openCodeFullToolDiff,
  openCodeToolDetail,
  toolOutputPreview,
} from "./codingSafeActivityToolDetail.js";
import { sentPictureMime, type HeldSentPicture } from "./codingSafeActivityPictures.js";
import { OPENCODE_PLAN_CARRIER_TOOLS } from "./opencodeProtocol.js";
import { openCodePlanCarrierSignal } from "./opencodeSafeActivity.js";
import { ConversationLedger } from "./opencodeV2HistoryConversation.js";
import { OPTIONAL_COUNT_FIELD } from "../activity-log-field-shapes.js";
import {
  isOpenCodePrompt,
  keikoContinuationOrigin,
  openCodePromptKind,
} from "./opencodeTurnOrigin.js";
import { noteRunQuestion } from "./codingRuntimeSnapshotStore.js";

const HISTORY_TOOLS: ReadonlySet<string> = new Set(OPENCODE_MODEL_VISIBLE_TOOL_NAMES);

/** The native profile (#3897) reports OpenCode's own tool ids, bounded by shape, not by list. */
/** The tool facts a history projection reads every tool row with. */
interface HistoryTools {
  readonly profile: OpenCodeToolProfile;
  readonly mappedMcpToolNames: ReadonlySet<string>;
  readonly mcpToolNames: ReadonlySet<string>;
  readonly windowsShell: boolean;
  readonly memoryRecallRows: "managed" | "configured";
}

function historyTools(activity: HistoryActivity | undefined): HistoryTools {
  return {
    profile: activity?.toolProfile ?? "direct",
    mappedMcpToolNames: new Set(activity?.mappedMcpToolNames),
    mcpToolNames: new Set(activity?.mcpToolNames),
    windowsShell: activity?.windowsShell === true,
    memoryRecallRows: activity?.memoryRecallRows ?? "managed",
  };
}

function historyToolAdmitted(name: string, tools: HistoryTools): boolean {
  if (tools.profile === "native") return isAdmissibleOpenCodeToolName(name);
  if (HISTORY_TOOLS.has(name)) return true;
  if (tools.profile === "direct" && name === "shell") return tools.windowsShell;
  return tools.profile === "code-mode" ? name === "execute" : tools.mappedMcpToolNames.has(name);
}

/**
 * A model may call a tool it was not offered (ADR-0003): the runtime lists the call, starts nothing
 * for it and answers the model with an error. Such a row is a failed step of the turn. A row that
 * says an unoffered tool has completed contradicts the run's tool set and is never projected.
 */
function assertHistoryTool(
  name: string,
  state: Readonly<Record<string, unknown>>,
  tools: HistoryTools,
): void {
  if (historyToolAdmitted(name, tools)) return;
  if (state.status === "completed" || !isAdmissibleOpenCodeToolName(name))
    throw new Error("opencode-v2-tool-invalid");
}
const NATIVE_RETRY_FIELDS: ReadonlySet<string> = new Set(["attempt", "at", "error"]);

const HISTORY_PROJECTION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.history-projection",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeV2History.project",
  fields: {
    eventCount: { type: "integer", dataClass: "count", required: true },
    signalCount: { type: "integer", dataClass: "count", required: true },
    emptyTextCount: { type: "integer", dataClass: "count", required: true },
    // #3878: how many of the signals carried model reasoning to the live timeline; a count only.
    // `required: false`: lines written before this field existed lack it.
    reasoningSignalCount: OPTIONAL_COUNT_FIELD,
    nativeRetrySignalCount: OPTIONAL_COUNT_FIELD,
    automationPromptCount: OPTIONAL_COUNT_FIELD,
    // #3873 review (PR #3876): the runtime event stream's events that did not cost a history read of
    // their own, because a read already queued or a later control hint's read covered them
    // (`coalescedSyncHints`), since the previous line. Each one is a read saved; when a run's timeline
    // lags or skips an update, this says how many events one read stood for. Absent when the composition
    // reports none (a projection built without the stream).
    mergedEventCount: OPTIONAL_COUNT_FIELD,
    // #3873 review (PR #3876): OpenCode 2.0.10 persists a streamed text or reasoning part only empty
    // and complete, so the live timeline grows from the event stream's ephemeral deltas
    // (`opencodeV2LiveText.ts`). Counts since the previous line, never text: the deltas appended to a
    // live part; the deltas that extended nothing (the part was never seen starting, its stream was
    // interrupted since, or it is full); the parts whose complete text did not extend what the
    // timeline had already shown, which keeps the shown text. `required: false` because a line written
    // before these fields existed lacks them.
    liveDeltaCount: OPTIONAL_COUNT_FIELD,
    liveDroppedCount: OPTIONAL_COUNT_FIELD,
    liveDivergedCount: OPTIONAL_COUNT_FIELD,
    // The idle messages of this pass that did not end the run's work because a subagent or a shell
    // command running in the background had not yet reported back (`BackgroundChildren`); a count,
    // absent when none.
    heldIdleCount: OPTIONAL_COUNT_FIELD,
    // The idle messages of this pass that ended the run's work only because every child still owed
    // was silent: it no longer runs and its round ended without an idle message, so it never
    // reports (#4546, a dismissed question in 2.4.1). A count, absent when none.
    silentReleaseCount: OPTIONAL_COUNT_FIELD,
    // The held idle messages of this pass that waited for a shell command of the current prompt still
    // running in the background (it outlived its timeout, or the model started it so); the runtime
    // reports how it ended and runs the session again (#4546). A count, absent when none.
    backgroundJobHoldCount: OPTIONAL_COUNT_FIELD,
    // Native shell handoffs and correlated terminal reports. Never include a shell or call id.
    shellLaunchCount: OPTIONAL_COUNT_FIELD,
    shellEndCount: OPTIONAL_COUNT_FIELD,
    // The native edits of this pass the runtime refused because the file is not UTF-8 text; the
    // file was left unchanged and its tool row says so (#4546). A count, absent when none.
    editRefusalCount: OPTIONAL_COUNT_FIELD,
    // The native tool calls of this pass that ended in an error, and of those the calls the runtime
    // refused for their arguments before the tool ran, asking the model to call it again (#4546).
    // Counts only, never the message; absent when none.
    toolErrorCount: OPTIONAL_COUNT_FIELD,
    toolArgumentErrorCount: OPTIONAL_COUNT_FIELD,
    // #4104: how the pass obtained the session's messages. `tail` read only the messages from the
    // last checkpoint's anchor on and carried the older ones over unchanged; `full` read the whole
    // window (the first pass, a catch-up after an event cap, a retry that holds an uncommitted page);
    // `verify` is the scheduled complete read that catches an edit older than the tail; `anchor-lost`
    // asked for a tail but the session no longer held the anchor (a revert or compaction), so it was
    // read whole. `readMessageCount` is the messages the pass handed to the projection and
    // `retainedMessageCount` the older ones it carried over without reading. Counts and a closed
    // word only; `required: false` because a line written before these fields existed lacks them.
    readMode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["tail", "full", "verify", "anchor-lost"],
    },
    readMessageCount: OPTIONAL_COUNT_FIELD,
    // #4279: the window held only the newest messages of a session past the read bound, so older
    // ones were left out of this pass. Present only then.
    windowTruncated: { type: "boolean", dataClass: "closed-enum", required: false },
    retainedMessageCount: OPTIONAL_COUNT_FIELD,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-safe-activity-projection"],
  proofIds: ["coding-runtime.history-projection.emitted-line"],
  releaseImpact: "patch",
});

const NATIVE_QUESTION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-question.observed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeV2History.recordNativeQuestions",
  fields: {
    callDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    failureReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["native-tool-error"],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["pending", "running", "succeeded", "failed", "cancelled", "denied"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-safe-activity-projection"],
  proofIds: ["coding-runtime.native-question.observed.emitted-line"],
  releaseImpact: "patch",
});

interface HistoryActivity {
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /** The MCP tools a mapped run may call directly: what its history admits. */
  readonly mappedMcpToolNames?: Iterable<string> | undefined;
  /** The run's MCP tools in either profile: what names a row an MCP action, never an admission. */
  readonly mcpToolNames?: Iterable<string> | undefined;
  /** LEGACY-WINDOWS-TOOLS: whether to project the mapped profile's Windows shell calls. */
  readonly windowsShell?: boolean | undefined;
  /**
   * Whether a `keiko-memory_` tool row is Keiko's own recall (#4698 review): its row then shows the
   * closed status and the memory count only, never the recalled text, which the person reads through
   * the run's revalidated Memory view alone. `configured` when the run selected a server of its own
   * under that name, whose rows keep the ordinary presentation. Absent reads as `managed`.
   */
  readonly memoryRecallRows?: "managed" | "configured" | undefined;
  readonly captureMessages?: ((messages: readonly CodingHistoryMessage[]) => boolean) | undefined;
  readonly runId: string;
  readonly activityLog: ServerLogSink | undefined;
  /**
   * The runtime events merged into earlier history reads since the previous projection line, which
   * resets (#3873 review). Absent for a projection that is not fed by the event stream.
   */
  readonly takeMergedEventCount?: (() => number) | undefined;
  /**
   * The text a user message is presented by when it is a slash command's (`opencodeCommands.ts`):
   * the runtime stores the command's expanded template as that message. `isNew` says the history had
   * not shown the message before this read. Absent presents every user message by its own text.
   */
  readonly userMessageDisplay?:
    ((messageId: string, isNew: boolean) => string | undefined) | undefined;
}

interface Candidate {
  readonly shell?: NativeShellEvent | undefined;
  readonly key: string;
  readonly digest: string;
  readonly kind: OpenCodeReconciliationEvent["kind"];
  readonly compaction?: OpenCodeCompactionActivity;
  readonly signal?: CodingSafeActivitySignal | undefined;
  /** Points to the producer's part already retained by the history, until an event needs its diff. */
  readonly toolPart?: Readonly<Record<string, unknown>>;
  readonly emptyText?: true;
  readonly automationPrompt?: true;
  readonly nativeRetryState?: true;
  // An idle message that ended the session's execution but not the run's work (see `BackgroundChildren`).
  readonly heldIdle?: true;
  // An idle message that ends the run's work only because the children it owed are silent.
  readonly silentRelease?: true;
  // A held idle message that waits for a background shell command of the current prompt.
  readonly backgroundJobHold?: true;
  // A tool call that ended in an error, and whether the runtime refused it for its arguments.
  readonly toolError?: "invalid-arguments" | "other";
  // A text part's own text as the runtime persisted it. Coding History is built from this, never from
  // the live text the timeline shows while the part streams: partial answers are not captured.
  readonly capturedText?: string;
}

interface PendingProjection {
  /** What the pass changed in the known candidates; adopted when its checkpoint is committed. */
  readonly knownUpdates: ReadonlyMap<string, KnownCandidate>;
  readonly events: readonly OpenCodeReconciliationEvent[];
  readonly shells: ReadonlyMap<number, NativeShellEvent>;
  readonly signals: ReadonlyMap<string, CodingSafeActivitySignal>;
  readonly emptyTextCount: number;
  readonly automationPromptCount: number;
  readonly nativeRetrySignalCount: number;
  readonly heldIdleCount: number;
  readonly silentReleaseCount: number;
  readonly backgroundJobHoldCount: number;
  readonly shellLaunchCount: number;
  readonly shellEndCount: number;
  readonly toolErrorCount: number;
  readonly toolArgumentErrorCount: number;
  /** The children launched and not reported by the end of the scanned messages. */
  readonly owedChildren: ReadonlySet<string>;
  /** The pass stopped at the event cap, so candidates it did not reach are still to be emitted. */
  readonly capped: boolean;
  /** Where the next sync may start reading; absent when it must read the whole window. */
  readonly tail?: TailState | undefined;
  readonly sync?: OpenCodeV2SyncStats | undefined;
}

interface KnownCandidate {
  readonly digest: string;
  readonly textLength?: number;
}

/** How a settled sync read its window: an anchored tail, a lost anchor, or the planned full read. */
function settledReadMode(
  base: TailState | undefined,
  planned: OpenCodeV2ReadMode | undefined,
): OpenCodeV2ReadMode {
  if (base !== undefined) return "tail";
  if (planned === "tail") return "anchor-lost";
  return planned ?? "full";
}
/** The one refusal that depends on the projection's own checkpoint, so a fresh read may pass. */
export const OPENCODE_V2_TEXT_PREFIX_INVALID = "reason=text-prefix-invalid";

export class OpenCodeV2HistoryError extends Error {
  constructor(readonly safeCode: string) {
    super("opencode-v2-history-invalid");
  }

  /**
   * True when every read of the same history is refused again. A text that no longer extends what
   * this projection already showed depends on its own checkpoint, so a fresh read may pass.
   */
  get permanent(): boolean {
    return this.safeCode !== OPENCODE_V2_TEXT_PREFIX_INVALID;
  }
}

// The exact top-level fields each message type may carry, from the upstream `Session.Message.*`
// schemas (`additionalProperties: false`). A type lists one field set per admitted runtime layout:
// a message is admitted when its fields fit one set completely, so the layouts never mix.
type FieldLayouts = readonly (readonly string[])[];

/** A table keyed by untrusted text answers for its own entries only, never `constructor`. */
function ownEntry<Value>(table: Readonly<Record<string, Value>>, key: string): Value | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

const ASSISTANT_FIELDS = [
  "id",
  "metadata",
  "time",
  "type",
  "agent",
  "model",
  "content",
  "snapshot",
  "finish",
  "rawFinish",
  "cost",
  "tokens",
  "error",
  "retry",
];

const COMPACTION_ENVELOPE_FIELDS = ["id", "metadata", "time", "type", "status", "reason"];

// `Session.Message.Compaction.{Running,Completed,Failed}`, per status. The provider replay state is
// `native`. Summary, error and provider bodies are checked for shape only and never projected.
const COMPACTION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  running: [...COMPACTION_ENVELOPE_FIELDS, "summary"],
  completed: [...COMPACTION_ENVELOPE_FIELDS, "summary", "model", "native", "cost", "tokens"],
  failed: [...COMPACTION_ENVELOPE_FIELDS, "error", "cost", "tokens"],
};

const MESSAGE_FIELDS: Readonly<Record<string, FieldLayouts>> = {
  user: [["id", "metadata", "time", "text", "files", "agents", "skills", "type"]],
  assistant: [[...ASSISTANT_FIELDS, "native"]],
  idle: [["id", "metadata", "time", "type", "outcome", "error"]],
  system: [["id", "metadata", "time", "type", "text", "description"]],
  synthetic: [["id", "metadata", "time", "type", "text", "description"]],
  shell: [["id", "metadata", "time", "type", "shellID", "command", "status", "exit", "output"]],
  skill: [["id", "metadata", "time", "type", "skill", "name", "text"]],
  "agent-switched": [["id", "metadata", "time", "type", "agent", "previous"]],
  "model-switched": [["id", "metadata", "time", "type", "model", "previous"]],
  "location-switched": [
    ["id", "metadata", "time", "type", "projectID", "subpath", "location", "previous"],
  ],
  // The union of every status: the fields of each are enforced where the message is decoded
  // (`compactionFits`), so an unknown field is named here before its status is read.
  compaction: [[...new Set(Object.values(COMPACTION_FIELDS).flat())]],
};

const STRUCTURED_ERROR_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "message",
  "status",
  "response",
  "retryAfterMs",
]);

/**
 * The runtime ends a failed turn with an idle message carrying `Session.StructuredError` (`type`,
 * `message`, optional HTTP `status`, `response.body`, `retryAfterMs`). The shape is checked
 * strictly, and nothing of it is projected: the terminal failure stays body-free (#3897 review).
 */
function assertIdleErrorShape(value: unknown): void {
  if (value !== undefined && !isStructuredError(value))
    throw new OpenCodeV2HistoryError("reason=event-unknown:role=idle:error-shape=unsupported");
}

/**
 * `Session.StructuredError`, the one error shape every current message uses (a failed compaction
 * carries it as well as an idle message).
 */
function isStructuredError(value: unknown): boolean {
  const error = record(value);
  return (
    error !== undefined &&
    hasStructuredErrorIdentity(error) &&
    hasStructuredErrorResponse(error.response)
  );
}

function hasStructuredErrorIdentity(error: Readonly<Record<string, unknown>>): boolean {
  return (
    Object.keys(error).every((key) => STRUCTURED_ERROR_FIELDS.has(key)) &&
    typeof error.type === "string" &&
    typeof error.message === "string" &&
    (error.status === undefined || isHttpStatus(error.status)) &&
    (error.retryAfterMs === undefined || isNonNegativeInteger(error.retryAfterMs))
  );
}

function hasStructuredErrorResponse(value: unknown): boolean {
  if (value === undefined) return true;
  const response = record(value);
  return (
    response !== undefined &&
    typeof response.body === "string" &&
    Object.keys(response).every((key) => key === "body")
  );
}

function isHttpStatus(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 100 && (value as number) <= 599;
}

function isNonNegativeInteger(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 0;
}

export interface OpenCodeV2ProjectionReuse {
  readonly reusedMessageCount: number;
  readonly projectedMessageCount: number;
}

export interface OpenCodeV2HistoryProjectionOptions {
  /** Defaults to true. Off rebuilds every message each call, the reference the reuse is proven against. */
  readonly reuseMessages?: boolean | undefined;
  /**
   * Defaults to true. Off plans every read as a complete one and projects the whole window each call,
   * the reference the tail reads are proven against (#4104).
   */
  readonly incremental?: boolean | undefined;
  /**
   * How many of the newest messages a tail read re-reads and re-projects, because the runtime
   * persists a streamed part empty and then completes it in place. Defaults to 32.
   */
  readonly tailMargin?: number | undefined;
  /**
   * After this many tail reads the next read is a complete one, which catches an edit to a message
   * older than the tail. Defaults to 256.
   */
  readonly verifyEvery?: number | undefined;
}

const DEFAULT_TAIL_MARGIN = 32;
const DEFAULT_VERIFY_EVERY = 256;
// The most events one pass returns; a pass that reaches it leaves candidates for the next.
const PASS_EVENT_CAP = 256;

/** How a pass obtained its messages (#4104); the projection line records it. */
export type OpenCodeV2ReadMode = "tail" | "full" | "verify" | "anchor-lost";

/** What the next history read should ask the runtime for. */
export interface OpenCodeV2ReadPlan {
  /**
   * The id of a message the projection already holds. The read may end there and hand the messages
   * from it on. Absent when the whole window must be read.
   */
  readonly anchorId: string | undefined;
}

/** How the last `project` call obtained and spent its messages. Counts and a closed word only. */
export interface OpenCodeV2SyncStats {
  readonly readMode: OpenCodeV2ReadMode;
  /** The messages the call handed to the projection. */
  readonly readMessageCount: number;
  /** The older messages the call carried over from earlier calls without reading them. */
  readonly retainedMessageCount: number;
  /** Present when the window was the newest messages of a session past the read bound. */
  readonly windowTruncated?: true;
}

/** What the messages of one `project` call are: the whole session, or only its newest window. */
export interface OpenCodeV2HistoryWindow {
  /**
   * Older messages exist and were not read. They produce no candidates and so no events, and the
   * conversation Coding History captured earlier is kept rather than replaced by the window.
   */
  readonly truncated?: boolean | undefined;
  /**
   * The messages begin at the anchor the last `readPlan` named, and the older ones are unchanged
   * since the previous call (#4104). The projection then works on these messages alone and carries
   * everything before them over. A window that does not begin at that anchor is refused.
   */
  readonly anchored?: boolean | undefined;
  /**
   * Children the parent launched that will never report: each no longer runs, and its newest
   * step ended in an error, so its round ended without an idle message (#4546). They owe nothing.
   */
  readonly silentChildren?: ReadonlySet<string> | undefined;
}

export interface OpenCodeV2HistoryProjection {
  project(
    sessionId: string,
    messages: readonly Readonly<Record<string, unknown>>[],
    checkpoint: number | undefined,
    window?: OpenCodeV2HistoryWindow,
  ): readonly OpenCodeReconciliationEvent[];
  shellLifecycle(event: OpenCodeReconciliationEvent): NativeShellEvent | undefined;
  takeSignal(event: OpenCodeReconciliationEvent): CodingSafeActivitySignal | undefined;
  clearSignals(): void;
  /**
   * How the last `project` call spent its work: settled assistant messages reused from the previous
   * call, and those projected again. Counts only, for the projection line and its proofs.
   */
  lastReuse(): OpenCodeV2ProjectionReuse;
  /**
   * The children the parent launched that have not reported by the end of these messages: the only
   * ones whose silence the caller checks before it projects them with the same checkpoint and window.
   * They come from these messages, not an earlier call, so the sync that first reads a launch and
   * the idle message after it can release that idle message (#4546).
   */
  owedChildren(
    messages: readonly Readonly<Record<string, unknown>>[],
    checkpoint: number | undefined,
    window?: OpenCodeV2HistoryWindow,
  ): ReadonlySet<string>;
  /**
   * Where the next read should start (#4104). Every read before a `project` call asks for it, with
   * the checkpoint it will pass: the plan names an anchor only when the earlier calls are fully
   * committed and caught up, so the messages before it cannot hold anything still to be emitted.
   */
  readPlan(checkpoint: number | undefined): OpenCodeV2ReadPlan;
  /** How the last `project` call obtained its messages and how many it handed and carried over. */
  lastSync(): OpenCodeV2SyncStats;
  /**
   * Notes one event of the runtime's event stream. A streamed part is persisted only empty and
   * complete, so the text and reasoning deltas the stream carries are what the next `project` shows
   * of a part that is still streaming (`opencodeV2LiveText.ts`). Everything else is ignored.
   */
  observeLiveEvent(sessionId: string, event: Readonly<Record<string, unknown>>): void;
  /**
   * The event stream was interrupted: the parts it was feeding missed events, so none is extended
   * again, and each shows what it has until the history shows it complete.
   */
  freezeLiveText(): void;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

// The fields no admitted layout allows: none when the message fits one layout completely, otherwise
// those of the closest layout (the first on a tie), which is what the safe code counts and digests.
function unknownFields(
  message: Readonly<Record<string, unknown>>,
  layouts: FieldLayouts,
): readonly string[] {
  let closest: readonly string[] | undefined;
  for (const allowed of layouts) {
    const extra = Object.keys(message).filter((key) => !allowed.includes(key));
    if (closest === undefined || extra.length < closest.length) closest = extra;
    if (extra.length === 0) break;
  }
  return closest ?? [];
}

function assertMessageShape(message: Readonly<Record<string, unknown>>): void {
  const role = message.type;
  if (typeof role !== "string")
    throw new OpenCodeV2HistoryError("reason=event-unknown:type=unsupported");
  const layouts = ownEntry(MESSAGE_FIELDS, role);
  if (layouts === undefined)
    throw new OpenCodeV2HistoryError("reason=event-unknown:type=unsupported");
  const extra = unknownFields(message, layouts);
  if (extra.length === 0) {
    if (role === "idle") assertIdleErrorShape(message.error);
    return;
  }
  throw new OpenCodeV2HistoryError(
    `reason=event-unknown:eventSha256=${digest(message).slice(0, 16)}:role=${role}:extraCount=${String(extra.length)}:extraKeySha256=${digest(
      extra.slice().sort((left, right) => {
        if (left === right) return 0;
        return left < right ? -1 : 1;
      }),
    ).slice(0, 16)}`,
  );
}

function assertToolInput(
  part: Readonly<Record<string, unknown>>,
  state: Readonly<Record<string, unknown>>,
): void {
  const input = state.input;
  const valid =
    state.status === "streaming" ? typeof input === "string" : record(input) !== undefined;
  const inputBytes = valid ? Buffer.byteLength(JSON.stringify(input), "utf8") : 0;
  // A changeset edit carries file content up to the changeset cap; every other tool keeps the
  // generic catalog argument bound.
  const limits = toolArgumentLimitsByToolName(typeof part.name === "string" ? part.name : "");
  if (valid && inputBytes <= limits.maxArgumentBytes) return;
  throw new OpenCodeV2HistoryError(
    `reason=argument-bound:eventSha256=${digest(part).slice(0, 16)}:toolSha256=${digest(part.name).slice(0, 16)}:statusSha256=${digest(state.status ?? null).slice(0, 16)}:partBytes=${String(Buffer.byteLength(JSON.stringify(part), "utf8"))}`,
  );
}

function eventTime(message: Readonly<Record<string, unknown>>): string {
  const created = record(message.time)?.created;
  if (typeof created !== "number" || !Number.isSafeInteger(created) || created < 0) {
    throw new Error("opencode-v2-message-time-invalid");
  }
  return new Date(created).toISOString();
}

function messageId(message: Readonly<Record<string, unknown>>): string {
  const value = message.id;
  if (typeof value !== "string" || !/^msg_[A-Za-z0-9_-]{1,251}$/u.test(value)) {
    throw new Error("opencode-v2-message-id-invalid");
  }
  return value;
}

function candidate(
  key: string,
  kind: Candidate["kind"],
  data: unknown,
  signal?: CodingSafeActivitySignal,
): Candidate {
  return { key, kind, digest: digest([key, data]), ...(signal === undefined ? {} : { signal }) };
}

// `text` is what the timeline shows; `capturedText` is the part's persisted text (the same, unless
// the part is still streaming and the history shows it empty).
function textCandidate(
  id: string,
  index: number,
  text: string,
  occurredAt: string,
  capturedText: string = text,
): Candidate {
  if (Buffer.byteLength(text, "utf8") > MAX_LIVE_TEXT_UTF8_BYTES)
    throw new Error("opencode-v2-text-oversized");
  const key = `${id}:text:${String(index)}`;
  // V2 starts streaming with an empty part. Reconcile its identity, but publish no empty text.
  if (text.length === 0) {
    return { ...candidate(key, "observation", text), emptyText: true, capturedText };
  }
  return {
    ...candidate(key, "observation", text, {
      kind: "text",
      messageId: id,
      text,
      occurredAt,
    }),
    capturedText,
  };
}

// A part is read up to a bound and no further, cut at a whole character, so a long part neither
// fails the history read nor costs a digest of its whole text on every pull. The prefix grows with the
// part until the bound and then stays fixed, and it is the very prefix the live overlay keeps
// (`opencodeV2LiveText.ts`). #3878: the live timeline shows at most
// CODING_SAFE_ACTIVITY_MAX_REASONING_UTF8_BYTES of a message's reasoning, so a reasoning part is
// read up to twice that (`MAX_LIVE_REASONING_UTF8_BYTES`). An answer part is read up to the part
// bound (`MAX_LIVE_TEXT_UTF8_BYTES`), which the history of the answer used to refuse outright.
function boundedPartText(text: string, maxBytes: number): string {
  return Buffer.byteLength(text, "utf8") <= maxBytes ? text : fittingUtf8Prefix(text, maxBytes);
}

// OpenCode records the model's reasoning (`reasoning_content`) as a `reasoning` content part. It
// grows by suffix like text and is projected into its own live signal; Coding History never
// captures it (conversationMessages keeps text only). An empty part reconciles its identity only.
function reasoningCandidate(
  id: string,
  index: number,
  text: string,
  occurredAt: string,
): Candidate {
  const key = `${id}:reasoning:${String(index)}`;
  const shown = boundedPartText(text, MAX_LIVE_REASONING_UTF8_BYTES);
  if (shown.length === 0) return candidate(key, "observation", shown);
  return candidate(key, "observation", shown, {
    kind: "reasoning",
    messageId: id,
    text: shown,
    occurredAt,
  });
}

function visibleUserText(message: Readonly<Record<string, unknown>>): string {
  const text = message.text;
  if (typeof text !== "string") throw new OpenCodeV2HistoryError("reason=user-text-invalid");
  const display = record(record(message.metadata)?.keikoContextPresentationV1);
  if (display === undefined) return text;
  const visible = display.displayText;
  const expected = display.hiddenContextSha256;
  if (typeof visible !== "string" || typeof expected !== "string")
    throw new OpenCodeV2HistoryError("reason=context-display-invalid");
  const separator = `\n\n${visible}`;
  const context = text.slice(0, -separator.length);
  if (!text.endsWith(separator) || createHash("sha256").update(context).digest("hex") !== expected)
    throw new OpenCodeV2HistoryError("reason=context-display-mismatch");
  return visible;
}

function toolIdentity(part: Readonly<Record<string, unknown>>): { id: string; name: string } {
  const id = part.id;
  const name = part.name;
  if (typeof id !== "string" || typeof name !== "string") {
    throw new TypeError("opencode-v2-tool-invalid");
  }
  return { id, name };
}

function toolOccurredAt(part: Readonly<Record<string, unknown>>): string {
  const created = record(part.time)?.created;
  if (typeof created !== "number" || !Number.isSafeInteger(created) || created < 0) {
    throw new Error("opencode-v2-tool-time-invalid");
  }
  return new Date(created).toISOString();
}

function toolState(
  part: Readonly<Record<string, unknown>>,
  messageId: string,
  tools: HistoryTools,
): CodingSafeActivitySignal & { kind: "tool" } {
  const state = record(part.state);
  if (state === undefined) throw new Error("opencode-v2-tool-state-invalid");
  const { id, name } = toolIdentity(part);
  assertToolInput(part, state);
  assertHistoryTool(name, state, tools);
  const exit = name === "shell" ? shellExitEvidence(state, tools.windowsShell) : {};
  const displayState = displayToolState(name, state);
  // What the row shows beside its state: the command, the error, the output's ends and the origin
  // of a failure (owner order 2026-11-25). Credential floor only; never logged or stored.
  const detail = openCodeToolDetail(name, part, state, displayState, {
    managedMemoryRecall: tools.memoryRecallRows === "managed",
    mcpToolNames: tools.mcpToolNames,
  });
  // #4546: an edit the runtime refused because the file is not UTF-8 names that closed reason in
  // place of the runtime's own error text, which repeats it with the file's path.
  const presentation = nativeEditNotUtf8(name, state) ? notUtf8Refusal(detail) : detail;
  return {
    kind: "tool",
    messageId,
    callId: id,
    tool: name,
    state: displayState,
    occurredAt: toolOccurredAt(part),
    ...(Object.keys(presentation).length === 0 ? {} : { presentation }),
    ...exit,
  };
}

/**
 * The pinned runtime refuses to edit a file that is not UTF-8 text rather than rewrite every other
 * byte as U+FFFD, and leaves the file unchanged. Its error carries no closed type for that, so the
 * projection matches this part of the message (pinned on the real binary) and never shows it.
 */
export const OPENCODE_NOT_UTF8_EDIT_REFUSAL = "file is not valid UTF-8";

/**
 * The pinned runtime refuses a call whose arguments do not match the tool's schema before the tool
 * runs and asks the model to call it again. Its error type (`tool.execution`) is the one every tool
 * failure carries, so the projection matches the start of the message (pinned on the real binary)
 * and never shows it.
 */
export const OPENCODE_INVALID_ARGUMENTS_PREFIX = "Invalid arguments for tool ";

function toolErrorClass(part: Readonly<Record<string, unknown>>): Pick<Candidate, "toolError"> {
  const state = record(part.state);
  if (state?.status !== "error") return {};
  const message = record(state.error)?.message;
  return {
    toolError:
      typeof message === "string" && message.startsWith(OPENCODE_INVALID_ARGUMENTS_PREFIX)
        ? "invalid-arguments"
        : "other",
  };
}

function notUtf8Refusal(detail: ReturnType<typeof openCodeToolDetail>): typeof detail & {
  readonly refusalReason: "FILE_NOT_UTF8";
} {
  const { errorText: _runtimeText, ...rest } = detail;
  return { ...rest, refusalReason: "FILE_NOT_UTF8" };
}

function nativeEditNotUtf8(name: string, state: Readonly<Record<string, unknown>>): boolean {
  if (name !== "edit" || state.status !== "error") return false;
  const message = record(state.error)?.message;
  return typeof message === "string" && message.includes(OPENCODE_NOT_UTF8_EDIT_REFUSAL);
}

/** A finished shell call's exit status, the check it speaks for, and whether it chose its directory. */
function shellExitEvidence(
  state: Readonly<Record<string, unknown>>,
  windows: boolean,
): {
  readonly exitCode?: number;
  readonly exitStatusCheck?: VerificationKind;
  readonly checkScopeDigest?: string;
  readonly ownWorkdir?: true;
  readonly workdir?: string;
} {
  const exitCode = shellExitCode(state);
  if (exitCode === undefined) return {};
  // Only the finished line still has the operators between commands. Its own status has to
  // prove the check before we can compare its scope to any earlier attempt.
  const input = record(state.input);
  if (!input) return { exitCode };
  const command = input.command;
  if (typeof command !== "string") return { exitCode };
  const exitStatusCheck = openCodeNativeVerificationKind([command], windows);
  if (exitStatusCheck === undefined) return { exitCode };
  const ownWorkdir = shellOwnWorkdir(state);
  if (ownWorkdir && typeof input.workdir !== "string") return { exitCode };
  const workdir = ownWorkdir ? String(input.workdir) : ".";
  const checkScopeDigest = openCodeNativeCheckDigest(command, workdir, windows);
  return {
    exitCode,
    exitStatusCheck,
    checkScopeDigest,
    ...(ownWorkdir ? { ownWorkdir: true as const, workdir } : {}),
  };
}

/**
 * Whether a shell call named its own working directory (`workdir`). The runtime treats an empty one
 * and `.` as the session's directory; anything else, even the same path spelled out, ran from a
 * directory whose package.json the admission did not read.
 */
function shellOwnWorkdir(state: Readonly<Record<string, unknown>>): boolean {
  const workdir = record(state.input)?.workdir;
  if (workdir === undefined || workdir === null) return false;
  if (typeof workdir !== "string") return true;
  const trimmed = workdir.trim();
  return trimmed.length > 0 && trimmed !== ".";
}

function numericExit(exit: unknown): number | undefined {
  return typeof exit === "number" && Number.isSafeInteger(exit) ? exit : undefined;
}

/** A completed shell call's own exit status. A job moved to the background reports none. */
function shellExitCode(state: Readonly<Record<string, unknown>>): number | undefined {
  if (state.status !== "completed") return undefined;
  const metadata = record(state.metadata);
  if (!metadata) return undefined;
  if (metadata.status === "running" || metadata.timeout === true || metadata.background === true)
    return undefined;
  return numericExit(metadata.exit);
}

// A completed part is a succeeded tool unless its own metadata says the work failed. A subagent
// call completes the moment its child starts working in the background; its row runs until the
// child's report settles it (`subagentReportCandidate`), never showing the child as done before.
function displayToolState(
  name: string,
  state: Readonly<Record<string, unknown>>,
): "pending" | "running" | "succeeded" | "failed" | "denied" {
  const status = state.status;
  if (status === "streaming") return "pending";
  if (status === "completed" && name === "subagent" && launchedChild(state) !== undefined)
    return "running";
  if (status === "completed")
    return isOpenCodeToolExecutionFailure(name, state) ? "failed" : "succeeded";
  if (status === "error") return isOpenCodePermissionRejection(state) ? "denied" : "failed";
  if (status === "running") return "running";
  throw new Error("opencode-v2-tool-state-invalid");
}

function assistantCandidates(
  message: Readonly<Record<string, unknown>>,
  parentMessageId: string,
  live: OpenCodeV2LiveText,
  tools: HistoryTools,
): readonly Candidate[] {
  const id = messageId(message);
  const occurredAt = eventTime(message);
  const result: Candidate[] = [
    candidate(`${id}:message`, "observation", id, {
      kind: "message",
      role: "assistant",
      messageId: id,
      parentMessageId,
      occurredAt,
    }),
    ...outputLimitCandidates(message, id, parentMessageId, occurredAt),
  ];
  if (!Array.isArray(message.content)) throw new Error("opencode-v2-content-invalid");
  // The runtime numbers the text blocks, and apart from them the reasoning blocks, of one assistant
  // message from zero in the order they start: the ordinal of a delta is the part's position among
  // the same-kind parts of the message.
  const ordinals: PartOrdinals = { text: 0, reasoning: 0 };
  for (const [index, value] of message.content.entries()) {
    result.push(
      ...assistantPartCandidates(value, id, index, occurredAt, { live, ordinals, tools }),
    );
  }
  return result;
}

// The runtime's own finish reason for the turn: `length` is the model's output limit. A candidate of
// its own, so the fact reaches a message already shown when the finish arrives after its text.
function outputLimitCandidates(
  message: Readonly<Record<string, unknown>>,
  id: string,
  parentMessageId: string,
  occurredAt: string,
): readonly Candidate[] {
  if (message.finish !== "length") return [];
  return [
    candidate(`${id}:output-limit`, "observation", true, {
      kind: "message",
      role: "assistant",
      messageId: id,
      parentMessageId,
      occurredAt,
      outputLimit: true,
    }),
  ];
}

function nativeRetryFacts(value: unknown): CodingWorkbenchNativeRetry | undefined {
  if (value === undefined) return undefined;
  const retry = record(value);
  if (retry === undefined || Object.keys(retry).some((key) => !NATIVE_RETRY_FIELDS.has(key))) {
    throw new OpenCodeV2HistoryError("reason=native-retry-shape-invalid");
  }
  const at = retry.at;
  if (
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    at > 253_402_300_799_999 ||
    record(retry.error) === undefined
  ) {
    throw new OpenCodeV2HistoryError("reason=native-retry-shape-invalid");
  }
  const facts = { attempt: retry.attempt, scheduledAt: new Date(at).toISOString() };
  if (!isCodingWorkbenchNativeRetry(facts)) {
    throw new OpenCodeV2HistoryError("reason=native-retry-shape-invalid");
  }
  return facts;
}

function nativeRetryCandidate(
  message: Readonly<Record<string, unknown>>,
  id: string,
  parentMessageId: string,
  occurredAt: string,
): Candidate {
  const nativeRetry = nativeRetryFacts(message.retry);
  return {
    ...candidate(`${id}:retry`, "observation", nativeRetry ?? null, {
      kind: "message",
      role: "assistant",
      messageId: id,
      parentMessageId,
      occurredAt,
      ...(nativeRetry === undefined ? {} : { nativeRetry }),
    }),
    nativeRetryState: true,
  };
}

interface PartOrdinals {
  text: number;
  reasoning: number;
}

interface LivePartContext {
  readonly tools: HistoryTools;
  readonly live: OpenCodeV2LiveText;
  readonly ordinals: PartOrdinals;
}

// The text a part shows. The history shows a streamed part empty until it ends, so while it streams
// the timeline shows the text the runtime's event stream delivered (`opencodeV2LiveText.ts`); once
// the history shows the part complete, its own text, which extends what was shown, takes over and
// the live text is spent, so nothing is appended twice. The shown text never shrinks and is always a
// prefix of the next one: a complete text that does not extend what was already shown keeps the
// shown text (counted), because the timeline cannot take words back.
// What the timeline shows of a part, and whether the live overlay's bound left text out of it.
interface ShownPart {
  readonly text: string;
  readonly cut: boolean;
}

function shownPartText(
  context: LivePartContext,
  messageId: string,
  kind: LiveTextKind,
  durable: string,
): ShownPart {
  const ordinal = context.ordinals[kind];
  context.ordinals[kind] += 1;
  const liveText = context.live.textOf(messageId, kind, ordinal);
  if (liveText === undefined || liveText.length === 0) return { text: durable, cut: false };
  const live = (): ShownPart => ({
    text: liveText,
    cut: context.live.cutOf(messageId, kind, ordinal),
  });
  if (durable.length === 0) return live();
  if (durable.startsWith(liveText)) {
    context.live.retire(messageId, kind, ordinal);
    return { text: durable, cut: false };
  }
  if (!liveText.startsWith(durable)) context.live.markDiverged(messageId, kind, ordinal);
  return live();
}

// A part the timeline shows only a prefix of (its live text reached the overlay's bound, or its
// persisted text is longer than the part bound) is named as cut, so the cut is shown, never silent
// (owner decision "Work-ending limits"). Coding History still captures the persisted part whole.
function withSourceCut(
  candidates: readonly Candidate[],
  messageId: string,
  index: number,
  part: "answer" | "reasoning",
  cut: boolean,
  occurredAt: string,
): readonly Candidate[] {
  if (!cut) return candidates;
  const signal: CodingSafeActivitySignal = { kind: "text-cut", messageId, part, occurredAt };
  return [
    ...candidates,
    candidate(`${messageId}:${part}-cut:${String(index)}`, "observation", true, signal),
  ];
}

function textPartCandidates(
  text: string,
  messageId: string,
  index: number,
  occurredAt: string,
  context: LivePartContext,
): readonly Candidate[] {
  const source = shownPartText(context, messageId, "text", text);
  // The timeline shows an answer up to the part bound; Coding History keeps the part whole.
  const shown = boundedPartText(source.text, MAX_LIVE_TEXT_UTF8_BYTES);
  const cut = source.cut || shown.length < source.text.length;
  const candidates = [textCandidate(messageId, index, shown, occurredAt, text)];
  return withSourceCut(candidates, messageId, index, "answer", cut, occurredAt);
}

function reasoningPartCandidates(
  text: string,
  messageId: string,
  index: number,
  occurredAt: string,
  context: LivePartContext,
): readonly Candidate[] {
  const source = shownPartText(context, messageId, "reasoning", text);
  const cut = source.cut || Buffer.byteLength(source.text, "utf8") > MAX_LIVE_REASONING_UTF8_BYTES;
  const candidates = [reasoningCandidate(messageId, index, source.text, occurredAt)];
  return withSourceCut(candidates, messageId, index, "reasoning", cut, occurredAt);
}

function assistantPartCandidates(
  value: unknown,
  messageId: string,
  index: number,
  occurredAt: string,
  context: LivePartContext,
): readonly Candidate[] {
  const part = record(value);
  if (part?.type === "text" && typeof part.text === "string") {
    return textPartCandidates(part.text, messageId, index, occurredAt, context);
  }
  if (part?.type === "reasoning" && typeof part.text === "string") {
    return reasoningPartCandidates(part.text, messageId, index, occurredAt, context);
  }
  if (part?.type !== "tool") return [];
  const signal = toolState(part, messageId, context.tools);
  return [
    {
      ...candidate(
        `${messageId}:tool:${String(index)}`,
        "tool",
        part,
        toolOrPlanSignal(part, messageId, signal),
      ),
      shell: shellHandoff(part, messageId, signal.callId),
      ...toolErrorClass(part),
      ...(signal.state === "succeeded" ? { toolPart: part } : {}),
    },
  ];
}

// The plan tool is the governed plan snapshot and never productive tool activity (#2480): a
// completed part shows its step list, a part that has not completed (or failed) shows nothing, and
// a completed list that cannot be read stays visible as the tool it is rather than being lost.
function toolOrPlanSignal(
  part: Readonly<Record<string, unknown>>,
  messageId: string,
  tool: CodingSafeActivitySignal & { kind: "tool" },
): CodingSafeActivitySignal | undefined {
  const state = record(part.state);
  if (!OPENCODE_PLAN_CARRIER_TOOLS.has(toolIdentity(part).name) || state === undefined) return tool;
  const plan = openCodePlanCarrierSignal(messageId, state, tool.occurredAt);
  if (plan.kind === "value") return plan.value;
  return plan.kind === "skip" ? undefined : tool;
}

/**
 * Whether a compaction message fits its status, strictly: its fields all belong to that status and
 * the fields the decoder reads are present with their schema types.
 */
function compactionFits(message: Readonly<Record<string, unknown>>): boolean {
  const { status, reason } = message;
  if (typeof status !== "string" || (reason !== "auto" && reason !== "manual")) return false;
  const allowed = ownEntry(COMPACTION_FIELDS, status);
  if (allowed === undefined || Object.keys(message).some((key) => !allowed.includes(key)))
    return false;
  return status === "failed"
    ? isStructuredError(message.error)
    : typeof message.summary === "string";
}

// A summary names the messages it keeps verbatim with `metadata.keepID`; one written before that
// reference stored their text in `metadata.recent`. Only the fact is projected, never either value.
function compactionKeptMessages(message: Readonly<Record<string, unknown>>): boolean {
  const metadata = record(message.metadata);
  return (
    typeof metadata?.keepID === "string" ||
    (typeof metadata?.recent === "string" && metadata.recent !== "")
  );
}

function nativeCompactionCandidates(
  message: Readonly<Record<string, unknown>>,
  id: string,
): readonly Candidate[] {
  if (!compactionFits(message)) throw new OpenCodeV2HistoryError("reason=compaction-shape-invalid");
  const compactionIdSha256 = createHash("sha256").update(id, "utf8").digest("hex");
  // A settled snapshot proves the attempt began. The same candidate key and digest deduplicate
  // a start already observed while the compaction was running.
  const activities: OpenCodeCompactionActivity[] = [
    { event: "started", compactionIdSha256, auto: message.reason === "auto", retainedTail: false },
  ];
  if (message.status === "failed") {
    activities.push({
      event: "failed",
      compactionIdSha256,
      errorKind: "OpenCodeCompactionFailure",
      finishReason: "error",
    });
  } else if (message.status === "completed") {
    activities.push({
      event: "completed",
      compactionIdSha256,
      retainedTail: compactionKeptMessages(message),
    });
  }
  // Compaction failure is an observation; only native execution settlement ends the task.
  return activities.map((compaction) => ({
    ...candidate(`${id}:compaction:${compaction.event}`, "observation", compaction),
    compaction,
  }));
}

function missingPrompt(): OpenCodeV2HistoryError {
  return new OpenCodeV2HistoryError("reason=opencode-v2-parent-message-missing");
}

function messageCandidates(
  message: Readonly<Record<string, unknown>>,
  parentMessageId: string | undefined,
  live: OpenCodeV2LiveText,
  tools: HistoryTools,
  children: BackgroundChildren,
  userDisplay?: string,
): readonly Candidate[] {
  assertMessageShape(message);
  const id = messageId(message);
  const occurredAt = eventTime(message);
  if (message.type === "assistant") {
    if (parentMessageId === undefined) throw missingPrompt();
    return assistantCandidates(message, parentMessageId, live, tools);
  }
  if (openCodePromptKind(message) === "automation") {
    // The scheduled intent already belongs to Coding History. Supply only the turn anchor:
    // neither the automation's private prompt nor its metadata belongs on the live timeline.
    const anchor = candidate(`${id}:message`, "observation", id, {
      kind: "message",
      role: "user",
      messageId: id,
      occurredAt,
    });
    return [{ ...anchor, automationPrompt: true }];
  }
  if (message.type === "user") {
    return [
      candidate(`${id}:message`, "observation", id, {
        kind: "message",
        role: "user",
        // A turn Keiko dispatched itself says so in its own metadata; the text never decides it.
        ...(keikoContinuationOrigin(message.metadata) === undefined
          ? {}
          : { origin: "keiko" as const }),
        ...sentAttachments(message.files),
        ...sentPictures(message.files),
        messageId: id,
        occurredAt,
      }),
      textCandidate(id, 0, userDisplay ?? visibleUserText(message), occurredAt),
    ];
  }
  if (message.type === "compaction") return nativeCompactionCandidates(message, id);
  if (message.type === "idle") return idleCandidates(id, message.outcome, children);
  const reports = subagentReportCandidates(message, id, children);
  if (reports.length > 0) return reports;
  return [otherCandidate(message, id)];
}

function otherCandidate(message: Readonly<Record<string, unknown>>, id: string): Candidate {
  const shell = endedShell(message);
  const data = shell === undefined ? message.type : [message.type, shell];
  return { ...candidate(`${id}:other`, "observation", data), shell };
}

// The images, PDFs and text files a user message carried, by the name and kind its chip shows; a
// document Keiko's attachment reader read goes as its text (`text/plain`).
function sentAttachments(files: unknown): {
  readonly attachments?: readonly CodingSafeActivityMessageAttachment[];
} {
  const attachments = shownFiles(files).map(({ name, kind }) => ({ name, kind }));
  return attachments.length === 0 ? {} : { attachments };
}

// The bytes of the pictures among them, for the reader that shows a sent picture again. A picture
// whose stored bytes do not read as one is only named.
function sentPictures(files: unknown): { readonly pictures?: readonly HeldSentPicture[] } {
  const pictures = shownFiles(files).flatMap(
    ({ kind, file }, index): readonly HeldSentPicture[] => {
      const mime = kind === "image" ? sentPictureMime(file.mime) : undefined;
      if (mime === undefined || !isCodingSafeActivityPictureBase64(file.data)) return [];
      return [{ index, mime, base64: file.data }];
    },
  );
  return pictures.length === 0 ? {} : { pictures };
}

interface ShownFile extends CodingSafeActivityMessageAttachment {
  readonly file: Readonly<Record<string, unknown>>;
}

function shownFiles(files: unknown): readonly ShownFile[] {
  if (!Array.isArray(files)) return [];
  return (files as readonly unknown[])
    .flatMap((value): readonly ShownFile[] => {
      const file = record(value);
      const kind = attachmentKind(file?.mime);
      const name = attachmentName(file?.name);
      return file === undefined || kind === undefined || name === undefined
        ? []
        : [{ name, kind, file }];
    })
    .slice(0, CODING_SAFE_ACTIVITY_MAX_ATTACHMENTS_PER_MESSAGE);
}

function attachmentKind(mime: unknown): CodingSafeActivityMessageAttachment["kind"] | undefined {
  if (typeof mime !== "string") return undefined;
  if (mime.startsWith("image/")) return "image";
  return mime === "application/pdf" || mime.startsWith("text/") ? "document" : undefined;
}

// A card shows one line of printable text under the credential floor every tool text keeps, bounded
// before its ending, which names the kind of file.
function attachmentName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const oneLine = Array.from(name)
    .filter((character) => !hasControlCharacter(character))
    .join("");
  const cleaned = boundedToolText(oneLine, Number.MAX_SAFE_INTEGER)?.text;
  return cleaned === undefined
    ? undefined
    : boundedFileName(cleaned, CODING_SAFE_ACTIVITY_MAX_ATTACHMENT_NAME_CHARS);
}

// The report wrapper the runtime puts around a child's answer (2.4.x `<background-result …>`, 2.2.x
// `<subagent …>`); its attributes repeat the child's id and description, so only the body is shown.
// 2.4.2 writes the model's description verbatim into the opening tag and the body on the next line
// (`subagent-completion.ts`), so a `>` or a quote in the description belongs to the header: the
// header is the whole first line. A wrapper on one line ends at its first `>`.
// Only the runtime's own `<background-result>` puts its body on a line of its own; a legacy inline
// `<subagent>` wrapper keeps its first report line on the tag's line and takes the wrapper path.
const SUBAGENT_REPORT_HEADER_LINE =
  /^\s*(<background-result\b[^\n]*>)\n([\s\S]*?)\n?<\/background-result>\s*$/u;
const SUBAGENT_REPORT_WRAPPER =
  /^\s*<(background-result|subagent)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>\s*$/u;

// 2.4.2 also keeps the description apart (`message.description`): with it the header's end is
// exact, whatever the description holds (a `>`, a line break, the closing tag), and the heuristic
// below serves only reports without it.
const BACKGROUND_RESULT_OPEN = /^\s*<background-result\b/u;
const BACKGROUND_RESULT_CLOSE = "</background-result>";

function exactReportBody(text: string, description: unknown): string | undefined {
  if (typeof description !== "string" || !BACKGROUND_RESULT_OPEN.test(text)) return undefined;
  const header = ` description="${description}">`;
  const start = text.indexOf(header);
  const report = text.trimEnd();
  if (start < 0 || !report.endsWith(BACKGROUND_RESULT_CLOSE)) return undefined;
  const body = report.slice(start + header.length, report.length - BACKGROUND_RESULT_CLOSE.length);
  return body.replace(/^\n/u, "").replace(/\n$/u, "");
}

function subagentReportBody(text: string, description?: unknown): string {
  return exactReportBody(text, description) ?? headerLineBody(text) ?? wrappedBody(text);
}

function headerLineBody(text: string): string | undefined {
  const lines = SUBAGENT_REPORT_HEADER_LINE.exec(text);
  const header = lines?.[1];
  if (header === undefined || header.includes(BACKGROUND_RESULT_CLOSE)) return undefined;
  return lines?.[2];
}

function wrappedBody(text: string): string {
  return SUBAGENT_REPORT_WRAPPER.exec(text)?.[2] ?? text;
}

/**
 * A child's report, shown as the output of the call that launched it: the row already names the
 * agent and its task, and the report is what the subagent found. The row keeps the launch call's
 * own state (a settled call does not settle again); the text keeps the credential floor and the
 * output bounds of every tool row, and never reaches the Activity Log.
 */
function subagentReportCandidates(
  message: Readonly<Record<string, unknown>>,
  id: string,
  children: BackgroundChildren,
): readonly Candidate[] {
  const child = backgroundReport(message);
  const calls = child === undefined ? undefined : children.launchCalls.get(child);
  if (calls === undefined || calls.length === 0 || typeof message.text !== "string") return [];
  const output = toolOutputPreview(subagentReportBody(message.text, message.description));
  const effective = effectiveReportState(message);
  const state = effective === "running" ? "running" : reportedChildState(effective);
  return calls.map((launch, index) =>
    candidate(`${id}:subagent-report:${String(index)}`, "observation", message.text, {
      kind: "tool",
      messageId: launch.messageId,
      callId: launch.callId,
      tool: "subagent",
      state,
      // The settlement happens when the report arrives; the row stays where its call was made, as
      // every other history row does, since the report's time would move it below later prompts.
      occurredAt: eventTime(message),
      ...(launch.occurredAt === undefined ? {} : { placedAt: launch.occurredAt }),
      ...(output === undefined ? {} : { presentation: { output } }),
    }),
  );
}

// 2.4.2 reports a child that finished its turn while its own background work still runs with
// `metadata.state: "completed"` and the envelope's `state="running"` (`subagent-completion.ts`):
// the envelope is the report's effective state, and "running" is an intermediate report. Only the
// producer's own leading attributes are read: it appends the model's description verbatim after
// them, so a quoted `state="…"` in that description never decides the state.
const REPORT_ENVELOPE_STATE =
  /^\s*<background-result kind="[a-z-]+" sessionID="[^"\s]*" state="([a-z]+)"/u;

function effectiveReportState(message: Readonly<Record<string, unknown>>): unknown {
  const text = typeof message.text === "string" ? message.text : "";
  return REPORT_ENVELOPE_STATE.exec(text)?.[1] ?? record(message.metadata)?.state;
}

// How the child's round ended, as the runtime's report names it; an unnamed end is not a success.
function reportedChildState(state: unknown): "succeeded" | "failed" | "cancelled" {
  if (state === "completed") return "succeeded";
  return state === "cancelled" ? "cancelled" : "failed";
}

/**
 * What the runtime tells a parent about a subagent it launched (https://opencode.ai/v2/docs/tools/#subagent).
 * The pinned runtime (2.4.1) runs every subagent in the background, and its subagent tool has no
 * `background` parameter: the call returns at once with the child's session, the parent goes idle
 * while the child keeps working, and each time the child goes idle the runtime appends a synthetic
 * message naming it (completed, failed or cancelled) and runs the parent again to read it. A parent's
 * idle message is therefore the end of the run's work only when every child it launched has reported
 * since its last call; before that it ends the parent's execution and nothing more. The rule reads
 * the parent's own history in order, so it holds across a reconnect and needs no timing: a completed
 * `subagent` call naming a child session makes that child "owed" (a follow-up to a child that
 * already reported owes again), and a synthetic message carrying the child's id settles it. A
 * follow-up that joins a child's running round adds no report, and none is owed for it. A failed
 * idle message is a verdict whatever is owed.
 */
interface BackgroundChildren {
  readonly launched: Set<string>;
  readonly reported: Set<string>;
  /**
   * The shell commands of the current prompt that run in the background and have not reported (#4546).
   * Since 2.3.1 a command still running at its timeout moves to the background instead of being
   * killed, and a model may start one there; the call completes at once with the command's shell id
   * and no exit status, and the runtime appends a synthetic message naming the shell id when the
   * command ends (completed, failed or cancelled) and runs the session again. As `opencode run` does
   * (upstream parity scenario `packages/cli-rs/parity/scenarios/C.10/background.cli.ts`), the run
   * waits only for commands its current prompt started: a new prompt clears the set, so a dev
   * server of an earlier prompt never holds a later one. The session tree already holds the run while
   * the runtime lists a running job; this closes the gap between the job's end and the wake turn
   * without a clock. A subagent's own background command is reported to the child, not here.
   */
  readonly jobs: Set<string>;
  /**
   * The call that launched each child, so the child's report is shown in that call's row: the
   * timeline names the subagent there, and its report is what the subagent did.
   */
  /** Every call of a child's current round, each settled by the round's one report. */
  readonly launchCalls: Map<string, readonly LaunchCall[]>;
  /** This pass's silent children (`OpenCodeV2HistoryWindow.silentChildren`); never carried over. */
  readonly silent?: ReadonlySet<string> | undefined;
}

interface LaunchCall {
  readonly messageId: string;
  readonly callId: string;
  /** When the call was made: the report settles the row there, not at the report's own time. */
  readonly occurredAt?: string | undefined;
}

const BACKGROUND_CHILD_SESSION_ID = /^ses_[A-Za-z0-9_-]{1,251}$/u;

function backgroundLaunch(part: unknown): string | undefined {
  const tool = record(part);
  if (tool?.type !== "tool" || tool.name !== "subagent") return undefined;
  const state = record(tool.state);
  return state?.status === "completed" ? launchedChild(state) : undefined;
}

function launchedChild(state: Readonly<Record<string, unknown>>): string | undefined {
  return backgroundChildId(record(state.metadata)?.sessionID);
}

function backgroundChildId(value: unknown): string | undefined {
  return typeof value === "string" && BACKGROUND_CHILD_SESSION_ID.test(value) ? value : undefined;
}

const BACKGROUND_SHELL_ID = /^sh_[A-Za-z0-9_-]{1,251}$/u;

function backgroundShellId(value: unknown): string | undefined {
  return typeof value === "string" && BACKGROUND_SHELL_ID.test(value) ? value : undefined;
}

// A completed shell call whose command still runs in the background reports its shell id and no exit.
function backgroundShellLaunch(part: unknown): string | undefined {
  const tool = record(part);
  if (tool?.type !== "tool" || tool.name !== "shell") return undefined;
  const state = record(tool.state);
  if (state?.status !== "completed") return undefined;
  const metadata = record(state.metadata);
  if (metadata?.status !== "running") return undefined;
  return backgroundShellId(metadata.shellID);
}

function backgroundShellReport(message: Readonly<Record<string, unknown>>): string | undefined {
  const metadata = record(message.metadata);
  if (message.type !== "synthetic" || metadata?.source !== "shell") return undefined;
  return backgroundShellId(metadata.shellID);
}

function shellHandoff(
  part: unknown,
  messageId: string,
  callId: string,
): NativeShellEvent | undefined {
  const shellId = backgroundShellLaunch(part);
  return shellId === undefined ? undefined : { state: "running", shellId, messageId, callId };
}

function endedShell(message: Readonly<Record<string, unknown>>): NativeShellEvent | undefined {
  const shellId = backgroundShellReport(message);
  if (shellId === undefined) return undefined;
  const metadata = record(message.metadata);
  const state = metadata?.state;
  if (state !== "completed" && state !== "failed" && state !== "cancelled") return undefined;
  if (!Number.isSafeInteger(metadata?.exit)) return undefined;
  return { state: "ended", shellId };
}

function backgroundReport(message: Readonly<Record<string, unknown>>): string | undefined {
  const metadata = record(message.metadata);
  if (message.type !== "synthetic" || metadata?.source !== "subagent") return undefined;
  return backgroundChildId(metadata.childID);
}

function observeBackgroundChildren(
  message: Readonly<Record<string, unknown>>,
  children: BackgroundChildren,
): void {
  if (isOpenCodePrompt(message)) children.jobs.clear();
  const reported = backgroundReport(message);
  if (reported !== undefined && effectiveReportState(message) !== "running")
    children.reported.add(reported);
  const ended = backgroundShellReport(message);
  if (ended !== undefined) children.jobs.delete(ended);
  if (message.type !== "assistant" || !Array.isArray(message.content)) return;
  for (const part of message.content as readonly unknown[]) {
    const job = backgroundShellLaunch(part);
    if (job !== undefined) children.jobs.add(job);
    observeLaunch(part, message.id, children);
  }
}

function launchTime(part: unknown): string | undefined {
  const created = record(record(part)?.time)?.created;
  return typeof created === "number" && Number.isSafeInteger(created) && created >= 0
    ? new Date(created).toISOString()
    : undefined;
}

function observeLaunch(part: unknown, messageId: unknown, children: BackgroundChildren): void {
  const launched = backgroundLaunch(part);
  if (launched === undefined) return;
  children.launched.add(launched);
  const callId = record(part)?.id;
  // A call to a child that already reported starts a new round, which reports again; a call that
  // joins a running round is settled by that round's report, with the calls before it.
  const round = children.reported.has(launched) ? [] : (children.launchCalls.get(launched) ?? []);
  if (typeof callId === "string" && typeof messageId === "string")
    children.launchCalls.set(launched, [
      ...round,
      { messageId, callId, occurredAt: launchTime(part) },
    ]);
  children.reported.delete(launched);
}

// The held idle message keeps its own candidate unchanged; a release once every owed child is silent
// is a candidate of its own, so it is emitted as new and never rewrites what was already shown.
function idleCandidates(
  id: string,
  outcome: unknown,
  children: BackgroundChildren,
): readonly Candidate[] {
  const key = `${id}:idle`;
  if (outcome === "interrupted") return [candidate(key, "terminal-interrupted", outcome)];
  if (outcome !== "succeeded") return [candidate(key, "terminal-failure", outcome)];
  const unreported = [...children.launched].filter((child) => !children.reported.has(child));
  if (unreported.length === 0 && children.jobs.size === 0)
    return [candidate(key, "terminal", outcome)];
  const held = { ...candidate(key, "observation", outcome), heldIdle: true as const };
  // A background command always reports how it ended, so only the run's Stop releases it earlier.
  if (children.jobs.size > 0) return [{ ...held, backgroundJobHold: true }];
  if (!unreported.every((child) => children.silent?.has(child) === true)) return [held];
  return [held, { ...candidate(`${id}:released`, "terminal", outcome), silentRelease: true }];
}

// A settled assistant message projects to the same candidates as long as nothing it depends on has
// changed: its own serialized form, the user message it answers, and the live text fed into it. The
// retained message is compared by value, so the reuse can never show an older read.
interface ReusedMessage {
  readonly message: Readonly<Record<string, unknown>>;
  readonly parentMessageId: string | undefined;
  readonly candidates: readonly Candidate[];
}

interface MessageReuse {
  readonly memo: Map<string, ReusedMessage>;
  readonly seen: Set<string>;
  reused: number;
  projected: number;
}

function newMessageReuse(): MessageReuse {
  return { memo: new Map(), seen: new Set(), reused: 0, projected: 0 };
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      jsonEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
}

function assistantCandidatesReusing(
  message: Readonly<Record<string, unknown>>,
  parentMessageId: string | undefined,
  live: OpenCodeV2LiveText,
  tools: HistoryTools,
  children: BackgroundChildren,
  reuse: MessageReuse,
): readonly Candidate[] {
  const id = message.id;
  // An unreadable identity takes the ordinary path and its ordinary error.
  if (typeof id !== "string")
    return messageCandidates(message, parentMessageId, live, tools, children);
  reuse.seen.add(id);
  const previous = reuse.memo.get(id);
  const settled = !live.tracks(id);
  if (
    settled &&
    previous !== undefined &&
    previous.parentMessageId === parentMessageId &&
    jsonEqual(previous.message, message)
  ) {
    reuse.reused += 1;
    return previous.candidates;
  }
  const candidates = messageCandidates(message, parentMessageId, live, tools, children);
  reuse.projected += 1;
  // A message live text is still being fed into is decided by that text too, so it is not retained;
  // one whose live text retired during this call projected to what its history alone shows.
  if (!live.tracks(id)) reuse.memo.set(id, { message, parentMessageId, candidates });
  else reuse.memo.delete(id);
  return candidates;
}

// Counts the call and forgets the messages it no longer saw, so the retained set follows the history.
function settleReuse(reuse: MessageReuse): OpenCodeV2ProjectionReuse {
  for (const id of reuse.memo.keys()) if (!reuse.seen.has(id)) reuse.memo.delete(id);
  const counts = { reusedMessageCount: reuse.reused, projectedMessageCount: reuse.projected };
  reuse.seen.clear();
  reuse.reused = 0;
  reuse.projected = 0;
  return counts;
}

/**
 * What a scan carries from one message to the next: the prompt the next assistant message
 * answers and the background children launched and reported so far. A tail read resumes from it.
 */
interface ScanState {
  readonly parentMessageId: string | undefined;
  readonly launched: ReadonlySet<string>;
  readonly reported: ReadonlySet<string>;
  readonly jobs: ReadonlySet<string>;
  readonly launchCalls?: ReadonlyMap<string, readonly LaunchCall[]> | undefined;
}

/** Where the next sync reads from (#4104): the anchor message and what the scan held before it. */
interface TailState {
  readonly anchorId: string;
  readonly scan: ScanState;
  /** The messages before the anchor that earlier syncs carried over. */
  readonly precedingCount: number;
  /** The ids of the messages from the anchor to the newest of the pass that chose it. */
  readonly windowIds: ReadonlySet<string>;
  /** The base read was the newest window of a session past the read bound. */
  readonly truncated: boolean;
}

interface ScanWindow {
  /** The state before the window's first message; absent when the window opens the session. */
  readonly start?: ScanState | undefined;
  /** The index of the message the next window starts at. */
  readonly anchorIndex: number;
}

interface ScannedCandidates {
  readonly candidates: readonly Candidate[];
  readonly owedChildren: ReadonlySet<string>;
  /** The next window's start; absent for an empty window. */
  readonly anchor?:
    | {
        readonly id: string;
        /** The index of the anchor message's first candidate. */
        readonly candidateIndex: number;
        readonly state: ScanState;
      }
    | undefined;
}

interface ScanContext {
  readonly live: OpenCodeV2LiveText;
  readonly known: ReadonlyMap<string, KnownCandidate>;
  readonly tools: HistoryTools;
  readonly activity?: HistoryActivity | undefined;
  readonly reuse?: MessageReuse | undefined;
  readonly silentChildren?: ReadonlySet<string> | undefined;
}

interface ScanCursor {
  readonly candidates: Candidate[];
  readonly children: BackgroundChildren;
  parentMessageId: string | undefined;
}

function userDisplayFor(
  message: Readonly<Record<string, unknown>>,
  context: ScanContext,
): string | undefined {
  if (message.type !== "user") return undefined;
  const id = messageId(message);
  return context.activity?.userMessageDisplay?.(id, !context.known.has(`${id}:message`));
}

function scanMessage(
  cursor: ScanCursor,
  message: Readonly<Record<string, unknown>>,
  context: ScanContext,
): void {
  const { live, known, tools, reuse } = context;
  const prompt = openCodePromptKind(message);
  if (prompt === "invalid") throw missingPrompt();
  if (prompt !== undefined) cursor.parentMessageId = messageId(message);
  observeBackgroundChildren(message, cursor.children);
  const { parentMessageId, children } = cursor;
  cursor.candidates.push(
    ...(reuse !== undefined && message.type === "assistant"
      ? assistantCandidatesReusing(message, parentMessageId, live, tools, children, reuse)
      : messageCandidates(
          message,
          parentMessageId,
          live,
          tools,
          children,
          userDisplayFor(message, context),
        )),
    ...changedNativeRetryCandidates(message, parentMessageId, known),
  );
}

function snapshotAnchor(
  cursor: ScanCursor,
  message: Readonly<Record<string, unknown>>,
): NonNullable<ScannedCandidates["anchor"]> {
  return {
    id: messageId(message),
    candidateIndex: cursor.candidates.length,
    state: {
      parentMessageId: cursor.parentMessageId,
      launched: new Set(cursor.children.launched),
      reported: new Set(cursor.children.reported),
      jobs: new Set(cursor.children.jobs),
      launchCalls: new Map(cursor.children.launchCalls),
    },
  };
}

function allCandidates(
  sessionId: string,
  messages: readonly Readonly<Record<string, unknown>>[],
  context: ScanContext,
  window: ScanWindow,
): ScannedCandidates {
  const cursor: ScanCursor = {
    candidates: [candidate(`${sessionId}:created`, "observation", sessionId)],
    children: {
      launched: new Set(window.start?.launched),
      reported: new Set(window.start?.reported),
      jobs: new Set(window.start?.jobs),
      launchCalls: new Map(window.start?.launchCalls),
      silent: context.silentChildren,
    },
    parentMessageId: window.start?.parentMessageId,
  };
  let anchor: ScannedCandidates["anchor"];
  for (const [index, message] of messages.entries()) {
    if (index === window.anchorIndex) anchor = snapshotAnchor(cursor, message);
    scanMessage(cursor, message, context);
  }
  return { candidates: cursor.candidates, anchor, owedChildren: owedOf(cursor.children) };
}

function owedOf(children: BackgroundChildren): ReadonlySet<string> {
  return new Set([...children.launched].filter((child) => !children.reported.has(child)));
}

function changedNativeRetryCandidates(
  message: Readonly<Record<string, unknown>>,
  parentMessageId: string | undefined,
  known: ReadonlyMap<string, KnownCandidate>,
): readonly Candidate[] {
  if (message.type !== "assistant" || parentMessageId === undefined) return [];
  const id = messageId(message);
  if (message.retry === undefined && !known.has(`${id}:retry`)) return [];
  return [nativeRetryCandidate(message, id, parentMessageId, eventTime(message))];
}

function makePending(
  sessionId: string,
  checkpoint: number,
  known: ReadonlyMap<string, KnownCandidate>,
  candidates: readonly Candidate[],
): Omit<PendingProjection, "owedChildren"> {
  // Only what this pass changes: copying the whole known set per pass would cost the session's
  // length on every sync, and the set is adopted into the owned map when the checkpoint commits.
  const knownUpdates = new Map<string, KnownCandidate>();
  const events: OpenCodeReconciliationEvent[] = [];
  const shells = new Map<number, NativeShellEvent>();
  const signals = new Map<string, CodingSafeActivitySignal>();
  const counts = { ...NO_PASS_COUNTS };
  for (const item of candidates) {
    const previous = known.get(item.key);
    if (previous?.digest === item.digest) continue;
    const sequence = checkpoint + events.length + 1;
    const identity = historyEventDigest(item, sessionId, sequence);
    const id = `evt_${identity.slice(0, 32)}`;
    const event = {
      id,
      aggregateId: sessionId,
      sequence,
      digest: identity,
      kind: item.kind,
      ...(item.compaction === undefined ? {} : { compaction: item.compaction }),
    };
    events.push(event);
    const text = candidateText(item);
    knownUpdates.set(item.key, {
      digest: item.digest,
      ...(text === undefined ? {} : { textLength: text.length }),
    });
    if (item.shell !== undefined) shells.set(sequence, item.shell);
    countPassCandidate(counts, item);
    const signal = incrementalSignal(item, previous);
    if (signal !== undefined) signals.set(`${sessionId}\u0000${String(sequence)}`, signal);
    if (events.length === PASS_EVENT_CAP) break;
  }
  return {
    knownUpdates,
    events,
    shells,
    signals,
    ...counts,
    capped: events.length === PASS_EVENT_CAP,
  };
}

type PassCounts = Pick<
  PendingProjection,
  | "emptyTextCount"
  | "automationPromptCount"
  | "nativeRetrySignalCount"
  | "heldIdleCount"
  | "silentReleaseCount"
  | "backgroundJobHoldCount"
  | "shellLaunchCount"
  | "shellEndCount"
  | "toolErrorCount"
  | "toolArgumentErrorCount"
>;

const NO_PASS_COUNTS: PassCounts = {
  emptyTextCount: 0,
  automationPromptCount: 0,
  nativeRetrySignalCount: 0,
  heldIdleCount: 0,
  silentReleaseCount: 0,
  backgroundJobHoldCount: 0,
  shellLaunchCount: 0,
  shellEndCount: 0,
  toolErrorCount: 0,
  toolArgumentErrorCount: 0,
};

function countPassCandidate(
  counts: { -readonly [K in keyof PassCounts]: number },
  item: Candidate,
): void {
  counts.automationPromptCount += Number(item.automationPrompt === true);
  counts.emptyTextCount += Number(item.emptyText === true);
  counts.nativeRetrySignalCount += Number(item.nativeRetryState === true);
  counts.heldIdleCount += Number(item.heldIdle === true);
  counts.silentReleaseCount += Number(item.silentRelease === true);
  counts.backgroundJobHoldCount += Number(item.backgroundJobHold === true);
  counts.shellLaunchCount += Number(item.shell?.state === "running");
  counts.shellEndCount += Number(item.shell?.state === "ended");
  counts.toolErrorCount += Number(item.toolError !== undefined);
  counts.toolArgumentErrorCount += Number(item.toolError === "invalid-arguments");
}

/** The pass counts a line carries only when they are not zero. */
const NON_ZERO_PASS_COUNTS = [
  "automationPromptCount",
  "heldIdleCount",
  "silentReleaseCount",
  "backgroundJobHoldCount",
  "shellLaunchCount",
  "shellEndCount",
  "toolErrorCount",
  "toolArgumentErrorCount",
] as const satisfies readonly (keyof PassCounts)[];

function nonZeroPassCounts(
  pending: PendingProjection,
): Partial<Record<(typeof NON_ZERO_PASS_COUNTS)[number], number>> {
  return Object.fromEntries(
    NON_ZERO_PASS_COUNTS.flatMap((key) => (pending[key] === 0 ? [] : [[key, pending[key]]])),
  );
}

function editRefusalFields(signals: ReadonlyMap<string, CodingSafeActivitySignal>): {
  readonly editRefusalCount?: number;
} {
  let count = 0;
  for (const signal of signals.values())
    if (signal.kind === "tool" && signal.presentation?.refusalReason === "FILE_NOT_UTF8")
      count += 1;
  return count === 0 ? {} : { editRefusalCount: count };
}

function historyEventDigest(item: Candidate, sessionId: string, sequence: number): string {
  // Repeated native clears have identical facts but are distinct committed transitions.
  return item.nativeRetryState ? digest([sessionId, sequence, item.digest]) : item.digest;
}

type GrowingTextSignal = Extract<CodingSafeActivitySignal, { readonly kind: "text" | "reasoning" }>;

// Answer text and model reasoning both grow by suffix and are projected by their new characters.
function growingTextSignal(item: Candidate): GrowingTextSignal | undefined {
  const signal = item.signal;
  return signal?.kind === "text" || signal?.kind === "reasoning" ? signal : undefined;
}

function candidateText(item: Candidate): string | undefined {
  if (item.emptyText) return "";
  return growingTextSignal(item)?.text;
}

function incrementalSignal(
  item: Candidate,
  previous: KnownCandidate | undefined,
): CodingSafeActivitySignal | undefined {
  const text = candidateText(item);
  const offset = previous?.textLength;
  if (text === undefined || offset === undefined) return historyToolDiffSignal(item);
  if (offset > text.length || digest([item.key, text.slice(0, offset)]) !== previous?.digest)
    throw new OpenCodeV2HistoryError(OPENCODE_V2_TEXT_PREFIX_INVALID);
  const growing = growingTextSignal(item);
  return growing === undefined ? item.signal : { ...growing, text: text.slice(offset) };
}

function historyToolDiffSignal(item: Candidate): CodingSafeActivitySignal | undefined {
  const { signal, toolPart } = item;
  if (
    signal?.kind !== "tool" ||
    signal.tool === undefined ||
    signal.presentation === undefined ||
    toolPart === undefined
  )
    return signal;
  const state = record(toolPart.state);
  if (state === undefined) return signal;
  const fullDiff = openCodeFullToolDiff(signal.tool, state, signal.presentation);
  return fullDiff === undefined ? signal : { ...signal, fullDiff };
}

function recordNativeQuestions(
  activity: HistoryActivity | undefined,
  pending: PendingProjection,
): void {
  if (activity === undefined) return;
  for (const signal of pending.signals.values()) {
    if (signal.kind !== "tool" || signal.tool !== "question") continue;
    noteRunQuestion(
      activity.runId,
      signal.callId,
      signal.state === "pending" || signal.state === "running",
    );
    if (activity.activityLog === undefined) continue;
    activity.activityLog.write(
      activityLogEvent(
        NATIVE_QUESTION_OPERATION,
        {
          correlationId: activity.runId,
          ...(signal.state === "failed" ? ({ level: "warn", errorKind: "internal" } as const) : {}),
        },
        {
          callDigest: digest(signal.callId),
          state: signal.state,
          ...(signal.state === "failed" ? { failureReason: "native-tool-error" } : {}),
        },
      ),
    );
  }
}

// A pass that produced nothing writes no line, and the counts it accumulated wait for the next one.
function recordHistoryProjection(
  activity: HistoryActivity | undefined,
  pending: PendingProjection,
  live: OpenCodeV2LiveText,
): void {
  if (pending.events.length === 0) return;
  if (activity?.activityLog === undefined) return;
  const counts = live.takeCounts();
  const merged = activity.takeMergedEventCount?.();
  activity.activityLog.write(
    activityLogEvent(
      HISTORY_PROJECTION_OPERATION,
      { correlationId: activity.runId },
      {
        eventCount: pending.events.length,
        signalCount: pending.signals.size,
        emptyTextCount: pending.emptyTextCount,
        nativeRetrySignalCount: pending.nativeRetrySignalCount,
        reasoningSignalCount: [...pending.signals.values()].filter(
          (signal) => signal.kind === "reasoning",
        ).length,
        ...(merged === undefined ? {} : { mergedEventCount: merged }),
        liveDeltaCount: counts.applied,
        liveDroppedCount: counts.dropped,
        liveDivergedCount: counts.diverged,
        ...nonZeroPassCounts(pending),
        ...editRefusalFields(pending.signals),
        ...pending.sync,
      },
    ),
  );
}

/** A pull repeats unchanged candidates until the adapter commits its checkpoint. */
/**
 * The files one finished assistant step changed, as the runtime's own snapshot of the workspace
 * names them (`snapshot.files`), and the tool calls of that step (#3901). The snapshot covers the
 * whole workspace, so a shell command's or a child session's writes are in it as much as an edit
 * tool's. Paths stay in memory for the verification evidence and never reach a log.
 */
export interface OpenCodeV2StepChange {
  readonly messageId: string;
  readonly files: readonly string[];
  readonly callIds: readonly string[];
  /** The list was longer than the bound, or held something other than a path. */
  readonly truncated: boolean;
}

/** The most changed files of one step that are compared one by one. */
export const OPENCODE_V2_STEP_CHANGE_FILES_MAX = 10_000;

export function openCodeV2StepChanges(
  messages: readonly Readonly<Record<string, unknown>>[],
): readonly OpenCodeV2StepChange[] {
  return messages.flatMap((message) => {
    const change = stepChange(message);
    return change === undefined ? [] : [change];
  });
}

function stepChange(message: Readonly<Record<string, unknown>>): OpenCodeV2StepChange | undefined {
  if (message.type !== "assistant" || message.finish === undefined) return undefined;
  const files = record(message.snapshot)?.files;
  if (typeof message.id !== "string" || !Array.isArray(files) || files.length === 0)
    return undefined;
  const bounded = (files as readonly unknown[]).slice(0, OPENCODE_V2_STEP_CHANGE_FILES_MAX);
  const paths = bounded.filter((file): file is string => typeof file === "string");
  return {
    messageId: message.id,
    files: paths,
    callIds: stepCallIds(message.content),
    truncated: files.length > bounded.length || paths.length < bounded.length,
  };
}

function stepCallIds(content: unknown): readonly string[] {
  if (!Array.isArray(content)) return [];
  return (content as readonly unknown[]).flatMap((part) => {
    const tool = record(part);
    return tool?.type === "tool" && typeof tool.id === "string" ? [tool.id] : [];
  });
}

function tailSettings(options: OpenCodeV2HistoryProjectionOptions | undefined): {
  readonly incremental: boolean;
  readonly margin: number;
  readonly verifyEvery: number;
} {
  return {
    incremental: options?.incremental !== false,
    margin: Math.max(1, options?.tailMargin ?? DEFAULT_TAIL_MARGIN),
    verifyEvery: Math.max(1, options?.verifyEvery ?? DEFAULT_VERIFY_EVERY),
  };
}

class HistoryProjection implements OpenCodeV2HistoryProjection {
  private readonly known = new Map<string, KnownCandidate>();
  // Where the next sync may start reading, as of the last committed pass.
  private tail: TailState | undefined;
  private pending: PendingProjection | undefined;
  private pendingStart = -1;
  private readonly tools: HistoryTools;
  private readonly ledger: ConversationLedger;
  private readonly activeSignals = new Map<string, CodingSafeActivitySignal>();
  private readonly live = createOpenCodeV2LiveText();
  private readonly reuse: MessageReuse | undefined;
  private readonly incremental: boolean;
  private readonly margin: number;
  private readonly verifyEvery: number;
  // Tail reads since the last complete one, and what the last `readPlan` asked for.
  private tailPasses = 0;
  private plannedMode: OpenCodeV2ReadMode | undefined;
  private reuseOfLastProject: OpenCodeV2ProjectionReuse = {
    reusedMessageCount: 0,
    projectedMessageCount: 0,
  };
  private syncOfLastProject: OpenCodeV2SyncStats = {
    readMode: "full",
    readMessageCount: 0,
    retainedMessageCount: 0,
  };

  constructor(
    private readonly activity: HistoryActivity | undefined,
    options: OpenCodeV2HistoryProjectionOptions | undefined,
  ) {
    this.tools = historyTools(activity);
    openCodeVisibleToolNames(this.tools.profile);
    this.ledger = new ConversationLedger(activity?.captureMessages);
    this.reuse = options?.reuseMessages === false ? undefined : newMessageReuse();
    const tail = tailSettings(options);
    this.incremental = tail.incremental;
    this.margin = tail.margin;
    this.verifyEvery = tail.verifyEvery;
  }

  lastReuse(): OpenCodeV2ProjectionReuse {
    return this.reuseOfLastProject;
  }

  owedChildren(
    messages: readonly Readonly<Record<string, unknown>>[],
    checkpoint: number | undefined,
    window?: OpenCodeV2HistoryWindow,
  ): ReadonlySet<string> {
    const position = checkpoint ?? -1;
    this.settle(position);
    // A pending page is what `project` returns for this checkpoint, so its owed children apply.
    if (this.pending !== undefined && position === this.pendingStart)
      return this.pending.owedChildren;
    const start = this.anchoredBase(messages, window)?.scan;
    const children = {
      launched: new Set(start?.launched),
      reported: new Set(start?.reported),
      jobs: new Set(start?.jobs),
      launchCalls: new Map(start?.launchCalls),
    };
    for (const message of messages) observeBackgroundChildren(message, children);
    return owedOf(children);
  }

  lastSync(): OpenCodeV2SyncStats {
    return this.syncOfLastProject;
  }

  readPlan(checkpoint: number | undefined): OpenCodeV2ReadPlan {
    this.settle(checkpoint ?? -1);
    const tail = this.usableTail();
    if (tail === undefined) return this.plan("full", undefined);
    if (this.tailPasses >= this.verifyEvery) return this.plan("verify", undefined);
    return this.plan("tail", tail.anchorId);
  }

  project(
    sessionId: string,
    messages: readonly Readonly<Record<string, unknown>>[],
    checkpoint: number | undefined,
    window?: OpenCodeV2HistoryWindow,
  ): readonly OpenCodeReconciliationEvent[] {
    const position = checkpoint ?? -1;
    this.settle(position);
    if (this.pending !== undefined && position !== this.pendingStart) {
      throw new Error("opencode-v2-checkpoint-invalid");
    }
    this.pending ??= this.projectFresh(sessionId, messages, position, window);
    this.pendingStart = position;
    for (const [key, signal] of this.pending.signals) this.activeSignals.set(key, signal);
    return this.pending.events;
  }

  // The checkpoint reached the end of the pending page: its changes become the known state, and the
  // tail it chose becomes where the next read starts.
  private settle(position: number): void {
    if (this.pending === undefined || position !== this.pendingStart + this.pending.events.length)
      return;
    for (const [key, known] of this.pending.knownUpdates) this.known.set(key, known);
    this.tail = this.pending.tail;
    this.pending = undefined;
  }

  private plan(mode: OpenCodeV2ReadMode, anchorId: string | undefined): OpenCodeV2ReadPlan {
    this.plannedMode = mode;
    return { anchorId };
  }

  // A tail is usable only when everything before it is committed and caught up (a page still
  // pending, or a pass cut at the event cap, leaves candidates the older messages still owe), and
  // when no message older than the tail still holds live text: such a message is decided by its
  // overlay and the history together, so it is read again.
  private usableTail(): TailState | undefined {
    const tail = this.tail;
    if (!this.incremental || tail === undefined || this.pending !== undefined) return undefined;
    for (const id of this.live.fedMessageIds())
      if (!tail.windowIds.has(id) && this.known.has(`${id}:message`)) return undefined;
    return tail;
  }

  // The tail state this pass starts from, when its window is anchored.
  private anchoredBase(
    messages: readonly Readonly<Record<string, unknown>>[],
    window: OpenCodeV2HistoryWindow | undefined,
  ): TailState | undefined {
    if (window?.anchored !== true) return undefined;
    if (this.tail === undefined || messages[0]?.id !== this.tail.anchorId)
      throw new Error("opencode-v2-tail-anchor-mismatch");
    return this.tail;
  }

  private scanContext(window: OpenCodeV2HistoryWindow | undefined): ScanContext {
    return {
      live: this.live,
      known: this.known,
      tools: this.tools,
      activity: this.activity,
      reuse: this.reuse,
      silentChildren: window?.silentChildren,
    };
  }

  private projectFresh(
    sessionId: string,
    messages: readonly Readonly<Record<string, unknown>>[],
    position: number,
    window: OpenCodeV2HistoryWindow | undefined,
  ): PendingProjection {
    const base = this.anchoredBase(messages, window);
    const anchorIndex = Math.max(0, messages.length - this.margin);
    const scanned = allCandidates(sessionId, messages, this.scanContext(window), {
      start: base?.scan,
      anchorIndex,
    });
    if (this.reuse !== undefined) this.reuseOfLastProject = settleReuse(this.reuse);
    const made = makePending(sessionId, position, this.known, scanned.candidates);
    // A truncated window never replaces the conversation captured from the complete history.
    const truncated = base?.truncated ?? window?.truncated === true;
    if (!truncated)
      this.ledger.observe(
        scanned.candidates,
        scanned.anchor?.candidateIndex ?? 0,
        base === undefined,
      );
    const sync = this.settleSync(base, messages.length, window);
    const pending = {
      ...made,
      owedChildren: scanned.owedChildren,
      sync,
      tail: made.capped
        ? undefined
        : this.nextTail(messages, scanned, base, truncated, anchorIndex),
    };
    recordHistoryProjection(this.activity, pending, this.live);
    recordNativeQuestions(this.activity, pending);
    return pending;
  }

  private settleSync(
    base: TailState | undefined,
    windowLength: number,
    window: OpenCodeV2HistoryWindow | undefined,
  ): OpenCodeV2SyncStats {
    const planned = this.plannedMode;
    this.plannedMode = undefined;
    this.tailPasses = base === undefined ? 0 : this.tailPasses + 1;
    this.syncOfLastProject = {
      readMode: settledReadMode(base, planned),
      readMessageCount: windowLength,
      retainedMessageCount: base?.precedingCount ?? 0,
      ...(window?.truncated === true ? { windowTruncated: true as const } : {}),
    };
    return this.syncOfLastProject;
  }

  private nextTail(
    messages: readonly Readonly<Record<string, unknown>>[],
    scanned: ScannedCandidates,
    base: TailState | undefined,
    truncated: boolean,
    anchorIndex: number,
  ): TailState | undefined {
    if (!this.incremental || scanned.anchor === undefined) return undefined;
    return {
      anchorId: scanned.anchor.id,
      scan: scanned.anchor.state,
      precedingCount: (base?.precedingCount ?? 0) + anchorIndex,
      windowIds: new Set(messages.slice(anchorIndex).map((message) => messageId(message))),
      truncated,
    };
  }

  shellLifecycle(event: OpenCodeReconciliationEvent): NativeShellEvent | undefined {
    return this.pending?.shells.get(event.sequence);
  }

  takeSignal(event: OpenCodeReconciliationEvent): CodingSafeActivitySignal | undefined {
    const key = `${event.aggregateId}\u0000${String(event.sequence)}`;
    const signal = this.activeSignals.get(key);
    this.activeSignals.delete(key);
    return signal;
  }

  clearSignals(): void {
    this.activeSignals.clear();
  }

  observeLiveEvent(sessionId: string, event: Readonly<Record<string, unknown>>): void {
    this.live.observe(sessionId, event);
  }

  freezeLiveText(): void {
    this.live.freeze();
  }
}

export function createOpenCodeV2HistoryProjection(
  activity?: HistoryActivity,
  options?: OpenCodeV2HistoryProjectionOptions,
): OpenCodeV2HistoryProjection {
  return new HistoryProjection(activity, options);
}
