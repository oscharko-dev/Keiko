import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INSTALL_INVENTORY_REASONS,
  INSTALL_INVENTORY_REASON_STATUS,
  INSTALL_INVENTORY_STATUSES,
  collectInstallInventory,
  defaultInstallInventoryContext,
  inventoryFrom,
  type InstallCandidate,
  type InstallInventory,
  type InstallInventoryContext,
} from "./install-inventory.js";
import { collectPortableCandidates } from "./install-inventory-sources.js";
import { createInstallReadFailureLog } from "./install-inventory-failures.js";
import { MAX_PACKAGE_MANIFEST_BYTES } from "./install-inventory-package.js";
import { renderInstallInventory } from "./install-inventory-render.js";
import { CURRENT_MEANING, NOT_COUNTED, installRecommendation } from "./install-inventory-text.js";
import { hashContent, saveState } from "./launcher-state.js";
import { launcherFor, type Platform } from "./launcher-platforms.js";
import { targetForHost, type PortableTarget } from "./portable-shared.js";

type AttestationMode = "attested" | "unattested" | "throws";

const attestation = vi.hoisted((): { mode: AttestationMode; root: string } => ({
  mode: "attested",
  root: "",
}));

vi.mock("./portable-install.js", () => ({
  attestPortableInstallRegistration: (): unknown => {
    if (attestation.mode === "throws") throw new Error("shortcut reader unavailable");
    return attestation.mode === "attested"
      ? {
          managedRoot: attestation.root,
          layout: { appRoot: `${attestation.root}/app` },
          manifest: {},
        }
      : { managedRoot: undefined, layout: undefined, manifest: undefined };
  },
}));

const tempRoots: string[] = [];
const hostTarget = targetForHost(process.platform, arch()) ?? "linux-x64";
const otherTarget: PortableTarget = hostTarget === "linux-x64" ? "windows-x64" : "linux-x64";

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-inventory-")));
  tempRoots.push(root);
  return root;
}

interface PackageFixture {
  readonly name?: string;
  readonly version?: string;
  readonly engines?: Readonly<Record<string, string>>;
  readonly built?: boolean;
  readonly manifest?: string;
}

// A built Keiko source checkout: the package plus the workspace sources npm does not ship.
function writeCheckout(root: string, version: string): string {
  writePackage(root, { version });
  mkdirSync(join(root, "packages", "keiko-cli"), { recursive: true });
  writeFileSync(join(root, "packages", "keiko-cli", "package.json"), "{}", "utf8");
  return root;
}

function writePackage(root: string, fixture: PackageFixture = {}): string {
  mkdirSync(root, { recursive: true });
  const manifest =
    fixture.manifest ??
    JSON.stringify({
      name: fixture.name ?? "@oscharko-dev/keiko",
      version: fixture.version ?? "1.7.2",
      ...(fixture.engines === undefined ? {} : { engines: fixture.engines }),
    });
  writeFileSync(join(root, "package.json"), manifest, "utf8");
  if (fixture.built !== false) {
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(join(root, "dist", "cli", "index.js"), "", "utf8");
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "", "utf8");
  }
  return root;
}

// A project install: npm writes the project's package.json beside its node_modules.
function projectPackageRoot(cwd: string): string {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "some-project" }), "utf8");
  return join(cwd, "node_modules", "@oscharko-dev", "keiko");
}

function context(
  cwd: string,
  overrides: Partial<InstallInventoryContext> = {},
): InstallInventoryContext {
  return defaultInstallInventoryContext({
    cwd,
    env: { PATH: "" },
    argv: [process.execPath],
    home: cwd,
    nodeVersion: "v26.13.1",
    runningVersion: "1.7.2",
    ...overrides,
  });
}

function collect(ctx: InstallInventoryContext): InstallInventory {
  return collectInstallInventory(ctx);
}

function candidate(overrides: Partial<InstallCandidate>): InstallCandidate {
  return {
    kind: "path-shim",
    version: undefined,
    location: undefined,
    identity: undefined,
    finding: undefined,
    ...overrides,
  };
}

function writeRegistration(
  stateDir: string,
  record: Readonly<Record<string, unknown>> | string,
): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "portable-install-state.json"),
    typeof record === "string" ? record : JSON.stringify(record),
    "utf8",
  );
}

function managedRecord(
  target: PortableTarget,
  version = "1.7.2",
): Readonly<Record<string, unknown>> {
  return {
    schemaVersion: 1,
    status: "managed",
    updateEligible: true,
    platformTarget: target,
    packageVersion: version,
    stable: true,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  attestation.mode = "attested";
  attestation.root = "";
});

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("inventory status rules", () => {
  it("recommends the exact newer prerelease for a stale npm project", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "project-package", identity: "old", version: "2.0.0-beta.1" }),
          candidate({ identity: "new", version: "2.0.0-beta.2" }),
          candidate({ identity: "stable", version: "1.7.2" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries[0]).toMatchObject({
      status: "stale",
      recommendation:
        "Update it in this project: `npm install @oscharko-dev/keiko@2.0.0-beta.2`. If that version is unavailable from your npm registry, start the newer install instead.",
    });
  });

  it("reads a UTF-8 BOM in a product package manifest", () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "package.json"), '{"name":"project"}');
    writePackage(projectPackageRoot(cwd), {
      manifest: '\uFEFF{"name":"@oscharko-dev/keiko","version":"1.7.2"}',
    });
    expect(collect(context(cwd)).entries[0]).toMatchObject({
      kind: "project-package",
      version: "1.7.2",
      reason: "newest-found",
    });
  });

  it("calls the newest readable version current and an older one stale", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", version: "1.7.2", identity: "a" }),
          candidate({ version: "1.6.0", identity: "b", pathRole: "shadowed" }),
          candidate({ kind: "project-package", version: "1.7.2-rc.1", identity: "c" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.newestVersion).toBe("1.7.2");
    expect(inventory.entries.map((entry) => [entry.status, entry.reason])).toEqual([
      ["current", "newest-found"],
      ["stale", "older-than-newest"],
      ["stale", "older-than-newest"],
    ]);
  });

  it("shows one install found twice once, with the version only the later source could read", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", version: undefined, identity: "same" }),
          candidate({ version: "1.7.2", identity: "same", pathRole: "winner" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        kind: "running-entry",
        sources: ["running-entry", "path-shim"],
        version: "1.7.2",
        pathRole: "winner",
        status: "current",
      }),
    ]);
  });

  it("keeps an npm location when earlier evidence already determines the install type", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({
            version: "1.7.2",
            location: "/project/app",
            identity: "same",
            installedAs: "project-bin",
          }),
          candidate({
            kind: "portable-registration",
            version: "1.7.2",
            location: "/portable",
            identity: "same",
            installedAs: "portable-root",
          }),
          candidate({ version: "1.8.0", identity: "new" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries[0]).toMatchObject({ location: "/project/app", status: "stale" });
    expect(inventory.entries[0]?.recommendation).toContain("in the project it belongs to");
  });

  it("keeps a portable root's next step when it merges into the running entry", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({
            kind: "running-entry",
            version: "1.7.2",
            identity: "same",
            location: "/portable/app",
          }),
          candidate({
            identity: "same",
            location: "/portable",
            finding: "package-json-damaged",
            installedAs: "portable-root",
            pathRole: "winner",
          }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        sources: ["running-entry", "path-shim"],
        location: "/portable",
        reason: "package-json-damaged",
        recommendation:
          "Get a fresh portable package. If the damaged folder occupies the setup destination, move it aside and keep its runtime state. Run setup from the fresh package.",
      }),
    ]);
  });

  it("keeps the PATH winner qualified when it merges into the running entry", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", identity: "same", version: "1.7.2" }),
          candidate({
            identity: "same",
            version: "1.7.2",
            pathRole: "winner",
            pathWinnerUncertain: true,
          }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toHaveLength(1);
    expect(inventory.entries[0]?.label).toContain("in the folders checked");
  });

  it("shows the place under the npm prefix when the running Keiko is also the global command", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", identity: "same", location: "/checkout" }),
          candidate({ identity: "same", location: "/prefix/lib/node_modules/@oscharko-dev/keiko" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries[0]?.location).toBe("/prefix/lib/node_modules/@oscharko-dev/keiko");
  });

  it("keeps the first global command's place when the same install is on PATH twice", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", identity: "same", location: "/checkout" }),
          candidate({ identity: "same", location: "/first", pathRole: "winner" }),
          candidate({ identity: "same", location: "/shadowed" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries[0]?.location).toBe("/first");
  });

  it("leaves an install that cannot run here out of the newest version and says so", () => {
    const project = candidate({ kind: "project-package", version: "1.8.0", identity: "p" });
    const unsupported = candidate({
      version: "1.9.0",
      identity: "s",
      finding: "node-engine-mismatch",
    });
    const inventory = inventoryFrom([{ candidates: [project, unsupported], skipped: [] }]);
    expect(inventory.newestVersion).toBe("1.8.0");
    expect(inventory.entries.map((entry) => entry.status)).toEqual(["current", "unsupported"]);
    const text = renderInstallInventory(inventory, { home: "/home/dev", platform: "linux" });
    expect(text).toContain(`"current" means the ${CURRENT_MEANING}`);
    expect(text).toContain(NOT_COUNTED);
  });

  it("gives a running global npm install the next step of its npm folder", () => {
    const running = candidate({ kind: "running-entry", version: "1.6.0", identity: "same" });
    const onPath = candidate({ version: "1.6.0", identity: "same", pathRole: "winner" });
    const newer = candidate({ kind: "project-package", version: "1.7.2", identity: "other" });
    const stale = inventoryFrom([{ candidates: [running, onPath, newer], skipped: [] }]).entries[0];
    expect(stale).toMatchObject({ kind: "running-entry", status: "stale" });
    expect(stale?.recommendation).toContain("npm uninstall -g --prefix <folder>");
    const damaged = inventoryFrom([
      {
        candidates: [
          running,
          candidate({ identity: "same", finding: "install-incomplete", pathRole: "winner" }),
        ],
        skipped: [],
      },
    ]).entries[0];
    expect(damaged).toMatchObject({ kind: "running-entry", reason: "install-incomplete" });
    expect(damaged?.recommendation).toContain("npm install -g --prefix <folder>");
    // Alone, the running entry does not know how it was installed.
    const alone = inventoryFrom([{ candidates: [running, newer], skipped: [] }]).entries[0];
    expect(alone?.recommendation).toBe("Start the newest install instead, or update this one.");
  });

  it.each([
    ["project-package", undefined],
    ["project-build", undefined],
    ["path-shim", "project-bin"],
    ["path-shim", "portable-root"],
    ["portable-registration", "portable-root"],
  ] as const)(
    "gives a stale running Keiko also found as %s (%s) that source's next step",
    (kind, installedAs) => {
      const merged = inventoryFrom([
        {
          candidates: [
            candidate({ kind: "running-entry", version: "1.6.0", identity: "same" }),
            candidate({ kind, version: "1.6.0", identity: "same", installedAs }),
            candidate({ kind: "project-package", version: "1.7.2", identity: "other" }),
          ],
          skipped: [],
        },
      ]).entries[0];
      expect(merged).toMatchObject({
        kind: "running-entry",
        sources: ["running-entry", kind],
        status: "stale",
      });
      expect(merged?.recommendation).toBe(
        installRecommendation(kind, "older-than-newest", installedAs, "1.7.2"),
      );
    },
  );

  it("shows one install reached twice on PATH once, under the folder that wins", () => {
    // Merged-usr `/bin` and `/usr/bin`, or a Windows junction: the same package behind two folders.
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ version: "1.7.2", identity: "same", pathRole: "winner" }),
          candidate({ version: "1.7.2", identity: "same", pathRole: "shadowed" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toEqual([
      expect.objectContaining({ sources: ["path-shim"], pathRole: "winner", status: "current" }),
    ]);
  });

  it("calls a single old install current, never stale", () => {
    const inventory = inventoryFrom([
      { candidates: [candidate({ version: "0.9.0", identity: "a" })], skipped: [] },
    ]);
    expect(inventory.entries[0]).toMatchObject({ status: "current", reason: "newest-found" });
  });

  it("never lets a damaged or unreadable install make a healthy one stale", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ version: "1.6.0", identity: "a" }),
          candidate({ version: "9.0.0", identity: "b", finding: "package-json-damaged" }),
          candidate({ version: "latest", identity: "c" }),
          candidate({ version: undefined, identity: "d" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries.map((entry) => entry.reason)).toEqual([
      "newest-found",
      "package-json-damaged",
      "version-unreadable",
      "version-unreadable",
    ]);
  });

  it("leaves a first source its place when a later PATH command starts the same install", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "project-package", identity: "x", location: "/app/keiko" }),
          candidate({ kind: "path-shim", identity: "x", location: "/global/keiko" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "project-package", location: "/app/keiko" }),
    ]);
  });

  it("shows one install found through two sources once, under its first source", () => {
    const inventory = inventoryFrom([
      {
        candidates: [candidate({ kind: "running-entry", version: "1.7.2", identity: "x" })],
        skipped: [],
      },
      {
        candidates: [candidate({ kind: "path-shim", identity: "x", pathRole: "winner" })],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toHaveLength(1);
    expect(inventory.entries[0]).toMatchObject({
      kind: "running-entry",
      sources: ["running-entry", "path-shim"],
      label: "Running Keiko, also the first Keiko on PATH",
      pathRole: "winner",
      status: "current",
      recommendation: undefined,
    });
  });

  it("gives every entry its label and the next step for its reason", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "project-package", version: "1.6.0", identity: "a" }),
          candidate({ kind: "path-shim", version: "1.7.2", identity: "b", pathRole: "winner" }),
        ],
        skipped: [],
      },
    ]);
    expect(
      inventory.entries.map(({ label, recommendation }) => ({ label, recommendation })),
    ).toEqual([
      {
        label: "Keiko installed in this project",
        recommendation:
          "Update it in this project: `npm install @oscharko-dev/keiko@1.7.2`. If that version is unavailable from your npm registry, start the newer install instead.",
      },
      { label: "Keiko on PATH, the first one found", recommendation: undefined },
    ]);
  });

  it("maps every reason code to exactly one status", () => {
    for (const reason of INSTALL_INVENTORY_REASONS) {
      expect(INSTALL_INVENTORY_STATUSES).toContain(INSTALL_INVENTORY_REASON_STATUS[reason]);
    }
  });
});

describe("project and running entry", () => {
  it("shows a newer installed version at the running entry and tells the operator to restart", () => {
    const cwd = makeRoot();
    writeCheckout(cwd, "1.8.0");
    const ctx = context(cwd, { argv: [process.execPath, join(cwd, "dist", "cli", "index.js")] });
    const inventory = collect(ctx);

    expect(inventory.newestVersion).toBe("1.8.0");
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        kind: "running-entry",
        sources: ["running-entry", "project-build"],
        version: "1.7.2",
        installedVersion: "1.8.0",
        status: "stale",
        recommendation: "Restart Keiko from this location to use the installed version.",
      }),
    ]);
    expect(renderInstallInventory(inventory, ctx)).toContain("installed version: 1.8.0");
  });

  it("reports a newer prerelease on disk while comparing the running release to stable releases", () => {
    const cwd = makeRoot();
    writeCheckout(cwd, "1.8.0-rc.1");
    const ctx = context(cwd, { argv: [process.execPath, join(cwd, "dist", "cli", "index.js")] });
    const inventory = collect(ctx);
    expect(inventory.newestVersion).toBe("1.8.0-rc.1");
    expect(inventory.newestReleaseVersion).toBe("1.7.2");
    expect(inventory.entries[0]).toMatchObject({
      installedVersion: "1.8.0-rc.1",
      status: "current",
      recommendation: "Restart Keiko from this location to use the installed version.",
    });
  });

  it("keeps the most recent readable disk version when the same files change during collection", () => {
    const identity = "same";
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", version: "1.7.2", identity }),
          candidate({ kind: "project-package", version: "1.7.2", identity }),
          candidate({ version: "1.8.0", identity, pathRole: "winner" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries).toEqual([
      expect.objectContaining({ version: "1.7.2", installedVersion: "1.8.0", pathRole: "winner" }),
    ]);
  });

  it("directs a restart to the running install when that install is shadowed on PATH", () => {
    const identity = "same";
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", version: "1.7.2", identity }),
          candidate({ version: "1.8.1", identity: "other", pathRole: "winner" }),
          candidate({ version: "1.8.0", identity, pathRole: "shadowed" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.entries[0]).toMatchObject({
      pathRole: "shadowed",
      installedVersion: "1.8.0",
      recommendation: "Restart Keiko from this location to use the installed version.",
    });
  });

  it("reports a rolled-back disk version without recommending a restart", () => {
    const cwd = makeRoot();
    writeCheckout(cwd, "1.7.1");
    const ctx = context(cwd, { argv: [process.execPath, join(cwd, "dist", "cli", "index.js")] });
    expect(collect(ctx).entries[0]).toMatchObject({
      version: "1.7.2",
      installedVersion: "1.7.1",
      status: "current",
      recommendation: undefined,
    });
  });

  it("finds a built checkout and merges the running entry into it", () => {
    const cwd = makeRoot();
    writeCheckout(cwd, "1.7.2");
    const inventory = collect(
      context(cwd, { argv: [process.execPath, join(cwd, "dist", "cli", "index.js")] }),
    );
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        kind: "running-entry",
        sources: ["running-entry", "project-build"],
        location: cwd,
        status: "current",
      }),
    ]);
    expect(inventory.entries[0]?.installedVersion).toBeUndefined();
  });

  it("finds a project package and calls an older running global install stale", () => {
    const cwd = makeRoot();
    writePackage(projectPackageRoot(cwd), { version: "1.8.0" });
    const globalRoot = writePackage(join(makeRoot(), "global", "keiko"), { version: "1.7.2" });
    const inventory = collect(
      context(cwd, { argv: [process.execPath, join(globalRoot, "dist", "cli", "index.js")] }),
    );
    expect(inventory.entries.map((entry) => [entry.kind, entry.version, entry.status])).toEqual([
      ["running-entry", "1.7.2", "stale"],
      ["project-package", "1.8.0", "current"],
    ]);
  });

  it("ignores an unbuilt checkout, an unpacked package and a project without Keiko", () => {
    const cwd = makeRoot();
    writeCheckout(cwd, "1.7.2");
    rmSync(join(cwd, "dist"), { recursive: true, force: true });
    expect(collect(context(cwd)).entries).toEqual([]);
    // The npm package holds the same package.json and build, but none of the workspace sources.
    const unpacked = makeRoot();
    writePackage(unpacked, { version: "1.7.2" });
    expect(collect(context(unpacked)).entries).toEqual([]);
    // Another program laid out like the checkout: only its name tells it apart.
    const other = writeCheckout(makeRoot(), "1.7.2");
    writePackage(other, { name: "some-app" });
    expect(collect(context(other)).entries).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a checkout whose build cannot be looked at",
    () => {
      const cwd = makeRoot();
      writeCheckout(cwd, "1.7.2");
      rmSync(join(cwd, "dist"), { recursive: true, force: true });
      symlinkSync(join(cwd, "dist"), join(cwd, "dist"));

      const inventory = collect(context(cwd));

      expect(inventory.entries).toEqual([
        expect.objectContaining({ kind: "project-build", reason: "version-unreadable" }),
      ]);
      expect(inventory.readFailures).not.toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "shows a linked project package and the checkout it points to once",
    () => {
      const root = makeRoot();
      const checkout = writeCheckout(join(root, "checkout"), "1.7.2");
      const cwd = join(root, "project");
      const linked = projectPackageRoot(cwd);
      mkdirSync(join(linked, ".."), { recursive: true });
      symlinkSync(checkout, linked, "dir");
      const argv = [process.execPath, join(checkout, "dist", "cli", "index.js")];
      const { entries } = collect(context(cwd, { argv }));
      expect(entries).toHaveLength(1);
      expect(entries[0]?.sources).toEqual(
        expect.arrayContaining(["running-entry", "project-package"]),
      );
    },
  );

  it("reports a running entry it cannot place as skipped", () => {
    const cwd = makeRoot();
    for (const argv of [[process.execPath], [process.execPath, "relative/keiko.js"]]) {
      expect(collect(context(cwd, { argv })).skipped).toContainEqual({
        source: "running-entry",
        reason: "running-entry-unavailable",
        location: undefined,
      });
    }
  });

  it("keeps an entry outside an npm layout as its own location", () => {
    const cwd = makeRoot();
    const entry = join(cwd, "tools", "keiko.js");
    const inventory = collect(context(cwd, { argv: [process.execPath, entry] }));
    expect(inventory.entries[0]).toMatchObject({ kind: "running-entry", location: entry });
  });

  it.each([
    ["damaged package.json", { manifest: "{ not json" }, "package-json-damaged"],
    ["package.json that is not an object", { manifest: "[]" }, "package-json-damaged"],
    ["another package's name", { name: "keiko-other" }, "package-name-mismatch"],
    ["missing built files", { built: false }, "install-incomplete"],
    [
      "an engines range that rules out this Node.js",
      { engines: { node: ">=99" } },
      "node-engine-mismatch",
    ],
  ] as const)("reports a project package with %s", (_label, fixture, reason) => {
    const cwd = makeRoot();
    writePackage(projectPackageRoot(cwd), fixture);
    expect(collect(context(cwd)).entries[0]).toMatchObject({ kind: "project-package", reason });
  });

  it("records a manifest that is not JSON as a read failure, and one that is not an object as none", () => {
    const damaged = makeRoot();
    writePackage(projectPackageRoot(damaged), { manifest: "{ not json" });
    expect(collect(context(damaged)).readFailures).toEqual([
      { step: "package-manifest", errorKind: "validation-failed" },
    ]);
    const array = makeRoot();
    writePackage(projectPackageRoot(array), { manifest: "[]" });
    expect(collect(context(array)).readFailures).toEqual([]);
  });

  it("does not call a manifest without a name another program", () => {
    const cwd = makeRoot();
    writePackage(projectPackageRoot(cwd), { manifest: '{"version":"1.7.2"}' });
    expect(collect(context(cwd)).entries[0]).toMatchObject({ status: "current" });
  });

  it("does not take a working folder without a project package.json for a project", () => {
    // A global npm folder as the working folder: a project's next step would install into it.
    const cwd = makeRoot();
    writePackage(join(cwd, "node_modules", "@oscharko-dev", "keiko"), { version: "1.6.0" });
    const kinds = collect(context(cwd)).entries.map((entry) => entry.kind);
    expect(kinds).not.toContain("project-package");
  });

  it.skipIf(process.platform !== "win32")(
    "does not take a Windows npm global folder with a package.json for a project",
    () => {
      const cwd = makeRoot();
      writePackage(projectPackageRoot(cwd), { version: "1.6.0" });
      writeFileSync(join(cwd, "keiko.cmd"), "", "utf8");
      const kinds = collect(context(cwd)).entries.map((entry) => entry.kind);
      expect(kinds).not.toContain("project-package");
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not take the lib folder of a POSIX npm prefix with a package.json for a project",
    () => {
      const prefix = makeRoot();
      const cwd = join(prefix, "lib");
      writePackage(projectPackageRoot(cwd), { version: "1.6.0" });
      mkdirSync(join(prefix, "bin"), { recursive: true });
      symlinkSync(
        join("..", "lib", "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js"),
        join(prefix, "bin", "keiko"),
      );
      const kinds = collect(context(cwd)).entries.map((entry) => entry.kind);
      expect(kinds).not.toContain("project-package");
    },
  );

  // A link to itself cannot be looked into; each of the two probed build files has its own folder.
  it.skipIf(process.platform === "win32").each(["dist", "dist/cli", "dist/ui"])(
    "does not call a build folder it cannot look into a missing build (%s)",
    (folder) => {
      const cwd = makeRoot();
      writePackage(projectPackageRoot(cwd), { version: "1.6.0" });
      const unreadable = join(projectPackageRoot(cwd), folder);
      rmSync(unreadable, { recursive: true, force: true });
      symlinkSync(unreadable, unreadable);
      const inventory = collect(context(cwd));
      expect(inventory.entries[0]).toMatchObject({ reason: "version-unreadable" });
      expect(inventory.readFailures.map((failure) => failure.step)).toContain("folder-stat");
    },
  );

  it("reports a project package folder without package.json as incomplete", () => {
    const cwd = makeRoot();
    mkdirSync(projectPackageRoot(cwd), { recursive: true });
    expect(collect(context(cwd)).entries[0]).toMatchObject({ reason: "install-incomplete" });
  });

  it("reads a package.json of exactly the size bound and calls a larger one damaged by its size alone", () => {
    const valid = JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.7.2" });
    const padded = (size: number): string => valid + " ".repeat(size - valid.length);
    const atBound = makeRoot();
    writePackage(projectPackageRoot(atBound), { manifest: padded(MAX_PACKAGE_MANIFEST_BYTES) });
    expect(collect(context(atBound)).entries[0]).toMatchObject({ status: "current" });
    // The same valid manifest, one byte larger: only the bound can call it damaged.
    const overBound = makeRoot();
    writePackage(projectPackageRoot(overBound), {
      manifest: padded(MAX_PACKAGE_MANIFEST_BYTES + 1),
    });
    const inventory = collect(context(overBound));
    expect(inventory.entries[0]).toMatchObject({ reason: "package-json-damaged" });
    expect(inventory.readFailures).toEqual([]);
  });
});

describe("portable registration", () => {
  function stateDirOf(cwd: string): string {
    return join(cwd, ".keiko");
  }

  it("skips both state sources when the state folder does not exist, without creating it", () => {
    const cwd = makeRoot();
    const inventory = collect(context(cwd));
    expect(inventory.skipped).toEqual(
      expect.arrayContaining([
        { source: "portable-registration", reason: "state-dir-absent", location: stateDirOf(cwd) },
        { source: "launcher-records", reason: "state-dir-absent", location: stateDirOf(cwd) },
      ]),
    );
  });

  it("reads the state folder named by KEIKO_STATE_DIR", () => {
    const cwd = makeRoot();
    const stateDir = join(makeRoot(), "state");
    attestation.root = join(cwd, "Keiko");
    writeRegistration(stateDir, managedRecord(hostTarget));
    const inventory = collect(context(cwd, { env: { PATH: "", KEIKO_STATE_DIR: stateDir } }));
    expect(inventory.entries[0]).toMatchObject({
      kind: "portable-registration",
      status: "current",
    });
  });

  it("shows a running portable Keiko once, recognised by its app folder", () => {
    const cwd = makeRoot();
    attestation.root = join(cwd, "Programs", "Keiko");
    const appRoot = writePackage(`${attestation.root}/app`, { version: "1.7.2" });
    writeRegistration(stateDirOf(cwd), managedRecord(hostTarget, "1.7.2"));
    const argv = [process.execPath, join(appRoot, "dist", "cli", "index.js")];
    expect(collect(context(cwd, { argv })).entries).toEqual([
      expect.objectContaining({
        kind: "running-entry",
        sources: ["running-entry", "portable-registration"],
        status: "current",
      }),
    ]);
  });

  it("tells a stale registered portable install to take the newest portable package", () => {
    const cwd = makeRoot();
    attestation.root = join(cwd, "Keiko");
    writePackage(projectPackageRoot(cwd), { version: "1.7.2" });
    writeRegistration(stateDirOf(cwd), managedRecord(hostTarget, "1.6.0"));
    const stale = collect(context(cwd)).entries.find(
      (entry) => entry.kind === "portable-registration",
    );
    expect(stale).toMatchObject({
      status: "stale",
      recommendation:
        "Update this portable Keiko with the newest portable package, or remove it if you no longer use it.",
    });
  });

  it("still checks the profile registration when KEIKO_STATE_DIR is empty", () => {
    const home = makeRoot();
    attestation.root = join(home, "Programs", "Keiko");
    writeRegistration(join(home, ".keiko"), managedRecord(hostTarget));
    const env = { PATH: "", KEIKO_STATE_DIR: "" };
    expect(collect(context(makeRoot(), { home, env })).entries).toEqual([
      expect.objectContaining({ kind: "portable-registration", location: attestation.root }),
    ]);
  });

  it("shows only a product version from the registration", () => {
    const cwd = makeRoot();
    attestation.root = join(cwd, "Keiko");
    writeRegistration(stateDirOf(cwd), {
      ...managedRecord(hostTarget),
      packageVersion: "1.7.2\u001b[2J",
    });
    const entry = collect(context(cwd)).entries[0];
    expect(entry).toBeDefined();
    expect(entry?.version).toBeUndefined();
  });

  it("shows an attested portable install with its version and root", () => {
    const cwd = makeRoot();
    attestation.root = join(cwd, "Programs", "Keiko");
    writeRegistration(stateDirOf(cwd), managedRecord(hostTarget, "1.7.2"));
    expect(collect(context(cwd)).entries).toEqual([
      expect.objectContaining({
        kind: "portable-registration",
        version: "1.7.2",
        location: attestation.root,
        status: "current",
      }),
    ]);
  });

  it.each([
    ["a damaged registration", "{ truncated", undefined, "portable-registration-damaged"],
    [
      "an unknown registration schema",
      { schemaVersion: 9, status: "managed" },
      undefined,
      "portable-registration-damaged",
    ],
    [
      "a failed setup",
      {
        schemaVersion: 1,
        status: "setup-failed",
        updateEligible: false,
        platformTarget: hostTarget,
        packageVersion: "1.7.2",
        stable: true,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      undefined,
      "portable-setup-failed",
    ],
    ["another platform", managedRecord(otherTarget), undefined, "platform-mismatch"],
    [
      "a root that cannot be attested",
      managedRecord(hostTarget),
      "unattested",
      "portable-root-unattested",
    ],
    [
      "an attestation that cannot run",
      managedRecord(hostTarget),
      "throws",
      "portable-attestation-unavailable",
    ],
  ] as const)("reports %s", (_label, record, mode, reason) => {
    const cwd = makeRoot();
    if (mode !== undefined) attestation.mode = mode;
    writeRegistration(stateDirOf(cwd), record);
    const inventory = collect(context(cwd));
    const entry = inventory.entries[0];
    expect(entry).toMatchObject({ kind: "portable-registration", reason });
    expect(entry?.status).toBe(INSTALL_INVENTORY_REASON_STATUS[reason]);
    expect(inventory.readFailures).toEqual(
      mode === "throws" ? [{ step: "portable-attestation", errorKind: "read-failed" }] : [],
    );
  });

  it("reports an oversized portable registration without treating it as a valid record", () => {
    const cwd = makeRoot();
    const record = JSON.stringify(managedRecord(hostTarget));
    writeRegistration(stateDirOf(cwd), record.padEnd(1_048_577, " "));
    const inventory = collect(context(cwd));
    expect(inventory.entries[0]).toMatchObject({
      reason: "portable-registration-unreadable",
      status: "ambiguous",
    });
    expect(inventory.readFailures).toEqual([
      { step: "portable-registration", errorKind: "read-failed" },
    ]);
  });

  it("does not attest a record for another processor on Linux", () => {
    const cwd = makeRoot();
    attestation.root = join(cwd, "Programs", "Keiko");
    writeRegistration(stateDirOf(cwd), managedRecord("linux-x64"));
    expect(collect(context(cwd, { platform: "linux", arch: "arm64" })).entries).toEqual([
      expect.objectContaining({ kind: "portable-registration", reason: "platform-mismatch" }),
    ]);
  });

  it("does not list the profile folder, an extra look, among the places skipped", () => {
    const home = makeRoot();
    const cwd = makeRoot();
    const skipped = collect(context(cwd, { home })).skipped;
    expect(skipped.map(({ location }) => location)).toContain(stateDirOf(cwd));
    expect(skipped.map(({ location }) => location)).not.toContain(stateDirOf(home));
  });

  it.each([
    [
      "portable-registration-damaged",
      (stateDir: string): void => {
        writeRegistration(stateDir, "{ damaged");
      },
    ],
    [
      "portable-registration-unreadable",
      (stateDir: string): void => {
        mkdirSync(join(stateDir, "portable-install-state.json"), { recursive: true });
      },
    ],
    [
      "portable-root-unattested",
      (stateDir: string): void => {
        attestation.mode = "unattested";
        writeRegistration(stateDir, managedRecord(hostTarget));
      },
    ],
  ])("points profile %s advice at the home state from a project", (reason, arrange) => {
    const home = makeRoot();
    const cwd = makeRoot();
    mkdirSync(stateDirOf(cwd));
    arrange(stateDirOf(home));
    const entry = collect(context(cwd, { home })).entries[0];
    expect(entry).toMatchObject({
      reason,
      recommendation:
        "Run `keiko repair --dry-run` from your home folder to check this registration.",
    });
  });

  it("includes the profile's managed portable registration from a different project", () => {
    const home = makeRoot();
    const cwd = makeRoot();
    mkdirSync(stateDirOf(cwd));
    attestation.root = join(home, "Programs", "Keiko");
    writeRegistration(stateDirOf(home), managedRecord(hostTarget));
    const inventory = collect(context(cwd, { home }));
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "portable-registration", location: attestation.root }),
    ]);
    expect(
      collect(context(cwd, { home, env: { KEIKO_STATE_DIR: stateDirOf(cwd) } })).entries,
    ).toEqual([]);
  });

  it.each([
    ["darwin", "x64", "macos-arm64"],
    ["win32", "arm64", "windows-x64"],
  ] as const)(
    "does not equate the %s %s Node process with the host architecture",
    (platform, arch, target) => {
      const cwd = makeRoot();
      attestation.root = join(cwd, "Programs", "Keiko");
      writeRegistration(stateDirOf(cwd), managedRecord(target));
      const scope = {
        ...context(cwd, { platform, arch }),
        readFailureLog: createInstallReadFailureLog(),
      };
      const inventory = inventoryFrom([collectPortableCandidates(scope)]);
      expect(inventory.entries[0]).toMatchObject({
        kind: "portable-registration",
        status: "current",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "says nothing about a registration behind a linked home folder that holds none",
    () => {
      const real = makeRoot();
      const home = join(makeRoot(), "home");
      symlinkSync(real, home);
      mkdirSync(stateDirOf(home));
      const inventory = collect(context(makeRoot(), { home }));
      expect(inventory.entries).toEqual([]);
      expect(inventory.readFailures).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a registration that is a link to nothing as unreadable",
    () => {
      const cwd = makeRoot();
      mkdirSync(stateDirOf(cwd));
      symlinkSync(join(cwd, "gone"), join(stateDirOf(cwd), "portable-install-state.json"));
      expect(collect(context(cwd)).entries[0]).toMatchObject({
        reason: "portable-registration-unreadable",
      });
    },
  );

  it("reports a registration path that is a folder as unreadable, not as a crash", () => {
    const cwd = makeRoot();
    mkdirSync(join(stateDirOf(cwd), "portable-install-state.json"), { recursive: true });
    const inventory = collect(context(cwd));
    expect(inventory.entries[0]).toMatchObject({
      reason: "portable-registration-unreadable",
      status: "ambiguous",
    });
    expect(inventory.readFailures.map((failure) => failure.step)).toEqual([
      "portable-registration",
    ]);
  });
});

describe("launcher records", () => {
  const platform = process.platform as Platform;

  function writeLauncher(home: string, content: string | undefined): string {
    const dir = launcherFor(platform).installDirFor(home);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, launcherFor(platform).safeFileName());
    if (content !== undefined) writeFileSync(path, content, "utf8");
    return path;
  }

  function recordLauncher(stateDir: string, path: string, content: string): void {
    saveState(stateDir, {
      version: 1,
      entries: [{ path, platform, contentSha256: hashContent(content), createdAt: "2026-12-01" }],
    });
  }

  it("reports conflicting content hashes for the same shortcut as damaged state", () => {
    const cwd = makeRoot();
    const path = writeLauncher(cwd, "launch keiko\n");
    const entries = ["launch keiko\n", "previous launcher\n"].map((content) => ({
      path,
      platform,
      contentSha256: hashContent(content),
      createdAt: "2026-12-01",
    }));
    saveState(join(cwd, ".keiko"), { version: 1, entries });
    expect(collect(context(cwd)).entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
  });

  it("deduplicates shortcut records and reports how many distinct paths exceeded the scan limit", () => {
    const cwd = makeRoot();
    const shortcut = writeLauncher(cwd, undefined);
    const entry = {
      path: shortcut,
      platform,
      contentSha256: hashContent("launch keiko\n"),
      createdAt: "2026-12-01",
    };
    saveState(join(cwd, ".keiko"), {
      version: 1,
      entries: Array.from({ length: 100 }, () => entry),
    });
    expect(collect(context(cwd)).entries).toHaveLength(1);
    const entries = Array.from({ length: 260 }, (_, index) => ({
      ...entry,
      path: `${entry.path}-${String(index)}`,
    }));
    saveState(join(cwd, ".keiko"), { version: 1, entries });
    const limited = collect(context(cwd));
    expect(limited.entries).toHaveLength(256);
    expect(renderInstallInventory(limited, { home: cwd, platform })).toContain(
      "launcher records beyond the scan limit (4)",
    );
    saveState(join(cwd, ".keiko"), { version: 1, entries: entries.slice(0, 256) });
    expect(renderInstallInventory(collect(context(cwd)), { home: cwd, platform })).not.toContain(
      "launcher records beyond the scan limit",
    );
    saveState(join(cwd, ".keiko"), { version: 1, entries: entries.slice(0, 257) });
    expect(renderInstallInventory(collect(context(cwd)), { home: cwd, platform })).toContain(
      "launcher records beyond the scan limit (1)",
    );
  });

  it("lists nothing for an intact shortcut", () => {
    const cwd = makeRoot();
    const path = writeLauncher(cwd, "launch keiko\n");
    recordLauncher(join(cwd, ".keiko"), path, "launch keiko\n");
    expect(collect(context(cwd)).entries).toEqual([]);
  });

  it("reports an oversized shortcut as unverified even when its recorded hash matches", () => {
    const cwd = makeRoot();
    const content = " ".repeat(1_048_577);
    const shortcut = writeLauncher(cwd, content);
    recordLauncher(join(cwd, ".keiko"), shortcut, content);
    const inventory = collect(context(cwd));
    expect(inventory.entries[0]).toMatchObject({
      reason: "launcher-target-modified",
      location: shortcut,
    });
    expect(inventory.readFailures).toEqual([
      { step: "launcher-shortcut", errorKind: "read-failed" },
    ]);
  });

  it.each([
    ["missing", undefined, "launcher-target-missing"],
    ["changed", "edited by hand\n", "launcher-target-modified"],
  ] as const)("reports a %s shortcut", (_label, content, reason) => {
    const cwd = makeRoot();
    const path = writeLauncher(cwd, content);
    recordLauncher(join(cwd, ".keiko"), path, "launch keiko\n");
    expect(collect(context(cwd)).entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason, location: path }),
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "keeps independent launcher records when one path cannot resolve",
    () => {
      const cwd = makeRoot();
      const missing = writeLauncher(cwd, undefined);
      const unresolved = join(launcherFor(platform).installDirFor(cwd), "old-keiko");
      symlinkSync(join(cwd, "old-install"), unresolved);
      saveState(join(cwd, ".keiko"), {
        version: 1,
        entries: [unresolved, missing].map((path) => ({
          path,
          platform,
          contentSha256: hashContent("launch keiko\n"),
          createdAt: "2026-12-01",
        })),
      });
      expect(collect(context(cwd)).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: "launcher-target-missing", location: missing }),
          expect.objectContaining({ reason: "launcher-state-unreadable" }),
        ]),
      );
    },
  );

  it("reports a shortcut it cannot read as changed and records the read failure", () => {
    const cwd = makeRoot();
    const path = writeLauncher(cwd, undefined);
    mkdirSync(path);
    recordLauncher(join(cwd, ".keiko"), path, "launch keiko\n");
    const inventory = collect(context(cwd));
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-target-modified" }),
    ]);
    expect(inventory.readFailures.map((failure) => failure.step)).toEqual(["launcher-shortcut"]);
  });

  it("reports damaged launcher state without crashing", () => {
    const cwd = makeRoot();
    const stateDir = join(cwd, ".keiko");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "launcher-state.json"), "{ not json", "utf8");
    const inventory = collect(context(cwd));
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
    expect(inventory.readFailures).toEqual([
      { step: "launcher-state", errorKind: "validation-failed" },
    ]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports launcher state it may not read as unreadable and counts the read failure",
    () => {
      const cwd = makeRoot();
      const stateDir = join(cwd, ".keiko");
      mkdirSync(stateDir, { recursive: true });
      const file = join(stateDir, "launcher-state.json");
      writeFileSync(file, '{"version":1,"entries":[]}', "utf8");
      chmodSync(file, 0o000);
      try {
        const inventory = collect(context(cwd));
        expect(inventory.entries).toEqual([
          expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-unreadable" }),
        ]);
        expect(inventory.readFailures).toContainEqual({
          step: "launcher-state",
          errorKind: "permission-denied",
        });
      } finally {
        chmodSync(file, 0o600);
      }
    },
  );
});

describe("launcher state that the reader drops without a warning", () => {
  function writeLauncherState(cwd: string, text: string): void {
    const stateDir = join(cwd, ".keiko");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "launcher-state.json"), text, "utf8");
  }

  it.each([
    ["entries that are not a list", '{"version":1,"entries":"x"}'],
    ["another schema version", '{"version":7,"entries":[]}'],
    ["a record of the wrong shape", '{"version":1,"entries":[{"path":1}]}'],
    ["a file that is not an object", "[1,2]"],
  ] as const)("reports %s as damaged", (_label, text) => {
    const cwd = makeRoot();
    writeLauncherState(cwd, text);
    expect(collect(context(cwd)).entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
  });

  it("lists nothing for an intact, empty launcher state", () => {
    const cwd = makeRoot();
    writeLauncherState(cwd, '{"version":1,"entries":[]}');
    expect(collect(context(cwd)).entries).toEqual([]);
  });

  it("reports launcher state above its size limit as damaged", () => {
    const cwd = makeRoot();
    writeLauncherState(cwd, '{"version":1,"entries":[]}'.padEnd(1_048_577, " "));
    expect(collect(context(cwd)).entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
  });

  it("reports a launcher state path that is a folder as damaged", () => {
    const cwd = makeRoot();
    mkdirSync(join(cwd, ".keiko", "launcher-state.json"), { recursive: true });
    expect(collect(context(cwd)).entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
  });
});

describe("state folder resolution", () => {
  it("treats an empty KEIKO_STATE_DIR as unset, like the Activity Log writer", () => {
    const cwd = makeRoot();
    writeRegistration(cwd, managedRecord(otherTarget));
    const inventory = collect(context(cwd, { env: { PATH: "", KEIKO_STATE_DIR: "" } }));
    expect(inventory.entries).toEqual([]);
    expect(inventory.skipped).toContainEqual({
      source: "portable-registration",
      reason: "state-dir-absent",
      location: join(cwd, ".keiko"),
    });
  });
});

describe("hostile and unusual versions", () => {
  it("keeps only a product version from a manifest and prints nothing else of it", () => {
    const cwd = makeRoot();
    writePackage(projectPackageRoot(cwd), {
      manifest: JSON.stringify({
        name: "@oscharko-dev/keiko",
        version: "1.7.2\u001b[2J\nstatus: current",
        description: "secret-token-value",
      }),
    });
    const inventory = collect(context(cwd));
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        kind: "project-package",
        version: undefined,
        reason: "version-unreadable",
      }),
    ]);
    expect(JSON.stringify(inventory)).not.toContain("secret-token-value");
  });

  it("drops a version longer than a product version can be", () => {
    const cwd = makeRoot();
    writePackage(projectPackageRoot(cwd), { version: `1.7.2-${"a".repeat(200)}` });
    expect(collect(context(cwd)).entries[0]).toMatchObject({ version: undefined });
  });

  it("compares releases with releases, so a release candidate never makes a release stale", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ kind: "running-entry", version: "1.7.2", identity: "a" }),
          candidate({ kind: "project-package", version: "1.8.0-rc.1", identity: "b" }),
          candidate({ kind: "path-shim", version: "1.6.0", identity: "c" }),
          candidate({ kind: "path-shim", version: "1.7.2-rc.1", identity: "d" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.newestVersion).toBe("1.8.0-rc.1");
    expect(inventory.newestReleaseVersion).toBe("1.7.2");
    expect(inventory.entries.map((entry) => [entry.version, entry.status])).toEqual([
      ["1.7.2", "current"],
      ["1.8.0-rc.1", "current"],
      ["1.6.0", "stale"],
      ["1.7.2-rc.1", "stale"],
    ]);
  });

  it("compares prereleases with everything when no release is installed", () => {
    const inventory = inventoryFrom([
      {
        candidates: [
          candidate({ version: "1.8.0-rc.1", identity: "a" }),
          candidate({ version: "1.8.0-rc.2", identity: "b" }),
        ],
        skipped: [],
      },
    ]);
    expect(inventory.newestReleaseVersion).toBeUndefined();
    expect(inventory.entries.map((entry) => entry.status)).toEqual(["stale", "current"]);
  });
});
