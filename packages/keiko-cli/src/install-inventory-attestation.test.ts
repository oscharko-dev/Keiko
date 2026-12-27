import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { collectInstallInventory, defaultInstallInventoryContext } from "./install-inventory.js";
import {
  defaultManagedRoot,
  layoutFor,
  layoutForSetupManifest,
  REGISTRATION_FILE,
  type SetupManifest,
} from "./portable-shared.js";

import { attestPortableInstallRegistration, validatePortableRoot } from "./portable-install.js";

const failing = vi.hoisted(
  (): { manifest: string; directory: string; volume: string; tree: string } => ({
    manifest: "",
    directory: "",
    volume: "",
    tree: "",
  }),
);
vi.mock("@oscharko-dev/keiko-security/windows-local-volume", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-local-volume")>();
  return {
    ...actual,
    assertWindowsLocalVolume: (): void => {
      if (failing.volume === "") return;
      const verdict = failing.volume as ConstructorParameters<
        typeof actual.WindowsLocalVolumeError
      >[1];
      throw new actual.WindowsLocalVolumeError("volume refused", verdict, "verify", undefined);
    },
  };
});
vi.mock("@oscharko-dev/keiko-security/portable-tree-attestation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-security/portable-tree-attestation")>();
  return {
    ...actual,
    attestPortableTreeKht1Sync: (): void => {
      const kind = failing.tree as "timeout" | "integrity";
      throw new actual.PortableTreeAttestationError("tree attestation failed", kind);
    },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]): boolean =>
      path !== failing.directory && actual.existsSync(path),
    lstatSync: (
      ...args: Parameters<typeof actual.lstatSync>
    ): ReturnType<typeof actual.lstatSync> => {
      if (args[0] === failing.directory) {
        throw Object.assign(new Error("generation directory cannot be read"), { code: "EACCES" });
      }
      return actual.lstatSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      if (args[0] === failing.manifest) {
        throw Object.assign(new Error("manifest read was refused"), { code: "EACCES" });
      }
      return actual.openSync(...args);
    },
  };
});

let root = "";
afterEach(() => {
  if (root !== "") rmSync(root, { force: true, recursive: true });
  root = "";
  failing.manifest = "";
  failing.directory = "";
  failing.volume = "";
  failing.tree = "";
});

it.skipIf(process.platform === "win32")(
  "reports a real portable attestation that cannot read its manifest",
  () => {
    root = mkdtempSync(join(homedir(), ".keiko-doctor-attestation-"));
    const target = "linux-x64";
    const stateDir = join(root, ".keiko");
    const layout = layoutFor(target, defaultManagedRoot(target, {}, root));
    mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
    writeFileSync(layout.setupManifestPath, "{}");
    mkdirSync(stateDir);
    writeFileSync(
      join(stateDir, REGISTRATION_FILE),
      JSON.stringify({
        schemaVersion: 1,
        status: "managed",
        updateEligible: true,
        platformTarget: target,
        packageVersion: "1.7.2",
        stable: true,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    failing.manifest = layout.setupManifestPath;
    const inventory = collectInstallInventory(
      defaultInstallInventoryContext({
        cwd: root,
        home: root,
        env: {},
        argv: [],
        platform: "linux",
        arch: "x64",
      }),
    );
    expect(inventory.entries[0]).toMatchObject({
      status: "ambiguous",
      reason: "portable-attestation-unavailable",
    });
    expect(inventory.readFailures).toEqual([
      { step: "portable-attestation", errorKind: "permission-denied" },
    ]);
  },
);

function writeGenerationRoot(installRoot: string): ReturnType<typeof layoutForSetupManifest> {
  const target = "windows-x64";
  const treeSha256 = "a".repeat(64);
  const manifest: SetupManifest = {
    schemaVersion: 2,
    platformTarget: target,
    packageName: "@oscharko-dev/keiko",
    packageVersion: "1.7.2",
    stable: true,
    bootstrapUpdateEligible: false,
    primaryLauncher: "Keiko.exe",
    runtime: { nodePlatform: "win32", nodeArchitecture: "x64" },
    windowsGeneration: {
      schemaVersion: 1,
      resourceRoot: `.portable/generations/${treeSha256}`,
      treeHashSchema: "KHT1",
      treeSha256,
      launcherPath: "Keiko.exe",
      launcherSha256: "b".repeat(64),
    },
  };
  const layout = layoutForSetupManifest(target, installRoot, manifest);
  mkdirSync(dirname(layout.runtimeNodePath), { recursive: true });
  writeFileSync(layout.runtimeNodePath, "runtime");
  writeFileSync(layout.primaryLauncherPath, "launcher");
  writeFileSync(layout.setupManifestPath, JSON.stringify(manifest));
  return layout;
}

it("preserves a Windows generation directory read denial separately from absence", () => {
  root = mkdtempSync(join(homedir(), ".keiko-doctor-attestation-"));
  const target = "windows-x64";
  const layout = writeGenerationRoot(root);
  expect(() => validatePortableRoot(target, root)).toThrow(
    "portable Windows generation path is unavailable",
  );
  failing.directory = layout.appRoot;
  expect(() => validatePortableRoot(target, root)).toThrow(
    expect.objectContaining({ code: "EACCES" }),
  );
});

it.skipIf(process.platform === "win32").each([
  ["a tree attestation timeout", "", "timeout", [{ code: "ETIMEDOUT" }]],
  ["a tree that fails its integrity check", "", "integrity", []],
  ["a volume that cannot be verified", "unverifiable", "", [{ verdict: "unverifiable" }]],
  ["a volume that is not local", "not-local", "", []],
])("reports %s as unavailable only when nothing was decided", (_case, volume, tree, reported) => {
  root = mkdtempSync(join(homedir(), ".keiko-doctor-attestation-"));
  const managedRoot = defaultManagedRoot("windows-x64", {}, root);
  const layout = writeGenerationRoot(managedRoot);
  for (const folder of [layout.appRoot, join(layout.resourceRoot, "runtime", "native")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(layout.packageJsonPath, "{}");
  failing.volume = volume;
  failing.tree = tree;
  const failures: unknown[] = [];
  const attested = attestPortableInstallRegistration(
    {
      schemaVersion: 1,
      status: "managed",
      updateEligible: true,
      platformTarget: "windows-x64",
      packageVersion: "1.7.2",
      stable: true,
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    join(root, ".keiko"),
    {},
    root,
    { onAttestationError: (error) => failures.push(error) },
  );
  expect(attested.layout).toBeUndefined();
  expect(failures).toMatchObject(reported);
});

it("names the unreadable portable file and keeps why it could not be looked at", () => {
  root = mkdtempSync(join(homedir(), ".keiko-doctor-attestation-"));
  const target = "linux-x64";
  const layout = layoutFor(target, root);
  mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
  writeFileSync(layout.setupManifestPath, "{}");
  failing.directory = layout.setupManifestPath;

  expect(() => validatePortableRoot(target, root)).toThrow(
    expect.objectContaining({
      message: "portable setup manifest is unsafe",
      cause: expect.objectContaining({ code: "EACCES" }) as unknown,
    }),
  );
});
