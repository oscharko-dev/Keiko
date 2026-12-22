#!/usr/bin/env node
// Measures what an in-app update leaves on a Windows machine whose Node.js came from the official
// installer (#4931): a published release is installed with `npm install --global`, started, updated
// through its own update session while the server runs, and restarted. The installed path and
// version are read from disk before and after, never taken from the session's own message.
//
//   node scripts/testing/release-lab/measure-in-app-update.mjs <from-version> <result.json>
//
// The result is printed whatever it is. The exit code is 1 only when the measurement itself broke.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openApiSession } from "../coding-workbench-lab/lab-common.mjs";
import { reservePort } from "../qualify-coding-workbench-customer-shape.mjs";
import { hostCommand } from "./windows-command.mjs";

const PACKAGE = ["@oscharko-dev", "keiko"];
const REGISTRY = "--registry=https://registry.npmjs.org/";
const SETTLED = new Set([
  ...["handoff-pending", "restart-required", "remediation-required"],
  ...["succeeded", "failed", "cancelled"],
]);
const UPDATE_BUDGET_MS = 600_000;

/** A customer's environment: none of the hosted image's npm settings and no inherited Keiko one. */
function customerEnvironment(extra = {}) {
  const kept = Object.entries(process.env).filter(([name]) => !/^(?:npm_|keiko_)/iu.test(name));
  return { ...Object.fromEntries(kept), ...extra };
}

function run(command, args, env = customerEnvironment()) {
  const host = hostCommand(command, args);
  const result = spawnSync(host.command, host.args, {
    encoding: "utf8",
    env,
    // SECURITY-SHELL-OK: hostCommand quotes every argument and refuses what cmd.exe cannot carry.
    shell: host.shell,
    timeout: UPDATE_BUDGET_MS,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function mustRun(command, args, env) {
  const result = run(command, args, env);
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args[0]} failed: ${`${result.stdout}${result.stderr}`.slice(-1500)}`,
    );
  }
  return result.stdout.trim();
}

function versionAt(root) {
  const manifest = join(root, "node_modules", ...PACKAGE, "package.json");
  return existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : "absent";
}

function entriesBelow(root) {
  try {
    return readdirSync(root, { recursive: true });
  } catch {
    return []; // The server removed the folder between the two reads.
  }
}

/** Where npm put a package below the update's own temporary working folder, while that exists. */
function strayInstall() {
  for (const name of readdirSync(tmpdir()).filter((entry) => entry.startsWith("keiko-update-"))) {
    const root = join(tmpdir(), name);
    const entries = entriesBelow(root);
    const suffix = ["node_modules", ...PACKAGE, "package.json"].join(sep);
    const found = entries.find((entry) => entry.endsWith(suffix));
    if (found !== undefined) return found.slice(0, -suffix.length - 1);
  }
  return undefined;
}

async function jsonOf(session, method, path, body) {
  const result = await session.request(method, path, body);
  if (result.status >= 300) {
    throw new Error(`${method} ${path}: HTTP ${result.status} ${JSON.stringify(result.json)}`);
  }
  return result.json;
}

async function followUpdate(session) {
  const deadline = Date.now() + UPDATE_BUDGET_MS;
  let stray;
  while (Date.now() < deadline) {
    stray = strayInstall() ?? stray;
    const status = await jsonOf(session, "GET", "/api/update/session");
    const current = status.activeSession ?? status.lastSession;
    if (current !== undefined && SETTLED.has(current.phase)) return { current, stray };
    await sleep(200);
  }
  throw new Error("the update session did not settle");
}

function installedProduct(from, env) {
  const prefix = mustRun("npm", ["prefix", "--global"], env);
  mustRun("npm", ["install", "--global", REGISTRY, `${PACKAGE.join("/")}@${from}`], env);
  return prefix;
}

async function startableServer(prefix) {
  const stateDir = join(mkdtempSync(join(homedir(), "keiko-update-lab-")), "state");
  const port = await reservePort();
  const secret = randomBytes(32).toString("hex");
  const env = customerEnvironment({
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret,
  });
  const bin = join(prefix, "node_modules", ...PACKAGE, "dist", "cli", "index.js");
  const target = ["--host", "127.0.0.1", "--port", String(port), "--state-dir", stateDir];
  return {
    start: () => mustRunNode([bin, "start", ...target, "--no-open"], env),
    stop: () => mustRunNode([bin, "stop", ...target], env),
    pair: () =>
      openApiSession(`http://127.0.0.1:${port}`, {
        KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret,
      }),
  };
}

/** Runs the update the Update window would start and returns what it reported and left behind. */
async function updateInApp(session, prefix) {
  const report = await jsonOf(session, "POST", "/api/update/preflight/check", {});
  const offered = report.targetVersion ?? null;
  if (report.candidate === undefined) return { offered, blockers: report.blockers ?? [] };
  const { candidateId, confirmationDigest, executionToken } = report.candidate;
  await jsonOf(session, "POST", "/api/update/session", {
    candidateId,
    confirmationDigest,
    executionToken,
  });
  const { current, stray } = await followUpdate(session);
  return {
    offered,
    sessionPhase: current.phase,
    sessionFailure: current.failureReason,
    sessionMessage: current.message,
    sessionLog: current.logs ?? null,
    // The server removes the folder with the update's end, so a miss is not a proof of absence.
    strayInstallBelowWorkingFolder: stray ?? "not observed",
    installedAfterUpdate: versionAt(prefix),
  };
}

/** The command a person runs instead, first over the running server and then with it stopped. */
function updateByHand(server, prefix, offered, env) {
  const install = () => {
    const { status } = run(
      "npm",
      ["install", "--global", REGISTRY, `${PACKAGE.join("/")}@${offered}`],
      env,
    );
    return { exit: status, installed: versionAt(prefix) };
  };
  const whileRunning = install();
  server.stop();
  return { whileRunning, whileStopped: install() };
}

const INSTALLED_PHASES = new Set(["restart-required", "succeeded"]);

function verdictOf(update) {
  if (update.sessionPhase === undefined) return "no-update-offered";
  if (!INSTALLED_PHASES.has(update.sessionPhase)) return "update-failed";
  return update.installedAfterUpdate === update.offered ? "update-installed" : "update-lost";
}

/** What the person sees after the restart, and whether the manual command repairs the machine. */
async function afterwards(server, prefix, offered, env) {
  server.stop();
  server.start();
  const report = await jsonOf(await server.pair(), "POST", "/api/update/preflight/check", {});
  return {
    runningAfterRestart: report.currentVersion ?? null,
    byHand: updateByHand(server, prefix, offered, env),
  };
}

async function measure(from, publish) {
  const env = customerEnvironment();
  const prefix = installedProduct(from, env);
  const base = { from, prefix: prefix.replace(homedir(), "<home>"), installed: versionAt(prefix) };
  const server = await startableServer(prefix);
  server.start();
  try {
    const update = await updateInApp(await server.pair(), prefix);
    const measured = { ...base, ...update, verdict: verdictOf(update) };
    // Published first: a machine the manual step breaks must not take the measurement with it.
    publish(measured);
    if (update.sessionPhase === undefined) return;
    publish({ ...measured, ...(await afterwards(server, prefix, update.offered, env)) });
  } finally {
    stopQuietly(server);
  }
}

function stopQuietly(server) {
  try {
    server.stop();
  } catch (error) {
    // The measurement usually stopped it already; the message names any other cause.
    process.stderr.write(`final stop: ${error.message.slice(0, 200)}\n`);
  }
}

function mustRunNode(args, env) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env, timeout: 180_000 });
  if (result.status !== 0) {
    throw new Error(`keiko ${args[1]} failed: ${`${result.stdout}${result.stderr}`.slice(-1500)}`);
  }
}

const [from, output] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/u.test(from ?? "") || output === undefined) {
  throw new Error("usage: measure-in-app-update.mjs FROM_VERSION RESULT_JSON");
}
await measure(from, (result) => {
  const text = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(output, text);
  process.stdout.write(text);
});
