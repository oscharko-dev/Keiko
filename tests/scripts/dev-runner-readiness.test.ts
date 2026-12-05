import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNNER = join(REPO_ROOT, "scripts", "dev-runner.mjs");
const DEFAULT_DEV_PID_FILE = join(REPO_ROOT, ".keiko", "dev", "dev-ui.pid.json");
const UI_TSCONFIG = join(REPO_ROOT, "packages", "keiko-ui", "tsconfig.json");
const PUBLIC_READY_TIMEOUT_MS = 180_000;
const PUBLIC_READY_POLL_MS = 250;
const DEV_RUNNER_TEST_TIMEOUT_MS = 240_000;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolvePromise();
    });
  });
  const address = server.address();
  await new Promise<void>((resolvePromise) => {
    server.close(() => {
      resolvePromise();
    });
  });
  if (address === null || typeof address === "string") {
    throw new Error("server did not bind to an IPv4 port");
  }
  return address.port;
}

async function statusOf(port: number, path = "/"): Promise<number> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      cache: "no-store",
    });
    return response.status;
  } catch {
    return 0;
  }
}

async function listenOnPort(port: number): Promise<Server> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolvePromise);
  });
  return server;
}

async function waitFor<T>(
  action: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  errorMessage: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await action();
  while (!predicate(value) && Date.now() < deadline) {
    await sleep(PUBLIC_READY_POLL_MS);
    value = await action();
  }
  if (!predicate(value)) throw new Error(errorMessage);
  return value;
}

/**
 * The runner rewrites this file in place, so a read can land mid-write and see a truncated
 * document. That is transient and indistinguishable from "not updated yet", so it has to keep the
 * caller's poll going instead of throwing a bare `SyntaxError` out of it — a partial read failed
 * the coverage shard while the runner under test was behaving correctly. Nothing is swallowed: a
 * file that never becomes parseable still fails, through the caller's own deadline and message.
 */
function readRunnerState(stateFile: string): {
  readonly children?: readonly unknown[];
  readonly nextBundler?: unknown;
  readonly nextPort?: unknown;
} {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8")) as {
      readonly children?: readonly unknown[];
      readonly nextBundler?: unknown;
      readonly nextPort?: unknown;
    };
  } catch {
    return {};
  }
}

function childProcessIds(pid: number): readonly number[] {
  try {
    const output = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
    return output
      .split("\n")
      .filter((value) => value.length > 0)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value));
  } catch {
    return [];
  }
}

function terminateProcessTree(pid: number): void {
  if (process.platform === "win32") {
    execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
    return;
  }
  for (const childPid of childProcessIds(pid)) {
    terminateProcessTree(childPid);
  }
  process.kill(pid, "SIGKILL");
}

function suspendProcess(pid: number): void {
  if (process.platform !== "win32") process.kill(pid, "SIGSTOP");
}

function resumeProcess(pid: number): void {
  if (process.platform !== "win32") process.kill(pid, "SIGCONT");
}

function killProcessTree(child: ChildProcess | undefined): void {
  if (child?.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
  }
}

function processIsRunning(pid: unknown): boolean {
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch {
    return false;
  }
}

function defaultDevUiIsRunning(): boolean {
  if (!existsSync(DEFAULT_DEV_PID_FILE)) return false;
  try {
    const parsed = JSON.parse(readFileSync(DEFAULT_DEV_PID_FILE, "utf8")) as {
      readonly runnerPid?: unknown;
    };
    return processIsRunning(parsed.runnerPid);
  } catch {
    return false;
  }
}

describe("scripts/dev-runner.mjs readiness gate", () => {
  let stateDir: string | undefined;
  let child: ChildProcess | undefined;
  let childPortCollision: Server | undefined;
  let uiTsconfigBefore: string | undefined;

  afterEach(async () => {
    killProcessTree(child);
    if (childPortCollision !== undefined) {
      const collision = childPortCollision;
      await new Promise<void>((resolvePromise) => {
        collision.close(() => {
          resolvePromise();
        });
      });
      childPortCollision = undefined;
    }
    await sleep(500);
    if (stateDir !== undefined) {
      // A runner child that is still exiting can write here once more, so removal has to retry.
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      stateDir = undefined;
    }
    if (uiTsconfigBefore !== undefined) {
      writeFileSync(UI_TSCONFIG, uiTsconfigBefore, "utf8");
      uiTsconfigBefore = undefined;
    }
    child = undefined;
  });

  it(
    "does not proxy transient Next warmup 500s through the public port",
    async () => {
      if (defaultDevUiIsRunning()) {
        return;
      }

      uiTsconfigBefore = readFileSync(UI_TSCONFIG, "utf8");
      stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-dev-runner-"));
      const publicPort = await freePort();
      const bffPort = await freePort();
      const nextPort = await freePort();
      const output: string[] = [];

      const spawned = spawn(process.execPath, [RUNNER], {
        cwd: REPO_ROOT,
        detached: true,
        env: {
          ...process.env,
          KEIKO_DEV_UI_PORT: String(publicPort),
          KEIKO_DEV_BFF_PORT: String(bffPort),
          KEIKO_DEV_NEXT_PORT: String(nextPort),
          KEIKO_DEV_PID_FILE: join(stateDir, "dev-ui.pid.json"),
          KEIKO_DEV_TEST_SKIP_PACKAGE_WATCH: "1",
          KEIKO_STATE_DIR: stateDir,
          NODE_ENV: "test",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = spawned;
      spawned.stdout.on("data", (chunk) => output.push(String(chunk)));
      spawned.stderr.on("data", (chunk) => output.push(String(chunk)));

      const statuses: number[] = [];
      const deadline = Date.now() + PUBLIC_READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const status = await statusOf(publicPort);
        statuses.push(status);
        if (status === 500) {
          throw new Error(`public root returned 500 during warmup\n${output.join("")}`);
        }
        if (status === 200) break;
        await sleep(PUBLIC_READY_POLL_MS);
      }

      expect(statuses).toContain(200);
      expect(statuses).not.toContain(500);
      let healthStatus = await statusOf(publicPort, "/api/health");
      while (healthStatus !== 200 && Date.now() < deadline) {
        await sleep(PUBLIC_READY_POLL_MS);
        healthStatus = await statusOf(publicPort, "/api/health");
      }
      expect(healthStatus).toBe(200);
    },
    DEV_RUNNER_TEST_TIMEOUT_MS,
  );

  it(
    "recovers the public proxy after a Next.js respawn selects a new child port",
    async () => {
      if (defaultDevUiIsRunning()) {
        return;
      }

      uiTsconfigBefore = readFileSync(UI_TSCONFIG, "utf8");
      stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-dev-runner-"));
      const stateFile = join(stateDir, "dev-ui.pid.json");
      const publicPort = await freePort();
      const bffPort = await freePort();
      const nextPort = await freePort();

      child = spawn(process.execPath, [RUNNER], {
        cwd: REPO_ROOT,
        detached: true,
        env: {
          ...process.env,
          KEIKO_DEV_UI_PORT: String(publicPort),
          KEIKO_DEV_BFF_PORT: String(bffPort),
          KEIKO_DEV_NEXT_PORT: String(nextPort),
          KEIKO_DEV_PID_FILE: stateFile,
          // SIGSTOP/SIGCONT freezes the POSIX runner while the old port is occupied. Windows
          // cannot suspend the process this way, so retain a long deterministic delay there.
          KEIKO_DEV_RESTART_DELAY_MS: "5000",
          // With the default "auto" preference the runner reads the killed Turbopack child as a
          // crash and respawns on webpack, which compiles the whole UI cold. That compile is not
          // what this test proves, and on a loaded coverage shard it outlasted the recovery
          // deadline (measured: 31 s on webpack against 3 s on Turbopack, locally).
          KEIKO_DEV_NEXT_BUNDLER: "turbopack",
          KEIKO_DEV_TEST_SKIP_PACKAGE_WATCH: "1",
          KEIKO_STATE_DIR: stateDir,
          NODE_ENV: "test",
        },
        stdio: "ignore",
      });

      await waitFor(
        async () => statusOf(publicPort),
        (status) => status === 200,
        PUBLIC_READY_TIMEOUT_MS,
        "public proxy did not become ready",
      );
      const initialState = await waitFor(
        () => readRunnerState(stateFile),
        (state) => Number.isInteger(state.children?.at(-1)),
        PUBLIC_READY_TIMEOUT_MS,
        "dev runner state never reported a Next.js child",
      );
      const nextPid = initialState.children?.at(-1);
      expect(Number.isInteger(nextPid)).toBe(true);
      const runnerPid = child.pid;
      if (runnerPid === undefined) throw new Error("dev runner PID is unavailable");
      suspendProcess(runnerPid);
      try {
        terminateProcessTree(nextPid as number);
        childPortCollision = await waitFor(
          async () => {
            try {
              return await listenOnPort(nextPort);
            } catch {
              return undefined;
            }
          },
          (server) => server !== undefined,
          10_000,
          "could not occupy the terminated Next.js child port",
        );
      } finally {
        resumeProcess(runnerPid);
      }

      const recoveredState = await waitFor(
        () => readRunnerState(stateFile),
        (state) => typeof state.nextPort === "number" && state.nextPort !== nextPort,
        PUBLIC_READY_TIMEOUT_MS,
        "Next.js did not select a replacement child port",
      );
      expect(recoveredState.nextPort).not.toBe(nextPort);
      expect(recoveredState.nextBundler).toBe("turbopack");
      await waitFor(
        async () => statusOf(publicPort),
        (status) => status === 200,
        PUBLIC_READY_TIMEOUT_MS,
        "public proxy did not recover after the Next.js child port changed",
      );
    },
    DEV_RUNNER_TEST_TIMEOUT_MS,
  );

  // #4123: a `next dev` that stalls while it serves its chunks failed WebKit smoke journeys. With a
  // static export the runner starts no Next.js process and the BFF serves the shipped files.
  it(
    "serves a static UI export through the BFF and starts no Next.js process",
    async () => {
      if (defaultDevUiIsRunning()) {
        return;
      }

      stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-dev-runner-"));
      const exportRoot = join(stateDir, "export");
      const chunkDir = join(exportRoot, "_next", "static", "chunks");
      mkdirSync(chunkDir, { recursive: true });
      writeFileSync(join(exportRoot, "index.html"), "<!doctype html><title>Keiko</title>\n");
      const chunk = "globalThis.keikoStaticExportProbe = true;\n";
      writeFileSync(join(chunkDir, "probe.js"), chunk);
      const stateFile = join(stateDir, "dev-ui.pid.json");
      const publicPort = await freePort();
      const bffPort = await freePort();
      const nextPort = await freePort();

      child = spawn(process.execPath, [RUNNER], {
        cwd: REPO_ROOT,
        detached: true,
        env: {
          ...process.env,
          KEIKO_DEV_UI_PORT: String(publicPort),
          KEIKO_DEV_BFF_PORT: String(bffPort),
          KEIKO_DEV_NEXT_PORT: String(nextPort),
          KEIKO_DEV_PID_FILE: stateFile,
          KEIKO_DEV_TEST_SKIP_PACKAGE_WATCH: "1",
          KEIKO_DEV_TEST_SKIP_BFF_WATCH: "1",
          KEIKO_DEV_UI_STATIC_ROOT: exportRoot,
          KEIKO_STATE_DIR: stateDir,
          NODE_ENV: "test",
        },
        stdio: "ignore",
      });

      await waitFor(
        async () => statusOf(publicPort),
        (status) => status === 200,
        PUBLIC_READY_TIMEOUT_MS,
        "public proxy did not become ready on the static export",
      );
      const served = await fetch(
        `http://127.0.0.1:${String(publicPort)}/_next/static/chunks/probe.js`,
        { cache: "no-store" },
      );
      expect(served.status).toBe(200);
      expect(await served.text()).toBe(chunk);
      const worker = await fetch(`http://127.0.0.1:${String(publicPort)}/sw.js`, {
        cache: "no-store",
      });
      expect(await worker.text()).not.toContain("unregister");
      expect(readRunnerState(stateFile).children).toHaveLength(1);
      const nextPortProbe = await listenOnPort(nextPort);
      await new Promise<void>((resolvePromise) => {
        nextPortProbe.close(() => {
          resolvePromise();
        });
      });
    },
    DEV_RUNNER_TEST_TIMEOUT_MS,
  );
});
