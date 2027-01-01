import { writeFailedRegistration } from "./portable-registration.js";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityLogSegmentFileName,
  formatActivityLogSegmentId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { runDoctorCli } from "./doctor.js";
import * as undoMaintenance from "./undo-maintenance.js";
import { runRepairCli, type RepairCliDeps } from "./repair.js";
import { ATLASSIAN_CREDENTIAL_ARTIFACTS, defaultUiDataDir } from "./state-paths.js";
import { runLauncherCli } from "./launcher.js";
import * as launcherState from "./launcher-state.js";
import { hashContent, loadState, saveState } from "./launcher-state.js";
import { MAX_SMALL_STATE_BYTES } from "./small-state-file.js";
import { runPortableCli } from "./portable.js";
import type { CliIo } from "./runner.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import { policyAllowedParent } from "./test-support/policy-allowed-parent.js";

// Seeds the encrypted credential vault index next to a config so apiKeySecretRef references are not
// flagged as orphaned. The repair check reads only the non-secret reference keys (no decryption), so
// a placeholder sealed value is sufficient to mark a reference as present.
function seedVault(root: string, refs: readonly string[]): void {
  const dir = join(root, "credentials");
  mkdirSync(dir, { recursive: true });
  const entries: Record<string, string> = {};
  for (const ref of refs) {
    entries[ref] = "kv1.placeholder";
  }
  writeFileSync(
    join(dir, "provider-credentials.vault"),
    JSON.stringify({ version: 1, entries }),
    "utf8",
  );
}

const ATLASSIAN_AUTH_REF = `atlassian-cred:${"a".repeat(22)}`;

function atlassianMetadata(authRef = ATLASSIAN_AUTH_REF): Record<string, unknown> {
  return {
    schemaVersion: "1",
    authRef,
    provider: "jira",
    displayName: "Engineering Jira",
    baseUrl: "https://example.atlassian.net",
    authScheme: "basic-api-token",
    createdAt: 0,
  };
}

interface Captured {
  readonly io: CliIo;
  readonly out: () => string;
  readonly err: () => string;
}

function makeIo(): Captured {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: {
      out: (text: string): void => {
        outChunks.push(text);
      },
      err: (text: string): void => {
        errChunks.push(text);
      },
    },
    out: (): string => outChunks.join(""),
    err: (): string => errChunks.join(""),
  };
}

const tempRoots: string[] = [];
const REAL_TMPDIR = realpathSync(tmpdir());
const NOW = new Date("2026-07-06T00:00:00.000Z");

function makeRoot(): string {
  const root = mkdtempSync(join(REAL_TMPDIR, "keiko-repair-"));
  tempRoots.push(root);
  return root;
}

function makePolicyAllowedRoot(prefix: string): string {
  const root = mkdtempSync(join(policyAllowedParent(), `.keiko-${prefix}-`));
  tempRoots.push(root);
  return root;
}

function makePortableHome(): string {
  return makePolicyAllowedRoot("portable-home");
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// A repair deps object whose launch-path probe is clean: a relative argv[1] means the
// doctor cannot classify the running entry as an absolute stale binary.
function healthyDeps(root: string): RepairCliDeps {
  return {
    cwd: root,
    argv: [process.execPath, "keiko"],
    homedir: (): string => root,
    isProcessAlive: (): boolean => false,
  };
}

async function doctorInventoryOutput(cwd: string, home = cwd): Promise<string> {
  const c = makeIo();
  expect(
    await runDoctorCli(
      [],
      c.io,
      { PATH: "" },
      {
        cwd,
        argv: [process.execPath, "keiko"],
        inventory: { home, arch: process.platform === "linux" ? "x64" : process.arch },
        activityLog: { loadSink: () => Promise.resolve({ write: (): void => undefined }) },
      },
    ),
  ).toBe(0);
  return c.out();
}

function portableRepairDeps(root: string, home: string): RepairCliDeps {
  return { ...healthyDeps(root), homedir: (): string => home };
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Mirrors the local-install layout doctor.test.ts builds, so `resolvePreferredInstallLayout`
// resolves and the install-layout check reports `ok`.
function seedInstalledLayout(root: string): void {
  const pkgRoot = join(root, "node_modules", "@oscharko-dev", "keiko");
  mkdirSync(join(pkgRoot, "dist", "cli"), { recursive: true });
  mkdirSync(join(pkgRoot, "dist", "ui", "static"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), '{"version":"0.2.0-beta.9"}\n', "utf8");
  writeFileSync(join(pkgRoot, "dist", "cli", "index.js"), "#!/usr/bin/env node\n", "utf8");
  writeFileSync(join(pkgRoot, "dist", "ui", "static", "index.html"), "<html></html>\n", "utf8");
}

async function installLauncher(root: string, stateDir = join(root, ".keiko")): Promise<string> {
  const c = makeIo();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const code = await runLauncherCli(
    ["install"],
    c.io,
    {},
    {
      cwd: project,
      homedir: (): string => root,
      platform: (): NodeJS.Platform => "linux",
      resolveExe: (): string => "/usr/local/bin/keiko",
      stateDir,
    },
  );
  expect(code).toBe(0);
  return join(root, ".local", "share", "applications", "keiko.desktop");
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

function writePortableApp(appRoot: string, version = "0.2.11"): void {
  mkdirSync(join(appRoot, "dist", "cli"), { recursive: true });
  writeFileSync(
    join(appRoot, "package.json"),
    `${JSON.stringify({ name: "@oscharko-dev/keiko", version }, null, 2)}\n`,
  );
  writeFileSync(join(appRoot, "dist", "cli", "index.js"), "fixture cli\n");
}

function writePortableWindowsFixture(root: string, version = "0.2.11"): void {
  mkdirSync(join(root, "runtime", "node"), { recursive: true });
  mkdirSync(join(root, ".portable"), { recursive: true });
  writePortableApp(join(root, "app"), version);
  writeFileSync(join(root, "runtime", "node", "node.exe"), "fixture node\n");
  writeFileSync(join(root, "Keiko.exe"), "fixture launcher\n");
  writeFileSync(
    join(root, ".portable", "setup-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        platformTarget: "windows-x64",
        packageName: "@oscharko-dev/keiko",
        packageVersion: version,
        stable: true,
        primaryLauncher: "Keiko.exe",
        bootstrapUpdateEligible: false,
        runtime: { nodePlatform: "win32", nodeArchitecture: "x64" },
      },
      null,
      2,
    )}\n`,
  );
}

async function installPortableWindows(
  root: string,
  options: { readonly managedRoot?: string | undefined; readonly home?: string | undefined } = {},
): Promise<{
  readonly home: string;
  readonly managedRoot: string;
  readonly shortcut: string;
  readonly env: { readonly APPDATA: string; readonly LOCALAPPDATA: string };
}> {
  const home = options.home ?? makePortableHome();
  const source = join(root, "portable-bootstrap");
  const env = windowsPortableEnv(home);
  const managedRoot = options.managedRoot ?? join(env.LOCALAPPDATA, "Programs", "Keiko");
  const shortcut = join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk");
  writePortableWindowsFixture(source);
  const c = makeIo();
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
      join(root, ".keiko"),
    ],
    c.io,
    env,
    { homedir: () => home, now: () => NOW },
  );
  expect(code).toBe(0);
  return { home, managedRoot, shortcut, env };
}

function writePortableMacFixture(root: string, target: "macos-arm64" | "macos-x64"): void {
  const app = join(root, "Keiko.app");
  const resources = join(app, "Contents", "Resources");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(resources, "runtime", "node", "bin"), { recursive: true });
  mkdirSync(join(resources, ".portable"), { recursive: true });
  writePortableApp(join(resources, "app"));
  writeFileSync(join(resources, "runtime", "node", "bin", "node"), "fixture node\n");
  writeFileSync(join(app, "Contents", "MacOS", "Keiko"), "fixture launcher\n");
  writeFileSync(
    join(resources, ".portable", "setup-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        platformTarget: target,
        packageName: "@oscharko-dev/keiko",
        packageVersion: "0.2.11",
        stable: true,
        primaryLauncher: "Keiko.app",
        bootstrapUpdateEligible: false,
        runtime: {
          nodePlatform: "darwin",
          nodeArchitecture: target === "macos-arm64" ? "arm64" : "x64",
        },
      },
      null,
      2,
    )}\n`,
  );
}

async function installPortableMacCustom(root: string): Promise<{
  readonly home: string;
  readonly managedRoot: string;
}> {
  const home = makePortableHome();
  const source = join(root, "portable-bootstrap");
  const managedRoot = join(home, "Portable Apps", "Keiko.app");
  writePortableMacFixture(source, "macos-x64");
  const c = makeIo();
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
      join(root, ".keiko"),
    ],
    c.io,
    {},
    { homedir: () => home, now: () => NOW },
  );
  expect(code).toBe(0);
  return { home, managedRoot };
}

function tamperPortableRecordToRepoRoot(
  managedRoot: string,
  shortcut: string,
  stateDir: string,
): string {
  const invalidBase = mkdtempSync(join(process.cwd(), ".keiko-portable-policy-invalid-"));
  tempRoots.push(invalidBase);
  const invalidRoot = join(invalidBase, "Keiko");
  cpSync(managedRoot, invalidRoot, { recursive: true });
  unlinkSync(shortcut);
  const statePath = join(stateDir, "portable-install-state.json");
  const registration = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
  const realInvalidRoot = realpathSync(invalidRoot);
  registration.managedRootLocator = { kind: "absolute-local", path: realInvalidRoot };
  registration.installRootIdentitySha256 = sha256Text(realInvalidRoot);
  registration.setupManifestSha256 = sha256File(
    join(invalidRoot, ".portable", "setup-manifest.json"),
  );
  registration.launcherIdentitySha256 = sha256File(join(invalidRoot, "Keiko.exe"));
  writeFileSync(statePath, `${JSON.stringify(registration, null, 2)}\n`, "utf8");
  return invalidRoot;
}

describe("runRepairCli — usage", () => {
  it("prints help and exits 0", async () => {
    const c = makeIo();
    expect(await runRepairCli(["--help"], c.io, {})).toBe(0);
    expect(c.out()).toContain("keiko repair");
  });

  it("rejects an unknown flag with exit 2", async () => {
    const c = makeIo();
    expect(await runRepairCli(["--bogus"], c.io, {})).toBe(2);
  });

  it("rejects --config with no value (exit 2)", async () => {
    const c = makeIo();
    expect(await runRepairCli(["--config"], c.io, {})).toBe(2);
  });
});

describe("runRepairCli — healthy", () => {
  it("reports a healthy system and exits 0", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("system is healthy");
    expect(c.out()).toContain("[ok] Install layout");
  });
});

describe("runRepairCli — offline Windows Undo", () => {
  it("plans cleanup, preserves a live run and cleans only with the UI stopped", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const state = join(root, ".keiko");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const sweep = vi.spyOn(undoMaintenance, "maintainWindowsUndo").mockResolvedValue("cleaned");
    try {
      const deps = healthyDeps(root);
      const preview = makeIo();
      await runRepairCli(["--dry-run"], preview.io, {}, deps);
      expect(sweep).toHaveBeenCalledWith(state, true, expect.any(String));
      expect(preview.out()).toContain("Workbench Undo");
      sweep.mockClear();
      writeFileSync(join(state, "ui.pid"), "4242\n");
      await runRepairCli([], makeIo().io, {}, { ...deps, isProcessAlive: () => true });
      expect(sweep).not.toHaveBeenCalled();
      await runRepairCli([], makeIo().io, {}, deps);
      expect(sweep).toHaveBeenLastCalledWith(state, false, expect.any(String));
      sweep.mockClear();
      writeFileSync(join(state, "ui.pid"), "");
      await runRepairCli(["--dry-run"], makeIo().io, {}, deps);
      expect(sweep).toHaveBeenCalledWith(state, true, expect.any(String));
      sweep.mockResolvedValue("left");
      const left = makeIo();
      await runRepairCli([], left.io, {}, deps);
      expect(left.out()).toContain(`old run data stays in ${undoMaintenance.WINDOWS_UNDO_FOLDER}`);
      sweep.mockResolvedValue("none");
      const none = makeIo();
      await runRepairCli([], none.io, {}, deps);
      expect(none.out()).not.toContain("Workbench Undo");
    } finally {
      sweep.mockRestore();
    }
  });
});

describe("runRepairCli — stale pid", () => {
  it("removes a stale pid file on apply and exits 0", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "ui.pid"), "4242\n", "utf8");
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("removed stale pid file");
    expect(existsSync(join(stateDir, "ui.pid"))).toBe(false);
  });

  it("reports a stale pid in --dry-run without removing it and exits 1", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "ui.pid"), "4242\n", "utf8");
    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[would-fix] UI process state");
    expect(existsSync(join(stateDir, "ui.pid"))).toBe(true);
  });

  it("reports a running UI as ok", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "ui.pid"), "4242\n", "utf8");
    const c = makeIo();
    const deps: RepairCliDeps = { ...healthyDeps(root), isProcessAlive: () => true };
    expect(await runRepairCli([], c.io, {}, deps)).toBe(0);
    expect(c.out()).toContain("running (pid 4242)");
  });
});

describe("runRepairCli — state directory permissions", () => {
  it("tightens loose permissions to 0o700", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o755);
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("tightened permissions");
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
  });

  it("reports loose permissions in --dry-run without changing them and exits 1", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o755);
    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(statSync(stateDir).mode & 0o777).toBe(0o755);
  });
});

describe("runRepairCli — launcher records", () => {
  it.each([
    ["invalid JSON", "{ incomplete"],
    ["unknown version", '{"version":99,"entries":[]}'],
    ["malformed entry", '{"version":1,"entries":[{"path":17}]}'],
  ])("honors doctor's repair recommendation for launcher state with %s", async (_label, raw) => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    const file = join(stateDir, "launcher-state.json");
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(file, raw, { mode: 0o600 });

    const doctor = await doctorInventoryOutput(root);
    expect(doctor).toContain("reason code: launcher-state-damaged");
    expect(doctor).toContain("Run `keiko repair --dry-run` to see what needs repair.");
    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Launcher records:");
    expect(c.out()).toContain("launcher-state.json");
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it("verifies an intact shortcut as ok", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    await installLauncher(root);
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("shortcut(s) verified");
  });

  it("prunes a dangling record when the shortcut file was deleted", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const shortcut = await installLauncher(root);
    rmSync(shortcut, { force: true });
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("pruned 1 dangling record");
    const state = loadState(join(root, ".keiko"), { homedir: root });
    expect(state.entries).toHaveLength(0);
  });

  it("flags a modified shortcut as an action item and exits 1", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const shortcut = await installLauncher(root);
    writeFileSync(shortcut, "tampered\n", "utf8");
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Launcher records");
  });

  it("prunes a missing shortcut record despite another shortcut needing manual action", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const shortcut = await installLauncher(root);
    const stateDir = join(root, ".keiko");
    const state = loadState(stateDir, { homedir: root });
    const [modified] = state.entries;
    if (modified === undefined) throw new Error("Missing launcher fixture");
    const missing = { ...modified, path: join(dirname(shortcut), "earlier.desktop") };
    saveState(stateDir, { ...state, entries: [missing, missing, modified] });
    writeFileSync(shortcut, "locally edited\n");
    const doctor = await doctorInventoryOutput(root);
    expect(doctor).toContain("reason code: launcher-target-missing");
    expect(doctor).toContain("Run `keiko repair` to remove its record.");
    expect(doctor).toContain("reason code: launcher-target-modified");

    const events: SecurityLogEvent[] = [];
    const deps: RepairCliDeps = {
      ...healthyDeps(root),
      securityLogSinkFactory: (): SecurityLogSink => ({
        write(event): void {
          events.push(event);
        },
      }),
    };
    const dryRun = makeIo();
    expect(await runRepairCli(["--dry-run"], dryRun.io, {}, deps)).toBe(1);
    expect(dryRun.out()).toContain("2 dangling record(s) for deleted shortcut(s) can be pruned");
    expect(loadState(stateDir, { homedir: root }).entries).toEqual([missing, missing, modified]);

    const repair = makeIo();
    expect(await runRepairCli([], repair.io, {}, deps)).toBe(1);
    expect(loadState(stateDir, { homedir: root }).entries).toEqual([modified]);
    expect(readFileSync(shortcut, "utf8")).toBe("locally edited\n");
    expect(repair.out()).toContain("[action] Launcher records:");
    expect(repair.out()).toContain("pruned 2 dangling record");
    expect(repair.out()).toContain("move the modified shortcut");
    expect(await doctorInventoryOutput(root)).not.toContain("reason code: launcher-target-missing");
    expect(events.filter(({ op }) => op === "cli.repair.records")).toMatchObject([
      {
        errorKind: "conflict",
        extra: { outcome: "modified", missingCount: 2, modifiedCount: 1, prunedCount: 0 },
      },
      {
        errorKind: "conflict",
        extra: { outcome: "modified", missingCount: 2, modifiedCount: 1, prunedCount: 2 },
      },
    ]);
  });

  it("keeps all launcher records when the inventory also reports a damaged state file", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const shortcut = await installLauncher(root);
    const stateDir = join(root, ".keiko");
    const file = join(stateDir, "launcher-state.json");
    const state = loadState(stateDir, { homedir: root });
    const raw = JSON.stringify({ ...state, entries: [...state.entries, { path: 17 }] });
    writeFileSync(file, raw);
    rmSync(shortcut);
    const doctor = await doctorInventoryOutput(root);
    expect(doctor).toContain("reason code: launcher-state-damaged");
    expect(doctor).toContain("reason code: launcher-target-missing");
    expect(doctor).toContain("Resolve any problem reported for launcher-state.json first.");

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Launcher records:");
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it.each([false, true])(
    "reports an unconfirmed launcher state save (published: %s)",
    async (published) => {
      const root = makeRoot();
      seedInstalledLayout(root);
      const stateDir = join(root, "selected-state");
      const shortcut = await installLauncher(root, stateDir);
      const file = join(stateDir, "launcher-state.json");
      const original = readFileSync(file, "utf8");
      rmSync(shortcut);
      const publish = launcherState.saveState;
      const save = vi.spyOn(launcherState, "saveState").mockImplementationOnce((dir, state) => {
        if (published) publish(dir, state);
        throw new Error("test write failure");
      });
      const c = makeIo();
      const events: SecurityLogEvent[] = [];
      try {
        expect(
          await runRepairCli(
            ["--state-dir", stateDir],
            c.io,
            {},
            {
              ...healthyDeps(root),
              securityLogSinkFactory: (): SecurityLogSink => ({
                write(event): void {
                  events.push(event);
                },
              }),
            },
          ),
        ).toBe(1);
        expect(save).toHaveBeenCalledOnce();
      } finally {
        save.mockRestore();
      }

      expect(c.out()).toContain(
        "[action] Launcher records: could not confirm the launcher-state.json update",
      );
      expect(c.out()).toContain("repeat the same repair command with --dry-run added");
      expect(c.out()).not.toContain("pruned");
      if (published) expect(loadState(stateDir).entries).toEqual([]);
      else expect(readFileSync(file, "utf8")).toBe(original);
      expect(events.filter(({ op }) => op === "cli.repair.records")).toMatchObject([
        {
          errorKind: "write-failed",
          extra: { outcome: "prune-failed", missingCount: 1 },
        },
      ]);
      expect(events.find(({ op }) => op === "cli.repair.records")?.extra).not.toHaveProperty(
        "prunedCount",
      );
    },
  );

  it("reports an oversized matching shortcut as requiring action and keeps its record", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const shortcut = await installLauncher(root);
    const stateDir = join(root, ".keiko");
    const state = loadState(stateDir, { homedir: root });
    const content = "x".repeat(MAX_SMALL_STATE_BYTES + 1);
    writeFileSync(shortcut, content);
    const entries = state.entries.map((entry) => ({
      ...entry,
      contentSha256: hashContent(content),
    }));
    saveState(stateDir, { ...state, entries });
    expect(await doctorInventoryOutput(root)).toContain("reason code: launcher-target-modified");

    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    expect(
      await runRepairCli(
        [],
        c.io,
        {},
        {
          ...healthyDeps(root),
          securityLogSinkFactory: (): SecurityLogSink => ({
            write(event): void {
              events.push(event);
            },
          }),
        },
      ),
    ).toBe(1);
    expect(c.out()).toContain("[action] Launcher records:");
    expect(c.out()).toContain("could not be read safely");
    expect(statSync(shortcut).size).toBe(content.length);
    expect(loadState(stateDir, { homedir: root }).entries).toEqual(entries);
    expect(events.filter(({ op }) => op === "cli.repair.records")).toMatchObject([
      {
        errorKind: "read-failed",
        extra: {
          outcome: "shortcut-unreadable",
          unreadableCount: 1,
          missingCount: 0,
          prunedCount: 0,
        },
      },
    ]);
  });

  it("logs a refused record and its verdict under one correlation", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    await installLauncher(root);
    const stateDir = join(root, ".keiko");
    const state = loadState(stateDir, { homedir: root });
    // A record outside the shortcut folder is refused: one line per destination of the run.
    const outside = state.entries.map((entry) => ({ ...entry, path: join(root, "outside") }));
    saveState(stateDir, { ...state, entries: outside });
    const events: SecurityLogEvent[] = [];

    await runRepairCli(
      ["--dry-run"],
      makeIo().io,
      {},
      {
        ...healthyDeps(root),
        securityLogSinkFactory: (): SecurityLogSink => ({
          write: (event): void => void events.push(event),
        }),
      },
    );

    const refusal = events.find(({ op }) => op === "security.state-file.path-refused");
    const verdict = events.find(({ op }) => op === "cli.repair.records");
    expect(typeof refusal?.correlationId).toBe("string");
    expect(verdict?.correlationId).toBe(refusal?.correlationId);
  });
});

describe("runRepairCli — portable managed install", () => {
  it("reports a portable install doctor could not attest as requiring action", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    const target =
      process.platform === "win32"
        ? "windows-x64"
        : process.platform === "darwin"
          ? "macos-arm64"
          : "linux-x64";
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(
      join(stateDir, "portable-install-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        status: "managed",
        platformTarget: target,
        updateEligible: true,
        packageVersion: "1.11.0",
        stable: true,
      }),
      { mode: 0o600 },
    );
    const doctor = await doctorInventoryOutput(root);
    expect(doctor).toContain("reason code: portable-root-unattested");
    expect(doctor).toContain("Run `keiko repair --dry-run` to see what needs repair.");

    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Portable managed install:");
    expect(c.out()).toContain("[action] Portable registration:");
  });

  it("matches the recommendation to check a damaged profile registration from home", async () => {
    const project = makeRoot();
    const profile = makeRoot();
    seedInstalledLayout(project);
    const stateDir = join(profile, ".keiko");
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(join(stateDir, "portable-install-state.json"), "{ incomplete", { mode: 0o600 });

    const doctor = await doctorInventoryOutput(project, profile);
    expect(doctor).toContain("reason code: portable-registration-damaged");
    expect(doctor).toContain("Run `keiko repair --dry-run` from your home folder");
    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(profile))).toBe(1);
    expect(c.out()).toContain("[action] Portable registration:");
  });

  it.each([
    ["invalid JSON", "{ incomplete"],
    ["unknown schema", '{"schemaVersion":99,"status":"managed"}'],
  ])("honors doctor's repair recommendation for registration with %s", async (_label, raw) => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    const file = join(stateDir, "portable-install-state.json");
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(file, raw, { mode: 0o600 });

    const doctor = await doctorInventoryOutput(root);
    expect(doctor).toContain("reason code: portable-registration-damaged");
    expect(doctor).toContain("Run `keiko repair --dry-run` to see what needs repair.");
    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Portable registration:");
    expect(c.out()).toContain("portable-install-state.json");
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it("explains unreadable portable state and logs both record verdicts under one correlation", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    const portable = join(stateDir, "portable-install-state.json");
    mkdirSync(portable, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "launcher-state.json"), "{ incomplete", { mode: 0o600 });
    const doctor = await doctorInventoryOutput(root);
    expect(doctor).toContain("reason code: portable-registration-unreadable");
    expect(doctor).toContain("Run `keiko repair --dry-run` to check it.");

    const events: SecurityLogEvent[] = [];
    const c = makeIo();
    expect(
      await runRepairCli(
        ["--dry-run"],
        c.io,
        {},
        {
          ...healthyDeps(root),
          securityLogSinkFactory: (): SecurityLogSink => ({
            write(event): void {
              events.push(event);
            },
          }),
        },
      ),
    ).toBe(1);
    expect(c.out()).toContain("[action] Portable registration:");
    expect(c.out()).toContain(
      "verify that portable-install-state.json is a small regular local file",
    );
    expect(statSync(portable).isDirectory()).toBe(true);

    const lines = events
      .filter(({ op }) => op === "cli.repair.records")
      .map((event) => formatActivityLogProofLine(event));
    const verdicts = lines.map((line) =>
      expectActivityLogProof("cli.repair.records.verdict", line),
    );
    expect(verdicts).toMatchObject([
      { records: "launcher-records", outcome: "damaged", errorKind: "validation-failed" },
      { records: "portable-registration", outcome: "unreadable", errorKind: "read-failed" },
    ]);
    expect(new Set(verdicts.map((verdict) => verdict.correlationId)).size).toBe(1);
    expect(lines.join("\n")).not.toContain(root);
  });

  it("recreates a missing Windows Start Menu registration for an attested portable install", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const { home, shortcut, env } = await installPortableWindows(root);
    rmSync(shortcut, { force: true });
    const c = makeIo();

    expect(await runRepairCli([], c.io, env, portableRepairDeps(root, home))).toBe(0);
    expect(c.out()).toContain("Portable registration");
    expect(c.out()).toContain("repaired 1 user-local registration artifact");
    expect(existsSync(shortcut)).toBe(true);
    expect(home).toContain("portable-home");
  });

  it("recreates a missing Windows Start Menu registration for a custom managed root using the local record hint", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const home = makePortableHome();
    const customRoot = join(home, "PortableApps", "Keiko");
    const { shortcut, env } = await installPortableWindows(root, {
      home,
      managedRoot: customRoot,
    });
    rmSync(shortcut, { force: true });
    const c = makeIo();

    expect(await runRepairCli([], c.io, env, portableRepairDeps(root, home))).toBe(0);
    expect(c.out()).toContain("repaired 1 user-local registration artifact");
    expect(existsSync(shortcut)).toBe(true);
  });

  it("flags a modified Windows Start Menu registration as an action item", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const { shortcut, env } = await installPortableWindows(root);
    writeFileSync(shortcut, "tampered content\r\n", "utf8");
    const c = makeIo();

    expect(
      await runRepairCli([], c.io, env, portableRepairDeps(root, join(root, "portable-home"))),
    ).toBe(1);
    expect(c.out()).toContain("[action] Portable registration");
    expect(c.out()).toContain("modified");
  });

  it("flags a nested unknown portable app file as an action item", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const { managedRoot, shortcut, env } = await installPortableWindows(root);
    writeFileSync(join(managedRoot, "app", "rogue.txt"), "rogue\n", "utf8");
    const c = makeIo();

    expect(
      await runRepairCli([], c.io, env, portableRepairDeps(root, join(root, "portable-home"))),
    ).toBe(1);
    expect(c.out()).toContain("[action] Portable managed install");
    expect(c.out()).toContain("app/rogue.txt");
    expect(existsSync(shortcut)).toBe(true);
  });

  it("attests a macOS custom managed root from the local record hint", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const { home } = await installPortableMacCustom(root);
    const c = makeIo();

    expect(await runRepairCli([], c.io, {}, portableRepairDeps(root, home))).toBe(0);
    expect(c.out()).toContain(
      "Portable managed install: attested portable-managed install verified",
    );
    expect(c.out()).toContain(
      "Portable registration: 0 user-local registration artifact(s) verified",
    );
    expect(home).toContain("portable-home");
  });

  it("refuses a locator tampered toward a policy-invalid repository root even when hashes match", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const home = makePortableHome();
    const customRoot = join(home, "PortableApps", "Keiko");
    const { managedRoot, shortcut, env } = await installPortableWindows(root, {
      home,
      managedRoot: customRoot,
    });
    const invalidRoot = tamperPortableRecordToRepoRoot(managedRoot, shortcut, join(root, ".keiko"));
    const c = makeIo();

    expect(await runRepairCli([], c.io, env, portableRepairDeps(root, home))).toBe(1);
    expect(existsSync(invalidRoot)).toBe(true);
    expect(existsSync(managedRoot)).toBe(true);
    expect(c.out()).toContain("[action] Portable managed install");
    expect(c.out()).toContain("could not be attested");
  });
});

describe("runRepairCli — install layout", () => {
  it("flags a missing build as an action item and exits 1", async () => {
    const root = makeRoot();
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Install layout");
  });

  it("accepts a global install reachable via KEIKO_UI_STATIC_ROOT", async () => {
    const root = makeRoot();
    const staticRoot = join(root, "global-ui", "static");
    mkdirSync(staticRoot, { recursive: true });
    writeFileSync(join(staticRoot, "index.html"), "<html></html>\n", "utf8");
    const c = makeIo();
    // No local layout seeded — the install-layout check must resolve via the env var.
    expect(
      await runRepairCli([], c.io, { KEIKO_UI_STATIC_ROOT: staticRoot }, healthyDeps(root)),
    ).toBe(0);
    expect(c.out()).toContain("UI static export present");
  });

  it("records normalized layout evidence before inspecting the install", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const events: unknown[] = [];
    const c = makeIo();
    const env: NodeJS.ProcessEnv = {
      [INSTALL_LAYOUT_OVERRIDES_ENV]: "ui-static-root",
      [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
    };

    expect(
      await runRepairCli([], c.io, env, {
        ...healthyDeps(root),
        securityLogSinkFactory: (stateDir) => {
          expect(stateDir).toBe(join(root, ".keiko"));
          return { write: (event): void => void events.push(event) };
        },
      }),
    ).toBe(0);
    expect(events).toEqual([
      expect.objectContaining({
        op: "cli.install-layout.normalized",
        correlationId: "00000000-0000-4000-8000-000000000001",
        extra: {
          completeness: "complete",
          loss: "none",
          overriddenCount: 1,
          overriddenKinds: ["ui-static-root"],
        },
      }),
    ]);
  });
});

describe("runRepairCli — summary message", () => {
  it("tells the user to apply fixes when --dry-run finds only fixable items", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "ui.pid"), "4242\n", "utf8");
    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("apply the fixes above");
    expect(c.out()).not.toContain("review the items marked");
  });
});

describe("runRepairCli — launch path", () => {
  it("flags a stale launch binary via the doctor report", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const deps: RepairCliDeps = {
      ...healthyDeps(root),
      argv: [process.execPath, join(root, "some", "other", "stale-keiko")],
    };
    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, deps)).toBe(1);
    expect(c.out()).toContain("[action] Launch path");
  });
});

describe("runRepairCli — gateway config", () => {
  it("accepts a valid config file via --config", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "gateway.json");
    writeFileSync(cfg, '{"baseUrl":"https://x"}\n', "utf8");
    const c = makeIo();
    expect(await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("Gateway config: valid JSON");
  });

  it("flags a missing config file as an action item", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const c = makeIo();
    expect(
      await runRepairCli(["--config", join(root, "nope.json")], c.io, {}, healthyDeps(root)),
    ).toBe(1);
    expect(c.out()).toContain("configured file not found");
  });

  it("flags an invalid-JSON config file as an action item", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "bad.json");
    writeFileSync(cfg, "{not json", "utf8");
    const c = makeIo();
    expect(await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("not valid JSON");
  });

  it("resolves a config file from KEIKO_CONFIG_FILE", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "env-gateway.json");
    writeFileSync(cfg, "{}\n", "utf8");
    const c = makeIo();
    expect(await runRepairCli([], c.io, { KEIKO_CONFIG_FILE: cfg }, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("valid JSON");
  });
});

describe("runRepairCli — state dir argument", () => {
  it("honors --state-dir when probing the pid file", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const custom = join(root, "alt-state");
    mkdirSync(custom, { recursive: true, mode: 0o700 });
    writeFileSync(join(custom, "ui.pid"), "4242\n", "utf8");
    const c = makeIo();
    expect(await runRepairCli(["--state-dir", custom], c.io, {}, healthyDeps(root))).toBe(0);
    expect(existsSync(join(custom, "ui.pid"))).toBe(false);
  });
});

// ─── checkCredentialStorage ───────────────────────────────────────────────────
//
// Each case passes a dedicated temp config file via `--config <path>` so the
// credential-storage check resolves deterministically, independently of any
// ambient KEIKO_CONFIG_FILE in the test environment. `seedInstalledLayout` and
// `healthyDeps` keep the OTHER repair checks quiet (Install layout stays ok,
// stale-pid/state-dir/launcher/launch-path never produce action items) so we
// can assert on the "[action] Credential storage" / "[ok] Credential storage"
// output line unambiguously.

describe("runRepairCli — credential storage", () => {
  it("reports action-required when a provider has a plaintext apiKey", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "plaintext-key.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "gpt-4o", apiKey: "sk-live-verysecret" }],
      }),
      "utf8",
    );

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("plaintext credentials present");
  });

  it.skipIf(process.platform === "win32").each([
    ["a preview", ["--dry-run"]],
    ["a repair", []],
  ])("reads nothing below a linked state folder during %s", async (_case, flags) => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const target = join(makeRoot(), "outside");
    mkdirSync(join(target, "ui"), { recursive: true });
    writeFileSync(
      join(target, "ui", "keiko.config.json"),
      JSON.stringify({ providers: [{ modelId: "gpt-4o", apiKey: "sk-live-verysecret" }] }),
    );
    symlinkSync(target, join(root, ".keiko"));
    const home = makeRoot();
    const c = makeIo();

    const code = await runRepairCli(
      [...flags],
      c.io,
      {},
      {
        ...healthyDeps(root),
        homedir: () => home,
      },
    );

    expect(code).toBe(1);
    expect(c.out()).toContain("refusing to inspect symlinked state directory");
    expect(c.out()).not.toContain("plaintext credentials present");
    expect(readdirSync(target)).toEqual(["ui"]);
  });

  it.skipIf(process.platform === "win32").each(["/", "/.", "//"])(
    "reads nothing through a linked state folder spelled with %s behind it",
    async (ending) => {
      const root = makeRoot();
      seedInstalledLayout(root);
      const target = join(makeRoot(), "outside");
      mkdirSync(join(target, "ui"), { recursive: true });
      writeFileSync(
        join(target, "ui", "keiko.config.json"),
        JSON.stringify({ providers: [{ modelId: "gpt-4o", apiKey: "sk-live-verysecret" }] }),
      );
      writeFileSync(join(target, "ui.pid"), "2147483646\n");
      symlinkSync(target, join(root, ".keiko"));
      const home = makeRoot();
      const c = makeIo();

      await runRepairCli(
        ["--state-dir", `${root}/.keiko${ending}`],
        c.io,
        {},
        {
          ...healthyDeps(root),
          homedir: () => home,
        },
      );

      expect(c.out()).toContain("refusing to inspect symlinked state directory");
      expect(c.out()).not.toContain("plaintext credentials present");
      expect(readdirSync(target).sort()).toEqual(["ui", "ui.pid"]);
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "blames a link above the state folder only when a registration lies behind it (%s)",
    async (registered) => {
      const real = makeRoot();
      const link = join(makeRoot(), "linked");
      symlinkSync(real, link);
      const stateDir = join(link, "state");
      mkdirSync(stateDir, { mode: 0o700 });
      if (registered) writeFileSync(join(stateDir, "portable-install-state.json"), "{}");
      const root = makeRoot();
      seedInstalledLayout(root);
      const home = makeRoot();
      const c = makeIo();

      await runRepairCli(
        ["--state-dir", stateDir, "--dry-run"],
        c.io,
        {},
        { ...healthyDeps(root), homedir: () => home },
      );

      expect(c.out().includes(`reached through a link (${link})`)).toBe(registered);
      expect(c.out()).not.toContain("is a small regular local file");
    },
  );

  it("still reads the profile's configuration beside a linked state folder", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const home = makeRoot();
    mkdirSync(join(home, ".keiko"));
    writeFileSync(
      join(home, ".keiko", "keiko.config.json"),
      JSON.stringify({ providers: [{ modelId: "gpt-4o", apiKey: "sk-live-verysecret" }] }),
    );
    symlinkSync(makeRoot(), join(root, ".keiko"));
    const c = makeIo();

    await runRepairCli(["--dry-run"], c.io, {}, { ...healthyDeps(root), homedir: () => home });

    expect(c.out()).toContain("plaintext credentials present");
  });

  it("reports action-required when figma.accessToken is a non-empty string", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "figma-token.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "claude-3", apiKeySecretRef: "cred:claude-3" }],
        figma: { accessToken: "figd_very_secret" },
      }),
      "utf8",
    );

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("plaintext credentials present");
  });

  it("reports action-required when reranker.apiKey is a non-empty string", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "reranker-token.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [],
        reranker: { modelId: "rerank", baseUrl: "https://rerank.example/v1", apiKey: "secret" },
      }),
      "utf8",
    );

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("plaintext credentials present");
  });

  it("reports ok when providers use apiKeySecretRef backed by a vault entry and there is no figma block", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "migrated.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "claude-3", apiKeySecretRef: "cred:claude-3" }],
      }),
      "utf8",
    );
    seedVault(root, ["cred:claude-3"]);

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("no plaintext credentials");
  });

  it("reports action-required when a secret reference has no matching vault entry (interrupted migration)", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "orphaned.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "claude-3", apiKeySecretRef: "cred:claude-3" }],
      }),
      "utf8",
    );
    // No vault store written → the reference is orphaned.

    const c = makeIo();
    const code = await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("no encrypted entry");
  });

  it("reports action-required when the credential vault index is unreadable", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "corrupt-vault.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "claude-3", apiKeySecretRef: "cred:claude-3" }],
      }),
      "utf8",
    );
    mkdirSync(join(root, "credentials"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "credentials", "provider-credentials.vault"), "not-json", "utf8");

    const c = makeIo();
    const code = await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("encrypted credential vault is unreadable");
  });

  it("reports action-required when a reranker secret reference has no matching vault entry", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "reranker-orphaned.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [],
        reranker: { apiKeySecretRef: "model-gateway:reranker" },
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("no encrypted entry");
  });

  it("reports ok when reranker apiKeySecretRef is backed by a vault entry", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "reranker-migrated.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [],
        reranker: { apiKeySecretRef: "model-gateway:reranker" },
      }),
      "utf8",
    );
    seedVault(root, ["model-gateway:reranker"]);

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("no plaintext credentials");
  });

  it("reports ok when no --config flag and no KEIKO_CONFIG_FILE env variable are set", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    // Deliberately: no --config arg, no KEIKO_CONFIG_FILE, and no default local config file.
    const c = makeIo();
    await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("no config file to inspect");
  });

  it("detects plaintext credentials in the default ui state-dir config", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    const dataDir = defaultUiDataDir(stateDir);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dataDir, "keiko.config.json"),
      JSON.stringify({ providers: [{ modelId: "gpt-4o", apiKey: "sk-state-secret" }] }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("plaintext credentials present");
  });

  it("reports orphaned Atlassian credential metadata in the default UI state", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const dataDir = defaultUiDataDir(join(root, ".keiko"));
    const credentialsDir = join(dataDir, "credentials");
    const authRef = ATLASSIAN_AUTH_REF;
    mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "keiko.config.json"), JSON.stringify({ providers: [] }), "utf8");
    writeFileSync(
      join(credentialsDir, ATLASSIAN_CREDENTIAL_ARTIFACTS[2]),
      JSON.stringify({ version: 1, credentials: { [authRef]: atlassianMetadata(authRef) } }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("credential reference(s) have no encrypted entry");
  });

  it("reports orphaned Atlassian artifacts when the default UI config is absent", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const dataDir = defaultUiDataDir(join(root, ".keiko"));
    const credentialsDir = join(dataDir, "credentials");
    mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(credentialsDir, ATLASSIAN_CREDENTIAL_ARTIFACTS[2]),
      JSON.stringify({
        version: 1,
        credentials: { [ATLASSIAN_AUTH_REF]: atlassianMetadata() },
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("credential reference(s) have no encrypted entry");
  });

  it("reports orphaned Atlassian artifacts beside an absent home fallback config", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const credentialsDir = join(root, ".keiko", "credentials");
    mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(credentialsDir, ATLASSIAN_CREDENTIAL_ARTIFACTS[2]),
      JSON.stringify({
        version: 1,
        credentials: { [ATLASSIAN_AUTH_REF]: atlassianMetadata() },
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("credential reference(s) have no encrypted entry");
    expect(c.out()).toContain(join(root, ".keiko", "keiko.config.json"));
  });

  it("fails closed on incomplete Atlassian credential metadata", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const dataDir = defaultUiDataDir(join(root, ".keiko"));
    const credentialsDir = join(dataDir, "credentials");
    mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "keiko.config.json"), JSON.stringify({ providers: [] }), "utf8");
    writeFileSync(
      join(credentialsDir, ATLASSIAN_CREDENTIAL_ARTIFACTS[2]),
      JSON.stringify({
        version: 1,
        credentials: { [ATLASSIAN_AUTH_REF]: { authRef: ATLASSIAN_AUTH_REF } },
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("credential state is unreadable");
  });

  it("fails closed on a corrupt Atlassian credential vault", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const dataDir = defaultUiDataDir(join(root, ".keiko"));
    const credentialsDir = join(dataDir, "credentials");
    mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "keiko.config.json"), JSON.stringify({ providers: [] }), "utf8");
    writeFileSync(join(credentialsDir, ATLASSIAN_CREDENTIAL_ARTIFACTS[0]), "{not-json", "utf8");

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("credential state is unreadable");
  });

  it("inspects the default local config when no explicit config is set", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const localDir = join(root, ".keiko");
    mkdirSync(localDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(localDir, "keiko.config.json"),
      JSON.stringify({
        providers: [{ modelId: "gpt-4o", apiKey: "sk-default-local-secret" }],
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("plaintext credentials present");
  });

  it("reports every broken default credential config", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    const uiDataDir = defaultUiDataDir(stateDir);
    mkdirSync(uiDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(uiDataDir, "keiko.config.json"),
      JSON.stringify({ providers: [{ modelId: "gpt-4o", apiKey: "sk-state-secret" }] }),
      "utf8",
    );
    writeFileSync(
      join(stateDir, "keiko.config.json"),
      JSON.stringify({
        providers: [{ modelId: "gpt-4o", apiKeySecretRef: "cred:missing" }],
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("plaintext credentials present");
    expect(c.out()).toContain("credential reference(s) have no encrypted entry");
    expect(c.out().match(/\[action\] Credential storage \(/gu)).toHaveLength(2);
  });

  it("inspects KEIKO_UI_DATA_DIR/keiko.config.json when no explicit config is set", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const dataDir = join(root, "ui-data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dataDir, "keiko.config.json"),
      JSON.stringify({
        providers: [{ modelId: "gpt-4o", apiKey: "sk-ui-data-secret" }],
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli([], c.io, { KEIKO_UI_DATA_DIR: dataDir }, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
    expect(c.out()).toContain("plaintext credentials present");
  });

  it("reports ok when the configured config file does not exist on disk", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const absent = join(root, "does-not-exist.json");
    // File is intentionally NOT written.

    const c = makeIo();
    await runRepairCli(["--config", absent], c.io, {}, healthyDeps(root));

    // checkGatewayConfig will flag the missing file as [action], but
    // checkCredentialStorage must independently report ok "no config file to inspect".
    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("no config file to inspect");
  });

  it("reports ok (not a duplicate action) when the config file contains invalid JSON", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "broken.json");
    writeFileSync(cfg, "{this is: not json!", "utf8");

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    // The gateway-config check already flags the parse error as [action];
    // checkCredentialStorage must NOT add a second action item — it returns ok.
    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("config not parseable");
  });

  it("reports ok when providers array is empty and figma block is absent", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "empty-providers.json");
    writeFileSync(cfg, JSON.stringify({ providers: [] }), "utf8");

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("no plaintext credentials");
  });

  it("reports ok when figma.accessToken is a whitespace-only string", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "figma-empty.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [],
        figma: { accessToken: "   " },
      }),
      "utf8",
    );

    const c = makeIo();
    await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("[ok] Credential storage");
    expect(c.out()).toContain("no plaintext credentials");
  });

  it("exits 0 for a fully migrated config with apiKeySecretRef references backed by the vault", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "fully-migrated.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "gpt-4o", apiKeySecretRef: "cred:gpt-4o" }],
      }),
      "utf8",
    );
    seedVault(root, ["cred:gpt-4o"]);

    const c = makeIo();
    const code = await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(code).toBe(0);
    expect(c.out()).toContain("[ok] Credential storage");
  });

  it("exits 1 when a plaintext apiKey is the only action item in an otherwise healthy system", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const cfg = join(root, "plaintext-only.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        providers: [{ modelId: "gemini", apiKey: "AIzasecret" }],
      }),
      "utf8",
    );

    const c = makeIo();
    const code = await runRepairCli(["--config", cfg], c.io, {}, healthyDeps(root));

    expect(code).toBe(1);
    expect(c.out()).toContain("[action] Credential storage");
  });
});

// ─── checkRuntimeStateArtifacts (Issue #1321) ─────────────────────────────────
//
// Seeds known Keiko-owned artifacts under the state dir with loose (group/world-readable)
// permissions and asserts repair tightens exactly those, never touching customer files.

function seedStateDir(root: string): string {
  const stateDir = join(root, ".keiko");
  mkdirSync(join(stateDir, "evidence", "qi"), { recursive: true });
  chmodSync(stateDir, 0o700);
  return stateDir;
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("runRepairCli — runtime state artifacts", () => {
  it("tightens loose permissions on Keiko-owned DB, evidence, and QI artifacts", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const uiDb = join(stateDir, "keiko-ui.db");
    const evidence = join(stateDir, "evidence", "run-1.json");
    const qi = join(stateDir, "evidence", "qi", "run-1.qi.json");
    writeFileSync(uiDb, "x", "utf8");
    writeFileSync(evidence, "x", "utf8");
    writeFileSync(qi, "x", "utf8");
    chmodSync(uiDb, 0o644);
    chmodSync(evidence, 0o644);
    chmodSync(qi, 0o640);
    chmodSync(join(stateDir, "evidence"), 0o755);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("[fixed] Runtime state artifacts");
    expect(modeOf(uiDb)).toBe(0o600);
    expect(modeOf(evidence)).toBe(0o600);
    expect(modeOf(qi)).toBe(0o600);
    expect(modeOf(join(stateDir, "evidence"))).toBe(0o700);
  });

  // #3530: a sealed Activity Log segment is read-only (0o400). Repair tightens by removing bits
  // only, so it leaves that stricter owner-only mode alone and never makes a sealed segment writable
  // again, while a group/world-readable log file loses exactly the bits beyond owner-only.
  it("keeps a sealed Activity Log segment read-only while tightening loose log files", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const logsDir = join(stateDir, "logs");
    mkdirSync(logsDir, { mode: 0o700 });
    const identity = {
      startMs: Date.parse("2026-09-18T10:00:00.000Z"),
      pid: 4242,
      instanceId: "a1b2c3d4",
      index: 1,
    };
    const sealed = join(logsDir, activityLogSegmentFileName(identity, "sealed"));
    const looseSealed = join(
      logsDir,
      activityLogSegmentFileName({ ...identity, index: 2 }, "sealed"),
    );
    const active = join(logsDir, activityLogSegmentFileName({ ...identity, index: 3 }, "active"));
    for (const path of [sealed, looseSealed, active]) writeFileSync(path, "{}\n", "utf8");
    chmodSync(sealed, 0o400);
    chmodSync(looseSealed, 0o444);
    chmodSync(active, 0o644);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("[fixed] Runtime state artifacts");
    expect(modeOf(sealed)).toBe(0o400);
    expect(modeOf(looseSealed)).toBe(0o400);
    expect(modeOf(active)).toBe(0o600);
  });

  // #3531: segment manifests are private Activity Log metadata; an operator file beside them is not.
  it("narrows segment manifests like the other private stores and leaves foreign files", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const manifests = join(stateDir, "activity-log-manifests");
    mkdirSync(manifests, { mode: 0o700 });
    const segmentId = formatActivityLogSegmentId({
      startMs: Date.parse("2026-09-18T10:00:00.000Z"),
      pid: 4242,
      instanceId: "a1b2c3d4",
      index: 1,
    });
    const manifest = join(manifests, `manifest-${segmentId}.json`);
    const foreign = join(manifests, "operator-notes.txt");
    for (const path of [manifest, foreign]) writeFileSync(path, "{}\n", "utf8");
    chmodSync(manifest, 0o644);
    chmodSync(foreign, 0o644);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(modeOf(manifest)).toBe(0o600);
    expect(modeOf(foreign)).toBe(0o644);
  });

  it("tightens the sealed credential and Figma vaults", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const uiCredentials = join(defaultUiDataDir(stateDir), "credentials");
    mkdirSync(join(stateDir, "credentials"), { recursive: true });
    mkdirSync(uiCredentials, { recursive: true });
    mkdirSync(join(stateDir, "evidence", "figma"), { recursive: true });
    const providerVault = join(stateDir, "credentials", "provider-credentials.vault");
    const keyfile = join(stateDir, "credentials", "provider-credentials-vault.key");
    const figmaVault = join(stateDir, "evidence", "figma", "figma-token.vault");
    const figmaKeyfile = join(stateDir, "evidence", "figma", "figma-vault.key");
    const atlassianFiles = ATLASSIAN_CREDENTIAL_ARTIFACTS.map((artifact) =>
      join(uiCredentials, artifact),
    );
    const atlassianVault = atlassianFiles[0];
    const atlassianMetadataPath = atlassianFiles[2];
    if (atlassianVault === undefined || atlassianMetadataPath === undefined) {
      throw new Error("expected the pinned Atlassian credential artifact paths");
    }
    const vaultFiles = [providerVault, keyfile, figmaVault, figmaKeyfile, ...atlassianFiles];
    for (const p of vaultFiles) writeFileSync(p, "x", "utf8");
    writeFileSync(
      atlassianVault,
      JSON.stringify({ version: 1, entries: { [ATLASSIAN_AUTH_REF]: "kv1.placeholder" } }),
      "utf8",
    );
    writeFileSync(
      atlassianMetadataPath,
      JSON.stringify({
        version: 1,
        credentials: { [ATLASSIAN_AUTH_REF]: atlassianMetadata() },
      }),
      "utf8",
    );
    for (const p of vaultFiles) chmodSync(p, 0o644);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toMatch(/\[fixed\] Runtime state artifacts.*credential vault/);
    for (const p of vaultFiles) expect(modeOf(p)).toBe(0o600);
  });

  it("tightens exact producer temp files while leaving customer temp lookalikes untouched", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    mkdirSync(join(stateDir, "credentials"), { recursive: true });
    const ownedTemp = [
      join(stateDir, "evidence", "run-1.json.123e4567-e89b-12d3-a456-426614174000.tmp"),
      join(stateDir, "evidence", "qi", "run-1.qi.json.123e4567-e89b-12d3-a456-426614174000.tmp"),
      join(stateDir, "credentials", ".secret-vault.1234.deadbeefdeadbeef.tmp"),
    ];
    const customerTemp = [
      join(stateDir, "evidence", "manual export.json.123e4567-e89b-12d3-a456-426614174000.tmp"),
      join(
        stateDir,
        "evidence",
        "qi",
        "debug dump.qi.json.123e4567-e89b-12d3-a456-426614174000.tmp",
      ),
      join(stateDir, "credentials", ".secret-vault.abc.deadbeefdeadbeef.tmp"),
    ];
    for (const p of [...ownedTemp, ...customerTemp]) {
      writeFileSync(p, "x", "utf8");
      chmodSync(p, 0o644);
    }

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    for (const p of ownedTemp) expect(modeOf(p)).toBe(0o600);
    for (const p of customerTemp) expect(modeOf(p)).toBe(0o644);
  });

  it("reports loose artifacts in --dry-run without changing them and exits 1", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const evidence = join(stateDir, "evidence", "run-1.json");
    writeFileSync(evidence, "x", "utf8");
    chmodSync(evidence, 0o644);

    const c = makeIo();
    expect(await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[would-fix] Runtime state artifacts");
    expect(modeOf(evidence)).toBe(0o644);
  });

  it("does not modify a customer file that merely lives under .keiko", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const evidence = join(stateDir, "evidence", "run-1.json");
    const userFile = join(stateDir, "user-notes.txt");
    writeFileSync(evidence, "x", "utf8");
    writeFileSync(userFile, "x", "utf8");
    chmodSync(evidence, 0o644);
    chmodSync(userFile, 0o644);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(modeOf(evidence)).toBe(0o600);
    expect(modeOf(userFile)).toBe(0o644); // untouched
  });

  it("escapes control characters in the names it found", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const updates = join(root, ".keiko", "updates");
    mkdirSync(updates, { recursive: true, mode: 0o700 });
    chmodSync(updates, 0o700);
    const forged = join(updates, "a\u001b[2Kfixed.json");
    writeFileSync(forged, "{}");
    chmodSync(forged, 0o644);
    symlinkSync(forged, join(updates, "d\u001b[2Klink"));
    const c = makeIo();

    await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain(String.raw`a\x1b[2Kfixed.json`);
    expect(c.out()).toContain(String.raw`d\x1b[2Klink`);
    expect(c.out()).not.toContain("\u001b");
  });

  it("refuses a symlinked state root without chmodding the target tree", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const target = join(root, "outside-state");
    const stateDir = join(root, ".keiko");
    mkdirSync(target, { recursive: true });
    const outsideDb = join(target, "keiko-ui.db");
    writeFileSync(outsideDb, "x", "utf8");
    chmodSync(target, 0o755);
    chmodSync(outsideDb, 0o644);
    symlinkSync(target, stateDir, "dir");
    let sinkFactoryCalls = 0;
    const env: NodeJS.ProcessEnv = {
      [INSTALL_LAYOUT_OVERRIDES_ENV]: "ui-static-root",
      [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
    };

    const c = makeIo();
    expect(
      await runRepairCli([], c.io, env, {
        ...healthyDeps(root),
        securityLogSinkFactory: () => {
          sinkFactoryCalls += 1;
          return { write: (): void => undefined };
        },
      }),
    ).toBe(1);
    expect(c.out()).toContain("[action] State directory");
    expect(c.out()).toContain("refusing to inspect symlinked state directory");
    expect(sinkFactoryCalls).toBe(0);
    expect(existsSync(join(target, "logs"))).toBe(false);
    expect(modeOf(target)).toBe(0o755);
    expect(modeOf(outsideDb)).toBe(0o644);
  });

  it("refuses a non-directory state root without crashing", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    writeFileSync(join(root, ".keiko"), "not a directory", "utf8");

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] State directory");
    expect(c.out()).toContain("refusing to inspect non-directory state path");
  });

  it("does not chmod customer lookalikes in known state subdirectories", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    mkdirSync(join(stateDir, "credentials"), { recursive: true });
    mkdirSync(join(stateDir, "local-knowledge", "notes"), { recursive: true });
    const knownEvidence = join(stateDir, "evidence", "run-1.json");
    const customerEvidence = join(stateDir, "evidence", "manual export.json");
    const customerQi = join(stateDir, "evidence", "qi", "debug dump.json");
    const customerKey = join(stateDir, "credentials", "backup.key");
    const customerNamespace = join(stateDir, "local-knowledge", "notes");
    for (const p of [knownEvidence, customerEvidence, customerQi, customerKey]) {
      writeFileSync(p, "x", "utf8");
      chmodSync(p, 0o644);
    }
    chmodSync(customerNamespace, 0o755);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(modeOf(knownEvidence)).toBe(0o600);
    expect(modeOf(customerEvidence)).toBe(0o644);
    expect(modeOf(customerQi)).toBe(0o644);
    expect(modeOf(customerKey)).toBe(0o644);
    expect(modeOf(customerNamespace)).toBe(0o755);
  });

  it("flags a symlink occupying a Keiko-owned path as an action item and exits 1", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    writeFileSync(join(stateDir, "outside-target"), "x", "utf8");
    symlinkSync(join(stateDir, "outside-target"), join(stateDir, "keiko-ui.db"));

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Runtime state artifacts");
    expect(c.out()).toContain("symlink occupies a Keiko-owned path");
  });

  it("flags a hardlink occupying a Keiko-owned path without chmodding the outside file", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = seedStateDir(root);
    const outsideDb = join(root, "outside-db");
    writeFileSync(outsideDb, "x", "utf8");
    chmodSync(outsideDb, 0o644);
    linkSync(outsideDb, join(stateDir, "keiko-ui.db"));

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(1);
    expect(c.out()).toContain("[action] Runtime state artifacts");
    expect(c.out()).toContain("hardlink occupies a Keiko-owned path");
    expect(modeOf(outsideDb)).toBe(0o644);
  });

  it("reports owner-only artifacts as healthy", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o700);
    const uiDb = join(stateDir, "keiko-ui.db");
    writeFileSync(uiDb, "x", "utf8");
    chmodSync(uiDb, 0o600);

    const c = makeIo();
    expect(await runRepairCli([], c.io, {}, healthyDeps(root))).toBe(0);
    expect(c.out()).toContain("owner-only permissions");
  });

  it("reports an unreadable runtime-state artifact instead of throwing", async (ctx) => {
    // #KEIKO-0301 must-fail-before-fix: the repair pipeline had no error containment,
    // so an EACCES / ENOENT from any filesystem call (statSync inside tightenNodes,
    // readdirSync inside walkOwnedDir, lstatSync inside classifyEntry) crashed the
    // command it exists to rescue. After the fix, runRepairCli wraps the pipeline in
    // a try/catch mirroring uninstall.ts, and reports the failure class as an
    // `[action]` line without throwing.
    //
    // Model the failure by chmodding a Keiko-owned subdirectory (memory/) to 0o000.
    // checkStateDirPerms tightens the top-level state dir first, then scanRuntimeState
    // walks into memory/ where readdirSync throws EACCES. Skip when running as root
    // because chmod does not restrict root.
    if (process.platform === "win32") ctx.skip();
    if (typeof process.getuid === "function" && process.getuid() === 0) ctx.skip();
    const root = makeRoot();
    seedInstalledLayout(root);
    const stateDir = join(root, ".keiko");
    mkdirSync(join(stateDir, "memory"), { recursive: true });
    chmodSync(stateDir, 0o700);
    // Seed a Keiko-owned file inside memory/ so scanRuntimeState treats the subtree
    // as owned, then chmod the parent to 0o000 to force readdirSync to throw EACCES.
    writeFileSync(join(stateDir, "memory", "keiko-memory.db"), "x", "utf8");
    chmodSync(join(stateDir, "memory"), 0o000);
    try {
      const c = makeIo();
      // Must NOT throw (pre-fix would have thrown EACCES out of walkOwnedDir):
      await expect(runRepairCli([], c.io, {}, healthyDeps(root))).resolves.toBeTypeOf("number");
      const c2 = makeIo();
      const code = await runRepairCli([], c2.io, {}, healthyDeps(root));
      // Repair reports an [action] line naming the affected check and exits 1.
      expect(code).toBe(1);
      expect(c2.out()).toContain("[action] Runtime state artifacts");
    } finally {
      chmodSync(join(stateDir, "memory"), 0o700);
    }
  });
});

describe("runRepairCli — a recorded setup failure", () => {
  it("prints its reason without control characters", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    writeFailedRegistration(
      "linux-x64",
      join(root, ".keiko"),
      new Date("2026-01-01T00:00:00.000Z"),
      "download",
    );
    // A writer stores a reason code; the reader accepts any text a person or program put there.
    const file = join(root, ".keiko", "portable-install-state.json");
    const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, failureReason: "broken\u001b[2Jreason" }));

    const c = makeIo();
    await runRepairCli(["--dry-run"], c.io, {}, healthyDeps(root));

    expect(c.out()).toContain("previous portable setup failed (broken");
    expect(c.out()).not.toContain("\u001b");
  });
});

describe("runRepairCli — the key of a kept memory database", () => {
  it.skipIf(process.platform === "win32")("narrows it", async () => {
    const root = makeRoot();
    seedInstalledLayout(root);
    const memory = join(root, ".keiko", "memory");
    mkdirSync(memory, { recursive: true, mode: 0o700 });
    symlinkSync(join(root, "elsewhere.db"), join(memory, "keiko-memory.db"));
    const key = join(memory, "vault.key");
    writeFileSync(key, Buffer.alloc(32).toString("base64"));
    chmodSync(key, 0o644);

    await runRepairCli([], makeIo().io, {}, healthyDeps(root));

    expect(statSync(key).mode & 0o777).toBe(0o600);
  });
});
