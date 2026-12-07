/**
 * Runs `step` for each item strictly one after the other: the next call starts only after the
 * previous one settled, and a step that rejects ends the walk with that rejection. Git work uses
 * this where the order, the spawn budget or one index lock forbids running the steps in parallel.
 */
export async function eachInSequence<T>(
  items: readonly T[],
  step: (item: T, index: number) => Promise<void>,
): Promise<void> {
  await items.reduce<Promise<void>>(
    (previous, item, index) => previous.then(() => step(item, index)),
    Promise.resolve(),
  );
}

/**
 * Like `eachInSequence`, but gives the event loop a turn before every `every`-th step. Use it where
 * a step reads the file system synchronously: an unbroken chain of such steps runs as microtasks
 * only, so no request, stream frame or abort is served until the last item.
 */
export async function eachInSequenceYielding<T>(
  items: readonly T[],
  every: number,
  step: (item: T, index: number) => Promise<void>,
): Promise<void> {
  await eachInSequence(items, async (item, index) => {
    if (index > 0 && index % every === 0) await yieldToEventLoop();
    await step(item, index);
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
