import { useCallback, useEffect, useId, useSyncExternalStore } from "react";

// There is one Keiko orb in the workspace, however many Help windows are open. The guide that owns it
// shows it; a guide that asks for it takes it over from the one before.
interface OrbOwner {
  readonly guideId: string | null;
  /** The orb was already out when this guide took it, so it changes guides without a new flight. */
  readonly takenOver: boolean;
}

const NOBODY: OrbOwner = { guideId: null, takenOver: false };
let owner = NOBODY;
const listeners = new Set<() => void>();

function setOwner(next: OrbOwner): void {
  owner = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function releaseOrb(guideId: string): void {
  if (owner.guideId === guideId) setOwner(NOBODY);
}

export interface HelpOrbOwnership {
  readonly owned: boolean;
  readonly takenOver: boolean;
  readonly take: () => void;
  readonly release: () => void;
}

/** This guide's claim on the one orb. A guide that goes away gives the orb back. */
export function useHelpOrbOwnership(): HelpOrbOwnership {
  const guideId = useId();
  const current = useSyncExternalStore(
    subscribe,
    () => owner,
    () => NOBODY,
  );
  const take = useCallback((): void => {
    setOwner({ guideId, takenOver: owner.guideId !== null });
  }, [guideId]);
  const release = useCallback((): void => {
    releaseOrb(guideId);
  }, [guideId]);
  useEffect(() => release, [release]);
  const owned = current.guideId === guideId;
  return { owned, takenOver: owned && current.takenOver, take, release };
}
