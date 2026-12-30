// The one owner of Ask Human requests (ADR-0188). It validates a call, applies the per-run rules
// (one open request, repeat, limit, stop asking, run end), stores every request before it is shown,
// and lets at most one caller resume a settled request. It holds no state between calls: every
// decision reads the store, so an owner in another process over the same store behaves the same.

import { randomUUID } from "node:crypto";
import type { ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanAsker,
  type AskHumanAnswer,
  type AskHumanCallResult,
  type AskHumanMaterial,
  type AskHumanRequestInput,
  type AskHumanRespondOutcome,
  type AskHumanResponseRefusal,
  type AskHumanResult,
  type AskHumanResumption,
  type AskHumanSurface,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  AskHumanContentionError,
  AskHumanUnavailableError,
  type AskHumanUnavailableKind,
} from "./errors.js";
import {
  recordAskHumanFailure,
  recordAskHumanRequest,
  type AskHumanLogScope,
  type AskHumanLoggedRefusal,
} from "./log.js";
import type {
  AskHumanClock,
  AskHumanIds,
  AskHumanLogSink,
  AskHumanRequestRecord,
  AskHumanRunKey,
  AskHumanRunRecord,
  AskHumanSettlement,
  AskHumanStore,
  AskHumanWithdrawReason,
  HumanChannel,
  MaterialSink,
} from "./ports.js";
import { askHumanRepeatDigest } from "./repeat-digest.js";
import {
  draftAfterRefusal,
  floorAnswer,
  flooredText,
  parseAskHumanResponse,
  type AskHumanAnswerDraft,
  type AskHumanMaterialBounds,
  type FloorSettings,
} from "./response.js";
import {
  budgetExhaustedResult,
  refusedResult,
  runEndedResult,
  SETTLEMENT_PHASES,
  settledResult,
  stoppedAskingResult,
  unknownRequestResult,
} from "./results.js";
import { codePointCount, displayAsker, validateAskHumanInput } from "./validation.js";
import { presentedRequest, settlementDetails } from "./records.js";

/** Who asks: one run of one surface, and the correlation of the asking turn or call. */
export interface AskHumanCallContext extends AskHumanRunKey {
  readonly correlationId: string;
  readonly parentCorrelationId?: string;
  /** Raw labels for the card (for example MCP `clientInfo`); invalid labels are left off. */
  readonly asker?: unknown;
}

/** Addresses one request from a channel or a later run. The surface must match the request's. */
export interface AskHumanRequestTarget {
  readonly surface: AskHumanSurface;
  readonly requestId: string;
  readonly correlationId: string;
}

/**
 * Bounds a composition may raise, never lower below the defaults of `ASK_HUMAN_LIMITS` (owner
 * decision "no work-ending limits"): a lower value is refused with a `RangeError`.
 */
export interface AskHumanOwnerLimits {
  /** Requests per run; default 20. A runaway-loop guard, raised for ordinary work, never lowered. */
  readonly requestsPerRun?: number;
  readonly materialMaxItems?: number;
  readonly materialMaxBytes?: number;
  readonly answerMaxBytes?: number;
}

export interface AskHumanOwnerOptions {
  readonly store: AskHumanStore;
  readonly channel: HumanChannel;
  readonly log: AskHumanLogSink;
  readonly materialSink?: MaterialSink;
  readonly clock?: AskHumanClock;
  readonly ids?: AskHumanIds;
  readonly limits?: AskHumanOwnerLimits;
  /** Default `preserve`: a person's text and material lose exactly the credential floor. */
  readonly contentPolicy?: ContentRedactionPolicy;
  /** Configured secret literals the floor also removes. */
  readonly secrets?: readonly string[];
  /** Optional format-aware reduction for credentials owned by the composition. */
  readonly redactTransportProof?: (text: string) => string;
  /** Rechecks a revocable admission before using the result of a response lookup. */
  readonly responseAuthorityCurrent?: (() => boolean) | undefined;
  /** Checks the composition's existing result bounds after the credential floor. */
  readonly canDeliverAnswer?: (
    target: Pick<AskHumanRequestRecord, "requestId" | "surface" | "kind">,
    answer: AskHumanAnswer,
  ) => boolean;
}

export interface AskHumanRecovery {
  readonly presented: number;
  readonly failed: number;
}

export interface AskHumanOwner {
  readonly ask: (context: AskHumanCallContext, rawInput: unknown) => Promise<AskHumanCallResult>;
  readonly respond: (
    target: AskHumanRequestTarget,
    rawResponse: unknown,
  ) => Promise<AskHumanRespondOutcome>;
  /** Transient redisplay for a human channel that has authenticated the response. */
  readonly retryDraft: (rawResponse: unknown) => AskHumanAnswerDraft;
  readonly resume: (target: AskHumanRequestTarget) => Promise<AskHumanResumption>;
  readonly stopAsking: (context: AskHumanCallContext) => Promise<void>;
  readonly endRun: (context: AskHumanCallContext) => Promise<void>;
  readonly interruptRequest: (context: AskHumanCallContext, requestId: string) => Promise<void>;
  readonly recover: (scope: {
    readonly surface: AskHumanSurface;
    readonly correlationId: string;
  }) => Promise<AskHumanRecovery>;
}

type OwnerStore = AskHumanStore & Required<Pick<AskHumanStore, "commitAuthorized">>;

interface Deps {
  readonly store: OwnerStore;
  readonly channel: HumanChannel;
  readonly log: AskHumanLogSink;
  readonly materialSink: MaterialSink | undefined;
  readonly clock: AskHumanClock;
  readonly ids: AskHumanIds;
  readonly requestsPerRun: number;
  readonly bounds: AskHumanMaterialBounds;
  readonly floor: FloorSettings;
  readonly responseAuthorityCurrent: (() => boolean) | undefined;
  readonly canDeliverAnswer: AskHumanOwnerOptions["canDeliverAnswer"];
}

const RETRY_LIMIT = 32;
const CONFLICT = Symbol("conflict");
type Attempt<T> = T | typeof CONFLICT;

const DEFAULT_IDS: AskHumanIds = { requestId: randomUUID, materialId: randomUUID };
const DEFAULT_CLOCK: AskHumanClock = { now: Date.now };

/** Production limits start at the defaults; only the test seam may go below them. */
type LimitFloor = "default" | "one";

function limitValue(
  value: number | undefined,
  fallback: number,
  name: string,
  floor: LimitFloor,
): number {
  if (value === undefined) return fallback;
  const minimum = floor === "default" ? fallback : 1;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(
      `The Ask Human limit ${name} must be an integer of at least ${String(minimum)}.`,
    );
  }
  return value;
}

function depsOf(options: AskHumanOwnerOptions, floor: LimitFloor): Deps {
  const limits = options.limits ?? {};
  const positiveLimit = (value: number | undefined, fallback: number, name: string): number =>
    limitValue(value, fallback, name, floor);
  return {
    store: classifiedStore(options.store),
    channel: options.channel,
    log: options.log,
    materialSink: options.materialSink,
    responseAuthorityCurrent: options.responseAuthorityCurrent,
    canDeliverAnswer: options.canDeliverAnswer,
    clock: options.clock ?? DEFAULT_CLOCK,
    ids: options.ids ?? DEFAULT_IDS,
    requestsPerRun: positiveLimit(
      limits.requestsPerRun,
      ASK_HUMAN_LIMITS.defaultRequestsPerRun,
      "requestsPerRun",
    ),
    bounds: {
      materialMaxItems: positiveLimit(
        limits.materialMaxItems,
        ASK_HUMAN_LIMITS.materialMaxItems,
        "materialMaxItems",
      ),
      materialMaxBytes: positiveLimit(
        limits.materialMaxBytes,
        ASK_HUMAN_LIMITS.materialMaxBytes,
        "materialMaxBytes",
      ),
      answerMaxBytes: positiveLimit(
        limits.answerMaxBytes,
        ASK_HUMAN_LIMITS.answerMaxBytes,
        "answerMaxBytes",
      ),
      materialTitleMaxChars: ASK_HUMAN_LIMITS.materialTitleMaxChars,
    },
    floor: {
      contentPolicy: options.contentPolicy ?? "preserve",
      secrets: options.secrets ?? [],
      redactTransportProof: options.redactTransportProof,
    },
  };
}

async function retrying<T>(attempt: () => Promise<Attempt<T>>): Promise<T> {
  for (let tries = 0; tries < RETRY_LIMIT; tries += 1) {
    const outcome = await attempt();
    if (outcome !== CONFLICT) return outcome;
  }
  throw new AskHumanContentionError();
}

/** A failed store call, tagged with what it was, so the log names the failing operation. */
class AskHumanStoreFailure extends Error {
  readonly operation: "read" | "write";

  constructor(operation: "read" | "write", cause: unknown) {
    super(`An Ask Human store ${operation} failed.`, { cause });
    this.name = "AskHumanStoreFailure";
    this.operation = operation;
  }
}

async function storeCall<T>(operation: "read" | "write", call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error: unknown) {
    throw new AskHumanStoreFailure(operation, error);
  }
}

function classifiedStore(store: AskHumanStore): OwnerStore {
  return {
    readRun: (key) => storeCall("read", () => store.readRun(key)),
    readRequest: (requestId) => storeCall("read", () => store.readRequest(requestId)),
    findSettled: (key, digest) => storeCall("read", () => store.findSettled(key, digest)),
    listOpen: (surface) => storeCall("read", () => store.listOpen(surface)),
    commit: (change) => storeCall("write", () => store.commit(change)),
    commitAuthorized: (change) =>
      storeCall("write", () => store.commitAuthorized?.(change) ?? store.commit(change)),
  };
}

/** The error a store failure stands for: the store's own, never the tag. */
function failureCause(error: unknown): unknown {
  return error instanceof AskHumanStoreFailure ? error.cause : error;
}

function storeFailureKind(error: unknown): "store-read" | "store-write" {
  return error instanceof AskHumanStoreFailure && error.operation === "read"
    ? "store-read"
    : "store-write";
}

/**
 * A failure of the call is logged once: contention as `store-contention` (the typed contention
 * error reaches the caller), a failed read as `store-read`, a failed commit or any other unexpected
 * failure inside the call (a throwing clock, id source or floor) as `store-write`, and every failure
 * while resuming as `resume`; the latter three surface as the typed unavailable error.
 */
async function guarded<T>(
  deps: Deps,
  scopeOrReader: AskHumanLogScope | (() => AskHumanLogScope),
  path: "call" | "resume",
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    if (error instanceof AskHumanUnavailableError) throw error;
    // A call that has matched its request logs the failure on that request's lines.
    const scope = typeof scopeOrReader === "function" ? scopeOrReader() : scopeOrReader;
    if (error instanceof AskHumanContentionError) {
      recordAskHumanFailure(deps.log, scope, "store-contention", error);
      throw error;
    }
    const kind: AskHumanUnavailableKind = path === "resume" ? "resume" : storeFailureKind(error);
    const cause = failureCause(error);
    recordAskHumanFailure(deps.log, scope, kind, cause);
    throw new AskHumanUnavailableError(kind, { cause });
  }
}

function runKey(key: AskHumanRunKey): AskHumanRunKey {
  return { surface: key.surface, runId: key.runId };
}

function freshRun(key: AskHumanRunKey): AskHumanRunRecord {
  return { ...runKey(key), revision: 0, state: "active", requestCount: 0 };
}

/** A fresh run (revision 0) must not exist yet when the commit lands. */
function runWrite(
  run: AskHumanRunRecord,
  next: AskHumanRunRecord,
): { readonly expectedRevision?: number; readonly next: AskHumanRunRecord } {
  return run.revision === 0 ? { next } : { expectedRevision: run.revision, next };
}

function withoutOpen(run: AskHumanRunRecord, requestId: string): AskHumanRunRecord {
  const { openRequestId, ...rest } = run;
  return openRequestId === undefined || openRequestId === requestId ? rest : run;
}

function callScope(
  context: AskHumanCallContext,
  details: Partial<AskHumanLogScope> = {},
): AskHumanLogScope {
  return {
    surface: context.surface,
    correlationId: context.correlationId,
    parentCorrelationId: context.parentCorrelationId,
    ...details,
  };
}

/** The call that writes a line: its own correlation and, when it has one, its parent's. */
interface LineCall {
  readonly correlationId: string;
  readonly parentCorrelationId?: string | undefined;
}

/**
 * The scope of a line about a stored request, written by `call`. A call with its own parent (an
 * ask or a run change inside a turn) keeps it, so the turn's lines stay together. A call without
 * one (respond, resume, recover) takes the asking call as parent, so the request's lines join.
 */
function recordScope(record: AskHumanRequestRecord, call: LineCall): AskHumanLogScope {
  const asking = call.correlationId === record.correlationId;
  return {
    surface: record.surface,
    correlationId: call.correlationId,
    parentCorrelationId: asking
      ? record.parentCorrelationId
      : (call.parentCorrelationId ?? record.correlationId),
    kind: record.kind,
    requestId: record.requestId,
  };
}

/** Why a settled request's cards go away, from how it was settled. */
function withdrawReasonOf(settlement: AskHumanSettlement): AskHumanWithdrawReason {
  if (settlement.outcome === "run_ended") return "run_ended";
  if (settlement.outcome === "declined" && settlement.reason === "stopped_asking") {
    return "stopped_asking";
  }
  return "settled";
}

async function withdrawRecord(
  deps: Deps,
  record: AskHumanRequestRecord,
  reason: AskHumanWithdrawReason,
  call: LineCall,
): Promise<void> {
  try {
    await deps.channel.withdraw(record.requestId, reason);
  } catch (error: unknown) {
    recordAskHumanFailure(deps.log, recordScope(record, call), "channel-withdraw", error);
  }
}

/** Reads the request again and takes its card away when it was settled meanwhile. */
async function withdrawIfSettled(
  deps: Deps,
  record: AskHumanRequestRecord,
  call: LineCall,
): Promise<void> {
  const current = await deps.store.readRequest(record.requestId);
  if (current?.settlement !== undefined) {
    await withdrawRecord(deps, current, withdrawReasonOf(current.settlement), call);
  }
}

async function withdrawAfterPresentationFailure(
  deps: Deps,
  record: AskHumanRequestRecord,
  call: LineCall,
): Promise<void> {
  try {
    await withdrawIfSettled(deps, record, call);
  } catch (error: unknown) {
    recordAskHumanFailure(
      deps.log,
      recordScope(record, call),
      storeFailureKind(error),
      failureCause(error),
    );
  }
}

/** Marks a pending request as shown; false when it changed since it was read. */
async function markShown(
  deps: Deps,
  record: AskHumanRequestRecord,
  call: LineCall,
): Promise<boolean> {
  try {
    const outcome = await deps.store.commit({
      requests: [
        {
          expectedRevision: record.revision,
          next: { ...record, revision: record.revision + 1, presentation: "shown" },
        },
      ],
    });
    return outcome === "committed";
  } catch (error: unknown) {
    // The request may have been settled while `present` ran: its late card still goes away. A
    // failing read here is logged on its own; the caller logs the failed commit.
    await withdrawAfterPresentationFailure(deps, record, call);
    throw error;
  }
}

/**
 * Records that a request is shown. When the request changed after it was read, or was shown before,
 * it is read again: a card that a late `present` showed for a request settled meanwhile goes away,
 * also when the commit that marks it as shown fails.
 */
async function confirmShown(
  deps: Deps,
  record: AskHumanRequestRecord,
  call: LineCall,
): Promise<void> {
  if (record.presentation === "pending" && (await markShown(deps, record, call))) return;
  await withdrawIfSettled(deps, record, call);
}

/** Shows a stored request; a failure is logged and retried on the next `ask`, `resume` or `recover`. */
async function presentRecord(
  deps: Deps,
  record: AskHumanRequestRecord,
  call: LineCall,
): Promise<boolean> {
  const scope = recordScope(record, call);
  try {
    await deps.channel.present(presentedRequest(record));
  } catch (error: unknown) {
    recordAskHumanFailure(deps.log, scope, "channel-present", error);
    await withdrawAfterPresentationFailure(deps, record, call);
    return false;
  }
  try {
    await confirmShown(deps, record, call);
  } catch (error: unknown) {
    // The person already sees the request; the next ask or recover shows it again, idempotently.
    recordAskHumanFailure(deps.log, scope, storeFailureKind(error), failureCause(error));
  }
  return true;
}

/** Shows the run's open request again when no channel has accepted it yet. */
async function reshowOpen(deps: Deps, run: AskHumanRunRecord, call: LineCall): Promise<void> {
  if (run.state !== "active" || run.openRequestId === undefined) return;
  const open = await deps.store.readRequest(run.openRequestId);
  if (open?.presentation === "pending" && open.settlement === undefined) {
    await presentRecord(deps, open, call);
  }
}

function duplicateResult(
  deps: Deps,
  context: AskHumanCallContext,
  openRequestId: string,
  input: AskHumanRequestInput,
): AskHumanResult {
  // The line describes this call, which never became a request: its kind, no request id.
  recordAskHumanRequest(deps.log, callScope(context, { kind: input.kind }), "duplicate", {
    openCount: 1,
  });
  return { status: "duplicate", openRequestId };
}

/**
 * A repeated question gets the earlier result: a repeat always answers its own call. It also claims
 * the request with the same compare-and-set as `resume`, so at most one `resume` gets
 * `resumed: true`: none once the repeat has claimed the request.
 */
async function repeatResult(
  deps: Deps,
  scope: AskHumanLogScope,
  earlier: AskHumanRequestRecord & { readonly settlement: AskHumanSettlement },
  digest: string,
): Promise<Attempt<AskHumanResult>> {
  const { settlement } = earlier;
  if (!earlier.resumeClaimed) {
    const outcome = await deps.store.commitAuthorized({
      requests: [
        {
          expectedRevision: earlier.revision,
          next: { ...earlier, revision: earlier.revision + 1, resumeClaimed: true },
        },
      ],
    });
    if (outcome === "conflict") return CONFLICT;
    if (outcome === "authority_lost") {
      recordAskHumanRequest(deps.log, scope, "resume-refused", { refusal: outcome });
      return runEndedResult(earlier.requestId);
    }
  }
  // About a request another call asked: the line joins that request's lines.
  recordAskHumanRequest(deps.log, scope, SETTLEMENT_PHASES[settlement.outcome], {
    requestDigest: digest,
    repeat: true,
  });
  return settledResult(earlier, settlement, true);
}

/** The rules that answer a call without a new request, in their fixed order. */
async function gateCall(
  deps: Deps,
  context: AskHumanCallContext,
  run: AskHumanRunRecord,
  input: AskHumanRequestInput,
  digest: string,
  matched: { scope: AskHumanLogScope },
): Promise<Attempt<AskHumanResult> | undefined> {
  const scope = callScope(context, { kind: input.kind });
  if (run.state === "ended") {
    recordAskHumanRequest(deps.log, scope, "run-ended", { requestCount: run.requestCount });
    return runEndedResult();
  }
  if (run.state === "stopped_asking") {
    recordAskHumanRequest(deps.log, scope, "declined", { requestCount: run.requestCount });
    return stoppedAskingResult();
  }
  const earlier = await deps.store.findSettled(runKey(context), digest);
  if (earlier !== undefined) matched.scope = recordScope(earlier, context);
  // A concurrent run change can both close this request and change which rule wins. Use the
  // settlement only when it was read under the same run revision as the rules above.
  const currentRun = (await deps.store.readRun(runKey(context))) ?? freshRun(context);
  if (currentRun.revision !== run.revision) return CONFLICT;
  const repeat = priorDecision(earlier);
  if (repeat !== undefined) return repeatResult(deps, matched.scope, repeat, digest);
  if (run.openRequestId !== undefined) {
    return duplicateResult(deps, context, run.openRequestId, input);
  }
  if (run.requestCount >= deps.requestsPerRun) {
    recordAskHumanRequest(deps.log, scope, "budget-exhausted", { requestCount: run.requestCount });
    return budgetExhaustedResult(deps.requestsPerRun);
  }
  return undefined;
}

function priorDecision(earlier: AskHumanRequestRecord | undefined):
  | (AskHumanRequestRecord & {
      readonly settlement: NonNullable<AskHumanRequestRecord["settlement"]>;
    })
  | undefined {
  const settlement = earlier?.settlement;
  // An interrupted turn never received a decision. A later turn of the still active run may ask.
  if (earlier === undefined || settlement === undefined || settlement.outcome === "run_ended")
    return undefined;
  return { ...earlier, settlement };
}

/** Model-written text is stored and shown only after the credential floor. */
function floored(deps: Deps, text: string): string {
  return flooredText(text, deps.floor);
}

/** Client and model labels are client-supplied text: the same floor as the request text. */
function flooredAsker(deps: Deps, raw: unknown): AskHumanAsker | undefined {
  const asker = displayAsker(raw);
  if (asker === undefined) return undefined;
  return {
    ...(asker.clientLabel === undefined ? {} : { clientLabel: floored(deps, asker.clientLabel) }),
    ...(asker.modelLabel === undefined ? {} : { modelLabel: floored(deps, asker.modelLabel) }),
  };
}

function newRecord(
  deps: Deps,
  context: AskHumanCallContext,
  input: AskHumanRequestInput,
  digest: string,
): AskHumanRequestRecord {
  const asker = flooredAsker(deps, context.asker);
  return {
    ...runKey(context),
    requestId: deps.ids.requestId(),
    revision: 1,
    kind: input.kind,
    question: floored(deps, input.question),
    why: floored(deps, input.why),
    ...(input.reference === undefined ? {} : { reference: floored(deps, input.reference) }),
    ...(asker === undefined ? {} : { asker }),
    repeatDigest: digest,
    createdAt: deps.clock.now(),
    correlationId: context.correlationId,
    ...(context.parentCorrelationId === undefined
      ? {}
      : { parentCorrelationId: context.parentCorrelationId }),
    presentation: "pending",
    resumeClaimed: false,
  };
}

async function openRequest(
  deps: Deps,
  context: AskHumanCallContext,
  run: AskHumanRunRecord,
  input: AskHumanRequestInput,
  digest: string,
): Promise<Attempt<AskHumanResult>> {
  const record = newRecord(deps, context, input, digest);
  const nextRun: AskHumanRunRecord = {
    ...run,
    revision: run.revision + 1,
    requestCount: run.requestCount + 1,
    openRequestId: record.requestId,
  };
  const outcome = await deps.store.commitAuthorized({
    run: runWrite(run, nextRun),
    requests: [{ next: record }],
  });
  if (outcome === "conflict") return CONFLICT;
  if (outcome === "authority_lost") {
    recordAskHumanRequest(deps.log, callScope(context), "refused", { refusal: outcome });
    return runEndedResult();
  }
  recordAskHumanRequest(deps.log, recordScope(record, context), "requested", {
    requestDigest: digest,
    questionChars: codePointCount(input.question),
    openCount: 1,
    requestCount: nextRun.requestCount,
  });
  await presentRecord(deps, record, context);
  return { status: "pending", requestId: record.requestId };
}

async function ask(
  deps: Deps,
  context: AskHumanCallContext,
  rawInput: unknown,
): Promise<AskHumanCallResult> {
  const validation = validateAskHumanInput(rawInput);
  if (!validation.ok) {
    recordAskHumanRequest(deps.log, callScope(context), "refused", {
      issueCount: validation.issues.length,
    });
    return refusedResult(validation.issues);
  }
  const { input } = validation;
  const digest = askHumanRepeatDigest(input);
  // An unshown open request is shown again once per call and request, not once per contended
  // retry; a request another call opened meanwhile still gets its turn.
  let reshownId: string | undefined;
  const matched = { scope: callScope(context, { kind: input.kind }) };
  return guarded(
    deps,
    () => matched.scope,
    "call",
    () =>
      retrying(async () => {
        // Each try starts from the call's own scope until it has read an earlier request.
        matched.scope = callScope(context, { kind: input.kind });
        const run = (await deps.store.readRun(runKey(context))) ?? freshRun(context);
        if (run.openRequestId !== reshownId) {
          reshownId = run.openRequestId;
          await reshowOpen(deps, run, context);
        }
        const gated = await gateCall(deps, context, run, input, digest, matched);
        return gated ?? openRequest(deps, context, run, input, digest);
      }),
  );
}

interface PreparedSettlement {
  readonly settlement: AskHumanSettlement;
  readonly stopAsking: boolean;
  readonly saveMaterial: boolean;
}

type Preparation =
  | { readonly ok: true; readonly value: PreparedSettlement }
  | { readonly ok: false; readonly reason: "invalid_response" | "material_rejected" };

function prepareSettlement(deps: Deps, record: AskHumanRequestRecord, raw: unknown): Preparation {
  const parsed = parseAskHumanResponse(raw, deps.bounds);
  if (!parsed.ok) return parsed;
  const settledAt = deps.clock.now();
  const { response } = parsed;
  if (response.action === "answer") {
    const suppliedAt = new Date(settledAt).toISOString();
    const answer = floorAnswer(response, suppliedAt, deps.floor, deps.ids);
    if (deps.canDeliverAnswer?.(record, answer) === false)
      return { ok: false, reason: "material_rejected" };
    return {
      ok: true,
      value: {
        settlement: { outcome: "answered", answer, settledAt },
        stopAsking: false,
        saveMaterial: response.saveMaterial,
      },
    };
  }
  const settlement: AskHumanSettlement =
    response.action === "dismiss"
      ? { outcome: "dismissed", settledAt }
      : {
          outcome: "declined",
          reason: response.action === "stop_asking" ? "stopped_asking" : "person_declined",
          settledAt,
        };
  return {
    ok: true,
    value: { settlement, stopAsking: response.action === "stop_asking", saveMaterial: false },
  };
}

function refusalOutcome(reason: AskHumanResponseRefusal): AskHumanRespondOutcome {
  return { accepted: false, reason };
}

/** Writes the material to the sink; false when it failed (logged) or no sink is bound. */
async function savedBySink(
  deps: Deps,
  record: AskHumanRequestRecord,
  material: readonly AskHumanMaterial[],
  scope: AskHumanLogScope,
): Promise<boolean> {
  if (deps.materialSink === undefined) return false;
  try {
    await deps.materialSink.save(material, { requestId: record.requestId, ...runKey(record) });
    return true;
  } catch (error: unknown) {
    recordAskHumanFailure(deps.log, scope, "material-sink", error);
    return false;
  }
}

async function saveMaterial(
  deps: Deps,
  record: AskHumanRequestRecord,
  prepared: PreparedSettlement,
  call: LineCall,
): Promise<void> {
  const { settlement } = prepared;
  if (!prepared.saveMaterial || settlement.outcome !== "answered") return;
  const { material } = settlement.answer;
  if (material.length === 0) return;
  // A composition without a sink saves nothing; the line still says so.
  const scope = recordScope(record, call);
  const saved = await savedBySink(deps, record, material, scope);
  recordAskHumanRequest(deps.log, scope, "saved-to-pod", {
    attachmentCount: material.length,
    savedToPod: saved,
  });
}

async function settleRecord(
  deps: Deps,
  record: AskHumanRequestRecord,
  prepared: PreparedSettlement,
  call: LineCall,
): Promise<Attempt<AskHumanRespondOutcome>> {
  const run = (await deps.store.readRun(runKey(record))) ?? freshRun(record);
  const nextRun: AskHumanRunRecord = {
    ...withoutOpen(run, record.requestId),
    revision: run.revision + 1,
    ...(prepared.stopAsking && run.state === "active" ? { state: "stopped_asking" as const } : {}),
  };
  const outcome = await deps.store.commitAuthorized({
    run: runWrite(run, nextRun),
    requests: [
      {
        expectedRevision: record.revision,
        next: { ...record, revision: record.revision + 1, settlement: prepared.settlement },
      },
    ],
  });
  if (outcome === "conflict") return CONFLICT;
  if (outcome === "authority_lost")
    return refusedResponse(deps, recordScope(record, call), outcome);
  recordAskHumanRequest(
    deps.log,
    recordScope(record, call),
    SETTLEMENT_PHASES[prepared.settlement.outcome],
    settlementDetails(record, prepared.settlement),
  );
  // The person may have answered from another process or window: every card of the request goes.
  await withdrawRecord(deps, record, withdrawReasonOf(prepared.settlement), call);
  await saveMaterial(deps, record, prepared, call);
  return { accepted: true };
}

function refusedResponse(
  deps: Deps,
  scope: AskHumanLogScope,
  refusal: AskHumanLoggedRefusal,
): AskHumanRespondOutcome {
  recordAskHumanRequest(deps.log, scope, "response-refused", { refusal });
  return refusalOutcome(refusal);
}

async function respond(
  deps: Deps,
  target: AskHumanRequestTarget,
  raw: unknown,
): Promise<AskHumanRespondOutcome> {
  let prepared: Preparation | undefined;
  // Only the target's correlation: a target carries no parent of its own.
  const call: LineCall = { correlationId: target.correlationId };
  const scope = { surface: target.surface, correlationId: target.correlationId };
  let failureScope: AskHumanLogScope = scope;
  return guarded(
    deps,
    () => failureScope,
    "call",
    () =>
      retrying(async () => {
        const record = await deps.store.readRequest(target.requestId);
        if (deps.responseAuthorityCurrent?.() === false)
          return refusedResponse(deps, scope, "authority_lost");
        // An unknown id is never logged: it is caller-chosen text, not a request of this store.
        if (record?.surface !== target.surface)
          return refusedResponse(deps, scope, "unknown_request");
        const lineScope = recordScope(record, call);
        failureScope = lineScope;
        if (record.settlement !== undefined) {
          // A card used after its request settled is stale: a withdraw that failed earlier gets
          // another try, so the card goes away as soon as somebody uses it.
          await withdrawRecord(deps, record, withdrawReasonOf(record.settlement), call);
          return refusedResponse(deps, lineScope, "already_settled");
        }
        prepared ??= prepareSettlement(deps, record, raw);
        if (prepared.ok) return settleRecord(deps, record, prepared.value, call);
        if (prepared.reason === "invalid_response") {
          return refusedResponse(deps, lineScope, "invalid_response");
        }
        recordAskHumanFailure(deps.log, lineScope, "material-rejected");
        return refusalOutcome(prepared.reason);
      }),
  );
}

async function interruptRequest(
  deps: Deps,
  context: AskHumanCallContext,
  requestId: string,
): Promise<void> {
  const matched = { scope: callScope(context) };
  await guarded(
    deps,
    () => matched.scope,
    "call",
    () =>
      retrying(async () => {
        const record = await deps.store.readRequest(requestId);
        if (record?.surface !== context.surface || record.runId !== context.runId) return undefined;
        if (record.settlement !== undefined) return undefined;
        matched.scope = recordScope(record, context);
        const outcome = await settleRecord(
          deps,
          record,
          {
            settlement: closingSettlement("ended", deps.clock.now()),
            stopAsking: false,
            saveMaterial: false,
          },
          context,
        );
        return outcome === CONFLICT ? CONFLICT : undefined;
      }),
  );
}

async function claimResume(
  deps: Deps,
  target: AskHumanRequestTarget,
  matched: { scope: AskHumanLogScope },
): Promise<Attempt<AskHumanResumption>> {
  const call: LineCall = { correlationId: target.correlationId };
  const record = await deps.store.readRequest(target.requestId);
  if (record?.surface !== target.surface) {
    recordAskHumanRequest(
      deps.log,
      { surface: target.surface, correlationId: target.correlationId },
      "resume-refused",
      { refusal: "unknown_request" },
    );
    return { resumed: false, result: unknownRequestResult(target.requestId) };
  }
  matched.scope = recordScope(record, call);
  if (record.settlement === undefined) {
    if (record.presentation === "pending") await presentRecord(deps, record, call);
    return { resumed: false, result: { status: "pending", requestId: record.requestId } };
  }
  const result = settledResult(record, record.settlement);
  if (record.resumeClaimed) return { resumed: false, result };
  const outcome = await deps.store.commitAuthorized({
    requests: [
      {
        expectedRevision: record.revision,
        next: { ...record, revision: record.revision + 1, resumeClaimed: true },
      },
    ],
  });
  if (outcome === "conflict") return CONFLICT;
  if (outcome === "authority_lost") {
    recordAskHumanRequest(deps.log, matched.scope, "resume-refused", { refusal: outcome });
    return { resumed: false, result: runEndedResult(record.requestId) };
  }
  recordAskHumanRequest(deps.log, matched.scope, "resumed", {
    waitMs: Math.max(0, record.settlement.settledAt - record.createdAt),
  });
  return { resumed: true, result };
}

function resume(deps: Deps, target: AskHumanRequestTarget): Promise<AskHumanResumption> {
  const matched = { scope: { surface: target.surface, correlationId: target.correlationId } };
  return guarded(
    deps,
    () => matched.scope,
    "resume",
    () => retrying(() => claimResume(deps, target, matched)),
  );
}

type RunClosure =
  | { readonly changed: false }
  | { readonly changed: true; readonly settled?: AskHumanRequestRecord };

function closingSettlement(
  state: "stopped_asking" | "ended",
  settledAt: number,
): AskHumanSettlement {
  return state === "ended"
    ? { outcome: "run_ended", settledAt }
    : { outcome: "declined", reason: "stopped_asking", settledAt };
}

/** The run's open request while it is still unsettled. */
async function readUnsettledOpen(
  deps: Deps,
  run: AskHumanRunRecord,
): Promise<AskHumanRequestRecord | undefined> {
  if (run.openRequestId === undefined) return undefined;
  const open = await deps.store.readRequest(run.openRequestId);
  return open?.settlement === undefined ? open : undefined;
}

/** Ends asking in a run: the open request settles; a run already closed this way is unchanged. */
async function closeRun(
  deps: Deps,
  context: AskHumanCallContext,
  state: "stopped_asking" | "ended",
  matched: { scope: AskHumanLogScope },
): Promise<Attempt<RunClosure>> {
  // Each try starts from the call's own scope until it has read the open request again.
  matched.scope = callScope(context);
  const run = (await deps.store.readRun(runKey(context))) ?? freshRun(context);
  if (run.state === "ended" || run.state === state) return { changed: false };
  const settled = await readUnsettledOpen(deps, run);
  // A failure after the open request was read is logged on that request's lines.
  if (settled !== undefined) matched.scope = recordScope(settled, context);
  const settlement = closingSettlement(state, deps.clock.now());
  const { openRequestId: _closed, ...closedRun } = run;
  const outcome = await deps.store.commit({
    run: runWrite(run, { ...closedRun, revision: run.revision + 1, state }),
    requests:
      settled === undefined
        ? []
        : [
            {
              expectedRevision: settled.revision,
              next: { ...settled, revision: settled.revision + 1, settlement },
            },
          ],
  });
  if (outcome === "conflict") return CONFLICT;
  return settled === undefined
    ? { changed: true }
    : { changed: true, settled: { ...settled, settlement } };
}

async function finishRun(
  deps: Deps,
  context: AskHumanCallContext,
  state: "stopped_asking" | "ended",
): Promise<void> {
  const matched = { scope: callScope(context) };
  const closure = await guarded(
    deps,
    () => matched.scope,
    "call",
    () => retrying(() => closeRun(deps, context, state, matched)),
  );
  if (!closure.changed) return;
  const { settled } = closure;
  if (settled?.settlement !== undefined) {
    recordAskHumanRequest(
      deps.log,
      recordScope(settled, context),
      SETTLEMENT_PHASES[settled.settlement.outcome],
      settlementDetails(settled, settled.settlement),
    );
    await withdrawRecord(deps, settled, withdrawReasonOf(settled.settlement), context);
  } else {
    // No open request: the line still records that the run stopped asking or ended.
    const phase = state === "ended" ? "run-ended" : "declined";
    recordAskHumanRequest(deps.log, callScope(context), phase, { openCount: 0 });
  }
}

async function recover(
  deps: Deps,
  given: { readonly surface: AskHumanSurface; readonly correlationId: string },
): Promise<AskHumanRecovery> {
  // Only the two named fields reach a line, whatever object the composition passes.
  const scope = { surface: given.surface, correlationId: given.correlationId };
  const open = await guarded(deps, scope, "call", () => deps.store.listOpen(scope.surface));
  let presented = 0;
  for (const record of open) {
    // One card after the other keeps the channel's order and its load bounded.
    if (await presentRecord(deps, record, scope)) presented += 1; // NOSONAR typescript:S9382 -- sequential by design
  }
  const failed = open.length - presented;
  recordAskHumanRequest(deps.log, scope, "recovered", {
    openCount: open.length,
    unshownCount: failed,
  });
  return { presented, failed };
}

function ownerOver(deps: Deps): AskHumanOwner {
  return {
    ask: (context, rawInput) => ask(deps, context, rawInput),
    respond: (target, rawResponse) => respond(deps, target, rawResponse),
    retryDraft: (rawResponse) => draftAfterRefusal(rawResponse, deps.bounds, deps.floor),
    resume: (target) => resume(deps, target),
    stopAsking: (context) => finishRun(deps, context, "stopped_asking"),
    endRun: (context) => finishRun(deps, context, "ended"),
    interruptRequest: (context, requestId) => interruptRequest(deps, context, requestId),
    recover: (scope) => recover(deps, scope),
  };
}

/** The one owner of Ask Human requests over the composition's ports. */
export function createAskHumanOwner(options: AskHumanOwnerOptions): AskHumanOwner {
  return ownerOver(depsOf(options, "default"));
}

/**
 * Test seam: the same owner, but limits may go below the defaults so a test reaches them in a few
 * steps. Not exported from the package entry; a composition cannot lower a limit.
 */
export function createAskHumanOwnerWithTestLimits(options: AskHumanOwnerOptions): AskHumanOwner {
  return ownerOver(depsOf(options, "one"));
}
