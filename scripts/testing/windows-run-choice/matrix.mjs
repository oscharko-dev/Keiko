import { join, dirname } from "node:path";
import { mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { MODES } from "../coding-workbench-lab/lab-common.mjs";
import { seed } from "./fixture.mjs";
import { receipt } from "./proof.mjs";
import { stage } from "./pack.mjs";
import { execute, assertIdentity } from "./run.mjs";
import { writeHistory, readHistory, setLegacyValue } from "./update.mjs";
import { inspectHost, validateHost } from "./host.mjs";
import { task } from "./journey.mjs";
import { URL } from "node:url";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { platformRuntimePackageName } from "../../release-workspace-policy.mjs";

const windows = process.platform === "win32";
function oldInstallation(project) {
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "upgrade-lab", private: true }),
  );
  const pkg = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  ).name;
  const npm =
    process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  execFileSync(
    process.execPath,
    [
      npm,
      "install",
      pkg + "@1.13.0",
      "--include=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    { cwd: project, stdio: "ignore" },
  );
  const previous = JSON.parse(
    readFileSync(join(project, "node_modules", pkg, "package.json"), "utf8"),
  );
  if (previous.name !== pkg || previous.version !== "1.13.0") throw new Error("baseline");
}

async function exercise(inputContext) {
  const { scratch, mode, profile, host, report, candidate, baseline, version, legacy, scenario } =
    inputContext;
  const repo = join(scratch, profile);
  const stateDir = join(scratch, profile + "-state");
  seed(repo);
  const input = {
    repo,
    stateDir,
    project: candidate,
    mode,
    version,
    initial: true,
    policy: scenario,
    // SECURITY-SHELL-OK: the PowerShell version handed to the scripted model, not a spawn option.
    shell: host.shell,
    target: host.target,
  };
  let chat;
  if (legacy !== undefined) {
    report.stage = "old-release";
    chat = await execute(
      { ...input, project: baseline, version: undefined, baseline: true, resume: writeHistory },
      report,
    );
    setLegacyValue(stateDir, repo, legacy);
  }
  const observation = await execute(input, report);
  report.stage = "restart";
  await execute(
    {
      ...input,
      initial: false,
      resume: async (ctx) => {
        if (chat) report.check("legacy", await readHistory(ctx.page, chat));
        const run = await task(ctx, "history");
        if (!run.turn.finished || run.prompts !== 0 || ctx.helperQuestions !== 0)
          throw new Error("restart");
      },
    },
    report,
  );
  return compare(mode, scenario, observation, legacy, report);
}

function compare(mode, scenario, observation, legacy, report) {
  const actual = observation.approvals;
  const reference = mode.id === MODES[0].id ? [4, 1, 1] : [0, 0, 0];
  // The Mac reference counts the shared commands. A rejected script adds an
  // attempt. The Windows policy asks for unclassified or explicitly suffixed
  // starters in Supervised workspace even after project trust.
  const refused = scenario === "AllSigned";
  const extraAttempt = refused && mode.id === MODES[0].id ? 1 : 0;
  const windowsAsks =
    windows && mode.id === "supervised-coding" ? (refused ? [2, 1, 1] : [0, 1, 0]) : [0, 0, 0];
  const wanted = reference.map((n, i) => n + windowsAsks[i] + (i === 0 ? extraAttempt : 0));
  report.reference = { reference, actual, extraAttempt, windowsAsks, wanted };
  report.check(
    "macApprovalParity",
    actual.length === wanted.length && actual.every((n, i) => n === wanted[i]),
  );
  return {
    tools: observation.tools,
    approvals: actual,
    macApprovals: reference,
    extraAttempt,
    windowsAsks,
    grants: observation.grants,
    scriptPrompts: observation.trustPrompts,
    // SECURITY-SHELL-OK: the recorded shell-tool observation, not a spawn option.
    shell: observation.shell,
    mode: mode.id,
    legacy:
      legacy === undefined ? undefined : { standalone: legacy, source: "1.13.0", schema: 116 },
  };
}

function noteFailure(run, error) {
  run.failure = Object.hasOwn(run.results, error.message) ? error.message : run.stage;
  if (run.failure === "workbench")
    run.failure =
      Object.keys(run.results).find((key) => run.results[key].actual === "failed") ?? run.failure;
  if (
    [
      "missing Windows instruction",
      "script refusal missing",
      "tool sequence",
      "notice result",
      "first notice missing",
      "unfinished turn",
      "ambiguous permission",
      "unscripted permission",
      "late trust",
      "revert did not settle",
      "permission refused",
      "tool-missing",
      "tool-result",
      "tool-order",
      "early terminal",
      "trust",
    ].includes(error.message)
  )
    run.reason = error.message;
  if (!windows)
    console.error(
      "Mac reference stage",
      run.stage,
      error.name,
      String(error.message).slice(0, 110),
    );
  process.exitCode = 1;
}
async function runCase({
  mode,
  lane,
  report,
  save,
  scratch,
  scenario,
  host,
  candidate,
  baseline,
  build,
}) {
  const profile = mode.id + "-" + lane;
  const run = report.rows[profile];
  report.stage = profile;
  run.mode = mode.id;
  run.lane = lane;
  if (lane.startsWith("upgrade"))
    run.previous = { version: "1.13.0", schema: 116, standalone: Number(lane.at(-1)) };
  save();
  try {
    if (!build.packed) throw new Error("pack");
    run.observed = await exercise({
      scratch,
      mode,
      profile,
      host,
      report: run,
      candidate,
      baseline,
      version: build.runtime.opencodeVersion,
      legacy: lane.startsWith("upgrade") ? Number(lane.at(-1)) : undefined,
      scenario,
    });
    if (!run.complete()) throw new Error("incomplete");
    run.stage = "complete";
  } catch (error) {
    noteFailure(run, error);
  }
  save();
}
function expectedInstall(scratch, runtime) {
  const name = platformRuntimePackageName("windows-x64");
  return {
    installed: join(scratch, "candidate", "node_modules", name),
    helperDigest: runtime.helperDigest,
  };
}
export async function matrix({ scratch, scenario, host, report, save }) {
  const candidate = join(scratch, "candidate");
  const baseline = join(scratch, "previous");
  report.stage = "pack";
  const build = stage(candidate, { portable: !windows });
  if (windows) assertIdentity(build);
  report.identity = build;
  if (windows) {
    const { observeRules } = await import("./conditions.mjs");
    report.rules = observeRules(report.lane, expectedInstall(scratch, build.runtime));
  }
  const lanes = report.lanes;
  if (lanes.includes("upgrade0")) oldInstallation(baseline);
  for (const mode of MODES)
    for (const lane of lanes) {
      await runCase({
        mode,
        lane,
        report,
        save,
        scratch,
        scenario,
        host,
        candidate,
        baseline,
        build,
      });
    }
}
function createRows(lanes) {
  const rows = {};
  for (const mode of MODES)
    for (const lane of lanes) {
      rows[mode.id + "-" + lane] = receipt({ mode, windows, upgrade: lane.startsWith("upgrade") });
    }
  return rows;
}

function validateMacInputs(scenario, lane) {
  if (process.platform !== "darwin" || scenario !== "macOS" || lane !== "plain")
    throw new Error("platform");
}
function options(scenario, lane, receiptPath, flags) {
  if (!["plain", "helper", "ripgrep", "upgrade"].includes(lane)) throw new Error("lane");
  if (!windows) validateMacInputs(scenario, lane);
  const lanes = lane === "upgrade" ? ["upgrade0", "upgrade1"] : [lane];
  if (!receiptPath || !["Undefined", "AllSigned", "macOS"].includes(scenario))
    throw new Error("arguments");
  if (flags.some((key) => !["--allow-unelevated-admin", "--pwsh7"].includes(key)))
    throw new Error("flag");
  return lanes;
}

function fail(report, error) {
  if (!windows)
    console.error("Mac reference", report.stage, error.name, String(error.message).slice(0, 120));
  report.failure = report.stage;
  if (
    [
      "account",
      "company-policy",
      "default-policy",
      "enforcement unavailable",
      "rule did not deny",
      "shell",
      "pwsh installed, select --pwsh7",
      "baseline rules",
      "execution refusal missing",
      "installed executable mismatch",
      "block event missing",
      "block log unreadable",
    ].includes(error.message)
  )
    report.cause = error.message;
  process.exitCode = 1;
}
function verifyAfter(sdk, scratch, lane, host, report, admin, shell) {
  if (windows) {
    report.rulesAfter = sdk.observeRules(lane, expectedInstall(scratch, report.identity.runtime));
    if (JSON.stringify(report.rules) !== JSON.stringify(report.rulesAfter))
      throw new Error("application policy changed");
  }
  if (windows) {
    const after = inspectHost(admin, shell);
    report.policyUnchanged = Object.entries(after).every(([key, value]) => host[key] === value);
    if (!report.policyUnchanged) throw new Error("policy changed");
  }
}

async function qualify({ scratch, scenario, report, save, lane, flags }) {
  const admin = flags.includes("--allow-unelevated-admin");
  const shell = flags.includes("--pwsh7") ? 7 : 5;
  const host = windows ? inspectHost(admin, shell) : {};
  report.host = host;
  if (windows) {
    validateHost(host, scenario);
    if (shell !== host.shell || process.arch !== "x64") throw new Error("shell");
  }
  host.target = windows ? "windows-x64" : "macos-" + process.arch;
  save();
  const sdk = await import("./conditions.mjs");
  report.lane = lane;
  await matrix({ scratch, scenario, host, report, save });
  verifyAfter(sdk, scratch, lane, host, report, admin, shell);
  report.complete = Object.values(report.rows).every(
    (item) => item.complete() && item.stage === "complete",
  );
  if (!report.complete) throw new Error("open cases");
  report.stage = "complete";
}
export async function main([scenario, lane, receiptPath, ...flags]) {
  const lanes = options(scenario, lane, receiptPath, flags);
  const fd = await import("node:fs");
  const handle = fd.openSync(receiptPath, "wx");
  fd.closeSync(handle);
  const source = (arg) =>
    windows
      ? arg === "HEAD"
        ? process.env.CW38_COMMIT
        : process.env.CW38_TREE
      : execFileSync("git", ["rev-parse", "--verify", arg], { encoding: "utf8" }).trim();
  const report = {
    scenario,
    head: source("HEAD"),
    tree: source("HEAD^{tree}"),
    stage: "preflight",
    lanes,
    rows: createRows(lanes),
    complete: false,
  };
  const save = () => writeFileSync(receiptPath, JSON.stringify(report, null, 2));
  const scratch = mkdtempSync(join(realpathSync(homedir()), "cw38-"));
  try {
    await qualify({ scratch, scenario, report, save, lane, flags });
  } catch (error) {
    fail(report, error);
  } finally {
    save();
    if (report.stage === "complete") rmSync(scratch, { recursive: true, force: true });
    else console.error("Retained private case files:", scratch);
  }
}
if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
