import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVATION_ENV,
  ACTIVATION_STATE_DIR_ENV,
} from "@oscharko-dev/keiko-server/runtime/update-package-activator";
import { runLifecycleCli } from "./lifecycle.js";
import {
  finishedOrSwitched,
  PACKAGE_ACTIVATION_ENV,
  preparedUpdateFor,
  type PreparedUpdateRun,
} from "./prepared-update.js";

let root = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-prepared-")));
});

afterEach(() => {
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
    expect(
      await preparedUpdateFor({ KEIKO_CLI_BIN_PATH: join(root, "checkout", "dist", "index.js") }),
    ).toBeUndefined();
  });
});

describe("finishedOrSwitched", () => {
  const run = (spawnFn: PreparedUpdateRun["spawnFn"]): PreparedUpdateRun => ({
    args: ["--port", "4100"],
    env: { KEPT: "yes" },
    stateDir: "/home/sample/.keiko",
    cwd: root,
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
    expect(await finishedOrSwitched({ activator: "a" }, run(spawning(end)))).toBe(code);
  });
});

describe("keiko start with a prepared update", () => {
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
});
