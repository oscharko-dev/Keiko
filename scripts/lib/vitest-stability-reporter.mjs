import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

function record(event) {
  appendFileSync(process.env.KEIKO_VITEST_STABILITY_JOURNAL, JSON.stringify(event) + "\n");
}

function errorText(error) {
  const seen = new Set();
  const messages = [];
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    messages.push((cause.stack || cause.message || String(cause)).replace(/^Caused by: /u, ""));
  }
  return messages.join("\nCaused by: ");
}

export default class StabilityReporter {
  // The runner passes this module to Vitest, which constructs the reporter in its own process.
  static modulePath = fileURLToPath(import.meta.url);

  onTestModuleQueued(testModule) {
    // Vitest sends this event from the worker before collecting the module. Collection itself
    // can kill the worker, so a report of collected or completed tests alone cannot identify it.
    record({
      event: "started",
      id: testModule.id,
      path: relative(process.cwd(), testModule.moduleId),
    });
  }

  onTestModuleEnd(testModule) {
    record({ event: "finished", id: testModule.id });
  }

  onTestRunEnd(_modules, errors, reason) {
    for (const error of errors) {
      record({ event: "error", message: errorText(error) });
    }
    if (reason === "interrupted") {
      record({ event: "error", message: "Vitest interrupted the run" });
    }
  }
}
