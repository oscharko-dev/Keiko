import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";
import { it, expect } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/desktop/custody.mjs";
import "../../../../scripts/testing/release-lab/folders/index.mjs";
import {
  assertDownloads,
  assertFolderEntries,
  assertLauncherMode,
  assertNativeMacArchitecture,
  assertUnprovisionedFolder,
  requiredNode,
  assertContents,
  assertLaunchIdentity,
  assertNewLaunch,
  assertExternallyManaged,
  assertInstalledRecord,
  assertRuntimeBytes,
  assertRuntimeVersion,
  lockedTarballs,
  registryPath,
} from "../../../../scripts/testing/release-lab/folders/comparison.mjs";

const byte = { digest: "a", executable: true };

it("keeps translated Node out of a native macOS architecture receipt", () => {
  expect(() => {
    assertNativeMacArchitecture("arm64", "arm64", "Apple M4");
    assertNativeMacArchitecture("x64", "x86_64", "Intel Core i7");
  }).not.toThrow();
  expect(() => {
    assertNativeMacArchitecture("x64", "x86_64", "Apple M4");
  }).toThrow("folder-native-architecture");
});

it("keeps folder archive names distinct on the supported filesystems", () => {
  const normal = ["Keiko/runtime/README.md", "Keiko/.portable/setup-manifest.json"];
  expect(() => {
    assertFolderEntries(normal);
  }).not.toThrow();
  expect(() => {
    assertFolderEntries([...normal, "Keiko/runtime/Readme.md"]);
  }).toThrow("folder-duplicate");
  // Directories merge on these filesystems too, and a name cannot be both a file and a directory.
  for (const clash of ["Keiko/Runtime/other.md", "Keiko/runtime", "Keiko/runtime/README.md/x"]) {
    expect(() => {
      assertFolderEntries([...normal, clash]);
    }, clash).toThrow("folder-duplicate");
  }
  expect(() => {
    assertFolderEntries([...normal, "Keiko/runtime/./example.txt"]);
  }).toThrow("folder-member-spelling");
});

it("checks that a companion contains no provisioned configuration", () => {
  const manifest = { provisionedConfig: false };
  expect(() => {
    assertUnprovisionedFolder(["Keiko/README.md"], manifest);
  }).not.toThrow();
  expect(() => {
    assertUnprovisionedFolder(["Keiko/KEIKO.CONFIG.JSON"], manifest);
  }).toThrow("folder-provisioned");
});

it("keeps the owner's executable bit through the folder's private extraction", () => {
  expect(() => {
    assertLauncherMode(0o111);
  }).not.toThrow();
  expect(() => {
    assertLauncherMode(0o011);
  }).toThrow("folder-launcher-mode");
  const expected = new Map([["bin/node", { ...byte, executeBits: 0o111 }]]);
  const packaged = new Map([["bin/node", { ...byte, executeBits: 0o100 }]]);
  expect(() => {
    assertContents(expected, packaged, true);
  }).not.toThrow();
  const changed = new Map([["bin/node", { ...byte, executeBits: 0o011 }]]);
  expect(() => {
    assertContents(expected, changed, true);
  }).toThrow("payload-mode");
});

const npm = "lib/node_modules/npm/bin/npm-cli.js";
const source = new Map(
  [
    "bin/node",
    npm,
    "lib/node_modules/npm/README.md",
    "LICENSE",
    "include/node.h",
    "share/man/node.1",
    "CHANGELOG.md",
    "README.md",
  ].map((key) => [key, byte]),
);
it("LAB-0113 checks all retained runtime entries and only the documented top-level removals", () => {
  const wanted = requiredNode(source);
  expect([...wanted.keys()]).toEqual([
    "bin/node",
    npm,
    "lib/node_modules/npm/README.md",
    "LICENSE",
  ]);
  expect(() => {
    assertContents(wanted, wanted, true);
  }).not.toThrow();
  for (const path of wanted.keys()) {
    for (const delta of [{ digest: "b" }, { executable: false }]) {
      const changed = new Map(wanted);
      changed.set(path, { ...byte, ...delta });
      expect(() => {
        assertContents(wanted, changed, true);
      }).toThrow();
    }
  }
  expect(() => {
    assertContents(wanted, source, true);
  }).toThrow("payload-count");
  expect(() => requiredNode(new Map([["bin/node", byte]]))).toThrow("npm-runtime");
});
it("requires a complete SHA-512 digest on every external download", () => {
  const pkg = {
    resolved: "https://registry.npmjs.org/example/-/example.tgz",
    integrity: "sha512-" + "A".repeat(86) + "==",
  };
  const good = { "": {}, "node_modules/one": pkg, "node_modules/two": pkg };
  expect(assertDownloads(good)).toHaveLength(2);
  for (const fault of [
    { link: true },
    { resolved: "file:local-copy" },
    { integrity: "sha512-" },
    { integrity: undefined },
  ]) {
    expect(() => assertDownloads({ ...good, "node_modules/two": { ...pkg, ...fault } })).toThrow();
  }
  expect(() => assertDownloads({ "": {} })).toThrow("empty-lock");
});

it("keeps registry requests bound to the same locked tarball after npm URL encoding", () => {
  const url = "https://registry.npmjs.org/@oscharko-dev/keiko/-/keiko-1.6.0.tgz";
  const integrity = "sha512-" + "A".repeat(86) + "==";
  const routes = lockedTarballs({ "node_modules/keiko": { resolved: url, integrity } });
  expect(routes.get(registryPath("/@oscharko-dev%2fkeiko/-/keiko-1.6.0.tgz"))).toBe(
    "0".repeat(128) + ".tgz",
  );
  expect(() => registryPath("https://other.invalid/example/-/example.tgz")).toThrow(
    "folder-registry-origin",
  );
  expect(() => registryPath("/example")).toThrow("folder-registry-path");
  expect(() =>
    lockedTarballs({
      "node_modules/one": { resolved: url, integrity },
      "node_modules/two": { resolved: url, integrity: "sha512-" + "B".repeat(86) + "==" },
    }),
  ).toThrow("folder-conflicting-tarball");
});

it("rejects a healthy response from a different launch or executable", () => {
  const first = {
    status: "ok",
    version: "1.6.0",
    launchId: "1".repeat(32),
    instanceId: "server-one",
  };
  const second = { ...first, launchId: "2".repeat(32), instanceId: "server-two" };
  expect(() => {
    assertLaunchIdentity(first, "1.6.0", { pid: 3, launchId: first.launchId }, true);
  }).not.toThrow();
  expect(() => {
    assertLaunchIdentity(first, "1.6.0", { pid: 3, launchId: second.launchId }, true);
  }).toThrow("folder-launch-identity");
  expect(() => {
    assertLaunchIdentity(first, "1.6.0", { pid: 3, launchId: first.launchId }, false);
  }).toThrow("folder-launch-identity");
  const pid = { pid: 3, launchId: first.launchId };
  for (const health of [
    undefined,
    { ...first, status: "degraded" },
    { ...first, version: "1.5.9" },
    { ...first, launchId: "short" },
    { ...first, instanceId: "" },
    { ...first, instanceId: undefined },
  ]) {
    expect(() => {
      assertLaunchIdentity(health, "1.6.0", pid, true);
    }, JSON.stringify(health)).toThrow("folder-launch-identity");
  }
  for (const record of [undefined, { ...pid, pid: 0 }, { ...pid, pid: 1.5 }]) {
    expect(() => {
      assertLaunchIdentity(first, "1.6.0", record, true);
    }, JSON.stringify(record)).toThrow("folder-launch-identity");
  }
  expect(() => {
    assertNewLaunch(first, second);
  }).not.toThrow();
  expect(() => {
    assertNewLaunch(first, { ...second, launchId: first.launchId });
  }).toThrow("folder-reused-launch");
  expect(() => {
    assertNewLaunch(first, { ...second, instanceId: first.instanceId });
  }).toThrow("folder-reused-launch");
});

it("requires exactly one runtime listener from the matching folder launch", async () => {
  const launch = { pid: 231, launchId: "1".repeat(32) };
  const observed = { kind: "runtime-listener", ...launch, port: 41983 };
  const retired = { ...observed, launchId: "2".repeat(32) };
  const { assertFolderRuntimeListener } =
    (await import("../../../../scripts/testing/release-lab/folders/index.mjs")) as unknown as {
      assertFolderRuntimeListener: (
        observations: readonly (typeof observed)[],
        identity: typeof launch,
        runtimePort: number,
      ) => void;
    };
  expect(() => {
    assertFolderRuntimeListener([retired, observed], launch, 41983);
  }).not.toThrow();
  expect(() => {
    assertFolderRuntimeListener([retired], launch, 41983);
  }).toThrow("folder-runtime-listener");
  expect(() => {
    assertFolderRuntimeListener([observed], launch, 41984);
  }).toThrow("folder-runtime-listener");
  expect(() => {
    assertFolderRuntimeListener([observed, observed], launch, 41983);
  }).toThrow("folder-runtime-listener");
});

it("keeps the native Settings profile in private application state without a credential", async () => {
  const { seedFolderSettingsProfile } =
    (await import("../../../../scripts/testing/release-lab/folders/index.mjs")) as unknown as {
      seedFolderSettingsProfile: (state: string, port: number) => () => void;
    };
  const home = mkdtempSync(join(tmpdir(), "keiko-folder-settings-"));
  try {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(home, {
        securityLogSink: nullSecurityLogSink(),
        inheritToChildren: true,
      });
    }
    const state = join(home, ".keiko-standalone");
    const path = join(state, "ui", "keiko.config.json");
    const verify = seedFolderSettingsProfile(state, 41984);
    const provider = { modelId: "folder-lab-offline", baseUrl: "http://127.0.0.1:41984/v1" };
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ providers: [provider] }));
    expect(verify).not.toThrow();
    writeFileSync(
      path,
      JSON.stringify({ providers: [{ ...provider, apiKey: "synthetic-value" }] }),
    );
    expect(verify).toThrow("folder-settings-profile");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("admits only the private application state and exact lifecycle guard footprint", async () => {
  const { assertStandaloneHome } =
    (await import("../../../../scripts/testing/release-lab/folders/index.mjs")) as unknown as {
      assertStandaloneHome: (fixture: {
        home: string;
        state: string;
        lifecycleGuard: string;
      }) => void;
    };
  const home = mkdtempSync(join(tmpdir(), "keiko-folder-footprint-"));
  try {
    const state = join(home, ".keiko-standalone");
    const library = join(home, "Library");
    const control = join(library, "Application Support", "Keiko", "control");
    const lifecycleGuard = join(control, ".keiko-lifecycle-" + "a".repeat(64));
    const guard = join(lifecycleGuard, ".keiko", "guards", "ui.pid");
    const fixture = { home, state, lifecycleGuard };
    mkdirSync(state);
    mkdirSync(dirname(guard), { recursive: true });
    writeFileSync(guard, "");
    expect(() => {
      assertStandaloneHome(fixture);
    }).not.toThrow();
    for (const parent of [home, library, control, lifecycleGuard, dirname(guard)]) {
      const sibling = join(parent, "unexpected");
      writeFileSync(sibling, "");
      expect(() => {
        assertStandaloneHome(fixture);
      }).toThrow("folder-standalone-home-drift");
      rmSync(sibling);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("binds the private runtime port once and leaves the other HTTP listeners untouched", async () => {
  class Listener {
    bound: { port: number; address: string } | undefined;

    listen(port: number, host: string, ready: (this: Listener) => void): this {
      this.bound = { port, address: host };
      ready.call(this);
      return this;
    }

    address(): Listener["bound"] {
      return this.bound;
    }
  }

  const { observeRuntimeBind } =
    (await import("../../../../scripts/testing/release-lab/desktop/custody.mjs")) as unknown as {
      observeRuntimeBind: (
        server: typeof Listener,
        host: string,
        port: number,
        onListening: (port: number) => void,
      ) => void;
    };
  const observed: number[] = [];
  const original = Object.getOwnPropertyDescriptor(Listener.prototype, "listen");
  observeRuntimeBind(Listener, "127.0.0.1", 41983, (port) => observed.push(port));
  const publicServer = new Listener().listen(41981, "127.0.0.1", () => undefined);
  const otherHost = new Listener().listen(0, "::1", () => undefined);
  expect(publicServer.bound?.port).toBe(41981);
  expect(otherHost.bound?.port).toBe(0);
  expect(observed).toEqual([]);

  const privateServer = new Listener();
  expect(
    privateServer.listen(0, "127.0.0.1", function () {
      expect(this).toBe(privateServer);
      expect(observed).toEqual([41983]);
    }),
  ).toBe(privateServer);
  expect(privateServer.bound?.port).toBe(41983);
  expect(Object.getOwnPropertyDescriptor(Listener.prototype, "listen")).toEqual(original);
});

it("keeps Node HTTP Agent traffic on the exact mirror within the allowed TCP class", async () => {
  const { folderEgressDestination } =
    (await import("../../../../scripts/testing/release-lab/folders/index.mjs")) as unknown as {
      folderEgressDestination: (
        argumentsList: readonly unknown[],
        allowed: ReadonlySet<number>,
        runtimePort: number,
      ) => string | undefined;
    };
  const options = Object.getOwnPropertyDescriptor(new Agent(), "options")?.value as
    object | undefined;
  expect(options).toMatchObject({ path: null });
  const mirror = { ...options, host: "127.0.0.1", port: 41981 };
  const allowed = new Set([41981]);
  expect(folderEgressDestination([[mirror]], allowed, 41983)).toBeUndefined();
  expect(
    folderEgressDestination([{ ...mirror, path: "/synthetic/control.sock" }], allowed, 41983),
  ).toBe("unix-socket");
  expect(folderEgressDestination(["/synthetic/control.sock"], allowed, 41983)).toBe("unix-socket");
  expect(folderEgressDestination([{ ...mirror, port: 41983 }], allowed, 41983)).toBe(
    "runtime-loopback",
  );
  expect(folderEgressDestination([{ ...mirror, port: 41984 }], allowed, 41983)).toBe(
    "unlisted-loopback",
  );
  expect(folderEgressDestination([{ ...mirror, host: "fixture.invalid" }], allowed, 41983)).toBe(
    "non-loopback",
  );
});

it("projects native folder failures into closed lifecycle and counted egress evidence", async () => {
  const { folderWrapperDisposition, folderEgressSummary } =
    (await import("../../../../scripts/testing/release-lab/folders/index.mjs")) as unknown as {
      folderWrapperDisposition: (
        result: { status: number | null; output: string },
        rows: readonly object[],
        port: number,
      ) => object;
      folderEgressSummary: (rows: readonly object[]) => readonly object[];
    };
  const opaque = "synthetic private output";
  expect(
    folderWrapperDisposition(
      { status: 1, output: `keiko start: UI did not become healthy (process-exited). ${opaque}` },
      [{ kind: "launcher", bundled: true }, { kind: "ui-refused" }],
      41983,
    ),
  ).toEqual({
    status: 1,
    stage: "bff-before-health",
    launcher: "observed",
    cli: "unobserved",
    install: "unobserved",
    ui: "refused",
    listener: "unobserved",
  });
  expect(
    folderWrapperDisposition(
      {
        status: null,
        output: `keiko portable launch: macOS runtime activation is incomplete\n${opaque}`,
      },
      [{ kind: "runtime-listener", port: 41983 }],
      41983,
    ),
  ).toMatchObject({ status: null, stage: "macos-activation-refused", listener: "observed" });
  expect(
    folderWrapperDisposition(
      {
        status: 1,
        output: `keiko: UI lifecycle operation failed (EPERM); tracking retained.\n${opaque}`,
      },
      [],
      41983,
    ),
  ).toMatchObject({ status: 1, stage: "lifecycle-guard-permission", ui: "unobserved" });
  const attempt = {
    kind: "unlisted-network",
    phase: "corrupt-install",
    destination: "unlisted-loopback",
    issuer: "bundled-npm",
    extra: opaque,
  };
  expect(
    folderEgressSummary([
      attempt,
      attempt,
      { kind: "unlisted-network", phase: opaque, destination: opaque, issuer: opaque },
      { kind: "runtime-listener", port: 41983 },
    ]),
  ).toEqual([
    { phase: "corrupt-install", destination: "unlisted-loopback", issuer: "bundled-npm", count: 2 },
    { phase: "unknown", destination: "unknown", issuer: "other", count: 1 },
  ]);
});

it("requires the externally managed posture and matching lock, runtime version and bytes", () => {
  const hash = "1".repeat(64);
  const report = {
    updateAvailable: false,
    oneClickEligible: false,
    registryStatus: "not-used",
    releaseMetadataStatus: "not-needed",
    blockers: [{ code: "portable-install-managed-externally" }],
  };
  expect(() => {
    assertExternallyManaged(report);
  }).not.toThrow();
  expect(() => {
    assertExternallyManaged({ ...report, registryStatus: "unavailable" });
  }).toThrow("folder-self-managed");
  for (const delta of [
    { updateAvailable: true },
    { oneClickEligible: true },
    { releaseMetadataStatus: "unavailable" },
    { blockers: [] },
    { blockers: undefined },
  ]) {
    expect(() => {
      assertExternallyManaged({ ...report, ...delta });
    }, JSON.stringify(delta)).toThrow("folder-self-managed");
  }
  const other = "3".repeat(64);
  for (const [shipped, declared, installed] of [
    [hash, other, hash],
    [hash, hash, other],
    ["", "", ""],
  ] as const) {
    expect(() => {
      assertInstalledRecord(shipped, declared, installed);
    }).toThrow("folder-installation-lock");
  }
  for (const [required, locked, installed] of [
    ["2.1.0", "2.1.1", "2.1.0"],
    ["^2.1.0", "^2.1.0", "^2.1.0"],
  ] as const) {
    expect(() => {
      assertRuntimeVersion(required, locked, installed);
    }).toThrow("folder-runtime-version");
  }
  expect(() => {
    assertInstalledRecord(hash, hash, hash);
  }).not.toThrow();
  expect(() => {
    assertInstalledRecord(hash, hash, "");
  }).toThrow("folder-installation-lock");
  expect(() => {
    assertRuntimeVersion("2.1.0", "2.1.0", "2.1.0");
  }).not.toThrow();
  expect(() => {
    assertRuntimeVersion("2.1.0", "2.1.0", "1.9.9");
  }).toThrow("folder-runtime-version");
  expect(() => {
    assertRuntimeBytes(hash, hash);
  }).not.toThrow();
  expect(() => {
    assertRuntimeBytes(hash, "2".repeat(64));
  }).toThrow("folder-runtime-bytes");
});
