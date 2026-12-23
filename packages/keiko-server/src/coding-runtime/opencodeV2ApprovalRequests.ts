import { createHash } from "node:crypto";

import { CODING_WORKBENCH_TOOL_CALL_ID_PATTERN } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";

import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { approvalRequestSignal, bindApprovalRequest } from "./approvalRequest.js";
import type { SidecarPermissionEvent } from "./codingSidecarEventParser.js";
import { projectOpenCodePermissionEvent } from "./opencodeProtocol.js";

/**
 * How one governed ask ended (#3610). Closed and body-free: the tool facade route logs a refusal
 * by it, so a denied or expired human decision is never recorded as an origin violation again.
 */
export type OpenCodeV2ApprovalOutcome =
  "approved" | "denied" | "expired" | "cancelled" | "unavailable";

/** A refused governed ask as the bridge reports it to the tool facade route. */
export type ToolBridgeApprovalRejection =
  | `approval-${Exclude<OpenCodeV2ApprovalOutcome, "approved">}`
  /** A task-branch ask Keiko answers itself because it would refuse the name at execution (U-27). */
  | "branch-name-refused";

/**
 * The decision with the tool call it belongs to (#3612). `actionId` is the tool call's own
 * `sessionID:id` identity, bound to the ask id, so the bridge can settle that call; it is absent
 * only for an ask that did not parse.
 */
export interface OpenCodeV2ApprovalDecision {
  readonly outcome: OpenCodeV2ApprovalOutcome;
  readonly actionId?: string | undefined;
  /** The ask's own permission request id, which its log lines carry; absent when unparsed. */
  readonly requestId?: string | undefined;
}

interface Pending {
  readonly runId: string;
  /**
   * What the ask asks for, without its per-ask identity: equal asks of one run share one prompt.
   * Absent for an ask bound to its own action by an approval digest, which only ever approves that
   * one call.
   */
  readonly contentKey: string | undefined;
  /** Settles the prompt and every waiter that joined it. */
  readonly resolve: (outcome: OpenCodeV2ApprovalOutcome) => void;
  readonly join: (signal: AbortSignal | undefined) => Promise<OpenCodeV2ApprovalOutcome>;
}

export interface OpenCodeV2ApprovalRequests {
  /**
   * A server-built ask of the native policy (#3897): the event is already projected, so it goes
   * straight to the human through the same pending registry, wait and settlement as a plugin ask.
   */
  requestNative(input: {
    readonly runId: string;
    readonly event: SidecarPermissionEvent;
    readonly actionId?: string | undefined;
    readonly onPermission: (event: SidecarPermissionEvent) => void;
    readonly signal: AbortSignal | undefined;
  }): Promise<OpenCodeV2ApprovalDecision>;
  request(input: {
    readonly value: unknown;
    readonly runId: string;
    readonly sessionId: string;
    readonly onPermission: (event: SidecarPermissionEvent) => void;
    readonly signal: AbortSignal | undefined;
  }): Promise<OpenCodeV2ApprovalDecision>;
  resolve(runId: string, requestId: string, approved: boolean): boolean;
  close(): void;
}

interface ParsedAsk {
  readonly event: SidecarPermissionEvent;
  readonly actionId: string;
}

// Only the call that opened a prompt is named by it (`callId`, the Workbench's "Waiting for approval"
// row): identical asks from other calls join that prompt, or queue behind it, and their rows keep
// their feed state until their own ask is the one shown.
// One run may keep this many prompts open, so a run that asks in a loop cannot use the whole
// registry up for the others; the global ceiling still bounds the process.
const MAX_PENDING_ASKS_PER_RUN = 16;
const MAX_PENDING_ASKS = 64;
// Per-ask identity: it differs between two asks for the same thing and says nothing about what is
// asked, so it stays out of the key that decides whether two asks are the same prompt.
const ASK_IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "requestId",
  "actionId",
  "idempotencyKey",
  "approvalId",
  "callId",
  "expiresAt",
]);
const ASK_KEYS: readonly string[] = ["action", "runId", "actionId", "properties"];
const UNAVAILABLE: OpenCodeV2ApprovalDecision = { outcome: "unavailable" };

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function exactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

// The plugin derives the ask id from the same `sessionID:id` seed it sends as `actionId`, so an
// actionId that does not hash to the ask id, or names another session, fails closed.
export function boundActionId(value: unknown, sessionId: string, askId: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith(`${sessionId}:`)) return false;
  if (!CODING_WORKBENCH_TOOL_CALL_ID_PATTERN.test(value.slice(sessionId.length + 1))) return false;
  const digest = createHash("sha256").update(value, "utf8").digest("hex");
  return askId === `per_${digest.slice(0, 32)}`;
}

// The ask body of this run's session that names its own tool call, with exactly the ask's keys: a
// file edit asks no one (its change review is its approval, ADR-0124 D6), so no ask carries more.
function parsedAsk(value: unknown, runId: string, sessionId: string): ParsedAsk | undefined {
  const body = record(value);
  if (body?.action !== "permission-request" || body.runId !== runId) return undefined;
  if (!exactKeys(body, ASK_KEYS)) return undefined;
  const properties = record(body.properties);
  if (properties?.sessionID !== sessionId) return undefined;
  const { actionId } = body;
  if (!boundActionId(actionId, sessionId, properties.id)) return undefined;
  const event = projectOpenCodePermissionEvent(
    { id: properties.id, type: "permission.asked", properties },
    sessionId,
  );
  // The ask is bound to its call (`boundActionId`), so the call's own id names the row it holds back.
  return event === undefined
    ? undefined
    : { event: { ...event, callId: actionId.slice(sessionId.length + 1) }, actionId };
}

// A native ask may have no tool call to settle (an action evaluated outside a tool part).
function decided(ask: ParsedAsk, outcome: OpenCodeV2ApprovalOutcome): OpenCodeV2ApprovalDecision {
  return {
    outcome,
    ...(ask.actionId === "" ? {} : { actionId: ask.actionId }),
    requestId: ask.event.requestId,
  };
}

function dispatchPermission(
  runId: string,
  event: SidecarPermissionEvent,
  onPermission: (event: SidecarPermissionEvent) => void,
  settle: (outcome: OpenCodeV2ApprovalOutcome) => void,
  diagnostics: ServerDiagnosticSink | undefined,
  lifetime: AbortSignal,
): void {
  try {
    bindApprovalRequest(event, lifetime);
    onPermission(event);
  } catch (error) {
    settle("unavailable");
    emitServerDiagnostic(diagnostics, {
      correlationId: runId,
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.opencode-composition",
      source: "opencode.permission",
      errorClass: contentFreeErrorClass(error),
      message: "runtime-turn-failed",
      code: "stage=permission-dispatch",
    });
  }
}

// Code-unit order, as `Array#sort` without a comparator: the canonical form must not depend on a
// locale, which `localeCompare` would bring in.
function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  const entries = record(value);
  if (entries === undefined) return value;
  return Object.fromEntries(
    Object.keys(entries)
      .sort(compareCodeUnits)
      .map((key) => [key, canonicalValue(entries[key])]),
  );
}

function askContentKey(runId: string, event: SidecarPermissionEvent): string | undefined {
  if (event.approvalDigest !== undefined) return undefined;
  const content = Object.fromEntries(
    Object.entries(event).filter(([key]) => !ASK_IDENTITY_FIELDS.has(key)),
  );
  return createHash("sha256")
    .update(JSON.stringify([runId, canonicalValue(content)]), "utf8")
    .digest("hex");
}

// Opening and joining a prompt have the same lifetime. A caller can withdraw its own
// request while the other callers continue to wait for the person.
type Waiters = Map<(outcome: OpenCodeV2ApprovalOutcome) => void, AbortSignal | undefined>;

function joinedWaiter(
  waiters: Waiters,
  signal: AbortSignal | undefined,
  left: () => void,
): Promise<OpenCodeV2ApprovalOutcome> {
  return new Promise<OpenCodeV2ApprovalOutcome>((resolve) => {
    const finish = (outcome: OpenCodeV2ApprovalOutcome): void => {
      signal?.removeEventListener("abort", onAbort);
      waiters.delete(finish);
      resolve(outcome);
    };
    const onAbort = (): void => {
      finish("cancelled");
      left();
    };
    if (signal?.aborted) {
      finish("cancelled");
      return;
    }
    waiters.set(finish, signal);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// The verdict can arrive before the asking call starts. Keep the approved request linked
// to its remaining callers without retaining the event, the registry or their promises.
function followApprovedCallers(lifetime: AbortController, waiters: Waiters): void {
  const signals = new Set(waiters.values());
  if (signals.has(undefined)) return;
  let live = 0;
  const left = (): void => {
    live -= 1;
    if (live === 0) lifetime.abort();
  };
  for (const signal of signals) {
    if (signal === undefined || signal.aborted) continue;
    live += 1;
    signal.addEventListener("abort", left, { once: true });
  }
  if (live === 0) lifetime.abort();
}

function humanDecision(
  state: RegistryState,
  runId: string,
  event: SidecarPermissionEvent,
  onPermission: (event: SidecarPermissionEvent) => void,
  signal: AbortSignal | undefined,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<OpenCodeV2ApprovalOutcome> {
  const waiters: Waiters = new Map();
  const lifetime = new AbortController();
  const settle = (outcome: OpenCodeV2ApprovalOutcome): void => {
    if (state.pending.get(event.requestId)?.resolve !== settle) return;
    clearTimeout(timer);
    state.pending.delete(event.requestId);
    if (outcome === "approved") followApprovedCallers(lifetime, waiters);
    else lifetime.abort();
    for (const finish of waiters.keys()) finish(outcome);
  };
  const withdrawUnwaited = (): void => {
    if (waiters.size === 0) settle("cancelled");
  };
  const join = (caller: AbortSignal | undefined): Promise<OpenCodeV2ApprovalOutcome> =>
    joinedWaiter(waiters, caller, withdrawUnwaited);
  const timer = setTimeout((): void => {
    settle("expired");
  }, GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS);
  timer.unref();
  state.pending.set(event.requestId, {
    runId,
    contentKey: askContentKey(runId, event),
    resolve: settle,
    join,
  });
  const first = join(signal);
  dispatchPermission(
    runId,
    event,
    onPermission,
    settle,
    diagnostics,
    AbortSignal.any([lifetime.signal, state.shutdown.signal]),
  );
  return first;
}

interface RegistryState {
  readonly pending: Map<string, Pending>;
  readonly shutdown: AbortController;
}

type ApprovalRequestInput = Pick<
  Parameters<OpenCodeV2ApprovalRequests["request"]>[0],
  "runId" | "onPermission" | "signal"
>;

// The prompt already open for the same thing in the same run, if any: its decision is this ask's.
function openPromptFor(
  pending: ReadonlyMap<string, Pending>,
  runId: string,
  event: SidecarPermissionEvent,
): Pending | undefined {
  const contentKey = askContentKey(runId, event);
  if (contentKey === undefined) return undefined;
  for (const item of pending.values()) {
    if (item.runId === runId && item.contentKey === contentKey) return item;
  }
  return undefined;
}

function pendingForRun(pending: ReadonlyMap<string, Pending>, runId: string): number {
  let count = 0;
  for (const item of pending.values()) if (item.runId === runId) count += 1;
  return count;
}

// Body-free bookkeeping of the registry's two new decisions: counts nothing, names no ask.
function recordAskBookkeeping(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  message: "approval-ask-coalesced" | "approval-ask-run-bound-refused",
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.opencode-composition",
    source: "opencode.permission",
    errorClass: "ApprovalAskBookkeeping",
    message,
    diagnosticOutcome: message === "approval-ask-coalesced" ? "routine" : "request-refused",
  });
}

// Asks one human decision for an ask: it joins the open prompt for the same thing, or opens its own
// within the per-run and global bounds, or is `unavailable`.
function askHuman(
  state: RegistryState,
  input: ApprovalRequestInput,
  event: SidecarPermissionEvent,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<OpenCodeV2ApprovalOutcome> | "unavailable" {
  const { runId, onPermission, signal } = input;
  if (state.pending.has(event.requestId) || approvalRequestSignal(event) !== undefined)
    return "unavailable";
  const open = openPromptFor(state.pending, runId, event);
  if (open !== undefined) {
    recordAskBookkeeping(diagnostics, runId, "approval-ask-coalesced");
    return open.join(signal);
  }
  if (pendingForRun(state.pending, runId) >= MAX_PENDING_ASKS_PER_RUN) {
    recordAskBookkeeping(diagnostics, runId, "approval-ask-run-bound-refused");
    return "unavailable";
  }
  if (state.pending.size >= MAX_PENDING_ASKS) return "unavailable";
  return humanDecision(state, runId, event, onPermission, signal, diagnostics);
}

// Puts one parsed ask to the human.
async function decideAsk(
  state: RegistryState,
  input: ApprovalRequestInput,
  ask: ParsedAsk,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<OpenCodeV2ApprovalDecision> {
  const withdrawn = (): boolean => input.signal?.aborted === true || state.shutdown.signal.aborted;
  if (withdrawn()) return decided(ask, "cancelled");
  const outcome = await askHuman(state, input, ask.event, diagnostics);
  // One joined caller leaving invalidates only its own release.
  return decided(ask, outcome === "approved" && withdrawn() ? "cancelled" : outcome);
}

/** The existing Keiko approval lane owns the decision; V2 plugin tools have no native ask API. */
export function createOpenCodeV2ApprovalRequests(
  diagnostics?: ServerDiagnosticSink,
): OpenCodeV2ApprovalRequests {
  const state: RegistryState = {
    pending: new Map<string, Pending>(),
    shutdown: new AbortController(),
  };
  return {
    request: async (input): Promise<OpenCodeV2ApprovalDecision> => {
      const ask = parsedAsk(input.value, input.runId, input.sessionId);
      if (ask === undefined) return UNAVAILABLE;
      return decideAsk(state, input, ask, diagnostics);
    },
    requestNative: async (input): Promise<OpenCodeV2ApprovalDecision> => {
      const ask: ParsedAsk = { event: input.event, actionId: input.actionId ?? "" };
      return decideAsk(state, input, ask, diagnostics);
    },
    resolve: (runId, requestId, approved): boolean => {
      const item = state.pending.get(requestId);
      if (item?.runId !== runId || state.shutdown.signal.aborted) return false;
      item.resolve(approved ? "approved" : "denied");
      return true;
    },
    close: (): void => {
      state.shutdown.abort();
      for (const item of state.pending.values()) item.resolve("cancelled");
      state.pending.clear();
    },
  };
}
