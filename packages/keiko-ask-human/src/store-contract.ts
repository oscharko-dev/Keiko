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
  return requestRecord(requestId, key, {
    revision: 2,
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

/**
 * Writes each record as the owner does: the create also writes its run, so the run exists; a
 * request starts at revision 1; a settled one is settled by a later update.
 */
async function writeAsOwner(
  store: AskHumanStore,
  records: readonly AskHumanRequestRecord[],
  check: string,
): Promise<void> {
  const runs = new Map<string, number>();
  for (const record of records) {
    const key: AskHumanRunKey = { surface: record.surface, runId: record.runId };
    const current = runs.get(`${key.surface}/${key.runId}`) ?? 0;
    runs.set(`${key.surface}/${key.runId}`, current + 1);
    const next = runRecord(key, current + 1, { requestCount: current + 1 });
    const create: AskHumanCommit = {
      run: current === 0 ? { next } : { expectedRevision: current, next },
      requests: [{ next: createdForm(record) }],
    };
    const created = where(check, `creating ${record.requestId}`);
    await expectCommit(store, create, "committed", created); // NOSONAR typescript:S9382 -- creation order is the point
    if (record.settlement === undefined) continue;
    const settle: AskHumanCommit = { requests: [{ expectedRevision: 1, next: record }] };
    const settled = where(check, `settling ${record.requestId}`);
    await expectCommit(store, settle, "committed", settled); // NOSONAR typescript:S9382 -- creation order is the point
  }
}

const DUPLICATE_CREATE = "a second create of the same run or request conflicts and writes nothing";

async function duplicateCreate(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const first = requestRecord("contract-request-1", CHAT_RUN);
  await expectCommit(
    store,
    { run: { next: runRecord(CHAT_RUN, 1) }, requests: [{ next: first }] },
    "committed",
    where(DUPLICATE_CREATE, "the first create"),
  );
  const again = requestRecord("contract-request-1", CHAT_RUN, { question: "Changed?" });
  await expectCommit(
    store,
    { requests: [{ next: again }] },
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
  deepStrictEqual(
    await store.readRun(CHAT_RUN),
    runRecord(CHAT_RUN, 1),
    where(DUPLICATE_CREATE, "run"),
  );
}

const STALE_COMMIT = "a commit with a stale revision conflicts and writes nothing";

async function staleCommit(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const record = requestRecord("contract-request-1", CHAT_RUN);
  await store.commit({ run: { next: runRecord(CHAT_RUN, 1) }, requests: [{ next: record }] });
  const next = { ...record, revision: 2, presentation: "shown" as const };
  await expectCommit(
    store,
    { requests: [{ expectedRevision: 2, next }] },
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
  deepStrictEqual(
    await store.readRun(CHAT_RUN),
    runRecord(CHAT_RUN, 1),
    where(STALE_COMMIT, "run"),
  );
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

const PARTIAL_CONFLICT = "a commit of which one part conflicts writes none of its parts";

async function partialConflict(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const record = requestRecord("contract-request-1", CHAT_RUN);
  await store.commit({ run: { next: runRecord(CHAT_RUN, 1) }, requests: [{ next: record }] });
  const fresh = requestRecord("contract-request-2", CHAT_RUN);
  await expectCommit(
    store,
    {
      run: { expectedRevision: 1, next: runRecord(CHAT_RUN, 2, { requestCount: 2 }) },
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
  deepStrictEqual(
    await store.readRun(CHAT_RUN),
    runRecord(CHAT_RUN, 1),
    where(PARTIAL_CONFLICT, "run"),
  );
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
  const open = requestRecord("contract-request-1", CHAT_RUN);
  const run = runRecord(CHAT_RUN, 1, { requestCount: 2, openRequestId: open.requestId });
  const answered = answeredRecord("contract-request-2", CHAT_RUN, open.createdAt - 1_000);
  await expectCommit(
    store,
    { run: { next: run }, requests: [{ next: open }, { next: createdForm(answered) }] },
    "committed",
    where(ROUND_TRIP, "a run with its requests"),
  );
  await expectCommit(
    store,
    { requests: [{ expectedRevision: 1, next: answered }] },
    "committed",
    where(ROUND_TRIP, "settling a request"),
  );
  const minimal = minimalRequest();
  const minimalRun = runRecord({ surface: minimal.surface, runId: minimal.runId }, 1);
  await expectCommit(
    store,
    { run: { next: minimalRun }, requests: [{ next: minimal }] },
    "committed",
    where(ROUND_TRIP, "a request without optional fields"),
  );
  const closed = runRecord({ surface: "workbench", runId: "contract-run-b" }, 1, {
    state: "stopped_asking",
  });
  await expectCommit(
    store,
    { run: { next: closed }, requests: [] },
    "committed",
    where(ROUND_TRIP, "a stopped run"),
  );
  const written = { runs: [run, minimalRun, closed], requests: [open, answered, minimal] };
  await expectWritten(store, written, "before the restart");
  await expectWritten(await subject.reopen(), written, "after the restart");
}

const FIND_SETTLED =
  "findSettled returns the latest settled request of that run, surface and digest";

async function findSettled(subject: AskHumanStoreContractSubject): Promise<void> {
  const store = await subject.emptyStore();
  const start = Date.UTC(2026, 11, 22, 12, 0, 0);
  const otherRun: AskHumanRunKey = { surface: "chat", runId: "contract-run-b" };
  const otherSurface: AskHumanRunKey = { surface: "workbench", runId: CHAT_RUN.runId };
  const earlier = answeredRecord("contract-request-1", CHAT_RUN, start);
  const latest = answeredRecord("contract-request-2", CHAT_RUN, start + 1_000);
  const unsettled = requestRecord("contract-request-3", CHAT_RUN, { createdAt: start + 2_000 });
  const elsewhere = [
    answeredRecord("contract-request-4", otherRun, start + 3_000),
    answeredRecord("contract-request-5", otherSurface, start + 4_000),
    {
      ...answeredRecord("contract-request-6", CHAT_RUN, start + 5_000),
      repeatDigest: OTHER_DIGEST,
    },
  ];
  await writeAsOwner(store, [earlier, latest, unsettled, ...elsewhere], FIND_SETTLED);
  deepStrictEqual(
    await store.findSettled(CHAT_RUN, DIGEST),
    latest,
    where(FIND_SETTLED, "this run"),
  );
  deepStrictEqual(
    await store.findSettled(otherRun, DIGEST),
    elsewhere[0],
    where(FIND_SETTLED, "another run"),
  );
  deepStrictEqual(
    await store.findSettled(otherSurface, DIGEST),
    elsewhere[1],
    where(FIND_SETTLED, "another surface with the same run id"),
  );
  strictEqual(
    await store.findSettled({ surface: "chat", runId: "contract-run-c" }, DIGEST),
    undefined,
    where(FIND_SETTLED, "a run without requests"),
  );
  await expectSettledByUpdate(subject, store, unsettled);
}

/** A request settled by an update counts as well: it is then the latest settled one. */
async function expectSettledByUpdate(
  subject: AskHumanStoreContractSubject,
  store: AskHumanStore,
  unsettled: AskHumanRequestRecord,
): Promise<void> {
  const settled = answeredRecord(unsettled.requestId, CHAT_RUN, unsettled.createdAt);
  await expectCommit(
    store,
    { requests: [{ expectedRevision: unsettled.revision, next: settled }] },
    "committed",
    where(FIND_SETTLED, "settling a request by an update"),
  );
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
  const start = Date.UTC(2026, 11, 22, 12, 0, 0);
  const otherRun: AskHumanRunKey = { surface: "chat", runId: "contract-run-b" };
  const workbench: AskHumanRunKey = { surface: "workbench", runId: CHAT_RUN.runId };
  // The ids sort against the creation order, so a store that orders by id is noticed.
  const first = requestRecord("contract-request-z", CHAT_RUN, { createdAt: start });
  const settled = answeredRecord("contract-request-y", CHAT_RUN, start + 1_000);
  const second = requestRecord("contract-request-x", otherRun, { createdAt: start + 2_000 });
  const third = requestRecord("contract-request-w", CHAT_RUN, { createdAt: start + 3_000 });
  const other = requestRecord("contract-request-v", workbench, { createdAt: start + 4_000 });
  await writeAsOwner(store, [first, settled, second, third, other], LIST_OPEN);
  deepStrictEqual(await store.listOpen("chat"), [first, second, third], where(LIST_OPEN, "chat"));
  deepStrictEqual(await store.listOpen("workbench"), [other], where(LIST_OPEN, "workbench"));
  // A request settled by an update leaves the list.
  const settledFirst = answeredRecord(first.requestId, CHAT_RUN, first.createdAt);
  await expectCommit(
    store,
    { requests: [{ expectedRevision: first.revision, next: settledFirst }] },
    "committed",
    where(LIST_OPEN, "settling a request by an update"),
  );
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
