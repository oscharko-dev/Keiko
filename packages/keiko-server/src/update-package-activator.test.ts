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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { resolveKnowledgeStorePath } from "@oscharko-dev/keiko-local-knowledge";
import { resolveMemoryDbPath } from "@oscharko-dev/keiko-memory-vault";
import { resolveUiDbPath } from "./store/paths.js";
import {
  ACTIVATION_ENV,
  ACTIVATION_STATE_DIR_ENV,
  ACTIVATOR_FILE,
  installedVersion,
  packageLocations,
  productionActivatorPorts,
  readPendingActivation,
  runPackageActivation,
  stagedPackageRoot,
  storeFiles,
  UPDATE_WORK_FOLDER,
  type ActivatorPorts,
} from "./update-package-activator.js";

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
      runKeiko: () => {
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
    expect(run.printed.join(" ")).toContain("already converted");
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

  it("stays on the new version when that cannot be stopped", async () => {
    const installation = install();
    const run = ports(installation, {}, () => 1);
    expect(await runPackageActivation(installation.work, ["start"], run)).toBe(1);
    expect(installed(installation)).toBe(NEW);
    expect(result(installation)).toMatchObject({ reason: "stop-failed" });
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

  it("waits for a live switch, takes over a dead one and gives up in the end", async () => {
    const live = install();
    writeFileSync(join(live.work, "activate.lock"), "4242");
    let clock = 0;
    const blocked = ports(live, {
      isProcessAlive: () => true,
      now: () => clock,
      sleep: (ms) => {
        clock += ms * 40;
        return Promise.resolve();
      },
    });
    expect(await runPackageActivation(live.work, ["start"], blocked)).toBe(1);
    expect(blocked.runs).toEqual([]);
    expect(installed(live)).toBe(OLD);
    expect(await runPackageActivation(live.work, ["start"], ports(live))).toBe(0);
    expect(installed(live)).toBe(NEW);
    expect(existsSync(join(live.work, "activate.lock"))).toBe(false);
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
