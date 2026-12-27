import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  discoverNpmLaneOpenCode,
  discoverNpmLaneRuntimeSupervisor,
  discoverNpmRuntimeWindowsGatewayHelper,
  judgeNpmLaneRuntimePackage,
  npmLanePackageRoot,
  type DevLaneOpenCodeDiscovery,
} from "./devLanePortableCodingRuntime.js";
import {
  OPENCODE_PINNED_VERSION,
  OPENCODE_RUNTIME_VERSION_PINS,
} from "./opencodeRuntimeVersions.js";
import { resolveOpenCodeRipgrep } from "./opencodeRipgrepLaunch.js";
import type { RipgrepRuntimeManifest } from "./ripgrepRuntime.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { windowsGatewayHelperPin } from "./productionOpenCodeBackend.js";
import { resolveWindowsStepSupervisor } from "../editor/windowsStepSupervisor.js";
import {
  plantDirectoryRedirect,
  plantSymlinkOrSkip,
} from "../../../../tests/support/symlink-fixture.js";
import {
  NPM_LANE_RUNTIME_APPROVALS,
  type NpmLaneRuntimeApproval,
} from "./npmLaneRuntimeApprovals.js";

// A listed package root vanishes (or fails) between its existence check and its real path, the way
// npm removes or replaces a copy while discovery enumerates the installed copies.
const realpathFailures = vi.hoisted(() => new Map<string, string>());
// A listed manifest stats as this error code (an install present but unreadable).
const statFailures = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = ((path: Parameters<typeof actual.statSync>[0], options?: unknown): unknown => {
    const code = typeof path === "string" ? statFailures.get(path) : undefined;
    if (code !== undefined) throw Object.assign(new Error(`${code}: stat failed`), { code });
    return actual.statSync(path, options as never);
  }) as typeof actual.statSync;
  const realpathSync = Object.assign(
    (path: Parameters<typeof actual.realpathSync>[0], options?: unknown): string => {
      const code = typeof path === "string" ? realpathFailures.get(path) : undefined;
      if (code !== undefined) throw Object.assign(new Error(`${code}: lookup failed`), { code });
      return actual.realpathSync(path, options as never);
    },
    { native: actual.realpathSync.native },
  );
  return {
    ...actual,
    realpathSync,
    statSync,
    default: { ...actual, realpathSync, statSync },
  };
});

// A listed path reads as an I/O failure while its digest is taken (a permission error or a file
// removed while it was judged); every other path is hashed for real.
const unreadablePaths = vi.hoisted(() => new Map<string, string>());
vi.mock("../file-sha256.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../file-sha256.js")>();
  return {
    ...actual,
    sha256FileSync: (path: string): string => {
      const code = unreadablePaths.get(path);
      if (code !== undefined) throw Object.assign(new Error(`${code}: read failed`), { code });
      return actual.sha256FileSync(path);
    },
  };
});

// Field defect 1.1.1 (#3577). The customer installs Keiko from npm because a desktop package needs
// admin rights and an infrastructure approval they cannot get. The npm package carried no coding
// engine, so the Workbench listed its models and could never start a run. The npm lane activates the
// engine from a runtime package installed NEXT TO Keiko. These tests stage the exact directory shape
// `npm install -g` produces: <prefix>/lib/node_modules/@oscharko-dev/{keiko,keiko-coding-runtime-*}.

const PACKAGE_NAME = "@oscharko-dev/keiko-coding-runtime-darwin-arm64";
const roots: string[] = [];

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function write(path: string, body: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
}

interface GlobalInstall {
  readonly env: NodeJS.ProcessEnv;
  readonly runtimeRoot: string;
  readonly approval: NpmLaneRuntimeApproval;
}

const EXECUTABLE = "#!/bin/sh\necho opencode\n";
const LICENSE = "MIT\n";
const SBOM = '{"bomFormat":"CycloneDX"}\n';
const HELPER = "helper-binary";

function approvalFor(): NpmLaneRuntimeApproval {
  return {
    packageName: PACKAGE_NAME,
    upstreamVersion: OPENCODE_PINNED_VERSION,
    adapterName: "keiko-coding-sidecar",
    adapterVersion: "2",
    executableTreeSha256: sha256(`bin/opencode\0${sha256(EXECUTABLE)}\0`),
    licenseSha256: sha256(LICENSE),
    // The approved version's own producer-derived schema digest (opencodeRuntimeVersions.ts).
    protocolSchemaSha256: OPENCODE_RUNTIME_VERSION_PINS[0]?.rawSchemaSha256 ?? "",
    sbomSha256: sha256(SBOM),
    helperSha256: sha256(HELPER),
    helperSizeBytes: HELPER.length,
    helperSourceCommit: "b".repeat(40),
    helperSourceTreeSha256: "c".repeat(64),
  };
}

function globalInstall(
  options: { readonly withRuntimePackage?: boolean; readonly ripgrep?: string } = {},
): GlobalInstall {
  const prefix = realpathSync(mkdtempSync(join(tmpdir(), "keiko-npm-lane-")));
  roots.push(prefix);
  const scope = join(prefix, "lib", "node_modules", "@oscharko-dev");
  const keikoRoot = join(scope, "keiko");
  write(join(keikoRoot, "package.json"), JSON.stringify({ name: "@oscharko-dev/keiko" }));
  write(join(keikoRoot, "dist", "cli", "index.js"), "");
  const runtimeRoot = join(scope, "keiko-coding-runtime-darwin-arm64", "runtime");
  if (options.withRuntimePackage !== false) {
    write(join(runtimeRoot, "..", "package.json"), JSON.stringify({ name: PACKAGE_NAME }));
    const payload = join(runtimeRoot, "opencode-compatible", "payload");
    write(join(payload, "bin", "opencode"), EXECUTABLE, 0o755);
    write(join(payload, "evidence", "LICENSE"), LICENSE);
    write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
    write(join(runtimeRoot, "native", "keiko-secure-workspace-read"), HELPER, 0o755);
    if (options.ripgrep !== undefined)
      write(join(runtimeRoot, "native", "rg"), options.ripgrep, 0o755);
  }
  return {
    approval: approvalFor(),
    env: { KEIKO_CLI_BIN_PATH: join(keikoRoot, "dist", "cli", "index.js") },
    runtimeRoot,
  };
}

function discover(
  install: GlobalInstall,
  overrides: Partial<{ platform: NodeJS.Platform; arch: string }> = {},
): DevLaneOpenCodeDiscovery {
  return discoverNpmLaneOpenCode({
    env: install.env,
    platform: overrides.platform ?? "darwin",
    arch: overrides.arch ?? "arm64",
    npmLaneApprovals: { "macos-arm64": install.approval },
  });
}

afterEach(() => {
  unreadablePaths.clear();
  realpathFailures.clear();
  statFailures.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("npm-lane OpenCode discovery", () => {
  // #4359: Keiko admits exactly one OpenCode. The retired 1.1.4 packages carry 2.1.4; an
  // installation that still holds one is told to update (its own refusal), never silently run.
  it("refuses a retired runtime package as outdated, not as tampered", () => {
    const install = globalInstall();
    expect(
      discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: {
          "macos-arm64": { ...install.approval, executableTreeSha256: "d".repeat(64) },
        },
        npmLaneRetiredTrees: new Set([install.approval.executableTreeSha256]),
      }),
    ).toEqual({ outcome: "refused", reason: "payload-outdated" });
  });

  it("refuses a package whose helper is not the approved one, as stale", () => {
    const install = globalInstall();
    expect(
      discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: {
          "macos-arm64": { ...install.approval, helperSha256: sha256("new-helper-binary") },
        },
      }),
    ).toEqual({ outcome: "refused", reason: "secure-read-helper-stale" });
  });

  it("activates the runtime package installed next to a globally installed Keiko", () => {
    const install = globalInstall();
    const discovery = discover(install);
    expect(discovery.outcome).toBe("activated");
    if (discovery.outcome !== "activated") return;
    expect(discovery.runtime).toMatchObject({
      evidenceClass: "functional-not-platform-qualified",
      lane: "npm-runtime-package",
      installRoot: join(install.runtimeRoot, "opencode-compatible"),
      target: "macos-arm64",
    });
    expect(discovery.runtime.secureRead).toMatchObject({
      helperPath: join(install.runtimeRoot, "native", "keiko-secure-workspace-read"),
      artifact: { sha256: install.approval.helperSha256, target: "darwin-arm64" },
    });
    // Honest posture: digest-verified, never signature- or platform-qualified.
    expect(discovery.runtime.sidecar.availability).toMatchObject({
      executableTreeDigestVerified: true,
      signatureVerified: false,
      qualificationVerified: false,
    });
  });

  // #3897 review (P1): the helper of every current runtime approval implements the native
  // KSR3/KSS3 protocol, so its verified binding declares it and repository items can be listed;
  // a helper of any other source, the published 1.1.3 one included, keeps text IO only.
  it("declares the native protocol for a helper of the current approved source and no other", () => {
    const install = globalInstall();
    const currentSource = NPM_LANE_RUNTIME_APPROVALS["macos-arm64"].helperSourceTreeSha256;
    // The helper source of the retired 1.1.3 packages: published bytes that only ever spoke text IO.
    const previousSource = "97a7a11c6dc2e1512b976c846141e0459d26094097a77b822dc7b895ad3bb4aa";
    for (const [sourceTreeSha256, expected] of [
      [currentSource, "KSR3/KSS3"],
      [previousSource, undefined],
      ["c".repeat(64), undefined],
    ] as const) {
      const discovery = discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: {
          "macos-arm64": { ...install.approval, helperSourceTreeSha256: sourceTreeSha256 },
        },
      });
      expect(discovery.outcome).toBe("activated");
      if (discovery.outcome !== "activated") continue;
      expect(discovery.runtime.secureRead?.artifact.nativeProtocol).toBe(expected);
    }
  });

  it("stays inactive while no runtime package is installed, so other lanes still decide", () => {
    expect(discover(globalInstall({ withRuntimePackage: false }))).toEqual({
      outcome: "inactive",
    });
  });

  it.each([
    ["Windows, which needs the native supervisor this lane does not ship", "win32", "x64"],
    ["Linux, where the engine runs only inside the sandbox isolation", "linux", "x64"],
  ] as const)("stays inactive on %s", (_label, platform, arch) => {
    expect(discover(globalInstall(), { platform, arch })).toEqual({ outcome: "inactive" });
  });

  it("refuses an OpenCode executable that is not the approved one", () => {
    const install = globalInstall();
    write(
      join(install.runtimeRoot, "opencode-compatible", "payload", "bin", "opencode"),
      "#!/bin/sh\necho evil\n",
      0o755,
    );
    expect(discover(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
  });

  it.each(["LICENSE", "sbom.cdx.json"])("refuses tampered evidence %s", (file) => {
    const install = globalInstall();
    write(join(install.runtimeRoot, "opencode-compatible", "payload", "evidence", file), "x");
    expect(discover(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
  });

  it("refuses a helper that is not the binary Keiko built, even at the same size", () => {
    const install = globalInstall();
    write(
      join(install.runtimeRoot, "native", "keiko-secure-workspace-read"),
      "HELPER-BINARY",
      0o755,
    );
    expect(discover(install)).toEqual({ outcome: "refused", reason: "secure-read-helper-stale" });
  });

  it("refuses a missing helper and a hard-linked helper", () => {
    const missing = globalInstall();
    rmSync(join(missing.runtimeRoot, "native", "keiko-secure-workspace-read"));
    expect(discover(missing)).toEqual({ outcome: "refused", reason: "secure-read-helper-missing" });
    const linked = globalInstall();
    const helper = join(linked.runtimeRoot, "native", "keiko-secure-workspace-read");
    linkSync(helper, join(linked.runtimeRoot, "..", "second-name"));
    expect(discover(linked)).toEqual({ outcome: "refused", reason: "secure-read-helper-missing" });
  });

  it("admits a Mac Workbench without its reader, still requiring the approved OpenCode and evidence", () => {
    const install = globalInstall();
    const host = {
      env: install.env,
      platform: "darwin",
      arch: "arm64",
      npmLaneApprovals: { "macos-arm64": install.approval },
      workbench: true,
    } as const;
    const reader = join(install.runtimeRoot, "native", "keiko-secure-workspace-read");
    rmSync(reader);
    const discovery = discoverNpmLaneOpenCode(host);
    if (discovery.outcome !== "activated") throw new Error("expected-workbench-activation");
    expect(discovery.runtime.secureRead).toBeUndefined();
    expect(discovery.runtime.readerUnavailable).toBe("missing");
    expect(discovery.runtime.windowsSupervisorUnavailable).toBeUndefined();
    expect(discovery.runtime.qualification.backend).toBe("macos-app-sandbox");
    const payload = join(install.runtimeRoot, "opencode-compatible", "payload");
    write(join(payload, "evidence", "LICENSE"), "changed");
    expect(discoverNpmLaneOpenCode(host)).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
    write(join(payload, "evidence", "LICENSE"), LICENSE);
    rmSync(join(payload, "bin", "opencode"));
    expect(discoverNpmLaneOpenCode(host)).toEqual({
      outcome: "refused",
      reason: "payload-missing",
    });
  });

  it("refuses a native directory that carries anything beside the helper", () => {
    const install = globalInstall();
    write(join(install.runtimeRoot, "native", "extra"), "x", 0o755);
    expect(discover(install)).toEqual({
      outcome: "refused",
      reason: "native-helper-directory-untrusted",
    });
  });

  // The pinned ripgrep (#3897) ships in the runtime package beside the helper. The directory check
  // admits that one name; the executable's bytes are judged at launch by the ripgrep verifier, which
  // degrades search instead of refusing the engine, so a bad `rg` must not take the lane away.
  describe("pinned ripgrep in the native directory", () => {
    const RG = "pinned ripgrep bytes";
    const manifest: RipgrepRuntimeManifest = {
      version: "0.0.0-test",
      sourceCommit: "a".repeat(40),
      licenseExpression: "MIT",
      licenseFileName: "LICENSE-MIT",
      targets: {
        "darwin-arm64": {
          archiveKind: "tar.gz",
          archiveUrl: "https://example.test/ripgrep.tar.gz",
          archiveSha256: "b".repeat(64),
          archiveSizeBytes: 10,
          binaryMember: "ripgrep/rg",
          binarySha256: sha256(RG),
          binarySizeBytes: RG.length,
          licenseMember: "ripgrep/LICENSE-MIT",
          licenseSha256: "c".repeat(64),
        },
      },
    };

    it("activates a package that carries the pinned ripgrep beside the helper", () => {
      const install = globalInstall({ ripgrep: RG });
      const discovery = discover(install);
      expect(discovery.outcome).toBe("activated");
      if (discovery.outcome !== "activated") return;
      const packageRoot = npmLanePackageRoot(discovery.runtime);
      expect(packageRoot).toBe(dirname(install.runtimeRoot));
      expect(
        resolveOpenCodeRipgrep({
          target: discovery.runtime.target,
          location: { kind: "npm-package", packageRoot: packageRoot ?? "" },
          env: {},
          manifest,
        }),
      ).toMatchObject({
        outcome: "verified",
        layout: "npm-package",
        directory: join(install.runtimeRoot, "native"),
      });
    });

    it("still refuses any other entry beside the helper and the pinned ripgrep", () => {
      const install = globalInstall({ ripgrep: RG });
      write(join(install.runtimeRoot, "native", "extra"), "x", 0o755);
      expect(discover(install)).toEqual({
        outcome: "refused",
        reason: "native-helper-directory-untrusted",
      });
      const renamed = globalInstall();
      write(join(renamed.runtimeRoot, "native", "rg.exe"), RG, 0o755);
      expect(discover(renamed)).toEqual({
        outcome: "refused",
        reason: "native-helper-directory-untrusted",
      });
    });

    it("keeps an earlier published package without ripgrep active, with search degraded", () => {
      const install = globalInstall();
      const discovery = discover(install);
      expect(discovery.outcome).toBe("activated");
      if (discovery.outcome !== "activated") return;
      expect(
        resolveOpenCodeRipgrep({
          target: discovery.runtime.target,
          location: {
            kind: "npm-package",
            packageRoot: npmLanePackageRoot(discovery.runtime) ?? "",
          },
          env: {},
          manifest,
        }),
      ).toEqual({
        outcome: "unverified",
        targetKey: "darwin-arm64",
        layout: "npm-package",
        reason: "missing",
      });
    });

    // `redirected` is the directory form of the link: a junction on Windows (no privilege needed),
    // a directory symlink elsewhere.
    it.for([
      ["tampered", "digest-mismatch"],
      ["linked", "not-regular-file"],
      ["redirected", "not-regular-file"],
    ] as const)(
      "keeps the engine active and degrades search for a %s ripgrep (%s)",
      ([kind, reason], context) => {
        const install = globalInstall({ ripgrep: kind === "tampered" ? "other bytes" : RG });
        const executable = join(install.runtimeRoot, "native", "rg");
        if (kind === "linked") {
          const elsewhere = join(dirname(install.runtimeRoot), "real-rg");
          write(elsewhere, RG, 0o755);
          rmSync(executable);
          plantSymlinkOrSkip(context, elsewhere, executable);
        }
        if (kind === "redirected") {
          const elsewhere = join(dirname(install.runtimeRoot), "real-rg-directory");
          write(join(elsewhere, "rg"), RG, 0o755);
          rmSync(executable);
          plantDirectoryRedirect(elsewhere, executable);
        }
        const discovery = discover(install);
        expect(discovery.outcome).toBe("activated");
        if (discovery.outcome !== "activated") return;
        expect(
          resolveOpenCodeRipgrep({
            target: discovery.runtime.target,
            location: {
              kind: "npm-package",
              packageRoot: npmLanePackageRoot(discovery.runtime) ?? "",
            },
            env: {},
            manifest,
          }),
        ).toMatchObject({ outcome: "unverified", layout: "npm-package", reason });
      },
    );

    it("derives a package root for the npm lane only", () => {
      const install = globalInstall();
      const installRoot = join(install.runtimeRoot, "opencode-compatible");
      expect(npmLanePackageRoot({ lane: "npm-runtime-package", installRoot })).toBe(
        dirname(install.runtimeRoot),
      );
      expect(npmLanePackageRoot({ lane: "dev-checkout", installRoot })).toBeUndefined();
      expect(
        npmLanePackageRoot({
          lane: "npm-runtime-package",
          installRoot: join(dirname(install.runtimeRoot), "elsewhere", "opencode-compatible"),
        }),
      ).toBeUndefined();
    });
  });

  // An unreadable executable is not "tampered" evidence anyone can act on by itself: the refusal
  // stays fail-closed, and why the verification could not be completed is recorded, not swallowed.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "records a diagnostic when the verification cannot be completed",
    () => {
      const install = globalInstall();
      chmodSync(join(install.runtimeRoot, "opencode-compatible", "payload", "bin", "opencode"), 0);
      const records: ServerDiagnosticRecord[] = [];
      const discovery = discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: { "macos-arm64": install.approval },
        diagnostics: { record: (record) => records.push(record) },
      });
      expect(discovery).toEqual({ outcome: "refused", reason: "payload-tampered" });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ operation: "coding.runtime.discover" });
    },
  );

  // #4491: the refusal a verification run causes belongs to that run's correlation.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "records the discovery failure under the correlation id of the operation that asked",
    () => {
      const install = globalInstall();
      chmodSync(join(install.runtimeRoot, "opencode-compatible", "payload", "bin", "opencode"), 0);
      const records: ServerDiagnosticRecord[] = [];
      discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: { "macos-arm64": install.approval },
        diagnostics: { record: (record) => records.push(record) },
        correlationId: "verification-run-4491",
      });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        operation: "coding.runtime.discover",
        correlationId: "verification-run-4491",
      });
    },
  );

  /** A second darwin copy that npm keeps inside Keiko's own `node_modules`, nearest in lookup order. */
  function nestedDarwinCopy(install: GlobalInstall, executableMode = 0o755): string {
    const keikoRoot = dirname(dirname(dirname(install.env.KEIKO_CLI_BIN_PATH ?? "")));
    const nested = join(
      keikoRoot,
      "node_modules",
      "@oscharko-dev",
      "keiko-coding-runtime-darwin-arm64",
    );
    write(join(nested, "package.json"), JSON.stringify({ name: PACKAGE_NAME }));
    const payload = join(nested, "runtime", "opencode-compatible", "payload");
    write(join(payload, "bin", "opencode"), EXECUTABLE, executableMode);
    write(join(payload, "evidence", "LICENSE"), LICENSE);
    write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
    write(join(nested, "runtime", "native", "keiko-secure-workspace-read"), HELPER, 0o755);
    return nested;
  }

  // #4698 review: existence and real path are two reads; a copy npm removes between them is not
  // installed, and the remaining copies are still judged.
  it("judges the remaining copies when the nearest copy vanishes during enumeration", () => {
    const install = globalInstall();
    const nested = nestedDarwinCopy(install);
    realpathFailures.set(nested, "ENOENT");
    const records: ServerDiagnosticRecord[] = [];
    try {
      const discovery = discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: { "macos-arm64": install.approval },
        diagnostics: { record: (record) => records.push(record) },
      });
      expect(discovery).toMatchObject({
        outcome: "activated",
        runtime: { installRoot: join(install.runtimeRoot, "opencode-compatible") },
      });
      // A vanished copy is the ordinary "not installed", not a failure to diagnose.
      expect(records).toEqual([]);
    } finally {
      realpathFailures.clear();
    }
  });

  it("reports a copy whose lookup fails otherwise and still judges the remaining copies", () => {
    const install = globalInstall();
    const nested = nestedDarwinCopy(install);
    realpathFailures.set(nested, "EACCES");
    const records: ServerDiagnosticRecord[] = [];
    try {
      const discovery = discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: { "macos-arm64": install.approval },
        diagnostics: { record: (record) => records.push(record) },
        correlationId: "lookup-4698",
      });
      expect(discovery).toMatchObject({ outcome: "activated" });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        operation: "coding.runtime.discover",
        correlationId: "lookup-4698",
      });
    } finally {
      realpathFailures.clear();
    }
  });

  // #4698 review: an unreadable manifest is a present install, not an absent package.
  it("reports a copy whose manifest cannot be read and still judges the remaining copies", () => {
    const install = globalInstall();
    const nested = nestedDarwinCopy(install);
    statFailures.set(join(nested, "package.json"), "EACCES");
    const records: ServerDiagnosticRecord[] = [];
    const discovery = discoverNpmLaneOpenCode({
      env: install.env,
      platform: "darwin",
      arch: "arm64",
      npmLaneApprovals: { "macos-arm64": install.approval },
      diagnostics: { record: (record) => records.push(record) },
      correlationId: "manifest-4698",
    });
    expect(discovery).toMatchObject({ outcome: "activated" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ correlationId: "manifest-4698" });
  });

  it.each([
    ["manifest access", "manifest", "EACCES"],
    ["loading the package directory", "directory", "EPERM"],
  ] as const)("refuses the only installed package when %s fails", (_name, probe, code) => {
    const install = globalInstall();
    const root = dirname(install.runtimeRoot);
    if (probe === "manifest") statFailures.set(join(root, "package.json"), code);
    else realpathFailures.set(root, code);
    const records: ServerDiagnosticRecord[] = [];

    expect(
      discoverNpmLaneOpenCode({
        env: install.env,
        platform: "darwin",
        arch: "arm64",
        npmLaneApprovals: { "macos-arm64": install.approval },
        correlationId: "unreadable-runtime",
        diagnostics: { record: (record) => records.push(record) },
      }),
    ).toEqual({ outcome: "refused", reason: "payload-tampered" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      operation: "coding.runtime.discover",
      correlationId: "unreadable-runtime",
    });
  });

  // #4698 review: a digest says nothing about the mode; a copy that cannot start never runs.
  it.skipIf(process.platform === "win32")(
    "refuses a copy whose OpenCode or secure-read helper is not executable",
    () => {
      const install = globalInstall();
      const opencode = join(
        install.runtimeRoot,
        "opencode-compatible",
        "payload",
        "bin",
        "opencode",
      );
      chmodSync(opencode, 0o644);
      expect(discover(install)).toEqual({ outcome: "refused", reason: "payload-not-executable" });
      chmodSync(opencode, 0o755);
      chmodSync(join(install.runtimeRoot, "native", "keiko-secure-workspace-read"), 0o644);
      expect(discover(install)).toEqual({ outcome: "refused", reason: "payload-not-executable" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "skips a non-executable nearest copy for a later copy that runs",
    () => {
      const install = globalInstall();
      nestedDarwinCopy(install, 0o644);
      expect(discover(install)).toMatchObject({
        outcome: "activated",
        runtime: { installRoot: join(install.runtimeRoot, "opencode-compatible") },
      });
    },
  );

  it("never trusts a digest the runtime package supplies about itself", () => {
    const install = globalInstall();
    write(
      join(install.runtimeRoot, "opencode-compatible", "payload", "bin", "opencode"),
      "#!/bin/sh\necho evil\n",
      0o755,
    );
    write(
      join(install.runtimeRoot, "..", "approvals.json"),
      JSON.stringify({ executableTreeSha256: "whatever the attacker likes" }),
    );
    expect(discover(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
  });
});

// #4068 (owner decision 2026-11-09): a Windows npm installation gets the same lane. Windows runs
// are confined by the Job Object supervisor and the installed D18 broker, so the package carries
// that supervisor too, and it is admitted only at the digest compiled into this server.
describe("npm-lane OpenCode discovery on Windows", () => {
  const WINDOWS_PACKAGE = "@oscharko-dev/keiko-coding-runtime-win32-x64";
  const SUPERVISOR = "supervisor-binary";

  function windowsApproval(): NpmLaneRuntimeApproval {
    return {
      ...approvalFor(),
      packageName: WINDOWS_PACKAGE,
      executableTreeSha256: sha256(`bin/opencode.exe\0${sha256(EXECUTABLE)}\0`),
      runtimeSupervisor: {
        sha256: sha256(SUPERVISOR),
        sizeBytes: SUPERVISOR.length,
        sourceTreeSha256: "d".repeat(64),
      },
    };
  }

  function windowsInstall(supervisor: string | null = SUPERVISOR): GlobalInstall {
    const prefix = realpathSync(mkdtempSync(join(tmpdir(), "keiko-npm-lane-win-")));
    roots.push(prefix);
    // `npm install -g` on Windows places packages directly below `<prefix>/node_modules`.
    const scope = join(prefix, "node_modules", "@oscharko-dev");
    const keikoRoot = join(scope, "keiko");
    write(join(keikoRoot, "package.json"), JSON.stringify({ name: "@oscharko-dev/keiko" }));
    write(join(keikoRoot, "dist", "cli", "index.js"), "");
    const runtimeRoot = join(scope, "keiko-coding-runtime-win32-x64", "runtime");
    write(join(runtimeRoot, "..", "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE }));
    const payload = join(runtimeRoot, "opencode-compatible", "payload");
    write(join(payload, "bin", "opencode.exe"), EXECUTABLE, 0o755);
    write(join(payload, "evidence", "LICENSE"), LICENSE);
    write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
    write(join(runtimeRoot, "native", "keiko-secure-workspace-read.exe"), HELPER, 0o755);
    if (supervisor !== null) {
      write(join(runtimeRoot, "native", "keiko-runtime-supervisor.exe"), supervisor, 0o755);
    }
    write(join(runtimeRoot, "native", "rg.exe"), "rg", 0o755);
    return {
      approval: windowsApproval(),
      env: { KEIKO_CLI_BIN_PATH: join(keikoRoot, "dist", "cli", "index.js") },
      runtimeRoot,
    };
  }

  function discoverWindows(
    install: GlobalInstall,
    approval: NpmLaneRuntimeApproval = install.approval,
  ): DevLaneOpenCodeDiscovery {
    return discoverNpmLaneOpenCode({
      env: install.env,
      platform: "win32",
      arch: "x64",
      npmLaneApprovals: { "windows-x64": approval },
    });
  }

  function locateGateway(
    install: GlobalInstall,
    approval: NpmLaneRuntimeApproval = install.approval,
  ): ReturnType<typeof discoverNpmRuntimeWindowsGatewayHelper> {
    const host = {
      env: install.env,
      platform: "win32" as const,
      arch: "x64",
      npmLaneApprovals: { "windows-x64": approval },
    };
    return discoverNpmRuntimeWindowsGatewayHelper(host);
  }

  it("finds the npm gateway helper when the OpenCode payload is missing", () => {
    const install = windowsInstall();
    rmSync(join(install.runtimeRoot, "opencode-compatible"), { recursive: true });
    expect(locateGateway(install)).toEqual({
      helperPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
      helperSha256: sha256(SUPERVISOR),
    });
  });

  it("refuses the npm gateway helper when its own digest or native layout is untrusted", () => {
    expect(locateGateway(windowsInstall("supervisor-bin4ry"))).toBeUndefined();
    const install = windowsInstall();
    write(join(install.runtimeRoot, "native", "unexpected.exe"), "unexpected", 0o755);
    expect(locateGateway(install)).toBeUndefined();
  });

  it("activates the package with its supervisor as the native helper", () => {
    const install = windowsInstall();
    const discovery = discoverWindows(install);
    if (discovery.outcome !== "activated")
      throw new Error(`expected activation: ${discovery.outcome}`);
    expect(discovery.runtime).toMatchObject({
      lane: "npm-runtime-package",
      target: "windows-x64",
      nativeHelperPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
      nativeHelperSha256: sha256(SUPERVISOR),
      qualification: { platform: "win32", arch: "x64", backend: "windows-job-object" },
    });
    expect(discovery.runtime.secureRead).toMatchObject({
      helperPath: join(install.runtimeRoot, "native", "keiko-secure-workspace-read.exe"),
      artifact: {
        target: "win32-x64",
        installRelativePath: "runtime/native/keiko-secure-workspace-read.exe",
      },
    });
    expect(npmLanePackageRoot(discovery.runtime)).toBe(dirname(install.runtimeRoot));
  });

  // #4491: a verification step runs only the supervisor, so its discovery locates that one file,
  // matches its bytes against the compiled pin to choose among installed copies, and leaves the
  // OpenCode payload, and the time-of-use attestation of the supervisor, to the caller.
  describe("locating only the supervisor for a verification step", () => {
    function locate(
      install: GlobalInstall,
      approval: NpmLaneRuntimeApproval = install.approval,
      platform: NodeJS.Platform = "win32",
    ): ReturnType<typeof discoverNpmLaneRuntimeSupervisor> {
      return discoverNpmLaneRuntimeSupervisor({
        env: install.env,
        platform,
        arch: "x64",
        npmLaneApprovals: { "windows-x64": approval },
      });
    }

    it("finds the supervisor with its compiled pin and refuses bytes that are not the pin", () => {
      const install = windowsInstall();
      expect(locate(install)).toEqual({
        outcome: "found",
        supervisorPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
        sha256: sha256(SUPERVISOR),
        sizeBytes: SUPERVISOR.length,
      });
      // Not the approved bytes, at the same size: no copy matches the pin.
      expect(locate(windowsInstall("supervisor-bin4ry"))).toEqual({ outcome: "refused" });
    });

    it("distinguishes an unreadable supervisor package from a missing package", () => {
      const install = windowsInstall();
      const manifest = join(dirname(install.runtimeRoot), "package.json");

      statFailures.set(manifest, "EACCES");
      expect(locate(install)).toEqual({ outcome: "refused" });

      statFailures.set(manifest, "ENOENT");
      expect(locate(install)).toEqual({ outcome: "inactive" });
    });

    it("does not look at the OpenCode payload", () => {
      const install = windowsInstall();
      write(
        join(install.runtimeRoot, "opencode-compatible", "payload", "bin", "opencode.exe"),
        "x",
      );
      expect(locate(install)).toMatchObject({ outcome: "found" });
    });

    it("is refused for a missing supervisor, an unpinned approval and an unexpected native entry", () => {
      expect(locate(windowsInstall(null))).toEqual({ outcome: "refused" });
      const install = windowsInstall();
      const { runtimeSupervisor: _pin, ...unpinned } = install.approval;
      expect(locate(install, unpinned)).toEqual({ outcome: "refused" });
      write(join(install.runtimeRoot, "native", "planted.exe"), "x", 0o755);
      expect(locate(install)).toEqual({ outcome: "refused" });
    });

    it("finds a later copy's supervisor when the nearest copy npm keeps inside Keiko lacks one", () => {
      const install = windowsInstall();
      const keikoRoot = dirname(dirname(dirname(install.env.KEIKO_CLI_BIN_PATH ?? "")));
      const nested = join(
        keikoRoot,
        "node_modules",
        "@oscharko-dev",
        "keiko-coding-runtime-win32-x64",
      );
      write(join(nested, "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE }));
      write(join(nested, "runtime", "native", "keiko-secure-workspace-read.exe"), HELPER, 0o755);
      expect(locate(install)).toEqual({
        outcome: "found",
        supervisorPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
        sha256: sha256(SUPERVISOR),
        sizeBytes: SUPERVISOR.length,
      });
    });

    it("skips a nearest copy whose supervisor bytes are damaged for a later copy that matches", () => {
      const install = windowsInstall();
      const keikoRoot = dirname(dirname(dirname(install.env.KEIKO_CLI_BIN_PATH ?? "")));
      const nested = join(
        keikoRoot,
        "node_modules",
        "@oscharko-dev",
        "keiko-coding-runtime-win32-x64",
      );
      write(join(nested, "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE }));
      write(join(nested, "runtime", "native", "keiko-secure-workspace-read.exe"), HELPER, 0o755);
      write(
        join(nested, "runtime", "native", "keiko-runtime-supervisor.exe"),
        "supervisor-bin4ry",
        0o755,
      );
      expect(locate(install)).toEqual({
        outcome: "found",
        supervisorPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
        sha256: sha256(SUPERVISOR),
        sizeBytes: SUPERVISOR.length,
      });
    });

    it("skips a nearest copy whose supervisor cannot be read for a later copy that matches", () => {
      const install = windowsInstall();
      const keikoRoot = dirname(dirname(dirname(install.env.KEIKO_CLI_BIN_PATH ?? "")));
      const nested = join(
        keikoRoot,
        "node_modules",
        "@oscharko-dev",
        "keiko-coding-runtime-win32-x64",
      );
      write(join(nested, "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE }));
      write(join(nested, "runtime", "native", "keiko-secure-workspace-read.exe"), HELPER, 0o755);
      const unreadable = join(nested, "runtime", "native", "keiko-runtime-supervisor.exe");
      write(unreadable, SUPERVISOR, 0o755);
      unreadablePaths.set(unreadable, "EACCES");
      try {
        expect(locate(install)).toEqual({
          outcome: "found",
          supervisorPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
          sha256: sha256(SUPERVISOR),
          sizeBytes: SUPERVISOR.length,
        });
      } finally {
        unreadablePaths.clear();
      }
    });

    // #4698 review: a nearest copy with a valid supervisor but an incomplete step Node.js must not
    // mask a later copy that carries both pinned binaries.
    describe("with a pinned step Node.js", () => {
      const STEP_NODE = "patched-node-binary";
      function withStepNode(approval: NpmLaneRuntimeApproval): NpmLaneRuntimeApproval {
        return {
          ...approval,
          stepNode: {
            sha256: sha256(STEP_NODE),
            sizeBytes: STEP_NODE.length,
            sourceSha256: "e".repeat(64),
            patchSha256s: [],
          },
        };
      }
      function nestedCopy(install: GlobalInstall): string {
        const keikoRoot = dirname(dirname(dirname(install.env.KEIKO_CLI_BIN_PATH ?? "")));
        const nested = join(
          keikoRoot,
          "node_modules",
          "@oscharko-dev",
          "keiko-coding-runtime-win32-x64",
        );
        write(join(nested, "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE }));
        write(join(nested, "runtime", "native", "keiko-secure-workspace-read.exe"), HELPER, 0o755);
        write(join(nested, "runtime", "native", "keiko-runtime-supervisor.exe"), SUPERVISOR, 0o755);
        return nested;
      }

      it("keeps the nearest admitted gateway helper without selecting a step Node.js", () => {
        const install = windowsInstall();
        const nested = nestedCopy(install);
        write(join(install.runtimeRoot, "step-node", "node.exe"), STEP_NODE, 0o755);
        expect(locateGateway(install, withStepNode(install.approval))).toEqual({
          helperPath: join(nested, "runtime", "native", "keiko-runtime-supervisor.exe"),
          helperSha256: sha256(SUPERVISOR),
        });
      });

      it("prefers a later copy whose supervisor and step Node.js both verify", () => {
        const install = windowsInstall();
        nestedCopy(install);
        write(join(install.runtimeRoot, "step-node", "node.exe"), STEP_NODE, 0o755);
        expect(locate(install, withStepNode(install.approval))).toMatchObject({
          outcome: "found",
          supervisorPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
        });
      });

      it("prefers the later complete copy over a nearest copy whose step Node.js mismatches", () => {
        const install = windowsInstall();
        const nested = nestedCopy(install);
        write(join(nested, "runtime", "step-node", "node.exe"), "patched-node-bin4ry", 0o755);
        write(join(install.runtimeRoot, "step-node", "node.exe"), STEP_NODE, 0o755);
        expect(locate(install, withStepNode(install.approval))).toMatchObject({
          outcome: "found",
          supervisorPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
        });
      });

      it("keeps the nearest copy when it is complete or no copy is", () => {
        const install = windowsInstall();
        const nested = nestedCopy(install);
        const nearest = join(nested, "runtime", "native", "keiko-runtime-supervisor.exe");
        expect(locate(install, withStepNode(install.approval))).toMatchObject({
          outcome: "found",
          supervisorPath: nearest,
        });
        write(join(nested, "runtime", "step-node", "node.exe"), STEP_NODE, 0o755);
        write(join(install.runtimeRoot, "step-node", "node.exe"), STEP_NODE, 0o755);
        expect(locate(install, withStepNode(install.approval))).toMatchObject({
          outcome: "found",
          supervisorPath: nearest,
        });
      });
    });

    it("is inactive when no runtime package is installed or the host is not Windows", () => {
      const install = windowsInstall();
      expect(locate(install, install.approval, "darwin")).toEqual({ outcome: "inactive" });
      expect(locate({ ...install, env: {} })).toEqual({ outcome: "inactive" });
    });
  });

  it("refuses a package without its supervisor", () => {
    expect(discoverWindows(windowsInstall(null))).toEqual({
      outcome: "refused",
      reason: "payload-missing",
    });
  });

  describe("Workbench discovery", () => {
    function workbench(
      install: GlobalInstall,
      records: ServerDiagnosticRecord[] = [],
    ): DevLaneOpenCodeDiscovery {
      return discoverNpmLaneOpenCode({
        env: install.env,
        platform: "win32",
        arch: "x64",
        workbench: true,
        diagnostics: { record: (record) => records.push(record) },
        correlationId: "workbench-discovery",
        npmLaneApprovals: { "windows-x64": install.approval },
      });
    }

    it("keeps the approved sidecar when no native Keiko executable exists, never for publication", () => {
      const install = windowsInstall(null);
      rmSync(join(install.runtimeRoot, "native", "keiko-secure-workspace-read.exe"));
      const discovery = workbench(install);
      if (discovery.outcome !== "activated") throw new Error("expected-workbench-activation");
      expect(discovery.runtime.sidecar.executableTreeSha256).toBe(
        install.approval.executableTreeSha256,
      );
      expect(discovery.runtime.nativeHelperPath).toBeUndefined();
      expect(discovery.runtime.nativeHelperSha256).toBeUndefined();
      expect(discovery.runtime.secureRead).toBeUndefined();
      expect(discovery.runtime.readerUnavailable).toBe("missing");
      expect(discovery.runtime.windowsSupervisorUnavailable).toBe("missing");
      expect(locateGateway(install)).toBeUndefined();
      const judged = judgeNpmLaneRuntimePackage({
        runtimeRoot: install.runtimeRoot,
        target: "windows-x64",
        compiled: install.approval,
        log: { write: (): void => undefined },
      });
      expect(judged.discovery).toEqual({
        outcome: "refused",
        reason: "secure-read-helper-missing",
      });
    });

    it("recognizes an absent native directory only after both pins and the complete payload verify", () => {
      const install = windowsInstall(null);
      rmSync(join(install.runtimeRoot, "native"), { recursive: true });
      expect(workbench(install)).toMatchObject({
        outcome: "activated",
        runtime: { readerUnavailable: "missing", windowsSupervisorUnavailable: "missing" },
      });
      expect(discoverWindows(install).outcome).toBe("refused");
      const supervisor = install.approval.runtimeSupervisor;
      if (supervisor === undefined) throw new Error("expected supervisor pin");
      for (const pin of [
        { ...supervisor, sha256: "bad" },
        { ...supervisor, sourceTreeSha256: "bad" },
        { ...supervisor, sizeBytes: 0 },
      ]) {
        expect(
          workbench({ ...install, approval: { ...install.approval, runtimeSupervisor: pin } }),
        ).toEqual({ outcome: "refused", reason: "payload-unapproved" });
      }
      expect(
        workbench({ ...install, approval: { ...install.approval, helperSourceCommit: "invalid" } }),
      ).toEqual({ outcome: "refused", reason: "payload-unapproved" });
      write(
        join(install.runtimeRoot, "opencode-compatible", "payload", "bin", "opencode.exe"),
        "different",
      );
      expect(workbench(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
    });

    it("refuses unknown supervisor failures and a wrong size even when the file cannot be hashed", () => {
      const install = windowsInstall();
      const path = join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe");
      unreadablePaths.set(path, "EIO");
      expect(workbench(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
      unreadablePaths.set(path, "EACCES");
      write(path, "short");
      expect(workbench(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
    });

    it.each(["EACCES", "EPERM", "EBUSY"])(
      "omits a supervisor denied with %s and records the operation",
      (code) => {
        const install = windowsInstall();
        const records: ServerDiagnosticRecord[] = [];
        unreadablePaths.set(
          join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
          code,
        );
        const discovery = workbench(install, records);
        if (discovery.outcome !== "activated") throw new Error("expected-workbench-activation");
        expect(discovery.runtime.nativeHelperPath).toBeUndefined();
        expect(windowsGatewayHelperPin(discovery.runtime)).toBeUndefined();
        expect(discovery.runtime.windowsSupervisorUnavailable).toBe("policy-refused");
        expect(discovery.runtime.readerUnavailable).toBeUndefined();
        expect(discovery.runtime.secureRead?.artifact.sha256).toBe(install.approval.helperSha256);
        expect(records).toMatchObject([
          { operation: "coding.runtime.discover", correlationId: "workbench-discovery" },
        ]);
        expect(JSON.stringify(records)).not.toContain(install.runtimeRoot);
        expect(discoverWindows(install).outcome).toBe("refused");
      },
    );

    it("keeps the approved supervisor when only the reader is inaccessible, refusing I/O faults", () => {
      const install = windowsInstall();
      const reader = join(install.runtimeRoot, "native", "keiko-secure-workspace-read.exe");
      unreadablePaths.set(reader, "EACCES");
      const discovery = workbench(install);
      if (discovery.outcome !== "activated") throw new Error("expected-workbench-activation");
      expect(discovery.runtime.secureRead).toBeUndefined();
      expect(discovery.runtime.readerUnavailable).toBe("policy-refused");
      expect(discovery.runtime.windowsSupervisorUnavailable).toBeUndefined();
      expect(discovery.runtime.nativeHelperSha256).toBe(sha256(SUPERVISOR));
      unreadablePaths.set(reader, "EIO");
      expect(workbench(install)).toEqual({ outcome: "refused", reason: "payload-tampered" });
    });

    it("refuses tampered or linked helpers, missing pins and foreign files even without a supervisor", () => {
      expect(workbench(windowsInstall("supervisor-bin4ry"))).toEqual({
        outcome: "refused",
        reason: "payload-tampered",
      });
      const install = windowsInstall(null);
      const { runtimeSupervisor: _pin, ...unpinned } = install.approval;
      expect(workbench({ ...install, approval: unpinned })).toEqual({
        outcome: "refused",
        reason: "payload-unapproved",
      });
      const reader = join(install.runtimeRoot, "native", "keiko-secure-workspace-read.exe");
      linkSync(reader, join(install.runtimeRoot, "second-name.exe"));
      expect(workbench(install).outcome).toBe("refused");
      rmSync(reader);
      write(reader, "HELPER-BINARY");
      expect(workbench(install)).toEqual({
        outcome: "refused",
        reason: "secure-read-helper-stale",
      });
      rmSync(reader);
      write(join(install.runtimeRoot, "native", "unexpected.dll"), "other");
      expect(workbench(install)).toEqual({
        outcome: "refused",
        reason: "native-helper-directory-untrusted",
      });
    });

    function nearerCopyWithoutSupervisor(): GlobalInstall {
      const install = windowsInstall();
      const keikoRoot = dirname(dirname(dirname(install.env.KEIKO_CLI_BIN_PATH ?? "")));
      const nested = join(keikoRoot, "node_modules", WINDOWS_PACKAGE);
      write(join(nested, "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE }));
      const payload = join(nested, "runtime", "opencode-compatible", "payload");
      write(join(payload, "bin", "opencode.exe"), EXECUTABLE, 0o755);
      write(join(payload, "evidence", "LICENSE"), LICENSE);
      write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
      write(join(nested, "runtime", "native", "keiko-secure-workspace-read.exe"), HELPER, 0o755);
      return install;
    }

    it("requires a supervisor before ranking a Windows owner with an optional reader", () => {
      const install = nearerCopyWithoutSupervisor();
      rmSync(join(install.runtimeRoot, "native", "keiko-secure-workspace-read.exe"));
      const discovery = discoverNpmLaneOpenCode({
        env: install.env,
        platform: "win32",
        arch: "x64",
        workbench: true,
        requireWindowsSupervisor: true,
        npmLaneApprovals: { "windows-x64": install.approval },
      });
      expect(discovery).toMatchObject({
        outcome: "activated",
        runtime: {
          nativeHelperPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
          readerUnavailable: "missing",
        },
      });
    });

    it("prefers an intact copy over an equally approved one missing its supervisor", () => {
      const install = nearerCopyWithoutSupervisor();
      expect(workbench(install)).toMatchObject({
        outcome: "activated",
        runtime: {
          nativeHelperPath: join(install.runtimeRoot, "native", "keiko-runtime-supervisor.exe"),
        },
      });
    });
  });

  it("refuses a supervisor that is not the approved binary, even at the same size", () => {
    const tampered = "supervisor-bin4ry";
    expect(tampered).toHaveLength(SUPERVISOR.length);
    expect(discoverWindows(windowsInstall(tampered))).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
  });

  it("refuses a Windows approval that pins no supervisor", () => {
    const install = windowsInstall();
    const { runtimeSupervisor: _pin, ...unpinned } = install.approval;
    expect(discoverWindows(install, unpinned)).toEqual({
      outcome: "refused",
      reason: "payload-unapproved",
    });
  });
  // #4491: the runtime the real npm-lane discovery activates is the one the verification step
  // supervisor is governed by, at the pin the discovery verified, and by nothing else.
  describe("as the verification step supervisor's runtime", () => {
    async function supervisorLine(
      install: GlobalInstall,
      tamper?: string,
    ): Promise<Record<string, unknown>> {
      const discovery = discoverWindows(install);
      if (discovery.outcome !== "activated") throw new Error("expected activation");
      expect(windowsGatewayHelperPin(discovery.runtime)).toBe(sha256(SUPERVISOR));
      if (tamper !== undefined) write(discovery.runtime.nativeHelperPath ?? "", tamper, 0o755);
      const events: ServerLogEvent[] = [];
      const supervisor = await resolveWindowsStepSupervisor({
        platform: "win32",
        env: { USERPROFILE: "C:\\Users\\dev" },
        activityLog: { write: (event): void => void events.push(event) },
        runtime: () => discovery.runtime,
      });
      expect(supervisor === undefined).toBe(tamper !== undefined);
      return (
        events.find((event) => event.op === "editor.verification.windows-step-supervisor")?.extra ??
        {}
      );
    }

    // The step's copy is verified against the pin each time one is written, so bytes replaced
    // between two steps of one execution refuse the second step as isolation unavailable.
    it("refuses the second step as isolation unavailable when the bytes change between steps", async () => {
      const discovery = discoverWindows(windowsInstall());
      if (discovery.outcome !== "activated") throw new Error("expected activation");
      const defined = new Set<string>();
      const supervisor = await resolveWindowsStepSupervisor({
        platform: "win32",
        env: { USERPROFILE: "C:\\Users\\dev" },
        activityLog: { write: (): void => undefined },
        runtime: () => discovery.runtime,
        driveHost: {
          define: (drive: string): "defined" => {
            defined.add(drive);
            return "defined";
          },
          remove: (drive: string): boolean => defined.delete(drive),
        },
      });
      const first = supervisor?.acquire(["C:\\Users\\dev\\step-1"]);
      expect(first).toBeDefined();
      first?.release();
      write(discovery.runtime.nativeHelperPath ?? "", "supervisor-bin4ry", 0o755);
      expect(() => supervisor?.acquire(["C:\\Users\\dev\\step-2"])).toThrow(
        /^isolation unavailable: /u,
      );
    });

    it("is available when the installed supervisor carries the discovered pin", async () => {
      expect(await supervisorLine(windowsInstall())).toMatchObject({ outcome: "available" });
    });

    it("is no supervisor, recorded as pin-mismatch, when the installed bytes changed afterwards", async () => {
      expect(await supervisorLine(windowsInstall(), "supervisor-bin4ry")).toMatchObject({
        outcome: "pin-mismatch",
      });
    });
  });
});
