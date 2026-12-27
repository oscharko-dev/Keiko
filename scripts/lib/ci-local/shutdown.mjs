// Ends a local CI run on Ctrl-C (docs/qa/local-ci.md).

const SIGNALS = Object.freeze({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 });

/**
 * Keeps the run alive when its output is closed, as `| head` or Ctrl-C with `| tee` does. The logs and
 * the record are on disk; ending on the lost line would leave the containers behind.
 */
export function surviveClosedOutput() {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error) => {
      if (!["EPIPE", "EIO"].includes(error.code)) throw error;
    });
  }
}

/**
 * Runs `end` once, whoever asks first: the finished run or a signal. After a signal the process exits
 * as soon as `end` is done. Repeated signals change nothing, because interrupting the clean-up would
 * leave the containers behind that it removes.
 */
export function createShutdown(end, print) {
  let ending;
  const dispose = () => (ending ??= end());
  let stopping = false;
  for (const [signal, code] of Object.entries(SIGNALS)) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      print("Stopping: removing this run's containers. This takes a few seconds.");
      void dispose()
        .catch((error) => print(error.message))
        .finally(() => process.exit(code));
    });
  }
  return dispose;
}
