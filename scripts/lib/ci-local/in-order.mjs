/**
 * Runs an asynchronous step for each item, one after another, and returns the answers in order. The
 * first step that fails ends the row: no later one starts.
 */
export function inOrder(items, step) {
  return [...items].reduce(
    (previous, item) => previous.then(async (done) => [...done, await step(item)]),
    Promise.resolve([]),
  );
}
