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
