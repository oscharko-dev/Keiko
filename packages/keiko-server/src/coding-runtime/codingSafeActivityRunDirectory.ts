import {
  createCodingSafeActivityProjection,
  type CodingSafeActivityProjection,
  type CodingSafeActivityProjectionOptions,
} from "./codingSafeActivityProjection.js";

export interface CodingSafeActivityRunScope {
  readonly projection: CodingSafeActivityProjection;
  readonly bind: (runId: string) => void;
  readonly unbind: (runId: string) => void;
  /** Retire a routing alias while the stable view is ready for its next run. */
  readonly forget: (runId: string) => void;
}

/**
 * The backend looks up content by run ID. A Workbench keeps an initially empty subscription feed
 * and binds it to the run it displays as that run is admitted.
 */
export function createCodingSafeActivityRunDirectory(
  options: CodingSafeActivityProjectionOptions,
): {
  readonly projection: CodingSafeActivityProjection;
  readonly forWorkbench: () => CodingSafeActivityRunScope;
} {
  const defaultProjection = createCodingSafeActivityProjection(options);
  const runs = new Map<string, CodingSafeActivityProjection>();
  let scoped = false;
  const lookup = (runId: string): CodingSafeActivityProjection | undefined =>
    scoped ? runs.get(runId) : defaultProjection;
  return {
    projection: runProjection(lookup, defaultProjection, () =>
      scoped ? new Set(runs.values()) : [defaultProjection],
    ),
    forWorkbench: (): CodingSafeActivityRunScope => {
      scoped = true;
      const windowProjection = createCodingSafeActivityProjection(options);
      return {
        projection: windowProjection,
        bind: (runId): void => {
          if (runs.has(runId)) throw new Error("safe-activity-run-already-bound");
          runs.set(runId, windowProjection);
        },
        unbind: (runId): void => {
          if (runs.get(runId) !== windowProjection) return;
          windowProjection.purge(runId, "workspace-switch");
          runs.delete(runId);
        },
        forget: (runId): void => {
          if (runs.get(runId) === windowProjection) runs.delete(runId);
        },
      };
    },
  };
}

function runProjection(
  lookup: (runId: string) => CodingSafeActivityProjection | undefined,
  defaultProjection: CodingSafeActivityProjection,
  projections: () => Iterable<CodingSafeActivityProjection>,
): CodingSafeActivityProjection {
  return {
    open: (input): void => {
      lookup(input.runId)?.open(input);
    },
    beginModelStep: (runId) => lookup(runId)?.beginModelStep?.(runId),
    ingest: (runId, signal) => lookup(runId)?.ingest(runId, signal) ?? false,
    recordDrop: (runId, reason): void => {
      lookup(runId)?.recordDrop(runId, reason);
    },
    recordDrops: (runId, reason, count): void => {
      lookup(runId)?.recordDrops(runId, reason, count);
    },
    purge: (runId, reason): void => {
      lookup(runId)?.purge(runId, reason);
    },
    purgeAll: (reason, correlationId): void => {
      for (const feed of projections()) feed.purgeAll(reason, correlationId);
    },
    markUnavailable: (runId): void => {
      lookup(runId)?.markUnavailable(runId);
    },
    pauseExpiry: (runId): void => {
      lookup(runId)?.pauseExpiry(runId);
    },
    resumeExpiry: (runId): void => {
      lookup(runId)?.resumeExpiry(runId);
    },
    interrupt: (runId, reason): void => {
      lookup(runId)?.interrupt(runId, reason);
    },
    currentContent: (runId) =>
      (runId === undefined ? defaultProjection : lookup(runId))?.currentContent(runId) ?? null,
    answerText: (runId, messageId) => lookup(runId)?.answerText(runId, messageId),
    answerPage: (runId, request) => lookup(runId)?.answerPage(runId, request) ?? null,
    toolDetail: (runId, callId) => lookup(runId)?.toolDetail(runId, callId) ?? null,
    sentPicture: (runId, messageId, index) =>
      lookup(runId)?.sentPicture(runId, messageId, index) ?? null,
    subscribeContent: defaultProjection.subscribeContent.bind(defaultProjection),
  };
}
