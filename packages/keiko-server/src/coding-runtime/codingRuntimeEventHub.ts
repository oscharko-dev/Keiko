import { isCodingWorkbenchNativeRetry } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import type {
  CodingWorkbenchGatewayEventKind,
  CodingWorkbenchTurnFailureCode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { validateCodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchVerificationGap,
} from "@oscharko-dev/keiko-contracts";

import {
  contentFreeErrorClass,
  type ServerDiagnosticSink,
  type ServerDiagnosticSummary,
} from "../diagnostics-log.js";

/** Maximum replay retention. Kept small because this is an SSE recovery aid, not a history store. */
export const CODING_RUNTIME_EVENT_HUB_MAX_EVENTS = 256;
export const CODING_RUNTIME_EVENT_HUB_MAX_BYTES = 1024 * 1024;
export const CODING_RUNTIME_EVENT_HUB_MAX_SUBSCRIBERS = 32;

export type CodingRuntimeEventHubInput =
  | {
      readonly schemaVersion: typeof CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION;
      readonly kind: "status";
      readonly runId: string;
      readonly state: CodingWorkbenchRuntimeStateName;
      readonly revision: number;
      readonly failureCode?: CodingWorkbenchRuntimeFailureCode | undefined;
      readonly verificationGap?: CodingWorkbenchVerificationGap | undefined;
    }
  | {
      readonly schemaVersion: typeof CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION;
      readonly kind: "runtime-event";
      readonly runId: string;
      readonly state: CodingWorkbenchRuntimeStateName;
      readonly revision: number;
      readonly eventKind: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["eventKind"];
      readonly auxiliaryOutcome?: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["auxiliaryOutcome"];
      readonly nativeRetry?: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["nativeRetry"];
      readonly activeSubagentCount?: number | undefined;
      readonly startingMcpServerCount?: number | undefined;
      readonly refusedAgentModelCount?: number | undefined;
      readonly refusedProjectAgents?: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["refusedProjectAgents"];
      readonly replacedAgentModels?: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["replacedAgentModels"];
      readonly verificationSummary?: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["verificationSummary"];
      readonly contentTrust?: Extract<
        CodingWorkbenchRuntimeSseEvent,
        { kind: "runtime-event" }
      >["contentTrust"];
      readonly failureCode?:
        CodingWorkbenchRuntimeFailureCode | CodingWorkbenchTurnFailureCode | undefined;
    };

export type CodingRuntimeEventHubResetReason =
  | "cursor-malformed"
  | "cursor-foreign"
  | "cursor-future"
  | "cursor-evicted"
  | "subscriber-capacity";

export type CodingRuntimeEventHubReplay =
  | { readonly ok: true; readonly events: readonly CodingWorkbenchRuntimeSseEvent[] }
  | {
      readonly ok: false;
      readonly reason: CodingRuntimeEventHubResetReason;
      readonly snapshotNeeded: true;
    };

export type CodingRuntimeEventHubPublishResult =
  | { readonly ok: true; readonly event: CodingWorkbenchRuntimeSseEvent }
  | {
      readonly ok: false;
      readonly reason: "invalid-event" | "sequence-exhausted" | "capacity-pressure";
    };

export interface CodingRuntimeEventHubSubscriber {
  /** Return false when the transport cannot drain. The hub detaches and closes it immediately. */
  readonly write: (event: CodingWorkbenchRuntimeSseEvent) => boolean | undefined;
  readonly close: () => void;
}

export type CodingRuntimeEventHubSubscribeResult =
  | { readonly ok: true; readonly detach: () => void }
  | {
      readonly ok: false;
      readonly reason: CodingRuntimeEventHubResetReason;
      readonly snapshotNeeded: true;
    };

export interface CodingRuntimeEventHubOptions {
  readonly maxEvents?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxSubscribers?: number | undefined;
  readonly now?: (() => Date) | undefined;
  /**
   * When present, mid-stream subscriber-write failures are recorded once per subscriber via this
   * sink with a redacted, correlation-preserving summary. Without a sink the failure was still
   * closed cleanly but left no operator trail (KEIKO-0225).
   */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

interface RetainedEvent {
  readonly event: CodingWorkbenchRuntimeSseEvent;
  readonly bytes: number;
  critical: boolean;
}

interface ModelCallFailure {
  readonly failureCode: CodingWorkbenchTurnFailureCode;
  readonly providerUnavailable: boolean;
  readonly gatewayCut: boolean;
}

interface RunBuffer {
  nextSequence: number;
  /** The highest sequence that ever left the buffer, -1 for none. */
  evictedThrough: number;
  bytes: number;
  terminal: boolean;
  readonly events: RetainedEvent[];
  readonly subscribers: Set<CodingRuntimeEventHubSubscriber>;
}

const TERMINAL_STATES = new Set<CodingWorkbenchRuntimeStateName>([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export type CodingRuntimeAgentFacts = Pick<
  CodingWorkbenchRuntimeSnapshot,
  "refusedProjectAgents" | "replacedAgentModels"
>;

/**
 * A bounded, per-run SSE replay/fan-out primitive. It intentionally accepts only the public
 * content-free projection; cursor, sequence and timestamp are created here and never trusted from
 * an adapter or process stream.
 */
export class CodingRuntimeEventHub {
  private readonly runs = new Map<string, RunBuffer>();
  // One closed code per run with a failed model call on record, with whether the provider could not
  // serve that call (a retryable status, a rate limit, an open breaker); bounded like `runs` by the
  // durable snapshot ledger's retention through `deleteRuns`.
  private readonly modelCallFailures = new Map<string, ModelCallFailure>();
  // The once-per-run facts about the project's agents: names in closed alphabets, never file text.
  // Kept apart from the replay, which a run's end clears, so that a page loaded again still tells
  // the person (#4974); bounded like `modelCallFailures`.
  private readonly agentFacts = new Map<string, CodingRuntimeAgentFacts>();
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxSubscribers: number;
  private readonly now: () => Date;
  private readonly diagnostics: ServerDiagnosticSink | undefined;

  constructor(options: CodingRuntimeEventHubOptions = {}) {
    this.maxEvents = positiveInteger(options.maxEvents, CODING_RUNTIME_EVENT_HUB_MAX_EVENTS);
    this.maxBytes = positiveInteger(options.maxBytes, CODING_RUNTIME_EVENT_HUB_MAX_BYTES);
    this.maxSubscribers = positiveInteger(
      options.maxSubscribers,
      CODING_RUNTIME_EVENT_HUB_MAX_SUBSCRIBERS,
    );
    this.now = options.now ?? ((): Date => new Date());
    this.diagnostics = options.diagnostics;
  }

  publish(input: CodingRuntimeEventHubInput): CodingRuntimeEventHubPublishResult {
    if (!isExactInput(input) || !validNativeRetryInput(input))
      return { ok: false, reason: "invalid-event" };
    const run = this.runs.get(input.runId) ?? this.newRun(input.runId);
    if (run.nextSequence >= Number.MAX_SAFE_INTEGER)
      return { ok: false, reason: "sequence-exhausted" };

    const sequence = run.nextSequence;
    const event = Object.freeze({
      ...input,
      ...ownedVerificationSummary(input),
      ...ownedNativeRetry(input),
      cursor: `${input.runId}:${String(sequence)}`,
      sequence,
      occurredAt: this.now().toISOString(),
    }) as CodingWorkbenchRuntimeSseEvent;
    if (!validateCodingWorkbenchRuntimeSseEvent(event).ok)
      return { ok: false, reason: "invalid-event" };
    this.rememberAgentFacts(event);
    const retained: RetainedEvent = {
      event,
      bytes: Buffer.byteLength(JSON.stringify(event), "utf8"),
      critical: isCritical(event),
    };

    // A terminal projection must not retain any potentially content-bearing live stream.
    if (isContainment(event)) this.removeLossy(run);
    if (isTurnFailure(event)) this.demotePriorTurnFailures(run);
    if (!this.makeCapacity(run, retained)) return { ok: false, reason: "capacity-pressure" };

    run.nextSequence += 1;
    run.events.push(retained);
    run.bytes += retained.bytes;
    run.terminal = isTerminal(event);
    this.fanOut(run, event);
    if (run.terminal) this.closeSubscribers(run);
    return { ok: true, event };
  }

  /**
   * Reports each content-free gateway failure, including retries at the same task revision. The
   * cause is also kept as the run's last model-call failure (F9, #3873), apart from the bounded
   * replay, so the run's settlement can name what ended its turn even after the frame was demoted,
   * evicted, or refused for capacity. `providerUnavailable` is the gateway's own fact that the
   * provider could not serve the call, which `provider-failed` alone does not say; it never reaches
   * the public frame.
   */
  publishTurnFailure(
    runId: string,
    state: CodingWorkbenchRuntimeStateName,
    revision: number,
    failureCode: CodingWorkbenchTurnFailureCode,
    evidence: { readonly providerUnavailable?: boolean; readonly gatewayCut?: boolean } = {},
  ): CodingRuntimeEventHubPublishResult | { readonly ok: false; readonly reason: "terminal-run" } {
    const run = this.runs.get(runId);
    if (run?.terminal === true) return { ok: false, reason: "terminal-run" };
    if (SAFE_ID.test(runId)) {
      this.modelCallFailures.set(runId, {
        failureCode,
        providerUnavailable: evidence.providerUnavailable === true,
        gatewayCut: evidence.gatewayCut === true,
      });
    }
    return this.publish({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      kind: "runtime-event",
      runId,
      state,
      revision,
      eventKind: "failure-redacted",
      failureCode,
    });
  }

  /**
   * Reports a content-free fact about the model gateway under the run's turn (#3873 review): it is
   * retrying an unavailable provider, got an answer again after doing so, or stopped retrying a call
   * the run cancelled. Ordinary, evictable frames — never critical, and never the run's last
   * model-call failure: a retry is no failure, and a turn that does fail is named by
   * `publishTurnFailure`, whose frame follows these.
   */
  publishModelGatewayFact(
    runId: string,
    state: CodingWorkbenchRuntimeStateName,
    revision: number,
    eventKind: CodingWorkbenchGatewayEventKind,
  ): CodingRuntimeEventHubPublishResult | { readonly ok: false; readonly reason: "terminal-run" } {
    if (this.runs.get(runId)?.terminal === true) return { ok: false, reason: "terminal-run" };
    return this.publish({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      kind: "runtime-event",
      runId,
      state,
      revision,
      eventKind,
    });
  }

  /**
   * Whether the newest frame the run's replay retains is the `model-gateway-retrying` fact, which is
   * what the Workbench reads as "the gateway is being retried": it names that phase only while no
   * later frame of the run exists. Any later frame — a pause, a mode change, a tool event, a failed
   * turn, the answer — ends the phase on the client, so a publisher that is still retrying asks this
   * before it publishes the fact again.
   */
  modelGatewayRetrying(runId: string): boolean {
    const newest = this.runs.get(runId)?.events.at(-1)?.event;
    return newest?.kind === "runtime-event" && newest.eventKind === "model-gateway-retrying";
  }

  /**
   * A model call of the run was answered: an earlier failure was recovered from and no longer
   * describes how the run's turn ends.
   */
  noteModelCallAnswered(runId: string): void {
    this.modelCallFailures.delete(runId);
  }

  /** The cause of the run's most recent failed model call that no later answered call superseded. */
  lastModelCallFailure(runId: string): CodingWorkbenchTurnFailureCode | undefined {
    return this.modelCallFailures.get(runId)?.failureCode;
  }

  /**
   * Whether the gateway found that the provider could not serve the run's most recent failed model
   * call (a retryable status, a rate limit, an open breaker), which no later answered call
   * superseded. `provider-failed` names that and a rejection alike; this tells them apart.
   */
  lastModelCallProviderUnavailable(runId: string): boolean {
    return this.modelCallFailures.get(runId)?.providerUnavailable === true;
  }

  /**
   * Whether the gateway itself ended the run's most recent failed model call at its output bound,
   * which no later answered call superseded. A provider's own output exhaustion reports false.
   */
  lastModelCallGatewayCut(runId: string): boolean {
    return this.modelCallFailures.get(runId)?.gatewayCut === true;
  }

  /** What the run told once about the project's agents; it outlives the replay, not the run's row. */
  agentFactsOf(runId: string): CodingRuntimeAgentFacts {
    return this.agentFacts.get(runId) ?? {};
  }

  replay(runId: string, lastEventId?: string): CodingRuntimeEventHubReplay {
    const run = this.runs.get(runId);
    if (lastEventId === undefined || lastEventId === "") {
      return { ok: true, events: run?.events.map(({ event }) => event) ?? [] };
    }
    const cursor = validateReplayCursor(runId, run, lastEventId);
    if ("reason" in cursor) return reset(cursor.reason);
    const { parsed, run: retainedRun } = cursor;
    const earliest = retainedRun.events[0]?.event.sequence;
    // Resume is valid only from a retained event. Treating a gap as replayable risks silently
    // claiming continuity after a lossy eviction, even when all currently retained events follow it.
    // A frame kept at the front (a critical one, a once-per-run fact) does not close the gap behind it.
    if (parsed.sequence < retainedRun.evictedThrough) return reset("cursor-evicted");
    if (earliest !== undefined && parsed.sequence < earliest) return reset("cursor-evicted");
    return {
      ok: true,
      events: retainedRun.events
        .filter(({ event }) => event.sequence > parsed.sequence)
        .map(({ event }) => event),
    };
  }

  subscribe(
    runId: string,
    lastEventId: string | undefined,
    subscriber: CodingRuntimeEventHubSubscriber,
  ): CodingRuntimeEventHubSubscribeResult {
    const replay = this.replay(runId, lastEventId);
    if (!replay.ok) return replay;
    const run = this.runs.get(runId) ?? this.newRun(runId);
    if (run.subscribers.size >= this.maxSubscribers) return reset("subscriber-capacity");
    for (const event of replay.events) {
      if (!write(subscriber, event, runId, this.diagnostics))
        return { ok: true, detach: () => undefined };
    }
    if (run.terminal) {
      close(subscriber);
      return { ok: true, detach: () => undefined };
    }
    run.subscribers.add(subscriber);
    return { ok: true, detach: () => run.subscribers.delete(subscriber) };
  }

  /** Retention coupling: delete only ids selected by the durable snapshot ledger. */
  deleteRuns(runIds: readonly string[]): void {
    for (const runId of runIds) {
      this.modelCallFailures.delete(runId);
      this.agentFacts.delete(runId);
      const run = this.runs.get(runId);
      if (run === undefined) continue;
      this.closeSubscribers(run);
      this.runs.delete(runId);
    }
  }

  private rememberAgentFacts(event: CodingWorkbenchRuntimeSseEvent): void {
    if (event.kind !== "runtime-event") return;
    const { runId, refusedProjectAgents, replacedAgentModels } = event;
    if (refusedProjectAgents === undefined && replacedAgentModels === undefined) return;
    this.agentFacts.set(runId, {
      ...this.agentFacts.get(runId),
      ...(refusedProjectAgents === undefined ? {} : { refusedProjectAgents }),
      ...(replacedAgentModels === undefined ? {} : { replacedAgentModels }),
    });
  }

  private newRun(runId: string): RunBuffer {
    const run: RunBuffer = {
      nextSequence: 0,
      evictedThrough: -1,
      bytes: 0,
      terminal: false,
      events: [],
      subscribers: new Set(),
    };
    this.runs.set(runId, run);
    return run;
  }

  private makeCapacity(run: RunBuffer, incoming: RetainedEvent): boolean {
    if (incoming.bytes > this.maxBytes) return false;
    // Keep one bounded slot (and equivalent byte headroom) for the terminal/recovery fact. If a
    // nonterminal critical burst consumes that reserve, fail admission so the orchestrator can move
    // the run to recovery-required; the terminal containment fact itself is never dropped.
    //
    // The `incoming.bytes * 2` headroom is an exact reservation only when every retained critical
    // event is comparably sized to `incoming` — true today because every field of
    // CodingRuntimeEventHubInput is a small fixed-width primitive or bounded string enum (KEIKO-0796).
    // If that type ever gains a variable-length field, this heuristic must be re-derived against a
    // fixed worst-case per-event byte constant instead of assuming the incoming event's own size
    // stands in for every other critical event already retained.
    if (
      incoming.critical &&
      !isContainment(incoming.event) &&
      (run.events.filter(({ critical }) => critical).length >= this.maxEvents - 1 ||
        run.events
          .filter(({ critical }) => critical)
          .reduce((total, retained) => total + retained.bytes, 0) +
          incoming.bytes * 2 >
          this.maxBytes)
    )
      return false;
    while (run.events.length >= this.maxEvents || run.bytes + incoming.bytes > this.maxBytes) {
      if (!evictOne(run, incoming)) return false;
    }
    return true;
  }

  private removeLossy(run: RunBuffer): void {
    for (let index = run.events.length - 1; index >= 0; index -= 1) {
      const retained = run.events[index];
      if (retained !== undefined && !retained.critical) {
        run.events.splice(index, 1);
        noteRemoved(run, retained);
      }
    }
  }

  private demotePriorTurnFailures(run: RunBuffer): void {
    for (const retained of run.events) {
      if (isTurnFailure(retained.event)) retained.critical = false;
    }
  }

  private fanOut(run: RunBuffer, event: CodingWorkbenchRuntimeSseEvent): void {
    for (const subscriber of run.subscribers) {
      if (!write(subscriber, event, event.runId, this.diagnostics))
        run.subscribers.delete(subscriber);
    }
  }

  private closeSubscribers(run: RunBuffer): void {
    for (const subscriber of run.subscribers) close(subscriber);
    run.subscribers.clear();
  }
}

function evictOne(run: RunBuffer, incoming: RetainedEvent): boolean {
  const index = evictionIndex(run, incoming);
  const removed = index < 0 ? undefined : run.events.splice(index, 1)[0];
  if (removed === undefined) return false;
  noteRemoved(run, removed);
  return true;
}

function noteRemoved(run: RunBuffer, removed: RetainedEvent): void {
  run.bytes -= removed.bytes;
  run.evictedThrough = Math.max(run.evictedThrough, removed.event.sequence);
}

// A terminal frame always fits: once no ordinary frame is left to evict, it displaces the oldest
// retained non-terminal frame, so a subscriber that reconnects still learns how the run ended.
function evictionIndex(run: RunBuffer, incoming: RetainedEvent): number {
  const ordinary = run.events.findIndex(
    ({ critical, event }) => !critical && !isOncePerRunFact(event),
  );
  if (ordinary >= 0) return ordinary;
  const lossy = run.events.findIndex(({ critical }) => !critical);
  if (lossy >= 0 || !isTerminal(incoming.event)) return lossy;
  return run.events.findIndex(({ event }) => !isTerminal(event));
}

// Told once per run: ordinary frames leave before them, so a reload in a long run still finds them.
// They are not critical: they never cost a run its capacity, and a terminal projection drops them like
// every other frame that carries repository text. The snapshot tells them after that (`agentFactsOf`).
function isOncePerRunFact(event: CodingWorkbenchRuntimeSseEvent): boolean {
  return (
    event.kind === "runtime-event" &&
    (event.eventKind === "native-project-agents-refused" ||
      event.eventKind === "native-agent-models-refused")
  );
}

function validateReplayCursor(
  runId: string,
  run: RunBuffer | undefined,
  lastEventId: string,
):
  | {
      readonly parsed: { readonly runId: string; readonly sequence: number };
      readonly run: RunBuffer;
    }
  | { readonly reason: CodingRuntimeEventHubResetReason } {
  const parsed = parseCursor(lastEventId);
  if (parsed === undefined) return { reason: "cursor-malformed" };
  if (parsed.runId !== runId) return { reason: "cursor-foreign" };
  if (run === undefined || parsed.sequence >= run.nextSequence) return { reason: "cursor-future" };
  return { parsed, run };
}

function isCritical(event: CodingWorkbenchRuntimeSseEvent): boolean {
  return (
    isTerminal(event) ||
    event.state === "awaiting-approval" ||
    event.state === "recovery-required" ||
    event.failureCode === "revoked" ||
    (event.kind === "runtime-event" &&
      (event.eventKind === "permission-requested" || event.eventKind === "failure-redacted"))
  );
}

function isTurnFailure(event: CodingWorkbenchRuntimeSseEvent): boolean {
  return event.kind === "runtime-event" && event.eventKind === "failure-redacted";
}

function isTerminal(event: CodingWorkbenchRuntimeSseEvent): boolean {
  return (
    TERMINAL_STATES.has(event.state) ||
    (event.kind === "runtime-event" && event.eventKind === "runtime-stopped")
  );
}

function isContainment(event: CodingWorkbenchRuntimeSseEvent): boolean {
  return isTerminal(event) || event.state === "recovery-required";
}

// Own nested verifier facts before validation and publication. Caller or subscriber mutation
// must not change a retained frame, its validated body-free shape, or its byte reservation.
function ownedVerificationSummary(
  input: CodingRuntimeEventHubInput,
): Pick<Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>, "verificationSummary"> {
  if (input.kind !== "runtime-event" || input.verificationSummary === undefined) return {};
  return { verificationSummary: Object.freeze({ ...input.verificationSummary }) };
}

function validNativeRetryInput(input: CodingRuntimeEventHubInput): boolean {
  return (
    input.kind !== "runtime-event" ||
    input.nativeRetry === undefined ||
    input.nativeRetry === null ||
    isCodingWorkbenchNativeRetry(input.nativeRetry)
  );
}

function ownedNativeRetry(
  input: CodingRuntimeEventHubInput,
): Pick<Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>, "nativeRetry"> {
  if (input.kind !== "runtime-event" || input.nativeRetry === undefined) return {};
  return {
    nativeRetry: input.nativeRetry === null ? null : Object.freeze({ ...input.nativeRetry }),
  };
}

function isExactInput(value: unknown): value is CodingRuntimeEventHubInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(value).sort(compareCodeUnits);
  const required =
    record.kind === "runtime-event"
      ? ["eventKind", "kind", "revision", "runId", "schemaVersion", "state"]
      : ["kind", "revision", "runId", "schemaVersion", "state"];
  const allowed =
    record.kind === "runtime-event"
      ? [
          "auxiliaryOutcome",
          "contentTrust",
          "verificationSummary",
          "nativeRetry",
          "activeSubagentCount",
          "startingMcpServerCount",
          "refusedAgentModelCount",
          "refusedProjectAgents",
          "replacedAgentModels",
          "eventKind",
          "failureCode",
          "kind",
          "revision",
          "runId",
          "schemaVersion",
          "state",
        ]
      : ["failureCode", "verificationGap", "kind", "revision", "runId", "schemaVersion", "state"];
  return keys.every((key) => allowed.includes(key)) && required.every((key) => keys.includes(key));
}

function parseCursor(
  value: string,
): { readonly runId: string; readonly sequence: number } | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) return undefined;
  const delimiter = value.lastIndexOf(":");
  if (delimiter <= 0) return undefined;
  const runId = value.slice(0, delimiter);
  const sequenceText = value.slice(delimiter + 1);
  if (!SAFE_ID.test(runId)) return undefined;
  if (!/^(?:0|[1-9]\d*)$/u.test(sequenceText)) return undefined;
  const sequence = Number(sequenceText);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? { runId, sequence } : undefined;
}

function reset(
  reason: CodingRuntimeEventHubResetReason,
): CodingRuntimeEventHubReplay & CodingRuntimeEventHubSubscribeResult {
  return { ok: false, reason, snapshotNeeded: true };
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function write(
  subscriber: CodingRuntimeEventHubSubscriber,
  event: CodingWorkbenchRuntimeSseEvent,
  runId: string,
  diagnostics: ServerDiagnosticSink | undefined,
): boolean {
  try {
    const accepted = subscriber.write(event);
    if (accepted === false) {
      // A subscriber that returns `false` from write() is signalling backpressure exhaustion.
      // Emit a redacted operator record so the failure is diagnosable — previously it was
      // silently swallowed and closed. KEIKO-0225.
      recordSseFailure(diagnostics, runId, "sse-backpressure", "Error");
      close(subscriber);
    }
    return accepted !== false;
  } catch (error) {
    // A throwing subscriber write means the wire is gone (client hung up, socket broken).
    // Same treatment: record one line and close the subscriber. `contentFreeErrorClass` is the
    // shared, prototype-safe classifier (protects against shadowed/throwing `constructor`).
    recordSseFailure(
      diagnostics,
      runId,
      "sse-subscriber-write-failed",
      contentFreeErrorClass(error),
    );
    close(subscriber);
    return false;
  }
}

function recordSseFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  message: ServerDiagnosticSummary,
  errorClass: string,
): void {
  if (diagnostics === undefined) return;
  try {
    diagnostics.record({
      correlationId: runId,
      timestamp: new Date().toISOString(),
      operation: "coding-runtime.sse-fanout",
      source: "coding-runtime-event-hub.write",
      errorClass,
      message,
    });
  } catch {
    // Diagnostic sink misbehaviour must not corrupt fan-out.
  }
}

function close(subscriber: CodingRuntimeEventHubSubscriber): void {
  try {
    subscriber.close();
  } catch {
    // A broken connection is already detached; cleanup must not break fan-out.
  }
}
