import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveKnowledgeStorePath } from "@oscharko-dev/keiko-local-knowledge";
import { resolveMemoryDbPath } from "@oscharko-dev/keiko-memory-vault";
import { resolveUiDbPath } from "./store/paths.js";
import {
  ACTIVATION_ENV,
  ACTIVATION_STATE_DIR_ENV,
  ACTIVATOR_FILE,
  commandsPointHere,
  installedVersion,
  NOTHING_LAUNCHED_CODE,
  packageLocations,
  productionActivatorPorts,
  readPendingActivation,
  runPackageActivation,
  runningPorts,
  stagedPackageRoot,
  startCode,
  storeFiles,
  takeLock,
  UPDATE_WORK_FOLDER,
  type ActivatorPorts,
} from "./update-package-activator.js";

/** How many files of the work folder can still be removed before the process ends. */
const removals = vi.hoisted(() => ({ left: Infinity, held: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rm: (...args: Parameters<typeof original.rm>): Promise<void> => {
      if (removals.held !== "" && String(args[0]).endsWith(removals.held))
        return Promise.reject(Object.assign(new Error("held"), { code: "EPERM" }));
      const counted = String(args[0]).endsWith(".json");
      if (counted && removals.left <= 0) return Promise.reject(new Error("cut off"));
      if (counted) removals.left -= 1;
      return original.rm(...args);
    },
  };
});

const OLD = "1.7.2";
const NEW = "1.7.3";
const STAGE = "s1a2b3";
const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temporaryFolder(): string {
  const path = mkdtempSync(join(tmpdir(), "keiko-activator-"));
  temporary.push(path);
  return path;
}

function writePackage(root: string, version: string): void {
  mkdirSync(join(root, "dist", "cli"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(root, "dist", "cli", "index.js"), `// ${version}\n`);
}

interface ProductionStores {
  readonly ui: string;
  readonly memory: string;
  readonly knowledge: string;
}

function productionStores(
  pick: (stores: ProductionStores) => string,
): (stateDir: string) => string {
  return (stateDir) => {
    const env = {
      KEIKO_STATE_DIR: stateDir,
      KEIKO_UI_DATA_DIR: join(stateDir, "ui"),
      KEIKO_MEMORY_DIR: join(stateDir, "memory"),
    };
    const ui = resolveUiDbPath(undefined, env);
    return pick({
      ui,
      memory: resolveMemoryDbPath(undefined, env),
      knowledge: resolveKnowledgeStorePath({ runtimeStateDir: dirname(ui) }),
    });
  };
}

interface Installation {
  readonly prefix: string;
  readonly work: string;
  readonly stateDir: string;
  readonly platform: NodeJS.Platform;
}

const WINDOWS_SHIMS = {
  keiko: `#!/bin/sh\nexec node "$basedir/node_modules/@oscharko-dev/keiko/dist/cli/index.js" "$@"\n`,
  "keiko.cmd": String.raw`@ECHO off
"%_prog%"  "%dp0%\node_modules\@oscharko-dev\keiko\dist\cli\index.js" %*
`,
  "keiko.ps1": `& "$basedir/node$exe" "$basedir/node_modules/@oscharko-dev/keiko/dist/cli/index.js" $args\n`,
} as const;

function writePending(work: string, patch: Record<string, unknown> = {}): void {
  writeFileSync(
    join(work, "pending.json"),
    JSON.stringify({
      schemaVersion: 1,
      stageId: STAGE,
      sessionId: "session-1",
      correlationId: "correlation-1",
      fromVersion: OLD,
      targetVersion: NEW,
      ...patch,
    }),
  );
}

function install(platform: NodeJS.Platform = "linux"): Installation {
  const root = temporaryFolder();
  const prefix = join(root, "global");
  const nodeModules =
    platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
  const work = join(nodeModules, UPDATE_WORK_FOLDER);
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  writePackage(join(nodeModules, "@oscharko-dev", "keiko"), OLD);
  mkdirSync(work, { recursive: true });
  writePackage(stagedPackageRoot(work, STAGE, platform), NEW);
  writeFileSync(join(work, ACTIVATOR_FILE), "// activator\n");
  if (platform === "win32") {
    for (const [name, content] of Object.entries(WINDOWS_SHIMS))
      writeFileSync(join(prefix, name), content);
  } else {
    mkdirSync(join(prefix, "bin"));
    symlinkSync(
      "../lib/node_modules/@oscharko-dev/keiko/dist/cli/index.js",
      join(prefix, "bin", "keiko"),
    );
  }
  writePending(work);
  return { prefix, work, stateDir, platform };
}

interface Recorded {
  readonly runs: { readonly version: string | undefined; readonly args: readonly string[] }[];
  readonly printed: string[];
  readonly environments: NodeJS.ProcessEnv[];
}

function ports(
  installation: Installation,
  patch: Partial<ActivatorPorts> = {},
  codeFor: (version: string | undefined, args: readonly string[]) => number | undefined = () => 0,
): ActivatorPorts & Recorded {
  const recorded: Recorded = { runs: [], printed: [], environments: [] };
  return {
    ...productionActivatorPorts(),
    ...recorded,
    platform: installation.platform,
    env: { [ACTIVATION_STATE_DIR_ENV]: installation.stateDir },
    sleep: (): Promise<void> => Promise.resolve(),
    now: () => 1_000,
    isProcessAlive: () => false,
    answersOn: () => Promise.resolve(false),
    print: (line) => recorded.printed.push(line),
    runKeiko: (cli, args, env): Promise<number | undefined> => {
      const version = installedVersion(dirname(dirname(dirname(cli))));
      recorded.runs.push({ version, args });
      recorded.environments.push(env);
      return Promise.resolve(version === undefined ? 1 : codeFor(version, args));
    },
    ...patch,
  };
}

function installed(installation: Installation): string | undefined {
  return installedVersion(packageLocations(installation.work, installation.platform).installed);
}

function result(installation: Installation): Record<string, unknown> {
  return JSON.parse(readFileSync(join(installation.work, "result.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

function expectOriginalCommands(installation: Installation): void {
  if (installation.platform !== "win32") {
    expect(readlinkSync(join(installation.prefix, "bin", "keiko"))).toBe(
      "../lib/node_modules/@oscharko-dev/keiko/dist/cli/index.js",
    );
    return;
  }
  for (const [name, content] of Object.entries(WINDOWS_SHIMS))
    expect(readFileSync(join(installation.prefix, name), "utf8")).toBe(content);
}

function failWith(code: string): never {
  throw Object.assign(new Error(code), { code });
}

/** Another Keiko of the same installation, as it makes itself known. */
function otherKeiko(installation: Installation, pid: number, port: number): void {
  const folder = join(installation.work, "running");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${String(pid)}.json`), JSON.stringify({ pid, port }));
}

function storeWith(path: string, sql: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec(sql);
  database.close();
}

describe("package activation", () => {
  it.each(["linux", "win32"] as const)("switches and frees the disk space on %s", async (os) => {
    const installation = install(os);
    const run = ports(installation);
    expect(await runPackageActivation(installation.work, ["start", "--open"], run)).toBe(0);
    expect(run.runs).toEqual([{ version: NEW, args: ["start", "--open"] }]);
    expect(run.environments[0]?.[ACTIVATION_ENV]).toBe("1");
    expect(run.environments[0]).not.toHaveProperty(ACTIVATION_STATE_DIR_ENV);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ outcome: "activated", reason: "none" });
    expect(readPendingActivation(installation.work)).toBeUndefined();
    expect(existsSync(join(installation.work, "previous"))).toBe(false);
    expect(existsSync(join(installation.work, STAGE))).toBe(false);
    expectOriginalCommands(installation);
  });

  it("keeps the previous version until the new one has started", async () => {
    const installation = install();
    let previousAtStart: string | undefined;
    const run = ports(installation, {
      runKeiko: () => {
        previousAtStart = installedVersion(join(installation.work, "previous"));
        return Promise.resolve(0);
      },
    });
    await runPackageActivation(installation.work, ["start"], run);
    expect(previousAtStart).toBe(OLD);
  });

  it("leaves another command alone and does not switch for it", async () => {
    const installation = install();
    const run = ports(installation);
    expect(await runPackageActivation(installation.work, ["status"], run)).toBe(0);
    expect(run.runs).toEqual([{ version: OLD, args: ["status"] }]);
    expect(readPendingActivation(installation.work)).toBeDefined();
  });

  // The disk as it is before and after every single rename is what a kill or a power loss at that
  // moment leaves. Each such disk is then started once, and must end complete.
  it.each([
    ["linux", 0],
    ["win32", 0],
    ["linux", 1],
    ["win32", 1],
  ] as const)(
    "is repaired by the next start after a kill at any step (%s, new version exits %i)",
    async (os, exitCode) => {
      const installation = install(os);
      const disks: string[] = [];
      const holder = temporaryFolder();
      const snapshot = (): void => {
        const copy = join(holder, String(disks.length));
        cpSync(dirname(installation.prefix), copy, { recursive: true, verbatimSymlinks: true });
        disks.push(copy);
      };
      const codeFor = (version: string | undefined, args: readonly string[]): number =>
        version === NEW && args[0] === "start" ? exitCode : 0;
      const recording = ports(
        installation,
        {
          rename: (from, to) => {
            snapshot();
            renameSync(from, to);
            snapshot();
          },
        },
        codeFor,
      );
      await runPackageActivation(installation.work, ["start"], recording);
      expect(disks.length).toBeGreaterThanOrEqual(os === "win32" ? 24 : 12);
      let gaps = 0;
      for (const disk of disks) {
        const prefix = join(disk, "global");
        const killed: Installation = {
          ...installation,
          prefix,
          work: installation.work.replace(installation.prefix, prefix),
          stateDir: join(disk, "state"),
        };
        if (installed(killed) === undefined) {
          gaps += 1;
          // The folder is missing right now, so the command itself must lead to the repair.
          const command = join(prefix, os === "win32" ? "keiko.cmd" : "bin/keiko");
          const target = lstatSync(command).isSymbolicLink()
            ? readlinkSync(command)
            : readFileSync(command, "utf8").replaceAll("\\", "/");
          expect(target).toContain(`node_modules/${UPDATE_WORK_FOLDER}/${ACTIVATOR_FILE}`);
        }
        const again = ports(killed, {}, codeFor);
        expect(await runPackageActivation(killed.work, ["start"], again)).toBe(0);
        expect([OLD, NEW]).toContain(installed(killed));
        if (exitCode === 1) expect(installed(killed)).toBe(OLD);
        expect(again.runs.at(-1)?.version).toBe(installed(killed));
        expect(readPendingActivation(killed.work)).toBeUndefined();
        expectOriginalCommands(killed);
      }
      expect(gaps).toBeGreaterThanOrEqual(exitCode === 1 ? 4 : 2);
    },
  );

  it("waits out a file another program holds for a moment", async () => {
    const installation = install("win32");
    let refusals = 3;
    const run = ports(installation, {
      rename: (from, to) => {
        if (to.endsWith("previous") && refusals > 0) {
          refusals -= 1;
          failWith("EPERM");
        }
        renameSync(from, to);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(NEW);
  });

  it("names another cause than a file in use as such and keeps the old version", async () => {
    const installation = install();
    const run = ports(installation, {
      rename: (from, to) => {
        if (from.includes(STAGE)) failWith("EXDEV");
        renameSync(from, to);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(OLD);
    expect(result(installation)).toMatchObject({
      outcome: "not-activated",
      reason: "switch-failed",
      failureCode: "EXDEV",
    });
    expect(run.printed.join(" ")).not.toContain("another program");
  });

  it("stays on the new version and says why when it cannot be moved away again", async () => {
    const installation = install();
    const run = ports(installation, {
      runKeiko: (_cli, args) => Promise.resolve(args[0] === "stop" ? 0 : 1),
      rename: (from, to) => {
        if (to.endsWith("failed")) failWith("EBUSY");
        renameSync(from, to);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({
      outcome: "kept-after-failed-start",
      reason: "files-in-use",
      failureCode: "EBUSY",
    });
    expect(run.printed.join(" ")).toContain("using its files");
    expectOriginalCommands(installation);
  });

  it.each([
    ["the running version", "previous"],
    ["the new version", "keiko"],
  ])("keeps the old version when %s stays locked", async (_name, blockedTarget) => {
    const installation = install("win32");
    let blocked = false;
    const run = ports(installation, {
      rename: (from, to) => {
        const isBlocked =
          blockedTarget === "previous" ? to.endsWith("previous") : from.includes(STAGE);
        if (isBlocked) {
          blocked = true;
          failWith("EBUSY");
        }
        renameSync(from, to);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(blocked).toBe(true);
    expect(run.runs).toEqual([{ version: OLD, args: ["start"] }]);
    expect(result(installation)).toMatchObject({
      outcome: "not-activated",
      reason: "files-in-use",
    });
    expectOriginalCommands(installation);
  });

  it("goes back to the old version when the new one does not start", async () => {
    const installation = install();
    const run = ports(installation, {}, (version, args) =>
      version === NEW && args[0] === "start" ? 1 : 0,
    );
    expect(await runPackageActivation(installation.work, ["start", "--port", "4000"], run)).toBe(0);
    expect(run.runs).toEqual([
      { version: NEW, args: ["start", "--port", "4000"] },
      { version: NEW, args: ["stop", "--state-dir", installation.stateDir] },
      { version: OLD, args: ["start", "--port", "4000"] },
    ]);
    expect(result(installation)).toMatchObject({ outcome: "rolled-back", reason: "start-failed" });
    expect(run.printed.join(" ")).toContain(`went back to ${OLD}`);
    expectOriginalCommands(installation);
  });

  // Every store at the place its own production resolver names, below the folder `keiko ui` uses.
  it.each([
    ["conversations", productionStores(({ ui }) => ui)],
    ["memory", productionStores(({ memory }) => memory)],
    ["knowledge", productionStores(({ knowledge }) => knowledge)],
    ["a store added later", (stateDir: string): string => join(stateDir, "ui", "later", "new.db")],
  ])("keeps the new version when its start already migrated %s", async (_name, storeIn) => {
    const installation = install();
    const store = storeIn(installation.stateDir);
    mkdirSync(dirname(store), { recursive: true });
    const seed = new DatabaseSync(store);
    seed.exec("CREATE TABLE a (id INTEGER)");
    seed.close();
    const run = ports(installation, {
      runKeiko: (_cli, args) => {
        if (args[0] === "stop") return Promise.resolve(0);
        const migrated = new DatabaseSync(store);
        migrated.exec("ALTER TABLE a ADD COLUMN name TEXT");
        migrated.close();
        return Promise.resolve(1);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({
      outcome: "kept-after-failed-start",
      reason: "stores-migrated",
    });
    expect(run.printed.join(" ")).toContain("may already be converted");
  });

  it("finds stores outside the state directory and leaves logs, evidence and repositories out", () => {
    const root = temporaryFolder();
    const file = (...path: readonly string[]): string => {
      const target = join(root, ...path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "");
      return target;
    };
    const expected = [
      file("state", "ui", "keiko-ui.db"),
      file("elsewhere", "keiko-ui.db"),
      file("vault", "keiko-memory.db"),
    ];
    file("state", "ui", "keiko-ui.db-wal");
    file("state", "logs", "a.db");
    file("state", "evidence", "a.db");
    file("state", "ui", "task-workspaces", "repository", "customer.db");
    const env = {
      KEIKO_UI_DATA_DIR: join(root, "elsewhere"),
      KEIKO_MEMORY_DIR: join(root, "vault"),
    };
    expect(storeFiles(join(root, "state"), env)).toEqual(expected);
    expect(storeFiles(join(root, "nothing-here"), {})).toEqual([]);
  });

  it("goes back when the failed start only wrote rows", async () => {
    const installation = install();
    const store = join(installation.stateDir, "keiko-ui.db");
    const seed = new DatabaseSync(store);
    seed.exec("CREATE TABLE a (id INTEGER)");
    seed.close();
    let started = false;
    const run = ports(installation, {
      runKeiko: (_cli, args) => {
        if (args[0] === "stop" || started) return Promise.resolve(0);
        started = true;
        const used = new DatabaseSync(store);
        used.exec("INSERT INTO a VALUES (1)");
        used.close();
        return Promise.resolve(1);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(OLD);
  });

  it("stays on the new version when neither version can stop it", async () => {
    const installation = install();
    const run = ports(installation, {}, () => 1);
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(run.runs.map(({ version, args }) => [version, args[0]])).toEqual([
      [NEW, "start"],
      [NEW, "stop"],
      [OLD, "stop"],
    ]);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ reason: "stop-failed" });
    // "Run `keiko start` again" is only true while the way back is still known.
    expect(readPendingActivation(installation.work)).toBeDefined();
    const run2 = ports(installation, {}, (version) => (version === NEW ? 1 : 0));
    expect(await runPackageActivation(installation.work, ["start"], run2)).toBe(0);
    expect(installed(installation)).toBe(OLD);
  });

  it.each([
    ["another start held the guard", NOTHING_LAUNCHED_CODE, 1, ACTIVATION_STATE_DIR_ENV],
    ["the person typed a wrong option", 2, 2, "KEIKO_STATE_DIR"],
  ])("does not take the new version back because %s", async (_name, refused, shown, variable) => {
    const installation = install();
    const env = { [variable]: installation.stateDir };
    const run = ports(installation, { env }, () => refused);
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(shown);
    expect(run.runs).toEqual([{ version: NEW, args: ["start"] }]);
    expect(run.printed.join(" ")).toContain("was not started");
    // No Keiko ran, so nothing says that the update succeeded or failed.
    expect(existsSync(join(installation.work, "result.json"))).toBe(false);
    expect(installedVersion(join(installation.work, "previous"))).toBe(OLD);
    expect(await runPackageActivation(installation.work, ["start"], ports(installation))).toBe(0);
    expect(result(installation)).toMatchObject({ outcome: "activated" });
  });

  it("keeps a new version that lives but has not answered yet", async () => {
    const installation = install();
    const run = ports(installation, {}, () => 76);
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(run.runs).toEqual([{ version: NEW, args: ["start"] }]);
    expect(installed(installation)).toBe(NEW);
    expect(installedVersion(join(installation.work, "previous"))).toBe(OLD);
    expect(readPendingActivation(installation.work)).toBeDefined();
    // The new version reads it once it is up.
    expect(result(installation)).toMatchObject({ outcome: "activated" });
    expect(run.printed.join(" ")).toContain("is not confirmed yet");
    expect(await runPackageActivation(installation.work, ["start"], ports(installation))).toBe(0);
    expect(readPendingActivation(installation.work)).toBeUndefined();
  });

  it("sees a store the new version converted while it was being stopped", async () => {
    const installation = install();
    const store = join(installation.stateDir, "ui", "keiko-ui.db");
    storeWith(store, "CREATE TABLE a (id INTEGER)");
    const run = ports(installation, {
      runKeiko: (_cli, args) => {
        if (args[0] !== "stop") return Promise.resolve(1);
        storeWith(store, "PRAGMA user_version = 20");
        return Promise.resolve(0);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ reason: "stores-migrated" });
  });

  it("goes back from a version that refuses the options the old one handed over", async () => {
    const installation = install();
    const run = ports(installation, {}, (version, args) =>
      version === NEW && args[0] === "start" ? 2 : 0,
    );
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(OLD);
  });

  it("never goes back over converted data when the end of the update was cut off", async () => {
    const installation = install();
    const store = join(installation.stateDir, "ui", "keiko-ui.db");
    storeWith(store, "CREATE TABLE a (id INTEGER)");
    const run = ports(installation, {
      runKeiko: () => {
        storeWith(store, "PRAGMA user_version = 20");
        return Promise.resolve(1);
      },
    });
    removals.left = 1;
    try {
      await runPackageActivation(installation.work, ["start"], run);
    } finally {
      removals.left = Infinity;
    }
    expect(readPendingActivation(installation.work)).toBeUndefined();
    expect(existsSync(join(installation.work, "stores.json"))).toBe(true);
    const failing = ports(installation, {}, (version) => (version === NEW ? 1 : 0));
    expect(await runPackageActivation(installation.work, ["start"], failing)).toBe(1);
    expect(installed(installation)).toBe(NEW);
  });

  it.each(["--help", "-h"])("does not take `keiko start %s` for a start", async (flag) => {
    const installation = install();
    await runPackageActivation(
      installation.work,
      ["start"],
      ports(installation, {}, () => undefined),
    );
    await runPackageActivation(installation.work, ["start", flag], ports(installation));
    expect(readPendingActivation(installation.work)).toBeDefined();
    expect(installedVersion(join(installation.work, "previous"))).toBe(OLD);
  });

  it("records the way back when it was cut off after the old version was in place", async () => {
    const installation = install();
    const { failed } = packageLocations(installation.work, "linux");
    rmSync(join(installation.work, STAGE), { recursive: true });
    writePackage(failed, NEW);
    await runPackageActivation(installation.work, ["start"], ports(installation));
    expect(installed(installation)).toBe(OLD);
    expect(result(installation)).toMatchObject({ outcome: "rolled-back", reason: "start-failed" });
  });

  it("writes its small files again while another program holds them", async () => {
    const installation = install();
    const held = new Map<string, number>();
    const run = ports(installation, {
      rename: (from, to) => {
        const tries = held.get(to) ?? 0;
        held.set(to, tries + 1);
        if (to.endsWith(".json") && tries < 2) failWith("EPERM");
        renameSync(from, to);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(result(installation)).toMatchObject({ outcome: "activated" });
    expect(held.get(join(installation.work, "stores.json"))).toBe(3);
  });

  it("carries the cause of an interrupted run into the next result", async () => {
    const installation = install();
    const stores = join(installation.work, "stores.json");
    const run = ports(installation, {
      rename: (from, to) => {
        if (to === stores) failWith("ENOSPC");
        renameSync(from, to);
      },
    });
    await expect(runPackageActivation(installation.work, ["start"], run)).rejects.toThrow();
    expect(existsSync(join(installation.work, "activate.lock"))).toBe(false);
    expect(await runPackageActivation(installation.work, ["start"], ports(installation))).toBe(0);
    expect(result(installation)).toMatchObject({ outcome: "activated", failureCode: "ENOSPC" });
    expect(existsSync(join(installation.work, "interrupted.json"))).toBe(false);
  });

  // Root ignores permission bits and Windows has none, so an over-long lock name cannot stand in:
  // the real refusal is exercised where the test runs as an ordinary account.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "starts the installed version where this account may not write",
    async () => {
      const installation = install();
      chmodSync(installation.work, 0o555);
      try {
        const run = ports(installation);
        expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
        expect(run.runs).toEqual([{ version: OLD, args: ["start"] }]);
        expect(run.environments[0]?.[ACTIVATION_ENV]).toBe("1");
        expect(run.printed.join(" ")).toContain("may not write");
      } finally {
        chmodSync(installation.work, 0o755);
      }
    },
  );

  it.each(["stores.json", "interrupted.json"])(
    "goes on although %s stays held after the pending record is gone",
    async (name) => {
      const installation = install();
      const run = ports(installation, {}, (version) => (version === NEW ? 1 : 0));
      removals.held = name;
      try {
        expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
      } finally {
        removals.held = "";
      }
      expect(run.runs.at(-1)).toEqual({ version: OLD, args: ["start"] });
      expect(readPendingActivation(installation.work)).toBeUndefined();
      expect(run.printed.join(" ")).toContain("still in use");
    },
  );

  it("never removes the only version that can start", async () => {
    const installation = install();
    const { installed: folder, previous } = packageLocations(installation.work, "linux");
    writePackage(previous, OLD);
    rmSync(join(folder, "dist"), { recursive: true });
    await runPackageActivation(installation.work, ["start"], ports(installation));
    expect(installedVersion(previous)).toBe(OLD);
  });

  it("goes back although a store was removed during the failed start", async () => {
    const installation = install();
    const store = join(installation.stateDir, "ui", "cache.db");
    storeWith(store, "CREATE TABLE a (id INTEGER)");
    const run = ports(installation, {}, (version, args) => {
      if (version === NEW && args[0] === "start") rmSync(store, { force: true });
      return version === NEW && args[0] === "start" ? 1 : 0;
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(OLD);
  });

  it("goes back from a version that cannot even load, stopping with the previous one", async () => {
    const installation = install();
    const run = ports(installation, {}, (version) => (version === NEW ? 1 : 0));
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(OLD);
    expect(result(installation)).toMatchObject({ outcome: "rolled-back", reason: "start-failed" });
  });

  it.each([
    ["schema", "ALTER TABLE a ADD COLUMN name TEXT"],
    ["version number alone", "PRAGMA user_version = 20"],
  ])("remembers a %s changed by a first start that was interrupted", async (_name, migration) => {
    const installation = install();
    const store = join(installation.stateDir, "ui", "keiko-ui.db");
    storeWith(store, "CREATE TABLE a (id INTEGER)");
    const interrupted = ports(installation, {
      runKeiko: () => {
        storeWith(store, migration);
        return Promise.resolve(undefined);
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], interrupted)).toBe(130);
    const failing = ports(installation, {}, (version) => (version === NEW ? 1 : 0));
    expect(await runPackageActivation(installation.work, ["start"], failing)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ reason: "stores-migrated" });
    expect(existsSync(join(installation.work, "stores.json"))).toBe(false);
  });

  it("starts the old version while another Keiko of the installation still runs", async () => {
    const installation = install();
    otherKeiko(installation, 77, 2000);
    const alive = { isProcessAlive: (pid: number): boolean => pid === 77 };
    const blocked = ports(installation, {
      ...alive,
      answersOn: (port) => Promise.resolve(port === 2000),
    });
    expect(await runPackageActivation(installation.work, ["start"], blocked)).toBe(0);
    expect(blocked.runs).toEqual([{ version: OLD, args: ["start"] }]);
    // Marked, so that this start does not hand over to the waiting update again.
    expect(blocked.environments[0]?.[ACTIVATION_ENV]).toBe("1");
    expect(blocked.printed.join(" ")).toContain("still running (port 2000)");
    expect(readPendingActivation(installation.work)).toBeDefined();

    // The process number alone may belong to any other program by now.
    const ended = ports(installation, alive);
    expect(await runPackageActivation(installation.work, ["start"], ended)).toBe(0);
    expect(installed(installation)).toBe(NEW);
  });

  it("never moves the new version from under a Keiko started while the first start failed", async () => {
    const installation = install();
    const run = ports(
      installation,
      {
        isProcessAlive: () => true,
        answersOn: () => Promise.resolve(true),
      },
      (_version, args) => {
        if (args[0] === "start") otherKeiko(installation, 77, 2000);
        return args[0] === "start" ? 1 : 0;
      },
    );
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ reason: "stop-failed" });
  });

  it("never moves the new version from under a Keiko that an interrupted start left running", async () => {
    const installation = install();
    await runPackageActivation(
      installation.work,
      ["start"],
      ports(installation, {}, () => undefined),
    );
    otherKeiko(installation, 77, 2000);
    const run = ports(
      installation,
      { isProcessAlive: () => true, answersOn: () => Promise.resolve(true) },
      () => 1,
    );
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(run.runs).toEqual([{ version: NEW, args: ["start"] }]);
    expect(installed(installation)).toBe(NEW);
    expect(readPendingActivation(installation.work)).toBeUndefined();
  });

  it.each([
    ["an unusual version", "package.json", JSON.stringify({ version: "1.8.0-rc.1" })],
    ["a cut-off package file", "package.json", "{"],
    ["no command file", "dist/cli/index.js", undefined],
  ])("leaves an installation with %s alone and drops the update", async (_name, file, content) => {
    const installation = install();
    const { installed: folder } = packageLocations(installation.work, "linux");
    if (content === undefined) rmSync(join(folder, file));
    else writeFileSync(join(folder, file), content);
    writeFileSync(join(folder, "kept"), "");
    await runPackageActivation(installation.work, ["start"], ports(installation));
    expect(existsSync(join(folder, "kept"))).toBe(true);
    expect(result(installation)).toMatchObject({ reason: "installation-changed" });
    expect(readPendingActivation(installation.work)).toBeUndefined();
  });

  it("treats an empty installation folder like a missing one", async () => {
    const installation = install();
    const { installed: folder } = packageLocations(installation.work, "linux");
    rmSync(folder, { recursive: true });
    mkdirSync(folder);
    expect(await runPackageActivation(installation.work, ["start"], ports(installation))).toBe(0);
    expect(installed(installation)).toBe(NEW);
  });

  it.skipIf(process.platform === "win32")(
    "leaves a linked development version in place, also an empty one",
    async () => {
      const installation = install();
      const { installed: folder } = packageLocations(installation.work, "linux");
      const linked = temporaryFolder();
      rmSync(folder, { recursive: true });
      symlinkSync(linked, folder);
      await runPackageActivation(installation.work, ["start"], ports(installation));
      expect(readlinkSync(folder)).toBe(linked);
      expect(result(installation)).toMatchObject({ reason: "installation-changed" });
    },
  );

  it("does not prove a version a person installed, whatever an older update left behind", async () => {
    const installation = install();
    writePackage(packageLocations(installation.work, "linux").installed, NEW);
    writePackage(join(installation.work, "previous"), "1.6.0");
    const run = ports(installation, {}, () => 1);
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ outcome: "activated", reason: "none" });
    expect(existsSync(join(installation.work, "previous"))).toBe(false);
  });

  it("says what happened when going back was cut off between its two renames", async () => {
    const installation = install();
    const { installed: folder, failed, previous } = packageLocations(installation.work, "linux");
    renameSync(folder, previous);
    rmSync(join(installation.work, STAGE), { recursive: true });
    writePackage(failed, NEW);
    const run = ports(installation);
    expect(await runPackageActivation(installation.work, ["status"], run)).toBe(0);
    expect(installed(installation)).toBe(OLD);
    expect(result(installation)).toMatchObject({ outcome: "rolled-back", reason: "start-failed" });
    expect(run.printed.join(" ")).toContain(`went back to ${OLD}`);
  });

  it("has the result on the disk before the new version starts", async () => {
    const installation = install();
    let atStart: unknown;
    const run = ports(installation, {
      runKeiko: () => {
        atStart = result(installation);
        return Promise.resolve(0);
      },
    });
    await runPackageActivation(installation.work, ["start"], run);
    expect(atStart).toMatchObject({ outcome: "activated", sessionId: "session-1" });
  });

  it.each([
    ["the hand-over", { [ACTIVATION_STATE_DIR_ENV]: "/a", KEIKO_STATE_DIR: "/c" }, "/a"],
    ["the argument", { [ACTIVATION_STATE_DIR_ENV]: "", KEIKO_STATE_DIR: "/c" }, "/b"],
  ])("stops the new version in the state directory of %s", async (_name, env, expected) => {
    const installation = install();
    const run = ports(installation, { env }, (version, args) =>
      version === NEW && args[0] === "start" ? 1 : 0,
    );
    await runPackageActivation(installation.work, ["start", "--state-dir", "/b"], run);
    expect(run.runs[1]?.args).toEqual(["stop", "--state-dir", resolve(expected)]);
  });

  it("falls back to the environment's state directory, and an empty one names none", async () => {
    for (const [named, expected] of [
      ["/c", resolve("/c")],
      ["", resolve(".keiko")],
    ] as const) {
      const installation = install();
      const run = ports(installation, { env: { KEIKO_STATE_DIR: named } }, (version, args) =>
        version === NEW && args[0] === "start" ? 1 : 0,
      );
      await runPackageActivation(installation.work, ["start"], run);
      expect(run.runs[1]?.args).toEqual(["stop", "--state-dir", expected]);
    }
  });

  it.each(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"])(
    "waits out %s on a command file as well",
    async (code) => {
      const installation = install("win32");
      let refusals = 3;
      const run = ports(installation, {
        rename: (from, to) => {
          if (to.endsWith("keiko.cmd") && !from.includes("shims") && refusals > 0) {
            refusals -= 1;
            failWith(code);
          }
          renameSync(from, to);
        },
      });
      expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
      expect(refusals).toBe(0);
      expect(installed(installation)).toBe(NEW);
      expectOriginalCommands(installation);
    },
  );

  it("keeps a working command when its file cannot be restored, until the next one can", async () => {
    const installation = install("win32");
    const command = join(installation.prefix, "keiko.cmd");
    let switched = false;
    const run = ports(installation, {
      rename: (from, to) => {
        if (switched && to === command) failWith("EBUSY");
        renameSync(from, to);
        if (from.includes(STAGE)) switched = true;
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(0);
    expect(installed(installation)).toBe(NEW);
    expect(commandsPointHere(installation.work, "win32")).toBe(true);
    await runPackageActivation(installation.work, ["status"], ports(installation));
    expect(commandsPointHere(installation.work, "win32")).toBe(false);
    expectOriginalCommands(installation);
  });

  it("does not judge the new version by a start the person interrupted", async () => {
    const installation = install();
    const interrupted = ports(installation, {}, () => undefined);
    expect(await runPackageActivation(installation.work, ["start"], interrupted)).toBe(130);
    expect(readPendingActivation(installation.work)).toBeDefined();
    expect(installedVersion(join(installation.work, "previous"))).toBe(OLD);
    expect(await runPackageActivation(installation.work, ["start"], ports(installation))).toBe(0);
    expect(result(installation)).toMatchObject({ outcome: "activated" });
  });

  it("drops the prepared update when a person installed another version meanwhile", async () => {
    const installation = install();
    writePackage(packageLocations(installation.work, "linux").installed, "1.8.0");
    const run = ports(installation);
    await runPackageActivation(installation.work, ["start"], run);
    expect(run.runs).toEqual([{ version: "1.8.0", args: ["start"] }]);
    expect(result(installation)).toMatchObject({ reason: "installation-changed" });
    expect(existsSync(join(installation.work, STAGE))).toBe(false);
  });

  it("keeps the installed version when the prepared one is incomplete", async () => {
    const installation = install();
    rmSync(join(stagedPackageRoot(installation.work, STAGE, "linux"), "dist"), { recursive: true });
    const run = ports(installation);
    await runPackageActivation(installation.work, ["start"], run);
    expect(run.runs).toEqual([{ version: OLD, args: ["start"] }]);
    expect(result(installation)).toMatchObject({ reason: "stage-missing" });
  });

  it("never touches a command file of another tool", async () => {
    const installation = install("win32");
    const wrapper = "@ECHO off\r\ncall company-keiko.cmd %*\r\n";
    writeFileSync(join(installation.prefix, "keiko.cmd"), wrapper);
    chmodSync(join(installation.prefix, "keiko.cmd"), 0o644);
    await runPackageActivation(installation.work, ["start"], ports(installation));
    expect(readFileSync(join(installation.prefix, "keiko.cmd"), "utf8")).toBe(wrapper);
  });

  it("takes over the lock of a switch that ended, and leaves none behind", async () => {
    const installation = install();
    writeFileSync(join(installation.work, "activate.lock"), "4242 abandoned");
    expect(await runPackageActivation(installation.work, ["start"], ports(installation))).toBe(0);
    expect(installed(installation)).toBe(NEW);
    expect(existsSync(join(installation.work, "activate.lock"))).toBe(false);
  });

  it("does nothing while another start is switching", async () => {
    const installation = install();
    const lock = join(installation.work, "activate.lock");
    writeFileSync(lock, "4242 live");
    let beat = 1;
    const blocked = ports(installation, {
      isProcessAlive: () => true,
      sleep: () => {
        beat += 1;
        utimesSync(lock, beat, beat);
        return Promise.resolve();
      },
    });
    expect(await runPackageActivation(installation.work, ["start"], blocked)).toBe(1);
    expect(blocked.runs).toEqual([]);
    expect(blocked.printed).toEqual([
      "Another Keiko start is finishing an update. Waiting for it.",
      "Another Keiko start is finishing an update. Try again in a moment.",
    ]);
    expect(installed(installation)).toBe(OLD);
    expect(readFileSync(lock, "utf8")).toBe("4242 live");
  });

  it.each([
    ["a path in the stage id", { stageId: "../../evil" }],
    ["another schema", { schemaVersion: 2 }],
    ["a malformed version", { targetVersion: "latest" }],
    ["no session", { sessionId: undefined }],
  ])("ignores a pending record with %s", async (_name, patch) => {
    const installation = install();
    writePending(installation.work, patch);
    const run = ports(installation);
    await runPackageActivation(installation.work, ["start"], run);
    expect(run.runs).toEqual([{ version: OLD, args: ["start"] }]);
  });
});

describe("takeLock", () => {
  const waiting = { sleep: (): Promise<void> => Promise.resolve() };

  function lockPath(content?: string): string {
    const path = join(temporaryFolder(), "a.lock");
    if (content !== undefined) writeFileSync(path, content);
    return path;
  }

  it.each(["4242 somebody", "", "not a number"])(
    "recognises a silent lock (%j) although its process number is in use",
    async (content) => {
      const path = lockPath(content);
      let polls = 0;
      const release = await takeLock(path, {
        isProcessAlive: () => true,
        sleep: () => {
          polls += 1;
          return Promise.resolve();
        },
      });
      expect(release).toBeDefined();
      // About 20 s, never at once: the holder may only be slow.
      expect(polls * 250).toBeGreaterThanOrEqual(20_000);
      release?.();
      expect(existsSync(path)).toBe(false);
    },
  );

  it("shows signs of life while it is held", async () => {
    vi.useFakeTimers();
    try {
      const path = lockPath();
      const release = await takeLock(path, { ...waiting, isProcessAlive: () => true });
      utimesSync(path, 1, 1);
      vi.advanceTimersByTime(2_000);
      expect(statSync(path).mtimeMs).toBeGreaterThan(1_000);
      release?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives back only its own lock", async () => {
    const path = lockPath();
    const release = await takeLock(path, { ...waiting, isProcessAlive: () => true });
    writeFileSync(path, "99 somebody else");
    release?.();
    expect(readFileSync(path, "utf8")).toBe("99 somebody else");
  });

  it("ends the wait when the person gives up", async () => {
    const path = lockPath("4242 live");
    const cancelled = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const taken = await takeLock(path, { ...waiting, isProcessAlive: () => true, cancelled });
    expect(taken).toBeUndefined();
    expect(cancelled).toHaveBeenCalledTimes(2);
  });

  it("lets exactly one of many starts take over an abandoned lock at a time", async () => {
    const path = lockPath("4242 abandoned");
    let holders = 0;
    let most = 0;
    const nextTurn = (): Promise<void> =>
      new Promise((resolveTurn) => {
        setImmediate(resolveTurn);
      });
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const release = await takeLock(
          path,
          { sleep: nextTurn, isProcessAlive: (pid) => pid !== 4242 },
          5_000,
        );
        expect(release).toBeDefined();
        holders += 1;
        most = Math.max(most, holders);
        await nextTurn();
        holders -= 1;
        release?.();
      }),
    );
    expect(most).toBe(1);
  });
});

describe("runningPorts", () => {
  it("names the others only, and only while they listen", async () => {
    const installation = install();
    expect(await runningPorts(installation.work, ports(installation))).toEqual([]);
    otherKeiko(installation, 1, 2001);
    otherKeiko(installation, 2, 2002);
    otherKeiko(installation, 3, 2003);
    writeFileSync(join(installation.work, "running", "broken.json"), "{");
    writeFileSync(join(installation.work, "running", "4.json"), JSON.stringify({ pid: "4" }));
    const probe = {
      isProcessAlive: (pid: number): boolean => pid !== 2,
      answersOn: (port: number): Promise<boolean> => Promise.resolve(port !== 2003),
    };
    expect(await runningPorts(installation.work, probe)).toEqual([2001]);
    expect(await runningPorts(installation.work, probe, 1)).toEqual([]);
  });

  it("asks the real port", async () => {
    const server = createServer();
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const { answersOn } = productionActivatorPorts();
    expect(await answersOn(address.port)).toBe(true);
    await new Promise((resolveClose) => server.close(resolveClose));
    expect(await answersOn(address.port)).toBe(false);
  });
});

describe("the real command runner", () => {
  it.each([
    [0, null, 0],
    [3, null, 3],
    [130, null, undefined],
    [143, null, undefined],
    // Windows ends a console program with this code on Ctrl-C.
    [3_221_225_786, null, undefined],
    [null, "SIGKILL", undefined],
    [null, "SIGSEGV", 1],
    [null, "SIGABRT", 1],
    [null, null, 1],
  ] as const)("reads exit %s, signal %s as %s", (code, signal, expected) => {
    expect(startCode(code, signal)).toBe(expected);
  });

  it("hands the arguments and the environment on and reports the exit code", async () => {
    const script = join(temporaryFolder(), "cli.mjs");
    writeFileSync(
      script,
      "process.exitCode = process.argv[2] === 'start' ? Number(process.env.SAMPLE) : 1;",
    );
    const { runKeiko } = productionActivatorPorts();
    expect(await runKeiko(script, ["start"], { ...process.env, SAMPLE: "7" })).toBe(7);
  });
});
