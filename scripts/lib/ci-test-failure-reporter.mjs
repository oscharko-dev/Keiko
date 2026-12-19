import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { compareStrings } from "./compare-strings.mjs";

// A full control reports paths only. Assertion text, stdout, arguments and stack
// frames are never copied into the cross-run evidence.
export default class TestFailureReporter {
  onTestRunEnd(modules) {
    const paths = modules
      .filter((module) => module.state() === "failed")
      .map((module) => relative(process.cwd(), module.moduleId).replaceAll("\\", "/"));
    mkdirSync(dirname(process.env.KEIKO_TEST_FAILURE_REPORT), { recursive: true });
    writeFileSync(
      process.env.KEIKO_TEST_FAILURE_REPORT,
      JSON.stringify([...new Set(paths)].sort(compareStrings)),
    );
  }
}
