// The dev BFF's Activity Log lifecycle, proven on the real process. A live dev session showed every
// one of 15 code-change restarts leaving the previous process's segment active: the next process
// then recovered it as an orphan (`activity-log.segment.recovered`, a warn line each time), and no
// startup readiness check ever ran, so `/api/health` reported a readiness nothing had evaluated.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const devBff = join(repoRoot, "scripts", "dev-bff.mjs");
const LISTEN_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 40_000;
// Bounds how long `afterEach` waits for a killed child's "close" before giving up on it — a killed
// child that never reports "close" (a wedged handle) must not hang the whole suite.
const CHILD_CLOSE_TIMEOUT_MS = 5_000;
const children = new Set();
const dirs = [];

// Resolves once `child` emits "close" (every stdio stream fully flushed and closed — a stronger
// guarantee than "exit", which can fire while stdio is still draining) or after `timeoutMs`,
// whichever comes first, so a wedged child can never hang the caller.
function waitForChildClose(child, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(settle, timeoutMs);
    child.once("close", settle);
  });
}

afterEach(async () => {
  // A child still running after a failed assertion must not outlive the test or its directory —
  // and removing that directory before a killed child's file handles are actually released can
  // raise EBUSY/EPERM (Windows) or mask the real assertion failure under a spurious fs error. Kill
  // every remaining child, wait for each one's "close" (bounded above), THEN remove the directories.
  const closed = [...children].map((child) => {
    child.kill("SIGKILL");
    return waitForChildClose(child, CHILD_CLOSE_TIMEOUT_MS);
  });
  children.clear();
  await Promise.all(closed);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function childEnv(stateDir, projectDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("KEIKO_") && !key.startsWith("VITEST")) env[key] = value;
  }
  return {
    ...env,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_STATE_DIR: stateDir,
    KEIKO_DEV_BFF_PORT: "0",
    KEIKO_INITIAL_PROJECT_PATH: projectDir,
  };
}

function waitFor(child, predicate, timeoutMs, what) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`dev BFF did not ${what} in time; stderr: ${child.stderrTail ?? ""}`)),
      timeoutMs,
    );
    predicate(child, (value) => {
      clearTimeout(timer);
      resolvePromise(value);
    });
  });
}

// Starts the real dev BFF on an ephemeral port, stops it with SIGTERM once it listens (what the dev
// runner sends on a code-change restart), and returns its exit code.
async function startAndStop(stateDir, projectDir) {
  const child = spawn(process.execPath, [devBff], {
    cwd: repoRoot,
    env: childEnv(stateDir, projectDir),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.stderrTail = "";
  child.stderr.on("data", (chunk) => {
    child.stderrTail = (child.stderrTail + String(chunk)).slice(-2_000);
  });
  const exited = waitFor(
    child,
    (proc, done) => proc.once("exit", (code) => done(code)),
    LISTEN_TIMEOUT_MS + EXIT_TIMEOUT_MS,
    "exit",
  );
  await waitFor(
    child,
    (proc, done) => {
      let output = "";
      proc.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("[dev:bff] listening on")) done(undefined);
      });
    },
    LISTEN_TIMEOUT_MS,
    "listen",
  );
  child.kill("SIGTERM");
  const code = await exited;
  children.delete(child);
  return code;
}

function persistedLines(stateDir) {
  const logs = join(stateDir, "logs");
  const names = readdirSync(logs).filter((name) => name.startsWith("activity-"));
  const lines = names.flatMap((name) =>
    readFileSync(join(logs, name), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line)),
  );
  return { names, lines };
}

describe("dev BFF Activity Log lifecycle", () => {
  it("checks readiness at startup and seals its segment on every restart", async () => {
    // The UI store refuses a symlinked path; macOS tmpdir() sits behind /var -> /private/var.
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-dev-bff-log-")));
    dirs.push(stateDir);
    const projectDir = join(stateDir, "project");
    mkdirSync(projectDir);

    expect(await startAndStop(stateDir, projectDir)).toBe(0);
    const first = persistedLines(stateDir);
    expect(first.names.filter((name) => name.endsWith(".active.jsonl"))).toEqual([]);
    expect(first.lines.filter((line) => line.op === "activity-log.readiness")).toEqual([
      expect.objectContaining({ trigger: "startup", readiness: "ready" }),
    ]);
    // A readiness failure may pin its evidence and seal an earlier segment on demand.
    // Every segment must still be sealed, with exactly one final close seal.
    expect(first.names.length).toBeGreaterThan(0);
    const seals = first.lines.filter((line) => line.op === "activity-log.segment.sealed");
    expect(seals).toHaveLength(first.names.length);
    expect(seals.filter((line) => line.sealReason === "close")).toHaveLength(1);

    // A restart on the same directory finds nothing to recover: its predecessor sealed itself.
    expect(await startAndStop(stateDir, projectDir)).toBe(0);
    const second = persistedLines(stateDir);
    expect(second.names.filter((name) => name.endsWith(".active.jsonl"))).toEqual([]);
    expect(second.lines.filter((line) => line.op === "activity-log.segment.recovered")).toEqual([]);
    expect(second.lines.filter((line) => line.op === "activity-log.readiness")).toHaveLength(2);
  }, 120_000);

  it("ends through its supervised shutdown when its listener fails", async () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-dev-bff-fault-")));
    dirs.push(stateDir);
    const projectDir = join(stateDir, "project");
    mkdirSync(projectDir);
    const occupant = createServer();
    await new Promise((ready) => occupant.listen(0, "127.0.0.1", ready));
    try {
      const child = spawn(process.execPath, [devBff], {
        cwd: repoRoot,
        env: {
          ...childEnv(stateDir, projectDir),
          KEIKO_DEV_BFF_PORT: String(occupant.address().port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.add(child);
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const code = await waitFor(
        child,
        (proc, done) => proc.once("exit", (exitCode) => done(exitCode)),
        LISTEN_TIMEOUT_MS + EXIT_TIMEOUT_MS,
        "exit",
      );
      children.delete(child);
      expect(code).toBe(1);
      expect(stderr).toContain("[dev:bff] server failed (EADDRINUSE).");
      expect(stderr).not.toContain("Unhandled 'error' event");
      expect(
        persistedLines(stateDir).names.filter((name) => name.endsWith(".active.jsonl")),
      ).toEqual([]);
    } finally {
      await new Promise((closed) => occupant.close(closed));
    }
  }, 120_000);
});
