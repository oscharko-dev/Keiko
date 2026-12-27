import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVATION_ENV,
  ACTIVATION_STATE_DIR_ENV,
  NOTHING_LAUNCHED_CODE,
} from "@oscharko-dev/keiko-server/runtime/update-package-activator";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import { runLifecycleCli } from "./lifecycle.js";
import {
  finishedOrSwitched,
  NOTHING_LAUNCHED_EXIT_CODE,
  PACKAGE_ACTIVATION_ENV,
  preparedUpdateFor,
  type PreparedUpdateRun,
} from "./prepared-update.js";

let root = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-prepared-")));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** The command file of one installation, with an update prepared beside it when asked. */
function installation(name: string, prepared: boolean): { cli: string; activator: string } {
  const nodeModules = join(root, name, "lib", "node_modules");
  const work = join(nodeModules, ".keiko-update");
  mkdirSync(work, { recursive: true });
  if (prepared) {
    const pending = {
      schemaVersion: 1,
      stageId: "s1a2b3",
      sessionId: "session-1",
      correlationId: "update-correlation",
      fromVersion: "1.0.0",
      targetVersion: "1.1.0",
    };
    writeFileSync(join(work, "pending.json"), JSON.stringify(pending));
  }
  return {
    cli: join(nodeModules, "@oscharko-dev", "keiko", "dist", "cli", "index.js"),
    activator: join(work, "activate.mjs"),
  };
}

function updateFolderOf(cli: string): string {
  return join(cli, "..", "..", "..", "..", "..", ".keiko-update");
}

interface Spawned {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
}

/** A spawn whose child ends at once in the given way. */
function spawning(
  end: { readonly exit: number | null } | "error",
  calls: Spawned[] = [],
): NonNullable<PreparedUpdateRun["spawnFn"]> {
  return (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => {
      if (end === "error") child.emit("error", new Error("spawn EPERM"));
      else child.emit("exit", end.exit);
    });
    return child as ChildProcess;
  };
}

describe("preparedUpdateFor", () => {
  it("uses the same mark as the process that switches the version", () => {
    expect(PACKAGE_ACTIVATION_ENV).toBe(ACTIVATION_ENV);
    expect(NOTHING_LAUNCHED_EXIT_CODE).toBe(NOTHING_LAUNCHED_CODE);
  });

  it("finds the update of its own installation and never that of another one", async () => {
    const updated = installation("one", true);
    const other = installation("two", false);
    expect(await preparedUpdateFor({ KEIKO_CLI_BIN_PATH: updated.cli })).toEqual({
      activator: updated.activator,
    });
    expect(await preparedUpdateFor({ KEIKO_CLI_BIN_PATH: other.cli })).toBeUndefined();
  });

  it("finds none for the start the switch makes itself, or without a known command file", async () => {
    const { cli } = installation("one", true);
    const marked = { KEIKO_CLI_BIN_PATH: cli, [PACKAGE_ACTIVATION_ENV]: "1" };
    expect(await preparedUpdateFor(marked)).toBeUndefined();
    expect(await preparedUpdateFor({})).toBeUndefined();
    expect(await preparedUpdateFor({ KEIKO_CLI_BIN_PATH: "" })).toBeUndefined();
    // A checkout, although an update waits where its command file would point to.
    const checkout = join(root, "checkout", "a", "packages", "keiko", "dist", "cli", "index.js");
    const work = join(root, "checkout", "a", ".keiko-update");
    mkdirSync(work, { recursive: true });
    cpSync(updateFolderOf(cli), work, { recursive: true });
    expect(await preparedUpdateFor({ KEIKO_CLI_BIN_PATH: checkout })).toBeUndefined();
  });
});

describe("finishedOrSwitched", () => {
  const err = vi.fn();
  const run = (spawnFn: PreparedUpdateRun["spawnFn"]): PreparedUpdateRun => ({
    args: ["--port", "4100"],
    env: { KEPT: "yes" },
    stateDir: "/home/sample/.keiko",
    cwd: root,
    err,
    spawnFn,
  });

  it("passes on a finished command's exit code without starting anything", async () => {
    const calls: Spawned[] = [];
    expect(await finishedOrSwitched(3, run(spawning({ exit: 0 }, calls)))).toBe(3);
    expect(calls).toEqual([]);
  });

  it("starts through the switch with the same arguments and the resolved state directory", async () => {
    const calls: Spawned[] = [];
    const activator = join(root, "activate.mjs");
    expect(await finishedOrSwitched({ activator }, run(spawning({ exit: 0 }, calls)))).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: process.execPath,
      args: [activator, "start", "--port", "4100"],
      options: {
        cwd: root,
        env: { KEPT: "yes", [ACTIVATION_STATE_DIR_ENV]: "/home/sample/.keiko" },
      },
    });
  });

  it.each([
    ["its own code", { exit: 7 } as const, 7],
    ["a failure after a signal", { exit: null } as const, 1],
    ["a failure when it could not start", "error" as const, 1],
  ])("ends with %s", async (_name, end, code) => {
    err.mockClear();
    expect(await finishedOrSwitched({ activator: "a" }, run(spawning(end)))).toBe(code);
    expect(err).toHaveBeenCalledTimes(end === "error" ? 1 : 0);
  });
});

describe("keiko start with a prepared update", () => {
  it("carries a shortcut's argument and selected state through the activator", async () => {
    const { cli, activator } = installation("one", true);
    const cwd = join(root, "one");
    const stateDir = join(cwd, ".keiko");
    mkdirSync(stateDir);
    vi.stubEnv("KEIKO_STATE_DIR", join(root, "unrelated"));
    const calls: Spawned[] = [];
    const shortcutArgs = ["--open", "--shortcut-location", "fixture", "--port", "4391"];
    expect(
      await runLifecycleCli(
        "start",
        ["--open", "--port", "4391"],
        { out: vi.fn(), err: vi.fn() },
        { KEIKO_CLI_BIN_PATH: cli, KEIKO_STATE_DIR: undefined },
        {
          cwd,
          homedir: () => root,
          isPortAvailable: () => Promise.resolve(true),
          spawnFn: spawning({ exit: 0 }, calls),
          shortcutArgs,
        },
      ),
    ).toBe(0);
    expect(calls[0]?.args).toEqual([activator, "start", ...shortcutArgs]);
    expect(calls[0]?.options.cwd).toBe(cwd);
    expect(calls[0]?.options.env?.[ACTIVATION_STATE_DIR_ENV]).toBe(stateDir);
    expect(calls[0]?.options.env).not.toHaveProperty("KEIKO_STATE_DIR");
  });

  it.each(["start", "restart"] as const)("switches first on `keiko %s`", async (command) => {
    const { cli, activator } = installation("one", true);
    const calls: Spawned[] = [];
    const err = vi.fn();
    const code = await runLifecycleCli(
      command,
      ["--port", "4391", "--no-open"],
      { out: vi.fn(), err },
      { KEIKO_CLI_BIN_PATH: cli },
      {
        cwd: join(root, "one"),
        platform: () => "linux",
        sleep: () => Promise.resolve(),
        isPortAvailable: () => Promise.resolve(true),
        spawnFn: spawning({ exit: 0 }, calls),
        securityLogSink: { write: vi.fn() },
      },
    );
    expect(err).not.toHaveBeenCalled();
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([activator, "start", "--port", "4391", "--no-open"]);
    expect(calls[0]?.options.env?.[ACTIVATION_STATE_DIR_ENV]).toBe(join(root, "one", ".keiko"));
  });

  const start = (
    calls: Spawned[],
    patch: Parameters<typeof runLifecycleCli>[4],
    env: Readonly<Record<string, string>>,
    err = vi.fn(),
  ): ReturnType<typeof runLifecycleCli> =>
    runLifecycleCli("start", ["--port", "4391", "--no-open"], { out: vi.fn(), err }, env, {
      cwd: join(root, "one"),
      platform: () => "linux",
      sleep: () => Promise.resolve(),
      isPortAvailable: () => Promise.resolve(true),
      spawnFn: spawning({ exit: 1 }, calls),
      securityLogSink: { write: vi.fn() },
      ...patch,
    });

  it("does not switch for a start that would be refused anyway", async () => {
    const { cli } = installation("one", true);
    const calls: Spawned[] = [];
    const err = vi.fn();
    const code = await start(
      calls,
      { isPortAvailable: () => Promise.resolve(false) },
      { KEIKO_CLI_BIN_PATH: cli },
      err,
    );
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(err).toHaveBeenCalled();
  });

  it("starts Keiko itself after the switch, and that Keiko may switch again later", async () => {
    const { cli } = installation("one", true);
    const calls: Spawned[] = [];
    await start(
      calls,
      { fetchImpl: () => Promise.reject(new Error("not up")) },
      { KEIKO_CLI_BIN_PATH: cli, [PACKAGE_ACTIVATION_ENV]: "1" },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain("ui");
    // Inherited, the mark would make every later restart from inside Keiko skip its update.
    expect(calls[0]?.options.env).not.toHaveProperty(PACKAGE_ACTIVATION_ENV);
  });

  it("tells the switch when nothing was launched, and only the switch", async () => {
    const { cli } = installation("one", true);
    const taken = { isPortAvailable: (): Promise<boolean> => Promise.resolve(false) };
    const marked = { KEIKO_CLI_BIN_PATH: cli, [PACKAGE_ACTIVATION_ENV]: "1" };
    expect(await start([], taken, marked)).toBe(NOTHING_LAUNCHED_EXIT_CODE);
    expect(await start([], taken, { KEIKO_CLI_BIN_PATH: cli })).toBe(1);
    // A version that was launched and did not answer is a failed start.
    const silent = { fetchImpl: (): Promise<Response> => Promise.reject(new Error("not up")) };
    expect(await start([], silent, marked)).toBe(1);
  });

  it("leaves a Keiko that already runs alone", async () => {
    const { cli } = installation("one", true);
    const state = join(root, "one", ".keiko");
    mkdirSync(state, { recursive: true });
    const calls: Spawned[] = [];
    writeFileSync(join(state, "ui.pid"), `${String(process.pid)}\n${"ab".repeat(16)}\n`);
    const healthy = { status: "ok", version: SDK_VERSION, launchId: "ab".repeat(16) };
    const code = await start(
      calls,
      {
        isProcessAlive: () => true,
        fetchImpl: () => Promise.resolve(Response.json(healthy)),
        killProcess: vi.fn(),
        verifyLaunchIdentity: () => true,
      },
      { KEIKO_CLI_BIN_PATH: cli },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([]);
  });
});
