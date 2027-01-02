import { HTTPS_REQUIRED_SCOPE_REGISTRY } from "./registryEgress.js";
import { CommandDeniedError } from "@oscharko-dev/keiko-tools";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInfo, WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  DEPENDENCY_INSTALL_LIMITS,
  isVerificationDependencySummary,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import {
  DEPENDENCY_APPROVED_REGISTRY,
  DEPENDENCY_INSTALL_ARGS,
  npmInstallRoot,
  planDependencyBootstrap,
  runDependencyBootstrap,
  type DependencyBootstrapDeps,
} from "./dependencies.js";
import { recordingSpawn, scriptChildClose } from "./_support.js";
import { registryEgressEnv, type RegistryEgressProxy } from "./registryEgress.js";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-deps-")));
  roots.push(root);
  return root;
}

function workspaceAt(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: "demo",
    version: undefined,
    testFramework: "vitest",
    sourceDirs: ["src"],
    testDirs: ["tests"],
    languages: ["typescript"],
    ignoreLines: [],
  };
}

function npmConfigFaultFs(root: string, error: Error): WorkspaceFs {
  const read = nodeWorkspaceFs.readFileUtf8SameDescriptor;
  return {
    ...nodeWorkspaceFs,
    readFileUtf8SameDescriptor: (...args): ReturnType<NonNullable<typeof read>> => {
      if (args[0] === join(root, ".npmrc")) throw error;
      if (read === undefined) throw new TypeError("Expected descriptor read");
      return read(...args);
    },
  };
}

function writeManifestText(root: string, content: string): void {
  writeFileSync(join(root, "package.json"), content, "utf8");
}

function writeManifest(root: string, manifest: Readonly<Record<string, unknown>>): void {
  writeManifestText(root, JSON.stringify(manifest));
}

const REGISTRY_INTEGRITY = `sha512-${"A".repeat(86)}==`;

function registryEntry(name: string): Readonly<Record<string, unknown>> {
  return {
    version: "1.3.0",
    resolved: `${DEPENDENCY_APPROVED_REGISTRY}${name}/-/${name}-1.3.0.tgz`,
    integrity: REGISTRY_INTEGRITY,
  };
}

// The lockfile npm 7+ writes (version 3): the workspace's own folder plus what it installs.
function lockfileText(packages: Readonly<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: { "": {}, ...packages },
  });
}

function writeLockfile(root: string, packages?: Readonly<Record<string, unknown>>): void {
  writeFileSync(join(root, "package-lock.json"), lockfileText(packages), "utf8");
}

function writePadLockfile(root: string, version: string): void {
  writeLockfile(root, {
    "": { dependencies: { "left-pad": version } },
    "node_modules/left-pad": {
      ...registryEntry("left-pad"),
      version,
      resolved: `${DEPENDENCY_APPROVED_REGISTRY}left-pad/-/left-pad-${version}.tgz`,
    },
  });
}

// npm's hidden lockfile: the tree an install left behind, which the bootstrap reads back.
function writeInstalledTree(
  root: string,
  packages: Readonly<Record<string, unknown>> = {
    "node_modules/left-pad": registryEntry("left-pad"),
  },
): void {
  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(
    join(root, "node_modules", ".package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages }),
    "utf8",
  );
}

function planFor(root: string): ReturnType<typeof planDependencyBootstrap> {
  return planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);
}

// Termination reaches a fake child through its process group on POSIX and through the child itself
// on Windows. The group kill is stubbed, so the fake child's pid never signals a real process group
// on the host.
function recordTerminationSignals(): {
  readonly sent: (child: {
    readonly pid?: number | undefined;
    readonly killed: readonly string[];
  }) => readonly string[];
  readonly restore: () => void;
} {
  const groupKill = vi.spyOn(process, "kill").mockImplementation(() => true);
  return {
    sent: (child) => [
      ...groupKill.mock.calls.flatMap(([pid, signal]) =>
        child.pid !== undefined && pid === -child.pid && typeof signal === "string" ? [signal] : [],
      ),
      ...child.killed,
    ],
    restore: (): void => {
      groupKill.mockRestore();
    },
  };
}

function bootstrapDepsFor(
  root: string,
  spawn: DependencyBootstrapDeps["spawn"],
): DependencyBootstrapDeps {
  return {
    workspace: workspaceAt(root),
    fs: nodeWorkspaceFs,
    spawn,
    processEnv: process.env,
    now: () => 1_000,
  };
}

describe("planDependencyBootstrap", () => {
  it("never accepts a workspace-written completion marker as install evidence", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writePadLockfile(root, "1.0.0");
    writeInstalledTree(root);
    writeFileSync(join(root, "node_modules", ".keiko-install-complete"), "", "utf8");
    expect(planFor(root).kind).toBe("install");
  });
  it("plans 'none' when the workspace has no package.json", () => {
    const root = tempRoot();
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({ kind: "none" });
  });

  it("plans 'none' when package.json declares no dependencies", () => {
    const root = tempRoot();
    writeManifest(root, { name: "demo", scripts: { test: "vitest run" } });
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({ kind: "none" });
  });

  it("plans 'none' when every declaration section is present but empty", () => {
    const root = tempRoot();
    writeManifest(root, {
      dependencies: {},
      devDependencies: {},
      optionalDependencies: {},
    });
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({ kind: "none" });
  });

  it("refuses with manifest-unreadable when package.json is malformed JSON", () => {
    const root = tempRoot();
    writeManifestText(root, "{ not valid json");
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "refused",
      reason: "manifest-unreadable",
      lockfile: "absent",
    });
  });

  it("refuses with manifest-unreadable when package.json JSON is not a plain object", () => {
    const root = tempRoot();
    writeManifestText(root, JSON.stringify(["dependencies", "not", "an", "object"]));
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "refused",
      reason: "manifest-unreadable",
      lockfile: "absent",
    });
  });

  it("refuses with manifest-unreadable when package.json exceeds the size cap, and still reports a present lockfile", () => {
    const root = tempRoot();
    writeManifestText(root, JSON.stringify({ dependencies: {}, padding: "x".repeat(1_048_577) }));
    writeFileSync(join(root, "package-lock.json"), "{}", "utf8");
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "refused",
      reason: "manifest-unreadable",
      lockfile: "present",
    });
  });

  it("refuses with project-npm-config when a project .npmrc is present", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeFileSync(join(root, ".npmrc"), "registry=https://example.invalid\n", "utf8");
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "refused",
      reason: "project-npm-config",
      lockfile: "absent",
    });
  });

  it("reports the original project npm config read fault without changing its refusal", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeFileSync(join(root, ".npmrc"), "ignore-scripts=true\n");
    const onFailure = vi.fn();
    const error = Object.assign(new Error(`PRIVATE_CONFIG ${root} synthetic-token`), {
      code: "EIO",
    });
    const fs = npmConfigFaultFs(root, error);
    expect(planDependencyBootstrap(workspaceAt(root), fs, onFailure)).toEqual({
      kind: "refused",
      reason: "project-npm-config",
      lockfile: "absent",
    });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      stage: "inspection",
      error,
    });
  });

  it("refuses an unreadable npm config metadata record instead of treating it as absent", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeFileSync(join(root, ".npmrc"), "ignore-scripts=true\n");
    const error = Object.assign(new Error(`PRIVATE_CONFIG ${root} synthetic-token`), {
      code: "EIO",
    });
    const onFailure = vi.fn();
    const fs = {
      ...nodeWorkspaceFs,
      stat: (path: string): ReturnType<typeof nodeWorkspaceFs.stat> => {
        if (path === join(root, ".npmrc")) throw error;
        return nodeWorkspaceFs.stat(path);
      },
    };
    expect(planDependencyBootstrap(workspaceAt(root), fs, onFailure)).toEqual({
      kind: "refused",
      reason: "project-npm-config",
      lockfile: "absent",
    });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      stage: "inspection",
      error: expect.objectContaining({ cause: error }) as unknown,
    });
  });

  it.each(["\n", "\r\n"])(
    "installs a project that opts out of creating a lockfile (%j)",
    (newline) => {
      const root = tempRoot();
      writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
      writeFileSync(
        join(root, ".npmrc"),
        ["; Project settings", "", "package-lock=false", ""].join(newline),
      );
      expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
        kind: "install",
        lockfile: "absent",
      });
    },
  );

  it.each(["npm-shrinkwrap.json", "package-lock.json"])(
    "does not allow npm to ignore an existing %s",
    (file) => {
      const root = tempRoot();
      writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
      writeFileSync(join(root, ".npmrc"), "package-lock=false\n");
      writeFileSync(join(root, file), JSON.stringify({ lockfileVersion: 3, packages: {} }));
      expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toMatchObject({
        kind: "refused",
        reason: "project-npm-config",
      });
    },
  );

  it("keeps an absent project npm config approved and silent", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const onFailure = vi.fn();
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, onFailure)).toEqual({
      kind: "install",
      lockfile: "absent",
    });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("admits script-restricting npm configuration without permitting source or credential overrides", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeFileSync(
      join(root, ".npmrc"),
      "# repository script policy\nstrict-allow-scripts=true\nignore-scripts=true\n",
      "utf8",
    );
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "install",
      lockfile: "absent",
    });
  });

  it.each([
    "package-lock=false\nregistry=https://example.invalid",
    "package-lock=false\nignore-scripts=false",
    "package-lock=false\npackage-lock=true",
    "strict-allow-scripts=false",
    "ignore-scripts=false",
    "registry=https://example.invalid",
    "//registry.npmjs.org/:_authToken=synthetic-value",
    "script-shell=/outside/executable",
    "strict-allow-scripts=${UNTRUSTED_VALUE}",
    "strict-allow-scripts=true\nregistry=https://example.invalid",
  ])("refuses npm configuration outside the closed guard-only settings: %s", (configuration) => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeFileSync(join(root, ".npmrc"), configuration, "utf8");
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toMatchObject({
      kind: "refused",
      reason: "project-npm-config",
    });
  });

  it("plans 'install' when dependencies are declared and the installed-tree marker is absent", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "install",
      lockfile: "absent",
    });
  });

  it("reports lockfile 'present' in an install plan when a root lockfile already exists", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writePadLockfile(root, "1.0.0");
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "install",
      lockfile: "present",
    });
  });

  it.each(["host-shell", "verification-steps"] as const)(
    "checks npm-shrinkwrap before package-lock for %s",
    (consumer) => {
      const root = tempRoot();
      const dependencies = { "left-pad": "1.3.0" };
      writeManifest(root, { dependencies });
      const shrinkwrap = join(root, "npm-shrinkwrap.json");
      const plan = (): ReturnType<typeof planDependencyBootstrap> =>
        planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, undefined, consumer);
      writePadLockfile(root, "1.0.0");
      writeFileSync(shrinkwrap, lockfileText({ "": { dependencies } }));
      expect(plan()).toMatchObject({ kind: "install", lockfile: "present" });

      writePadLockfile(root, "1.3.0");
      writeFileSync(shrinkwrap, lockfileText({ "": { dependencies: { "left-pad": "1.0.0" } } }));
      expect(plan()).toMatchObject({ kind: "refused", reason: "lockfile-mismatch" });
    },
  );

  it.each(["host-shell", "verification-steps"] as const)(
    "checks added and removed workspace members for %s",
    (consumer) => {
      const root = tempRoot();
      const dependencies = { "left-pad": "1.3.0" };
      const workspaces = ["packages/*", "!packages/{skip,legacy}"];
      writeManifest(root, { dependencies, workspaces });
      for (const name of ["a", "skip"]) {
        const path = join(root, "packages", name);
        mkdirSync(path, { recursive: true });
        writeManifest(path, { name, version: "1.0.0" });
      }
      writeLockfile(root, {
        "": { dependencies, workspaces },
        "packages/a": { name: "a", version: "1.0.0" },
        "node_modules/a": { resolved: "packages/a", link: true },
      });
      const plan = (): ReturnType<typeof planDependencyBootstrap> =>
        planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, undefined, consumer);
      expect(plan()).toMatchObject({ kind: "install", lockfile: "present" });

      const added = join(root, "packages", "b");
      mkdirSync(added);
      writeManifest(added, { name: "b", version: "1.0.0", dependencies: { "left-pad": "1.3.0" } });
      expect(plan()).toMatchObject({ kind: "refused", reason: "lockfile-mismatch" });

      rmSync(added, { recursive: true });
      rmSync(join(root, "packages", "a"), { recursive: true });
      expect(plan()).toMatchObject({ kind: "refused", reason: "lockfile-mismatch" });
    },
  );

  it.each([
    { workspaces: ["packages/k*", "!packages/??"], dir: "keep" },
    { workspaces: ["packages/KEIKO-*"], dir: "keiko-a" },
    { workspaces: ["packages/*", "!packages/keep/", "packages/keep"], dir: "keep" },
  ])(
    "accepts npm's root-only lockfile for workspace patterns $workspaces",
    ({ workspaces, dir }) => {
      const root = tempRoot();
      const dependencies = { "left-pad": "1.3.0" };
      writeManifest(root, { dependencies, workspaces });
      const member = join(root, "packages", dir);
      mkdirSync(member, { recursive: true });
      writeManifest(member, { name: dir, version: "1.0.0" });
      writeLockfile(root, { "": { dependencies, workspaces } });

      expect(planFor(root)).toMatchObject({ kind: "install", lockfile: "present" });
    },
  );

  it("adopts npm's partial positive match after case-insensitive folder discovery", () => {
    const root = tempRoot();
    const dependencies = { "left-pad": "1.3.0" };
    const workspaces = ["packages/KEIKO-*", "packages/keiko-a/subfolder"];
    writeManifest(root, { dependencies, workspaces });
    const member = join(root, "packages", "keiko-a");
    mkdirSync(member, { recursive: true });
    writeManifest(member, { name: "keiko-a", version: "1.0.0" });
    // npm's glob folds case on macOS and Windows. The later exact-order filter admits
    // the discovered parent as a partial match to the second positive pattern.
    const members =
      process.platform === "darwin" || process.platform === "win32"
        ? {
            "packages/keiko-a": { name: "keiko-a", version: "1.0.0" },
            "node_modules/keiko-a": { resolved: "packages/keiko-a", link: true },
          }
        : {};
    writeLockfile(root, { "": { dependencies, workspaces }, ...members });

    expect(planFor(root)).toMatchObject({ kind: "install", lockfile: "present" });
  });

  it("uses the lockfile location for a workspace alias but reads its contained manifest", () => {
    const root = tempRoot();
    const dependencies = { "left-pad": "1.3.0" };
    const workspaces = ["packages/*"];
    writeManifest(root, { dependencies, workspaces });
    const target = join(root, "physical");
    mkdirSync(target);
    mkdirSync(join(root, "packages"));
    symlinkSync(target, join(root, "packages", "alias"), "junction");
    writeManifest(target, { name: "alias", version: "1.0.0", dependencies });
    writeLockfile(root, {
      "": { dependencies, workspaces },
      "packages/alias": { name: "alias", version: "1.0.0", dependencies },
      "node_modules/alias": { resolved: "packages/alias", link: true },
    });
    expect(planFor(root)).toMatchObject({ kind: "install", lockfile: "present" });

    writeManifest(target, {
      name: "alias",
      version: "1.0.0",
      dependencies: { "left-pad": "1.0.0" },
    });
    expect(planFor(root)).toMatchObject({ kind: "refused", reason: "lockfile-mismatch" });
  });

  it("checks a changed root workspaces declaration even when the member list is identical", () => {
    const root = tempRoot();
    const dependencies = { "left-pad": "1.3.0" };
    writeManifest(root, { dependencies, workspaces: ["packages/*"] });
    writeLockfile(root, { "": { dependencies, workspaces: ["tools/*"] } });
    expect(planFor(root)).toMatchObject({ kind: "refused", reason: "lockfile-mismatch" });
  });

  it("reuses only a completed bootstrap bound to unchanged installed entries and inputs", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writePadLockfile(root, "1.0.0");
    writeInstalledTree(root);

    const base = new Date("2024-01-01T00:00:00.000Z");
    const installedAt = new Date(base.getTime() + 60_000);
    utimesSync(join(root, "package.json"), base, base);
    utimesSync(join(root, "package-lock.json"), base, base);
    utimesSync(join(root, "node_modules", ".package-lock.json"), installedAt, installedAt);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const outcome = await runDependencyBootstrap(
      { kind: "install", lockfile: "present" },
      bootstrapDepsFor(root, rec.fn),
    );
    expect(outcome.summary.completionRecorded).toBe(true);

    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "current",
      lockfile: "present",
    });
  });

  it("plans 'install' when the manifest was modified after the installed-tree marker", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeInstalledTree(root);

    const installedAt = new Date("2024-01-01T00:00:00.000Z");
    const manifestTouchedAt = new Date(installedAt.getTime() + 60_000);
    utimesSync(join(root, "node_modules", ".package-lock.json"), installedAt, installedAt);
    utimesSync(join(root, "package.json"), manifestTouchedAt, manifestTouchedAt);

    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toEqual({
      kind: "install",
      lockfile: "absent",
    });
  });
});

// The install keeps host network, so every source npm would contact is checked before it runs
// (CodeRabbit review, PR #3452: CWE-918 and CWE-494).
describe("planDependencyBootstrap — dependency sources", () => {
  it.each([
    ["dependencies", "http://registry.internal.example/left-pad-1.3.0.tgz"],
    ["dependencies", "https://example.com/left-pad-1.3.0.tgz"],
    ["dependencies", "http://169.254.169.254/latest/meta-data"],
    ["devDependencies", "git+ssh://git@github.com/owner/repo.git"],
    ["devDependencies", "github:owner/repo"],
    ["optionalDependencies", "owner/repo"],
    ["peerDependencies", "git@github.com:owner/repo.git"],
    ["dependencies", "file:../outside"],
    ["dependencies", "./vendor/left-pad"],
    ["dependencies", "."],
    ["dependencies", "left-pad-1.3.0.tgz"],
    ["dependencies", "npm:left-pad@github:owner/repo"],
  ])(
    "refuses a %s specifier %j that names a location instead of the registry",
    (section, specifier) => {
      const root = tempRoot();
      writeManifest(root, {
        devDependencies: { typescript: "^6.0.3" },
        [section]: { probe: specifier },
      });
      expect(planFor(root)).toEqual({
        kind: "refused",
        reason: "unapproved-source",
        lockfile: "absent",
      });
    },
  );

  it.each([
    "1.3.0",
    "^6.0.3",
    "~1.2.3",
    ">=1.0.0 <2.0.0 || 3.x",
    "latest",
    "*",
    "",
    "1.0.0-beta.1+build.5",
    "npm:left-pad@^1.3.0",
    "npm:@scope/left-pad@1.3.0",
  ])("plans an install for the registry specifier %j", (specifier) => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { probe: specifier } });
    expect(planFor(root)).toEqual({ kind: "install", lockfile: "absent" });
  });

  it.each([
    [
      "an override naming a tarball URL",
      { overrides: { "left-pad": "http://registry.internal.example/x.tgz" } },
    ],
    [
      "a nested override naming a Git remote",
      { overrides: { react: { "left-pad": "github:owner/repo" } } },
    ],
    ["a workspace pattern leaving the workspace", { workspaces: ["../outside/*"] }],
    ["an absolute workspace pattern", { workspaces: ["/srv/packages/*"] }],
    [
      "a workspaces field npm cannot read as patterns",
      { workspaces: { packages: ["packages/*"] } },
    ],
  ])("refuses %s", (_label, fields) => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" }, ...fields });
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "unapproved-source",
      lockfile: "absent",
    });
  });

  it("plans an install for registry overrides, a dependency reference and contained workspaces", () => {
    const root = tempRoot();
    writeManifest(root, {
      dependencies: { "left-pad": "1.3.0" },
      overrides: { react: "18.3.1", "left-pad": { "is-number": "$left-pad" } },
      workspaces: ["packages/*", "./tools/cli"],
    });
    expect(planFor(root)).toEqual({ kind: "install", lockfile: "absent" });
  });

  it("plans an install when every lockfile entry is the workspace, a link, a bundle or the registry", () => {
    const root = tempRoot();
    writeManifest(root, {
      dependencies: { "left-pad": "1.3.0" },
      workspaces: ["packages/*"],
    });
    const member = join(root, "packages", "app");
    mkdirSync(member, { recursive: true });
    writeManifest(member, { name: "app", version: "1.0.0" });
    writeLockfile(root, {
      "": { dependencies: { "left-pad": "1.3.0" }, workspaces: ["packages/*"] },
      "packages/app": { version: "1.0.0" },
      "node_modules/app": { resolved: "packages/app", link: true },
      "node_modules/left-pad": registryEntry("left-pad"),
      "node_modules/left-pad/node_modules/bundled": {
        version: "1.0.0",
        inBundle: true,
      },
      "node_modules/unresolved": {
        version: "1.0.0",
        integrity: REGISTRY_INTEGRITY,
      },
    });
    expect(planFor(root)).toEqual({ kind: "install", lockfile: "present" });
  });

  const registryUrl = `${DEPENDENCY_APPROVED_REGISTRY}left-pad/-/left-pad-1.3.0.tgz`;
  it.each([
    ["a cleartext URL", { resolved: registryUrl.replace("https:", "http:") }],
    [
      "another host",
      {
        resolved: "https://registry.internal.example/left-pad/-/left-pad-1.3.0.tgz",
      },
    ],
    ["a user in the URL", { resolved: registryUrl.replace("https://", "https://operator@") }],
    ["a non-default port", { resolved: registryUrl.replace(".org/", ".org:8443/") }],
    ["a Git remote", { resolved: "git+ssh://git@github.com/owner/repo.git#0123abc" }],
    ["no integrity", { integrity: undefined }],
    ["a malformed integrity", { integrity: "md5-0123" }],
  ])("refuses a lockfile entry with %s", (_label, override) => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    writeLockfile(root, {
      "node_modules/left-pad": { ...registryEntry("left-pad"), ...override },
    });
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "unapproved-source",
      lockfile: "present",
    });
  });

  it.each([
    [
      "a link leaving the workspace",
      { "node_modules/app": { resolved: "../outside", link: true } },
    ],
    [
      "an install location leaving the workspace",
      { "node_modules/../../outside": registryEntry("x") },
    ],
    ["a workspace folder with a source", { "packages/app": registryEntry("app") }],
  ])("refuses a lockfile with %s", (_label, packages) => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    writeLockfile(root, packages);
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "unapproved-source",
      lockfile: "present",
    });
  });

  it.each([
    ["an empty object", "{}"],
    ["a version-1 lockfile", JSON.stringify({ lockfileVersion: 1, dependencies: {} })],
    ["malformed JSON", "{ not json"],
    ["packages that are not an object", JSON.stringify({ lockfileVersion: 3, packages: [] })],
  ])("refuses a lockfile that is %s as unreadable", (_label, text) => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    writeFileSync(join(root, "package-lock.json"), text, "utf8");
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "lockfile-unreadable",
      lockfile: "present",
    });
  });

  it("checks npm-shrinkwrap.json as it checks package-lock.json", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    writeFileSync(
      join(root, "npm-shrinkwrap.json"),
      lockfileText({
        "node_modules/left-pad": {
          ...registryEntry("left-pad"),
          resolved: "http://registry.internal.example/x.tgz",
        },
      }),
      "utf8",
    );
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "unapproved-source",
      lockfile: "present",
    });
  });

  it("refuses a current installed tree that names an unapproved source instead of running against it", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    writeInstalledTree(root, {
      "node_modules/left-pad": {
        ...registryEntry("left-pad"),
        resolved: "http://registry.internal.example/x.tgz",
      },
    });
    const base = new Date("2024-01-01T00:00:00.000Z");
    const installedAt = new Date(base.getTime() + 60_000);
    utimesSync(join(root, "package.json"), base, base);
    utimesSync(join(root, "node_modules", ".package-lock.json"), installedAt, installedAt);

    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "unapproved-source",
      lockfile: "absent",
    });
  });
});

// npm installs what each workspace member declares, from the member's own manifest (PR #3452
// review): the rule that holds for the root holds there, before npm runs.
describe("planDependencyBootstrap — workspace members", () => {
  function writeMember(
    root: string,
    folder: string,
    manifest: Readonly<Record<string, unknown>>,
  ): void {
    mkdirSync(join(root, folder), { recursive: true });
    writeManifest(join(root, folder), manifest);
  }

  it.each([
    ["dependencies", "file:../../outside"],
    ["devDependencies", "./vendor/tool"],
    ["optionalDependencies", "left-pad-1.3.0.tgz"],
    ["peerDependencies", "https://example.com/left-pad-1.3.0.tgz"],
    ["dependencies", "github:owner/repo"],
  ])("refuses a workspace member whose %s names the location %j", (section, specifier) => {
    const root = tempRoot();
    writeManifest(root, {
      dependencies: { "left-pad": "1.3.0" },
      workspaces: ["packages/*"],
    });
    writeMember(root, "packages/a", {
      name: "a",
      dependencies: { "left-pad": "1.3.0" },
    });
    writeMember(root, "packages/b", {
      name: "b",
      [section]: { probe: specifier },
    });
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "unapproved-source",
      lockfile: "absent",
    });
  });

  it("plans an install when every member it reaches names registry specifiers", () => {
    const root = tempRoot();
    writeManifest(root, {
      devDependencies: { typescript: "^6.0.3" },
      workspaces: ["packages/*", "tools/**"],
    });
    writeMember(root, "packages/a", {
      name: "a",
      dependencies: { "left-pad": "1.3.0", b: "*" },
    });
    writeMember(root, "tools/cli/deep", {
      name: "deep",
      devDependencies: { vitest: "^4.1.0" },
    });
    mkdirSync(join(root, "packages", "not-a-package"));
    // npm never installs from what it does not reach: node_modules and dot-folders.
    writeMember(root, "tools/node_modules/x", {
      name: "x",
      dependencies: { y: "file:../y" },
    });
    writeMember(root, "tools/.cache/x", {
      name: "x",
      dependencies: { y: "file:../y" },
    });
    expect(planFor(root)).toEqual({ kind: "install", lockfile: "absent" });
  });

  it("reports an unresolved workspace root through the installation inspection", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" }, workspaces: ["packages/*"] });
    const error = new Error("Cannot identify the root");
    const fs = {
      ...nodeWorkspaceFs,
      realPath: (): never => {
        throw error;
      },
    };
    const onFailure = vi.fn();
    expect(planDependencyBootstrap(workspaceAt(root), fs, onFailure)).toMatchObject({
      kind: "refused",
      reason: "workspaces-unresolved",
    });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ stage: "inspection", error });
  });

  it("refuses a workspace member manifest it cannot read", () => {
    const root = tempRoot();
    writeManifest(root, {
      dependencies: { "left-pad": "1.3.0" },
      workspaces: ["packages/*"],
    });
    mkdirSync(join(root, "packages", "a"), { recursive: true });
    writeManifestText(join(root, "packages", "a"), "{ not json");
    expect(planFor(root)).toEqual({
      kind: "refused",
      reason: "manifest-unreadable",
      lockfile: "absent",
    });
  });

  it.each(["packages/{a,b}", "packages/?", "packages/[ab]", "packages/@(a|b)"])(
    "refuses workspaces it cannot resolve to their members: %j",
    (pattern) => {
      const root = tempRoot();
      writeManifest(root, {
        dependencies: { "left-pad": "1.3.0" },
        workspaces: [pattern],
      });
      expect(planFor(root)).toEqual({
        kind: "refused",
        reason: "workspaces-unresolved",
        lockfile: "absent",
      });
    },
  );
});

describe("npmInstallRoot", () => {
  it("reports a package folder it cannot read and leaves the install there", () => {
    const error = Object.assign(new Error("denied"), { code: "EACCES" });
    const onFailure = vi.fn();
    const fs: WorkspaceFs = {
      ...nodeWorkspaceFs,
      realPath: () => {
        throw error;
      },
    };
    const root = join(tmpdir(), "keiko-install-root");
    expect(npmInstallRoot(root, "packages/ui", fs, onFailure)).toBe(join(root, "packages/ui"));
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ stage: "inspection", error });
  });
});

describe("runDependencyBootstrap — settled plans (no spawn)", () => {
  it("settles 'none' without spawning", async () => {
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(
      { kind: "none" },
      bootstrapDepsFor(tempRoot(), rec.fn),
    );
    expect(outcome).toEqual({
      summary: {
        state: "none",
        lockfile: "absent",
        exitCode: null,
        durationMs: 0,
      },
    });
    expect(rec.calls()).toHaveLength(0);
  });

  it("settles an authenticated current receipt without spawning again", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writePadLockfile(root, "1.0.0");
    writeInstalledTree(root);
    const installed = recordingSpawn();
    scriptChildClose(installed.child, { exitCode: 0 });
    await runDependencyBootstrap(planFor(root), bootstrapDepsFor(root, installed.fn));
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(planFor(root), bootstrapDepsFor(root, rec.fn));
    expect(outcome).toEqual({
      summary: {
        state: "current",
        lockfile: "present",
        exitCode: null,
        durationMs: 0,
        completionReceipt: "current",
        completionRecorded: true,
      },
    });
    expect(rec.calls()).toHaveLength(0);
  });

  it("settles 'refused' (project-npm-config) without spawning, with a fixed redacted detail", async () => {
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(
      { kind: "refused", reason: "project-npm-config", lockfile: "absent" },
      bootstrapDepsFor(tempRoot(), rec.fn),
    );
    expect(outcome).toEqual({
      summary: {
        state: "refused",
        lockfile: "absent",
        exitCode: null,
        durationMs: 0,
        detail: "project npm config present; dependency installation refused",
        refusalReason: "project-npm-config",
      },
    });
    expect(rec.calls()).toHaveLength(0);
  });

  it("settles 'refused' (manifest-unreadable) without spawning", async () => {
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(
      { kind: "refused", reason: "manifest-unreadable", lockfile: "present" },
      bootstrapDepsFor(tempRoot(), rec.fn),
    );
    expect(outcome.summary.detail).toBe("package.json unreadable; dependency installation refused");
    expect(outcome.summary.refusalReason).toBe("manifest-unreadable");
    expect(rec.calls()).toHaveLength(0);
  });

  it("settles 'refused' (workspaces-unresolved) without spawning, with its fixed detail", async () => {
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(
      { kind: "refused", reason: "workspaces-unresolved", lockfile: "absent" },
      bootstrapDepsFor(tempRoot(), rec.fn),
    );
    expect(outcome.summary.detail).toBe(
      "a workspaces pattern cannot be resolved to its members; dependency installation refused",
    );
    expect(rec.calls()).toHaveLength(0);
  });
});

describe("runDependencyBootstrap — install exec outcomes", () => {
  it("spawns npm with the exact DEPENDENCY_INSTALL_ARGS argv and maps exit 0 to installed", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const plan = planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);
    expect(plan).toEqual({ kind: "install", lockfile: "absent" });

    writeInstalledTree(root); // npm's hidden lockfile, as the (faked) install leaves it

    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      stdout: "added 1 package in 400ms\n",
      exitCode: 0,
    });
    const outcome = await runDependencyBootstrap(plan, bootstrapDepsFor(root, rec.fn));

    expect(rec.calls()).toHaveLength(1);
    // The resolved executable is an absolute, host-specific path (matches the "node" step's own
    // toMatch pattern in orchestrator.test.ts), never the bare "npm" the plan/summary carry.
    expect(rec.calls()[0]?.command).toMatch(/npm/u);
    expect(rec.calls()[0]?.args).toEqual(DEPENDENCY_INSTALL_ARGS);
    expect(DEPENDENCY_INSTALL_ARGS).toContain("--ignore-scripts");
    expect(outcome.summary).toEqual({
      state: "installed",
      completionReceipt: "missing",
      completionRecorded: true,
      // The faked npm wrote no package, so its record was not renewed.
      recordKept: false,
      lockfile: "absent",
      exitCode: 0,
      durationMs: expect.any(Number) as number,
      egress: { allowed: 0, refused: 0 },
    });
    expect(outcome.excerpt).toBeUndefined();
  });

  it("reports lockfile 'created' when the install writes package-lock.json before exiting", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const plan = planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);
    expect(plan).toEqual({ kind: "install", lockfile: "absent" });
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(
      plan,
      bootstrapDepsFor(root, (...args) => {
        // npm creates both lockfiles during the install.
        writePadLockfile(root, "1.0.0");
        writeInstalledTree(root);
        scriptChildClose(rec.child, { stdout: "added 1 package\n", exitCode: 0 });
        return rec.fn(...args);
      }),
    );

    expect(outcome.summary.state).toBe("installed");
    expect(outcome.summary.lockfile).toBe("created");
  });

  // A registry package may itself name a URL or Git source; npm fetches it and records it in the
  // tree it installs. The fetch cannot be prevented, but no step ever runs against what it brought.
  it("refuses an installed tree that names an unapproved source, so no step runs against it", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    const plan = planFor(root);
    expect(plan).toEqual({ kind: "install", lockfile: "absent" });
    // A previous tree's marker is visible to preflight. The new source appears only during npm.
    writeInstalledTree(root);
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(
      plan,
      bootstrapDepsFor(root, (...args) => {
        writeInstalledTree(root, {
          "node_modules/left-pad": registryEntry("left-pad"),
          "node_modules/left-pad/node_modules/inner": {
            version: "1.0.0",
            resolved: "http://registry.internal.example/inner-1.0.0.tgz",
            integrity: REGISTRY_INTEGRITY,
          },
        });
        scriptChildClose(rec.child, { stdout: "added 2 packages\n", exitCode: 0 });
        return rec.fn(...args);
      }),
    );

    expect(outcome.summary).toEqual({
      state: "refused",
      completionReceipt: "missing",
      completionRecorded: false,
      recordKept: false,
      lockfile: "absent",
      exitCode: 0,
      durationMs: expect.any(Number) as number,
      detail: expect.stringContaining("approved HTTPS registry") as string,
      egress: { allowed: 0, refused: 0 },
      refusalReason: "installed-unapproved-source",
    });
    expect(outcome.excerpt).toBeUndefined();
  });

  it("refuses an install that left no installed-tree lockfile to check", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    const plan = planFor(root);

    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "added 1 package\n", exitCode: 0 });
    const outcome = await runDependencyBootstrap(plan, bootstrapDepsFor(root, rec.fn));

    expect(outcome.summary.state).toBe("refused");
    expect(outcome.summary.detail).toContain("lockfile");
    expect(outcome.summary.refusalReason).toBe("installed-lockfile-unreadable");
  });

  it("maps a non-zero npm exit to failed, with a redacted excerpt of the captured output", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const plan = planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);

    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      stderr: "npm ERR! network failure\n",
      exitCode: 1,
    });
    const outcome = await runDependencyBootstrap(plan, bootstrapDepsFor(root, rec.fn));

    expect(outcome.summary.state).toBe("failed");
    expect(outcome.summary.exitCode).toBe(1);
    expect(outcome.summary.lockfile).toBe("absent");
    expect(outcome.summary.detail).toBe("npm install failed (exit 1)");
    expect(outcome.excerpt).toBe("npm ERR! network failure");
  });

  it("retries after npm leaves a current-looking hidden lockfile but exits unsuccessfully", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const plan = planFor(root);
    writeInstalledTree(root);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      stderr: "npm ERR! incomplete install\n",
      exitCode: 1,
    });

    const outcome = await runDependencyBootstrap(plan, bootstrapDepsFor(root, rec.fn));

    expect(outcome.summary.state).toBe("failed");
    expect(planFor(root)).toEqual({ kind: "install", lockfile: "absent" });
  });

  it("never lets a failed summary carry the raw child output beyond the redacted excerpt", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const plan = planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);
    const secretToken = "ghp_" + "A".repeat(36);

    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      stderr: `npm ERR! auth failed token=${secretToken}\n`,
      exitCode: 1,
    });
    const outcome = await runDependencyBootstrap(plan, bootstrapDepsFor(root, rec.fn));

    expect(JSON.stringify(outcome.summary)).not.toContain(secretToken);
    expect(outcome.excerpt).not.toContain(secretToken);
    expect(outcome.excerpt).toContain("[REDACTED]");
  });

  // Coding Workbench run 15/16 (ADR-0043 D17): an install that never exits within the wall-time
  // ceiling must not silently hang the verification tool. `runCommand` (keiko-tools) enforces the
  // ceiling via its own internal timer, so a fake child that never emits "close" on its own lets
  // fake timers drive that ceiling deterministically instead of waiting DEPENDENCY_INSTALL_LIMITS
  // .wallTimeMs (240s) of real time.
  it("settles an npm install that outlives its wall-time ceiling as timed-out", async () => {
    vi.useFakeTimers();
    const signals = recordTerminationSignals();
    try {
      const root = tempRoot();
      writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
      const plan = planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);

      const rec = recordingSpawn(); // never closes on its own
      const terminations: unknown[] = [];
      const pending = runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        onTerminated: (evidence) => {
          terminations.push(evidence);
        },
      });
      await vi.advanceTimersByTimeAsync(DEPENDENCY_INSTALL_LIMITS.wallTimeMs);
      expect(signals.sent(rec.child)).toContain("SIGTERM");
      // The ceiling's own SIGTERM does not make a stub child exit; emulate it dying afterwards,
      // mirroring keiko-tools/src/exec.test.ts's "times out and rejects" fake-child pattern.
      rec.child.emit("close", null, "SIGTERM");
      const outcome = await pending;

      expect(outcome.summary.exitCode).toBeNull();
      // The boundary rejects on its own ceiling; the summary names that, not a generic failure.
      expect(outcome.summary.state).toBe("timed-out");
      // The ceiling's kill reaches the termination evidence seam every governed step reports
      // through: exactly one decision, attributed to the wall-time ceiling.
      expect(terminations).toEqual([expect.objectContaining({ reason: "timeout" })]);
    } finally {
      signals.restore();
      vi.useRealTimers();
    }
  });

  // The run going away aborts the install; the summary says it was cancelled, not that npm failed.
  it("settles an npm install aborted by its run as cancelled", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    const plan = planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);
    const controller = new AbortController();
    const signals = recordTerminationSignals();
    try {
      const rec = recordingSpawn(); // never closes on its own
      const terminations: unknown[] = [];
      const pending = runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        signal: controller.signal,
        onTerminated: (evidence) => {
          terminations.push(evidence);
        },
      });
      // npm starts once the egress proxy is listening; the run goes away while it runs.
      await vi.waitFor(() => {
        expect(rec.calls()).toHaveLength(1);
      });
      controller.abort();
      // The abort must reach the child before it closes: an implementation that ignored the signal
      // would still read "cancelled" off the aborted signal once the child closed on its own
      // (CodeRabbit review, PR #3452).
      await vi.waitFor(() => {
        expect(signals.sent(rec.child)).toContain("SIGTERM");
      });
      rec.child.emit("close", null, "SIGTERM");
      const outcome = await pending;

      expect(outcome.summary.exitCode).toBeNull();
      expect(outcome.summary.state).toBe("cancelled");
      expect(terminations).toEqual([expect.objectContaining({ reason: "abort" })]);
    } finally {
      signals.restore();
    }
  });
});

// The install's egress (ADR-0043 D17): npm reaches the network only through the registry egress
// proxy, which the bootstrap starts, hands to npm through its pinned environment, counts and closes.
describe("runDependencyBootstrap — registry egress", () => {
  function fakeEgressProxy(
    counts = { allowed: 0, refused: 0 },
    fault?: string,
  ): RegistryEgressProxy & { readonly closed: () => number } {
    let closed = 0;
    return {
      url: "http://127.0.0.1:4873",
      credential: "f".repeat(64),
      counts: () => counts,
      refusedUnusableScope: () => false,
      // Other local processes knocked and were refused: never the install's egress (#4673).
      unauthenticated: () => 2,
      fault: () => fault,
      close: (): Promise<void> => {
        closed += 1;
        return Promise.resolve();
      },
      closed: () => closed,
    };
  }

  let report: Parameters<
    NonNullable<DependencyBootstrapDeps["startEgressProxy"]>
  >[0]["onUnreachable"];
  let refused: () => void;

  function installPlan(root: string): ReturnType<typeof planDependencyBootstrap> {
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    return planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs);
  }

  async function completedFixture(root: string): Promise<void> {
    const plan = installPlan(root);
    writeInstalledTree(root);
    mkdirSync(join(root, "node_modules", "left-pad"));
    writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "original");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(outcome.summary.completionRecorded).toBe(true);
    expect(planFor(root).kind).toBe("current");
    expect(existsSync(join(root, "node_modules", ".keiko-install-complete"))).toBe(false);
  }

  it.each(["stat", "marker-stat", "read-directory", "identity", "timestamp", "limit"])(
    "refuses inconclusive %s inspection without reinstalling",
    async (fault) => {
      const root = tempRoot();
      await completedFixture(root);
      const onFailure = vi.fn();
      const target =
        fault === "marker-stat"
          ? join(root, "node_modules", ".package-lock.json")
          : join(root, "node_modules", "left-pad", "index.js");
      const fs = {
        ...nodeWorkspaceFs,
        stat: (path: string): ReturnType<typeof nodeWorkspaceFs.stat> => {
          const value = nodeWorkspaceFs.stat(path);
          if (path !== target) return value;
          if (fault === "stat" || fault === "marker-stat")
            throw Object.assign(new Error("PRIVATE_ENTRY"), { code: "EACCES" });
          if (fault === "identity") {
            const { fileIdentity: _identity, ...rest } = value;
            return rest;
          }
          if (fault === "timestamp") {
            const { ctimeNs: _time, ...rest } = value;
            return rest;
          }
          return value;
        },
        readDir: (path: string, limit?: number): ReturnType<typeof nodeWorkspaceFs.readDir> => {
          if (fault === "read-directory") throw new Error("PRIVATE_DIRECTORY");
          const entries = nodeWorkspaceFs.readDir(path, limit);
          return fault === "limit"
            ? Array.from({ length: 100_000 }, () => ({
                name: "entry",
                isDirectory: false,
                isFile: true,
                isSymbolicLink: false,
              }))
            : entries;
        },
      };
      const plan = planDependencyBootstrap(workspaceAt(root), fs, onFailure);
      expect(plan).toMatchObject({
        kind: "refused",
        reason: "install-inspection-unavailable",
      });
      const code =
        fault === "limit"
          ? "DEPENDENCY_TREE_LIMIT"
          : fault === "identity" || fault === "timestamp"
            ? "DEPENDENCY_TREE_IDENTITY_UNAVAILABLE"
            : "DEPENDENCY_TREE_UNREADABLE";
      expect(onFailure).toHaveBeenCalledWith({
        stage: "inspection",
        error: expect.objectContaining({ code }) as unknown,
      });
      const rec = recordingSpawn();
      const result = await runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        fs,
      });
      expect(result.summary.state).toBe("refused");
      expect(rec.calls()).toHaveLength(0);
    },
  );

  it.each(["modify", "delete", "manifest", "lockfile"])(
    "invalidates a private receipt after %s even with restored mtime",
    async (mutation) => {
      const root = tempRoot();
      await completedFixture(root);
      const file = join(root, "node_modules", "left-pad", "index.js");
      const prior = statSync(file);
      if (mutation === "modify") {
        writeFileSync(file, "modified");
        utimesSync(file, prior.atime, prior.mtime);
      } else if (mutation === "delete") rmSync(file);
      else if (mutation === "manifest")
        writeManifest(root, { dependencies: { "left-pad": "1.1.0" } });
      else writePadLockfile(root, "1.0.0");
      expect(planFor(root).kind).toBe("install");
    },
  );

  it.each(["directory", "file"])("rejects a post-install outside %s link", async (kind) => {
    const root = tempRoot();
    const outside = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    mkdirSync(join(root, "node_modules", "left-pad"));
    writeFileSync(join(outside, "index.js"), "PRIVATE_EXTERNAL_CODE");
    const rec = recordingSpawn();
    const onFailure = vi.fn();
    const result = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, (...args) => {
        const pkg = join(root, "node_modules", "left-pad");
        if (kind === "directory") rmSync(pkg, { recursive: true });
        symlinkSync(
          kind === "directory" ? outside : join(outside, "index.js"),
          kind === "directory" ? pkg : join(pkg, "index.js"),
          kind === "directory" ? "junction" : "file",
        );
        scriptChildClose(rec.child, { exitCode: 0 });
        return rec.fn(...args);
      }),
      onFailure,
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(result.summary).toMatchObject({
      state: "failed",
      completionRecorded: false,
    });
    expect(onFailure).toHaveBeenCalledWith({
      stage: "post-proxy",
      error: expect.objectContaining({
        code: "DEPENDENCY_TREE_DIRECTORY_UNSAFE",
      }) as unknown,
    });
  });

  it("fingerprints contained workspace and executable links, including their target changes", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    const member = join(root, "packages", "member");
    mkdirSync(member, { recursive: true });
    writeFileSync(join(member, "index.js"), "original");
    symlinkSync(member, join(root, "node_modules", "left-pad"), "junction");
    mkdirSync(join(root, "node_modules", ".bin"));
    symlinkSync(join(member, "index.js"), join(root, "node_modules", ".bin", "tool"), "file");
    symlinkSync(join(root, "node_modules"), join(member, "cycle"), "junction");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const result = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(result.summary.completionRecorded).toBe(true);
    expect(planFor(root).kind).toBe("current");
    const target = join(member, "index.js");
    const prior = statSync(target);
    writeFileSync(target, "modified");
    utimesSync(target, prior.atime, prior.mtime);
    expect(planFor(root).kind).toBe("install");
  });

  // #4885: npm met an untrusted certificate or a refused proxy with minutes of silent retries.
  it.each([
    ["registry-certificate-untrusted", "NODE_EXTRA_CA_CERTS"],
    ["registry-certificate-invalid", "has expired"],
    ["registry-tls-mismatch", "does not speak TLS"],
    ["registry-proxy-refused", "company proxy refused"],
    ["registry-proxy-unreachable", "company proxy that leads"],
    ["registry-unreachable", "npm registry did not answer"],
  ] as const)("ends npm at once and says why: %s", async (reason, words) => {
    const root = tempRoot();
    const rec = recordingSpawn(); // retries forever: never closes on its own
    const signals = recordTerminationSignals();
    const failure = Object.assign(new Error("seen"), { code: "SEEN" });
    const onFailure = vi.fn();
    try {
      const outcome = await runDependencyBootstrap(installPlan(root), {
        ...bootstrapDepsFor(root, (...args) => {
          const child = rec.fn(...args);
          queueMicrotask(() => {
            report({ reason, error: failure, scoped: reason === "registry-unreachable" });
            rec.child.emit("close", null, "SIGTERM");
          });
          return child;
        }),
        onFailure,
        startEgressProxy: ({ onUnreachable }) => {
          report = onUnreachable;
          return Promise.resolve(fakeEgressProxy({ allowed: 1, refused: 0 }));
        },
      });
      expect(signals.sent(rec.child)).toContain("SIGTERM");
      expect(outcome.summary).toMatchObject({
        state: "refused",
        refusalReason: reason,
        egress: { allowed: 1, refused: 0 },
      });
      expect(outcome.summary.detail).toContain(words);
      expect(outcome.summary.detail?.endsWith("for a single package scope")).toBe(
        reason === "registry-unreachable",
      );
      // The log names what the check saw, never a cancelled npm.
      expect(onFailure.mock.calls).toEqual([[{ stage: "registry", error: failure }]]);
      expect(planFor(root).kind).toBe("install");
    } finally {
      signals.restore();
    }
  });

  it("keeps an install that finished before the check of the registry ended", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, (...args) => {
        const child = rec.fn(...args);
        queueMicrotask(() => {
          rec.child.emit("close", 0, null);
          report({ reason: "registry-unreachable", error: new Error("late"), scoped: false });
        });
        return child;
      }),
      startEgressProxy: ({ onUnreachable }) => {
        report = onUnreachable;
        return Promise.resolve(fakeEgressProxy({ allowed: 1, refused: 0 }));
      },
    });
    expect(outcome.summary.state).toBe("installed");
  });

  it.each([
    [false, "egress-destination-refused", "a source other than the approved"],
    [true, "registry-scope-unusable", "package scope that the governed install cannot use"],
  ] as const)(
    "ends npm with a refused request, whose scope has no usable registry: %s",
    async (unusableScope, refusalReason, words) => {
      const root = tempRoot();
      const rec = recordingSpawn(); // npm would retry: it never closes on its own
      const signals = recordTerminationSignals();
      const onFailure = vi.fn();
      try {
        const outcome = await runDependencyBootstrap(installPlan(root), {
          ...bootstrapDepsFor(root, (...args) => {
            const child = rec.fn(...args);
            queueMicrotask(() => {
              refused();
              rec.child.emit("close", null, "SIGTERM");
            });
            return child;
          }),
          onFailure,
          startEgressProxy: ({ onRefused }) => {
            refused = onRefused;
            return Promise.resolve({
              ...fakeEgressProxy({ allowed: 0, refused: 1 }),
              refusedUnusableScope: () => unusableScope,
            });
          },
        });
        expect(signals.sent(rec.child)).toContain("SIGTERM");
        expect(outcome.summary).toMatchObject({ state: "refused", refusalReason });
        expect(outcome.summary.detail).toContain(words);
        expect(onFailure).not.toHaveBeenCalled();
      } finally {
        signals.restore();
      }
    },
  );

  it("rechecks a previously current plan before consumption and records why it reinstalls", async () => {
    const root = tempRoot();
    await completedFixture(root);
    const stale = planFor(root);
    rmSync(join(root, "node_modules", "left-pad", "index.js"));
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 1 });
    const outcome = await runDependencyBootstrap(stale, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(rec.calls()).toHaveLength(1);
    expect(outcome.summary).toMatchObject({
      state: "failed",
      completionReceipt: "changed",
      completionRecorded: false,
    });
    expect(planFor(root).kind).toBe("install");
  });

  // A record renewed for an install that did not complete gets its time back.
  it.each([
    ["a tool cache only", "node_modules/.vite/results.json", 0, true],
    ["a package file", "node_modules/left-pad/extra.js", 0, false],
    ["a tool cache only, and the install failed,", "node_modules/.vite/results.json", 1, true],
  ])(
    "reports whether npm's record was kept after %s changed",
    async (...[, written, exitCode, kept]) => {
      const root = tempRoot();
      await completedFixture(root);
      writeInstalledTree(root); // npm writes its record last, after every package.
      const record = join(root, "node_modules", ".package-lock.json");
      const file = join(root, written);
      mkdirSync(dirname(file), { recursive: true });
      do writeFileSync(file, "x");
      while (
        lstatSync(file, { bigint: true }).ctimeNs <= lstatSync(record, { bigint: true }).mtimeNs
      );
      const before = lstatSync(record, { bigint: true }).mtimeNs;
      // A renewal stamps the current millisecond plus one. Within the millisecond the record was
      // written in, that is less than the margin below, so the clock the product reads stands later.
      vi.spyOn(Date, "now").mockReturnValue(Number(before / 1_000_000n) + 5_000);
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode });
      // Keep the renewal observable even on a host where the fake install starts
      // in the same millisecond as the fixture's record was written.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Number(before / 1_000_000n) + 1_000);
      try {
        const outcome = await runDependencyBootstrap(planFor(root), {
          ...bootstrapDepsFor(root, rec.fn),
          startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
        });
        expect(rec.calls()).toHaveLength(1);
        expect(outcome.summary.recordKept).toBe(kept);
        const renewed = lstatSync(record, { bigint: true }).mtimeNs - before > 1_000_000n;
        expect(renewed).toBe(kept && exitCode === 0);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("prevents an actual outside write after a pre-spawn directory symlink swap", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    writeInstalledTree(outside);
    const external = join(outside, "node_modules", ".keiko-install-complete");
    writeFileSync(external, "untouched");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    let swapped = false;
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, (...args) => {
        writeFileSync(join(root, "node_modules", ".keiko-install-complete"), "escaped write");
        return rec.fn(...args);
      }),
      fs: {
        ...nodeWorkspaceFs,
        stat: (path) => {
          const result = nodeWorkspaceFs.stat(path);
          if (!swapped && path === join(root, "node_modules")) {
            swapped = true;
            renameSync(path, join(root, "old_modules"));
            symlinkSync(join(outside, "node_modules"), path, "junction");
          }
          return result;
        },
      },
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(swapped).toBe(true);
    expect(rec.calls()).toHaveLength(0);
    expect(readFileSync(external, "utf8")).toBe("untouched");
    expect(outcome.summary.state).toBe("failed");
    expect(outcome.summary.completionRecorded).toBe(false);
    expect(planFor(root).kind).toBe("install");
  });

  it("reports a command-boundary rejection through the structured failure port", async () => {
    const root = tempRoot();
    const error = new TypeError("executable unavailable", {
      cause: new Error("resolution failed"),
    });
    const onFailure = vi.fn();
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(installPlan(root), {
      ...bootstrapDepsFor(root, rec.fn),
      resolveExecutable: () => {
        throw error;
      },
      onFailure,
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(outcome.summary.state).toBe("failed");
    expect(onFailure).toHaveBeenCalledWith({ stage: "command", error });
    expect(rec.calls()).toHaveLength(0);
  });

  it("refuses a project config that becomes unsafe after planning and before npm spawn", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeFileSync(join(root, ".npmrc"), "strict-allow-scripts=true\n");
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => {
        writeFileSync(join(root, ".npmrc"), "registry=https://example.invalid\n");
        return Promise.resolve(fakeEgressProxy());
      },
    });

    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary.state).toBe("failed");
    expect(outcome.summary.completionRecorded).toBe(false);
  });

  it.each(["host-shell", "verification-steps"] as const)(
    "refuses a lockfile that becomes mismatched before %s can spawn npm",
    async (consumer) => {
      const root = tempRoot();
      const dependencies = { "left-pad": "1.3.0" };
      writeManifest(root, { dependencies });
      writeLockfile(root, {
        "": { dependencies },
        "node_modules/left-pad": registryEntry("left-pad"),
      });
      const plan = planDependencyBootstrap(
        workspaceAt(root),
        nodeWorkspaceFs,
        undefined,
        undefined,
        consumer,
      );
      expect(plan).toMatchObject({ kind: "install", lockfile: "present" });
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const proxy = fakeEgressProxy();
      const outcome = await runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        consumer,
        startEgressProxy: () => {
          writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
          return Promise.resolve(proxy);
        },
      });

      expect(rec.calls()).toHaveLength(0);
      expect(proxy.closed()).toBe(1);
      expect(outcome.summary).toMatchObject({
        state: "refused",
        lockfile: "present",
        refusalReason: "lockfile-mismatch",
      });
      expect(outcome.summary.detail).toMatch(/restore|update/iu);
    },
  );

  it.each(["removed", "unreadable"] as const)(
    "refuses when a previously admitted lockfile is %s before spawn",
    async (change) => {
      const root = tempRoot();
      writePadLockfile(root, "1.0.0");
      const plan = installPlan(root);
      expect(plan).toMatchObject({ kind: "install", lockfile: "present" });
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const outcome = await runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        startEgressProxy: () => {
          const path = join(root, "package-lock.json");
          if (change === "removed") rmSync(path);
          else writeFileSync(path, "incomplete JSON");
          return Promise.resolve(fakeEgressProxy());
        },
      });

      expect(rec.calls()).toHaveLength(0);
      expect(outcome.summary).toMatchObject({
        state: "refused",
        refusalReason: change === "removed" ? "lockfile-mismatch" : "lockfile-unreadable",
      });
    },
  );

  it("refuses a previously admitted lockfile-free install when its manifest disappears", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => {
        rmSync(join(root, "package.json"));
        return Promise.resolve(fakeEgressProxy());
      },
    });

    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary).toMatchObject({
      state: "refused",
      refusalReason: "manifest-unreadable",
    });
  });

  it("rechecks source admission when a lockfile-free manifest changes before spawn", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => {
        writeManifest(root, {
          dependencies: { "left-pad": "https://unapproved.example.test/left-pad.tgz" },
        });
        return Promise.resolve(fakeEgressProxy());
      },
    });

    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary).toMatchObject({ state: "refused", refusalReason: "unapproved-source" });
  });

  it("leaves an independently finished host tree alone after a refusal before spawn", async () => {
    const root = tempRoot();
    writePadLockfile(root, "1.0.0");
    const plan = installPlan(root);
    const earlier = new Date("2024-01-01T00:00:00.000Z");
    const finished = new Date("2024-01-01T01:00:00.000Z");
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => {
        writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
        utimesSync(join(root, "package.json"), earlier, earlier);
        utimesSync(join(root, "package-lock.json"), earlier, earlier);
        writeInstalledTree(root);
        utimesSync(join(root, "node_modules", ".package-lock.json"), finished, finished);
        return Promise.resolve(fakeEgressProxy());
      },
    });

    expect(outcome.summary).toMatchObject({ state: "refused", refusalReason: "lockfile-mismatch" });
    expect(rec.calls()).toHaveLength(0);
    const host = planDependencyBootstrap(
      workspaceAt(root),
      nodeWorkspaceFs,
      undefined,
      undefined,
      "host-shell",
    );
    expect(host).toMatchObject({ kind: "foreign-tree", receipt: "missing" });
  });

  it.each(["\n", "\r\n", "\r"])(
    "accepts only approved npm settings with %j boundaries",
    (boundary) => {
      const root = tempRoot();
      writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
      writeFileSync(
        join(root, ".npmrc"),
        ["# comment", "ignore-scripts=true", "; comment", "engine-strict=true", ""].join(boundary),
      );
      expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs).kind).toBe("install");
    },
  );

  it("refuses CR-only hidden npm settings during planning", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeFileSync(
      join(root, ".npmrc"),
      "# ordinary comment\rcache=/outside-workspace\roffline=true\r",
    );
    expect(planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs)).toMatchObject({
      kind: "refused",
      reason: "project-npm-config",
    });
  });

  it.each(["npm-shrinkwrap.json", "package-lock.json"])(
    "refuses package-lock=false if %s appears before spawn",
    async (file) => {
      const root = tempRoot();
      const plan = installPlan(root);
      writeFileSync(join(root, ".npmrc"), "package-lock=false\n");
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const outcome = await runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        startEgressProxy: () => {
          writeFileSync(join(root, file), JSON.stringify({ lockfileVersion: 3, packages: {} }));
          return Promise.resolve(fakeEgressProxy());
        },
      });
      expect(rec.calls()).toHaveLength(0);
      expect(outcome.summary.completionRecorded).toBe(false);
      expect(outcome.summary.state).toBe("failed");
    },
  );

  it.each(["package-lock.json", "npm-shrinkwrap.json"])(
    "refuses an ignored %s that appears during final tree inspection",
    async (file) => {
      const root = tempRoot();
      const plan = installPlan(root);
      writeFileSync(join(root, ".npmrc"), "package-lock=false\n");
      writeInstalledTree(root);
      let inspect = false;
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const result = await runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        startEgressProxy: () => {
          inspect = true;
          return Promise.resolve(fakeEgressProxy());
        },
        fs: {
          ...nodeWorkspaceFs,
          readDir: (path: string, limit?: number): ReturnType<typeof nodeWorkspaceFs.readDir> => {
            if (inspect) {
              inspect = false;
              writeFileSync(join(root, file), JSON.stringify({ lockfileVersion: 3, packages: {} }));
            }
            return nodeWorkspaceFs.readDir(path, limit);
          },
        },
      });
      expect(existsSync(join(root, file))).toBe(true);
      expect(rec.calls()).toHaveLength(0);
      expect(result.summary.completionRecorded).toBe(false);
    },
  );

  it("refuses CR-only hidden npm settings at the final pre-spawn boundary", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => {
        writeFileSync(
          join(root, ".npmrc"),
          "# ordinary comment\rcache=/outside-workspace\roffline=true\r",
        );
        return Promise.resolve(fakeEgressProxy());
      },
    });
    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary.completionRecorded).toBe(false);
    expect(outcome.summary.state).toBe("failed");
  });

  it("reports the original npm config fault during the final pre-spawn inspection", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeFileSync(join(root, ".npmrc"), "ignore-scripts=true\n");
    const error = Object.assign(new Error(`PRIVATE_CONFIG ${root} synthetic-token`), {
      code: "EIO",
    });
    const onFailure = vi.fn();
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      fs: npmConfigFaultFs(root, error),
      onFailure,
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    });
    expect(onFailure).toHaveBeenCalledWith({ stage: "inspection", error });
    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary.state).toBe("failed");
    expect(outcome.summary.completionRecorded).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain("PRIVATE_CONFIG");
    expect(JSON.stringify(outcome)).not.toContain("synthetic-token");
    expect(JSON.stringify(outcome)).not.toContain(root);
  });

  it("runs npm behind the egress proxy, records its tunnels and closes it", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    const proxy = fakeEgressProxy({ allowed: 3, refused: 0 });
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const userconfigs: string[] = [];
    const spawnReadingUserconfig: DependencyBootstrapDeps["spawn"] = (command, args, options) => {
      userconfigs.push(readFileSync(String(options.env.npm_config_userconfig), "utf8"));
      return rec.fn(command, args, options);
    };

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, spawnReadingUserconfig),
      startEgressProxy: () => Promise.resolve(proxy),
    });

    const env = rec.calls()[0]?.options.env;
    const userconfig = String(env?.npm_config_userconfig);
    expect(env).toMatchObject(registryEgressEnv(userconfig, DEPENDENCY_APPROVED_REGISTRY));
    // The configuration is only as good as its wiring: the proxy and its credential reach npm in
    // the install's own user configuration, inside the execution root, and nowhere else.
    expect(userconfig.startsWith(join(root, ".keiko-npm-"))).toBe(true);
    expect(userconfigs[0]).toContain(
      `https-proxy=http://keiko:${proxy.credential}@127.0.0.1:4873/`,
    );
    expect(JSON.stringify(env)).not.toContain(proxy.credential);
    expect(existsSync(dirname(userconfig))).toBe(false);
    expect(outcome.summary).toMatchObject({
      state: "installed",
      egress: { allowed: 3, refused: 0 },
    });
    expect(proxy.closed()).toBe(1);
  });

  it("leaves a user configuration folder that was replaced while npm ran", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    let folder = "";
    const spawnReplacingFolder: DependencyBootstrapDeps["spawn"] = (command, args, options) => {
      folder = dirname(String(options.env.npm_config_userconfig));
      const other = `${folder}-other`;
      mkdirSync(other);
      rmSync(folder, { recursive: true });
      renameSync(other, folder);
      return rec.fn(command, args, options);
    };

    const settled = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, spawnReplacingFolder),
      startEgressProxy: () => Promise.resolve(fakeEgressProxy()),
    }).then(
      (outcome) => ({ outcome, error: undefined }),
      (error: unknown) => ({ outcome: undefined, error }),
    );

    // The replacement is left where it is and the install fails closed instead of reporting a
    // clean completion over a folder it could not account for.
    expect(existsSync(folder)).toBe(true);
    expect(settled.error).toBeUndefined();
    expect(settled.outcome?.summary).toMatchObject({ state: "failed", completionRecorded: false });
  });

  it("settles an install that failed after a refused destination as refused", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const proxy = fakeEgressProxy({ allowed: 1, refused: 2 });
    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      stderr: "npm error 403 Forbidden\n",
      exitCode: 1,
    });

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(proxy),
    });

    expect(outcome.summary).toMatchObject({
      state: "refused",
      exitCode: 1,
      egress: { allowed: 1, refused: 2 },
      detail: expect.stringContaining("source other than the approved HTTPS registry") as string,
      refusalReason: "egress-destination-refused",
    });
    expect(proxy.closed()).toBe(1);
  });

  it("keeps an install that failed without a refused destination a failure", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stderr: "npm error ETARGET\n", exitCode: 1 });

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(fakeEgressProxy({ allowed: 2, refused: 0 })),
    });

    expect(outcome.summary).toMatchObject({
      state: "failed",
      egress: { allowed: 2, refused: 0 },
    });
  });

  // npm tolerates an optional dependency it could not fetch and exits 0; the refused destination is
  // still a package reaching for an unapproved source (PR #3452 review).
  it("refuses an install that succeeded although the proxy refused a destination", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    const proxy = fakeEgressProxy({ allowed: 6, refused: 1 });
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(proxy),
    });

    expect(outcome.summary).toMatchObject({
      state: "refused",
      exitCode: 0,
      egress: { allowed: 6, refused: 1 },
      detail: expect.stringContaining("source other than the approved HTTPS registry") as string,
      refusalReason: "egress-destination-refused",
    });
  });

  it("fails an install during which the egress proxy faulted", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root);
    const proxy = fakeEgressProxy({ allowed: 3, refused: 0 }, "EMFILE");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(proxy),
    });

    expect(outcome.summary).toMatchObject({
      state: "failed",
      egress: { allowed: 3, refused: 0 },
      detail: expect.stringContaining("egress proxy failed during the install") as string,
    });
    expect(proxy.closed()).toBe(1);
  });

  // A refusal reason belongs to a refused summary only: an installed tree refused before the proxy
  // reported its fault leaves a failed summary that still satisfies the dependency contract.
  it("drops the installed-tree refusal reason when the egress proxy faulted", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    writeInstalledTree(root, {
      "node_modules/left-pad": registryEntry("left-pad"),
      "node_modules/left-pad/node_modules/inner": {
        version: "1.0.0",
        resolved: "http://registry.internal.example/inner-1.0.0.tgz",
        integrity: REGISTRY_INTEGRITY,
      },
    });
    const proxy = fakeEgressProxy({ allowed: 2, refused: 0 }, "EMFILE");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.resolve(proxy),
    });

    expect(outcome.summary.state).toBe("failed");
    expect(outcome.summary).not.toHaveProperty("refusalReason");
    expect(outcome.summary.detail).toContain("egress proxy failed during the install");
    expect(isVerificationDependencySummary(outcome.summary)).toBe(true);
  });

  it("fails closed without spawning npm when the egress proxy cannot start", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const rec = recordingSpawn();
    const onFailure = vi.fn();

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      startEgressProxy: () => Promise.reject(new Error("listen EADDRINUSE")),
      onFailure,
    });

    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary).toMatchObject({
      state: "failed",
      exitCode: null,
      detail: expect.stringContaining("egress proxy could not start") as string,
    });
    expect(outcome.summary).not.toHaveProperty("egress");
    expect(onFailure).toHaveBeenCalledWith({
      stage: "proxy-start",
      error: expect.any(Error) as Error,
    });
  });

  it("cancels an install whose run went away before npm started, without spawning it", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const proxy = fakeEgressProxy();
    const controller = new AbortController();
    controller.abort();
    const rec = recordingSpawn();

    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      signal: controller.signal,
      startEgressProxy: () => Promise.resolve(proxy),
    });

    expect(rec.calls()).toHaveLength(0);
    expect(outcome.summary).toMatchObject({
      state: "cancelled",
      egress: { allowed: 0, refused: 0 },
    });
    expect(proxy.closed()).toBe(1);
  });

  it("closes the egress proxy when the run aborts the install", async () => {
    const root = tempRoot();
    const plan = installPlan(root);
    const proxy = fakeEgressProxy();
    const controller = new AbortController();
    const signals = recordTerminationSignals();
    try {
      const rec = recordingSpawn(); // never closes on its own
      const pending = runDependencyBootstrap(plan, {
        ...bootstrapDepsFor(root, rec.fn),
        signal: controller.signal,
        startEgressProxy: () => Promise.resolve(proxy),
      });
      await vi.waitFor(() => {
        expect(rec.calls()).toHaveLength(1);
      });
      controller.abort();
      await vi.waitFor(() => {
        expect(signals.sent(rec.child)).toContain("SIGTERM");
      });
      rec.child.emit("close", null, "SIGTERM");
      const outcome = await pending;

      expect(outcome.summary.state).toBe("cancelled");
      expect(proxy.closed()).toBe(1);
    } finally {
      signals.restore();
    }
  });
});

function installTarget(
  overrides: Partial<NonNullable<DependencyBootstrapDeps["dependencyInstallTarget"]>> = {},
): NonNullable<DependencyBootstrapDeps["dependencyInstallTarget"]> {
  return {
    os: "linux",
    cpu: "arm64",
    libc: "glibc",
    nodeVersion: "v24.18.0",
    nodeAbi: "137",
    napiVersion: "10",
    runtimeIdentitySha256: "a".repeat(64),
    ...overrides,
  };
}

function installedTargetFixture(): string {
  const root = tempRoot();
  writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
  writeInstalledTree(root);
  return root;
}

// The governed verifier's container backend on macOS is Linux, while the native coding runtime's
// shell runs on the host and uses the same installed tree: a Linux install replaced the host's
// native bindings and broke every later native npm/Vitest command (PR #4064 review, 6390703192).
describe("dependency bootstrap for a workspace shared with a host-native runtime", () => {
  const DARWIN = { os: "darwin", cpu: "arm64" } as const;

  it("refuses an install for another platform before npm can rewrite the shared tree", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: installTarget(),
        sharedHostPlatform: DARWIN,
      },
    );
    // Keiko 1.3.0 test on macOS (#3897): the closed reason is what tells the coding runtime to run
    // the check in its own shell instead of reporting a blocker.
    expect(result.summary).toMatchObject({
      state: "refused",
      refusalReason: "install-target-foreign",
    });
    expect(result.summary.detail).toContain("native shell");
    expect(rec.calls()).toEqual([]);
  });

  it("refuses an install target that cannot describe one platform, with its closed reason", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: installTarget({ libc: "none" }),
      },
    );
    expect(result.summary).toMatchObject({
      state: "refused",
      refusalReason: "install-target-invalid",
    });
    expect(rec.calls()).toEqual([]);
  });

  it.each([
    ["the host's own platform", DARWIN, installTarget({ os: "darwin", libc: "none" })],
    ["no host-native consumer", undefined, installTarget()],
  ] as const)("still installs for %s", async (_name, host, target) => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: target,
        ...(host === undefined ? {} : { sharedHostPlatform: host }),
      },
    );
    expect(result.summary.state).toBe("installed");
    expect(rec.calls()).toHaveLength(1);
  });

  it("refuses a CPU mismatch on the same operating system", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: installTarget({ os: "darwin", cpu: "x64", libc: "none" }),
        sharedHostPlatform: DARWIN,
      },
    );
    expect(result.summary.state).toBe("refused");
    expect(rec.calls()).toEqual([]);
  });
});

// #4522: an install for the native runtime's own shell runs on this host, for this host's target. Its
// receipt is bound to that target like every other, so it never makes a container-target tree
// current, and a container-target receipt never makes the shell's tree current.
describe("dependency bootstrap for the run's own shell", () => {
  it("installs with --no-save and names its consumer, with no measured target", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      { ...bootstrapDepsFor(root, rec.fn), consumer: "host-shell" },
    );
    expect(result.summary).toMatchObject({ state: "installed", consumer: "host-shell" });
    expect(isVerificationDependencySummary(result.summary)).toBe(true);
    expect(rec.calls()[0]?.args).toEqual([...DEPENDENCY_INSTALL_ARGS]);
    expect(rec.calls()[0]?.args).toContain("--no-save");
  });

  // #4878: the governed steps install into the person's own folder as well (Seatbelt on macOS, the
  // Windows step copy, bubblewrap on Linux), so their install leaves package.json and the lockfile
  // exactly as the person had them, like the shell's.
  it("installs for the governed steps with --no-save too, and keeps their report", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      { ...bootstrapDepsFor(root, rec.fn), consumer: "verification-steps" },
    );
    expect("consumer" in result.summary).toBe(false);
    expect(rec.calls()[0]?.args).toEqual([...DEPENDENCY_INSTALL_ARGS]);
    expect(rec.calls()[0]?.args).toContain("--no-save");
  });

  it("binds the shell's tree to this host, apart from a container target's", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      { ...bootstrapDepsFor(root, rec.fn), consumer: "host-shell" },
    );
    const plan = (target?: ReturnType<typeof installTarget>): string =>
      planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, target, "host-shell")
        .kind;
    expect(plan()).toBe("current");
    expect(plan(installTarget())).toBe("install");
  });

  const shellPlan = (root: string): unknown =>
    planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, undefined, "host-shell");

  async function shellBootstrap(
    root: string,
    plan: Parameters<typeof runDependencyBootstrap>[0],
    exitCode = 0,
  ): Promise<Awaited<ReturnType<typeof runDependencyBootstrap>>> {
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode });
    return runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      consumer: "host-shell",
    });
  }

  it("installs again once a workspace member's manifest is newer than the shell's tree", () => {
    const root = installedTargetFixture();
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as object;
    writeManifest(root, { ...manifest, workspaces: ["packages/*"] });
    const member = join(root, "packages", "ui", "package.json");
    mkdirSync(join(root, "packages", "ui"), { recursive: true });
    writeFileSync(member, JSON.stringify({ name: "ui" }));
    const at = (path: string, seconds: number): void => {
      utimesSync(path, seconds, seconds);
    };
    at(join(root, "package.json"), 1_000);
    at(member, 1_000);
    at(join(root, "node_modules", ".package-lock.json"), 2_000);
    expect(shellPlan(root)).toMatchObject({ kind: "foreign-tree" });
    at(member, 3_000);
    expect(shellPlan(root)).toMatchObject({ kind: "install" });
  });

  it("leaves a tree it did not install alone, in a summary the contract admits", async () => {
    const root = installedTargetFixture();
    const plan = planDependencyBootstrap(
      workspaceAt(root),
      nodeWorkspaceFs,
      undefined,
      undefined,
      "host-shell",
    );
    expect(plan).toEqual({ kind: "foreign-tree", lockfile: "absent", receipt: "missing" });
    const outcome = await shellBootstrap(root, plan);
    expect(outcome.summary).toMatchObject({
      state: "none",
      completionReceipt: "missing",
      completionRecorded: false,
      consumer: "host-shell",
    });
    expect(isVerificationDependencySummary(outcome.summary)).toBe(true);
  });

  // FU-1219-52.3: npm records in its hidden lockfile only the platform packages it installed, so a
  // tree a Linux container left names the variants of Linux and none of this host.
  function writePlatformTree(root: string, os: string): void {
    const variants = { [`@tool/${os}-arm64`]: "1.3.0", "@tool/other-arm64": "1.3.0" };
    writeInstalledTree(root, {
      "node_modules/left-pad": { ...registryEntry("left-pad"), optionalDependencies: variants },
      [`node_modules/@tool/${os}-arm64`]: { ...registryEntry("tool"), optional: true, os: [os] },
    });
  }
  const OTHER_OS = process.platform === "linux" ? "darwin" : "linux";

  it("refuses a finished tree built for another operating system, and leaves it alone", async () => {
    const root = installedTargetFixture();
    writePlatformTree(root, OTHER_OS);
    const marker = join(root, "node_modules", ".package-lock.json");
    const before = readFileSync(marker, "utf8");
    const plan = planDependencyBootstrap(
      workspaceAt(root),
      nodeWorkspaceFs,
      undefined,
      undefined,
      "host-shell",
    );
    expect(plan).toEqual({
      kind: "refused",
      reason: "installed-platform-foreign",
      lockfile: "absent",
    });
    const rec = recordingSpawn();
    const outcome = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      consumer: "host-shell",
    });
    expect(outcome.summary).toMatchObject({
      state: "refused",
      refusalReason: "installed-platform-foreign",
      consumer: "host-shell",
    });
    expect(isVerificationDependencySummary(outcome.summary)).toBe(true);
    expect(rec.calls()).toEqual([]);
    expect(readFileSync(marker, "utf8")).toBe(before);
    // The person installs again on this computer: nothing of the refusal stays behind.
    writePlatformTree(root, process.platform);
    expect(shellPlan(root)).toMatchObject({ kind: "foreign-tree" });
  });

  it("refuses a tree that npm rewrote for another operating system after this process's install", async () => {
    const root = installedTargetFixture();
    await shellBootstrap(root, { kind: "install", lockfile: "absent" });
    writePlatformTree(root, OTHER_OS);
    expect(shellPlan(root)).toMatchObject({
      kind: "refused",
      reason: "installed-platform-foreign",
    });
  });

  // The other way into the same defect: npm exits 0 over a tree older than its manifest and leaves
  // the packages of the other system in place.
  it.each(["host-shell", "verification-steps"] as const)(
    "refuses an install that leaves another system's packages behind (%s)",
    async (consumer) => {
      const root = installedTargetFixture();
      writePlatformTree(root, OTHER_OS);
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const outcome = await runDependencyBootstrap(
        { kind: "install", lockfile: "absent" },
        { ...bootstrapDepsFor(root, rec.fn), consumer },
      );
      expect(outcome.summary).toMatchObject({
        state: "refused",
        refusalReason: "installed-platform-foreign",
        completionRecorded: false,
      });
      expect(isVerificationDependencySummary(outcome.summary)).toBe(true);
    },
  );

  it("judges an install for a measured target by that target, not by this host", async () => {
    const root = installedTargetFixture();
    writePlatformTree(root, "linux");
    const install = async (os: "linux" | "darwin"): Promise<string | undefined> => {
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const target = installTarget({ os, libc: os === "linux" ? "glibc" : "none" });
      const outcome = await runDependencyBootstrap(
        { kind: "install", lockfile: "absent" },
        { ...bootstrapDepsFor(root, rec.fn), dependencyInstallTarget: target },
      );
      return outcome.summary.refusalReason ?? outcome.summary.state;
    };
    expect(await install("linux")).toBe("installed");
    expect(await install("darwin")).toBe("installed-platform-foreign");
  });

  // npm may write its hidden lockfile before an install fails: that tree stays this process's.
  it("installs again where its own install failed after npm wrote the hidden lockfile", async () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.0.0" } });
    writeInstalledTree(root);
    const failed = await shellBootstrap(root, { kind: "install", lockfile: "absent" }, 1);
    expect(failed.summary.state).toBe("failed");
    expect(shellPlan(root)).toEqual({ kind: "install", lockfile: "absent" });
  });

  // A tree older than its manifest is not one npm finished for it, whoever installed it, so a
  // receipt lost to a restart cannot keep a changed project from being installed.
  it("installs into a tree older than its manifest", () => {
    const root = installedTargetFixture();
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(root, "node_modules", ".package-lock.json"), past, past);
    expect(shellPlan(root)).toEqual({ kind: "install", lockfile: "absent" });
  });

  // The shell writes caches into node_modules itself; npm rewriting the tree makes it the shell's.
  it("keeps its install current across the shell's caches and leaves npm's rewrite alone", async () => {
    const root = installedTargetFixture();
    await shellBootstrap(root, { kind: "install", lockfile: "absent" });
    expect(shellPlan(root)).toMatchObject({ kind: "current" });
    mkdirSync(join(root, "node_modules", ".vite"));
    writeFileSync(join(root, "node_modules", ".vite", "deps.json"), "{}", "utf8");
    expect(shellPlan(root)).toMatchObject({ kind: "current" });

    writeInstalledTree(root, { "node_modules/left-pad": registryEntry("left-pad"), x: {} });
    const plan = planDependencyBootstrap(
      workspaceAt(root),
      nodeWorkspaceFs,
      undefined,
      undefined,
      "host-shell",
    );
    expect(plan).toEqual({ kind: "foreign-tree", lockfile: "absent", receipt: "changed" });
    const outcome = await shellBootstrap(root, plan);
    expect(outcome.summary).toMatchObject({
      state: "none",
      completionReceipt: "changed",
      completionRecorded: true,
    });
    expect(isVerificationDependencySummary(outcome.summary)).toBe(true);
  });

  it("refuses its own closed reasons only for the host shell", () => {
    const root = tempRoot();
    writeManifest(root, {
      dependencies: { "left-pad": "1.0.0" },
      scripts: { postinstall: "node build.js" },
    });
    const kind = (consumer?: "host-shell"): unknown =>
      planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, undefined, consumer);
    expect(kind("host-shell")).toMatchObject({
      kind: "refused",
      reason: "install-scripts-required",
    });
    expect(kind()).toMatchObject({ kind: "install" });
  });

  it.each(["host-shell", "verification-steps"] as const)(
    "compares a workspace member's lockfile entry by its location for %s",
    (consumer) => {
      const root = tempRoot();
      writeManifest(root, { dependencies: { a: "1.0.0" }, workspaces: ["packages/*"] });
      mkdirSync(join(root, "packages", "a"), { recursive: true });
      const member = { name: "a", version: "1.0.0", dependencies: { "left-pad": "1.0.0" } };
      writeFileSync(join(root, "packages", "a", "package.json"), JSON.stringify(member));
      const lockfile = (memberDependencies: Readonly<Record<string, string>>): void => {
        writeFileSync(
          join(root, "package-lock.json"),
          JSON.stringify({
            lockfileVersion: 3,
            packages: {
              "": { dependencies: { a: "1.0.0" }, workspaces: ["packages/*"] },
              "packages/a": { name: "a", version: "1.0.0", dependencies: memberDependencies },
              "node_modules/a": { resolved: "packages/a", link: true },
            },
          }),
        );
      };
      const plan = (): unknown =>
        planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, undefined, consumer);
      lockfile({ "left-pad": "1.0.0" });
      expect(plan()).toMatchObject({ kind: "install" });
      lockfile({ "left-pad": "1.3.0" });
      expect(plan()).toMatchObject({ kind: "refused", reason: "lockfile-mismatch" });
    },
  );
});

describe("dependency bootstrap execution target", () => {
  it("selects optional native packages for the measured execution platform", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: installTarget(),
      },
    );
    expect(result.summary.state).toBe("installed");
    expect(rec.calls()[0]?.args).toEqual([
      ...DEPENDENCY_INSTALL_ARGS,
      "--os=linux",
      "--cpu=arm64",
      "--libc=glibc",
    ]);
  });

  it.each([
    { os: "darwin", libc: "none" },
    { cpu: "x64" },
    { libc: "musl" },
    { nodeVersion: "v24.19.0" },
    { nodeAbi: "138" },
    { napiVersion: "11" },
    { runtimeIdentitySha256: "b".repeat(64) },
  ] as const)(
    "invalidates the receipt when effective target metadata changes: %j",
    async (change) => {
      const root = installedTargetFixture();
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const target = installTarget();
      await runDependencyBootstrap(
        { kind: "install", lockfile: "absent" },
        { ...bootstrapDepsFor(root, rec.fn), dependencyInstallTarget: target },
      );
      expect(
        planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, target).kind,
      ).toBe("current");
      expect(
        planDependencyBootstrap(
          workspaceAt(root),
          nodeWorkspaceFs,
          undefined,
          installTarget(change),
        ).kind,
      ).toBe("install");
      expect(planFor(root).kind).toBe("install");
    },
  );

  it.each([
    { os: "linux --ignore-scripts=false" },
    { cpu: "unknown" },
    { libc: "none" },
    { nodeVersion: "v24.18.0\n--force" },
    { nodeAbi: "" },
    { napiVersion: "unknown" },
    { runtimeIdentitySha256: "x" },
    { extraArgument: "--force" },
  ])("refuses malformed target metadata before starting installation: %j", async (change) => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: { ...installTarget(), ...change } as never,
      },
    );
    expect(result.summary.state).toBe("refused");
    expect(rec.calls()).toHaveLength(0);
    expect(planFor(root).kind).toBe("install");
  });

  it("snapshots data before awaiting the existing proxy", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const target = { ...installTarget() };
    const result = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, rec.fn),
        dependencyInstallTarget: target,
        startEgressProxy: () => {
          target.os = "darwin";
          target.libc = "none";
          return Promise.resolve({
            url: "http://127.0.0.1:19999",
            credential: "e".repeat(64),
            unauthenticated: (): number => 0,
            counts: (): { allowed: number; refused: number } => ({ allowed: 0, refused: 0 }),
            refusedUnusableScope: (): boolean => false,
            fault: (): undefined => undefined,
            close: (): Promise<void> => Promise.resolve(),
          });
        },
      },
    );
    expect(result.summary.state).toBe("installed");
    expect(rec.calls()[0]?.args).toContain("--os=linux");
    expect(
      planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, installTarget()).kind,
    ).toBe("current");
    expect(
      planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, target).kind,
    ).toBe("install");
  });
});

describe("dependency execution target resolver", () => {
  it.each(["none", "refused"] as const)("does not probe a %s plan", async (kind) => {
    const root = installedTargetFixture();
    const resolver = vi.fn(() => Promise.resolve(installTarget()));
    const rec = recordingSpawn();
    const plan =
      kind === "none"
        ? { kind }
        : {
            kind,
            lockfile: "absent" as const,
            reason: "unapproved-source" as const,
          };
    const result = await runDependencyBootstrap(plan, {
      ...bootstrapDepsFor(root, rec.fn),
      resolveDependencyInstallTarget: resolver,
    });
    expect(result.summary.state).toBe(kind);
    expect(resolver).not.toHaveBeenCalled();
    expect(rec.calls()).toHaveLength(0);
  });

  it("replans and reuses only the measured target receipt", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const resolver = vi.fn(() => Promise.resolve(installTarget()));
    const deps = {
      ...bootstrapDepsFor(root, rec.fn),
      resolveDependencyInstallTarget: resolver,
    };
    const first = await runDependencyBootstrap(planFor(root), deps);
    const second = await runDependencyBootstrap(planFor(root), deps);
    expect(first.summary.state).toBe("installed");
    expect(second.summary.state).toBe("current");
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(rec.calls()).toHaveLength(1);
  });

  it("keeps denied target probes distinct from failed dependency installs", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    const onFailure = vi.fn();
    const refusal = new CommandDeniedError("isolation unavailable: Windows step", "node");
    const result = await runDependencyBootstrap(planFor(root), {
      ...bootstrapDepsFor(root, rec.fn),
      onFailure,
      resolveDependencyInstallTarget: () => Promise.reject(refusal),
    });
    expect(result.summary).toMatchObject({
      state: "refused",
      exitCode: null,
      refusalReason: "install-target-invalid",
    });
    expect(result.summary.detail).toMatch(/^isolation unavailable:/u);
    expect(isVerificationDependencySummary(result.summary)).toBe(true);
    expect(rec.calls()).toHaveLength(0);
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ stage: "target-probe" }));
  });

  it.each([new Error("probe unavailable"), undefined])(
    "cannot reuse after an unavailable probe",
    async (failure) => {
      const root = installedTargetFixture();
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      await runDependencyBootstrap(
        { kind: "install", lockfile: "absent" },
        bootstrapDepsFor(root, rec.fn),
      );
      expect(planFor(root).kind).toBe("current");
      const onFailure = vi.fn();
      const refused = await runDependencyBootstrap(planFor(root), {
        ...bootstrapDepsFor(root, rec.fn),
        onFailure,
        resolveDependencyInstallTarget: () =>
          failure instanceof Error ? Promise.reject(failure) : Promise.resolve(failure as never),
      });
      expect(["failed", "refused"]).toContain(refused.summary.state);
      expect(planFor(root).kind).toBe("install");
      expect(onFailure).toHaveBeenCalledTimes(1);
      expect(onFailure.mock.calls[0]?.[0]).toMatchObject({ stage: "target-probe" });
      expect(rec.calls()).toHaveLength(1);
    },
  );

  it("refuses accessor fields without invoking repository-like getters", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    const getter = vi.fn(() => "linux");
    const target = Object.defineProperty({ ...installTarget() }, "os", {
      get: getter,
    });
    const outcome = await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      { ...bootstrapDepsFor(root, rec.fn), dependencyInstallTarget: target },
    );
    expect(outcome.summary.state).toBe("refused");
    expect(getter).not.toHaveBeenCalled();
    expect(rec.calls()).toHaveLength(0);
  });
});

describe("dependency completion target authority", () => {
  it("binds compatibility receipts to the actual host runtime", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      bootstrapDepsFor(root, rec.fn),
    );
    expect(planFor(root).kind).toBe("current");
    const version = Object.getOwnPropertyDescriptor(process, "version");
    if (version === undefined) throw new TypeError("Host runtime version descriptor unavailable");
    try {
      Object.defineProperty(process, "version", {
        ...version,
        value: "v24.19.0",
      });
      expect(planFor(root).kind).toBe("install");
    } finally {
      Object.defineProperty(process, "version", version);
    }
    expect(planFor(root).kind).toBe("current");
  });

  it("discards the old receipt when a changed-target install fails", async () => {
    const root = installedTargetFixture();
    const first = recordingSpawn();
    scriptChildClose(first.child, { exitCode: 0 });
    const target = installTarget();
    await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      { ...bootstrapDepsFor(root, first.fn), dependencyInstallTarget: target },
    );
    const failed = recordingSpawn();
    scriptChildClose(failed.child, { exitCode: 1 });
    const result = await runDependencyBootstrap(
      { kind: "current", lockfile: "absent" },
      {
        ...bootstrapDepsFor(root, failed.fn),
        dependencyInstallTarget: installTarget({ cpu: "x64" }),
      },
    );
    expect(result.summary.state).toBe("failed");
    expect(result.summary.completionRecorded).toBe(false);
    expect(
      planDependencyBootstrap(workspaceAt(root), nodeWorkspaceFs, undefined, target).kind,
    ).toBe("install");
  });

  it("discards existing completion authority when bootstrap is refused", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      bootstrapDepsFor(root, rec.fn),
    );
    expect(planFor(root).kind).toBe("current");
    await runDependencyBootstrap(
      { kind: "refused", reason: "unapproved-source", lockfile: "absent" },
      bootstrapDepsFor(root, rec.fn),
    );
    expect(planFor(root).kind).toBe("install");
  });
});

describe("dependency target receipt inspection", () => {
  it("rejects a wrong target before scanning, while same-target changes require inspection", async () => {
    const root = installedTargetFixture();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const target = installTarget();
    await runDependencyBootstrap(
      { kind: "install", lockfile: "absent" },
      { ...bootstrapDepsFor(root, rec.fn), dependencyInstallTarget: target },
    );
    const readDir = vi.fn(nodeWorkspaceFs.readDir);
    const fs = { ...nodeWorkspaceFs, readDir };
    expect(
      planDependencyBootstrap(workspaceAt(root), fs, undefined, installTarget({ cpu: "x64" })).kind,
    ).toBe("install");
    expect(readDir).not.toHaveBeenCalled();
    expect(planDependencyBootstrap(workspaceAt(root), fs, undefined, target).kind).toBe("current");
    expect(readDir).toHaveBeenCalled();
    readDir.mockClear();
    writeFileSync(join(root, "node_modules", "changed.txt"), "changed");
    expect(planDependencyBootstrap(workspaceAt(root), fs, undefined, target).kind).toBe("install");
    expect(readDir).toHaveBeenCalled();
  });
});

describe("planDependencyBootstrap — a configured registry (#4877)", () => {
  const NEXUS = { url: "https://nexus.example.test/repository/npm-group/" } as const;
  const plan = (
    root: string,
    registry?: Parameters<typeof planDependencyBootstrap>[5],
  ): ReturnType<typeof planDependencyBootstrap> =>
    planDependencyBootstrap(
      workspaceAt(root),
      nodeWorkspaceFs,
      undefined,
      undefined,
      undefined,
      registry,
    );

  it("admits lockfile entries on the configured registry and on npm's public one", () => {
    const root = tempRoot();
    const dependencies = { "left-pad": "1.3.0", six: "1.3.0" };
    writeManifest(root, { dependencies });
    writeLockfile(root, {
      "": { dependencies },
      "node_modules/left-pad": registryEntry("left-pad"),
      "node_modules/six": {
        ...registryEntry("six"),
        resolved: `${NEXUS.url}six/-/six-1.3.0.tgz`,
      },
    });
    expect(plan(root, NEXUS)).toEqual({ kind: "install", lockfile: "present" });
    // Without the configured registry, the gateway's entry is an unapproved source.
    expect(plan(root)).toMatchObject({ kind: "refused", reason: "unapproved-source" });
  });

  it("refuses a public HTTP tarball even with a configured gateway", () => {
    const root = tempRoot();
    const dependencies = { "left-pad": "1.3.0" };
    writeManifest(root, { dependencies });
    writeLockfile(root, {
      "": { dependencies },
      "node_modules/left-pad": {
        ...registryEntry("left-pad"),
        resolved: "http://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      },
    });
    expect(plan(root, NEXUS)).toMatchObject({ kind: "refused", reason: "unapproved-source" });
  });

  it("still refuses a lockfile entry on any other host", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    writeLockfile(root, {
      "node_modules/left-pad": {
        ...registryEntry("left-pad"),
        resolved: "https://elsewhere.example.test/left-pad/-/left-pad-1.3.0.tgz",
      },
    });
    expect(plan(root, NEXUS)).toMatchObject({ kind: "refused", reason: "unapproved-source" });
  });

  describe("a scope with a registry of its own (#4885)", () => {
    const CORP = "https://corp.example.test/npm/";
    const withScope = (url: string): Parameters<typeof plan>[1] => ({
      ...NEXUS,
      scopes: [{ scope: "@corp", url }],
    });
    const locked = (resolved: string | undefined, location = "node_modules/@corp/x"): string => {
      const root = tempRoot();
      const unscoped = location === "node_modules/x";
      const dependencies = unscoped ? { x: "1.3.0" } : { "@corp/x": "1.3.0" };
      writeManifest(root, { dependencies });
      const { resolved: _public, ...entry } = registryEntry("x");
      const name = unscoped || location.includes("@corp") ? {} : { name: "@Corp/x" };
      writeLockfile(root, {
        "": { dependencies },
        [location]: { ...entry, ...name, ...(resolved === undefined ? {} : { resolved }) },
      });
      return root;
    };

    // npm moves public addresses to the default registry unless told otherwise, and then refuses them.
    it("admits a scope of the public registry beside another default one", () => {
      const publicUrl = "https://registry.npmjs.org/";
      const scoped = locked(`${publicUrl}@corp/x/-/x.tgz`);
      expect(plan(scoped, withScope(publicUrl)).kind).toBe("install");
      const unscoped = locked(`${publicUrl}x.tgz`, "node_modules/x");
      // Without a package of that scope npm moves the public addresses as it always does.
      expect(plan(unscoped, withScope(publicUrl)).kind).toBe("install");
      const { resolved: _public, ...entry } = registryEntry("x");
      writeLockfile(scoped, {
        "": { dependencies: { "@corp/x": "1.3.0" } },
        "node_modules/@corp/x": { ...entry, resolved: `${publicUrl}@corp/x/-/x.tgz` },
        "node_modules/x": registryEntry("x"),
      });
      expect(plan(scoped, withScope(publicUrl))).toMatchObject({
        kind: "refused",
        reason: "lockfile-registry-mismatch",
      });
      expect(plan(unscoped, withScope(CORP)).kind).toBe("install");
    });

    it("admits its packages from that registry alone, also behind an alias", () => {
      for (const location of ["node_modules/@corp/x", "node_modules/a/node_modules/alias"]) {
        expect(plan(locked(`${CORP}x.tgz`, location), withScope(CORP)).kind).toBe("install");
        for (const other of [`${NEXUS.url}x.tgz`, "https://registry.npmjs.org/x.tgz"])
          expect(plan(locked(other, location), withScope(CORP))).toMatchObject({
            kind: "refused",
            reason: "lockfile-registry-mismatch",
          });
      }
      expect(plan(locked(undefined), withScope(CORP)).kind).toBe("install");
    });

    it("does not admit another package from it", () => {
      const root = tempRoot();
      writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
      writeLockfile(root, {
        "node_modules/left-pad": { ...registryEntry("left-pad"), resolved: `${CORP}l.tgz` },
      });
      expect(plan(root, withScope(CORP))).toMatchObject({ reason: "unapproved-source" });
    });

    it("explains an unusable login at lockfile admission for its own scope only", () => {
      const decisions: string[] = [];
      const onLogin = (kind: string): void => {
        decisions.push(kind);
      };
      const registry = {
        ...NEXUS,
        scopes: [
          { scope: "@other", url: "https://unusable-scope-registry.invalid/" },
          { scope: "@corp", url: HTTPS_REQUIRED_SCOPE_REGISTRY, onLogin },
        ],
      };
      expect(plan(locked(undefined, "node_modules/x"), registry).kind).toBe("install");
      expect(decisions).toEqual([]);
      expect(plan(locked(undefined), registry)).toMatchObject({
        kind: "refused",
        reason: "registry-scope-unusable",
      });
      expect(decisions).toEqual(["https-required"]);
    });

    it("says that the scope's registry cannot be used, wherever the lockfile points", async () => {
      const unusable = withScope("https://unusable-scope-registry.invalid/");
      for (const resolved of [`${CORP}x.tgz`, "https://registry.npmjs.org/x.tgz", undefined])
        expect(plan(locked(resolved), unusable)).toMatchObject({
          kind: "refused",
          reason: "registry-scope-unusable",
        });
      const root = locked(undefined);
      const outcome = await runDependencyBootstrap(
        plan(root, unusable),
        bootstrapDepsFor(root, recordingSpawn().fn),
      );
      expect(outcome.summary.detail).toContain(
        "package scope that the governed install cannot use",
      );
    });
  });

  it("refuses the install when the configured registry is unusable, never using the public one", () => {
    const root = tempRoot();
    writeManifest(root, { dependencies: { "left-pad": "1.3.0" } });
    expect(plan(root, "unusable")).toEqual({
      kind: "refused",
      reason: "registry-unusable",
      lockfile: "absent",
    });
  });
});
