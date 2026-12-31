/** Told that an upgrade of stored data begins; returns what to call when it has ended. */
export type DataUpgradeObserver = () => () => void;

let upgradeObserver: DataUpgradeObserver | undefined;

/**
 * Process-wide notice around every upgrade of data that is already there. The upgrade runs in one
 * transaction and blocks its process, so ending it early undoes it and the next start begins again.
 * A starting UI process registers an observer to tell its launcher that it is working. `undefined`
 * removes the observer. An observer must not throw: it must never change whether the upgrade runs.
 */
export function setDataUpgradeObserver(observer: DataUpgradeObserver | undefined): void {
  upgradeObserver = observer;
}

/** Every store runs its upgrade of existing data through this. */
export function duringDataUpgrade<T>(work: () => T): T {
  const ended = upgradeObserver?.();
  try {
    return work();
  } finally {
    ended?.();
  }
}
