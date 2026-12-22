// An in-memory `AskHumanStore` for tests and the shared scenario table. It keeps records as JSON,
// so a snapshot taken from one instance and loaded into another simulates a restart: a pending
// request is plain data and nothing else survives.

import type { AskHumanSurface } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type {
  AskHumanCommit,
  AskHumanRequestRecord,
  AskHumanRunKey,
  AskHumanRunRecord,
  AskHumanStore,
} from "./ports.js";

export interface InMemoryAskHumanStore extends AskHumanStore {
  /** Every run and request as JSON text. */
  readonly snapshot: () => string;
}

interface Snapshot {
  readonly runs: readonly AskHumanRunRecord[];
  readonly requests: readonly AskHumanRequestRecord[];
}

function runId(key: AskHumanRunKey): string {
  return JSON.stringify([key.surface, key.runId]);
}

/** Copies a record the way a JSON-backed store persists it, so tests see the persisted shape. */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T; // NOSONAR typescript:S7784 -- models JSON persistence
}

function parseSnapshot(text: string | undefined): Snapshot {
  if (text === undefined) return { runs: [], requests: [] };
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as Partial<Snapshot>).runs) ||
    !Array.isArray((parsed as Partial<Snapshot>).requests)
  ) {
    throw new TypeError("An Ask Human store snapshot holds runs and requests.");
  }
  return parsed as Snapshot;
}

function revisionMatches(
  current: { readonly revision: number } | undefined,
  expected: number | undefined,
): boolean {
  return expected === undefined ? current === undefined : current?.revision === expected;
}

export function createInMemoryAskHumanStore(snapshot?: string): InMemoryAskHumanStore {
  const loaded = parseSnapshot(snapshot);
  const runs = new Map(loaded.runs.map((run) => [runId(run), copy(run)]));
  const requests = new Map(loaded.requests.map((record) => [record.requestId, copy(record)]));
  // Insertion order is creation order, so "latest" and "oldest first" need no clock.
  const conflicts = (change: AskHumanCommit): boolean =>
    (change.run !== undefined &&
      !revisionMatches(runs.get(runId(change.run.next)), change.run.expectedRevision)) ||
    change.requests.some(
      (write) => !revisionMatches(requests.get(write.next.requestId), write.expectedRevision),
    );
  return {
    readRun: (key): Promise<AskHumanRunRecord | undefined> =>
      Promise.resolve(copyOrUndefined(runs.get(runId(key)))),
    readRequest: (requestId): Promise<AskHumanRequestRecord | undefined> =>
      Promise.resolve(copyOrUndefined(requests.get(requestId))),
    findSettled: (key, repeatDigest): Promise<AskHumanRequestRecord | undefined> => {
      const matches = [...requests.values()].filter(
        (record) =>
          record.surface === key.surface &&
          record.runId === key.runId &&
          record.repeatDigest === repeatDigest &&
          record.settlement !== undefined,
      );
      return Promise.resolve(copyOrUndefined(matches.at(-1)));
    },
    listOpen: (surface: AskHumanSurface): Promise<readonly AskHumanRequestRecord[]> =>
      Promise.resolve(
        [...requests.values()]
          .filter((record) => record.surface === surface && record.settlement === undefined)
          .map(copy),
      ),
    commit: (change): Promise<"committed" | "conflict"> => {
      if (conflicts(change)) return Promise.resolve("conflict");
      if (change.run !== undefined) runs.set(runId(change.run.next), copy(change.run.next));
      for (const write of change.requests) requests.set(write.next.requestId, copy(write.next));
      return Promise.resolve("committed");
    },
    snapshot: (): string =>
      JSON.stringify({ runs: [...runs.values()], requests: [...requests.values()] }),
  };
}

function copyOrUndefined<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : copy(value);
}
