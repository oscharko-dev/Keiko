import type { CodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts";
import type { CodingRuntimeHost } from "./codingRuntimeControlPlane.js";
import type { CodingRuntimeManager } from "./codingRuntimeManager.js";
import { isIncompleteRollback } from "./codingRuntimeRefusalEscalation.js";
import type { CodingRuntimeEditOutcomeObserver } from "./codingToolFacadePorts.js";
import type { CodingSafeActivityRunScope } from "./codingSafeActivityRunDirectory.js";

interface RunOwner {
  runId?: string | undefined;
  receive?: ((event: CodingWorkbenchRuntimeEvent) => void) | undefined;
  verified?: ((runId: string) => void) | undefined;
  edits?: CodingRuntimeEditOutcomeObserver | undefined;
  recordRollbackIncomplete?: CodingRuntimeEditOutcomeObserver["recordRollbackIncomplete"];
  readonly feedScope: CodingSafeActivityRunScope | undefined;
}

interface ActivityView {
  readonly feedScope: CodingSafeActivityRunScope | undefined;
  readonly publishOnLaunch: boolean;
  runId?: string | undefined;
}

export interface LocalCodingRunView {
  readonly projection: CodingRuntimeHost["safeActivityProjection"];
  readonly restore: (runId: string) => void;
  readonly forRun: () => {
    readonly host: CodingRuntimeHost;
    readonly showAdmittedRun: () => void;
    readonly releaseUnadmitted: () => void;
  };
}

export interface LocalCodingRunHost {
  /** The existing control plane for callers that supply a singleton runtime. */
  readonly forInjectedSingleton: () => CodingRuntimeHost;
  readonly forBootstrap: () => CodingRuntimeHost;
  readonly forView: () => LocalCodingRunView;
  readonly retireController: (runId: string) => boolean;
  readonly forget: (runId: string) => void;
}

/** Shares local runtime resources while keeping each run's callbacks attached to its owner. */
export function createLocalCodingRunHost(host: CodingRuntimeHost): LocalCodingRunHost {
  const owners = new Map<string, RunOwner>();
  let notifySettled: RunOwner["verified"];
  const manager = host.createManager((event) => {
    owners.get(event.runId)?.receive?.(event);
  });
  host.attachVerifiedHeadNotifier?.((runId) => {
    (owners.get(runId)?.verified ?? notifySettled)?.(runId);
  });
  host.attachEditOutcomeObserver?.(routeEditOutcomes(owners));
  const forget = (runId: string): void => {
    owners.get(runId)?.feedScope?.unbind(runId);
    owners.delete(runId);
  };
  return {
    forInjectedSingleton: (): CodingRuntimeHost => {
      const feedScope = host.scopeSafeActivityProjection?.();
      return scopedHost(host, manager, owners, { feedScope, publishOnLaunch: true }, { feedScope });
    },
    forBootstrap: () => ({
      ...scopedHost(
        host,
        manager,
        owners,
        { feedScope: undefined, publishOnLaunch: false },
        { feedScope: undefined },
      ),
      safeActivityProjection: undefined,
      attachVerifiedHeadNotifier: (notify): void => {
        notifySettled = notify;
      },
    }),
    forView: () => createLocalCodingRunView(host, manager, owners, forget),
    retireController: (runId): boolean => {
      if (manager.health(runId).status !== "stopped") return false;
      retireOwner(owners, runId);
      return true;
    },
    forget,
  };
}

function retireOwner(owners: Map<string, RunOwner>, runId: string): void {
  const owner = owners.get(runId);
  if (owner !== undefined)
    owners.set(runId, {
      feedScope: owner.feedScope,
      recordRollbackIncomplete:
        owner.edits?.recordRollbackIncomplete ?? owner.recordRollbackIncomplete,
    });
}

function createLocalCodingRunView(
  host: CodingRuntimeHost,
  manager: CodingRuntimeManager,
  owners: Map<string, RunOwner>,
  forget: (runId: string) => void,
): LocalCodingRunView {
  const feedScope = host.scopeSafeActivityProjection?.();
  const view: ActivityView = { feedScope, publishOnLaunch: false };
  return {
    projection: feedScope?.projection ?? host.safeActivityProjection,
    restore: (runId): void => {
      feedScope?.bind(runId);
      feedScope?.projection.markUnavailable(runId);
      view.runId = runId;
    },
    forRun: (): ReturnType<LocalCodingRunView["forRun"]> => {
      const owner: RunOwner = { feedScope };
      return {
        host: scopedHost(host, manager, owners, view, owner),
        showAdmittedRun: (): void => {
          if (owner.runId !== undefined) presentRun(view, owner.runId);
        },
        releaseUnadmitted: (): void => {
          if (owner.runId !== undefined) forget(owner.runId);
        },
      };
    },
  };
}

function presentRun(view: ActivityView, runId: string): void {
  if (view.runId !== undefined && view.runId !== runId) view.feedScope?.forget(view.runId);
  view.runId = runId;
}

function scopedHost(
  host: CodingRuntimeHost,
  manager: CodingRuntimeManager,
  owners: Map<string, RunOwner>,
  view: ActivityView,
  owner: RunOwner,
): CodingRuntimeHost {
  const authority = host.gitDeliveryAuthority;
  return {
    ...host,
    createManager: (receive): CodingRuntimeManager => {
      owner.receive = receive;
      return {
        ...manager,
        health: () =>
          owner.runId === undefined ? { status: "stopped" } : manager.health(owner.runId),
      };
    },
    launchResolver: attachRunOwner(host.launchResolver, owners, owner, view),
    safeActivityProjection: view.feedScope?.projection ?? host.safeActivityProjection,
    gitDeliveryAuthority: authority && {
      current: (nowIso, runId = owner.runId) =>
        runId === undefined ? undefined : authority.current(nowIso, runId),
    },
    attachVerifiedHeadNotifier: (verified): void => {
      owner.verified = verified;
    },
    attachEditOutcomeObserver: (edits): void => {
      owner.edits = edits;
    },
  };
}

function attachRunOwner(
  launch: CodingRuntimeHost["launchResolver"],
  owners: Map<string, RunOwner>,
  owner: RunOwner,
  view: ActivityView,
): CodingRuntimeHost["launchResolver"] {
  const feeds = view.feedScope;
  return {
    ...launch,
    resolve: (request): ReturnType<CodingRuntimeHost["launchResolver"]["resolve"]> => {
      if (owners.has(request.runId)) throw new Error("active-run-conflict");
      owners.set(request.runId, owner);
      try {
        feeds?.bind(request.runId);
        const material = launch.resolve(request);
        if (owner.runId !== undefined) retireOwner(owners, owner.runId);
        owner.runId = request.runId;
        if (view.publishOnLaunch) presentRun(view, request.runId);
        return material;
      } catch (error) {
        owners.delete(request.runId);
        feeds?.unbind(request.runId);
        throw error;
      }
    },
  };
}

function routeEditOutcomes(
  owners: ReadonlyMap<string, RunOwner>,
): CodingRuntimeEditOutcomeObserver {
  const observe: CodingRuntimeEditOutcomeObserver = (runId, outcome) => {
    const owner = owners.get(runId);
    if (owner?.edits) owner.edits(runId, outcome);
    else if (isIncompleteRollback(outcome)) owner?.recordRollbackIncomplete?.(runId);
  };
  return Object.assign(observe, {
    recordRollbackIncomplete: (runId: string): void => {
      const owner = owners.get(runId);
      (owner?.edits?.recordRollbackIncomplete ?? owner?.recordRollbackIncomplete)?.(runId);
    },
    verificationRevision: (runId: string) =>
      owners.get(runId)?.edits?.verificationRevision?.(runId),
    verificationBlocked: (
      ...args: Parameters<NonNullable<CodingRuntimeEditOutcomeObserver["verificationBlocked"]>>
    ) => {
      owners.get(args[0])?.edits?.verificationBlocked?.(...args);
    },
    verificationAdmitted: (runId: string) =>
      owners.get(runId)?.edits?.verificationAdmitted?.(runId),
  });
}
