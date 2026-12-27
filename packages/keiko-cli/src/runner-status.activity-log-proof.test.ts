import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { resolveCliControlStateDir } from "./cli-control-state.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import { launcherFor } from "./launcher-platforms.js";
import { hashContent, saveState } from "./launcher-state.js";
import { runCli } from "./runner.js";
import { writeExclusivePidFile } from "./state-paths.js";
import { withUiLifecycleGuard } from "./ui-lifecycle-guard.js";

const LAUNCH_ID = "ab".repeat(16);
const roots: string[] = [];
const writerLoad = vi.hoisted((): { beforeLoad?: (() => Promise<void>) | undefined } => ({}));

vi.mock("./lazy-modules.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lazy-modules.js")>();
  return {
    ...actual,
    loadActivityLog: async (): ReturnType<typeof actual.loadActivityLog> => {
      await writerLoad.beforeLoad?.();
      return actual.loadActivityLog();
    },
  };
});

vi.mock("./lifecycle.js", async (importOriginal) => {
  const { runLifecycleCli } = await importOriginal<typeof import("./lifecycle.js")>();
  const runWithLocalProcess: typeof runLifecycleCli = (command, args, io, env, deps) =>
    runLifecycleCli(command, args, io, env, {
      ...deps,
      cwd: env.KEIKO_TEST_HOME,
      homedir: () => env.KEIKO_TEST_HOME ?? "",
      isProcessAlive: () => true,
      readCommandLine: () => undefined,
      fetchImpl: () =>
        Promise.resolve(
          Response.json({
            version: KEIKO_PRODUCT_VERSION,
            launchId: LAUNCH_ID,
          }),
        ),
    });
  return { runLifecycleCli: runWithLocalProcess };
});

vi.mock("./launcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./launcher.js")>();
  const runLauncherCli: typeof actual.runLauncherCli = (args, io, env, deps) =>
    actual.runLauncherCli(args, io, env, {
      ...deps,
      cwd: env.KEIKO_TEST_HOME,
      homedir: () => env.KEIKO_TEST_HOME ?? "",
    });
  return { ...actual, runLauncherCli };
});

afterEach(() => {
  writerLoad.beforeLoad = undefined;
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function statusEnvironment(): {
  readonly KEIKO_TEST_HOME: string;
  readonly KEIKO_STATE_DIR: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-status-log-")));
  roots.push(root);
  return { KEIKO_TEST_HOME: root, KEIKO_STATE_DIR: join(root, "state") };
}

function deferredSignal(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

it("persists the command's status projection for the support reader", async () => {
  const env = statusEnvironment();
  mkdirSync(env.KEIKO_STATE_DIR);
  writeExclusivePidFile(join(env.KEIKO_STATE_DIR, "ui.pid"), 12345, LAUNCH_ID);
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await runCli(["status"], io, env)).toBe(0);
  expect(io.out).toHaveBeenCalledWith(expect.stringContaining("Keiko UI is running on"));

  const query = { out: vi.fn(), err: vi.fn() };
  expect(
    await runCli(
      [
        "support",
        "query",
        "--state-dir",
        env.KEIKO_STATE_DIR,
        "--op",
        "cli.lifecycle.status-projected",
        "--json",
      ],
      query,
      env,
    ),
  ).toBe(0);
  const output = query.out.mock.calls.flat().join("");
  expect(JSON.parse(output)).toMatchObject({
    events: [
      {
        record: {
          op: "cli.lifecycle.status-projected",
          errorKind: "unavailable",
          outcome: "health-unavailable",
          endpointSource: "requested",
        },
      },
    ],
  });
  expect(JSON.parse(output)).toHaveProperty("events.0.record.correlationId", expect.any(String));
  expect(output).not.toContain("http://127.0.0.1");
});

it("leaves a missing state folder absent on an eventless status", async () => {
  const env = statusEnvironment();
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await runCli(["status"], io, env)).toBe(0);
  expect(io.out).toHaveBeenCalledWith("Keiko UI is not running.\n");
  expect(existsSync(env.KEIKO_STATE_DIR)).toBe(false);
});

it("keeps an unreadable shortcut verdict out of runtime state removed during launcher status", async () => {
  const env = statusEnvironment();
  const approvedDir = launcherFor("linux").installDirFor(env.KEIKO_TEST_HOME);
  const shortcut = join(approvedDir, "keiko.desktop");
  mkdirSync(shortcut, { recursive: true });
  saveState(env.KEIKO_STATE_DIR, {
    version: 1,
    entries: [
      {
        path: shortcut,
        platform: "linux",
        contentSha256: hashContent("generated"),
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
  });
  const started = deferredSignal();
  const release = deferredSignal();
  writerLoad.beforeLoad = (): Promise<void> => {
    started.resolve();
    return release.promise;
  };
  const io = { out: vi.fn(), err: vi.fn() };
  const status = runCli(["launcher", "status"], io, env);
  try {
    await started.promise;
    rmSync(env.KEIKO_STATE_DIR, { recursive: true });
    release.resolve();
    expect(await status).toBe(0);
    expect(io.out).toHaveBeenCalledWith(expect.stringContaining("unreadable"));
    expect(existsSync(env.KEIKO_STATE_DIR)).toBe(false);
  } finally {
    release.resolve();
    await status;
  }
  const control = resolveCliControlStateDir(process.platform, env.KEIKO_TEST_HOME);
  const query = { out: vi.fn(), err: vi.fn() };
  expect(
    await runCli(
      [
        "support",
        "query",
        "--state-dir",
        control,
        "--op",
        "security.state-file.path-refused",
        "--json",
      ],
      query,
      {},
    ),
  ).toBe(0);
  const result: unknown = JSON.parse(query.out.mock.calls.flat().join(""));
  expect(result).toMatchObject({
    events: [
      { record: { errorKind: "unavailable", stateFile: "launcher-records", refusedCount: 1 } },
    ],
  });
});

it("settles the deferred write before releasing state ownership to uninstall", async () => {
  const env = statusEnvironment();
  const stateDir = env.KEIKO_STATE_DIR;
  mkdirSync(stateDir);
  writeExclusivePidFile(join(stateDir, "ui.pid"), 12345, LAUNCH_ID);
  const started = deferredSignal();
  const release = deferredSignal();
  writerLoad.beforeLoad = (): Promise<void> => {
    started.resolve();
    return release.promise;
  };

  const removeUnderGuard = (): ReturnType<typeof withUiLifecycleGuard<void>> =>
    withUiLifecycleGuard(
      stateDir,
      true,
      () => {
        rmSync(stateDir, { recursive: true });
        return Promise.resolve();
      },
      env.KEIKO_TEST_HOME,
    );
  const status = runCli(["status"], { out: vi.fn(), err: vi.fn() }, env);
  try {
    await started.promise;
    // Run removal after the status handler's promise callbacks, while the writer remains paused.
    await setImmediate();
    const competing = await removeUnderGuard();
    release.resolve();
    expect(await status).toBe(0);
    if (competing.kind === "busy")
      expect(await removeUnderGuard()).toMatchObject({ kind: "complete" });
    expect(existsSync(stateDir)).toBe(false);
    expect(competing.kind).toBe("busy");
  } finally {
    release.resolve();
    await status;
  }
});

it("does not open a target writer when another lifecycle command owns the state", async () => {
  const env = statusEnvironment();
  mkdirSync(env.KEIKO_STATE_DIR);
  const io = { out: vi.fn(), err: vi.fn() };
  const result = await withUiLifecycleGuard(
    env.KEIKO_STATE_DIR,
    true,
    () => Promise.resolve(runCli(["status"], io, env)),
    env.KEIKO_TEST_HOME,
  );
  expect(result).toEqual({ kind: "complete", value: 1 });
  expect(io.err).toHaveBeenCalledWith(expect.stringContaining("still in progress"));
  expect(existsSync(join(env.KEIKO_STATE_DIR, "logs"))).toBe(false);

  const control = resolveCliControlStateDir(process.platform, env.KEIKO_TEST_HOME);
  const query = { out: vi.fn(), err: vi.fn() };
  expect(
    await runCli(
      ["support", "query", "--state-dir", control, "--op", "cli.lifecycle.native-owner", "--json"],
      query,
      {},
    ),
  ).toBe(0);
  const output: unknown = JSON.parse(query.out.mock.calls.flat().join(""));
  expect(output).toMatchObject({
    events: [
      {
        record: {
          op: "cli.lifecycle.native-owner",
          phase: "reservation",
          outcome: "held",
        },
      },
    ],
  });
  expect(output).toHaveProperty("events.0.record.correlationId", expect.any(String));
});

it("records normalized layout in reserved control state when the runtime state is absent", async () => {
  const env = {
    ...statusEnvironment(),
    [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
    [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
  };
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await runCli(["status"], io, env)).toBe(0);
  expect(existsSync(env.KEIKO_STATE_DIR)).toBe(false);

  const control = resolveCliControlStateDir(process.platform, env.KEIKO_TEST_HOME);
  const query = { out: vi.fn(), err: vi.fn() };
  expect(
    await runCli(
      [
        "support",
        "query",
        "--state-dir",
        control,
        "--op",
        "cli.install-layout.normalized",
        "--json",
      ],
      query,
      {},
    ),
  ).toBe(0);
  expect(JSON.parse(query.out.mock.calls.flat().join(""))).toMatchObject({
    events: [{ record: { op: "cli.install-layout.normalized", overriddenKinds: ["cli-bin"] } }],
  });
});

it("does not create an absent state folder that overlaps the reserved control log", async () => {
  const fixture = statusEnvironment();
  const target = resolveCliControlStateDir(process.platform, fixture.KEIKO_TEST_HOME);
  const env = {
    ...fixture,
    KEIKO_STATE_DIR: target,
    [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
    [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
  };
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await runCli(["status"], io, env)).toBe(0);
  expect(io.out).toHaveBeenCalledWith("Keiko UI is not running.\n");
  expect(existsSync(target)).toBe(false);
});
