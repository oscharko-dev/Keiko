import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { spawn, type SpawnOptions } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";

const windowsLocalVolumeTestControl = vi.hoisted(() => ({
  acceptLocalFixture: false,
  slowHost: false,
  checkedPaths: [] as string[],
}));

vi.mock("@oscharko-dev/keiko-security/windows-local-volume", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-local-volume")>();
  return {
    ...actual,
    assertWindowsLocalVolume: (
      path: string,
      options?: Parameters<typeof actual.assertWindowsLocalVolume>[1],
    ): void => {
      if (windowsLocalVolumeTestControl.acceptLocalFixture) {
        windowsLocalVolumeTestControl.checkedPaths.push(path);
        if (windowsLocalVolumeTestControl.slowHost) {
          options?.securityLogSink?.write({
            category: "diagnostic",
            level: "info",
            op: "security.windows-program.run",
            durationMs: 2000,
            extra: { program: "local-volume", outcome: "completed", languageMode: "full" },
          });
        }
        return;
      }
      actual.assertWindowsLocalVolume(path, options);
    },
  };
});

import { runPortableCli as invokePortableCli, type PortableSetupDeps } from "./portable.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import { windowsLauncher } from "./launcher-platforms.js";
import {
  PortableSetupBusyError,
  portableManagedSetupLockPath,
  sameRealPath,
  validatePortableRoot,
} from "./portable-install.js";
import type { LaunchFailureReason } from "./launch-failure-note.js";
import { PortableLaunchRefusal } from "./portable-launch-failure.js";
import { parseWindowsStartMenuRegistration } from "./portable-maintenance.js";
import { assertManagedRootAllowed } from "./portable-root-policy.js";
import {
  readPortableInstallRegistration,
  writeFailedRegistration,
  writeManagedRegistration,
} from "./portable-registration.js";
import { defaultManagedRoot, isPortableTarget, layoutFor } from "./portable-shared.js";
import { hashPortableTreeKht1 } from "@oscharko-dev/keiko-security/portable-tree-attestation";
import { loadServer } from "./lazy-modules.js";

// The default startup recovery loads the whole keiko-server package on first use. Under vitest that
// is a cold module graph of thousands of built files, which vite processes one by one: 26 to 29 s
// measured twice in the gates container (arm64, 16 cores) against 3.5 s for the same import from
// plain Node. The first test that reaches it would carry that one-time cost inside its own 15 s
// budget and fail on a host that is slower than the CI runner, while proving nothing about portable
// recovery. Loading it here, during collection, puts the cost where no test budget runs; the loader
// is memoised, so every test that uses the real recovery then finds the package loaded. The test's
// own 15-second budget and every assertion are unchanged.
await loadServer();

// A same-root launch fixture stands in for the Node and entry started by its own launcher.
function runPortableCli(
  args: Parameters<typeof invokePortableCli>[0],
  io: Parameters<typeof invokePortableCli>[1],
  env: Parameters<typeof invokePortableCli>[2],
  deps: PortableSetupDeps = {},
): ReturnType<typeof invokePortableCli> {
  const flag = (name: string): string | undefined =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const target = flag("--target");
  const root = flag("--portable-root");
  const managed = flag("--managed-root");
  if (
    args[0] !== "launch" ||
    !isPortableTarget(target) ||
    root === undefined ||
    managed === undefined
  ) {
    return invokePortableCli(args, io, env, deps);
  }
  const layout = layoutFor(target, root);
  if (!sameRealPath(layout.installRoot, managed)) return invokePortableCli(args, io, env, deps);
  return invokePortableCli(args, io, env, {
    runningProgram: {
      nodePath: layout.runtimeNodePath,
      entryPath: join(layout.appRoot, "dist", "cli", "index.js"),
    },
    ...deps,
  });
}

function recordLauncher(events: string[]): NonNullable<PortableSetupDeps["spawnFn"]> {
  return (program, args) => {
    if (args.length === 0) events.push(program);
    return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  };
}

type PortableTarget = "windows-x64" | "macos-arm64" | "macos-x64";

const roots: string[] = [];
const NOW = new Date("2026-07-06T00:00:00.000Z");

function tempRoot(): string {
  const base = join(homedir(), ".keiko-test-roots");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "portable-cli-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function capture(): {
  readonly io: { readonly out: (text: string) => void; readonly err: (text: string) => void };
  readonly out: () => string;
  readonly err: () => string;
} {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      out: (text: string): void => {
        stdout += text;
      },
      err: (text: string): void => {
        stderr += text;
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function setupManifest(target: PortableTarget, version = "0.2.11"): string {
  const runtime =
    target === "windows-x64"
      ? { nodePlatform: "win32", nodeArchitecture: "x64" }
      : {
          nodePlatform: "darwin",
          nodeArchitecture: target === "macos-arm64" ? "arm64" : "x64",
        };
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      platformTarget: target,
      packageName: "@oscharko-dev/keiko",
      packageVersion: version,
      stable: true,
      primaryLauncher: target === "windows-x64" ? "Keiko.exe" : "Keiko.app",
      bootstrapUpdateEligible: false,
      runtime,
    },
    null,
    2,
  )}\n`;
}

function setupManifestRecord(target: PortableTarget): Record<string, unknown> {
  return JSON.parse(setupManifest(target)) as Record<string, unknown>;
}

function writeSetupManifest(root: string, manifest: unknown): void {
  writeFileSync(
    join(root, ".portable", "setup-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeApp(appRoot: string, version = "0.2.11"): void {
  mkdirSync(join(appRoot, "dist", "cli"), { recursive: true });
  writeFileSync(
    join(appRoot, "package.json"),
    `${JSON.stringify({ name: "@oscharko-dev/keiko", version }, null, 2)}\n`,
  );
  writeFileSync(join(appRoot, "dist", "cli", "index.js"), "fixture cli\n");
}

function writeWindowsFixture(root: string, version = "0.2.11", manifestVersion = "0.2.11"): void {
  mkdirSync(join(root, "runtime", "node"), { recursive: true });
  mkdirSync(join(root, ".portable"), { recursive: true });
  writeApp(join(root, "app"), version);
  writeFileSync(join(root, "runtime", "node", "node.exe"), "fixture node\n");
  writeFileSync(join(root, "Keiko.exe"), "fixture launcher\n");
  writeFileSync(
    join(root, ".portable", "setup-manifest.json"),
    setupManifest("windows-x64", manifestVersion),
  );
}

async function writeWindowsGenerationFixture(root: string, version = "0.3.17"): Promise<string> {
  const launcher = Buffer.from("signed root launcher");
  const provisionalRoot = join(root, ".portable", "generations", "pending");
  mkdirSync(join(provisionalRoot, "runtime", "node"), { recursive: true });
  mkdirSync(join(provisionalRoot, "runtime", "native"), { recursive: true });
  writeApp(join(provisionalRoot, "app"), version);
  writeFileSync(join(provisionalRoot, "runtime", "node", "node.exe"), "node");
  writeFileSync(
    join(provisionalRoot, "runtime", "native", "keiko-runtime-supervisor.exe"),
    "supervisor",
  );
  writeFileSync(
    join(provisionalRoot, "runtime", "native", "keiko-runtime-attestation.exe"),
    "attestation",
  );
  mkdirSync(join(root, "support"), { recursive: true });
  writeFileSync(join(root, "Keiko.exe"), launcher);
  writeFileSync(
    join(root, "support", "keiko-support.cmd"),
    '@echo off\r\nset "SCRIPT_DIR=%~dp0"\r\n"%SCRIPT_DIR%..\\Keiko.exe" %*\r\n',
  );
  const treeSha256 = await hashPortableTreeKht1(provisionalRoot, {
    deadline: Date.now() + 5_000,
    now: Date.now,
    yieldControl: () => Promise.resolve(),
  });
  renameSync(provisionalRoot, join(root, ".portable", "generations", treeSha256));
  writeSetupManifest(root, {
    schemaVersion: 2,
    platformTarget: "windows-x64",
    packageName: "@oscharko-dev/keiko",
    packageVersion: version,
    stable: true,
    primaryLauncher: "Keiko.exe",
    bootstrapUpdateEligible: false,
    runtime: { nodePlatform: "win32", nodeArchitecture: "x64" },
    windowsGeneration: {
      schemaVersion: 1,
      resourceRoot: `.portable/generations/${treeSha256}`,
      treeHashSchema: "KHT1",
      treeSha256,
      launcherPath: "Keiko.exe",
      launcherSha256: createHash("sha256").update(launcher).digest("hex"),
    },
  });
  return treeSha256;
}

function writeMacFixture(
  root: string,
  target: "macos-arm64" | "macos-x64",
  version = "0.2.11",
  manifestVersion = "0.2.11",
): string {
  const app = join(root, "Keiko.app");
  const resources = join(app, "Contents", "Resources");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(resources, "runtime", "node", "bin"), { recursive: true });
  mkdirSync(join(resources, ".portable"), { recursive: true });
  writeApp(join(resources, "app"), version);
  writeFileSync(join(resources, "runtime", "node", "bin", "node"), "fixture node\n");
  writeFileSync(join(app, "Contents", "MacOS", "Keiko"), "fixture launcher\n");
  writeFileSync(
    join(resources, ".portable", "setup-manifest.json"),
    setupManifest(target, manifestVersion),
  );
  return app;
}

function windowsPortableEnv(home: string): {
  readonly APPDATA: string;
  readonly LOCALAPPDATA: string;
} {
  return {
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
  };
}

function writePortableFixture(root: string, target: PortableTarget, version = "0.2.11"): string {
  if (target === "windows-x64") {
    writeWindowsFixture(root, version, version);
    return root;
  }
  writeMacFixture(root, target, version, version);
  return root;
}

function managedRootForTarget(home: string, target: PortableTarget): string {
  if (target === "windows-x64") return join(home, "managed", "Keiko");
  return join(home, "Applications", "Keiko.app");
}

function appPackagePath(managedRoot: string, target: PortableTarget): string {
  if (target === "windows-x64") return join(managedRoot, "app", "package.json");
  return join(managedRoot, "Contents", "Resources", "app", "package.json");
}

function packageVersionAt(managedRoot: string, target: PortableTarget): string {
  const parsed: unknown = JSON.parse(readFileSync(appPackagePath(managedRoot, target), "utf8"));
  if (!isRecord(parsed) || typeof parsed.version !== "string") {
    throw new Error("package fixture is malformed");
  }
  return parsed.version;
}

function portableLaunchArgs(
  target: PortableTarget,
  portableRoot: string,
  managedRoot: string,
  stateDir: string,
): readonly string[] {
  return [
    "launch",
    "--target",
    target,
    "--portable-root",
    portableRoot,
    "--managed-root",
    managedRoot,
    "--state-dir",
    stateDir,
  ];
}

function registration(stateDir: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    readFileSync(join(stateDir, "portable-install-state.json"), "utf8"),
  );
  if (!isRecord(parsed)) {
    throw new Error("portable registration is malformed");
  }
  return parsed;
}

function writePortableRegistration(stateDir: string, record: Record<string, unknown>): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "portable-install-state.json"),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

interface InvalidSetupManifestCase {
  readonly name: string;
  readonly manifest: (base: Record<string, unknown>) => unknown;
  readonly message: string;
}

const INVALID_SETUP_MANIFEST_CASES: readonly InvalidSetupManifestCase[] = [
  {
    name: "wrong schema",
    manifest: (base) => ({ ...base, schemaVersion: 2 }),
    message: "portable setup manifest is malformed",
  },
  {
    name: "unsupported target",
    manifest: (base) => ({ ...base, platformTarget: "linux-arm64" }),
    message: "portable setup manifest target is unsupported",
  },
  {
    name: "malformed package fields",
    manifest: (base) => ({ ...base, packageVersion: 11 }),
    message: "portable setup manifest package fields are malformed",
  },
  {
    name: "malformed state flags",
    manifest: (base) => ({ ...base, stable: "yes" }),
    message: "portable setup manifest state flags are malformed",
  },
  {
    name: "malformed launcher",
    manifest: (base) => ({ ...base, primaryLauncher: 42 }),
    message: "portable setup manifest launcher field is malformed",
  },
  {
    name: "malformed runtime",
    manifest: (base) => ({ ...base, runtime: null }),
    message: "portable setup manifest runtime is malformed",
  },
  {
    name: "unsupported runtime platform",
    manifest: (base) => ({
      ...base,
      runtime: { nodePlatform: "freebsd", nodeArchitecture: "x64" },
    }),
    message: "portable setup manifest runtime platform is unsupported",
  },
  {
    name: "unsupported runtime architecture",
    manifest: (base) => ({
      ...base,
      runtime: { nodePlatform: "win32", nodeArchitecture: "ppc64" },
    }),
    message: "portable setup manifest runtime architecture is unsupported",
  },
  {
    name: "target mismatch",
    manifest: (base) => ({ ...base, platformTarget: "macos-arm64" }),
    message: "portable setup manifest target mismatch",
  },
  {
    name: "package mismatch",
    manifest: (base) => ({ ...base, packageName: "keiko" }),
    message: "portable setup manifest package mismatch",
  },
  {
    name: "unstable release",
    manifest: (base) => ({ ...base, stable: false }),
    message: "portable setup manifest must describe a stable release",
  },
  {
    name: "bootstrap update eligible",
    manifest: (base) => ({ ...base, bootstrapUpdateEligible: true }),
    message: "bootstrap roots are not update eligible",
  },
  {
    name: "launcher mismatch",
    manifest: (base) => ({ ...base, primaryLauncher: "Keiko.app" }),
    message: "portable setup manifest launcher target mismatch",
  },
  {
    name: "runtime target mismatch",
    manifest: (base) => ({
      ...base,
      runtime: { nodePlatform: "darwin", nodeArchitecture: "arm64" },
    }),
    message: "portable setup manifest runtime target mismatch",
  },
];

describe("runPortableCli", () => {
  it("ignores a launch folder registration when KEIKO_STATE_DIR is empty", async () => {
    const home = tempRoot();
    const cwd = join(home, "launch");
    writePortableRegistration(cwd, {});
    const result = capture();
    const code = await runPortableCli(
      ["resolve-root", "--target", "windows-x64"],
      result.io,
      { ...windowsPortableEnv(home), KEIKO_STATE_DIR: "" },
      { cwd, homedir: () => home },
    );
    expect(code, result.err()).toBe(0);
    expect(result.out().trim()).toBe(join(home, "AppData", "Local", "Programs", "Keiko"));
  });

  it("records one install-layout normalization even when the Windows volume check is slow", async () => {
    const home = tempRoot();
    const stateDir = join(home, ".keiko");
    const events: SecurityLogEvent[] = [];
    const correlationId = "00000000-0000-4000-8000-000000000001";

    windowsLocalVolumeTestControl.acceptLocalFixture = true;
    windowsLocalVolumeTestControl.slowHost = true;
    try {
      await runPortableCli(
        ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
        capture().io,
        {
          ...windowsPortableEnv(home),
          [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
          [INSTALL_LAYOUT_CORRELATION_ID_ENV]: correlationId,
        },
        {
          homedir: () => home,
          securityLogSinkFactory: () => ({
            write: (event): void => void events.push(event),
          }),
        },
      );
    } finally {
      windowsLocalVolumeTestControl.acceptLocalFixture = false;
      windowsLocalVolumeTestControl.slowHost = false;
      windowsLocalVolumeTestControl.checkedPaths.length = 0;
    }

    expect(events.some((event) => event.op === "security.windows-program.run")).toBe(true);
    expect(events.filter((event) => event.op === "cli.install-layout.normalized")).toEqual([
      expect.objectContaining({ op: "cli.install-layout.normalized", correlationId }),
    ]);
  });

  it("consumes a normal Windows inspection allowance while the managed lock is active", async () => {
    const home = tempRoot();
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(home, ".keiko");
    const env = windowsPortableEnv(home);
    const selected = await writeWindowsGenerationFixture(managedRoot);
    const managed = validatePortableRoot("windows-x64", managedRoot);
    writeManagedRegistration({
      stateDir,
      layout: managed.layout,
      manifest: managed.manifest,
      env,
      home,
      now: NOW,
    });
    const candidate = "b".repeat(64);
    const candidateRoot = join(managedRoot, ".portable", "generations", candidate);
    mkdirSync(join(candidateRoot, "app"), { recursive: true });
    mkdirSync(join(candidateRoot, "runtime", "native"), { recursive: true });
    writeFileSync(join(candidateRoot, "app", "package.json"), "fixture");
    writeFileSync(
      join(candidateRoot, "runtime", "native", "keiko-runtime-attestation.exe"),
      "attestation",
    );
    const c = capture();
    let launchedFrom: string | undefined;

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        join(home, "missing-clicked-package"),
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      {
        cwd: home,
        homedir: () => home,
        platform: () => "win32",
        arch: () => "x64",
        recoverNormalStartupFn: () =>
          Promise.resolve({
            status: "normal",
            inspectionAllowance: {
              kind: "windows-generation-v1",
              managedRoot,
              activationId: "c".repeat(32),
              allowedResourceRoots: [
                `.portable/generations/${selected}`,
                `.portable/generations/${candidate}`,
              ],
            },
          }),
        spawnFn: (command, args) => {
          expect(existsSync(portableManagedSetupLockPath("windows-x64", managedRoot))).toBe(false);
          if (args.length === 0) launchedFrom = command;
          return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        },
      },
    );

    expect(code).toBe(0);
    expect(c.err()).toBe("");
    expect(launchedFrom).toBe(managed.layout.primaryLauncherPath);
  });

  it("rejects unknown content under a recovery-allowed Windows generation", async () => {
    const home = tempRoot();
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(home, ".keiko");
    const env = windowsPortableEnv(home);
    const selected = await writeWindowsGenerationFixture(managedRoot);
    const managed = validatePortableRoot("windows-x64", managedRoot);
    writeManagedRegistration({
      stateDir,
      layout: managed.layout,
      manifest: managed.manifest,
      env,
      home,
      now: NOW,
    });
    const candidate = "b".repeat(64);
    const candidateRoot = join(managedRoot, ".portable", "generations", candidate);
    mkdirSync(join(candidateRoot, "runtime", "native"), { recursive: true });
    writeFileSync(join(candidateRoot, "runtime", "native", "unknown.exe"), "unknown");
    const c = capture();
    let launched = false;

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        managedRoot,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      {
        cwd: home,
        homedir: () => home,
        platform: () => "win32",
        arch: () => "x64",
        recoverNormalStartupFn: () =>
          Promise.resolve({
            status: "normal",
            inspectionAllowance: {
              kind: "windows-generation-v1",
              managedRoot,
              activationId: "c".repeat(32),
              allowedResourceRoots: [
                `.portable/generations/${selected}`,
                `.portable/generations/${candidate}`,
              ],
            },
          }),
        lifecycleFn: () => {
          launched = true;
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(1);
    expect(launched).toBe(false);
    expect(c.err()).toContain(`.portable/generations/${candidate}/runtime/native/unknown.exe`);
  });

  it("attests a recovered Windows layout before transporting its launch descriptor", async () => {
    const home = tempRoot();
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(home, ".keiko");
    const env = windowsPortableEnv(home);
    const selected = await writeWindowsGenerationFixture(managedRoot);
    const managed = validatePortableRoot("windows-x64", managedRoot);
    writeManagedRegistration({
      stateDir,
      layout: managed.layout,
      manifest: managed.manifest,
      env,
      home,
      now: NOW,
    });
    const descriptor = {
      sessionId: "session-1",
      targetVersion: "0.3.17",
      lockIdentity: "d".repeat(64),
      activationId: "c".repeat(32),
      planSha256: "e".repeat(64),
      launchId: "launch-1",
      host: "127.0.0.1" as const,
      port: 4321,
      expectedVersion: "0.3.17",
    };
    const c = capture();
    let launchEnv: Readonly<Record<string, string | undefined>> | undefined;

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        join(home, "missing-clicked-package"),
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      {
        cwd: home,
        homedir: () => home,
        platform: () => "win32",
        arch: () => "x64",
        recoverNormalStartupFn: () =>
          Promise.resolve({
            status: "recovered",
            descriptor,
            inspectionAllowance: {
              kind: "windows-generation-v1",
              managedRoot,
              activationId: descriptor.activationId,
              allowedResourceRoots: [`.portable/generations/${selected}`],
            },
          }),
        encodeRecoveredLaunchFn: () => "encoded-recovery",
        spawnFn: (command, args, received) => {
          expect(command).toBe(managed.layout.primaryLauncherPath);
          if (args.length === 0) launchEnv = received.env;
          return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        },
      },
    );

    expect(code).toBe(0);
    expect(c.err()).toBe("");
    expect(launchEnv?.KEIKO_PORTABLE_RECOVERED_LAUNCH).toBe("encoded-recovery");
  });

  it("rejects an inspection allowance on a recovery-required result", async () => {
    const home = tempRoot();
    const c = capture();
    const recoveryRequired = {
      status: "recovery-required",
      inspectionAllowance: {
        kind: "windows-generation-v1",
        managedRoot: join(home, "managed", "Keiko"),
        activationId: "c".repeat(32),
        allowedResourceRoots: [`.portable/generations/${"a".repeat(64)}`],
      },
    } as const;

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        join(home, "missing"),
        "--managed-root",
        recoveryRequired.inspectionAllowance.managedRoot,
        "--state-dir",
        join(home, ".keiko"),
      ],
      c.io,
      windowsPortableEnv(home),
      {
        cwd: home,
        homedir: () => home,
        platform: () => "win32",
        arch: () => "x64",
        recoverNormalStartupFn: () =>
          Promise.resolve(recoveryRequired as unknown as { readonly status: "recovery-required" }),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("recovery-required result must not carry an inspection allowance");
  });

  it("runs Mac recovery before validating a stale clicked package root", async () => {
    const home = tempRoot();
    const c = capture();
    let recoveryCalls = 0;
    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "macos-arm64",
        "--portable-root",
        join(home, "missing-clicked-package"),
        "--managed-root",
        join(home, "Applications", "Keiko.app"),
        "--state-dir",
        join(home, ".keiko"),
      ],
      c.io,
      {},
      {
        cwd: home,
        homedir: () => home,
        platform: () => "darwin",
        arch: () => "arm64",
        recoverNormalStartupFn: (input) => {
          recoveryCalls += 1;
          expect(input.expectedManagedRoot).toBe(join(home, "Applications", "Keiko.app"));
          return Promise.resolve({ status: "recovery-required" });
        },
      },
    );

    expect(code).toBe(1);
    expect(recoveryCalls).toBe(1);
    expect(c.err()).toContain("portable update recovery is required before launch");
    expect(c.err()).not.toContain("portable root");
  });
  it("uses the canonical macOS Applications location as the managed default", () => {
    expect(defaultManagedRoot("macos-arm64", {}, "/Users/alice")).toBe("/Applications/Keiko.app");
    expect(defaultManagedRoot("macos-x64", {}, "/Users/alice")).toBe("/Applications/Keiko.app");
  });

  it("allows only Keiko's canonical macOS app inside the system Applications directory", () => {
    const stateDir = join(tempRoot(), "state");

    expect(() => {
      assertManagedRootAllowed("/Applications/Keiko.app", stateDir, "macos-arm64");
    }).not.toThrow();
    expect(() => {
      assertManagedRootAllowed("/Applications/Other.app", stateDir, "macos-arm64");
    }).toThrow("managed install root must be user-local or the canonical Keiko macOS app");
    expect(() => {
      assertManagedRootAllowed("/Applications/Keiko.app", stateDir, "windows-x64");
    }).toThrow("managed install root must be user-local or the canonical Keiko macOS app");
  });

  it.each([[[]], [["--help"]], [["-h"]]] as const)(
    "prints help for portable args %j",
    async (args) => {
      const c = capture();

      const code = await runPortableCli(args, c.io, {});

      expect(code).toBe(0);
      expect(c.out()).toContain("keiko portable setup");
    },
  );

  it.each([
    ["unknown command", ["bogus"]],
    ["unknown flag", ["setup", "--bogus"]],
    ["missing flag value", ["setup", "--target"]],
    ["unsupported target flag", ["setup", "--target", "linux-arm64"]],
  ] as const)("prints usage for invalid portable args: %s", async (_name, args) => {
    const c = capture();

    const code = await runPortableCli(args, c.io, {});

    expect(code).toBe(2);
    expect(c.err()).toContain("keiko portable setup");
  });

  it("rejects a host without an implicit portable target", async () => {
    const c = capture();

    const code = await runPortableCli(
      ["setup"],
      c.io,
      {},
      {
        platform: () => "freebsd",
        arch: () => "x64",
      },
    );

    expect(code).toBe(2);
    expect(c.err()).toContain("keiko portable setup");
  });

  it("creates the Windows Start Menu shortcut only during explicit setup and targets the managed install", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const managedRoot = join(env.LOCALAPPDATA, "Programs", "Keiko");
    const shortcut = join(
      env.APPDATA,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Keiko.lnk",
    );
    writeWindowsFixture(source);
    const c = capture();

    expect(existsSync(shortcut)).toBe(false);

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(0);
    expect(existsSync(shortcut)).toBe(true);
    expect(parseWindowsStartMenuRegistration(shortcut)).toBe(join(managedRoot, "Keiko.exe"));
  });

  it("fails closed and records a correlated body-free event for a hostile shortcut host root", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    const baseEnv = windowsPortableEnv(home);
    const env = { ...baseEnv, SystemRoot: String.raw`\\attacker\share` };
    const managedRoot = join(baseEnv.LOCALAPPDATA, "Programs", "Keiko");
    const shortcut = join(
      baseEnv.APPDATA,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Keiko.lnk",
    );
    const events: SecurityLogEvent[] = [];
    const selectedStateDirs: string[] = [];
    const securityLogSinkFactory = (selectedStateDir: string): SecurityLogSink => {
      selectedStateDirs.push(selectedStateDir);
      return {
        write(event): void {
          events.push(event);
        },
      };
    };
    writeWindowsFixture(source);
    const c = capture();
    windowsLocalVolumeTestControl.acceptLocalFixture = true;
    windowsLocalVolumeTestControl.checkedPaths.length = 0;

    try {
      const code = await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        c.io,
        env,
        { homedir: () => home, now: () => NOW, securityLogSinkFactory },
      );

      expect(code).toBe(1);
      expect(existsSync(shortcut)).toBe(false);
      expect(windowsLocalVolumeTestControl.checkedPaths.length).toBeGreaterThan(0);
      expect(windowsLocalVolumeTestControl.checkedPaths).toContain(root);
      expect(selectedStateDirs).toEqual([stateDir]);
      // #4358: the failed command also leaves its closed `portable.launch.failed` line. The pin on
      // the refusal itself is unchanged: exactly one security event, correlated and body-free.
      const refusal = events.filter(
        (event) => event.op === "security.windows-shortcut.system-root-refused",
      );
      expect(refusal).toHaveLength(1);
      expect(refusal[0]).toMatchObject({
        category: "security",
        op: "security.windows-shortcut.system-root-refused",
        errorKind: "unsafe-target",
        extra: { mode: "create", failureKind: "WindowsSystemDirectoryError" },
      });
      expect(refusal[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(
        events.filter((event) => event.op === "portable.launch.failed").map((e) => e.extra?.reason),
      ).toEqual(["setup-failed"]);
      expect(JSON.stringify(events)).not.toContain("attacker");
      expect(JSON.stringify(events)).not.toContain(shortcut);
    } finally {
      windowsLocalVolumeTestControl.acceptLocalFixture = false;
      windowsLocalVolumeTestControl.checkedPaths.length = 0;
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
    expect(windowsLocalVolumeTestControl.acceptLocalFixture).toBe(false);
  });

  it("promotes a flat Windows bootstrap payload into a manual-only managed root and records content-free state", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(root, "state");
    writeWindowsFixture(source);
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(0);
    expect(existsSync(join(managedRoot, "Keiko.exe"))).toBe(true);
    expect(registration(stateDir)).toMatchObject({
      schemaVersion: 1,
      status: "managed",
      updateEligible: false,
      platformTarget: "windows-x64",
      packageVersion: "0.2.11",
      stable: true,
    });
    expect(readFileSync(join(stateDir, "portable-install-state.json"), "utf8")).not.toContain(root);
  });

  it("stores a home-relative managed-root locator for a custom Windows managed root", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    writeWindowsFixture(source);

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      capture().io,
      env,
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(0);
    expect(readPortableInstallRegistration(stateDir)).toMatchObject({
      status: "managed",
      managedRootLocator: {
        kind: "home-relative",
        path: "PortableApps/Keiko",
      },
    });

    const resolved = capture();
    const resolveCode = await runPortableCli(
      ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
      resolved.io,
      env,
      { homedir: () => home },
    );

    expect(resolveCode).toBe(0);
    expect(resolved.out()).toBe(`${managedRoot}\n`);
    expect(resolved.err()).toBe("");

    const mismatchedTarget = capture();
    expect(
      await runPortableCli(
        ["resolve-root", "--target", "macos-x64", "--state-dir", stateDir],
        mismatchedTarget.io,
        env,
        { homedir: () => home },
      ),
    ).toBe(1);
    expect(mismatchedTarget.out()).toBe("");
    expect(mismatchedTarget.err()).toContain(
      "registered managed install target does not match the requested target",
    );
  });

  it("keeps a managed root whose name only begins with two dots home-relative", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const managedRoot = join(home, "..Keiko");
    const stateDir = join(root, "state");
    writeWindowsFixture(source);

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      capture().io,
      windowsPortableEnv(home),
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(0);
    expect(readPortableInstallRegistration(stateDir)).toMatchObject({
      managedRootLocator: { kind: "home-relative", path: "..Keiko" },
    });
  });

  it("retries an attested failed setup after rollback removed the managed root", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const originalSource = join(root, "original");
    const freshSource = join(root, "fresh");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    writeWindowsFixture(originalSource, "0.2.12", "0.2.12");
    writeWindowsFixture(freshSource, "0.2.13", "0.2.13");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          originalSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFailedRegistration("windows-x64", stateDir, NOW, "runtime invalid");
    rmSync(managedRoot, { recursive: true, force: true });

    const recovery = capture();
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          freshSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        recovery.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    expect(recovery.err()).toBe("");
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.13");
    expect(registration(stateDir)).toMatchObject({ status: "managed", packageVersion: "0.2.13" });
  });

  it("uses the target default when no managed install has been recorded", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const resolved = capture();

    const code = await runPortableCli(
      ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
      resolved.io,
      env,
      { homedir: () => home },
    );

    expect(code).toBe(0);
    expect(resolved.out()).toBe(`${join(env.LOCALAPPDATA, "Programs", "Keiko")}\n`);
    expect(resolved.err()).toBe("");
  });

  it.each([
    ["quote", 'unsafe" & echo injected'],
    ["control character", "unsafe\npath"],
  ])("rejects a fallback Windows root containing a %s", async (_name, unsafeSegment) => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const env = {
      ...windowsPortableEnv(home),
      LOCALAPPDATA: join(home, unsafeSegment),
    };
    const resolved = capture();

    const code = await runPortableCli(
      ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
      resolved.io,
      env,
      { homedir: () => home },
    );

    expect(code).toBe(1);
    expect(resolved.out()).toBe("");
    expect(resolved.err()).toContain("managed install root cannot be safely transported");
  });

  it("fails closed when a recorded managed install root cannot be attested", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    writeWindowsFixture(source);

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFileSync(join(managedRoot, ".portable", "setup-manifest.json"), "{}\n", "utf8");
    const resolved = capture();

    const code = await runPortableCli(
      ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
      resolved.io,
      env,
      { homedir: () => home },
    );

    expect(code).toBe(1);
    expect(resolved.out()).toBe("");
    expect(resolved.err()).toContain("registered managed install root could not be attested");
  });

  it("fails closed instead of defaulting when portable install state is malformed", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "portable-install-state.json"), "{}\n", "utf8");
    const resolved = capture();

    const code = await runPortableCli(
      ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
      resolved.io,
      env,
      { homedir: () => home },
    );

    expect(code).toBe(1);
    expect(resolved.out()).toBe("");
    expect(resolved.err()).toContain("portable install registration is invalid");
  });

  it("ignores hostile managed-root locators when reading portable install state", () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });

    for (const managedRootLocator of [
      { kind: "home-relative", path: "../escape" },
      { kind: "home-relative", path: "/tmp/Keiko" },
      { kind: "absolute-local", path: "PortableApps/Keiko" },
    ]) {
      writeFileSync(
        join(stateDir, "portable-install-state.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            status: "managed",
            updateEligible: false,
            platformTarget: "windows-x64",
            packageVersion: "0.2.11",
            stable: true,
            managedRootLocator,
            updatedAt: NOW.toISOString(),
          },
          null,
          2,
        )}\n`,
      );

      const registration = readPortableInstallRegistration(stateDir);
      expect(registration?.status).toBe("managed");
      expect(
        registration?.status === "managed" ? registration.managedRootLocator : undefined,
      ).toBeUndefined();
    }
  });

  it("creates the macOS managed app only during explicit setup", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const managedRoot = join(home, "Applications", "Keiko.app");
    const stateDir = join(root, "state");
    writeMacFixture(source, "macos-x64");
    const c = capture();

    expect(existsSync(managedRoot)).toBe(false);

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "macos-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      {},
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(0);
    expect(existsSync(join(managedRoot, "Contents", "MacOS", "Keiko"))).toBe(true);
    expect(registration(stateDir)).toMatchObject({
      status: "managed",
      platformTarget: "macos-x64",
      updateEligible: true,
    });
  });

  it.each(INVALID_SETUP_MANIFEST_CASES)(
    "rejects invalid setup manifest: $name",
    async ({ manifest, message }) => {
      const root = tempRoot();
      const source = join(root, "bootstrap");
      const stateDir = join(root, "state");
      writeWindowsFixture(source);
      writeSetupManifest(source, manifest(setupManifestRecord("windows-x64")));
      const c = capture();

      const code = await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          join(root, "managed", "Keiko"),
          "--state-dir",
          stateDir,
        ],
        c.io,
        {},
        { now: () => NOW },
      );

      expect(code).toBe(1);
      expect(c.err()).toContain(message);
      expect(registration(stateDir)).toMatchObject({
        status: "setup-failed",
        updateEligible: false,
      });
    },
  );

  it("records setup-failed as not update eligible when validation fails", async () => {
    const root = tempRoot();
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    const managedRoot = join(root, "managed", "Keiko");
    writeWindowsFixture(source, "0.2.10");
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      {},
      { now: () => NOW },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("portable app package version mismatch");
    expect(registration(stateDir)).toMatchObject({
      status: "setup-failed",
      updateEligible: false,
      platformTarget: "windows-x64",
    });

    const resolved = capture();
    expect(
      await runPortableCli(
        [
          "resolve-root",
          "--target",
          "windows-x64",
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        resolved.io,
        {},
      ),
    ).toBe(0);
    expect(resolved.out()).toBe(`${managedRoot}\n`);
    expect(resolved.err()).toBe("");
  });

  it("preserves a healthy managed registration when a new source fails before locking", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const invalidSource = join(root, "invalid-download");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "PortableApps", "Keiko");
    writeWindowsFixture(source, "0.2.12", "0.2.12");
    writeWindowsFixture(invalidSource, "0.2.13", "0.2.13");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFileSync(join(invalidSource, ".portable", "setup-manifest.json"), "{}\n", "utf8");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          invalidSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(registration(stateDir)).toMatchObject({
      status: "managed",
      packageVersion: "0.2.12",
    });
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.12");
  });

  it("preserves a custom-root registration when native shortcut repair is refused", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const retrySource = join(root, "retry-download");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "PortableApps", "Keiko");
    writeWindowsFixture(source, "0.2.12", "0.2.12");
    writeWindowsFixture(retrySource, "0.2.13", "0.2.13");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    const managedRegistration = registration(stateDir);
    writeFileSync(
      join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk"),
      "foreign launcher\n",
    );
    const retry = capture();

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          retrySource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        retry.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(retry.err()).toContain("portable registration refused unknown artifact");
    expect(registration(stateDir)).toEqual(managedRegistration);
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.12");
  });

  it("recovers a failed custom-root setup only from a fresh validated payload", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const customRoot = join(home, "Kéiko Üñîçødé & 100% ! ^ (Programs)", "Keiko");
    writeWindowsFixture(source, "0.2.12", "0.2.12");
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          customRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFailedRegistration("windows-x64", stateDir, NOW, "simulated setup failure");
    expect(registration(stateDir)).toMatchObject({ status: "setup-failed" });
    expect(registration(stateDir).installRootIdentitySha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(readFileSync(join(stateDir, "portable-install-state.json"), "utf8")).not.toContain(
      customRoot,
    );
    const resolved = capture();
    expect(
      await runPortableCli(
        ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
        resolved.io,
        env,
        { homedir: () => home },
      ),
    ).toBe(0);
    expect(resolved.out()).toBe(`${customRoot}\n`);
    expect(resolved.err()).toBe("");
    expect(existsSync(join(customRoot, "Keiko.exe"))).toBe(true);

    const samePath = capture();
    expect(
      await runPortableCli(
        portableLaunchArgs("windows-x64", customRoot, customRoot, stateDir),
        samePath.io,
        env,
        {
          homedir: () => home,
          now: () => NOW,
        },
      ),
    ).toBe(1);
    expect(samePath.err()).toContain("existing same-path managed install root is not attested");
    expect(registration(stateDir)).toMatchObject({ status: "setup-failed", updateEligible: false });

    const freshSource = join(root, "fresh-extracted-payload");
    writeWindowsFixture(freshSource, "0.2.13", "0.2.13");
    const recovery = capture();
    expect(
      await runPortableCli(
        [
          "launch",
          "--target",
          "windows-x64",
          "--portable-root",
          freshSource,
          "--state-dir",
          stateDir,
          "--no-relaunch",
        ],
        recovery.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    expect(recovery.out()).toContain("recovered at managed root");
    expect(recovery.err()).toBe("");
    expect(packageVersionAt(customRoot, "windows-x64")).toBe("0.2.13");
    expect(existsSync(join(env.LOCALAPPDATA, "Programs", "Keiko"))).toBe(false);
    expect(registration(stateDir)).toMatchObject({
      status: "managed",
      updateEligible: false,
      packageVersion: "0.2.13",
    });
  });

  it("rolls back failed-root recovery when native Windows registration cannot finalize", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const freshSource = join(root, "fresh-extracted-payload");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "PortableApps", "Keiko");
    writeWindowsFixture(source);
    writeWindowsFixture(freshSource, "0.2.12", "0.2.12");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFileSync(join(source, ".portable", "setup-manifest.json"), "{}\n", "utf8");
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    writeFailedRegistration("windows-x64", stateDir, NOW, "simulated setup failure");
    writeFileSync(
      join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk"),
      "foreign launcher\n",
    );
    const oldMarker = join(managedRoot, "app", "dist", "old-install-marker.txt");
    writeFileSync(oldMarker, "old\n");

    const resolved = capture();
    expect(
      await runPortableCli(
        ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
        resolved.io,
        env,
        { homedir: () => home },
      ),
    ).toBe(1);
    expect(resolved.err()).toContain("portable setup is incomplete");

    const recovery = capture();
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          freshSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        recovery.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(recovery.err()).toContain("portable registration refused unknown artifact");
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.11");
    expect(readFileSync(oldMarker, "utf8")).toBe("old\n");
    expect(registration(stateDir)).toMatchObject({ status: "setup-failed" });
    expect(registration(stateDir).installRootIdentitySha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("refuses a legacy Windows launcher redirected to a foreign allowed root", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const freshSource = join(root, "fresh-extracted-payload");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "PortableApps", "Keiko");
    const foreignRoot = join(home, "Documents", "UnrelatedApp");
    writeWindowsFixture(source);
    writeWindowsFixture(freshSource, "0.2.12", "0.2.12");
    writeWindowsFixture(foreignRoot, "9.9.9", "9.9.9");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFileSync(join(source, ".portable", "setup-manifest.json"), "{}\n", "utf8");
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    writeFailedRegistration("windows-x64", stateDir, NOW, "simulated setup failure");
    writeFileSync(join(foreignRoot, "foreign-marker.txt"), "keep\n");
    writeFileSync(
      join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.bat"),
      windowsLauncher.generateContent({
        exe: join(foreignRoot, "Keiko.exe"),
        port: undefined,
      }),
    );

    // With the setup-created `.lnk` still intact, recovery resolves through the ATTESTED managed
    // root (the registration identity chain validates it) — never through the foreign `.bat`.
    const viaShortcut = capture();
    expect(
      await runPortableCli(
        ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
        viaShortcut.io,
        env,
        { homedir: () => home },
      ),
    ).toBe(0);
    expect(viaShortcut.out().trim()).toBe(managedRoot);

    // The original #1394-era invariant, unchanged in strength: once only the redirected legacy
    // launcher remains, the foreign target must NOT resolve — fail closed.
    rmSync(join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk"), {
      force: true,
    });
    const resolved = capture();
    expect(
      await runPortableCli(
        ["resolve-root", "--target", "windows-x64", "--state-dir", stateDir],
        resolved.io,
        env,
        { homedir: () => home },
      ),
    ).toBe(1);
    expect(resolved.out()).toBe("");
    expect(resolved.err()).toContain("portable setup is incomplete");

    const recovery = capture();
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          freshSource,
          "--managed-root",
          foreignRoot,
          "--state-dir",
          stateDir,
        ],
        recovery.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(recovery.err()).toContain("does not match its recorded identity");
    expect(packageVersionAt(foreignRoot, "windows-x64")).toBe("9.9.9");
    expect(readFileSync(join(foreignRoot, "foreign-marker.txt"), "utf8")).toBe("keep\n");
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.11");
  });

  it("refuses recovery when a historically bound root was repurposed for user data", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const freshSource = join(root, "fresh-extracted-payload");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    writeWindowsFixture(source, "0.2.12", "0.2.12");
    writeWindowsFixture(freshSource, "0.2.13", "0.2.13");

    expect(
      await runPortableCli(
        [...portableLaunchArgs("windows-x64", source, managedRoot, stateDir), "--no-relaunch"],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFileSync(join(source, ".portable", "setup-manifest.json"), "{}\n", "utf8");
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    writeFailedRegistration("windows-x64", stateDir, NOW, "simulated setup failure");
    rmSync(managedRoot, { recursive: true, force: true });
    mkdirSync(managedRoot, { recursive: true });
    writeFileSync(join(managedRoot, "important.txt"), "preserve me\n");

    const recovery = capture();
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          freshSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        recovery.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(recovery.err()).toContain("does not match its recorded identity");
    expect(readFileSync(join(managedRoot, "important.txt"), "utf8")).toBe("preserve me\n");
  });

  it("does not overwrite a managed registration with a pre-lock validation failure", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    writeWindowsFixture(source, "0.2.12", "0.2.12");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    const managedRegistration = registration(stateDir);
    writeFileSync(join(source, ".portable", "setup-manifest.json"), "{}\n", "utf8");
    const lockPath = portableManagedSetupLockPath("windows-x64", managedRoot);
    mkdirSync(lockPath);
    writeFileSync(
      join(lockPath, "owner.json"),
      `${JSON.stringify({ schemaVersion: 1, pid: process.pid })}\n`,
    );

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(registration(stateDir)).toEqual(managedRegistration);
    rmSync(lockPath, { recursive: true, force: true });
  });

  it("refuses downgrade recovery below the last attested managed version", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const downgradeSource = join(root, "older-extracted-payload");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    writeWindowsFixture(source, "0.2.12", "0.2.12");
    writeWindowsFixture(downgradeSource, "0.2.11", "0.2.11");

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    writeFileSync(join(source, ".portable", "setup-manifest.json"), "{}\n", "utf8");
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    writeFailedRegistration("windows-x64", stateDir, NOW, "simulated setup failure");

    const secondStateDir = join(root, "second-state");
    mkdirSync(secondStateDir, { recursive: true });
    copyFileSync(
      join(stateDir, "portable-install-state.json"),
      join(secondStateDir, "portable-install-state.json"),
    );
    const lockPath = portableManagedSetupLockPath("windows-x64", managedRoot);
    mkdirSync(lockPath);
    const busy = capture();
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          downgradeSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          secondStateDir,
        ],
        busy.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(busy.err()).toContain("already in progress");
    expect(registration(secondStateDir)).toMatchObject({
      status: "setup-failed",
      packageVersion: "0.2.12",
    });
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.12");
    rmSync(lockPath, { recursive: true, force: true });

    const recovery = capture();
    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          downgradeSource,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        recovery.io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(recovery.err()).toContain("must not be older");
    expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.12");
    expect(registration(stateDir)).toMatchObject({
      status: "setup-failed",
      packageVersion: "0.2.12",
    });
  });

  it("keeps legacy failed records without attestation fail-closed and non-destructive", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const source = join(root, "fresh-extracted-payload");
    const stateDir = join(root, "state");
    writeWindowsFixture(managedRoot, "0.2.12", "0.2.12");
    writeWindowsFixture(source, "0.2.13", "0.2.13");
    writeFileSync(join(managedRoot, "important.txt"), "preserve me\n");
    writePortableRegistration(stateDir, {
      schemaVersion: 1,
      status: "setup-failed",
      updateEligible: false,
      platformTarget: "windows-x64",
      packageVersion: "unknown",
      stable: false,
      failureReason: "setup-failed",
      updatedAt: NOW.toISOString(),
    });
    const c = capture();

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        c.io,
        windowsPortableEnv(home),
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(1);
    expect(c.err()).toContain("managed install root already exists");
    expect(readFileSync(join(managedRoot, "important.txt"), "utf8")).toBe("preserve me\n");
  });

  it("adopts a pristine, fully validated root in place through same-path setup", async () => {
    // Owner-approved for 0.3.0-beta.1: the canonical install gesture moves the bundle to the
    // managed location BEFORE the first launch. With no registration at all, a root that passes
    // full validation is a first run and gets attested in place.
    const root = tempRoot();
    const home = join(root, "home");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const c = capture();
    writeWindowsFixture(managedRoot);

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        managedRoot,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      windowsPortableEnv(home),
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("Keiko portable setup ready at managed root.");
    expect(registration(stateDir)).toMatchObject({ status: "managed", updateEligible: false });
  });

  it("never adopts an unvalidated same-path root", async () => {
    // The relocated #2966 pin, half one: adoption goes through the complete portable-root
    // validation, so a root whose manifest is broken records a failure and is never attested.
    const root = tempRoot();
    const home = join(root, "home");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const c = capture();
    writeWindowsFixture(managedRoot);
    writeFileSync(join(managedRoot, ".portable", "setup-manifest.json"), "{ not json\n");

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        managedRoot,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      windowsPortableEnv(home),
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(1);
    expect(registration(stateDir)).toMatchObject({ status: "setup-failed", updateEligible: false });
  });

  it.each([
    // Codex thread 3771815001: both an unparseable file AND a parseable-but-schema-unknown file
    // must fail-closed BEFORE setup can rewrite the record with recordPreLockSetupFailure.
    // Widening the pre-lock corrupt guard to cover the schema-invalid case preserves the
    // locator + attestation an operator needs to recover the pre-existing managed installation.
    // The registration bytes must survive the run unchanged and setup must never surface
    // "ready at managed root".
    ["unparseable JSON", "{ corrupted\n"],
    ["schema-invalid record", '{"schemaVersion":999}\n'],
  ] as const)(
    "never adopts over a malformed existing registration (%s)",
    async (_label, stateBytes) => {
      const root = tempRoot();
      const home = join(root, "home");
      const managedRoot = join(home, "PortableApps", "Keiko");
      const stateDir = join(root, "state");
      const c = capture();
      writeWindowsFixture(managedRoot);
      mkdirSync(stateDir, { recursive: true });
      const registrationPath = join(stateDir, "portable-install-state.json");
      writeFileSync(registrationPath, stateBytes);

      const code = await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          managedRoot,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        c.io,
        windowsPortableEnv(home),
        { homedir: () => home, now: () => NOW },
      );

      expect(code).toBe(1);
      expect(c.err()).toContain("portable install registration is corrupt");
      // Neither shape may ever have attested the root.
      expect(c.out()).not.toContain("ready at managed root");
      // The original registration bytes must be preserved verbatim — the whole point of the
      // pre-lock corrupt guard is to prevent recordPreLockSetupFailure from overwriting the
      // locator and hashes needed for recovery.
      expect(readFileSync(registrationPath, "utf8")).toBe(stateBytes);
    },
  );

  it("never re-binds an existing registration to different same-path bytes", async () => {
    // The relocated #2966 pin, half two: once a registration exists, a same-path root whose
    // identity no longer matches it stays refused — this is exactly what detects
    // post-attestation tampering, and adoption must never open it.
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const managedRoot = join(home, "PortableApps", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    writeWindowsFixture(source);

    expect(
      await runPortableCli(
        [
          "setup",
          "--target",
          "windows-x64",
          "--portable-root",
          source,
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    expect(registration(stateDir)).toMatchObject({ status: "managed" });
    writeFileSync(join(managedRoot, "Keiko.exe"), "tampered launcher bytes");

    const c = capture();
    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        managedRoot,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("existing same-path managed install root is not attested");
  });

  it.each(["setup", "launch"] as const)(
    "adopts pristine macOS parent and Resources aliases in place during %s",
    async (command) => {
      // The alias spellings resolve to the same install root, so they follow the same
      // owner-approved first-run adoption as the direct bundle path.
      for (const alias of ["parent", "resources"] as const) {
        const root = tempRoot();
        const home = join(root, "home");
        const sourceRoot = join(home, `Applications-${command}-${alias}`);
        const managedRoot = writeMacFixture(sourceRoot, "macos-x64");
        const portableRoot =
          alias === "parent" ? sourceRoot : join(managedRoot, "Contents", "Resources");
        const stateDir = join(root, `state-${command}-${alias}`);
        const lifecycleStarts: string[] = [];
        const c = capture();

        const code = await runPortableCli(
          [
            command,
            "--target",
            "macos-x64",
            "--portable-root",
            portableRoot,
            "--managed-root",
            managedRoot,
            "--state-dir",
            stateDir,
          ],
          c.io,
          {},
          {
            homedir: () => home,
            now: () => NOW,
            activateMacosRuntimeFn: () => Promise.resolve("waived-unsigned" as const),
            lifecycleFn: (_command, _args, _io, _env, deps) => {
              lifecycleStarts.push(deps.cwd);
              return Promise.resolve(0);
            },
          },
        );

        expect(code).toBe(0);
        expect(registration(stateDir)).toMatchObject({ status: "managed", updateEligible: true });
        expect(lifecycleStarts).toEqual(
          command === "launch" ? [join(managedRoot, "Contents", "Resources", "app")] : [],
        );
      }
    },
  );

  it("keeps failed setup registration content-free when filesystem validation fails", async () => {
    const root = tempRoot();
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    writeWindowsFixture(source);
    rmSync(join(source, "runtime", "node", "node.exe"), { force: true });
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        join(root, "managed", "Keiko"),
        "--state-dir",
        stateDir,
      ],
      c.io,
      {},
      { now: () => NOW },
    );

    const state = readFileSync(join(stateDir, "portable-install-state.json"), "utf8");
    expect(code).toBe(1);
    expect(c.err()).toContain("missing portable bundled Node runtime");
    expect(registration(stateDir)).toMatchObject({
      status: "setup-failed",
      updateEligible: false,
      failureReason: "runtime-invalid",
    });
    expect(state).not.toContain(root);
  });

  it("refuses a symlinked portable install record during setup without overwriting the symlink target", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(env.LOCALAPPDATA, "Programs", "Keiko");
    const stateDir = join(root, "state");
    const outside = join(root, "outside-record.json");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(outside, "keep-me\n", "utf8");
    symlinkSync(outside, join(stateDir, "portable-install-state.json"));
    writeWindowsFixture(source);
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("portable install record refuses symlinked state file");
    expect(readFileSync(outside, "utf8")).toBe("keep-me\n");
  });

  it("refuses to read a symlinked portable install record", () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    const outside = join(root, "outside-record.json");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(outside, "{}\n", "utf8");
    symlinkSync(outside, join(stateDir, "portable-install-state.json"));

    expect(() => readPortableInstallRegistration(stateDir)).toThrow(
      "portable install record refuses symlinked state file",
    );
  });

  it("refuses to write through a symlinked state directory", () => {
    const root = tempRoot();
    const outsideState = join(root, "outside-state");
    const linkedState = join(root, "linked-state");
    mkdirSync(outsideState, { recursive: true });
    symlinkSync(outsideState, linkedState, "dir");

    expect((): void => {
      writeFailedRegistration("windows-x64", linkedState, NOW, "portable setup manifest is broken");
    }).toThrow("portable install record refuses symlinked state directory");
    expect(existsSync(join(outsideState, "portable-install-state.json"))).toBe(false);
  });

  it("refuses to read through a symlinked state directory", () => {
    const root = tempRoot();
    const outsideState = join(root, "outside-state");
    const linkedState = join(root, "linked-state");
    mkdirSync(outsideState, { recursive: true });
    writeFileSync(
      join(outsideState, "portable-install-state.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          status: "setup-failed",
          updateEligible: false,
          platformTarget: "windows-x64",
          packageVersion: "unknown",
          stable: false,
          failureReason: "setup-failed",
          updatedAt: NOW.toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    symlinkSync(outsideState, linkedState, "dir");

    expect(() => readPortableInstallRegistration(linkedState)).toThrow(
      "portable install record refuses symlinked state directory",
    );
  });

  it("returns undefined for missing or unrecognized portable install records", () => {
    const root = tempRoot();
    const stateDir = join(root, "state");

    expect(readPortableInstallRegistration(stateDir)).toBeUndefined();

    writePortableRegistration(stateDir, { schemaVersion: 1, status: "unknown" });

    expect(readPortableInstallRegistration(stateDir)).toBeUndefined();
  });

  it("reads managed records with default and absolute-local locators", () => {
    const root = tempRoot();
    const stateDir = join(root, "state");

    for (const managedRootLocator of [
      { kind: "default" },
      { kind: "absolute-local", path: "C:\\Users\\Keiko\\AppData\\Local\\Programs\\Keiko" },
    ]) {
      writePortableRegistration(stateDir, {
        schemaVersion: 1,
        status: "managed",
        updateEligible: false,
        platformTarget: "windows-x64",
        packageVersion: "0.2.11",
        stable: true,
        managedRootLocator,
      });

      const parsed = readPortableInstallRegistration(stateDir);
      expect(parsed).toMatchObject({
        status: "managed",
        managedRootLocator,
        updatedAt: "",
      });
    }
  });

  it("reads failed records without optional failure details", () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    writePortableRegistration(stateDir, {
      schemaVersion: 1,
      status: "setup-failed",
      updateEligible: false,
      platformTarget: "macos-arm64",
      packageVersion: "unknown",
      stable: false,
    });

    expect(readPortableInstallRegistration(stateDir)).toMatchObject({
      status: "setup-failed",
      platformTarget: "macos-arm64",
      failureReason: undefined,
      updatedAt: "",
    });
  });

  it("classifies an unpromoted macOS app bundle as unmanaged", async () => {
    const root = tempRoot();
    const app = writeMacFixture(join(root, "bootstrap"), "macos-x64");
    const c = capture();

    const code = await runPortableCli(
      [
        "status",
        "--target",
        "macos-x64",
        "--portable-root",
        app,
        "--managed-root",
        join(root, "Applications", "Keiko.app"),
        "--state-dir",
        join(root, "state"),
      ],
      c.io,
      {},
      { now: () => NOW },
    );

    expect(code).toBe(0);
    expect(JSON.parse(c.out())).toMatchObject({
      status: "unmanaged",
      updateEligible: false,
      platformTarget: "macos-x64",
    });
  });

  it("does not mark a same-path managed root update-eligible before setup attestation", async () => {
    const root = tempRoot();
    const managedRoot = join(root, "managed", "Keiko");
    const c = capture();
    writeWindowsFixture(managedRoot);

    const code = await runPortableCli(
      [
        "status",
        "--target",
        "windows-x64",
        "--portable-root",
        managedRoot,
        "--managed-root",
        managedRoot,
        "--state-dir",
        join(root, "state"),
      ],
      c.io,
      {},
      { now: () => NOW },
    );

    expect(code).toBe(0);
    expect(JSON.parse(c.out())).toMatchObject({
      status: "unmanaged",
      updateEligible: false,
      platformTarget: "windows-x64",
    });
  });

  it("launches by promoting the bootstrap payload, writing content-free state, and handing off to the managed launcher", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(root, "state");
    const c = capture();
    const spawns: {
      command: string;
      args: readonly string[];
      options: SpawnOptions;
    }[] = [];
    writeWindowsFixture(source);

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: (command, args, options) => {
          spawns.push({ command, args, options });
          return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        },
      },
    );

    expect(code).toBe(0);
    expect(spawns.map(({ command, args }) => ({ command, args }))).toEqual([
      { command: join(managedRoot, "Keiko.exe"), args: ["--supports-managed-launch-handoff"] },
      { command: join(managedRoot, "Keiko.exe"), args: [] },
    ]);
    expect(spawns[1]).toMatchObject({
      command: join(managedRoot, "Keiko.exe"),
      args: [],
      options: { cwd: managedRoot, stdio: "inherit", env: { KEIKO_STATE_DIR: stateDir } },
    });
    expect(registration(stateDir)).toMatchObject({
      status: "managed",
      updateEligible: false,
      platformTarget: "windows-x64",
    });
    expect(readFileSync(join(stateDir, "portable-install-state.json"), "utf8")).not.toContain(root);
  });

  it("launches a historical schema 1 managed install as manual-only without migrating its record", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(root, "state");
    const spawns: string[] = [];
    writeWindowsFixture(source);

    const first = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: recordLauncher(spawns),
      },
    );
    const historicalRegistration = registration(stateDir);
    expect(historicalRegistration.updateEligible).toBe(false);
    historicalRegistration.updateEligible = true;
    writePortableRegistration(stateDir, historicalRegistration);
    const historicalBytes = readFileSync(join(stateDir, "portable-install-state.json"), "utf8");
    const secondCapture = capture();

    const second = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      secondCapture.io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: recordLauncher(spawns),
      },
    );

    expect(first).toBe(0);
    expect(second).toBe(0);
    expect(spawns).toEqual([join(managedRoot, "Keiko.exe"), join(managedRoot, "Keiko.exe")]);
    expect(secondCapture.err()).not.toContain("already exists");
    expect(readPortableInstallRegistration(stateDir)).toMatchObject({
      schemaVersion: 1,
      status: "managed",
      updateEligible: false,
    });
    expect(readFileSync(join(stateDir, "portable-install-state.json"), "utf8")).toBe(
      historicalBytes,
    );
  });

  it("activates the macOS runtime before starting the managed application", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = writePortableFixture(join(root, "bootstrap"), "macos-arm64");
    const managedRoot = managedRootForTarget(home, "macos-arm64");
    const stateDir = join(root, "state");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs("macos-arm64", source, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-arm64", managedRoot, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        activateMacosRuntimeFn: () => {
          events.push("activate");
          return Promise.resolve("active" as const);
        },
        lifecycleFn: () => {
          events.push("start");
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(events).toEqual(["activate", "start"]);
  });

  it("keeps the managed macOS application stopped when runtime activation is incomplete", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = writePortableFixture(join(root, "bootstrap"), "macos-x64");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const stateDir = join(root, "state");
    const c = capture();
    let started = false;

    await runPortableCli(
      portableLaunchArgs("macos-x64", source, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-x64", managedRoot, managedRoot, stateDir),
      c.io,
      {},
      {
        homedir: () => home,
        activateMacosRuntimeFn: () => Promise.resolve("unavailable" as const),
        lifecycleFn: () => {
          started = true;
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(1);
    expect(started).toBe(false);
    expect(c.err()).toContain("macOS runtime activation is incomplete");
  });

  it("launches a macOS install whose containment is waived for the missing release signature", async () => {
    // The v0.3.0-beta.0 incident, pinned at the launch layer: the strict activation requirement
    // turned every double-click of the unsigned evaluation install into a silent exit 1. A waived
    // activation must start the server and must say what was waived.
    const root = tempRoot();
    const home = join(root, "home");
    const source = writePortableFixture(join(root, "bootstrap"), "macos-x64");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const stateDir = join(root, "state");
    const c = capture();
    let started = false;

    await runPortableCli(
      portableLaunchArgs("macos-x64", source, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-x64", managedRoot, managedRoot, stateDir),
      c.io,
      {},
      {
        homedir: () => home,
        activateMacosRuntimeFn: () => Promise.resolve("waived-unsigned" as const),
        lifecycleFn: () => {
          started = true;
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(started).toBe(true);
    expect(c.out()).toContain("containment is waived");
  });

  it("threads the command-correlated security sink into portable launch lifecycle", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = writePortableFixture(join(root, "bootstrap"), "macos-x64");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const stateDir = join(root, "state");
    const events: SecurityLogEvent[] = [];

    await runPortableCli(
      portableLaunchArgs("macos-x64", source, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-x64", managedRoot, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        activateMacosRuntimeFn: () => Promise.resolve("waived-unsigned" as const),
        securityLogSinkFactory: () => ({
          write: (event): void => {
            events.push(event);
          },
        }),
        lifecycleFn: (_command, _args, _io, _env, deps) => {
          deps.securityLogSink?.write({
            category: "security",
            op: "security.windows-lifecycle-opener.system-root-refused",
            errorKind: "WindowsSystemDirectoryError",
          });
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    const opener = events.filter(
      (event) => event.op === "security.windows-lifecycle-opener.system-root-refused",
    );
    expect(opener).toHaveLength(1);
    expect(opener[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("surfaces a failed launch through the failure notifier with the launch environment", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = writePortableFixture(join(root, "bootstrap"), "macos-x64");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const stateDir = join(root, "state");
    const launchEnv = { KEIKO_PORTABLE_UI_LAUNCH: "1" };
    const notified: [string, unknown][] = [];

    await runPortableCli(
      portableLaunchArgs("macos-x64", source, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-x64", managedRoot, managedRoot, stateDir),
      capture().io,
      launchEnv,
      {
        homedir: () => home,
        activateMacosRuntimeFn: () => Promise.resolve("unavailable" as const),
        lifecycleFn: () => Promise.resolve(0),
        notifyFailureFn: (message, env) => {
          notified.push([message, env]);
        },
      },
    );

    expect(code).toBe(1);
    expect(notified).toEqual([
      ["keiko portable launch: macOS runtime activation is incomplete\n", launchEnv],
    ]);
  });

  it("does not raise the failure notifier for a successful launch", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = writePortableFixture(join(root, "bootstrap"), "macos-x64");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const stateDir = join(root, "state");
    let notified = false;

    const code = await runPortableCli(
      portableLaunchArgs("macos-x64", source, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
        notifyFailureFn: () => {
          notified = true;
        },
      },
    );

    expect(code).toBe(0);
    expect(notified).toBe(false);
  });

  it.each(["windows-x64", "macos-arm64", "macos-x64"] as const)(
    "upgrades the managed install when a newer %s package is clicked",
    async (target) => {
      const root = tempRoot();
      const home = join(root, "home");
      const stateDir = join(root, "state");
      const managedRoot = managedRootForTarget(home, target);
      const env = target === "windows-x64" ? windowsPortableEnv(home) : {};
      const oldSource = writePortableFixture(join(root, "bootstrap"), target, "0.2.11");
      const newSource = writePortableFixture(join(root, "downloaded"), target, "0.2.12");
      const events: string[] = [];

      const first = await runPortableCli(
        portableLaunchArgs(target, oldSource, managedRoot, stateDir),
        capture().io,
        env,
        {
          homedir: () => home,
          now: () => NOW,
          spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
        },
      );
      const activeMarker = join(dirname(appPackagePath(managedRoot, target)), "dist", "active.txt");
      writeFileSync(activeMarker, "old install marker\n");
      const c = capture();

      const second = await runPortableCli(
        portableLaunchArgs(target, newSource, managedRoot, stateDir),
        c.io,
        env,
        {
          homedir: () => home,
          now: () => new Date("2026-07-07T00:00:00.000Z"),
          activateMacosRuntimeFn: () => Promise.resolve("active" as const),
          spawnFn: recordLauncher(events),
          lifecycleFn: (command) => {
            events.push(command);
            return Promise.resolve(0);
          },
        },
      );

      expect(first).toBe(0);
      expect(second).toBe(0);
      expect(events).toEqual(["stop", layoutFor(target, managedRoot).primaryLauncherPath]);
      expect(packageVersionAt(managedRoot, target)).toBe("0.2.12");
      expect(existsSync(activeMarker)).toBe(false);
      expect(registration(stateDir)).toMatchObject({ packageVersion: "0.2.12" });
      expect(c.out()).toContain("portable upgrade installed from downloaded package");
    },
  );

  it("serializes healthy upgrades by managed root across distinct state directories", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const firstStateDir = join(root, "first-state");
    const secondStateDir = join(root, "second-state");
    const target: PortableTarget = "windows-x64";
    const managedRoot = managedRootForTarget(home, target);
    const env = windowsPortableEnv(home);
    const currentSource = writePortableFixture(join(root, "current"), target, "0.2.12");
    const newerSource = writePortableFixture(join(root, "newer"), target, "0.2.13");

    expect(
      await runPortableCli(
        [...portableLaunchArgs(target, currentSource, managedRoot, firstStateDir), "--no-relaunch"],
        capture().io,
        env,
        { homedir: () => home, now: () => NOW },
      ),
    ).toBe(0);
    mkdirSync(secondStateDir, { recursive: true });
    copyFileSync(
      join(firstStateDir, "portable-install-state.json"),
      join(secondStateDir, "portable-install-state.json"),
    );
    const rootLock = portableManagedSetupLockPath(target, managedRoot);
    mkdirSync(rootLock);
    const events: string[] = [];
    const c = capture();

    const code = await runPortableCli(
      portableLaunchArgs(target, newerSource, managedRoot, secondStateDir),
      c.io,
      env,
      {
        homedir: () => home,
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(1);
    expect(events).toEqual([]);
    expect(c.err()).toContain("setup or upgrade is already in progress");
    expect(packageVersionAt(managedRoot, target)).toBe("0.2.12");
    expect(registration(secondStateDir)).toMatchObject({
      status: "managed",
      packageVersion: "0.2.12",
    });
    rmSync(rootLock, { recursive: true, force: true });
  });

  it("does not downgrade the managed install when an older downloaded package is clicked", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const target: PortableTarget = "windows-x64";
    const managedRoot = managedRootForTarget(home, target);
    const env = windowsPortableEnv(home);
    const currentSource = writePortableFixture(join(root, "current"), target, "0.2.12");
    const olderSource = writePortableFixture(join(root, "older-download"), target, "0.2.11");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs(target, currentSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs(target, olderSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        spawnFn: recordLauncher(events),
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(events).toEqual([layoutFor(target, managedRoot).primaryLauncherPath]);
    expect(packageVersionAt(managedRoot, target)).toBe("0.2.12");
    expect(registration(stateDir)).toMatchObject({ packageVersion: "0.2.12" });
  });

  it("replaces an attested Intel Mac managed install when an Apple Silicon package is clicked", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const intelSource = writePortableFixture(join(root, "intel"), "macos-x64", "0.2.12");
    const armSource = writePortableFixture(join(root, "arm"), "macos-arm64", "0.2.12");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs("macos-x64", intelSource, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-arm64", armSource, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => new Date("2026-07-07T00:00:00.000Z"),
        activateMacosRuntimeFn: () => Promise.resolve("active" as const),
        spawnFn: recordLauncher(events),
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(events).toEqual(["stop", layoutFor("macos-arm64", managedRoot).primaryLauncherPath]);
    expect(packageVersionAt(managedRoot, "macos-arm64")).toBe("0.2.12");
    expect(registration(stateDir)).toMatchObject({
      packageVersion: "0.2.12",
      platformTarget: "macos-arm64",
    });
  });

  it("recovers a stale macOS setup-failed registration from a fresh payload", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const intelSource = writePortableFixture(join(root, "intel"), "macos-x64", "0.2.12");
    const armSource = writePortableFixture(join(root, "arm"), "macos-arm64", "0.2.12");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs("macos-x64", intelSource, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );
    writeFailedRegistration("macos-arm64", stateDir, NOW, "managed root already exists");

    const resolved = capture();
    expect(
      await runPortableCli(
        [
          "resolve-root",
          "--target",
          "macos-arm64",
          "--managed-root",
          managedRoot,
          "--state-dir",
          stateDir,
        ],
        resolved.io,
        {},
        { homedir: () => home },
      ),
    ).toBe(0);
    expect(resolved.out()).toBe(`${managedRoot}\n`);

    const code = await runPortableCli(
      [...portableLaunchArgs("macos-arm64", armSource, managedRoot, stateDir), "--no-relaunch"],
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => new Date("2026-07-07T00:00:00.000Z"),
        activateMacosRuntimeFn: () => Promise.resolve("active" as const),
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(events).toEqual([]);
    expect(packageVersionAt(managedRoot, "macos-arm64")).toBe("0.2.12");
    expect(registration(stateDir)).toMatchObject({
      platformTarget: "macos-arm64",
      status: "managed",
      updateEligible: true,
    });
  });

  it("does not replace a newer Intel Mac managed install when an older Apple Silicon package is clicked", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const managedRoot = managedRootForTarget(home, "macos-x64");
    const intelSource = writePortableFixture(join(root, "intel"), "macos-x64", "0.2.12");
    const olderArmSource = writePortableFixture(join(root, "arm"), "macos-arm64", "0.2.11");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs("macos-x64", intelSource, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs("macos-arm64", olderArmSource, managedRoot, stateDir),
      capture().io,
      {},
      {
        homedir: () => home,
        activateMacosRuntimeFn: () => Promise.resolve("active" as const),
        spawnFn: recordLauncher(events),
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(events).toEqual([layoutFor("macos-x64", managedRoot).primaryLauncherPath]);
    expect(packageVersionAt(managedRoot, "macos-x64")).toBe("0.2.12");
    expect(registration(stateDir)).toMatchObject({
      packageVersion: "0.2.12",
      platformTarget: "macos-x64",
    });
  });

  it("preserves the managed install when the running UI cannot be stopped before upgrade", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const target: PortableTarget = "windows-x64";
    const managedRoot = managedRootForTarget(home, target);
    const env = windowsPortableEnv(home);
    const oldSource = writePortableFixture(join(root, "bootstrap"), target, "0.2.11");
    const newSource = writePortableFixture(join(root, "downloaded"), target, "0.2.12");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs(target, oldSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );

    const code = await runPortableCli(
      portableLaunchArgs(target, newSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(command === "stop" ? 1 : 0);
        },
      },
    );

    expect(code).toBe(1);
    expect(events).toEqual(["stop"]);
    expect(packageVersionAt(managedRoot, target)).toBe("0.2.11");
    expect(registration(stateDir)).toMatchObject({ packageVersion: "0.2.11" });
  });

  it("restores and relaunches the previous install when upgrade registration fails", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const target: PortableTarget = "windows-x64";
    const managedRoot = managedRootForTarget(home, target);
    const env = windowsPortableEnv(home);
    const oldSource = writePortableFixture(join(root, "bootstrap"), target, "0.2.11");
    const newSource = writePortableFixture(join(root, "downloaded"), target, "0.2.12");
    const events: string[] = [];

    await runPortableCli(
      portableLaunchArgs(target, oldSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );
    const activeMarker = join(managedRoot, "app", "dist", "active.txt");
    writeFileSync(activeMarker, "old install marker\n");
    writeFileSync(
      join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk"),
      "foreign launcher\n",
    );
    const c = capture();
    const logged: SecurityLogEvent[] = [];

    const code = await runPortableCli(
      portableLaunchArgs(target, newSource, managedRoot, stateDir),
      c.io,
      env,
      {
        homedir: () => home,
        securityLogSinkFactory: () => ({ write: (event): void => void logged.push(event) }),
        // The upgrade's failure line reads the injected policy state like every other failed start.
        smartAppControlStateFn: () => "on",
        spawnFn: recordLauncher(events),
        lifecycleFn: (command) => {
          events.push(command);
          return Promise.resolve(0);
        },
      },
    );

    // #4358 (owner decision): the upgrade failed, the previous install is running again, so the
    // command ends with 0 and not with the failure of the upgrade; the failure stays on its stream.
    // This pinned 1 before: that made a double-click that did start Keiko look like a failed start.
    expect(code).toBe(0);
    // ... and it still leaves one body-free line, which is all a double-click keeps of it
    expect(
      logged.filter((event) => event.op === "portable.launch.failed").map((e) => e.extra),
    ).toEqual([
      expect.objectContaining({
        reason: "upgrade-failed",
        launcherBox: "not-requested",
        smartAppControl: "on",
      }),
    ]);
    expect(events).toEqual(["stop", layoutFor(target, managedRoot).primaryLauncherPath]);
    expect(packageVersionAt(managedRoot, target)).toBe("0.2.11");
    expect(readFileSync(activeMarker, "utf8")).toBe("old install marker\n");
    expect(registration(stateDir)).toMatchObject({ packageVersion: "0.2.11" });
    expect(c.err()).toContain("portable registration refused unknown artifact");
  });

  it("still ends non-zero, with the relaunch's own reason, when the previous install cannot start either", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const target: PortableTarget = "windows-x64";
    const managedRoot = managedRootForTarget(home, target);
    const env = windowsPortableEnv(home);
    const oldSource = writePortableFixture(join(root, "bootstrap"), target, "0.2.11");
    const newSource = writePortableFixture(join(root, "downloaded"), target, "0.2.12");
    await runPortableCli(
      portableLaunchArgs(target, oldSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      },
    );
    writeFileSync(
      join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk"),
      "foreign launcher\n",
    );
    const logged: SecurityLogEvent[] = [];

    const code = await runPortableCli(
      portableLaunchArgs(target, newSource, managedRoot, stateDir),
      capture().io,
      env,
      {
        homedir: () => home,
        securityLogSinkFactory: () => ({ write: (event): void => void logged.push(event) }),
        notifyFailureFn: () => undefined,
        lifecycleFn: () => Promise.resolve(0),
        spawnFn: (command, args, childOptions) => {
          expect(command).toBe(join(managedRoot, "Keiko.exe"));
          if (args.length > 0) return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
          const child = spawn(
            process.execPath,
            ["-e", "process.stdin.on('data', chunk => { process.exitCode = Number(chunk); });"],
            { stdio: ["pipe", "ignore", "ignore"] },
          );
          void runPortableCli(
            portableLaunchArgs(target, managedRoot, managedRoot, stateDir),
            capture().io,
            childOptions.env ?? {},
            {
              homedir: () => home,
              securityLogSinkFactory: () => ({ write: (event): void => void logged.push(event) }),
              notifyFailureFn: () => undefined,
              lifecycleFn: (_command, _args, _io, _env, deps) => {
                deps.recordFailure?.("health-timeout");
                return Promise.resolve(1);
              },
            },
          ).then(
            (status) => {
              child.stdin.end(String(status));
            },
            () => {
              child.stdin.end("2");
            },
          );
          return child;
        },
      },
    );

    expect(code).toBe(1);
    // Three lines, in order: the failed upgrade, the end of the installed command with the
    // relaunch's reason (the one the box and the note carry: Keiko does not run at all, which is
    // what the person must act on), then the clicked command, which cannot know what ran below it.
    const failed = logged.filter((event) => event.op === "portable.launch.failed");
    expect(failed.map((event) => event.extra?.reason)).toEqual([
      "upgrade-failed",
      "health-timeout",
      "launch-error",
    ]);
  });

  // The installed launcher can end before its CLI runs (a blocked runtime), so no line comes from the
  // installed side: the clicked command records its own.
  it("records its own failure line when the installed launcher ends non-zero before its CLI runs", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const target: PortableTarget = "windows-x64";
    const managedRoot = managedRootForTarget(home, target);
    const env = windowsPortableEnv(home);
    const source = writePortableFixture(join(root, "downloaded"), target, "0.2.11");
    const args = portableLaunchArgs(target, source, managedRoot, stateDir);
    const logged: SecurityLogEvent[] = [];
    const deps: PortableSetupDeps = {
      homedir: () => home,
      now: () => NOW,
      securityLogSinkFactory: () => ({ write: (event): void => void logged.push(event) }),
      notifyFailureFn: () => undefined,
      smartAppControlStateFn: () => "unknown",
      spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
    };
    expect(await runPortableCli(args, capture().io, env, deps)).toBe(0);
    logged.length = 0;

    const code = await runPortableCli(args, capture().io, env, {
      ...deps,
      // The capability question is answered; the start itself ends before any CLI runs.
      spawnFn: (_command, launcherArgs) =>
        spawn(process.execPath, ["-e", launcherArgs.length > 0 ? "" : "process.exit(5)"], {
          stdio: "ignore",
        }),
    });

    expect(code).toBe(5);
    const failed = logged.filter((event) => event.op === "portable.launch.failed");
    expect(failed.map((event) => [event.errorKind, event.extra?.reason])).toEqual([
      ["unavailable", "launch-error"],
    ]);
    expect(failed[0]?.extra).toMatchObject({
      launcherBox: "not-requested",
      smartAppControl: "unknown",
    });
  });

  // #4358: every non-zero exit of `portable launch` leaves a closed reason (for the native
  // launcher's failure box, through the note) and exactly one registered log line, and the CLI
  // starts no notifier process of its own on Windows. The reasons themselves are recorded where they
  // arise (lifecycle-failure-reasons.test.ts for the start, the table below for the launch).
  describe("a launch that ends non-zero", () => {
    async function installedLaunch(
      reasonFor: (deps: {
        recordFailure?: ((reason: LaunchFailureReason) => void) | undefined;
      }) => number | Promise<number>,
      launcherEnv: Record<string, string>,
      overrides: Pick<PortableSetupDeps, "smartAppControlStateFn" | "securityLogSinkFactory"> = {},
      errorOutput?: (text: string) => void,
    ): Promise<{
      readonly code: number;
      readonly logged: SecurityLogEvent[];
      readonly spawned: string[];
      readonly err: string;
    }> {
      const root = tempRoot();
      const home = join(root, "home");
      const stateDir = join(root, "state");
      const target: PortableTarget = "windows-x64";
      const managedRoot = managedRootForTarget(home, target);
      const env = { ...windowsPortableEnv(home), ...launcherEnv };
      const source = writePortableFixture(join(root, "bootstrap"), target, "0.2.11");
      await runPortableCli(
        portableLaunchArgs(target, source, managedRoot, stateDir),
        capture().io,
        env,
        {
          homedir: () => home,
          now: () => NOW,
          spawnFn: () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
        },
      );
      const logged: SecurityLogEvent[] = [];
      const spawned: string[] = [];
      const output = capture();
      const code = await runPortableCli(
        portableLaunchArgs(target, managedRoot, managedRoot, stateDir),
        { ...output.io, err: errorOutput ?? output.io.err },
        env,
        {
          homedir: () => home,
          now: () => NOW,
          securityLogSinkFactory: () => ({ write: (event): void => void logged.push(event) }),
          spawnFn: (command) => {
            spawned.push(command);
            return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
          },
          notifyFailureFn: () => undefined,
          lifecycleFn: (_command, _args, _io, _env, deps) => Promise.resolve(reasonFor(deps)),
          ...overrides,
        },
      );
      return { code, logged, spawned, err: output.err() };
    }

    // The launcher names its note inside the temporary directory and the CLI honors only that folder.
    const notes: string[] = [];
    afterEach(() => {
      for (const note of notes.splice(0)) rmSync(note, { force: true });
    });
    function uniqueNote(): string {
      const note = join(
        tmpdir(),
        `keiko-launch-note-${String(Math.floor(Math.random() * 1e9))}.txt`,
      );
      notes.push(note);
      return note;
    }

    it.each([
      { state: "on", noteText: "process-exited\nsmart-app-control=on", hint: true },
      { state: "off", noteText: "process-exited", hint: false },
      { state: "unknown", noteText: "process-exited", hint: false },
    ] as const)(
      "preserves the launch reason and $state SAC context without a console",
      async ({ state, noteText, hint }) => {
        const note = uniqueNote();
        const result = await installedLaunch(
          (deps) => {
            deps.recordFailure?.("process-exited");
            return 1;
          },
          { KEIKO_PORTABLE_UI_LAUNCH: "1", KEIKO_PORTABLE_FAILURE_NOTE: note },
          { smartAppControlStateFn: () => state },
        );
        expect(result.code).toBe(1);
        expect(result.spawned).toEqual([]);
        expect(readFileSync(note, "utf8")).toBe(noteText);
        expect(
          result.logged
            .filter((event) => event.op === "portable.launch.failed")
            .map((event) => [
              event.extra?.reason,
              event.extra?.smartAppControl,
              event.extra?.launcherBox,
            ]),
        ).toEqual([["process-exited", state, "written"]]);
        if (hint) {
          expect(result.err).toContain("Windows Smart App Control is on");
          expect(result.err).toContain(
            "https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/portable-launch-setup.md#smart-app-control",
          );
        } else expect(result.err).not.toContain("Smart App Control");
      },
    );

    it("leaves the reason in the launcher's note and one log line, and starts no process", async () => {
      const note = uniqueNote();

      const { code, logged, spawned } = await installedLaunch(
        (deps) => {
          deps.recordFailure?.("port-in-use");
          return 1;
        },
        { KEIKO_PORTABLE_UI_LAUNCH: "1", KEIKO_PORTABLE_FAILURE_NOTE: note },
      );

      expect(code).toBe(1);
      expect(readFileSync(note, "utf8")).toBe("port-in-use");
      const failed = logged.filter((event) => event.op === "portable.launch.failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        level: "error",
        errorKind: "conflict",
        extra: { reason: "port-in-use", launcherBox: "written" },
      });

      // the CLI starts no helper process for the box: the launcher shows it
      expect(spawned).toEqual([]);
    });

    it("retains canonical failure evidence when the optional SAC console hint cannot be written", async () => {
      const note = uniqueNote();
      const logged: SecurityLogEvent[] = [];
      await expect(
        installedLaunch(
          (deps) => {
            deps.recordFailure?.("port-in-use");
            return 1;
          },
          { KEIKO_PORTABLE_UI_LAUNCH: "1", KEIKO_PORTABLE_FAILURE_NOTE: note },
          {
            smartAppControlStateFn: () => "on",
            securityLogSinkFactory: () => ({ write: (event): void => void logged.push(event) }),
          },
          () => {
            throw new Error("console output unavailable");
          },
        ),
      ).rejects.toThrow("console output unavailable");
      expect(existsSync(note)).toBe(true);
      expect(readFileSync(note, "utf8")).toBe("port-in-use\nsmart-app-control=on");
      expect(
        logged
          .filter((event) => event.op === "portable.launch.failed")
          .map((event) => [
            event.extra?.reason,
            event.extra?.smartAppControl,
            event.extra?.launcherBox,
          ]),
      ).toEqual([["port-in-use", "on", "written"]]);
    });

    // The reasons the launcher has its own text for (keiko-portable-launcher.c, the token table; the
    // table itself is pinned in portable-launcher-feedback.test.ts): each reaches the note unchanged.
    it.each(["health-timeout", "port-in-use", "setup-busy", "lifecycle-busy"] as const)(
      "hands the launcher the token %s",
      async (reason) => {
        const note = uniqueNote();

        const { code } = await installedLaunch(
          (deps) => {
            deps.recordFailure?.(reason);
            return 1;
          },
          { KEIKO_PORTABLE_UI_LAUNCH: "1", KEIKO_PORTABLE_FAILURE_NOTE: note },
        );

        expect(code).toBe(1);
        expect(readFileSync(note, "utf8")).toBe(reason);
      },
    );

    it("names launch-error when no cause was recorded, and writes no note outside a double-click", async () => {
      const note = uniqueNote();

      const { code, logged } = await installedLaunch(() => 1, {
        KEIKO_PORTABLE_FAILURE_NOTE: note,
      });

      expect(code).toBe(1);
      expect(existsSync(note)).toBe(false);
      const failed = logged.filter((event) => event.op === "portable.launch.failed");
      expect(failed.map((event) => event.extra)).toEqual([
        expect.objectContaining({ reason: "launch-error", launcherBox: "not-requested" }),
      ]);
    });

    it("leaves a line and says so on its stream when the note cannot be written", async () => {
      // a note path of another shape is refused, never written
      const { code, logged } = await installedLaunch(() => 1, {
        KEIKO_PORTABLE_UI_LAUNCH: "1",
        KEIKO_PORTABLE_FAILURE_NOTE: join(tempRoot(), "somewhere-else.txt"),
      });

      expect(code).toBe(1);
      const failed = logged.filter((event) => event.op === "portable.launch.failed");
      expect(failed.map((event) => event.extra)).toEqual([
        expect.objectContaining({ reason: "launch-error", launcherBox: "failed" }),
      ]);
    });

    it.each([
      ["a busy setup lock", new PortableSetupBusyError(), "setup-busy"],
      [
        "a launch that needs recovery",
        new PortableLaunchRefusal("recovery", "recovery-required"),
        "recovery-required",
      ],
      [
        "a refused registration",
        new PortableLaunchRefusal("registration", "registration-invalid"),
        "registration-invalid",
      ],
      ["any other error", new Error("boom"), "launch-error"],
    ] as const)("classifies %s as %s", async (_label, error, reason) => {
      const note = uniqueNote();

      const { code, logged } = await installedLaunch(
        () => {
          throw error;
        },
        { KEIKO_PORTABLE_UI_LAUNCH: "1", KEIKO_PORTABLE_FAILURE_NOTE: note },
      );

      expect(code).toBe(1);
      expect(readFileSync(note, "utf8")).toBe(reason);
      expect(
        logged.filter((event) => event.op === "portable.launch.failed").map((e) => e.extra?.reason),
      ).toEqual([reason]);
    });
  });

  it("adopts and launches a pristine same-path portable root", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const lifecycleStarts: string[] = [];
    writeWindowsFixture(managedRoot);

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        managedRoot,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        lifecycleFn: (_command, _args, _io, _env, deps) => {
          lifecycleStarts.push(deps.cwd);
          return Promise.resolve(0);
        },
      },
    );

    expect(code).toBe(0);
    expect(lifecycleStarts).toEqual([join(managedRoot, "app")]);
    expect(registration(stateDir)).toMatchObject({
      status: "managed",
      updateEligible: false,
    });
  });

  it("launch can set up without relaunching when --no-relaunch is explicit", async () => {
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const managedRoot = join(home, "managed", "Keiko");
    const stateDir = join(root, "state");
    const env = windowsPortableEnv(home);
    const spawns: string[] = [];
    writeWindowsFixture(source);

    const code = await runPortableCli(
      [
        "launch",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
        "--no-relaunch",
      ],
      capture().io,
      env,
      {
        homedir: () => home,
        now: () => NOW,
        spawnFn: (command) => {
          spawns.push(command);
          return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        },
      },
    );

    expect(code).toBe(0);
    expect(spawns).toEqual([]);
    expect(existsSync(join(managedRoot, "Keiko.exe"))).toBe(true);
  });

  it("rejects managed roots that pass through a symlinked ancestor before copying", async () => {
    const root = tempRoot();
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    const symlinkTarget = join(root, "state", ".keiko", "managed-parent");
    const symlinkParent = join(root, "managed-link");
    writeWindowsFixture(source);
    mkdirSync(symlinkTarget, { recursive: true });
    symlinkSync(symlinkTarget, symlinkParent, "dir");
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        join(symlinkParent, "Keiko"),
        "--state-dir",
        stateDir,
      ],
      c.io,
      {},
      { now: () => NOW },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("managed install root must not use symlinked ancestors");
    expect(registration(stateDir)).toMatchObject({
      status: "setup-failed",
      updateEligible: false,
      failureReason: "managed-root-symlink",
    });
    expect(existsSync(join(symlinkTarget, "Keiko"))).toBe(false);
  });

  it("rejects managed roots inside repository directories before copying", async () => {
    const root = tempRoot();
    const source = join(root, "bootstrap");
    const stateDir = join(root, "state");
    const repoRoot = join(root, "customer-repo");
    const rejectedParent = join(repoRoot, "nested");
    writeWindowsFixture(source);
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        join(rejectedParent, "Keiko"),
        "--state-dir",
        stateDir,
      ],
      c.io,
      {},
      { now: () => NOW },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("managed install root must be outside customer repositories");
    expect(registration(stateDir)).toMatchObject({
      status: "setup-failed",
      updateEligible: false,
      failureReason: "setup-failed",
    });
    expect(existsSync(rejectedParent)).toBe(false);
  });

  it("refuses a symlinked Start Menu ancestor during setup without creating outside artifacts", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(env.LOCALAPPDATA, "Programs", "Keiko");
    const stateDir = join(root, "state");
    const programsDir = join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs");
    const outsidePrograms = join(root, "outside-programs");
    mkdirSync(outsidePrograms, { recursive: true });
    mkdirSync(join(programsDir, ".."), { recursive: true });
    rmSync(programsDir, { recursive: true, force: true });
    symlinkSync(outsidePrograms, programsDir, "dir");
    writeWindowsFixture(source);
    const c = capture();

    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      { homedir: () => home, now: () => NOW },
    );

    expect(code).toBe(1);
    expect(existsSync(join(outsidePrograms, "Keiko.lnk"))).toBe(false);
    expect(existsSync(managedRoot)).toBe(false);
    expect(c.err()).toContain("portable registration refused symlinked ancestor");
  });

  it("reads a truncated portable registration state as no registration recorded (fail-closed-to-undefined)", () => {
    // #KEIKO-0333 must-fail-before-fix: readPortableInstallRegistration used to
    // JSON.parse without try/catch, so a truncated / non-JSON registration file
    // threw a SyntaxError out of every downstream caller. After the fix, the reader
    // fails closed to `undefined` — matching launcher-state.ts's fail-closed-to-empty
    // semantics for the sibling state file — so the CLI observes "no registration
    // recorded" and stays operable.
    const stateDir = join(tempRoot(), "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "portable-install-state.json"), "not json{", "utf8");
    expect(() => readPortableInstallRegistration(stateDir)).not.toThrow();
    expect(readPortableInstallRegistration(stateDir)).toBeUndefined();
  });

  it("writes portable registration atomically and leaves no temp dir behind after a failed write", async () => {
    // #KEIKO-0333 must-fail-before-fix: writeRegistration used a single
    // writeFileSync (truncate-then-write); a crash mid-write could leave a
    // truncated registration on disk. After the fix, the write goes through
    // mkdtemp -> write -> rename, mirroring launcher-state.ts saveState. Verify by
    // running a successful setup and asserting only the target file survives — no
    // `.portable-registration-*` temp directory remains.
    const root = tempRoot();
    const home = join(root, "home");
    const source = join(root, "bootstrap");
    const env = windowsPortableEnv(home);
    const managedRoot = join(env.LOCALAPPDATA, "Programs", "Keiko");
    const stateDir = join(root, "state");
    writeWindowsFixture(source);
    const c = capture();
    const code = await runPortableCli(
      [
        "setup",
        "--target",
        "windows-x64",
        "--portable-root",
        source,
        "--managed-root",
        managedRoot,
        "--state-dir",
        stateDir,
      ],
      c.io,
      env,
      { homedir: () => home, now: () => NOW },
    );
    expect(code).toBe(0);
    // Registration file exists and parses cleanly.
    const parsed = readPortableInstallRegistration(stateDir);
    expect(parsed?.status).toBe("managed");
    // No `.portable-registration-*` temp dirs survived the atomic write.
    const leftovers = readdirSync(stateDir).filter((name) =>
      name.startsWith(".portable-registration-"),
    );
    expect(leftovers).toEqual([]);
  });

  // #4358 v5: a double-click on the downloaded `Keiko.exe` shows nothing for minutes while the
  // managed installation is set up (about nine minutes under x64 emulation, then the cold start).
  // That feedback now comes from the native launcher itself, before Node loads (pinned in
  // portable-launcher-feedback.test.ts); the CLI no longer starts a PowerShell of its own for it.
  // What moved here from the old "first-installation notice" tests: the setup is still the same
  // path for a first installation, the installed copy and an upgrade, and the CLI starts no helper
  // process of its own on any of them - the only process it starts is the managed launcher.
  describe("first installation under a double-click", () => {
    const launcherDeps = (
      home: string,
      spawned: { command: string }[],
    ): Parameters<typeof runPortableCli>[3] => ({
      homedir: () => home,
      now: () => NOW,
      spawnFn: (command): ReturnType<typeof spawn> => {
        spawned.push({ command });
        return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      },
      lifecycleFn: () => Promise.resolve(0),
    });

    it("sets up and starts only the managed launcher: no notice process of its own", async () => {
      const root = tempRoot();
      const home = join(root, "home");
      const source = writePortableFixture(join(root, "bootstrap"), "windows-x64");
      const env = { ...windowsPortableEnv(home), KEIKO_PORTABLE_UI_LAUNCH: "1" };
      const managedRoot = defaultManagedRoot("windows-x64", env, home);
      const spawned: { command: string }[] = [];

      const code = await runPortableCli(
        portableLaunchArgs("windows-x64", source, managedRoot, join(root, "state")),
        capture().io,
        env,
        launcherDeps(home, spawned),
      );

      expect(code).toBe(0);
      expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.11");
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.command).toContain(managedRoot);
    });

    it("upgrades over an installed copy and launches the installed copy the same way", async () => {
      const root = tempRoot();
      const home = join(root, "home");
      const stateDir = join(root, "state");
      const managedRoot = managedRootForTarget(home, "windows-x64");
      const env = { ...windowsPortableEnv(home), KEIKO_PORTABLE_UI_LAUNCH: "1" };
      const oldSource = writePortableFixture(join(root, "bootstrap"), "windows-x64", "0.2.11");
      const newSource = writePortableFixture(join(root, "downloaded"), "windows-x64", "0.2.12");
      const spawned: { command: string }[] = [];
      await runPortableCli(
        portableLaunchArgs("windows-x64", oldSource, managedRoot, stateDir),
        capture().io,
        env,
        launcherDeps(home, spawned),
      );

      const installed = await runPortableCli(
        portableLaunchArgs("windows-x64", managedRoot, managedRoot, stateDir),
        capture().io,
        env,
        launcherDeps(home, spawned),
      );
      const upgrade = await runPortableCli(
        portableLaunchArgs("windows-x64", newSource, managedRoot, stateDir),
        capture().io,
        env,
        launcherDeps(home, spawned),
      );

      expect([installed, upgrade]).toEqual([0, 0]);
      expect(packageVersionAt(managedRoot, "windows-x64")).toBe("0.2.12");
    });
  });
});
