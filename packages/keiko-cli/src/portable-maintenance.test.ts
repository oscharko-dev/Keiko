import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WINDOWS_SHORTCUT_MAX_BYTES,
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
  type SecurityLogEvent,
  type SecurityLogSink,
  windowsShortcutFallbackContent,
} from "@oscharko-dev/keiko-security";

import { windowsLauncher } from "./launcher-platforms.js";
import { layoutFor, type PortableLayout, type PortableTarget } from "./portable-shared.js";
import { RUNTIME_ACTIVATION_RECORD_PATH } from "./portable-runtime-record.js";
import { RUNTIME_ACTIVATION_RELATIVE_PATH } from "../../../scripts/runtime-activation-manifest.mjs";
import { writePortableRuntimePayload } from "./test-support/portable-runtime-payload.js";
import { createCliSecurityLogSink } from "./security-log.js";
import {
  installNativeRegistration,
  inspectPortableManagedInstall,
  inspectPortableManagedInstallWithAllowedWindowsGenerationRoots,
  nativeRegistrationKinds,
  parseWindowsStartMenuRegistration,
  portableManagedRootMode,
  portableRegistrationHealth,
  removePortableRegistrationArtifacts,
  removePortableManagedInstall,
  repairUserLocalRegistration,
  windowsLegacyStartMenuRegistrationPath,
  windowsStartMenuRegistrationPath,
} from "./portable-maintenance.js";

// The one path whose second `lstat` (the one without options) finds it gone; unset, every call
// reaches the file system.
// Fails the reader's second lstat of one path, so a test names the error code on every system.
const secondRead = vi.hoisted(() => ({ path: undefined as string | undefined, code: "ENOENT" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (
      ...args: Parameters<typeof actual.lstatSync>
    ): ReturnType<typeof actual.lstatSync> => {
      if (args[0] === secondRead.path && args[1] === undefined) {
        throw Object.assign(new Error("second read"), { code: secondRead.code });
      }
      return actual.lstatSync(...args);
    },
  };
});

const TRUSTED_WINDOWS_POWERSHELL = String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;

it("admits the Linux supervisor without admitting arbitrary native runtime entries", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-linux-runtime-inventory-"));
  try {
    const native = join(root, "runtime", "native");
    mkdirSync(native, { recursive: true });
    writeFileSync(join(native, "keiko-runtime-supervisor"), "fixture supervisor\n");
    const layout = layoutFor("linux-x64", root);
    expect(inspectPortableManagedInstall(layout).issues).toEqual([]);
    writeFileSync(join(native, "unknown"), "unowned\n");
    expect(inspectPortableManagedInstall(layout).issues).toEqual([
      "portable managed install contains unknown entry: runtime/native/unknown",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #4358, Windows guest: `keiko uninstall` refused a real first installation with "unknown entry:
// .portable/runtime-activation.json". Every real payload carries that record and the runtime files
// it names; the earlier fixtures carried neither, so the suite stayed green over the defect.
describe("managed install inspection follows the payload's own runtime record", () => {
  const FLAT_TARGETS = ["windows-x64", "linux-x64", "macos-arm64"] as const;

  function flatInstall(target: PortableTarget): { root: string; layout: PortableLayout } {
    const root = mkdtempSync(join(tmpdir(), "keiko-runtime-record-"));
    const layout = layoutFor(target, target.startsWith("macos") ? join(root, "Keiko.app") : root);
    for (const path of [
      layout.primaryLauncherPath,
      layout.setupManifestPath,
      layout.packageJsonPath,
      layout.runtimeNodePath,
    ]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "fixture\n");
    }
    return { root, layout };
  }

  function resourcePath(layout: PortableLayout, relPath: string): string {
    return join(layout.resourceRoot, ...relPath.split("/"));
  }

  it("reads the record where its producer writes it", () => {
    expect(RUNTIME_ACTIVATION_RECORD_PATH).toBe(RUNTIME_ACTIVATION_RELATIVE_PATH);
  });

  it.each(FLAT_TARGETS)("accepts the record and every runtime file it names (%s)", (target) => {
    const { root, layout } = flatInstall(target);
    try {
      const runtimeFiles = writePortableRuntimePayload(layout.resourceRoot, target);
      const scan = inspectPortableManagedInstall(layout);
      expect(scan.issues).toEqual([]);
      expect(scan.files).toContain(resourcePath(layout, RUNTIME_ACTIVATION_RECORD_PATH));
      for (const file of runtimeFiles) expect(scan.files).toContain(resourcePath(layout, file));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(FLAT_TARGETS)("removes such an installation completely (%s)", (target) => {
    const { root, layout } = flatInstall(target);
    try {
      writePortableRuntimePayload(layout.resourceRoot, target);
      const io = {
        out: (_text: string): void => undefined,
        err: (_text: string): void => undefined,
      };
      removePortableManagedInstall(layout, io, false);
      expect(existsSync(layout.installRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a runtime file the record does not name", () => {
    const { root, layout } = flatInstall("windows-x64");
    try {
      writePortableRuntimePayload(layout.resourceRoot, "windows-x64");
      writeFileSync(resourcePath(layout, "runtime/native/unknown.exe"), "unowned\n");
      expect(inspectPortableManagedInstall(layout).issues).toEqual([
        "portable managed install contains unknown entry: runtime/native/unknown.exe",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses the runtime files of a payload that carries no record", () => {
    const { root, layout } = flatInstall("windows-x64");
    try {
      writePortableRuntimePayload(layout.resourceRoot, "windows-x64");
      rmSync(resourcePath(layout, RUNTIME_ACTIVATION_RECORD_PATH));
      expect([...inspectPortableManagedInstall(layout).issues].sort()).toEqual([
        "portable managed install contains unknown entry: runtime/licenses",
        "portable managed install contains unknown entry: runtime/native",
        "portable managed install contains unknown entry: runtime/sidecars",
        "portable managed install contains unknown entry: runtime/step-node",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats a record that is not valid JSON as naming nothing", () => {
    const { root, layout } = flatInstall("windows-x64");
    try {
      writePortableRuntimePayload(layout.resourceRoot, "windows-x64");
      writeFileSync(resourcePath(layout, RUNTIME_ACTIVATION_RECORD_PATH), "{not json");
      expect([...inspectPortableManagedInstall(layout).issues].sort()).toEqual([
        "portable managed install contains unknown entry: runtime/licenses",
        "portable managed install contains unknown entry: runtime/native",
        "portable managed install contains unknown entry: runtime/sidecars",
        "portable managed install contains unknown entry: runtime/step-node",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses folders whose names only begin like a recorded one", () => {
    const { root, layout } = flatInstall("windows-x64");
    try {
      writePortableRuntimePayload(layout.resourceRoot, "windows-x64");
      const lookalikes = ["runtime/native-evil", "runtime/sidecars/opencode-compatible-evil"];
      for (const folder of lookalikes) {
        mkdirSync(resourcePath(layout, folder), { recursive: true });
        writeFileSync(resourcePath(layout, `${folder}/x`), "unowned\n");
      }
      expect([...inspectPortableManagedInstall(layout).issues].sort()).toEqual(
        lookalikes.map((folder) => `portable managed install contains unknown entry: ${folder}`),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("follows the record of the selected Windows generation and of no other place", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-runtime-record-generation-"));
    try {
      const generation = `.portable/generations/${"a".repeat(64)}`;
      const flat = layoutFor("windows-x64", root);
      const resourceRoot = join(root, ...generation.split("/"));
      const layout = { ...flat, resourceRoot };
      for (const path of [
        flat.primaryLauncherPath,
        flat.setupManifestPath,
        join(resourceRoot, "app", "package.json"),
        join(resourceRoot, "runtime", "node", "node.exe"),
      ]) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "fixture\n");
      }
      writePortableRuntimePayload(resourceRoot, "windows-x64");
      expect(inspectPortableManagedInstall(layout).issues).toEqual([]);
      // The generation's record names runtime files of that generation only: the same names at
      // the install root stay unknown.
      mkdirSync(join(root, "runtime", "native"), { recursive: true });
      writeFileSync(join(root, "runtime", "native", "usearch.node"), "unowned\n");
      expect(inspectPortableManagedInstall(layout).issues).toEqual([
        "portable managed install contains unknown entry: runtime",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never lets a record name files outside the runtime folders", () => {
    const { root, layout } = flatInstall("windows-x64");
    try {
      writePortableRuntimePayload(layout.resourceRoot, "windows-x64");
      const hostile = ["notes/keep.txt", "runtime/native/../../notes/keep.txt", "/notes/keep.txt"];
      writeFileSync(
        resourcePath(layout, RUNTIME_ACTIVATION_RECORD_PATH),
        JSON.stringify({
          nativeHelpers: hostile.map((executablePath) => ({ executablePath })),
          sidecarRuntimes: [{ payloadRootPath: "notes", executablePath: "notes/keep.txt" }],
        }),
      );
      mkdirSync(resourcePath(layout, "notes"), { recursive: true });
      writeFileSync(resourcePath(layout, "notes/keep.txt"), "not Keiko's\n");
      expect(inspectPortableManagedInstall(layout).issues).toContain(
        "portable managed install contains unknown entry: notes",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Frozen historical bytes: migration coverage must not move in lockstep with today's generator.
const PREVIOUSLY_SHIPPED_POWERSHELL_LINE =
  "@powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
  "JABlAHgAZQA9AFsAUwB5AHMAdABlAG0ALgBUAGUAeAB0AC4ARQBuAGMAbwBkAGkAbgBnAF0AOgA6AFUAVABGADgALgBHAGUAdABTAHQAcgBpAG4AZwAoAFsAUwB5AHMAdABlAG0ALgBDAG8AbgB2AGUAcgB0AF0AOgA6AEYAcgBvAG0AQgBhAHMAZQA2ADQAUwB0AHIAaQBuAGcAKAAkAGUAbgB2ADoASwBFAEkASwBPAF8ARQBYAEUAXwBCADYANAApACkAOwAkAGEAcgBnAHUAbQBlAG4AdABzAD0AQAAoACcAcwB0AGEAcgB0ACcALAAnAC0ALQBvAHAAZQBuACcAKQA7AGkAZgAoACQAZQBuAHYAOgBLAEUASQBLAE8AXwBQAE8AUgBUACkAewAkAGEAcgBnAHUAbQBlAG4AdABzACsAPQBAACgAJwAtAC0AcABvAHIAdAAnACwAJABlAG4AdgA6AEsARQBJAEsATwBfAFAATwBSAFQAKQB9ADsAUwB0AGEAcgB0AC0AUAByAG8AYwBlAHMAcwAgAC0ARgBpAGwAZQBQAGEAdABoACAAJABlAHgAZQAgAC0AQQByAGcAdQBtAGUAbgB0AEwAaQBzAHQAIAAkAGEAcgBnAHUAbQBlAG4AdABzAA==";

function previouslyShippedWindowsLauncher(exe: string): string {
  return [
    "@setlocal DisableDelayedExpansion",
    `@set "KEIKO_EXE_B64=${Buffer.from(exe, "utf8").toString("base64")}"`,
    '@set "KEIKO_PORT="',
    PREVIOUSLY_SHIPPED_POWERSHELL_LINE,
    "@endlocal",
    "",
  ].join("\r\n");
}

function recordingCliSink(stateDir: string): {
  readonly sink: SecurityLogSink;
  readonly events: SecurityLogEvent[];
} {
  const events: SecurityLogEvent[] = [];
  const sink = createCliSecurityLogSink(stateDir, (_selectedStateDir) => ({
    write(event): void {
      events.push(event);
    },
  }));
  if (sink === undefined) throw new Error("test security log sink was not created");
  return { sink, events };
}

// The real path: on macOS tmpdir() lies below a link, so the reader would refuse the ancestor
// before it ever reaches the case a test is about.
function realTempFolder(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

describe("portable native registration policy", () => {
  it("scans only the selected Windows generation and refuses retained generations", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-generation-maintenance-"));
    try {
      const selected = "a".repeat(64);
      const retained = "b".repeat(64);
      const layout = {
        ...layoutFor("windows-x64", root),
        resourceRoot: join(root, ".portable", "generations", selected),
      };
      const runtimeAttestation = join(
        layout.resourceRoot,
        "runtime",
        "native",
        "keiko-runtime-attestation.exe",
      );
      const paths = [
        join(root, "Keiko.exe"),
        join(root, ".portable", "setup-manifest.json"),
        join(root, "support", "keiko-support.cmd"),
        join(layout.resourceRoot, "app", "package.json"),
        join(layout.resourceRoot, ".portable", "runtime-activation.json"),
        join(layout.resourceRoot, "runtime", "node", "node.exe"),
        runtimeAttestation,
        join(layout.resourceRoot, "runtime", "native", "keiko-runtime-supervisor.exe"),
        join(layout.resourceRoot, "runtime", "native", "keiko-secure-workspace-read.exe"),
        join(layout.resourceRoot, "runtime", "native", "usearch.node"),
        join(layout.resourceRoot, "runtime", "licenses", "usearch", "LICENSE"),
        join(layout.resourceRoot, "runtime", "native", "rg.exe"),
        join(layout.resourceRoot, "runtime", "licenses", "ripgrep", "LICENSE-MIT"),
        join(layout.resourceRoot, "runtime", "step-node", "node.exe"),
        join(layout.resourceRoot, "runtime", "licenses", "node-step", "LICENSE"),
        join(layout.resourceRoot, "runtime", "sidecars", "approved", "sidecar.bin"),
      ];
      for (const path of paths) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "fixture");
      }
      const productionScan = inspectPortableManagedInstall(layout);
      expect(productionScan.issues).toEqual([]);
      expect(productionScan.files).toContain(runtimeAttestation);
      writeFileSync(join(layout.resourceRoot, "runtime", "native", "unknown.exe"), "unknown");
      expect(inspectPortableManagedInstall(layout).issues).toContain(
        `portable managed install contains unknown entry: .portable/generations/${selected}/runtime/native/unknown.exe`,
      );
      rmSync(join(layout.resourceRoot, "runtime", "native", "unknown.exe"));
      mkdirSync(join(layout.resourceRoot, "runtime", "native", "empty-unknown"));
      expect(inspectPortableManagedInstall(layout).issues).toContain(
        `portable managed install contains unknown entry: .portable/generations/${selected}/runtime/native/empty-unknown`,
      );
      rmSync(join(layout.resourceRoot, "runtime", "native", "empty-unknown"), { recursive: true });
      mkdirSync(join(root, ".portable", "generations", retained));
      const scan = inspectPortableManagedInstall(layout);
      expect(scan.issues).toContain(
        `portable managed install contains unknown entry: .portable/generations/${retained}`,
      );
      expect(() => {
        removePortableManagedInstall(layout, { out: () => undefined, err: () => undefined }, false);
      }).toThrow(`.portable/generations/${retained}`);
      expect(existsSync(join(root, ".portable", "generations", retained))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies production payload rules under each explicitly allowed Windows generation root", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-generation-allowance-"));
    try {
      const selected = "a".repeat(64);
      const candidate = "b".repeat(64);
      const activationId = "c".repeat(32);
      const incoming = `.portable/generations/.incoming-${activationId}`;
      const allowedRoots = [
        `.portable/generations/${selected}`,
        `.portable/generations/${candidate}`,
        incoming,
      ];
      const layout = {
        ...layoutFor("windows-x64", root),
        resourceRoot: join(root, ".portable", "generations", selected),
      };
      for (const resourceRoot of allowedRoots) {
        const absoluteRoot = join(root, ...resourceRoot.split("/"));
        const files = [
          join(absoluteRoot, "app", "package.json"),
          join(absoluteRoot, ".portable", "runtime-activation.json"),
          join(absoluteRoot, "runtime", "node", "node.exe"),
          join(absoluteRoot, "runtime", "native", "keiko-runtime-attestation.exe"),
          join(absoluteRoot, "runtime", "native", "keiko-runtime-supervisor.exe"),
        ];
        for (const path of files) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, "fixture");
        }
      }
      for (const path of [
        join(root, "Keiko.exe"),
        join(root, ".portable", "setup-manifest.json"),
        join(root, "support", "keiko-support.cmd"),
      ]) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "fixture");
      }

      const scan = inspectPortableManagedInstallWithAllowedWindowsGenerationRoots(
        layout,
        allowedRoots,
      );
      expect(scan.issues).toEqual([]);
      expect(scan.files).toContain(
        join(
          root,
          ".portable",
          "generations",
          candidate,
          "runtime",
          "native",
          "keiko-runtime-attestation.exe",
        ),
      );

      writeFileSync(
        join(root, ".portable", "generations", candidate, "runtime", "native", "unknown.exe"),
        "unknown",
      );
      expect(
        inspectPortableManagedInstallWithAllowedWindowsGenerationRoots(layout, allowedRoots).issues,
      ).toContain(
        `portable managed install contains unknown entry: .portable/generations/${candidate}/runtime/native/unknown.exe`,
      );
      mkdirSync(join(root, ".portable", "generations", "d".repeat(64)));
      expect(
        inspectPortableManagedInstallWithAllowedWindowsGenerationRoots(layout, allowedRoots).issues,
      ).toContain(
        `portable managed install contains unknown entry: .portable/generations/${"d".repeat(64)}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses malformed non-flat Windows layouts instead of applying flat-root rules", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-generation-malformed-"));
    try {
      const layout = {
        ...layoutFor("windows-x64", root),
        resourceRoot: join(root, ".portable", "generations", "selected"),
      };
      mkdirSync(join(root, "app"), { recursive: true });
      writeFileSync(join(root, "app", "package.json"), "fixture");

      expect(inspectPortableManagedInstall(layout).issues).toEqual([
        "portable managed install refused malformed Windows generation layout",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("registers only canonical platform-managed roots", () => {
    expect(
      nativeRegistrationKinds(
        "windows-x64",
        "C:\\Users\\keiko\\AppData\\Local\\Programs\\Keiko",
        { LOCALAPPDATA: "C:\\Users\\keiko\\AppData\\Local" },
        "C:\\Users\\keiko",
      ),
    ).toEqual(["windows-start-menu"]);
    expect(
      nativeRegistrationKinds("macos-arm64", "/Applications/Keiko.app", {}, "/Users/keiko"),
    ).toEqual(["macos-system-applications"]);
    expect(
      nativeRegistrationKinds("macos-arm64", "/Users/keiko/Keiko.app", {}, "/Users/keiko"),
    ).toEqual([]);
  });

  it("derives deterministic registration locations and root modes", () => {
    const appDataPath = windowsStartMenuRegistrationPath(
      { APPDATA: "C:\\Users\\keiko\\AppData\\Roaming" },
      "C:\\Users\\keiko",
    );
    expect(appDataPath).toContain("Start Menu");
    // An absolute APPDATA is used as supplied — the profile fallback must not kick in here.
    expect(appDataPath.startsWith("C:\\Users\\keiko\\AppData\\Roaming")).toBe(true);
    expect(
      portableManagedRootMode("macos-x64", "/Applications/Keiko.app", {}, "/Users/keiko"),
    ).toBe("default");
  });

  it("installs the shortcut registration and retires the legacy launcher during setup", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-install-registration-"));
    try {
      const home = join(root, "home");
      const env = { APPDATA: join(home, "AppData", "Roaming") };
      const installRoot = join(home, "AppData", "Local", "Programs", "Keiko");
      const layout = layoutFor("windows-x64", installRoot);
      const legacyPath = windowsLegacyStartMenuRegistrationPath(env, home);
      mkdirSync(join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"), {
        recursive: true,
      });
      writeFileSync(
        legacyPath,
        windowsLauncher.generateContent({ exe: layout.primaryLauncherPath, port: undefined }),
      );
      const io = { out: (): undefined => undefined, err: (): undefined => undefined };

      installNativeRegistration(layout, "windows-x64", installRoot, env, home, io);

      // The `.lnk` is written and verified, and the contract-matching `.bat` is retired in the
      // same pass — never two Start Menu entries after a setup.
      expect(parseWindowsStartMenuRegistration(windowsStartMenuRegistrationPath(env, home))).toBe(
        layout.primaryLauncherPath,
      );
      expect(existsSync(legacyPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retires the contract-matching legacy launcher when repair verifies the shortcut", () => {
    // Under the home directory like the sibling tests: the registration guards refuse symlinked
    // ancestors, and the macOS tmpdir lives beneath the /var -> /private/var link.
    const root = mkdtempSync(join(homedir(), ".keiko-repair-migration-"));
    try {
      const home = join(root, "home");
      const env = { APPDATA: join(home, "AppData", "Roaming") };
      const installRoot = join(home, "AppData", "Local", "Programs", "Keiko");
      const layout = layoutFor("windows-x64", installRoot);
      const legacyPath = windowsLegacyStartMenuRegistrationPath(env, home);
      mkdirSync(join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"), {
        recursive: true,
      });
      writeFileSync(
        legacyPath,
        windowsLauncher.generateContent({ exe: layout.primaryLauncherPath, port: undefined }),
      );
      const io = { out: (): undefined => undefined, err: (): undefined => undefined };

      // The `.lnk` is missing and the contract-matching `.bat` is present: repair must write
      // the shortcut AND retire the legacy launcher, or the user keeps two Start Menu entries.
      const repaired = repairUserLocalRegistration(
        layout,
        "windows-x64",
        installRoot,
        env,
        home,
        io,
      );
      expect(repaired).toBeGreaterThan(0);
      expect(existsSync(windowsStartMenuRegistrationPath(env, home))).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retires the exact previously shipped encoded launcher during setup migration", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-install-encoded-migration-"));
    try {
      const home = join(root, "home");
      const env = { APPDATA: join(home, "AppData", "Roaming") };
      const installRoot = join(home, "Keiko Program");
      const layout = layoutFor("windows-x64", installRoot);
      const legacyPath = windowsLegacyStartMenuRegistrationPath(env, home);
      mkdirSync(dirname(legacyPath), { recursive: true });
      writeFileSync(legacyPath, previouslyShippedWindowsLauncher(layout.primaryLauncherPath));
      const io = { out: (): undefined => undefined, err: (): undefined => undefined };

      installNativeRegistration(layout, "windows-x64", installRoot, env, home, io, {
        resolveWindowsPowerShell: () => TRUSTED_WINDOWS_POWERSHELL,
      });

      expect(existsSync(windowsStartMenuRegistrationPath(env, home))).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "hostile root",
      String.raw`\\attacker\share`,
      undefined,
      "security",
      "security.windows-portable-legacy-launcher.system-root-refused",
      "unsafe-target",
      "WindowsSystemDirectoryError",
    ],
    [
      "missing PowerShell",
      String.raw`Z:\KeikoMissingWindowsRoot`,
      (): string => {
        throw new WindowsSystemBinaryMissingError();
      },
      "diagnostic",
      "security.windows-portable-legacy-launcher.system-binary-missing",
      "unavailable",
      "WINDOWS_SYSTEM_BINARY_MISSING",
    ],
  ] as const)(
    "keeps verified shortcut installation successful when legacy cleanup meets %s",
    (_label, systemRoot, resolveWindowsPowerShell, category, op, errorKind, failureKind) => {
      const root = mkdtempSync(join(homedir(), ".keiko-legacy-helper-refused-"));
      try {
        const home = join(root, "home");
        const env = {
          APPDATA: join(home, "AppData", "Roaming"),
          SystemRoot: systemRoot,
        };
        const installRoot = join(home, "Keiko Program");
        const layout = layoutFor("windows-x64", installRoot);
        const { sink, events } = recordingCliSink(join(root, ".keiko"));
        const errors: string[] = [];
        const io = {
          out: (): void => undefined,
          err: (line: string): void => {
            errors.push(line);
          },
        };

        expect(() => {
          installNativeRegistration(layout, "windows-x64", installRoot, env, home, io, {
            securityLogSink: sink,
            ...(resolveWindowsPowerShell === undefined ? {} : { resolveWindowsPowerShell }),
          });
        }).not.toThrow();

        expect(existsSync(windowsStartMenuRegistrationPath(env, home))).toBe(true);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ category, op, errorKind, extra: { failureKind } });
        expect(events[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
        expect(errors.join("")).toContain("trusted Windows launch helper is unavailable");
        expect(JSON.stringify({ events, errors })).not.toContain(systemRoot);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("counts action-required registrations and reports a refused legacy removal", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-action-required-"));
    try {
      const home = join(root, "home");
      const env = { APPDATA: join(home, "AppData", "Roaming") };
      const installRoot = join(home, "AppData", "Local", "Programs", "Keiko");
      const layout = layoutFor("windows-x64", installRoot);
      const lnkPath = windowsStartMenuRegistrationPath(env, home);
      const legacyPath = windowsLegacyStartMenuRegistrationPath(env, home);
      mkdirSync(dirname(lnkPath), { recursive: true });
      const health = (): ReturnType<typeof portableRegistrationHealth> =>
        portableRegistrationHealth(layout, "windows-x64", installRoot, env, home);

      // Symlink, foreign content, oversize, hardlink: every unmanaged shape must surface as
      // action-required — never as repairable-missing, never silently ok.
      const target = join(root, "target.txt");
      writeFileSync(target, "outside");
      symlinkSync(target, lnkPath);
      expect(health().actionRequired).toBeGreaterThan(0);
      rmSync(lnkPath);

      writeFileSync(
        lnkPath,
        windowsShortcutFallbackContent({
          targetPath: join(root, "SomewhereElse", "Other.exe"),
          workingDirectory: join(root, "SomewhereElse"),
          iconPath: join(root, "SomewhereElse", "Other.exe"),
        }),
      );
      expect(health().actionRequired).toBeGreaterThan(0);
      rmSync(lnkPath);

      writeFileSync(lnkPath, Buffer.alloc(WINDOWS_SHORTCUT_MAX_BYTES + 1, 0x20));
      expect(health().actionRequired).toBeGreaterThan(0);
      rmSync(lnkPath);

      linkSync(target, lnkPath);
      expect(health().actionRequired).toBeGreaterThan(0);
      rmSync(lnkPath);

      // A user-edited legacy launcher is refused by the content-verified removal, surfaces
      // through the repairing CLI's io, and stays in place.
      writeFileSync(lnkPath, "");
      rmSync(lnkPath);
      const errors: string[] = [];
      const io = {
        out: (): undefined => undefined,
        err: (line: string): void => {
          errors.push(line);
        },
      };
      writeFileSync(legacyPath, "@echo edited by hand\r\n");
      repairUserLocalRegistration(layout, "windows-x64", installRoot, env, home, io);
      expect(existsSync(legacyPath)).toBe(true);
      expect(errors.join("")).toContain("left in place");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps every artifact in place on a dry-run removal", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-dryrun-removal-"));
    try {
      const home = join(root, "home");
      const env = { APPDATA: join(home, "AppData", "Roaming") };
      const installRoot = join(home, "AppData", "Local", "Programs", "Keiko");
      const layout = layoutFor("windows-x64", installRoot);
      const legacyPath = windowsLegacyStartMenuRegistrationPath(env, home);
      mkdirSync(dirname(legacyPath), { recursive: true });
      writeFileSync(
        legacyPath,
        windowsLauncher.generateContent({ exe: layout.primaryLauncherPath, port: undefined }),
      );
      const io = { out: (): undefined => undefined, err: (): undefined => undefined };
      installNativeRegistration(layout, "windows-x64", installRoot, env, home, io);
      // installNativeRegistration retired the legacy launcher; restore it for the dry-run pass.
      writeFileSync(
        legacyPath,
        windowsLauncher.generateContent({ exe: layout.primaryLauncherPath, port: undefined }),
      );

      const removed = removePortableRegistrationArtifacts({
        layout,
        target: "windows-x64",
        managedRoot: installRoot,
        env,
        home,
        dryRun: true,
        io,
      });
      expect(removed).toBeGreaterThan(0);
      expect(existsSync(windowsStartMenuRegistrationPath(env, home))).toBe(true);
      expect(existsSync(legacyPath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to the profile location when APPDATA is empty or relative", () => {
    // An empty or relative APPDATA must never re-anchor the Start Menu path at the process
    // working directory — the registration falls back to the canonical profile location.
    for (const appData of ["", "relative\\appdata"]) {
      const path = windowsStartMenuRegistrationPath({ APPDATA: appData }, "/home/keiko");
      expect(path).toContain(join("/home/keiko", "AppData", "Roaming"));
    }
  });

  it("reads only bounded regular unlinked Windows launcher registrations", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-registration-"));
    try {
      const exe = "C:\\Users\\keiko\\AppData\\Local\\Programs\\Keiko\\Keiko.exe";
      const launcher = join(root, "Keiko.bat");
      const canonical = windowsLauncher.generateContent({ exe, port: undefined });
      writeFileSync(launcher, canonical);
      expect(parseWindowsStartMenuRegistration(launcher)).toBe(exe);

      writeFileSync(launcher, "x".repeat(64 * 1024 + 1));
      expect(parseWindowsStartMenuRegistration(launcher)).toBeUndefined();

      const target = join(root, "target.bat");
      writeFileSync(target, canonical);
      rmSync(launcher);
      symlinkSync(target, launcher);
      expect(parseWindowsStartMenuRegistration(launcher)).toBeUndefined();

      rmSync(launcher);
      linkSync(target, launcher);
      expect(parseWindowsStartMenuRegistration(launcher)).toBeUndefined();

      rmSync(launcher);
      const linkedParent = join(root, "linked-parent");
      const outside = join(root, "outside");
      mkdirSync(outside);
      symlinkSync(outside, linkedParent, "dir");
      const nestedLauncher = join(linkedParent, "Keiko.bat");
      writeFileSync(join(outside, "Keiko.bat"), canonical);
      expect(parseWindowsStartMenuRegistration(nestedLauncher)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts only the encoded launcher whose PowerShell path is the trusted resolver", () => {
    const root = mkdtempSync(join(homedir(), ".keiko-registration-powershell-trust-"));
    try {
      const exe = "C:\\Program Files\\Keiko\\Keiko.exe";
      const launcher = join(root, "Keiko.bat");
      const parse = (): string | undefined =>
        parseWindowsStartMenuRegistration(
          launcher,
          {},
          {
            resolveWindowsPowerShell: () => TRUSTED_WINDOWS_POWERSHELL,
          },
        );
      writeFileSync(
        launcher,
        windowsLauncher.generateContent({
          exe,
          port: undefined,
          windowsPowerShellPath: TRUSTED_WINDOWS_POWERSHELL,
        }),
      );
      expect(parse()).toBe(exe);

      const foreignPowerShell = String.raw`C:\attacker\System32\WindowsPowerShell\v1.0\powershell.exe`;
      writeFileSync(
        launcher,
        windowsLauncher.generateContent({
          exe,
          port: undefined,
          windowsPowerShellPath: foreignPowerShell,
        }),
      );
      expect(parse()).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses shortcut registrations outside the size bounds", () => {
    const root = realTempFolder("keiko-shortcut-bounds-");
    try {
      const empty = join(root, "Keiko.lnk");
      writeFileSync(empty, "");
      expect(parseWindowsStartMenuRegistration(empty)).toBeUndefined();

      const oversized = join(root, "Oversized.lnk");
      writeFileSync(oversized, Buffer.alloc(WINDOWS_SHORTCUT_MAX_BYTES + 1, 0x20));
      expect(parseWindowsStartMenuRegistration(oversized)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("parseWindowsStartMenuRegistration read failures", () => {
  it("reports a shortcut it could not read, but not a missing one", () => {
    const failures: unknown[] = [];
    const options = {
      onAttestationError: (error: unknown): void => void failures.push(error),
    };
    const missing = join(realpathSync(tmpdir()), "keiko-no-such-folder", "Keiko.lnk");
    expect(parseWindowsStartMenuRegistration(missing, {}, options)).toBeUndefined();
    // Refused to this account. Simulated: a name that is too long, say, reads as missing on Windows.
    // A path below a regular file (ENOTDIR) or through a link to itself (ELOOP) names nothing.
    const root = realTempFolder("keiko-shortcut-absent-");
    try {
      const refused = join(root, "Keiko.lnk");
      writeFileSync(refused, "x");
      Object.assign(secondRead, { path: refused, code: "EACCES" });
      expect(parseWindowsStartMenuRegistration(refused, {}, options)).toBeUndefined();
      secondRead.path = undefined;
      writeFileSync(join(root, "file"), "");
      const belowFile = join(root, "file", "Keiko.lnk");
      expect(parseWindowsStartMenuRegistration(belowFile, {}, options)).toBeUndefined();
      if (process.platform !== "win32") {
        symlinkSync(join(root, "loop"), join(root, "loop"));
        const looped = join(root, "loop", "Keiko.lnk");
        expect(parseWindowsStartMenuRegistration(looped, {}, options)).toBeUndefined();
      }
    } finally {
      secondRead.path = undefined;
      rmSync(root, { recursive: true, force: true });
    }
    expect(failures).toEqual([expect.objectContaining({ code: "EACCES" })]);
  });

  it("does not report a shortcut that disappears while it is being read", () => {
    const root = realTempFolder("keiko-shortcut-vanishes-");
    const failures: unknown[] = [];
    const options = {
      onAttestationError: (error: unknown): void => void failures.push(error),
    };
    try {
      const shortcut = join(root, "Keiko.lnk");
      writeFileSync(shortcut, "x");
      Object.assign(secondRead, { path: shortcut, code: "ENOENT" });
      expect(parseWindowsStartMenuRegistration(shortcut, {}, options)).toBeUndefined();
    } finally {
      secondRead.path = undefined;
      rmSync(root, { recursive: true, force: true });
    }
    expect(failures).toEqual([]);
  });
});

// PR #3355 review (IDX62 follow-up): readWindowsShortcutDefinition RE-THROWS a
// WindowsSystemDirectoryError instead of masking a hostile/malformed SystemRoot as "absent"
// (windows-shortcuts.ts). parseWindowsStartMenuRegistration sits one frame above that call, on
// the real `keiko portable setup` installation-detection path (portable-install.ts's
// windowsRegisteredLauncherTargets), behind a bare `catch { return undefined }` that used to
// swallow the rethrow right back into the same silent "absent" signal it exists to avoid.
describe("parseWindowsStartMenuRegistration propagates a trust-boundary refusal", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");

  afterEach(() => {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  });

  it("throws WindowsSystemDirectoryError for a hostile SystemRoot instead of returning undefined", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    // homedir()-based, like every other test in this file that reaches
    // parseWindowsStartMenuRegistration/assertNoSymlinkAncestor: on macOS, os.tmpdir() sits
    // under /tmp, itself a symlink to /private/tmp, so assertNoSymlinkAncestor's ancestor walk
    // would throw an ordinary Error on the FIRST ancestor it checks — before ever reaching
    // readWindowsShortcut — and this test's catch would (correctly) swallow that unrelated
    // symlink refusal into `undefined`, never exercising the WindowsSystemDirectoryError path
    // this test exists to pin.
    const root = mkdtempSync(join(homedir(), ".keiko-shortcut-root-refused-"));
    try {
      const shortcut = join(root, "Keiko.lnk");
      // Content is never parsed: resolution fails before cscript would ever run (same win32
      // stub technique windows-shortcuts.test.ts and update-portable-activation.test.ts use).
      // Only needs to sit inside the shortcut size bounds so the earlier `stat.size` gate here
      // does not itself return undefined before readWindowsShortcut is ever reached.
      writeFileSync(shortcut, "placeholder-shortcut-bytes");
      expect(() =>
        parseWindowsStartMenuRegistration(shortcut, { SystemRoot: String.raw`\\attacker\share` }),
      ).toThrow(WindowsSystemDirectoryError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits a correlated body-free read event before failing closed", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const root = mkdtempSync(join(homedir(), ".keiko-shortcut-read-event-"));
    try {
      const shortcut = join(root, "Keiko.lnk");
      writeFileSync(shortcut, "placeholder-shortcut-bytes");
      const { sink, events } = recordingCliSink(join(root, ".keiko"));

      expect(() =>
        parseWindowsStartMenuRegistration(
          shortcut,
          { SystemRoot: String.raw`\\attacker\share` },
          { securityLogSink: sink },
        ),
      ).toThrow(WindowsSystemDirectoryError);

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        category: "security",
        op: "security.windows-shortcut.system-root-refused",
        errorKind: "unsafe-target",
        extra: { mode: "read", failureKind: "WindowsSystemDirectoryError" },
      });
      expect(events[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(JSON.stringify(events)).not.toContain("attacker");
      expect(JSON.stringify(events)).not.toContain(shortcut);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves the typed refusal when the lazy CLI sink factory is unavailable", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const root = mkdtempSync(join(homedir(), ".keiko-shortcut-sink-failure-"));
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation((): void => undefined);
    try {
      const shortcut = join(root, "Keiko.lnk");
      writeFileSync(shortcut, "placeholder-shortcut-bytes");
      const sink = createCliSecurityLogSink(join(root, ".keiko"), () => {
        throw new Error("sink factory failure containing SensitiveProfilePath");
      });

      expect(() =>
        parseWindowsStartMenuRegistration(
          shortcut,
          { SystemRoot: String.raw`\\attacker\share` },
          { securityLogSink: sink },
        ),
      ).toThrow(WindowsSystemDirectoryError);
      expect(emitWarning).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(emitWarning.mock.calls)).not.toContain("SensitiveProfilePath");
    } finally {
      emitWarning.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits a correlated body-free create event and leaves an absent shortcut absent", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const root = mkdtempSync(join(homedir(), ".keiko-shortcut-create-event-"));
    try {
      const home = join(root, "home");
      const env = { SystemRoot: String.raw`\\attacker\share` };
      const installRoot = join(home, "AppData", "Local", "Programs", "Keiko");
      const layout = layoutFor("windows-x64", installRoot);
      const shortcut = windowsStartMenuRegistrationPath(env, home);
      const { sink, events } = recordingCliSink(join(root, ".keiko"));
      const io = { out: (): void => undefined, err: (): void => undefined };

      expect(() => {
        installNativeRegistration(layout, "windows-x64", installRoot, env, home, io, {
          securityLogSink: sink,
        });
      }).toThrow(WindowsSystemDirectoryError);

      expect(existsSync(shortcut)).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        category: "security",
        op: "security.windows-shortcut.system-root-refused",
        errorKind: "unsafe-target",
        extra: { mode: "create", failureKind: "WindowsSystemDirectoryError" },
      });
      expect(events[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(JSON.stringify(events)).not.toContain("attacker");
      expect(JSON.stringify(events)).not.toContain(shortcut);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
