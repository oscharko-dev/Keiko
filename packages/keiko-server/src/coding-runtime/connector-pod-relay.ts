/** Relay authority ends with the run, including a run already aborted during lease attachment. */
export function bindPodRelayLifetime(runSignal: AbortSignal | undefined): AbortController {
  const lifetime = new AbortController();
  const endRun = (): void => {
    lifetime.abort();
  };
  runSignal?.addEventListener("abort", endRun, { once: true });
  lifetime.signal.addEventListener(
    "abort",
    () => {
      runSignal?.removeEventListener("abort", endRun);
    },
    { once: true },
  );
  if (runSignal?.aborted === true) endRun();
  return lifetime;
}

/** Share a teardown, including a close request re-entered by abort notification. */
export function createPodRelayDisposer<Entry extends object>(
  dispose: (entry: Entry) => Promise<void>,
): (entry: Entry) => Promise<void> {
  const disposals = new WeakMap<Entry, Promise<void>>();
  return (entry): Promise<void> => {
    const existing = disposals.get(entry);
    if (existing !== undefined) return existing;
    const pending = Promise.resolve().then(() => dispose(entry));
    disposals.set(entry, pending);
    return pending;
  };
}
