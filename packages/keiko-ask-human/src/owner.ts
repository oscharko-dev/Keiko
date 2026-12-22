// The one owner of Ask Human requests (ADR-0188). It validates a call, applies the per-run rules
// (one open request, repeat, limit, stop asking, run end), stores every request before it is shown,
// and lets exactly one caller resume a settled request. It holds no state between calls: every
// decision reads the store, so an owner in another process over the same store behaves the same.

import { randomUUID } from "node:crypto";
import type { ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanCallResult,
  type AskHumanRequestInput,
  type AskHumanRespondOutcome,
  type AskHumanResponseRefusal,
  type AskHumanResult,
  type AskHumanResumption,
  type AskHumanSurface,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { AskHumanContentionError, AskHumanUnavailableError } from "./errors.js";
import { recordAskHumanFailure, recordAskHumanRequest, type AskHumanLogScope } from "./log.js";
import type {
  AskHumanClock,
  AskHumanIds,
  AskHumanLogSink,
  AskHumanRequestRecord,
  AskHumanRunKey,
  AskHumanRunRecord,
  AskHumanSettlement,
  AskHumanStore,
  HumanChannel,
  MaterialSink,
} from "./ports.js";
import { askHumanRepeatDigest } from "./repeat-digest.js";
import {
  floorAnswer,
  parseAskHumanResponse,
  type AskHumanMaterialBounds,
  type FloorSettings,
} from "./response.js";
import {
  budgetExhaustedResult,
  refusedResult,
  SETTLEMENT_PHASES,
  settledResult,
  stoppedAskingResult,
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
  readonly resume: (target: AskHumanRequestTarget) => Promise<AskHumanResumption>;
  readonly stopAsking: (context: AskHumanCallContext) => Promise<void>;
  readonly endRun: (context: AskHumanCallContext) => Promise<void>;
  readonly recover: (scope: {
    readonly surface: AskHumanSurface;
    readonly correlationId: string;
  }) => Promise<AskHumanRecovery>;
}

interface Deps {
  readonly store: AskHumanStore;
  readonly channel: HumanChannel;
  readonly log: AskHumanLogSink;
  readonly materialSink: MaterialSink | undefined;
  readonly clock: AskHumanClock;
  readonly ids: AskHumanIds;
  readonly requestsPerRun: number;
  readonly bounds: AskHumanMaterialBounds;
  readonly floor: FloorSettings;
}

const RETRY_LIMIT = 32;
const CONFLICT = Symbol("conflict");
type Attempt<T> = T | typeof CONFLICT;

const DEFAULT_IDS: AskHumanIds = { requestId: randomUUID, materialId: randomUUID };
const DEFAULT_CLOCK: AskHumanClock = { now: Date.now };

function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`The Ask Human limit ${name} must be a positive integer.`);
  }
  return value;
}

function depsOf(options: AskHumanOwnerOptions): Deps {
  const limits = options.limits ?? {};
  return {
    store: options.store,
    channel: options.channel,
    log: options.log,
    materialSink: options.materialSink,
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
    floor: { contentPolicy: options.contentPolicy ?? "preserve", secrets: options.secrets ?? [] },
  };
}

async function retrying<T>(attempt: () => Promise<Attempt<T>>): Promise<T> {
  for (let tries = 0; tries < RETRY_LIMIT; tries += 1) {
    const outcome = await attempt();
    if (outcome !== CONFLICT) return outcome;
  }
  throw new AskHumanContentionError();
}

/** A store failure is logged once and surfaces as the typed unavailable error. */
async function guarded<T>(
  deps: Deps,
  scope: AskHumanLogScope,
  failureKind: "store-write" | "resume",
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    if (error instanceof AskHumanUnavailableError) throw error;
    recordAskHumanFailure(deps.log, scope, failureKind, error);
    throw new AskHumanUnavailableError(failureKind, { cause: error });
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

function recordScope(record: AskHumanRequestRecord): AskHumanLogScope {
  return {
    surface: record.surface,
    correlationId: record.correlationId,
    parentCorrelationId: record.parentCorrelationId,
    kind: record.kind,
    requestId: record.requestId,
  };
}

/** Shows a stored request; a failure is logged and retried on the next `ask` or `recover`. */
async function presentRecord(deps: Deps, record: AskHumanRequestRecord): Promise<boolean> {
  try {
    await deps.channel.present(presentedRequest(record));
  } catch (error: unknown) {
    recordAskHumanFailure(deps.log, recordScope(record), "channel-present", error);
    return false;
  }
  if (record.presentation === "shown") return true;
  try {
    // A conflict means the request changed meanwhile (for example, it was answered): nothing to do.
    await deps.store.commit({
      requests: [
        {
          expectedRevision: record.revision,
          next: { ...record, revision: record.revision + 1, presentation: "shown" },
        },
      ],
    });
  } catch (error: unknown) {
    // The person already sees the request; the next ask or recover shows it again, idempotently.
    recordAskHumanFailure(deps.log, recordScope(record), "store-write", error);
  }
  return true;
}

async function withdrawRecord(
  deps: Deps,
  record: AskHumanRequestRecord,
  reason: "run_ended" | "stopped_asking",
): Promise<void> {
  try {
    await deps.channel.withdraw(record.requestId, reason);
  } catch (error: unknown) {
    recordAskHumanFailure(deps.log, recordScope(record), "channel-withdraw", error);
  }
}

async function duplicateResult(
  deps: Deps,
  context: AskHumanCallContext,
  openRequestId: string,
  input: AskHumanRequestInput,
): Promise<AskHumanResult> {
  const open = await deps.store.readRequest(openRequestId);
  if (open?.presentation === "pending" && open.settlement === undefined) {
    await presentRecord(deps, open);
  }
  recordAskHumanRequest(
    deps.log,
    callScope(context, { kind: input.kind, requestId: openRequestId }),
    "duplicate",
    { openCount: 1 },
  );
  return { status: "duplicate", openRequestId };
}

/** The rules that answer a call without a new request, in their fixed order. */
async function gateCall(
  deps: Deps,
  context: AskHumanCallContext,
  run: AskHumanRunRecord,
  input: AskHumanRequestInput,
  digest: string,
): Promise<AskHumanResult | undefined> {
  const scope = callScope(context, { kind: input.kind });
  if (run.state === "ended") {
    recordAskHumanRequest(deps.log, scope, "run-ended", { requestCount: run.requestCount });
    return { status: "run_ended" };
  }
  if (run.state === "stopped_asking") {
    recordAskHumanRequest(deps.log, scope, "declined", { requestCount: run.requestCount });
    return stoppedAskingResult();
  }
  const earlier = await deps.store.findSettled(runKey(context), digest);
  if (earlier?.settlement !== undefined) {
    const phase = SETTLEMENT_PHASES[earlier.settlement.outcome];
    recordAskHumanRequest(deps.log, { ...scope, requestId: earlier.requestId }, phase, {
      requestDigest: digest,
      repeat: true,
    });
    return settledResult(earlier, earlier.settlement, true);
  }
  if (run.openRequestId !== undefined) {
    return duplicateResult(deps, context, run.openRequestId, input);
  }
  if (run.requestCount >= deps.requestsPerRun) {
    recordAskHumanRequest(deps.log, scope, "budget-exhausted", { requestCount: run.requestCount });
    return budgetExhaustedResult(deps.requestsPerRun);
  }
  return undefined;
}

function newRecord(
  deps: Deps,
  context: AskHumanCallContext,
  input: AskHumanRequestInput,
  digest: string,
): AskHumanRequestRecord {
  const asker = displayAsker(context.asker);
  return {
    ...runKey(context),
    requestId: deps.ids.requestId(),
    revision: 1,
    kind: input.kind,
    question: input.question,
    why: input.why,
    ...(input.reference === undefined ? {} : { reference: input.reference }),
    ...(input.options === undefined ? {} : { options: input.options }),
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
  const outcome = await deps.store.commit({
    run: runWrite(run, nextRun),
    requests: [{ next: record }],
  });
  if (outcome === "conflict") return CONFLICT;
  recordAskHumanRequest(deps.log, recordScope(record), "requested", {
    requestDigest: digest,
    questionChars: codePointCount(input.question),
    optionCount: input.options?.length ?? 0,
    openCount: 1,
    requestCount: nextRun.requestCount,
  });
  await presentRecord(deps, record);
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
  return guarded(deps, callScope(context, { kind: input.kind }), "store-write", () =>
    retrying(async () => {
      const run = (await deps.store.readRun(runKey(context))) ?? freshRun(context);
      const gated = await gateCall(deps, context, run, input, digest);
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
  const parsed = parseAskHumanResponse(raw, record.options?.length ?? 0, deps.bounds);
  if (!parsed.ok) return parsed;
  const settledAt = deps.clock.now();
  const { response } = parsed;
  if (response.action === "answer") {
    const suppliedAt = new Date(settledAt).toISOString();
    const answer = floorAnswer(response, record.options, suppliedAt, deps.floor, deps.ids);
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

function refusal(reason: AskHumanResponseRefusal): AskHumanRespondOutcome {
  return { accepted: false, reason };
}

async function saveMaterial(
  deps: Deps,
  record: AskHumanRequestRecord,
  prepared: PreparedSettlement,
): Promise<void> {
  const { settlement } = prepared;
  if (!prepared.saveMaterial || settlement.outcome !== "answered") return;
  const { material } = settlement.answer;
  if (material.length === 0 || deps.materialSink === undefined) return;
  let saved = true;
  try {
    await deps.materialSink.save(material, { requestId: record.requestId, ...runKey(record) });
  } catch (error: unknown) {
    saved = false;
    recordAskHumanFailure(deps.log, recordScope(record), "material-sink", error);
  }
  recordAskHumanRequest(deps.log, recordScope(record), "saved-to-pod", {
    attachmentCount: material.length,
    savedToPod: saved,
  });
}

async function settleRecord(
  deps: Deps,
  record: AskHumanRequestRecord,
  prepared: PreparedSettlement,
): Promise<Attempt<AskHumanRespondOutcome>> {
  const run = (await deps.store.readRun(runKey(record))) ?? freshRun(record);
  const nextRun: AskHumanRunRecord = {
    ...withoutOpen(run, record.requestId),
    revision: run.revision + 1,
    ...(prepared.stopAsking && run.state === "active" ? { state: "stopped_asking" as const } : {}),
  };
  const outcome = await deps.store.commit({
    run: runWrite(run, nextRun),
    requests: [
      {
        expectedRevision: record.revision,
        next: { ...record, revision: record.revision + 1, settlement: prepared.settlement },
      },
    ],
  });
  if (outcome === "conflict") return CONFLICT;
  recordAskHumanRequest(
    deps.log,
    recordScope(record),
    SETTLEMENT_PHASES[prepared.settlement.outcome],
    settlementDetails(record, prepared.settlement),
  );
  await saveMaterial(deps, record, prepared);
  return { accepted: true };
}

async function respond(
  deps: Deps,
  target: AskHumanRequestTarget,
  raw: unknown,
): Promise<AskHumanRespondOutcome> {
  let prepared: Preparation | undefined;
  const scope = { surface: target.surface, correlationId: target.correlationId };
  return guarded(deps, scope, "store-write", () =>
    retrying(async () => {
      const record = await deps.store.readRequest(target.requestId);
      if (record?.surface !== target.surface) return refusal("unknown_request");
      if (record.settlement !== undefined) return refusal("already_settled");
      prepared ??= prepareSettlement(deps, record, raw);
      if (prepared.ok) return settleRecord(deps, record, prepared.value);
      if (prepared.reason === "material_rejected") {
        recordAskHumanFailure(deps.log, recordScope(record), "material-rejected");
      }
      return refusal(prepared.reason);
    }),
  );
}

async function claimResume(
  deps: Deps,
  target: AskHumanRequestTarget,
): Promise<Attempt<AskHumanResumption>> {
  const record = await deps.store.readRequest(target.requestId);
  if (record?.surface !== target.surface) {
    return { resumed: false, result: { status: "unknown_request", requestId: target.requestId } };
  }
  if (record.settlement === undefined) {
    return { resumed: false, result: { status: "pending", requestId: record.requestId } };
  }
  const result = settledResult(record, record.settlement);
  if (record.resumeClaimed) return { resumed: false, result };
  const outcome = await deps.store.commit({
    requests: [
      {
        expectedRevision: record.revision,
        next: { ...record, revision: record.revision + 1, resumeClaimed: true },
      },
    ],
  });
  if (outcome === "conflict") return CONFLICT;
  recordAskHumanRequest(deps.log, recordScope(record), "resumed", {
    waitMs: Math.max(0, record.settlement.settledAt - record.createdAt),
  });
  return { resumed: true, result };
}

function resume(deps: Deps, target: AskHumanRequestTarget): Promise<AskHumanResumption> {
  const scope = { surface: target.surface, correlationId: target.correlationId };
  return guarded(deps, scope, "resume", () => retrying(() => claimResume(deps, target)));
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

/** Ends asking in a run: the open request settles; a run already closed this way is unchanged. */
async function closeRun(
  deps: Deps,
  context: AskHumanCallContext,
  state: "stopped_asking" | "ended",
): Promise<Attempt<RunClosure>> {
  const run = (await deps.store.readRun(runKey(context))) ?? freshRun(context);
  if (run.state === "ended" || run.state === state) return { changed: false };
  const open =
    run.openRequestId === undefined ? undefined : await deps.store.readRequest(run.openRequestId);
  const settlement = closingSettlement(state, deps.clock.now());
  const settled = open?.settlement === undefined ? open : undefined;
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
  const closure = await guarded(deps, callScope(context), "store-write", () =>
    retrying(() => closeRun(deps, context, state)),
  );
  if (!closure.changed) return;
  const { settled } = closure;
  if (settled?.settlement !== undefined) {
    recordAskHumanRequest(
      deps.log,
      recordScope(settled),
      SETTLEMENT_PHASES[settled.settlement.outcome],
      settlementDetails(settled, settled.settlement),
    );
    await withdrawRecord(deps, settled, state === "ended" ? "run_ended" : "stopped_asking");
  } else if (state === "ended") {
    recordAskHumanRequest(deps.log, callScope(context), "run-ended", { openCount: 0 });
  }
}

async function recover(
  deps: Deps,
  scope: { readonly surface: AskHumanSurface; readonly correlationId: string },
): Promise<AskHumanRecovery> {
  const open = await guarded(deps, scope, "resume", () => deps.store.listOpen(scope.surface));
  let presented = 0;
  for (const record of open) {
    if (await presentRecord(deps, record)) presented += 1;
  }
  return { presented, failed: open.length - presented };
}

export function createAskHumanOwner(options: AskHumanOwnerOptions): AskHumanOwner {
  const deps = depsOf(options);
  return {
    ask: (context, rawInput) => ask(deps, context, rawInput),
    respond: (target, rawResponse) => respond(deps, target, rawResponse),
    resume: (target) => resume(deps, target),
    stopAsking: (context) => finishRun(deps, context, "stopped_asking"),
    endRun: (context) => finishRun(deps, context, "ended"),
    recover: (scope) => recover(deps, scope),
  };
}
