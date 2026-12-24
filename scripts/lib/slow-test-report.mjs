// Names the tests that used most of their time limit, before they fail a pull request by chance.
// Only a run that loads a reporter names them: ci.yml's coverage runs and those of its browser
// journeys whose configuration lists one. The configurations bound by committed evidence list none
// (update-ui #1696, editor debugging #2348, workspace performance).
//
// It reports and never blocks, on measured numbers: across four CI runs of the same tests
// (2026-12-23) the same test took up to 2.4 times as long (median 1.6 times), and of 18 tests that
// passed 60 % of their limit at least once only 3 did so in every run. A blocking threshold would
// therefore be a random red of its own. It reads the durations of the run that just happened, so no
// test runs twice.

import { appendFileSync } from "node:fs";
import { relative } from "node:path";

const SLOW_TEST_SHARE = 0.6;
const TITLE = "Test near its time limit";

/** A test that ran and used more than {@link SLOW_TEST_SHARE} of its own limit. */
export function isNearLimit(durationMs, limitMs) {
  return limitMs > 0 && durationMs > limitMs * SLOW_TEST_SHARE;
}

const seconds = (ms) => (ms / 1_000).toFixed(1);
// Vitest gives one duration for the body and its hooks, although hooks have limits of their own.
const hooks = ({ withHooks }) => (withHooks ? ", hooks included" : "");
const share = ({ durationMs, limitMs }) => Math.round((durationMs / limitMs) * 100);

// GitHub workflow commands end at a line break and split properties at `,` and `:`.
const data = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const property = (text) => data(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

export function slowTestLine(slow) {
  const took = `took ${seconds(slow.durationMs)} s of ${seconds(slow.limitMs)} s (${String(share(slow))} %)`;
  const message = data(`${slow.name} ${took}${hooks(slow)}`);
  return `::warning file=${property(slow.file)},title=${property(TITLE)}::${message}`;
}

// A test's name is free text: it must neither add a column nor break the row.
const cell = (text) => text.replaceAll("|", String.raw`\|`).replaceAll(/\r\n?|\n/gu, " ");

function tableRow(slow) {
  const times = `${seconds(slow.durationMs)} s${hooks(slow)} | ${seconds(slow.limitMs)} s`;
  return `| ${String(share(slow))} % | ${times} | ${slow.file} | ${cell(slow.name)} |`;
}

/** Writes one annotation per slow test, slowest share first, and lists them in the job summary. */
export function publishSlowTests(found, { log = console.log, env = process.env } = {}) {
  const slowest = [...found].sort((a, b) => share(b) - share(a));
  for (const slow of slowest) log(slowTestLine(slow));
  if (slowest.length === 0 || !env.GITHUB_STEP_SUMMARY) return;
  const rows = slowest.map(tableRow);
  const table = [`### ${TITLE}`, "", "| Used | Took | Limit | File | Test |"];
  table.push("| --- | --- | --- | --- | --- |", ...rows, "");
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, table.join("\n"));
  } catch (error) {
    // A report never turns a run red; the annotations above already carry every name.
    const reason = data(`job summary not written: ${error.code}`);
    log(`::warning title=${property(TITLE)}::${reason}`);
  }
}

/** The slow tests of a finished vitest run. */
export function slowVitestTests(modules, root = process.cwd()) {
  return modules.flatMap((module) => {
    const file = relative(root, module.moduleId).replaceAll("\\", "/");
    return [...module.children.allTests()].flatMap((test) => {
      const durationMs = test.diagnostic()?.duration ?? 0;
      const limitMs = test.options.timeout ?? 0;
      return isNearLimit(durationMs, limitMs)
        ? [{ file, name: test.fullName, durationMs, limitMs, withHooks: true }]
        : [];
    });
  });
}
