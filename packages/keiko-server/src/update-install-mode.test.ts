import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityLogLossCounters,
  resetActivityLogLossCountersForTests,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { CommandDeniedError, DEFAULT_SANDBOX_POLICY, runCommand } from "@oscharko-dev/keiko-tools";
import { portablePackageLayout } from "./update-portable-windows-generation.js";
import {
  UPDATE_COMMAND_RULES,
  buildUpdateCommand,
  detectUpdateInstallMode,
  productionUpdateFacts,
  type UpdateRuntimeFacts,
} from "./update-install-mode.js";

// The Windows local-volume check, replaceable per test: by default the real one runs.
const volumeCheck = vi.hoisted(() => ({
  override: undefined as undefined | ((kind: "enforcing" | "passive-read", path: string) => void),
}));
vi.mock("@oscharko-dev/keiko-security/windows-local-volume", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-local-volume")>();
  return {
    ...actual,
    assertWindowsLocalVolume: (
      ...args: Parameters<typeof actual.assertWindowsLocalVolume>
    ): void => {
      if (volumeCheck.override === undefined) actual.assertWindowsLocalVolume(...args);
      else volumeCheck.override("enforcing", args[0]);
    },
    assertWindowsLocalVolumeForPassiveRead: (
      ...args: Parameters<typeof actual.assertWindowsLocalVolumeForPassiveRead>
    ): void => {
      if (volumeCheck.override === undefined)
        actual.assertWindowsLocalVolumeForPassiveRead(...args);
      else volumeCheck.override("passive-read", args[0]);
    },
  };
});

const ROOT = "/usr/local/lib/node_modules/@oscharko-dev/keiko";
const YARN_ROOT = "/Users/alice/.config/yarn/global/node_modules/@oscharko-dev/keiko";
const WINDOWS_NPM_ROOT =
  "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@oscharko-dev\\keiko";
const PORTABLE_ROOT = "/Users/alice/Applications/Keiko.app/Contents/Resources/app";
const PORTABLE_STATE_DIR = "/Users/alice/.keiko";

type TestDetectorFs = NonNullable<Parameters<typeof productionUpdateFacts>[1]> & {
  readonly fileStatSync: (path: string) => {
    readonly ctimeMs: number;
    readonly dev: number;
    readonly ino: number;
    readonly isFile: () => boolean;
    readonly isSymbolicLink: () => boolean;
    readonly mtimeMs: number;
    readonly nlink: number;
    readonly size: number;
  };
  readonly readFileBytesSync: (path: string) => Uint8Array;
};

function fakeDetectorFs(manifestPath: string): Parameters<typeof productionUpdateFacts>[1] {
  return {
    existsSync: (path: string): boolean => path === manifestPath,
    readFileSync: (): string => JSON.stringify({ name: "@oscharko-dev/keiko" }),
    realpathSync: (path: string): string => path,
    lstatSync: () => ({ isSymbolicLink: () => false }),
  };
}

function fakeFiles(
  files: Readonly<Record<string, string>>,
  symlinks: readonly string[] = [],
): TestDetectorFs {
  const symlinkSet = new Set(symlinks);
  return {
    existsSync: (path: string): boolean =>
      Object.prototype.hasOwnProperty.call(files, path) || symlinkSet.has(path),
    readFileSync: (path: string): string => files[path] ?? "",
    readFileBytesSync: (path: string): Uint8Array => Buffer.from(files[path] ?? ""),
    fileStatSync: (path: string) => ({
      ctimeMs: 0,
      dev: 1,
      ino: 1,
      isFile: () => Object.prototype.hasOwnProperty.call(files, path),
      isSymbolicLink: () => false,
      mtimeMs: 0,
      nlink: 1,
      size: Buffer.byteLength(files[path] ?? ""),
    }),
    realpathSync: (path: string): string => path,
    lstatSync: (path: string) => ({ isSymbolicLink: () => symlinkSet.has(path) }),
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function windowsGenerationFiles(
  overrides: {
    readonly registration?: ((value: Record<string, unknown>) => void) | undefined;
    readonly setup?: ((value: Record<string, unknown>) => void) | undefined;
  } = {},
): ReturnType<typeof fakeFiles> {
  const treeSha256 = "a".repeat(64);
  const launcher = "bounded signed launcher fixture";
  const launcherSha256 = sha256(launcher);
  const binding = {
    schemaVersion: 1,
    resourceRoot: `.portable/generations/${treeSha256}`,
    treeHashSchema: "KHT1",
    treeSha256,
    launcherPath: "Keiko.exe",
    launcherSha256,
  };
  const installRoot = "/Users/alice/Applications/Keiko";
  const packageRoot = `${installRoot}/${binding.resourceRoot}/app`;
  const setup: Record<string, unknown> = {
    schemaVersion: 2,
    platformTarget: "windows-x64",
    packageName: "@oscharko-dev/keiko",
    packageVersion: "0.2.14",
    stable: true,
    primaryLauncher: "Keiko.exe",
    bootstrapUpdateEligible: false,
    runtime: { nodePlatform: "win32", nodeArchitecture: "x64" },
    windowsGeneration: binding,
  };
  overrides.setup?.(setup);
  const setupBytes = `${JSON.stringify(setup, null, 2)}\n`;
  const registration: Record<string, unknown> = {
    schemaVersion: 2,
    status: "managed",
    updateEligible: true,
    platformTarget: "windows-x64",
    packageVersion: "0.2.14",
    stable: true,
    managedRootLocator: { kind: "default" },
    setupManifestSha256: sha256(setupBytes),
    installRootIdentitySha256: sha256(installRoot),
    launcherIdentitySha256: launcherSha256,
    windowsGeneration: binding,
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
  overrides.registration?.(registration);
  return fakeFiles({
    [`${packageRoot}/package.json`]: JSON.stringify({
      name: "@oscharko-dev/keiko",
      version: "0.2.14",
    }),
    [`${installRoot}/.portable/setup-manifest.json`]: setupBytes,
    [`${installRoot}/Keiko.exe`]: launcher,
    [`${PORTABLE_STATE_DIR}/portable-install-state.json`]: JSON.stringify(registration),
  });
}

function facts(overrides: Partial<UpdateRuntimeFacts> = {}): UpdateRuntimeFacts {
  return {
    packageRoot: ROOT,
    packageName: "@oscharko-dev/keiko",
    packageManagerHint: "npm",
    installScope: "global",
    ...overrides,
  };
}

function portableManifest(
  platformTarget: "windows-x64" | "macos-arm64" | "macos-x64" = "macos-arm64",
): string {
  return JSON.stringify({
    schemaVersion: 1,
    platformTarget,
    packageName: "@oscharko-dev/keiko",
    packageVersion: "0.2.14",
    stable: true,
  });
}

const MAC_LAUNCHER = "synthetic macOS managed launcher";

function managedRegistration(
  overrides: Record<string, unknown> = {},
  packageRoot = PORTABLE_ROOT,
): string {
  const layout = portablePackageLayout("macos-arm64", packageRoot);
  if (layout === undefined) throw new TypeError("Expected macOS fixture layout");
  return JSON.stringify({
    schemaVersion: 1,
    status: "managed",
    updateEligible: true,
    platformTarget: "macos-arm64",
    packageVersion: "0.2.14",
    stable: true,
    managedRootLocator: { kind: "default" },
    setupManifestSha256: sha256(portableManifest()),
    installRootIdentitySha256: sha256(layout.installRoot),
    launcherIdentitySha256: sha256(MAC_LAUNCHER),
    updatedAt: "2026-07-06T00:00:00.000Z",
    ...overrides,
  });
}

function portableFiles(
  packageRoot: string = PORTABLE_ROOT,
  registration: string | false = managedRegistration({}, packageRoot),
): ReturnType<typeof fakeFiles> {
  const layout = portablePackageLayout("macos-arm64", packageRoot);
  if (layout === undefined) throw new TypeError("Expected macOS fixture layout");
  const files: Record<string, string> = {
    [join(packageRoot, "package.json")]: JSON.stringify({
      name: "@oscharko-dev/keiko",
      version: "0.2.14",
    }),
    [layout.rootLauncherPath]: MAC_LAUNCHER,
    [join(dirname(packageRoot), ".portable", "setup-manifest.json")]: portableManifest(),
  };
  if (registration !== false) {
    files[join(PORTABLE_STATE_DIR, "portable-install-state.json")] = registration;
  }
  return fakeFiles(files);
}

describe("detectUpdateInstallMode", () => {
  it("supports deterministic global npm and Yarn installs", () => {
    const npmMode = detectUpdateInstallMode(facts());
    const yarnMode = detectUpdateInstallMode(facts({ packageManagerHint: "yarn" }));

    expect(npmMode.packageManager).toBe("npm");
    expect(npmMode.installKind).toBe("package-manager");
    expect(npmMode.recommendedAction).toBe("package-manager-maintenance");
    expect(yarnMode.packageManager).toBe("yarn");
  });

  it("refuses transient, checkout, linked, launcher-drift, and local installs", () => {
    expect(detectUpdateInstallMode(facts({ transientRunner: true })).reason).toBe(
      "transient-runner",
    );
    expect(detectUpdateInstallMode(facts({ localCheckout: true })).reason).toBe("local-checkout");
    expect(detectUpdateInstallMode(facts({ linkedPackage: true })).reason).toBe("linked-package");
    expect(detectUpdateInstallMode(facts({ launcherDrift: true })).reason).toBe("launcher-drift");
    expect(detectUpdateInstallMode(facts({ installScope: "local" })).reason).toBe("local-install");
  });

  it.each([
    "relative/lib/node_modules/@oscharko-dev/keiko",
    "/Users/alice/npm/node_modules/@oscharko-dev/keiko",
    "/Users/${HOME}/lib/node_modules/@oscharko-dev/keiko",
    "/Users/alice /lib/node_modules/@oscharko-dev/keiko",
    `${ROOT}/node_modules/@oscharko-dev/keiko`,
    `${WINDOWS_NPM_ROOT}\\node_modules\\@oscharko-dev\\keiko`,
    `${ROOT}-copy`,
  ])("refuses an npm update without an exact global target at %s", (packageRoot) => {
    expect(detectUpdateInstallMode(facts({ packageRoot }))).toMatchObject({
      status: "unsupported",
      reason: "unknown-path",
    });
  });

  it("fails closed when the package manager is ambiguous", () => {
    expect(detectUpdateInstallMode(facts({ packageManagerHint: undefined })).reason).toBe(
      "package-manager-ambiguous",
    );
  });

  it("infers npm from an env-free published global bin path", () => {
    const runtimeFacts = productionUpdateFacts(
      { KEIKO_CLI_BIN_PATH: `${ROOT}/dist/cli/index.js` },
      fakeDetectorFs(`${ROOT}/package.json`),
    );

    expect(runtimeFacts.packageManagerHint).toBe("npm");
    expect(detectUpdateInstallMode(runtimeFacts, {}).packageManager).toBe("npm");
  });

  it("infers npm from an env-free Windows global bin path", () => {
    const runtimeFacts = productionUpdateFacts(
      { KEIKO_CLI_BIN_PATH: `${WINDOWS_NPM_ROOT}\\dist\\cli\\index.js` },
      fakeDetectorFs(`${WINDOWS_NPM_ROOT}\\package.json`),
    );

    expect(runtimeFacts.packageRoot).toBe(WINDOWS_NPM_ROOT);
    expect(runtimeFacts.packageManagerHint).toBe("npm");
    expect(runtimeFacts.installScope).toBeUndefined();
    expect(detectUpdateInstallMode(runtimeFacts, {}).packageManager).toBe("npm");
  });

  it("recognizes the running global npm install on a redirected Windows profile", () => {
    const root = String.raw`\\profiles\staff\p\Roaming\npm\node_modules\@oscharko-dev\keiko`;
    const fs = fakeDetectorFs(`${root}\\package.json`);
    const runtimeFacts = productionUpdateFacts(
      { KEIKO_CLI_BIN_PATH: `${root}\\dist\\cli\\index.js` },
      fs,
    );
    expect(detectUpdateInstallMode(runtimeFacts, {}, fs)).toMatchObject({
      status: "supported",
      packageManager: "npm",
      installRoot: root,
    });
  });

  // A Node version manager or a company folder: npm's prefix is any folder on Windows.
  it("recognizes a global npm folder that is not npm's default on Windows", () => {
    const root = String.raw`D:\Tools\node\node_modules\@oscharko-dev\keiko`;
    const env = { KEIKO_CLI_BIN_PATH: `${root}\\dist\\cli\\index.js` };
    const fsWith = (
      ...files: readonly string[]
    ): NonNullable<Parameters<typeof productionUpdateFacts>[1]> => {
      const manifest = fakeDetectorFs(`${root}\\package.json`);
      if (manifest === undefined) throw new Error("no detector file system");
      return {
        ...manifest,
        existsSync: (path) => files.includes(path) || manifest.existsSync(path),
      };
    };
    const command = String.raw`D:\Tools\node\keiko.cmd`;

    const global = fsWith(command);
    const runtimeFacts = productionUpdateFacts(env, global);
    expect(runtimeFacts.packageManagerHint).toBe("npm");
    expect(detectUpdateInstallMode(runtimeFacts, {}, global)).toMatchObject({
      status: "supported",
      packageManager: "npm",
      installRoot: root,
    });

    // A project's own dependency has no command file there, or a manifest beside it.
    for (const local of [fsWith(), fsWith(command, String.raw`D:\Tools\node\package.json`)])
      expect(detectUpdateInstallMode(productionUpdateFacts(env, local), {}, local).status).toBe(
        "unsupported",
      );
  });

  it.each([
    String.raw`\\?\C:\profiles\npm`,
    String.raw`\\.\pipe\npm`,
    String.raw`\\profiles\staff\..\npm`,
    String.raw`\\profiles\staff\node_modules\npm`,
  ])("refuses a noncanonical global target at %s", (prefix) => {
    const packageRoot = `${prefix}\\node_modules\\@oscharko-dev\\keiko`;
    expect(detectUpdateInstallMode(facts({ packageRoot }), {}, fakeFiles({}))).toMatchObject({
      status: "unsupported",
      reason: "unknown-path",
    });
  });

  it("infers Yarn from an env-free Yarn global bin path", () => {
    const runtimeFacts = productionUpdateFacts(
      { KEIKO_CLI_BIN_PATH: `${YARN_ROOT}/dist/cli/index.js` },
      fakeDetectorFs(`${YARN_ROOT}/package.json`),
    );

    expect(runtimeFacts.packageManagerHint).toBe("yarn");
    expect(detectUpdateInstallMode(runtimeFacts, {}).packageManager).toBe("yarn");
  });

  it("attests portable-managed installs from managed install records", () => {
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot: PORTABLE_ROOT,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      portableFiles(),
    );

    expect(mode.status).toBe("supported");
    expect(mode.installKind).toBe("portable-managed");
    expect(mode.packageManager).toBeUndefined();
    expect(mode.recommendedAction).toBe("portable-managed-update");
    expect(mode.portable).toMatchObject({
      status: "managed",
      target: "macos-arm64",
      updateEligible: true,
      packageVersion: "0.2.14",
      managedRootKind: "default",
    });
  });

  it("attests a Windows managed generation only when setup, registration, launcher, and package agree", () => {
    const treeSha256 = "a".repeat(64);
    const packageRoot = `/Users/alice/Applications/Keiko/.portable/generations/${treeSha256}/app`;
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      windowsGenerationFiles(),
    );

    expect(mode).toMatchObject({
      status: "supported",
      installKind: "portable-managed",
      portable: {
        status: "managed",
        target: "windows-x64",
        updateEligible: true,
        packageVersion: "0.2.14",
      },
    });
  });

  it("refuses an oversized Windows launcher before reading its bytes", () => {
    const treeSha256 = "a".repeat(64);
    const installRoot = "/Users/alice/Applications/Keiko";
    const packageRoot = `${installRoot}/.portable/generations/${treeSha256}/app`;
    const base = windowsGenerationFiles();
    const launcherPath = `${installRoot}/Keiko.exe`;
    const readFileBytesSync = vi.fn(base.readFileBytesSync);
    const detectorFs: TestDetectorFs = {
      ...base,
      readFileBytesSync,
      fileStatSync: (path) =>
        path === launcherPath
          ? {
              ctimeMs: 0,
              dev: 1,
              ino: 1,
              isFile: () => true,
              isSymbolicLink: () => false,
              mtimeMs: 0,
              nlink: 1,
              size: 64 * 1024 * 1024 + 1,
            }
          : base.fileStatSync(path),
    };

    expect(() =>
      detectUpdateInstallMode(
        facts({
          packageRoot,
          packageManagerHint: undefined,
          installScope: "local",
          portableStateDir: PORTABLE_STATE_DIR,
        }),
        {},
        detectorFs,
      ),
    ).toThrow("portable identity file is unsafe or oversized");
    expect(readFileBytesSync.mock.calls.some(([path]) => path === launcherPath)).toBe(false);
  });

  it.each(["ctime", "hardlink"] as const)(
    "refuses a Windows launcher whose %s identity changes during hashing",
    (scenario) => {
      const treeSha256 = "a".repeat(64);
      const installRoot = "/Users/alice/Applications/Keiko";
      const packageRoot = `${installRoot}/.portable/generations/${treeSha256}/app`;
      const launcherPath = `${installRoot}/Keiko.exe`;
      const base = windowsGenerationFiles();
      let launcherStats = 0;
      const detectorFs: TestDetectorFs = {
        ...base,
        fileStatSync: (path) => {
          const stat = base.fileStatSync(path);
          if (path !== launcherPath) return stat;
          launcherStats += 1;
          return {
            ...stat,
            ...(scenario === "ctime" ? { ctimeMs: launcherStats } : {}),
            ...(scenario === "hardlink" && launcherStats === 2 ? { nlink: 2 } : {}),
          };
        },
      };

      expect(() =>
        detectUpdateInstallMode(
          facts({
            packageRoot,
            packageManagerHint: undefined,
            installScope: "local",
            portableStateDir: PORTABLE_STATE_DIR,
          }),
          {},
          detectorFs,
        ),
      ).toThrow("portable identity file changed while it was read");
      expect(launcherStats).toBe(2);
    },
  );

  it.each([
    { updateEligible: false, digestMismatch: undefined },
    { updateEligible: true, digestMismatch: undefined },
    { updateEligible: true, digestMismatch: "setupManifestSha256" },
    { updateEligible: true, digestMismatch: "installRootIdentitySha256" },
    { updateEligible: true, digestMismatch: "launcherIdentitySha256" },
  ])(
    "recognizes only a disk-bound managed Windows schema 1 receipt (#4400): $updateEligible $digestMismatch",
    ({ updateEligible, digestMismatch }) => {
      const installRoot = "/Users/alice/Applications/Keiko";
      const packageRoot = `${installRoot}/app`;
      const layout = portablePackageLayout("windows-x64", packageRoot);
      if (layout === undefined) throw new TypeError("Expected Windows fixture layout");
      const manifest = portableManifest("windows-x64");
      const launcher = "synthetic Windows managed launcher";
      const detectorFs = fakeFiles({
        [`${installRoot}/.portable/setup-manifest.json`]: manifest,
        [layout.rootLauncherPath]: launcher,
        [`${PORTABLE_STATE_DIR}/portable-install-state.json`]: managedRegistration({
          platformTarget: "windows-x64",
          updateEligible,
          setupManifestSha256: sha256(manifest),
          installRootIdentitySha256: sha256(installRoot),
          launcherIdentitySha256: sha256(launcher),
          ...(digestMismatch === undefined ? {} : { [digestMismatch]: "a".repeat(64) }),
        }),
      });
      const mode = detectUpdateInstallMode(
        facts({
          packageRoot,
          packageManagerHint: undefined,
          installScope: "local",
          portableStateDir: PORTABLE_STATE_DIR,
        }),
        {},
        detectorFs,
      );

      if (digestMismatch !== undefined) {
        expect(mode).toMatchObject({
          status: "unsupported",
          reason: "portable-registration-invalid",
          portable: { status: "bootstrap", target: "windows-x64", updateEligible: false },
        });
        return;
      }
      expect(mode).toMatchObject({
        status: "unsupported",
        installKind: "portable-managed",
        reason: "portable-update-unavailable",
        recommendedAction: "manual-download",
        portable: { status: "managed", target: "windows-x64", updateEligible: false },
      });
      expect(mode.manualInstructions).not.toMatch(/run.*setup/iu);
      expect(mode.manualInstructions).toContain("release instructions");
    },
  );

  it.each([
    [
      "registration generation",
      windowsGenerationFiles({
        registration: (value) => {
          value.windowsGeneration = {
            ...(value.windowsGeneration as Record<string, unknown>),
            launcherSha256: "c".repeat(64),
          };
        },
      }),
    ],
    [
      "setup generation",
      windowsGenerationFiles({
        setup: (value) => {
          value.windowsGeneration = {
            ...(value.windowsGeneration as Record<string, unknown>),
            launcherSha256: "c".repeat(64),
          };
        },
      }),
    ],
    [
      "launcher digest",
      windowsGenerationFiles({
        registration: (value) => {
          value.launcherIdentitySha256 = "d".repeat(64);
        },
      }),
    ],
    [
      "root identity",
      windowsGenerationFiles({
        registration: (value) => {
          value.installRootIdentitySha256 = "e".repeat(64);
        },
      }),
    ],
  ])("refuses Windows managed eligibility when %s is rebound", (_name, detectorFs) => {
    const treeSha256 = "a".repeat(64);
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot: `/Users/alice/Applications/Keiko/.portable/generations/${treeSha256}/app`,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      detectorFs,
    );

    expect(mode.status).toBe("unsupported");
    expect(mode.reason).toBe("portable-registration-invalid");
  });

  it("treats unmanaged portable ZIP roots as bootstrap-only", () => {
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot: PORTABLE_ROOT,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      portableFiles(PORTABLE_ROOT, false),
    );

    expect(mode.status).toBe("unsupported");
    expect(mode.reason).toBe("portable-bootstrap");
    expect(mode.installKind).toBe("portable-bootstrap");
    expect(mode.recommendedAction).toBe("portable-bootstrap-setup");
    expect(mode.portable?.updateEligible).toBe(false);
  });

  it("does not mark system-managed portable installs as self-update eligible", () => {
    const packageRoot = "/Applications/Other.app/Contents/Resources/app";
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      portableFiles(packageRoot),
    );

    expect(mode.status).toBe("unsupported");
    expect(mode.reason).toBe("portable-it-managed");
    expect(mode.portable).toMatchObject({
      status: "it-managed",
      updateEligible: false,
    });
  });

  it("fails closed when a portable record does not match the running portable manifest", () => {
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot: PORTABLE_ROOT,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      portableFiles(PORTABLE_ROOT, managedRegistration({ packageVersion: "0.2.13" })),
    );

    expect(mode.status).toBe("unsupported");
    expect(mode.reason).toBe("portable-registration-invalid");
    expect(mode.recommendedAction).toBe("manual-download");
  });

  // A standalone folder package runs in place and declares who manages it (ADR-0121 D9). Without
  // that declaration the same payload is an unmanaged ZIP root (the bootstrap test above) and the
  // app sends its user to the managed setup the organization chose not to perform.
  describe("a payload that declares organization management", () => {
    function declaredMode(
      registration: string | false,
      management: "organization-managed" | "machine-managed" = "organization-managed",
    ): ReturnType<typeof detectUpdateInstallMode> {
      return detectUpdateInstallMode(
        facts({
          packageRoot: PORTABLE_ROOT,
          packageManagerHint: undefined,
          installScope: "local",
          portableStateDir: PORTABLE_STATE_DIR,
          portableManagement: management,
        }),
        {},
        portableFiles(PORTABLE_ROOT, registration),
      );
    }

    it.each(["organization-managed", "machine-managed"] as const)(
      "is %s without a registration, never asked to run the portable setup",
      (management) => {
        const mode = declaredMode(false, management);

        expect(mode).toMatchObject({
          status: "unsupported",
          reason: "portable-it-managed",
          installKind: "portable-it-managed",
          recommendedAction: "manual-download",
          portable: {
            status: "it-managed",
            updateEligible: false,
            target: "macos-arm64",
            packageVersion: "0.2.14",
          },
        });
        expect(mode.manualInstructions).not.toContain("setup");
      },
    );

    it("is not judged by a registration another install left in the state directory", () => {
      // The managed install of an earlier version wrote this record: without the declaration it is
      // `portable-registration-invalid` ("download the latest Keiko package").
      const mode = declaredMode(managedRegistration({ packageVersion: "0.2.13" }));

      expect(mode.reason).toBe("portable-it-managed");
      expect(mode.portable).toMatchObject({ status: "it-managed", packageVersion: "0.2.14" });
    });

    it("is not sent back to a setup that failed for another install", () => {
      const mode = declaredMode(managedRegistration({ status: "setup-failed" }));

      expect(mode.reason).toBe("portable-it-managed");
    });

    it("stays ineligible when its registration matches: a declaration never grants an update", () => {
      const mode = declaredMode(managedRegistration());

      expect(mode.status).toBe("unsupported");
      expect(mode.portable?.updateEligible).toBe(false);
    });

    it("leaves a user-local declaration on the ordinary path", () => {
      const mode = detectUpdateInstallMode(
        facts({
          packageRoot: PORTABLE_ROOT,
          packageManagerHint: undefined,
          installScope: "local",
          portableStateDir: PORTABLE_STATE_DIR,
          portableManagement: "user-local",
        }),
        {},
        portableFiles(PORTABLE_ROOT, false),
      );

      expect(mode.reason).toBe("portable-bootstrap");
    });
  });

  describe("the management declaration of the environment", () => {
    function declared(value: string | undefined): UpdateRuntimeFacts["portableManagement"] {
      return productionUpdateFacts(
        {
          KEIKO_CLI_BIN_PATH: `${PORTABLE_ROOT}/dist/cli/index.js`,
          ...(value === undefined ? {} : { KEIKO_PORTABLE_MANAGEMENT: value }),
        },
        portableFiles(),
      ).portableManagement;
    }

    it("is absent when nothing is declared", () => {
      expect(declared(undefined)).toBeUndefined();
      expect(declared("")).toBeUndefined();
    });

    it.each(["user-local", "organization-managed", "machine-managed"] as const)(
      "reads %s",
      (value) => {
        expect(declared(value)).toBe(value);
      },
    );

    it.each(["Organization-Managed", "it", "1", " organization-managed"])(
      "fails closed to organization-managed for the unreadable value %j",
      (value) => {
        expect(declared(value)).toBe("organization-managed");
      },
    );

    it("turns an in-place payload into an install managed outside the app", () => {
      const env = {
        KEIKO_CLI_BIN_PATH: `${PORTABLE_ROOT}/dist/cli/index.js`,
        KEIKO_STATE_DIR: PORTABLE_STATE_DIR,
        KEIKO_PORTABLE_MANAGEMENT: "organization-managed",
      };
      const files = portableFiles(PORTABLE_ROOT, false);

      expect(
        detectUpdateInstallMode(productionUpdateFacts(env, files), env, files).installKind,
      ).toBe("portable-it-managed");
    });
  });

  it("includes portable state directory facts in production detection", () => {
    const runtimeFacts = productionUpdateFacts(
      {
        KEIKO_CLI_BIN_PATH: `${PORTABLE_ROOT}/dist/cli/index.js`,
        KEIKO_STATE_DIR: PORTABLE_STATE_DIR,
      },
      portableFiles(),
    );

    expect(runtimeFacts.portableStateDir).toBe(PORTABLE_STATE_DIR);
    expect(detectUpdateInstallMode(runtimeFacts, {}, portableFiles()).installKind).toBe(
      "portable-managed",
    );
  });
});

describe("update command policy", () => {
  it("builds exact npm and Yarn argv without shell strings", () => {
    expect(buildUpdateCommand("npm", "0.2.12")).toMatchObject({
      executable: "npm",
      args: ["install", "--global", "--ignore-scripts", "@oscharko-dev/keiko@0.2.12"],
    });
    expect(buildUpdateCommand("yarn", "0.2.12")).toMatchObject({
      executable: "yarn",
      args: ["global", "add", "--ignore-scripts", "@oscharko-dev/keiko@0.2.12"],
    });
  });

  it("denies package-manager flags outside the update argv", async () => {
    await expect(
      runCommand(
        {
          command: "npm",
          args: ["--prefix", "/tmp/evil", "install", "@oscharko-dev/keiko@0.2.12"],
          cwd: undefined,
          timeoutMs: 1_000,
          signal: new AbortController().signal,
        },
        {
          workspace: {
            root: process.cwd(),
            selectedRoot: process.cwd(),
            name: undefined,
            version: undefined,
            testFramework: "unknown",
            sourceDirs: [],
            testDirs: [],
            languages: [],
            ignoreLines: [],
          },
          policy: DEFAULT_SANDBOX_POLICY,
          commandRules: UPDATE_COMMAND_RULES,
          spawn: () => {
            throw new Error("spawn should not run");
          },
          processEnv: { PATH: process.env.PATH },
          now: Date.now,
        },
      ),
    ).rejects.toBeInstanceOf(CommandDeniedError);
  });
});

const LINUX_PORTABLE_ROOT = "/home/alice/.local/opt/Keiko";
const LINUX_PORTABLE_STATE = "/home/alice/.keiko";
function fixtureIdentity(variant: string, kind: string, value: string): string {
  return variant === `foreign-${kind}` ? "a".repeat(64) : sha256(value);
}
function linuxPortableFiles(
  variant = "valid",
  installRoot = LINUX_PORTABLE_ROOT,
  resolvedRoot = installRoot,
): ReturnType<typeof fakeFiles> {
  const launcher = "synthetic Linux launcher identity";
  const setup = {
    schemaVersion: 1,
    platformTarget: "linux-x64",
    packageName: "@oscharko-dev/keiko",
    packageVersion: "1.2.3",
    stable: true,
    primaryLauncher: "Keiko",
    bootstrapUpdateEligible: false,
    runtime: { nodePlatform: "linux", nodeArchitecture: "x64" },
  };
  const setupBytes = `${JSON.stringify(setup, null, 2)}\n`;
  const registration = {
    schemaVersion: 1,
    status: "managed",
    updateEligible: true,
    platformTarget: "linux-x64",
    packageVersion: variant === "foreign-version" ? "1.2.2" : "1.2.3",
    stable: true,
    managedRootLocator: { kind: "default" },
    setupManifestSha256: fixtureIdentity(variant, "setup", setupBytes),
    installRootIdentitySha256: fixtureIdentity(variant, "root", resolvedRoot),
    launcherIdentitySha256: fixtureIdentity(variant, "launcher", launcher),
    updatedAt: "2026-10-18T00:00:00.000Z",
    ...(variant === "foreign-generation" ? { windowsGeneration: { schemaVersion: 1 } } : {}),
  };
  const files: Record<string, string> = {
    [`${installRoot}/app/package.json`]: JSON.stringify({
      name: "@oscharko-dev/keiko",
      version: variant === "foreign-package" ? "1.2.2" : "1.2.3",
    }),
    [`${installRoot}/.portable/setup-manifest.json`]: setupBytes,
    [`${installRoot}/Keiko`]: launcher,
  };
  if (variant !== "bootstrap")
    files[`${LINUX_PORTABLE_STATE}/portable-install-state.json`] = JSON.stringify(registration);
  return fakeFiles(
    files,
    variant === "linked-registration"
      ? [`${LINUX_PORTABLE_STATE}/portable-install-state.json`]
      : [],
  );
}
function linuxPortableMode(
  variant = "valid",
  installRoot = LINUX_PORTABLE_ROOT,
  resolvedRoot = installRoot,
): ReturnType<typeof detectUpdateInstallMode> {
  return detectUpdateInstallMode(
    facts({
      packageRoot: `${installRoot}/app`,
      packageManagerHint: undefined,
      installScope: "local",
      portableStateDir: LINUX_PORTABLE_STATE,
      ...(variant === "organization"
        ? { portableManagement: "organization-managed" as const }
        : {}),
    }),
    {},
    {
      ...linuxPortableFiles(variant, installRoot, resolvedRoot),
      realpathSync: (path: string): string => (path === installRoot ? resolvedRoot : path),
    },
  );
}

it("tells a registered Linux install that Linux is no longer published (#4851)", () => {
  const mode = linuxPortableMode();
  expect(mode).toMatchObject({
    status: "unsupported",
    installKind: "portable-managed",
    reason: "portable-target-unpublished",
    recommendedAction: "manual-download",
    portable: {
      target: "linux-x64",
      status: "managed",
      updateEligible: true,
      packageVersion: "1.2.3",
    },
  });
  expect(mode.manualInstructions).toContain("no longer published for Linux");
  expect(mode.manualInstructions).toContain("npm install -g @oscharko-dev/keiko");
  expect(linuxPortableMode().packageManager).toBeUndefined();
});
it("recognizes a Linux bootstrap without offering package-manager installation", () => {
  expect(linuxPortableMode("bootstrap")).toMatchObject({
    status: "unsupported",
    installKind: "portable-bootstrap",
    reason: "portable-bootstrap",
    portable: { target: "linux-x64", updateEligible: false },
  });
  expect(linuxPortableMode("bootstrap").packageManager).toBeUndefined();
});
it.each(["foreign-version", "foreign-generation", "linked-registration", "organization"] as const)(
  "Linux eligibility remains denied for %s",
  (variant) => {
    const mode = linuxPortableMode(variant);
    expect(mode.status).toBe("unsupported");
    expect(mode.portable?.updateEligible).not.toBe(true);
  },
);

it.each(["/usr/local/Keiko", "/etc/Keiko"] as const)(
  "Linux detection does not promote protected system root %s",
  (root) => {
    const mode = linuxPortableMode("valid", root);
    expect(mode.status).toBe("unsupported");
    expect(mode.portable?.updateEligible).not.toBe(true);
  },
);

function registeredMacMode(
  installRoot: string,
  variant = "valid",
  resolvedRoot = installRoot,
): ReturnType<typeof detectUpdateInstallMode> {
  const packageRoot = `${installRoot}/Contents/Resources/app`;
  const launcher = "synthetic macOS launcher identity";
  const setup = {
    schemaVersion: 1,
    platformTarget: "macos-arm64",
    packageName: "@oscharko-dev/keiko",
    packageVersion: "1.2.4",
    stable: true,
    primaryLauncher: "Keiko.app",
    bootstrapUpdateEligible: false,
    runtime: { nodePlatform: "darwin", nodeArchitecture: "arm64" },
  };
  const bytes = JSON.stringify(setup);
  const registration = {
    schemaVersion: 1,
    status: "managed",
    updateEligible: true,
    platformTarget: "macos-arm64",
    packageVersion: variant === "foreign-version" ? "1.2.3" : "1.2.4",
    stable: true,
    managedRootLocator: { kind: "default" },
    setupManifestSha256: sha256(bytes),
    installRootIdentitySha256: sha256(resolvedRoot),
    launcherIdentitySha256: sha256(launcher),
    updatedAt: "2026-10-18T00:00:00.000Z",
  };
  const files = fakeFiles({
    [`${packageRoot}/package.json`]: JSON.stringify({
      name: "@oscharko-dev/keiko",
      version: "1.2.4",
    }),
    [`${installRoot}/Contents/Resources/.portable/setup-manifest.json`]: bytes,
    [`${installRoot}/Contents/MacOS/Keiko`]: launcher,
    [`${PORTABLE_STATE_DIR}/portable-install-state.json`]: JSON.stringify(registration),
  });
  return detectUpdateInstallMode(
    facts({
      packageRoot,
      packageManagerHint: undefined,
      installScope: "local",
      portableStateDir: PORTABLE_STATE_DIR,
      ...(variant === "organization"
        ? { portableManagement: "organization-managed" as const }
        : {}),
    }),
    {},
    {
      ...files,
      realpathSync: (path: string): string => (path === installRoot ? resolvedRoot : path),
    },
  );
}
it("honors the canonical macOS managed-root exception in ADR0121", () => {
  expect(registeredMacMode("/Applications/Keiko.app")).toMatchObject({
    status: "supported",
    installKind: "portable-managed",
    portable: { target: "macos-arm64", status: "managed", updateEligible: true },
  });
});
it("refuses other applications in the protected system Applications directory", () => {
  expect(registeredMacMode("/Applications/Other.app").status).toBe("unsupported");
});
it.each(["foreign-version", "organization"] as const)(
  "canonical macOS keeps %s registration ineligible",
  (variant) => {
    const mode = registeredMacMode("/Applications/Keiko.app", variant);
    expect(mode.status).toBe("unsupported");
    expect(mode.portable?.updateEligible).not.toBe(true);
  },
);

it.each(["foreign-setup", "foreign-root", "foreign-launcher", "foreign-package"] as const)(
  "Linux registration does not attest %s identity",
  (variant) => {
    const mode = linuxPortableMode(variant);
    expect(mode.status).toBe("unsupported");
    expect(mode.portable?.updateEligible).not.toBe(true);
  },
);

it("macOS classification checks a forbidden resolved target behind a user-local root", () => {
  expect(
    registeredMacMode("/Users/alice/Applications/Keiko.app", "valid", "/Applications/Other.app")
      .status,
  ).toBe("unsupported");
});
it("Linux classification checks a forbidden resolved target behind a user-local root", () => {
  expect(linuxPortableMode("valid", LINUX_PORTABLE_ROOT, "/usr/local/Keiko").status).toBe(
    "unsupported",
  );
});
it("a resolved canonical macOS target never erases a forbidden original alias", () => {
  expect(
    registeredMacMode("/Applications/Other.app", "valid", "/Applications/Keiko.app").status,
  ).toBe("unsupported");
});

// #4351: the Windows release layout refused its local-volume check at every start and the refusal
// went to no sink, so the ledger counted three `port-unwired` losses and every support export read
// "degraded (activity-log-loss)". Every server-side detection reaches the process sink instead.
describe("the Windows local-volume refusal of the portable install-mode detection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetServerLogger();
    resetActivityLogLossCountersForTests();
  });

  it("is written to the process Activity Log and never lost as an unwired port", () => {
    const logs = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: logs, level: "info" }));
    resetActivityLogLossCountersForTests();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const installRoot = "/Users/alice/Applications/Keiko";
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot: `${installRoot}/app`,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      fakeFiles({
        [`${installRoot}/.portable/setup-manifest.json`]: portableManifest("windows-x64"),
      }),
    );
    // Windows PowerShell cannot be resolved on this host: nothing was learned about the volume, so
    // the reason is "could not be checked", no longer the borrowed "registration invalid" (#4358).
    expect(mode).toMatchObject({ status: "unsupported", reason: "portable-volume-unverified" });
    expect(activityLogLossCounters()["port-unwired"]).toBe(0);
    expect(logs.events.map((event) => event.op)).toContain("security.windows-local-volume.refused");
  });
});

// #4358: every refusal of the Windows local-volume check used to read "portable-registration-
// invalid". A person must be able to tell a folder that is not on a local disk from a check that
// could not be made, and the second one must not be final.
describe("the verdict of the Windows local-volume check in the update detection", () => {
  const installRoot = "/Users/alice/Applications/Keiko";
  const detect = (
    check?: Parameters<typeof detectUpdateInstallMode>[4],
  ): ReturnType<typeof detectUpdateInstallMode> =>
    detectUpdateInstallMode(
      facts({
        packageRoot: `${installRoot}/app`,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      fakeFiles({
        [`${installRoot}/.portable/setup-manifest.json`]: portableManifest("windows-x64"),
      }),
      undefined,
      check,
    );
  const refusing = async (verdict: "not-local" | "unverifiable"): Promise<string[]> => {
    const { WindowsLocalVolumeError } = await vi.importActual<
      typeof import("@oscharko-dev/keiko-security/windows-local-volume")
    >("@oscharko-dev/keiko-security/windows-local-volume");
    const calls: string[] = [];
    volumeCheck.override = (kind): void => {
      calls.push(kind);
      throw new WindowsLocalVolumeError("refused", verdict, "verify", undefined);
    };
    return calls;
  };

  afterEach(() => {
    volumeCheck.override = undefined;
  });

  it.each([
    ["not-local", "portable-volume-not-local"],
    ["unverifiable", "portable-volume-unverified"],
  ] as const)("names a %s refusal with its own reason", async (verdict, reason) => {
    await refusing(verdict);
    const mode = detect();
    expect(mode).toMatchObject({
      status: "unsupported",
      reason,
      recommendedAction: "manual-download",
    });
    expect(mode.manualInstructions).not.toContain("could not be attested");
  });

  it("asks again on the next read after a check that could not be made", async () => {
    const calls = await refusing("unverifiable");
    expect(detect("passive-read").reason).toBe("portable-volume-unverified");
    expect(detect("passive-read").reason).toBe("portable-volume-unverified");
    expect(calls).toEqual(["passive-read", "passive-read"]);
    // and the next read that passes is believed
    volumeCheck.override = (kind): void => {
      calls.push(kind);
    };
    expect(detect("passive-read").reason).not.toBe("portable-volume-unverified");
  });

  it("checks fresh unless the caller is a passive read", () => {
    const calls: string[] = [];
    volumeCheck.override = (kind): void => {
      calls.push(kind);
    };
    detect();
    detect("fresh");
    detect("passive-read");
    expect(calls).toEqual(["enforcing", "enforcing", "passive-read"]);
  });

  it("keeps an invalid registration what it is", () => {
    volumeCheck.override = (): void => undefined;
    const mode = detectUpdateInstallMode(
      facts({
        packageRoot: `${installRoot}/app`,
        packageManagerHint: undefined,
        installScope: "local",
        portableStateDir: PORTABLE_STATE_DIR,
      }),
      {},
      fakeFiles({
        [`${installRoot}/.portable/setup-manifest.json`]: portableManifest("windows-x64"),
        [`${PORTABLE_STATE_DIR}/portable-install-state.json`]: "{ not a registration",
      }),
    );
    expect(mode).toMatchObject({ status: "unsupported", reason: "portable-registration-invalid" });
  });
});
