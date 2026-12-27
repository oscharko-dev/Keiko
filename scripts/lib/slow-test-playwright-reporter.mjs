// The Playwright side of slow-test-report.mjs: the same rule for browser journeys.
import { relative } from "node:path";

import { isNearLimit, publishSlowTests } from "./slow-test-report.mjs";

export default class SlowTestReporter {
  #slow = [];

  onTestEnd(test, result) {
    if (!isNearLimit(result.duration, test.timeout)) return;
    this.#slow.push({
      file: relative(process.cwd(), test.location.file).replaceAll("\\", "/"),
      name: test.title,
      durationMs: result.duration,
      limitMs: test.timeout,
    });
  }

  onEnd() {
    publishSlowTests(this.#slow);
  }

  // The line reporter keeps the terminal; this one only adds annotations.
  printsToStdio() {
    return false;
  }
}
