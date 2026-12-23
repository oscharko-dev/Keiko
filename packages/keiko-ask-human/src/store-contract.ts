// The store contract (ADR-0188 D1): the checks every `AskHumanStore` must pass before a composition
// runs the shared scenario table on it. The scenarios exercise the owner; these checks exercise the
// store directly, so a store that ignores a revision, mixes runs or surfaces, or loses a field on a
// restart fails here even when no scenario happens to reach the defect.

import { deepStrictEqual, strictEqual } from "node:assert/strict";
import type {
  AskHumanCommit,
  AskHumanRequestRecord,
  AskHumanRunKey,
  AskHumanRunRecord,
  AskHumanStore,
} from "./ports.js";

/** What a composition provides for the store checks. */
export interface AskHumanStoreContractSubject {
  /** A store over an empty durable state. Called once at the start of every check. */
  readonly emptyStore: () => Promise<AskHumanStore>;
  /** A new store over the durable state of the last `emptyStore`, as a process restart opens it. */
  readonly reopen: () => Promise<AskHumanStore>;
}

export interface AskHumanStoreCheck {
  readonly name: string;
  readonly run: (subject: AskHumanStoreContractSubject) => Promise<void>;
}

const CHAT_RUN: AskHumanRunKey = { surface: "chat", runId: "contract-run-a" };
const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);

function runRecord(
  key: AskHumanRunKey,
  revision: number,
  extra: Partial<AskHumanRunRecord> = {},
): AskHumanRunRecord {
  return { ...key, revision, state: "active", requestCount: 1, ...extra };
}

/** A request with every optional field set, so a store that drops one is noticed. */
function requestRecord(
  requestId: string,
  key: AskHumanRunKey,
  extra: Partial<AskHumanRequestRecord> = {},
): AskHumanRequestRecord {
  return {
    ...key,
    requestId,
    revision: 1,
    kind: "unclear_request",
    question: "Should the report cover only this quarter?",
    why: "The request can mean this quarter or the whole year.",
    reference: "report 2026",
    options: ["This quarter", "The whole year"],
    asker: { clientLabel: "Example client 1.0", modelLabel: "Example model" },
    repeatDigest: DIGEST,
    createdAt: Date.UTC(2026, 11, 22, 12, 0, 0),
    correlationId: `corr-${requestId}`,
    parentCorrelationId: "corr-parent-0001",
    presentation: "pending",
    resumeClaimed: false,
    ...extra,
  };
}

function answeredRecord(
  requestId: string,
  key: AskHumanRunKey,
  createdAt: number,
): AskHumanRequestRecord {
  // Created at 1, shown at 2, settled at 3, as the owner writes it.
  return requestRecord(requestId, key, {
    revision: 3,
    createdAt,
    presentation: "shown",
    settlement: {
      outcome: "answered",
      settledAt: createdAt + 1_000,
      answer: {
        text: "The whole year.",
        option: { index: 1, label: "The whole year" },
        material: [
          {
            materialId: `material-${requestId}`,
            provenance: "human-supplied",
            title: "Scope",
            text: "Covers January to December.",
            suppliedAt: "2026-12-22T12:00:01.000Z",
            digest: "c".repeat(64),
            bytes: 27,
            reduced: false,
          },
        ],
      },
    },
  });
}

function where(check: string, what: string): string {
  return `Ask Human store check "${check}": ${what}`;
}

async function expectCommit(
  store: AskHumanStore,
  change: AskHumanCommit,
  expected: "committed" | "conflict",
  message: string,
): Promise<void> {
  strictEqual(await store.commit(change), expected, message);
}

/** The form in which the owner creates `record`: revision 1, not shown, not settled. */
function createdForm(record: AskHumanRequestRecord): AskHumanRequestRecord {
  const { settlement: _settlement, ...unsettled } = record;
  return { ...unsettled, revision: 1, presentation: "pending" };
}

/** Writes records the way the owner does, so a store may hold the owner's rules as constraints. */
export interface OwnerWriter {
  /** Creates each record with its run write; a settled one is then settled by an update. */
  readonly write: (records: readonly AskHumanRequestRecord[]) => Promise<void>;
  /** Settles an open request by an update that also clears its run's open request. */
  readonly settle: (record: AskHumanRequestRecord) => Promise<void>;
  /** The run records written so far, in the order their runs were first written. */
  readonly runs: () => readonly AskHumanRunRecord[];
}

/** The run write that goes with creating (`opens`) or settling `record`. */
function nextRun(
  record: AskHumanRequestRecord,
  current: AskHumanRunRecord | undefined,
  opens: boolean,
): AskHumanRunRecord {
  const key: AskHumanRunKey = { surface: record.surface, runId: record.runId };
  if (current === undefined) return runRecord(key, 1, { openRequestId: record.requestId });
  const { openRequestId: _open, ...rest } = current;
  const next = { ...rest, revision: current.revision + 1 };
  return opens
    ? { ...next, requestCount: current.requestCount + 1, openRequestId: record.requestId }
    : next;
}

function fixtureError(what: string): Error {
  return new Error(`Store contract fixture: ${what}.`);
}

/**
 * The owner's write rules: a create writes its run with the new open request, a run has at most one
 * unsettled request, a request is shown before it is settled, a settle writes its run without that
 * request open, and every record starts at revision 1 and moves by one. A fixture that breaks a
 * rule is a defect of the contract, so it throws. Exported for tests.
 */
export function ownerWriter(store: AskHumanStore, check: string): OwnerWriter {
  const state: WriterState = { store, check, runs: new Map(), requests: new Map() };
  async function write(records: readonly AskHumanRequestRecord[]): Promise<void> {
    for (const record of records) {
      await createAsOwner(state, record); // NOSONAR typescript:S9382 -- creation order is the point
      if (record.settlement !== undefined) await settleAsOwner(state, record); // NOSONAR typescript:S9382 -- creation order is the point
    }
  }
  return {
    write,
    settle: (record) => settleAsOwner(state, record),
    runs: () => [...state.runs.values()],
  };
}

/** What the owner writer has written so far, by run and by request id. */
interface WriterState {
  readonly store: AskHumanStore;
  readonly check: string;
  readonly runs: Map<string, AskHumanRunRecord>;
  readonly requests: Map<string, AskHumanRequestRecord>;
}

function runOf(record: AskHumanRequestRecord): string {
  return `${record.surface}/${record.runId}`;
}

function writerCommit(state: WriterState, change: AskHumanCommit, what: string): Promise<void> {
  return expectCommit(state.store, change, "committed", where(state.check, what));
}

function runWrite(
  state: WriterState,
  record: AskHumanRequestRecord,
  opens: boolean,
): NonNullable<AskHumanCommit["run"]> {
  const current = state.runs.get(runOf(record));
  const next = nextRun(record, current, opens);
  state.runs.set(runOf(record), next);
  return current === undefined ? { next } : { expectedRevision: current.revision, next };
}

async function createAsOwner(state: WriterState, record: AskHumanRequestRecord): Promise<void> {
  if (state.runs.get(runOf(record))?.openRequestId !== undefined) {
    throw fixtureError(`${runOf(record)} already has an open request`);
  }
  const created = createdForm(record);
  const change = { run: runWrite(state, record, true), requests: [{ next: created }] };
  await writerCommit(state, change, `creating ${record.requestId}`);
  state.requests.set(record.requestId, created);
}

/** Marks a created request shown; every request the writer settles was created pending by it. */
async function shownAsOwner(
  state: WriterState,
  stored: AskHumanRequestRecord,
): Promise<AskHumanRequestRecord> {
  const next = { ...stored, revision: stored.revision + 1, presentation: "shown" as const };
  const change = { requests: [{ expectedRevision: stored.revision, next }] };
  await writerCommit(state, change, `showing ${stored.requestId}`);
  state.requests.set(stored.requestId, next);
  return next;
}

async function settleAsOwner(state: WriterState, record: AskHumanRequestRecord): Promise<void> {
  const stored = state.requests.get(record.requestId);
  if (stored === undefined || state.runs.get(runOf(record))?.openRequestId !== record.requestId) {
    throw fixtureError(`${record.requestId} is not the open request of its run`);
  }
  const current = await shownAsOwner(state, stored);
  const revision = current.revision + 1;
  if (record.settlement === undefined || record.revision !== revision) {
    throw fixtureError(`${record.requestId} settles with a settlement at ${String(revision)}`);
  }
  const request = { expectedRevision: current.revision, next: record };
  const change = { run: runWrite(state, record, false), requests: [request] };
  await writerCommit(state, change, `settling ${record.requestId}`);
  state.requests.set(record.requestId, record);
}

/** The run as the owner writes it with its first, still open request. */
function openRun(record: AskHumanRequestRecord): AskHumanRunRecord {
  return runRecord({ surface: record.surface, runId: record.runId }, 1, {
    openRequestId: record.requestId,
  });
}

const DUPLICATE_CREATE = "a second create of the same run or request conflicts and writes nothing";

async function duplicateCreate(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const first = requestRecord("contract-request-1", CHAT_RUN);
  await expectCommit(
    store,
    { run: { next: openRun(first) }, requests: [{ next: first }] },
    "committed",
    where(DUPLICATE_CREATE, "the first create"),
  );
  const again = requestRecord("contract-request-1", CHAT_RUN, { question: "Changed?" });
  await expectCommit(
    store,
    {
      run: {
        expectedRevision: 1,
        next: runRecord(CHAT_RUN, 2, { requestCount: 2, openRequestId: again.requestId }),
      },
      requests: [{ next: again }],
    },
    "conflict",
    where(DUPLICATE_CREATE, "a second create of the request"),
  );
  await expectCommit(
    store,
    { run: { next: runRecord(CHAT_RUN, 1, { requestCount: 9 }) }, requests: [] },
    "conflict",
    where(DUPLICATE_CREATE, "a second create of the run"),
  );
  deepStrictEqual(
    await store.readRequest(first.requestId),
    first,
    where(DUPLICATE_CREATE, "request"),
  );
  deepStrictEqual(await store.readRun(CHAT_RUN), openRun(first), where(DUPLICATE_CREATE, "run"));
}

const STALE_COMMIT = "a commit with a stale revision conflicts and writes nothing";

async function staleCommit(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const record = requestRecord("contract-request-1", CHAT_RUN);
  await expectCommit(
    store,
    { run: { next: openRun(record) }, requests: [{ next: record }] },
    "committed",
    where(STALE_COMMIT, "the first create"),
  );
  await expectAheadConflicts(store, record);
  await expectBehindConflicts(store, record);
}

/** A write that expects a revision the record has not reached yet conflicts. */
async function expectAheadConflicts(
  store: AskHumanStore,
  record: AskHumanRequestRecord,
): Promise<void> {
  const next = { ...record, revision: 2, presentation: "shown" as const };
  await expectCommit(
    store,
    { requests: [{ expectedRevision: 2, next: { ...next, revision: 3 } }] },
    "conflict",
    where(STALE_COMMIT, "a request write with a wrong revision"),
  );
  await expectCommit(
    store,
    { run: { expectedRevision: 3, next: runRecord(CHAT_RUN, 4) }, requests: [] },
    "conflict",
    where(STALE_COMMIT, "a run write with a wrong revision"),
  );
  deepStrictEqual(
    await store.readRequest(record.requestId),
    record,
    where(STALE_COMMIT, "request"),
  );
  deepStrictEqual(await store.readRun(CHAT_RUN), openRun(record), where(STALE_COMMIT, "run"));
  await expectCommit(
    store,
    { requests: [{ expectedRevision: 1, next }] },
    "committed",
    where(STALE_COMMIT, "a write with the current revision"),
  );
  const missing = requestRecord("contract-request-9", CHAT_RUN, { revision: 2 });
  await expectCommit(
    store,
    { requests: [{ expectedRevision: 1, next: missing }] },
    "conflict",
    where(STALE_COMMIT, "an update of a request that does not exist"),
  );
  strictEqual(
    await store.readRequest(missing.requestId),
    undefined,
    where(STALE_COMMIT, "the request that does not exist"),
  );
}

/**
 * A write that expects a revision the record has already left conflicts: the lost update of two
 * owners that read the same record. The request was shown (revision 2) by the steps before.
 */
async function expectBehindConflicts(
  store: AskHumanStore,
  record: AskHumanRequestRecord,
): Promise<void> {
  const settled = answeredRecord(record.requestId, CHAT_RUN, record.createdAt);
  const run = runRecord(CHAT_RUN, 2);
  await expectCommit(
    store,
    {
      run: { expectedRevision: 1, next: run },
      requests: [{ expectedRevision: 2, next: settled }],
    },
    "committed",
    where(STALE_COMMIT, "settling the request"),
  );
  const claimed = { ...record, revision: 3, presentation: "shown" as const, resumeClaimed: true };
  await expectCommit(
    store,
    { requests: [{ expectedRevision: 2, next: claimed }] },
    "conflict",
    where(STALE_COMMIT, "a request write with an older revision"),
  );
  await expectCommit(
    store,
    {
      run: { expectedRevision: 1, next: runRecord(CHAT_RUN, 2, { state: "stopped_asking" }) },
      requests: [],
    },
    "conflict",
    where(STALE_COMMIT, "a run write with an older revision"),
  );
  deepStrictEqual(
    await store.readRequest(record.requestId),
    settled,
    where(STALE_COMMIT, "the settled request"),
  );
  deepStrictEqual(
    await store.readRun(CHAT_RUN),
    run,
    where(STALE_COMMIT, "the run after the settle"),
  );
}

const PARTIAL_CONFLICT = "a commit of which one part conflicts writes none of its parts";

async function partialConflict(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const record = requestRecord("contract-request-1", CHAT_RUN);
  await expectCommit(
    store,
    { run: { next: openRun(record) }, requests: [{ next: record }] },
    "committed",
    where(PARTIAL_CONFLICT, "the first create"),
  );
  const fresh = requestRecord("contract-request-2", CHAT_RUN);
  await expectCommit(
    store,
    {
      run: {
        expectedRevision: 1,
        next: runRecord(CHAT_RUN, 2, { requestCount: 2, openRequestId: fresh.requestId }),
      },
      requests: [{ next: fresh }, { expectedRevision: 5, next: { ...record, revision: 6 } }],
    },
    "conflict",
    where(PARTIAL_CONFLICT, "a run and a new request with one stale request"),
  );
  await expectCommit(
    store,
    {
      run: { expectedRevision: 7, next: runRecord(CHAT_RUN, 8) },
      requests: [{ expectedRevision: 1, next: { ...record, revision: 2 } }],
    },
    "conflict",
    where(PARTIAL_CONFLICT, "a current request with a stale run"),
  );
  deepStrictEqual(await store.readRun(CHAT_RUN), openRun(record), where(PARTIAL_CONFLICT, "run"));
  deepStrictEqual(
    await store.readRequest(record.requestId),
    record,
    where(PARTIAL_CONFLICT, "request"),
  );
  strictEqual(
    await store.readRequest(fresh.requestId),
    undefined,
    where(PARTIAL_CONFLICT, "the new request"),
  );
}

const ROUND_TRIP = "every field reads back as written, also after a restart";

/** Reads every written record back from `store` and compares it with what was written. */
async function expectWritten(
  store: AskHumanStore,
  written: {
    readonly runs: readonly AskHumanRunRecord[];
    readonly requests: readonly AskHumanRequestRecord[];
  },
  label: string,
): Promise<void> {
  // A run is read by its bare key, as the owner reads it.
  const runs = await Promise.all(
    written.runs.map((run) => store.readRun({ surface: run.surface, runId: run.runId })),
  );
  deepStrictEqual(runs, written.runs, where(ROUND_TRIP, `runs ${label}`));
  const requests = await Promise.all(
    written.requests.map((record) => store.readRequest(record.requestId)),
  );
  deepStrictEqual(requests, written.requests, where(ROUND_TRIP, `requests ${label}`));
}

/** A request without any optional field: a store must not invent empty values for them. */
function minimalRequest(): AskHumanRequestRecord {
  const {
    reference: _reference,
    options: _options,
    asker: _asker,
    parentCorrelationId: _parent,
    ...minimal
  } = requestRecord("contract-request-3", { surface: "chat", runId: "contract-run-c" });
  return minimal;
}

async function roundTrip(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const writer = ownerWriter(store, ROUND_TRIP);
  const open = requestRecord("contract-request-1", CHAT_RUN);
  const answered = answeredRecord("contract-request-2", CHAT_RUN, open.createdAt - 1_000);
  const minimal = minimalRequest();
  await writer.write([answered, open, minimal]);
  const closed = runRecord({ surface: "workbench", runId: "contract-run-b" }, 1, {
    state: "stopped_asking",
    requestCount: 0,
  });
  await expectCommit(
    store,
    { run: { next: closed }, requests: [] },
    "committed",
    where(ROUND_TRIP, "a stopped run"),
  );
  const written = { runs: [...writer.runs(), closed], requests: [answered, open, minimal] };
  await expectWritten(store, written, "before the restart");
  await expectWritten(await subject.reopen(), written, "after the restart");
}

const FIND_SETTLED =
  "findSettled returns the latest settled request of that run, surface and digest";

async function findSettled(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const writer = ownerWriter(store, FIND_SETTLED);
  const start = Date.UTC(2026, 11, 22, 12, 0, 0);
  const otherRun: AskHumanRunKey = { surface: "chat", runId: "contract-run-b" };
  const otherSurface: AskHumanRunKey = { surface: "workbench", runId: CHAT_RUN.runId };
  const earlier = answeredRecord("contract-request-1", CHAT_RUN, start);
  const latest = answeredRecord("contract-request-2", CHAT_RUN, start + 1_000);
  // Settled later than `latest` in the same run, but for another question.
  const otherQuestion = {
    ...answeredRecord("contract-request-3", CHAT_RUN, start + 1_500),
    repeatDigest: OTHER_DIGEST,
  };
  const unsettled = requestRecord("contract-request-4", CHAT_RUN, { createdAt: start + 2_000 });
  const inOtherRun = answeredRecord("contract-request-5", otherRun, start + 3_000);
  const onOtherSurface = answeredRecord("contract-request-6", otherSurface, start + 4_000);
  await writer.write([earlier, latest, otherQuestion, unsettled, inOtherRun, onOtherSurface]);
  deepStrictEqual(
    await store.findSettled(CHAT_RUN, DIGEST),
    latest,
    where(FIND_SETTLED, "this run"),
  );
  deepStrictEqual(
    await store.findSettled(otherRun, DIGEST),
    inOtherRun,
    where(FIND_SETTLED, "another run"),
  );
  deepStrictEqual(
    await store.findSettled(otherSurface, DIGEST),
    onOtherSurface,
    where(FIND_SETTLED, "another surface with the same run id"),
  );
  strictEqual(
    await store.findSettled({ surface: "chat", runId: "contract-run-c" }, DIGEST),
    undefined,
    where(FIND_SETTLED, "a run without requests"),
  );
  await expectSettledByUpdate(subject, store, writer, unsettled);
}

/** A request settled by an update counts as well: it is then the latest settled one. */
async function expectSettledByUpdate(
  subject: AskHumanStoreContractSubject,
  store: AskHumanStore,
  writer: OwnerWriter,
  unsettled: AskHumanRequestRecord,
): Promise<void> {
  const settled = answeredRecord(unsettled.requestId, CHAT_RUN, unsettled.createdAt);
  await writer.settle(settled);
  deepStrictEqual(
    await store.findSettled(CHAT_RUN, DIGEST),
    settled,
    where(FIND_SETTLED, "a request settled by an update"),
  );
  deepStrictEqual(
    await (await subject.reopen()).findSettled(CHAT_RUN, DIGEST),
    settled,
    where(FIND_SETTLED, "this run after a restart"),
  );
}

const LIST_OPEN = "listOpen returns the unsettled requests of one surface, oldest first";

async function listOpen(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const writer = ownerWriter(store, LIST_OPEN);
  const start = Date.UTC(2026, 11, 22, 12, 0, 0);
  const chatRun = (runId: string): AskHumanRunKey => ({ surface: "chat", runId });
  const workbench: AskHumanRunKey = { surface: "workbench", runId: CHAT_RUN.runId };
  // One open request per run, as the owner keeps it. The ids sort against the creation order, so a
  // store that orders by id is noticed.
  const first = requestRecord("contract-request-z", CHAT_RUN, { createdAt: start });
  const settled = answeredRecord("contract-request-y", chatRun("contract-run-d"), start + 1_000);
  const second = requestRecord("contract-request-x", chatRun("contract-run-b"), {
    createdAt: start + 2_000,
  });
  const third = requestRecord("contract-request-w", chatRun("contract-run-e"), {
    createdAt: start + 3_000,
  });
  const other = requestRecord("contract-request-v", workbench, { createdAt: start + 4_000 });
  await writer.write([first, settled, second, third, other]);
  deepStrictEqual(await store.listOpen("chat"), [first, second, third], where(LIST_OPEN, "chat"));
  deepStrictEqual(await store.listOpen("workbench"), [other], where(LIST_OPEN, "workbench"));
  // A request settled by an update leaves the list.
  await writer.settle(answeredRecord(first.requestId, CHAT_RUN, first.createdAt));
  deepStrictEqual(
    await store.listOpen("chat"),
    [second, third],
    where(LIST_OPEN, "chat after a request was settled by an update"),
  );
  deepStrictEqual(
    await (await subject.reopen()).listOpen("chat"),
    [second, third],
    where(LIST_OPEN, "chat after a restart"),
  );
}

/** Every store check; each starts on an empty store. */
export const ASK_HUMAN_STORE_CHECKS: readonly AskHumanStoreCheck[] = [
  { name: DUPLICATE_CREATE, run: duplicateCreate },
  { name: STALE_COMMIT, run: staleCommit },
  { name: PARTIAL_CONFLICT, run: partialConflict },
  { name: ROUND_TRIP, run: roundTrip },
  { name: FIND_SETTLED, run: findSettled },
  { name: LIST_OPEN, run: listOpen },
];

/** Runs every store check; throws an assertion error naming the first check that fails. */
export async function runAskHumanStoreContract(
  subject: AskHumanStoreContractSubject,
): Promise<void> {
  for (const check of ASK_HUMAN_STORE_CHECKS) {
    await check.run(subject); // NOSONAR typescript:S9382 -- each check opens its own empty store
  }
}
