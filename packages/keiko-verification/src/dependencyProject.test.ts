import { describe, expect, it } from "vitest";
import {
  hostShellRefusal,
  lockfileMatchesManifests,
  type HostShellProject,
} from "./dependencyProject.js";

type Manifest = Readonly<Record<string, unknown>>;

function project(
  manifests: Readonly<Record<string, Manifest>>,
  treePresent = false,
  gypfiles: readonly string[] = [],
): HostShellProject {
  return {
    manifests: new Map(Object.entries(manifests)),
    gypfiles: new Set(gypfiles),
    treePresent,
  };
}

const ROOT: Manifest = { name: "demo", dependencies: { "left-pad": "1.3.0" } };

function lockfileOf(packages: Readonly<Record<string, unknown>>): Manifest {
  return { name: "demo", lockfileVersion: 3, packages };
}

describe("hostShellRefusal (#4522)", () => {
  it("admits a project without install scripts or lockfile", () => {
    expect(hostShellRefusal(project({ "": ROOT }))).toBeUndefined();
  });

  it("refuses an install lifecycle script of the root or of a member while no tree exists", () => {
    for (const name of ["preinstall", "install", "postinstall"]) {
      const scripts = { [name]: "node build.js" };
      expect(hostShellRefusal(project({ "": { ...ROOT, scripts } }))).toBe(
        "install-scripts-required",
      );
      expect(hostShellRefusal(project({ "": ROOT, "packages/a": { scripts } }))).toBe(
        "install-scripts-required",
      );
      expect(hostShellRefusal(project({ "": { ...ROOT, scripts } }, true))).toBeUndefined();
    }
  });

  // npm runs `node-gyp rebuild` as the install script of a package that holds a `binding.gyp`.
  it("refuses a binding.gyp of the root or of a member, unless gypfile is false", () => {
    expect(hostShellRefusal(project({ "": ROOT }, false, [""]))).toBe("install-scripts-required");
    expect(hostShellRefusal(project({ "": ROOT, "packages/a": {} }, false, ["packages/a"]))).toBe(
      "install-scripts-required",
    );
    expect(
      hostShellRefusal(project({ "": { ...ROOT, gypfile: false } }, false, [""])),
    ).toBeUndefined();
    expect(hostShellRefusal(project({ "": ROOT }, true, [""]))).toBeUndefined();
  });

  it("does not count prepare, other scripts or an empty install script", () => {
    const scripts = { prepare: "husky", test: "vitest run", postinstall: "  " };
    expect(hostShellRefusal(project({ "": { ...ROOT, scripts } }))).toBeUndefined();
  });
});

describe("lockfileMatchesManifests", () => {
  it("accepts a project with no lockfile", () => {
    expect(lockfileMatchesManifests(undefined, project({ "": ROOT }).manifests)).toBe(true);
  });

  it("admits a lockfile that records every declared section, absent and empty alike", () => {
    const manifest = { ...ROOT, devDependencies: {} };
    const lockfile = lockfileOf({ "": { name: "demo", dependencies: { "left-pad": "1.3.0" } } });
    expect(lockfileMatchesManifests(lockfile, project({ "": manifest }).manifests)).toBe(true);
  });

  it("refuses a lockfile whose root entry differs from the manifest in any section", () => {
    const recorded = { "left-pad": "1.3.0" };
    const cases: readonly Manifest[] = [
      { dependencies: { "left-pad": "1.2.0" } },
      { dependencies: recorded, devDependencies: { vitest: "4.1.12" } },
      { dependencies: { ...recorded, extra: "1.0.0" } },
      { dependencies: recorded, optionalDependencies: { optional: "1.0.0" } },
      { dependencies: recorded, peerDependencies: { react: "19.0.0" } },
    ];
    for (const manifest of cases) {
      const lockfile = lockfileOf({ "": { dependencies: recorded } });
      expect(lockfileMatchesManifests(lockfile, project({ "": manifest }).manifests)).toBe(false);
    }
  });

  it("refuses a lockfile without packages or without a root entry", () => {
    const { manifests } = project({ "": ROOT });
    expect(lockfileMatchesManifests({ lockfileVersion: 3 }, manifests)).toBe(false);
    expect(lockfileMatchesManifests(lockfileOf({}), manifests)).toBe(false);
  });

  it("requires each included member and allows an omitted excluded member", () => {
    const member = { dependencies: { ms: "2.1.3" } };
    const rootManifest = { ...ROOT, workspaces: ["packages/*", "!packages/removed"] };
    const root = { "": rootManifest };
    const { manifests } = project({
      "": rootManifest,
      "packages/a": member,
      "packages/removed": member,
    });
    expect(lockfileMatchesManifests(lockfileOf({ ...root, "packages/a": member }), manifests)).toBe(
      true,
    );
    expect(
      lockfileMatchesManifests(
        lockfileOf({ ...root, "packages/a": { dependencies: { ms: "2.0.0" } } }),
        manifests,
      ),
    ).toBe(false);
    expect(lockfileMatchesManifests(lockfileOf(root), manifests)).toBe(false);
    expect(
      lockfileMatchesManifests(
        lockfileOf({ ...root, "packages/a": member, "packages/removed": member }),
        manifests,
      ),
    ).toBe(false);
  });
});
