import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";
import { afterEach, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { portableManagedSetupLockPath, withPortableManagedMutation } from "./portable-install.js";
import { runPortableCli, type PortableSetupDeps } from "./portable.js";
import { defaultManagedRoot, layoutFor, type PortableLayout } from "./portable-shared.js";
import {
  readPidRecord,
  UI_BROWSER_OPEN_REQUEST_FILE,
  writeExclusivePidFile,
} from "./state-paths.js";

const TARGET = "windows-x64";
const NEWER_VERSION = "99.0.0";
const roots: string[] = [];
const children: { readonly child: ChildProcess; readonly closed: Promise<void> }[] = [];
const lifecycleModule = new URL("../dist/lifecycle.js", import.meta.url).href;

vi.mock(import("./portable-install.js"), { spy: true });

// Use real, copied host executables in the Windows layout on every host. The fixture launcher
// receives the actual production handoff, then invokes its copy of Node and its own application
// entry. The staged Mac journey covers the real native launcher and full BFF separately.
const ENTRY = `
const { spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const state = process.env.KEIKO_STATE_DIR;
const mode = process.argv[2];
const version = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
const report = { program: process.execPath, entry: process.argv[1], version, pid: process.pid };
if (mode === '--launcher') {
  if (process.argv[3] === '--supports-managed-launch-handoff') {
    process.exitCode = Number(process.env.FIXTURE_LEGACY === '1');
  } else {
    const node = join(process.cwd(), 'runtime', 'node', 'node.exe');
    const result = spawnSync(node, [process.argv[1], '--installed'], {
      cwd: join(process.cwd(), 'app'), encoding: 'utf8', timeout: 10000,
      env: { ...process.env, FIXTURE_LAUNCHER: process.execPath },
    });
    if (result.error) throw result.error;
    if (result.status !== 0 && process.env.FIXTURE_LEGACY !== '1' &&
        process.env.FIXTURE_NO_NOTE !== '1' &&
        process.env.KEIKO_PORTABLE_PARENT_FEEDBACK === '1') {
      writeFileSync(join(process.env.TEMP, 'keiko-launch-note-' + process.pid + '.txt'),
        'installed-launcher-unavailable', { flag: 'wx' });
    }
    process.send({ ...JSON.parse(result.stdout), messages: result.stderr.trim().split('\\n').filter(Boolean) });
    process.exitCode = result.status;
  }
} else if (mode === '--hold') {
  process.on('message', () => {});
  process.send(report);
} else {
  async function installed() {
    const captured = {
      ...report, launcher: process.env.FIXTURE_LAUNCHER, state,
      profileSetting: process.env.KEIKO_TEST_PROFILE_SETTING,
      inheritedEntry: process.env.keiko_cli_bin_path ?? process.env.KEIKO_CLI_BIN_PATH,
      inheritedStatic: process.env.KEIKO_UI_STATIC_ROOT,
      inheritedAudit: process.env.KEIKO_LOCAL_STATE_AUDITOR,
      inheritedNote: process.env.KEIKO_PORTABLE_FAILURE_NOTE,
      recovered: process.env.KEIKO_PORTABLE_RECOVERED_LAUNCH,
    };
    const ready = join(state, 'fixture-health.json');
    if (existsSync(ready)) {
      const health = JSON.parse(readFileSync(ready, 'utf8'));
      const { runLifecycleCli } = await import(${JSON.stringify(lifecycleModule)});
      process.exitCode = await runLifecycleCli('start', ['--open', '--state-dir', state], {
        out() {}, err: (line) => process.stderr.write(line),
      }, process.env, {
        fetchImpl: () => Promise.resolve(Response.json(health)),
        verifyLaunchIdentity: (pid, id) => pid === health.pid && id === health.launchId,
        spawnFn: () => { throw new Error('an installed UI was already running'); },
      });
      captured.reopenedPid = health.pid;
    }
    process.stdout.write(JSON.stringify(captured));
    if (existsSync(join(state, 'fixture-failure'))) {
      process.stderr.write('Installed launcher: the installed bundle is damaged.\\n');
      process.exitCode = 19;
    }
  }
  void installed();
}
`;

function copyNode(layout: PortableLayout): void {
  const executable = realpathSync(process.execPath);
  mkdirSync(dirname(layout.runtimeNodePath), { recursive: true });
  copyFileSync(executable, layout.runtimeNodePath, constants.COPYFILE_FICLONE);
  copyFileSync(executable, layout.primaryLauncherPath, constants.COPYFILE_FICLONE);
  if (process.platform !== "darwin") return;
  // Homebrew links libnode relative to the executable. Official builds need no adjacent lib.
  const libraries = join(dirname(executable), "..", "lib");
  if (!existsSync(libraries)) return;
  const runtimeLib = join(layout.resourceRoot, "runtime", "node", "lib");
  for (const name of readdirSync(libraries).filter((file) => /^libnode\.\d+\.dylib$/u.test(file))) {
    mkdirSync(runtimeLib, { recursive: true });
    copyFileSync(join(libraries, name), join(runtimeLib, name), constants.COPYFILE_FICLONE);
  }
}

function entry(layout: PortableLayout): string {
  return join(layout.appRoot, "dist", "cli", "index.js");
}

function writePackage(root: string, version: string): PortableLayout {
  const layout = layoutFor(TARGET, root);
  mkdirSync(dirname(entry(layout)), { recursive: true });
  mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
  copyNode(layout);
  writeFileSync(layout.packageJsonPath, JSON.stringify({ name: "@oscharko-dev/keiko", version }));
  writeFileSync(
    layout.setupManifestPath,
    JSON.stringify({
      schemaVersion: 1,
      platformTarget: TARGET,
      packageName: "@oscharko-dev/keiko",
      packageVersion: version,
      stable: true,
      primaryLauncher: basename(layout.primaryLauncherPath),
      bootstrapUpdateEligible: false,
      runtime: { nodePlatform: "win32", nodeArchitecture: "x64" },
    }),
  );
  writeFileSync(entry(layout), ENTRY);
  return layout;
}

function track(child: ChildProcess): Promise<unknown> {
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
  });
  children.push({ child, closed });
  return new Promise((resolve) => {
    child.once("message", resolve);
    child.once("error", () => {
      resolve(undefined);
    });
    child.once("close", () => {
      resolve(undefined);
    });
  });
}

afterEach(async () => {
  const tracked = children.splice(0);
  for (const { child } of tracked) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  await Promise.all(tracked.map(({ closed }) => closed));
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

class LauncherProbe {
  readonly launches: { readonly program: string; readonly report: Promise<unknown> }[] = [];

  public constructor(public readonly context: Fixture) {}

  readonly spawn = (
    program: string,
    args: readonly string[],
    options: SpawnOptions,
  ): ChildProcess => {
    const layout = layoutFor(TARGET, dirname(program));
    const { stateDir, installed } = this.context;
    expect(program).toBe(installed.primaryLauncherPath);
    expect(existsSync(portableManagedSetupLockPath(TARGET, installed.installRoot))).toBe(false);
    const child = spawn(program, [entry(layout), "--launcher", ...args], {
      ...options,
      env: {
        ...options.env,
        DYLD_LIBRARY_PATH: join(layout.resourceRoot, "runtime", "node", "lib"),
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const report = track(child);
    if (args.length === 0) this.launches.push({ program, report });
    expect(options.env?.KEIKO_STATE_DIR).toBe(stateDir);
    return child;
  };
}

interface Fixture {
  readonly root: string;
  readonly stateDir: string;
  readonly installed: PortableLayout;
  readonly env: EnvSource;
  readonly messages: string[];
  readonly events: SecurityLogEvent[];
}

function fixture(custom = false): Fixture {
  const root = mkdtempSync(join(homedir(), "portable-process-"));
  roots.push(root);
  const logs = join(root, "temp");
  mkdirSync(logs);
  const env = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: join(root, "roaming"),
    LOCALAPPDATA: join(root, "local"),
    TEMP: logs,
    TMP: logs,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_TEST_PROFILE_SETTING: "retained",
    SystemRoot: process.env.SystemRoot,
  };
  const path = custom ? join(root, "custom-install") : defaultManagedRoot(TARGET, env, root);
  return {
    root,
    stateDir: join(root, "state"),
    installed: layoutFor(TARGET, path),
    env,
    messages: [],
    events: [],
  };
}

function fixtureArgs(
  command: string,
  source: PortableLayout,
  context: Fixture,
  explicit = true,
): string[] {
  return [
    command,
    "--target",
    TARGET,
    "--portable-root",
    source.installRoot,
    "--state-dir",
    context.stateDir,
    ...(explicit ? ["--managed-root", context.installed.installRoot] : []),
  ];
}

function clickEnv(source: PortableLayout, context: Fixture): EnvSource {
  return {
    ...context.env,
    KEIKO_CLI_BIN_PATH: entry(source),
    keiko_cli_bin_path: entry(source),
    KEIKO_UI_STATIC_ROOT: join(source.appRoot, "dist", "ui", "static"),
    KEIKO_LOCAL_STATE_AUDITOR: join(source.appRoot, "scripts", "lib", "local-state-audit.mjs"),
    KEIKO_PORTABLE_UI_LAUNCH: "1",
    KEIKO_PORTABLE_FAILURE_NOTE: join(context.root, "temp", "keiko-launch-note-293.txt"),
    KEIKO_STATE_DIR: join(context.root, "discarded-state"),
  };
}

function cliDeps(context: Fixture, probe: LauncherProbe): PortableSetupDeps {
  return {
    homedir: (): string => context.root,
    recoverNormalStartupFn: (): Promise<{ readonly status: "normal" }> =>
      Promise.resolve({ status: "normal" }),
    spawnFn: probe.spawn,
    lifecycleFn: (command): Promise<number> => {
      expect(command).toBe("stop");
      return Promise.resolve(0);
    },
    notifyFailureFn: (message): void => {
      context.messages.push(message);
    },
    smartAppControlStateFn: (): "off" => "off",
    securityLogSinkFactory: (): SecurityLogSink => ({
      write: (event): void => {
        context.events.push(event);
      },
    }),
  };
}

function invoke(
  args: string[],
  context: Fixture,
  env: EnvSource,
  deps: PortableSetupDeps,
): Promise<number> {
  const append = (message: string): void => {
    context.messages.push(message);
  };
  return runPortableCli(args, { out: append, err: append }, env, deps);
}

async function setup(
  context: Fixture,
  source: PortableLayout,
  deps: PortableSetupDeps,
): Promise<void> {
  expect(
    await invoke(fixtureArgs("setup", source, context), context, context.env, deps),
    context.messages.join(""),
  ).toBe(0);
}

async function expectInstalled(probe: LauncherProbe, version: string): Promise<void> {
  const launch = probe.launches.at(-1);
  const { installed, stateDir } = probe.context;
  expect(launch?.program).toBe(installed.primaryLauncherPath);
  expect(await launch?.report).toMatchObject({
    program: realpathSync(installed.runtimeNodePath),
    entry: entry(installed),
    launcher: realpathSync(installed.primaryLauncherPath),
    state: stateDir,
    profileSetting: "retained",
    version,
  });
  const report: unknown = await launch?.report;
  expect(report).not.toHaveProperty("inheritedEntry");
  expect(report).not.toHaveProperty("inheritedStatic");
  expect(report).not.toHaveProperty("inheritedAudit");
  expect(report).not.toHaveProperty("inheritedNote");
}

it.each([
  ["older", KEIKO_PRODUCT_VERSION, NEWER_VERSION],
  ["same", KEIKO_PRODUCT_VERSION, KEIKO_PRODUCT_VERSION],
  ["newer", NEWER_VERSION, KEIKO_PRODUCT_VERSION],
] as const)(
  "uses the installed native launcher for a %s download",
  async (_case, clicked, installed) => {
    const context = fixture();
    const probe = new LauncherProbe(context);
    const deps = cliDeps(context, probe);
    const previous = writePackage(join(context.root, "previous-download"), installed);
    const source = writePackage(join(context.root, "clicked-download"), clicked);
    await setup(context, previous, deps);
    expect(
      await invoke(
        fixtureArgs("launch", source, context),
        context,
        clickEnv(source, context),
        deps,
      ),
      context.messages.join(""),
    ).toBe(0);
    await expectInstalled(probe, NEWER_VERSION === clicked ? clicked : installed);
    expect(probe.launches).toHaveLength(1);
    const event = context.events.find((line) => line.op === "portable.launch.handoff");
    expectActivityLogProof(
      "portable.launch.handoff.outcome",
      formatActivityLogProofLine(event ?? {}),
    );
  },
);

it("keeps a superseded download from stopping the installed Keiko", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const old = writePackage(join(context.root, "previous-download"), "1.0.0");
  const clicked = writePackage(join(context.root, "clicked-download"), KEIKO_PRODUCT_VERSION);
  const latest = writePackage(join(context.root, "other-download"), NEWER_VERSION);
  await setup(context, old, deps);

  const actual =
    await vi.importActual<typeof import("./portable-install.js")>("./portable-install.js");
  vi.mocked(withPortableManagedMutation)
    .mockImplementationOnce(actual.withPortableManagedMutation)
    .mockImplementationOnce((options, operation): Promise<unknown> => {
      actual.upgradeManagedInstall({
        target: TARGET,
        source: actual.validatePortableRoot(TARGET, latest.installRoot),
        current: actual.validatePortableRoot(TARGET, context.installed.installRoot),
        managedRoot: context.installed.installRoot,
        stateDir: context.stateDir,
        env: context.env,
        home: context.root,
        now: new Date(0),
        io: { out: (): void => undefined, err: (): void => undefined },
      });
      return actual.withPortableManagedMutation(options, operation);
    });
  const stop = vi.fn<NonNullable<PortableSetupDeps["lifecycleFn"]>>().mockResolvedValue(0);
  expect(
    await invoke(fixtureArgs("launch", clicked, context), context, clickEnv(clicked, context), {
      ...deps,
      lifecycleFn: stop,
    }),
    context.messages.join(""),
  ).toBe(0);
  expect(stop).not.toHaveBeenCalled();
  await expectInstalled(probe, NEWER_VERSION);
});

it("uses the registered custom root when no managed root was passed", async () => {
  const context = fixture(true);
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const previous = writePackage(join(context.root, "previous-download"), NEWER_VERSION);
  const source = writePackage(join(context.root, "clicked-download"), KEIKO_PRODUCT_VERSION);
  await setup(context, previous, deps);
  expect(
    await invoke(
      fixtureArgs("launch", source, context, false),
      context,
      clickEnv(source, context),
      deps,
    ),
    context.messages.join(""),
  ).toBe(0);
  await expectInstalled(probe, NEWER_VERSION);
  expect(existsSync(defaultManagedRoot(TARGET, context.env, context.root))).toBe(false);
});

it("hands the recovered endpoint to the selected installed launcher", async () => {
  const context = fixture(true);
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "previous-download"), NEWER_VERSION);
  await setup(context, source, deps);
  const manifestPath = context.installed.setupManifestPath;
  const manifest = readFileSync(manifestPath, "utf8");
  writeFileSync(manifestPath, manifest + "\n");
  const descriptor = {
    sessionId: "session-fixture",
    targetVersion: NEWER_VERSION,
    lockIdentity: "a".repeat(64),
    activationId: "b".repeat(32),
    planSha256: "c".repeat(64),
    launchId: "d".repeat(32),
    host: "127.0.0.1" as const,
    port: 4321,
    expectedVersion: NEWER_VERSION,
  };
  const encoded = Buffer.from(JSON.stringify(descriptor), "utf8").toString("base64url");
  let reconciled = 0;
  expect(
    await invoke(
      fixtureArgs("launch", source, context, false),
      context,
      clickEnv(source, context),
      {
        ...deps,
        recoverNormalStartupFn: (input) => {
          expect(input.foregroundHandoff).toBe(true);
          expect(input.expectedManagedRoot).toBe(context.installed.installRoot);
          writeFileSync(manifestPath, manifest);
          reconciled += 1;
          return Promise.resolve({ status: "recovered", descriptor });
        },
      },
    ),
  ).toBe(0);
  await expectInstalled(probe, NEWER_VERSION);
  expect(await probe.launches[0]?.report).toHaveProperty("recovered", encoded);
  expect(reconciled).toBe(1);
});

it("admits a recovery continuation only from the actual installed runtime and entry", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "download"), KEIKO_PRODUCT_VERSION);
  await setup(context, source, deps);
  const descriptor = {
    sessionId: "session-fixture",
    targetVersion: KEIKO_PRODUCT_VERSION,
    lockIdentity: "a".repeat(64),
    activationId: "b".repeat(32),
    planSha256: "c".repeat(64),
    launchId: "d".repeat(32),
    host: "127.0.0.1" as const,
    port: 4321,
    expectedVersion: KEIKO_PRODUCT_VERSION,
  };
  const encoded = Buffer.from(JSON.stringify(descriptor), "utf8").toString("base64url");
  const env = { ...context.env, KEIKO_PORTABLE_RECOVERED_LAUNCH: encoded };
  const installed = context.installed;
  const args = fixtureArgs("launch", installed, context);
  const recover = {
    ...deps,
    recoverNormalStartupFn: (
      input: Parameters<NonNullable<PortableSetupDeps["recoverNormalStartupFn"]>>[0],
    ): Promise<{ readonly status: "recovered"; readonly descriptor: typeof descriptor }> => {
      expect(input.continuedLaunch).toBe(encoded);
      return Promise.resolve({ status: "recovered" as const, descriptor });
    },
    lifecycleFn: (command: string, startArgs: readonly string[]): Promise<number> => {
      expect(command).toBe("start");
      expect(startArgs).toEqual([
        "--open",
        "--state-dir",
        context.stateDir,
        "--host",
        "127.0.0.1",
        "--port",
        "4321",
      ]);
      return Promise.resolve(0);
    },
  };
  expect(
    await invoke(args, context, env, {
      ...recover,
      runningProgram: { nodePath: source.runtimeNodePath, entryPath: entry(source) },
    }),
  ).toBe(1);
  expect(context.messages.join("")).toContain(
    "recovered portable launch must run from the installed Keiko",
  );
  expect(
    await invoke(args, context, env, {
      ...recover,
      runningProgram: { nodePath: installed.runtimeNodePath, entryPath: entry(installed) },
    }),
  ).toBe(0);
  expect(probe.launches).toEqual([]);
});

it("starts the restored previous launcher when promotion fails", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const previous = writePackage(join(context.root, "previous-download"), KEIKO_PRODUCT_VERSION);
  const source = writePackage(join(context.root, "clicked-download"), NEWER_VERSION);
  await setup(context, previous, deps);
  writeFileSync(
    join(context.root, "roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk"),
    "foreign shortcut fixture",
  );
  expect(
    await invoke(fixtureArgs("launch", source, context), context, clickEnv(source, context), deps),
  ).toBe(0);
  await expectInstalled(probe, KEIKO_PRODUCT_VERSION);
  const failure = context.events.find((event) => event.op === "portable.launch.failed");
  expect(failure?.extra?.reason).toBe("upgrade-failed");
});

it("uses the installed controller to reopen the same live UI process", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "previous-download"), KEIKO_PRODUCT_VERSION);
  await setup(context, source, deps);
  const { installed, stateDir } = context;
  const held = await track(
    spawn(installed.runtimeNodePath, [entry(installed), "--hold"], {
      cwd: installed.appRoot,
      env: {
        ...context.env,
        DYLD_LIBRARY_PATH: join(installed.resourceRoot, "runtime", "node", "lib"),
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    }),
  );
  expect(held).toMatchObject({
    program: realpathSync(installed.runtimeNodePath),
    entry: entry(installed),
  });
  const { pid } = held as { readonly pid: number };
  const launchId = "e".repeat(32);
  writeExclusivePidFile(join(stateDir, "ui.pid"), pid, launchId, true);
  writeFileSync(
    join(stateDir, "fixture-health.json"),
    JSON.stringify({ status: "ok", version: KEIKO_PRODUCT_VERSION, launchId, pid }),
  );
  expect(
    await invoke(fixtureArgs("launch", source, context), context, clickEnv(source, context), deps),
  ).toBe(0);
  await expectInstalled(probe, KEIKO_PRODUCT_VERSION);
  expect(await probe.launches[0]?.report).toHaveProperty("reopenedPid", pid);
  expect(readPidRecord(join(stateDir, "ui.pid"))?.pid).toBe(pid);
  expect(existsSync(join(stateDir, UI_BROWSER_OPEN_REQUEST_FILE))).toBe(true);
});

it("returns the installed launcher failure to the clicked launcher with one message", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "previous-download"), KEIKO_PRODUCT_VERSION);
  await setup(context, source, deps);
  writeFileSync(join(context.stateDir, "fixture-failure"), "");
  expect(
    await invoke(
      fixtureArgs("launch", source, context),
      context,
      {
        ...clickEnv(source, context),
        FIXTURE_LEGACY: "1",
      },
      deps,
    ),
  ).toBe(19);
  await expectInstalled(probe, KEIKO_PRODUCT_VERSION);
  expect(await probe.launches[0]?.report).toHaveProperty("messages", [
    "Installed launcher: the installed bundle is damaged.",
  ]);
  expect(context.messages.filter((message) => message.includes("damaged"))).toEqual([]);
  expect(readFileSync(join(context.root, "temp", "keiko-launch-note-293.txt"), "utf8")).toBe(
    "installed-launcher-reported",
  );
});

it("relays the installed launcher's own note for the clicked launcher to display", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "download"), KEIKO_PRODUCT_VERSION);
  mkdirSync(context.stateDir, { recursive: true });
  writeFileSync(join(context.stateDir, "fixture-failure"), "");
  const env = clickEnv(source, context);
  expect(await invoke(fixtureArgs("launch", source, context), context, env, deps)).toBe(19);
  await expectInstalled(probe, KEIKO_PRODUCT_VERSION);
  expect(context.messages.filter((message) => message.includes("damaged"))).toEqual([]);
  expect(readdirSync(join(context.root, "temp"))).toEqual(["keiko-launch-note-293.txt"]);
  expect(readFileSync(join(context.root, "temp", "keiko-launch-note-293.txt"), "utf8")).toBe(
    "installed-launcher-unavailable",
  );
});

it("keeps failure feedback with the clicked launcher when a modern launcher leaves no note", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "download"), KEIKO_PRODUCT_VERSION);
  await setup(context, source, deps);
  writeFileSync(join(context.stateDir, "fixture-failure"), "");
  const env = { ...clickEnv(source, context), FIXTURE_NO_NOTE: "1" };

  expect(await invoke(fixtureArgs("launch", source, context), context, env, deps)).toBe(19);

  await expectInstalled(probe, KEIKO_PRODUCT_VERSION);
  expect(readdirSync(join(context.root, "temp"))).toEqual(["keiko-launch-note-293.txt"]);
  expect(readFileSync(join(context.root, "temp", "keiko-launch-note-293.txt"), "utf8")).toBe(
    "launch-error",
  );
});

it("reports a missing installed launcher without starting the downloaded program", async () => {
  const context = fixture();
  const probe = new LauncherProbe(context);
  const deps = cliDeps(context, probe);
  const source = writePackage(join(context.root, "previous-download"), KEIKO_PRODUCT_VERSION);
  await setup(context, source, deps);
  unlinkSync(context.installed.primaryLauncherPath);
  expect(
    await invoke(fixtureArgs("launch", source, context), context, clickEnv(source, context), deps),
  ).toBe(1);
  expect(probe.launches).toEqual([]);
  expect(context.messages.join("")).toContain("installed Keiko launcher is missing");
  expect(readFileSync(join(context.root, "temp", "keiko-launch-note-293.txt"), "utf8")).toBe(
    "installed-launcher-unavailable",
  );
});
