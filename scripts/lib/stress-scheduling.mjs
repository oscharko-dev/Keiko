// Vitest fork preload. React's scheduler captures its host task primitive at import time.
// Yield between the DOM commit and the next host task (including passive effects). React owns
// effect ordering, synchronous act flushes and cleanup throughout.
import { createRequire } from "node:module";
import { setInterval } from "node:timers";

const require = createRequire(import.meta.url);
const immediate = globalThis.setImmediate;
const timeout = globalThis.setTimeout;
try {
  globalThis.setImmediate = (callback, ...args) => timeout(callback, 12, ...args);
  createRequire(require.resolve("react-dom"))("scheduler");
} finally {
  globalThis.setImmediate = immediate;
}

// Short host stalls make timers run late without changing deadlines, fake clocks or handles.
// The fork exits normally even if no test gets as far as teardown.
const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
globalThis.setInterval(() => Atomics.wait(signal, 0, 0, 4), 23).unref();
