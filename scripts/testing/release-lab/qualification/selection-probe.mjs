import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readJson, repo, scratch } from "./installed.mjs";
import { inventory, reconcile } from "./selection.mjs";
import { check } from "../desktop/proof.mjs";

const config = "tests/e2e/release-lab/qualification/probe.config.mts";

async function probe(mode, options) {
  return scratch((root) => {
    const report = join(root, "report.json");
    const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
    const args = [
      cli,
      "test",
      "--config",
      config,
      "--reporter=json",
      "--output",
      join(root, "output"),
      ...options,
    ];
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      PLAYWRIGHT_JSON_OUTPUT_NAME: report,
      KEIKO_RELEASE_PROBE: mode,
      KEIKO_OS_KEYCHAIN: "off",
    };
    const run = spawnSync(process.execPath, args, { env, cwd: repo, stdio: "ignore" });
    check(run.status === 0, "probe-runner-failed");
    return { report: readJson(report), exitCode: run.status };
  });
}

export async function selectionControl() {
  const filter = ["--grep", "probe positive"];
  const all = (await probe("positive", ["--list"])).report;
  const selected = (await probe("positive", ["--list", ...filter])).report;
  check(inventory(all).size === 2 && inventory(selected).size === 1, "probe-cardinality");
  const pair = reconcile({ all, selected: all, ...(await probe("positive", [])) });
  const mixed = await probe("mixed", []);
  const skipped = reconcile({ all, selected: all, ...mixed });
  const subset = reconcile({ all, selected, ...(await probe("positive", filter)) });
  check(pair.success && subset.success, "probe-positive");
  check(
    mixed.report.stats.skipped === 1 && mixed.report.stats.expected === 1,
    "probe-fault-not-delivered",
  );
  check(
    !skipped.success && skipped.results.filter((item) => item.passed).length === 1,
    "probe-missed-selected-skip",
  );
  return { status: "passed", negativeControl: "passed" };
}
