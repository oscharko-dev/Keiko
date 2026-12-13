import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";

export interface CodingRunControlDirectory<Control> {
  readonly forRun: (runId: string) => Control | undefined;
  readonly entries: () => Iterable<readonly [string, Control]>;
  readonly retire: (runId: string) => void;
  readonly restore: (snapshots: CodingRuntimeSnapshotStore, control: Control) => void;
  readonly track: (
    snapshots: CodingRuntimeSnapshotStore,
    owner: () => Control,
    admitted?: () => void,
  ) => CodingRuntimeSnapshotStore;
}

function trackRunControls<Control>(
  runs: Map<string, Control>,
  forget: (runId: string) => void,
  snapshots: CodingRuntimeSnapshotStore,
  owner: () => Control,
  admitted: (() => void) | undefined,
): CodingRuntimeSnapshotStore {
  const assign = (
    write: () => ReturnType<CodingRuntimeSnapshotStore["create"]>,
  ): ReturnType<CodingRuntimeSnapshotStore["create"]> => {
    const control = owner();
    const snapshot = write();
    runs.set(snapshot.runId, control);
    admitted?.();
    return snapshot;
  };
  const createWithHistory = snapshots.createWithHistory;
  return {
    ...snapshots,
    create: (initial, releases) => assign(() => snapshots.create(initial, releases)),
    ...(createWithHistory === undefined
      ? {}
      : {
          createWithHistory: (initial, taskId, releases) =>
            assign(() => createWithHistory(initial, taskId, releases)),
        }),
    delete: (runId): void => {
      snapshots.delete(runId);
      forget(runId);
    },
    deletePruned: (runIds): void => {
      snapshots.deletePruned(runIds);
      for (const runId of runIds) {
        if (snapshots.get(runId) === undefined) forget(runId);
      }
    },
  };
}

/** Routes operations to a live controller while the durable ledger retains the run. */
export function createCodingRunControlDirectory<Control>(
  pruned?: (runId: string) => void,
): CodingRunControlDirectory<Control> {
  const runs = new Map<string, Control>();
  const forget = (runId: string): void => {
    runs.delete(runId);
    pruned?.(runId);
  };
  return {
    forRun: (runId) => runs.get(runId),
    entries: () => runs.entries(),
    retire: (runId): void => {
      runs.delete(runId);
    },
    restore: (snapshots, control): void => {
      for (const { runId } of snapshots.listRecentActive()) runs.set(runId, control);
    },
    track: (snapshots, owner, admitted) =>
      trackRunControls(runs, forget, snapshots, owner, admitted),
  };
}
