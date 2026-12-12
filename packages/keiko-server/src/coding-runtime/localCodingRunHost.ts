import type { CodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts";
import type { CodingRuntimeHost } from "./codingRuntimeControlPlane.js";
import type { CodingRuntimeManager } from "./codingRuntimeManager.js";
import type { CodingRuntimeEditOutcomeObserver } from "./codingToolFacadePorts.js";
import type { CodingSafeActivityRunScope } from "./codingSafeActivityRunDirectory.js";

interface RunOwner {
  runId?: string | undefined;
  receive?: ((event: CodingWorkbenchRuntimeEvent) => void) | undefined;
  verified?: ((runId: string) => void) | undefined;
  edits?: CodingRuntimeEditOutcomeObserver | undefined;
}

export interface LocalCodingRunHost {
  readonly forWorkbench: () => CodingRuntimeHost;
}

/** Shares local runtime resources while keeping each run's callbacks attached to its owner. */
export function createLocalCodingRunHost(host: CodingRuntimeHost): LocalCodingRunHost {
  const owners = new Map<string, RunOwner>();
  const manager = host.createManager((event) => {
    owners.get(event.runId)?.receive?.(event);
  });
  host.attachVerifiedHeadNotifier?.((runId) => {
    owners.get(runId)?.verified?.(runId);
  });
  host.attachEditOutcomeObserver?.(routeEditOutcomes(owners));
  return {
    forWorkbench: () => scopedHost(host, manager, owners),
  };
}

function scopedHost(
  host: CodingRuntimeHost,
  manager: CodingRuntimeManager,
  owners: Map<string, RunOwner>,
): CodingRuntimeHost {
  const owner: RunOwner = {};
  const authority = host.gitDeliveryAuthority;
  const feeds = host.scopeSafeActivityProjection?.();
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
    launchResolver: attachRunOwner(host.launchResolver, owners, owner, feeds),
    safeActivityProjection: feeds?.projection ?? host.safeActivityProjection,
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
  feeds: CodingSafeActivityRunScope | undefined,
): CodingRuntimeHost["launchResolver"] {
  return {
    ...launch,
    resolve: (request): ReturnType<CodingRuntimeHost["launchResolver"]["resolve"]> => {
      if (owners.has(request.runId)) throw new Error("active-run-conflict");
      owners.set(request.runId, owner);
      try {
        feeds?.bind(request.runId);
        const material = launch.resolve(request);
        if (owner.runId !== undefined) {
          owners.delete(owner.runId);
          feeds?.unbind(owner.runId);
        }
        owner.runId = request.runId;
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
    owners.get(runId)?.edits?.(runId, outcome);
  };
  return Object.assign(observe, {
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
