import type { DatabaseSync } from "node:sqlite";
import {
  isAskHumanProductSurface,
  type AskHumanProductSurface,
  type AskHumanWindowCard,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  readOpenRecords,
  readRequestRecord,
  readRunRecord,
  writeRequestRecord,
  type AskHumanCommit,
  type AskHumanRequestRecord,
  type AskHumanStore,
} from "@oscharko-dev/keiko-ask-human";
import { restartCards, restartDetails, type RestartCards } from "./restart.js";
import { withImmediateTransaction } from "../store/transaction.js";
import {
  insertWorkbenchCheckpoint,
  retireWorkbenchRequest,
  retireWorkbenchRun,
  workbenchState,
  type WorkbenchAskHumanBoundary,
  type WorkbenchAskHumanState,
} from "./workbench-state.js";

type CommitResult = Awaited<ReturnType<AskHumanStore["commit"]>>;
type AuthorizedCommitResult = ReturnType<NonNullable<AskHumanStore["commitAuthorized"]>>;

export interface AskHumanWindow {
  readonly surface: AskHumanProductSurface;
  readonly scopeId: string;
}

export interface ScopedAskHumanRun extends AskHumanWindow {
  readonly runId: string;
  readonly nativeBoundary?: WorkbenchAskHumanBoundary;
}

export interface UiAskHumanStore extends AskHumanStore, WorkbenchAskHumanState, RestartCards {
  readonly readEnabled: () => boolean;
  readonly writeEnabled: (enabled: boolean, isCurrent: () => boolean) => boolean;
  readonly forRun: (scope: ScopedAskHumanRun, isCurrent?: () => boolean) => AskHumanStore;
  readonly commitHuman: (
    change: AskHumanCommit,
    isCurrent: () => boolean,
  ) => AuthorizedCommitResult;
  readonly window: (requestId: string) => Promise<AskHumanWindow | undefined>;
  readonly cards: (window: AskHumanWindow) => Promise<readonly AskHumanWindowCard[]>;
  readonly hasDetachedCard: (scope: ScopedAskHumanRun) => boolean;
  readonly hasOpenRequest: (scope: ScopedAskHumanRun) => boolean;
}

function runMatches(db: DatabaseSync, run: AskHumanCommit["run"]): boolean {
  if (run === undefined) return true;
  const { surface, runId } = run.next;
  const row = db
    .prepare("SELECT revision FROM ask_human_runs WHERE surface = ? AND run_id = ?")
    .get(surface, runId);
  return row?.revision === run.expectedRevision;
}

function applyRun(db: DatabaseSync, run: AskHumanCommit["run"]): void {
  if (run === undefined) return;
  const { surface, runId, revision } = run.next;
  db.prepare(
    `INSERT INTO ask_human_runs (surface, run_id, revision, record) VALUES (?, ?, ?, ?)
     ON CONFLICT (surface, run_id) DO UPDATE SET revision = excluded.revision, record = excluded.record`,
  ).run(surface, runId, revision, JSON.stringify(run.next));
}

function applyRequests(db: DatabaseSync, writes: AskHumanCommit["requests"]): void {
  const save = db.prepare(
    `INSERT INTO ask_human_requests (id, surface, run_id, revision, settled, repeat_digest, record)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, settled = excluded.settled,
       repeat_digest = excluded.repeat_digest, record = excluded.record`,
  );
  for (const { next } of writes) {
    save.run(...writeRequestRecord(next));
    if (next.settlement !== undefined) settleManualCard(db, next);
    if (next.surface === "workbench" && next.settlement?.outcome === "run_ended")
      retireWorkbenchRequest(db, next.requestId);
  }
}

// A detached card accepts only the paired person's information. This transaction never wakes a worker.
function settleManualCard(db: DatabaseSync, row: AskHumanRequestRecord): void {
  if (row.settlement?.outcome === "answered" && row.settlement.answer.text) {
    db.prepare(
      "UPDATE ask_human_restart SET state='saved' WHERE request_id=? AND state='manual'",
    ).run(row.requestId);
    return;
  }
  db.prepare(
    "UPDATE ask_human_restart SET state='closed' WHERE request_id=? AND state='manual'",
  ).run(row.requestId);
}

function saveWindow(
  db: DatabaseSync,
  requests: AskHumanCommit["requests"],
  scope: ScopedAskHumanRun,
): void {
  const insert = db.prepare("INSERT INTO ask_human_context (request_id, scope_id) VALUES (?, ?)");
  for (const { next, expectedRevision } of requests) {
    if (expectedRevision !== undefined) continue;
    if (next.surface !== scope.surface || next.runId !== scope.runId)
      throw new Error("Ask Human request conflicts with its admitted window.");
    insert.run(next.requestId, scope.scopeId);
    if (scope.nativeBoundary !== undefined) {
      if (scope.surface !== "workbench")
        throw new Error("An Ask Human native checkpoint requires Workbench scope.");
      insertWorkbenchCheckpoint(db, next.runId, next.requestId, scope.nativeBoundary);
    }
  }
}

function revisionsMatch(db: DatabaseSync, change: AskHumanCommit): boolean {
  if (!runMatches(db, change.run)) return false;
  const revision = db.prepare("SELECT revision FROM ask_human_requests WHERE id = ?");
  return change.requests.every(
    (write) => revision.get(write.next.requestId)?.revision === write.expectedRevision,
  );
}

// A detached editor may settle the human side only. A retired worker cannot claim, replay or
// replace a request even when its status read happened before the UI detached the run.
function deliveryDetached(db: DatabaseSync, scope: ScopedAskHumanRun | undefined): boolean {
  if (!scope) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM ask_human_requests r JOIN ask_human_restart b ON r.id=b.request_id
    WHERE r.surface=? AND r.run_id=? LIMIT 1`,
      )
      .get(scope.surface, scope.runId) !== undefined
  );
}

function commit(
  db: DatabaseSync,
  change: AskHumanCommit,
  scope?: ScopedAskHumanRun,
): Promise<CommitResult>;
function commit(
  db: DatabaseSync,
  change: AskHumanCommit,
  scope: ScopedAskHumanRun | undefined,
  isCurrent: () => boolean,
): AuthorizedCommitResult;
function commit(
  db: DatabaseSync,
  change: AskHumanCommit,
  scope?: ScopedAskHumanRun,
  isCurrent?: () => boolean,
): AuthorizedCommitResult {
  return Promise.resolve().then(() =>
    withImmediateTransaction(db, () => {
      const matches = revisionsMatch(db, change);
      if (isCurrent?.() === false) return "authority_lost";
      if (deliveryDetached(db, scope)) return "authority_lost";
      if (!matches) return "conflict";
      applyRun(db, change.run);
      applyRequests(db, change.requests);
      if (scope !== undefined) saveWindow(db, change.requests, scope);
      const { next: run } = change.run ?? {};
      if (run?.surface === "workbench" && run.state === "ended") retireWorkbenchRun(db, run.runId);
      return "committed";
    }),
  );
}

function stateOf(request: AskHumanRequestRecord): AskHumanWindowCard["state"] {
  const settlement = request.settlement;
  switch (settlement?.outcome) {
    case "answered":
      return "sent";
    case "declined":
      return settlement.reason === "stopped_asking" ? "stopped" : "refused";
    case "dismissed":
      return "dismissed";
    case "run_ended":
      return "ended";
    default:
      return "open";
  }
}

function projectCard(request: AskHumanRequestRecord): Omit<AskHumanWindowCard, "state"> {
  const { requestId, runId, kind, question, why, reference } = request;
  return {
    requestId,
    runId,
    kind,
    question,
    why,
    ...(reference === undefined ? {} : { reference }),
  };
}

function windowReads(
  db: DatabaseSync,
): Pick<UiAskHumanStore, "window" | "cards" | "hasOpenRequest"> {
  const window = db.prepare(
    `SELECT r.surface, c.scope_id FROM ask_human_context AS c
     JOIN ask_human_requests AS r ON r.id = c.request_id WHERE r.id = ?`,
  );
  const cards = db.prepare(
    `SELECT r.*, b.state AS recovery FROM ask_human_context AS c JOIN ask_human_requests AS r ON r.id = c.request_id
     LEFT JOIN ask_human_restart b ON b.request_id=r.id
     WHERE r.surface = ? AND c.scope_id = ? ORDER BY r.sequence`,
  );
  const pending = db.prepare(
    `SELECT 1 FROM ask_human_context AS c JOIN ask_human_requests AS r ON r.id = c.request_id
     WHERE r.surface = ? AND r.run_id = ? AND c.scope_id = ? AND r.settled = 0 LIMIT 1`,
  );
  return {
    hasOpenRequest: ({ surface, runId, scopeId }) =>
      pending.get(surface, runId, scopeId) !== undefined,
    window: (requestId) =>
      Promise.resolve().then(() => {
        const row = window.get(requestId);
        if (row === undefined) return undefined;
        if (!isAskHumanProductSurface(row.surface) || typeof row.scope_id !== "string")
          throw new Error("Invalid Ask Human window record.");
        return { surface: row.surface, scopeId: row.scope_id };
      }),
    cards: ({ surface, scopeId }) =>
      Promise.resolve().then(() =>
        Array.from(cards.iterate(surface, scopeId), (row) => {
          const request = readRequestRecord(row);
          if (request === undefined) throw new Error("Unavailable Ask Human window record.");
          const state = row.recovery === "manual" ? "ended" : stateOf(request);
          return { ...projectCard(request), state, ...restartDetails(request, row.recovery) };
        }),
      ),
  };
}

function windowSettings(db: DatabaseSync): Pick<UiAskHumanStore, "readEnabled" | "writeEnabled"> {
  const read = db.prepare("SELECT enabled FROM ask_human_settings WHERE singleton = 1");
  const write = db.prepare(`INSERT INTO ask_human_settings (singleton, enabled) VALUES (1, ?)
    ON CONFLICT (singleton) DO UPDATE SET enabled = excluded.enabled`);
  return {
    readEnabled: () => (read.get()?.enabled ?? 1) === 1,
    writeEnabled: (enabled, isCurrent) =>
      withImmediateTransaction(db, () => {
        if (!isCurrent()) return false;
        write.run(Number(enabled));
        return true;
      }),
  };
}

export function createUiAskHumanStore(db: DatabaseSync): UiAskHumanStore {
  const run = db.prepare("SELECT * FROM ask_human_runs WHERE surface = ? AND run_id = ?");
  const request = db.prepare("SELECT * FROM ask_human_requests WHERE id = ?");
  const settled = db.prepare(
    `SELECT * FROM ask_human_requests
     WHERE surface = ? AND run_id = ? AND repeat_digest = ? AND settled = 1
     ORDER BY sequence DESC LIMIT 1`,
  );
  const open = db.prepare(
    "SELECT * FROM ask_human_requests WHERE surface = ? AND settled = 0 ORDER BY sequence",
  );
  const store: AskHumanStore = {
    readRun: ({ surface, runId }) =>
      Promise.resolve().then(() => readRunRecord(run.get(surface, runId))),
    readRequest: (id) => Promise.resolve().then(() => readRequestRecord(request.get(id))),
    findSettled: ({ surface, runId }, digest) =>
      Promise.resolve().then(() => readRequestRecord(settled.get(surface, runId, digest))),
    listOpen: (surface): Promise<readonly AskHumanRequestRecord[]> =>
      Promise.resolve().then(() => readOpenRecords(open.all(surface))),
    commit: (change) => commit(db, change),
  };
  return {
    ...store,
    ...restartCards(db),
    hasDetachedCard: (scope) => deliveryDetached(db, scope),
    ...windowReads(db),
    ...windowSettings(db),
    ...workbenchState(db),
    forRun: (scope, isCurrent) => ({
      ...store,
      readRequest: async (id): ReturnType<AskHumanStore["readRequest"]> => {
        const previous = await store.readRequest(id);
        return deliveryDetached(db, scope) ? undefined : previous;
      },
      findSettled: async (id, digest): ReturnType<AskHumanStore["findSettled"]> => {
        const earlier = await store.findSettled(id, digest);
        return deliveryDetached(db, scope) ? undefined : earlier;
      },
      commit: (change) => commit(db, change, scope),
      ...(isCurrent === undefined
        ? {}
        : {
            commitAuthorized: (change: AskHumanCommit) => commit(db, change, scope, isCurrent),
          }),
    }),
    commitHuman: (change, isCurrent) => commit(db, change, undefined, isCurrent),
  };
}
