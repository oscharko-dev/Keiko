// #4679: an owner-signed approval inside a runtime package admits a newer OpenCode release that
// keeps this build's protocol surface, without a Keiko rebuild. Every other approval changes
// nothing: the package is judged against the compiled approval exactly as before.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  openCodeRuntimeApprovalKeyId,
  signOpenCodeRuntimeApproval,
  type OpenCodeRuntimeApprovalTrustedKey,
} from "@oscharko-dev/keiko-security/opencode-runtime-approval-trust";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  discoverNpmLaneOpenCode,
  type DevLaneOpenCodeDiscovery,
} from "./devLanePortableCodingRuntime.js";
import * as npmLane from "./devLanePortableCodingRuntime.js";
import { createOpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import {
  createSharedOpenCodeRuntimeDiscovery,
  resolveProductionOpenCodeActivation,
} from "./productionOpenCodeActivation.js";
import type { NpmLaneRuntimeApproval } from "./npmLaneRuntimeApprovals.js";
import {
  OPENCODE_RUNTIME_APPROVAL_FILE,
  OPENCODE_RUNTIME_APPROVAL_KIND,
  isNewerOpenCodeVersion,
  parseOpenCodeRuntimeApprovalBody,
  type OpenCodeRuntimeApprovalBody,
} from "./opencodeRuntimeAdmission.js";
import { OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256 } from "./opencodeProtocolSurface.js";
import { OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256 } from "./opencodeKeikoRuntimeContract.js";
import {
  OPENCODE_PINNED_VERSION,
  OPENCODE_RUNTIME_VERSION_PINS,
  forgetSignedOpenCodeRuntimes,
  isApprovedOpenCodeRuntimeVersion,
  openCodeContractVersion,
  openCodeRuntimeVersionPin,
} from "./opencodeRuntimeVersions.js";

// Lets a test make the helper's hashing throw mid-verification; every other read is the real one.
const hashing = vi.hoisted(() => ({ failHelper: false }));
vi.mock("../file-sha256.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../file-sha256.js")>();
  return {
    ...actual,
    sha256FileSync: (path: string): string => {
      if (hashing.failHelper && path.endsWith("keiko-secure-workspace-read")) {
        throw new Error("helper vanished during hashing");
      }
      return actual.sha256FileSync(path);
    },
  };
});

const PACKAGE_NAME = "@oscharko-dev/keiko-coding-runtime-darwin-arm64";
const COMPILED_EXECUTABLE = "#!/bin/sh\necho opencode pinned\n";
const NEWER_EXECUTABLE = "#!/bin/sh\necho opencode newer\n";
const LICENSE = "MIT\n";
const SBOM = '{"bomFormat":"CycloneDX"}\n';
const HELPER = "helper-binary";
const SIGNED_AT = "2026-12-12T06:00:00.000Z";
const [MAJOR, MINOR, PATCH] = OPENCODE_PINNED_VERSION.split(".").map(Number);
const NEWER_VERSION = `${String(MAJOR)}.${String(MINOR)}.${String((PATCH ?? 0) + 1)}`;
const roots: string[] = [];

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function treeDigest(executable: string): string {
  return sha256(`bin/opencode\0${sha256(executable)}\0`);
}

function write(path: string, body: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
}

const COMPILED: NpmLaneRuntimeApproval = {
  packageName: PACKAGE_NAME,
  upstreamVersion: OPENCODE_PINNED_VERSION,
  adapterName: "keiko-coding-sidecar",
  adapterVersion: "2",
  executableTreeSha256: treeDigest(COMPILED_EXECUTABLE),
  licenseSha256: sha256(LICENSE),
  protocolSchemaSha256: OPENCODE_RUNTIME_VERSION_PINS[0]?.rawSchemaSha256 ?? "",
  sbomSha256: sha256(SBOM),
  helperSha256: sha256(HELPER),
  helperSizeBytes: HELPER.length,
  helperSourceCommit: "b".repeat(40),
  helperSourceTreeSha256: "c".repeat(64),
};

interface Install {
  readonly env: NodeJS.ProcessEnv;
  readonly runtimeRoot: string;
}

function install(executable = NEWER_EXECUTABLE): Install {
  const prefix = realpathSync(mkdtempSync(join(tmpdir(), "keiko-signed-runtime-")));
  roots.push(prefix);
  const scope = join(prefix, "lib", "node_modules", "@oscharko-dev");
  const keikoRoot = join(scope, "keiko");
  write(join(keikoRoot, "package.json"), JSON.stringify({ name: "@oscharko-dev/keiko" }));
  write(join(keikoRoot, "dist", "cli", "index.js"), "");
  const runtimeRoot = join(scope, "keiko-coding-runtime-darwin-arm64", "runtime");
  write(join(runtimeRoot, "..", "package.json"), JSON.stringify({ name: PACKAGE_NAME }));
  const payload = join(runtimeRoot, "opencode-compatible", "payload");
  write(join(payload, "bin", "opencode"), executable, 0o755);
  write(join(payload, "evidence", "LICENSE"), LICENSE);
  write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
  write(join(runtimeRoot, "native", "keiko-secure-workspace-read"), HELPER, 0o755);
  return { env: { KEIKO_CLI_BIN_PATH: join(keikoRoot, "dist", "cli", "index.js") }, runtimeRoot };
}

// The copy npm keeps under Keiko's own node_modules, which Node's lookup finds first.
function nestedCopy(target: Install, executable: string): string {
  const keikoRoot = dirname(dirname(dirname(target.env.KEIKO_CLI_BIN_PATH ?? "")));
  const packageRoot = join(
    keikoRoot,
    "node_modules",
    "@oscharko-dev",
    PACKAGE_NAME.split("/")[1] ?? "",
  );
  write(join(packageRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME }));
  const runtimeRoot = join(packageRoot, "runtime");
  const payload = join(runtimeRoot, "opencode-compatible", "payload");
  write(join(payload, "bin", "opencode"), executable, 0o755);
  write(join(payload, "evidence", "LICENSE"), LICENSE);
  write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
  write(join(runtimeRoot, "native", "keiko-secure-workspace-read"), HELPER, 0o755);
  return realpathSync(runtimeRoot);
}

function owner(): {
  readonly privateKeyPem: string;
  readonly key: OpenCodeRuntimeApprovalTrustedKey;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
    key: { keyId: openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem },
  };
}

function approvalBody(
  overrides: Partial<OpenCodeRuntimeApprovalBody> = {},
): OpenCodeRuntimeApprovalBody {
  return {
    schemaVersion: 1,
    kind: OPENCODE_RUNTIME_APPROVAL_KIND,
    target: "macos-arm64",
    packageName: PACKAGE_NAME,
    upstream: {
      version: NEWER_VERSION,
      tag: `v${NEWER_VERSION}`,
      commit: "d".repeat(40),
      rawSchemaSha256: "e".repeat(64),
    },
    payload: {
      executableTreeSha256: treeDigest(NEWER_EXECUTABLE),
      licenseSha256: sha256(LICENSE),
      sbomSha256: sha256(SBOM),
    },
    qualifiedAgainst: {
      version: OPENCODE_PINNED_VERSION,
      protocolSurfaceSha256: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
      keikoContractSha256: OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
    },
    ...overrides,
  };
}

function placeApproval(target: Install, document: unknown): void {
  write(join(target.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE), JSON.stringify(document));
}

function signed(privateKeyPem: string, body: object = approvalBody()): unknown {
  return signOpenCodeRuntimeApproval(body as Record<string, unknown>, {
    privateKeyPem,
    signedAt: SIGNED_AT,
  });
}

function discover(
  target: Install,
  keys: readonly OpenCodeRuntimeApprovalTrustedKey[],
  log = createBufferedServerLogSink(),
): DevLaneOpenCodeDiscovery {
  return discoverNpmLaneOpenCode({
    env: target.env,
    platform: "darwin",
    arch: "arm64",
    correlationId: "discover-1",
    npmLaneApprovals: { "macos-arm64": COMPILED },
    runtimeApprovalTrustedKeys: keys,
    activityLog: log,
  });
}

function withTestPins(
  discoverWithHost: typeof discoverNpmLaneOpenCode,
  signer: OpenCodeRuntimeApprovalTrustedKey,
): typeof discoverNpmLaneOpenCode {
  return (host) =>
    discoverWithHost({
      ...host,
      npmLaneApprovals: { "macos-arm64": COMPILED },
      runtimeApprovalTrustedKeys: [signer],
    });
}

function admissionLines(log: ReturnType<typeof createBufferedServerLogSink>): unknown[] {
  return log.events
    .filter((event) => event.op === "coding-runtime.signed-runtime-admission")
    .map((event) =>
      expectActivityLogProof(
        "coding-runtime.signed-runtime-admission.body-free",
        formatActivityLogProofLine(event),
      ),
    );
}

afterEach(() => {
  hashing.failHelper = false;
  forgetSignedOpenCodeRuntimes();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("owner-signed OpenCode runtime admission", () => {
  it("runs a newer release the owner signed, under the compiled pin's contracts", () => {
    const signer = owner();
    const target = install();
    placeApproval(target, signed(signer.privateKeyPem));
    const log = createBufferedServerLogSink();
    const discovery = discover(target, [signer.key], log);
    expect(discovery.outcome).toBe("activated");
    if (discovery.outcome !== "activated") return;
    expect(discovery.runtime.sidecar.summary.upstreamVersion).toBe(NEWER_VERSION);
    expect(discovery.runtime.sidecar.protocolHandshakeDigest).toBe(
      OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
    );
    expect(discovery.runtime.sidecar.protocolSchemaRawSha256).toBe("e".repeat(64));
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(true);
    expect(openCodeRuntimeVersionPin(NEWER_VERSION)).toMatchObject({
      version: NEWER_VERSION,
      protocolSurfaceSha256: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
      decidesNestedEffects:
        openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION)?.decidesNestedEffects,
    });
    expect(openCodeContractVersion(NEWER_VERSION)).toBe(OPENCODE_PINNED_VERSION);
    expect(admissionLines(log)).toMatchObject([
      {
        correlationId: "discover-1",
        outcome: "admitted",
        target: "macos-arm64",
        upstreamVersion: NEWER_VERSION,
      },
    ]);
    expect(JSON.stringify(log.events)).not.toContain(target.runtimeRoot);
  });

  it("correlates the selected signed approval and the production runtime activation", () => {
    const signer = owner();
    const target = install();
    placeApproval(target, signed(signer.privateKeyPem));
    const log = createBufferedServerLogSink();
    const realDiscovery = npmLane.discoverNpmLaneOpenCode;
    const discoverNpm = vi
      .spyOn(npmLane, "discoverNpmLaneOpenCode")
      .mockImplementation(withTestPins(realDiscovery, signer.key));
    try {
      const discovery = createSharedOpenCodeRuntimeDiscovery()({
        env: target.env,
        platform: "darwin",
        arch: "arm64",
        activityLog: log,
      });
      expect(discovery.portable?.sidecar.summary.upstreamVersion).toBe(NEWER_VERSION);
      const activation = log.events.find(
        (event) => event.op === "coding-runtime.dev-lane.activated",
      );
      expect(activation?.correlationId).toMatch(/^[a-f0-9-]{36}$/u);
      expect(admissionLines(log)).toMatchObject([
        {
          correlationId: activation?.correlationId,
          outcome: "admitted",
          target: "macos-arm64",
          upstreamVersion: NEWER_VERSION,
          keyId: signer.key.keyId,
        },
      ]);
      expect(JSON.stringify(log.events)).not.toContain(target.runtimeRoot);
    } finally {
      discoverNpm.mockRestore();
    }
  });

  it.each([
    { env: {}, reason: "loopback-unavailable", outcome: "refused" },
    { env: { KEIKO_UI_PORT: "1983", KEIKO_RUNTIME_PORT: "1984" }, outcome: "activated" },
  ] as const)(
    "correlates the final Workbench verdict $outcome with the selected signed approval",
    ({ env, outcome, ...expected }) => {
      const signer = owner();
      const target = install();
      placeApproval(target, signed(signer.privateKeyPem));
      const log = createBufferedServerLogSink();
      const realDiscovery = npmLane.discoverNpmLaneOpenCode;
      const discoverNpm = vi
        .spyOn(npmLane, "discoverNpmLaneOpenCode")
        .mockImplementation(withTestPins(realDiscovery, signer.key));
      try {
        const activation = resolveProductionOpenCodeActivation({
          env: { ...target.env, ...env },
          platform: "darwin",
          arch: "arm64",
          activityLog: log,
          runtimeStateDir: join(dirname(target.runtimeRoot), "fixture-state"),
          runtimeEvidence: { observe: vi.fn() },
          gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
          resolveWorkspaceRoot: (): undefined => undefined,
        });
        expect(activation.unavailableReason).toBe(
          "reason" in expected ? expected.reason : undefined,
        );
        expect(activation.runtimeVersion?.opencode).toBe(
          outcome === "activated" ? NEWER_VERSION : undefined,
        );
        const selected = log.events.find(
          (event) => event.op === "coding-runtime.signed-runtime-admission",
        );
        expect(selected?.correlationId).toMatch(/^[a-f0-9-]{36}$/u);
        const verdicts = log.events.filter(
          (event) => event.op === "coding-runtime.workbench-activation",
        );
        expect(verdicts).toMatchObject([
          { correlationId: selected?.correlationId, extra: { outcome, ...expected } },
        ]);
        if (outcome === "activated") expect(verdicts[0]?.extra).not.toHaveProperty("reason");
        expect(JSON.stringify(log.events)).not.toContain(target.runtimeRoot);
      } finally {
        discoverNpm.mockRestore();
      }
    },
  );

  it("judges a package without an approval exactly as before and logs nothing", () => {
    const log = createBufferedServerLogSink();
    expect(discover(install(), [owner().key], log)).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
    expect(discover(install(COMPILED_EXECUTABLE), [owner().key], log).outcome).toBe("activated");
    expect(admissionLines(log)).toEqual([]);
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
    expect(openCodeContractVersion(NEWER_VERSION)).toBe(NEWER_VERSION);
  });

  it("refuses the bytes when the signed digests do not match the package", () => {
    const signer = owner();
    const target = install("#!/bin/sh\necho planted\n");
    placeApproval(target, signed(signer.privateKeyPem));
    const log = createBufferedServerLogSink();
    expect(discover(target, [signer.key], log)).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
    // A signature alone never makes a version approved: its bytes must verify too, and the
    // evidence says so instead of recording an admission the package never earned.
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
    const approvalFile = readFileSync(join(target.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE));
    expect(admissionLines(log)).toMatchObject([
      {
        correlationId: "discover-1",
        outcome: "refused",
        reason: "package-unverified",
        keyId: signer.key.keyId,
        approvalSha256: createHash("sha256").update(approvalFile).digest("hex"),
        target: "macos-arm64",
        upstreamVersion: NEWER_VERSION,
      },
    ]);
  });

  it("approves nothing when the package's verification throws after the signature held", () => {
    const signer = owner();
    const target = install();
    placeApproval(target, signed(signer.privateKeyPem));
    hashing.failHelper = true;
    const log = createBufferedServerLogSink();
    expect(discover(target, [signer.key], log)).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
    expect(admissionLines(log)).toMatchObject([
      { outcome: "refused", reason: "package-unverified" },
    ]);
  });

  it("forgets a signed version once its package is no longer installed", () => {
    const signer = owner();
    const target = install();
    placeApproval(target, signed(signer.privateKeyPem));
    expect(discover(target, [signer.key]).outcome).toBe("activated");
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(true);
    rmSync(dirname(target.runtimeRoot), { recursive: true, force: true });
    expect(discover(target, [signer.key])).toEqual({ outcome: "inactive" });
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
  });

  it("runs a newer signed release installed beside Keiko over the older copy npm keeps inside it", () => {
    const signer = owner();
    const target = install();
    const nested = nestedCopy(target, COMPILED_EXECUTABLE);
    placeApproval(target, signed(signer.privateKeyPem));
    const log = createBufferedServerLogSink();
    const discovery = discover(target, [signer.key], log);
    expect(discovery.outcome).toBe("activated");
    expect(discovery.outcome === "activated" && dirname(discovery.runtime.installRoot)).toBe(
      realpathSync(target.runtimeRoot),
    );
    expect(discovery.outcome === "activated" && dirname(discovery.runtime.installRoot)).not.toBe(
      nested,
    );
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(true);
    expect(admissionLines(log)).toMatchObject([{ outcome: "admitted" }]);
  });

  it("keeps the verified nested copy when the copy beside Keiko does not verify", () => {
    const signer = owner();
    const target = install();
    const nested = nestedCopy(target, COMPILED_EXECUTABLE);
    // Signed by a key this build does not trust: the outer copy is judged by the compiled
    // approval, which its newer bytes do not match.
    placeApproval(target, signed(owner().privateKeyPem));
    const log = createBufferedServerLogSink();
    const discovery = discover(target, [signer.key], log);
    expect(discovery.outcome === "activated" && dirname(discovery.runtime.installRoot)).toBe(
      nested,
    );
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
    expect(admissionLines(log)).toMatchObject([{ outcome: "refused", reason: "key-untrusted" }]);
  });

  it("records a verified signed copy that a newer verified copy supersedes", () => {
    const signer = owner();
    const target = install();
    nestedCopy(target, NEWER_EXECUTABLE);
    const nestedApproval = join(
      dirname(dirname(dirname(target.env.KEIKO_CLI_BIN_PATH ?? ""))),
      "node_modules",
      "@oscharko-dev",
      PACKAGE_NAME.split("/")[1] ?? "",
      "runtime",
      OPENCODE_RUNTIME_APPROVAL_FILE,
    );
    write(nestedApproval, JSON.stringify(signed(signer.privateKeyPem)));
    placeApproval(target, signed(signer.privateKeyPem));
    const log = createBufferedServerLogSink();
    const discovery = discover(target, [signer.key], log);
    // Same release in both: the nearest copy runs, the other is recorded as superseded.
    expect(discovery.outcome === "activated" && dirname(discovery.runtime.installRoot)).toBe(
      realpathSync(dirname(nestedApproval)),
    );
    expect(admissionLines(log)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: "admitted" }),
        expect.objectContaining({ outcome: "refused", reason: "package-superseded" }),
      ]),
    );
  });

  // #4698 review: copies are ranked by their authenticated approval and verified only until one
  // runs, so a copy ranked below it is never read; each verdict names the approval it is about.
  it("never reads a copy ranked below the one that runs, and names each verdict's approval", () => {
    const signer = owner();
    const supersededSigner = owner();
    const target = install();
    nestedCopy(target, NEWER_EXECUTABLE);
    const nestedApproval = join(
      dirname(dirname(dirname(target.env.KEIKO_CLI_BIN_PATH ?? ""))),
      "node_modules",
      "@oscharko-dev",
      PACKAGE_NAME.split("/")[1] ?? "",
      "runtime",
      OPENCODE_RUNTIME_APPROVAL_FILE,
    );
    write(nestedApproval, JSON.stringify(signed(signer.privateKeyPem)));
    placeApproval(target, signed(supersededSigner.privateKeyPem));
    // The lower-ranked copy's payload no longer verifies; it must not matter, and is not read.
    write(join(target.runtimeRoot, "opencode-compatible", "planted.txt"), "planted");
    const log = createBufferedServerLogSink();
    expect(discover(target, [signer.key, supersededSigner.key], log).outcome).toBe("activated");
    const lines = admissionLines(log);
    expect(lines).toEqual([
      expect.objectContaining({
        outcome: "admitted",
        keyId: signer.key.keyId,
        target: "macos-arm64",
        upstreamVersion: NEWER_VERSION,
      }),
      expect.objectContaining({
        outcome: "refused",
        reason: "package-superseded",
        keyId: supersededSigner.key.keyId,
        target: "macos-arm64",
        upstreamVersion: NEWER_VERSION,
      }),
    ]);
    // The digest of each installed file's exact bytes, as `sha256sum` reports it.
    const fileDigests = [nestedApproval, join(target.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE)]
      .map((path) => createHash("sha256").update(readFileSync(path)).digest("hex"))
      .sort();
    expect(
      lines
        .map((line) => String((line as { readonly approvalSha256?: unknown }).approvalSha256))
        .sort(),
    ).toEqual(fileDigests);
  });

  it("requires a fresh signed qualification after the Undo shutdown contract changes", () => {
    const signer = owner();
    const target = install();
    const body = approvalBody();
    placeApproval(
      target,
      signed(signer.privateKeyPem, {
        ...body,
        qualifiedAgainst: {
          ...body.qualifiedAgainst,
          keikoContractSha256: "8de020121576dbf6f49285afbef5fb2af6cc1d092d992d58e85a136ade80a024",
        },
      }),
    );
    const log = createBufferedServerLogSink();
    expect(discover(target, [signer.key], log).outcome).toBe("refused");
    expect(admissionLines(log)).toMatchObject([
      { outcome: "refused", reason: "qualification-mismatch" },
    ]);
  });

  it("keeps a signed version approved only while the latest discovery verifies its package", () => {
    const signer = owner();
    const target = install();
    placeApproval(target, signed(signer.privateKeyPem));
    expect(discover(target, [signer.key]).outcome).toBe("activated");
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(true);
    rmSync(join(target.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE));
    expect(discover(target, [signer.key]).outcome).toBe("refused");
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
  });

  it.each<[string, (privateKeyPem: string, trusted: string) => unknown, string]>([
    ["an untrusted key", (): unknown => signed(owner().privateKeyPem), "key-untrusted"],
    [
      "an approval changed after signing",
      (key): unknown => {
        const document = signed(key) as { approval: OpenCodeRuntimeApprovalBody; trust: unknown };
        return {
          ...document,
          approval: {
            ...document.approval,
            payload: { ...document.approval.payload, sbomSha256: "f".repeat(64) },
          },
        };
      },
      "signature-invalid",
    ],
    [
      "a document of another shape",
      (): unknown => ({ approval: approvalBody() }),
      "document-malformed",
    ],
    [
      "a signed approval of another shape",
      (key): unknown => signed(key, { ...approvalBody(), extra: true }),
      "approval-malformed",
    ],
    [
      "another target",
      (key): unknown => signed(key, approvalBody({ target: "macos-x64" })),
      "target-mismatch",
    ],
    [
      "another package",
      (key): unknown => signed(key, approvalBody({ packageName: "@oscharko-dev/other" })),
      "target-mismatch",
    ],
    [
      "a release measured against another surface",
      (key): unknown =>
        signed(
          key,
          approvalBody({
            qualifiedAgainst: {
              version: OPENCODE_PINNED_VERSION,
              protocolSurfaceSha256: "0".repeat(64),
              keikoContractSha256: OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
            },
          }),
        ),
      "qualification-mismatch",
    ],
    [
      // #4698 review: a release qualified under an earlier Keiko runtime contract (another launch,
      // hook or retention behaviour) is not admitted by a build whose contract changed.
      "a release qualified before the prompt hook and scratch readiness contract",
      (key): unknown =>
        signed(
          key,
          approvalBody({
            qualifiedAgainst: {
              version: OPENCODE_PINNED_VERSION,
              protocolSurfaceSha256: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
              keikoContractSha256:
                "baab0cc1e175a0d368240fd4012eab753900ff5a9e8b978ebf1b2361afc6fe0c",
            },
          }),
        ),
      "qualification-mismatch",
    ],
    [
      "a release measured against another pin",
      (key): unknown =>
        signed(
          key,
          approvalBody({
            qualifiedAgainst: {
              version: "0.0.1",
              protocolSurfaceSha256: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
              keikoContractSha256: OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
            },
          }),
        ),
      "qualification-mismatch",
    ],
    [
      "the pinned release itself",
      (key): unknown =>
        signed(
          key,
          approvalBody({
            upstream: {
              ...approvalBody().upstream,
              version: OPENCODE_PINNED_VERSION,
              tag: `v${OPENCODE_PINNED_VERSION}`,
            },
          }),
        ),
      "not-newer",
    ],
    [
      "an older release",
      (key): unknown =>
        signed(
          key,
          approvalBody({
            upstream: { ...approvalBody().upstream, version: "0.9.9", tag: "v0.9.9" },
          }),
        ),
      "not-newer",
    ],
  ])("ignores %s and judges the package by the compiled approval", (_label, document, reason) => {
    const signer = owner();
    const target = install();
    placeApproval(target, document(signer.privateKeyPem, signer.key.keyId));
    const log = createBufferedServerLogSink();
    expect(discover(target, [signer.key], log)).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
    const lines = admissionLines(log);
    expect(lines).toMatchObject([{ outcome: "refused", reason }]);
    for (const field of ["keyId", "approvalSha256", "target", "upstreamVersion"])
      expect(lines[0]).not.toHaveProperty(field);
    expect(isApprovedOpenCodeRuntimeVersion(NEWER_VERSION)).toBe(false);
  });

  it("refuses an approval canonical JSON cannot hold as malformed, before its signature", () => {
    const signer = owner();
    const target = install();
    const document = signed(signer.privateKeyPem) as { approval: object; trust: unknown };
    // JSON accepts 1e999 (Infinity); the signature's canonical form refuses it.
    const text = JSON.stringify(document).replace('"approval":{', '"approval":{"extra":1e999,');
    write(join(target.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE), text);
    const log = createBufferedServerLogSink();
    expect(discover(target, [signer.key], log)).toEqual({
      outcome: "refused",
      reason: "payload-tampered",
    });
    expect(admissionLines(log)).toMatchObject([
      { outcome: "refused", reason: "approval-malformed" },
    ]);
  });

  it("refuses an approval that is not a bounded regular JSON file", () => {
    const signer = owner();
    for (const plant of [
      (path: string): void => {
        write(path, "not json");
      },
      (path: string): void => {
        write(path, " ".repeat(20_000));
      },
      (path: string): void => {
        const real = `${path}.real`;
        write(real, JSON.stringify(signed(signer.privateKeyPem)));
        symlinkSync(real, path);
      },
      // A FIFO with no writer would block a blocking open forever; it must be refused at once.
      ...(process.platform === "win32"
        ? []
        : [
            (path: string): void => {
              execFileSync("mkfifo", [path]);
            },
          ]),
    ]) {
      const target = install();
      plant(join(target.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE));
      const log = createBufferedServerLogSink();
      expect(discover(target, [signer.key], log).outcome).toBe("refused");
      expect(admissionLines(log)).toMatchObject([{ outcome: "refused", reason: "unreadable" }]);
    }
  });

  it("refuses a stranger's signature under the shipped owner key", () => {
    const signer = owner();
    const target = install();
    placeApproval(target, signed(signer.privateKeyPem));
    const log = createBufferedServerLogSink();
    const discovery = discoverNpmLaneOpenCode({
      env: target.env,
      platform: "darwin",
      arch: "arm64",
      npmLaneApprovals: { "macos-arm64": COMPILED },
      activityLog: log,
    });
    expect(discovery).toEqual({ outcome: "refused", reason: "payload-tampered" });
    expect(admissionLines(log)).toMatchObject([{ outcome: "refused", reason: "key-untrusted" }]);
  });
});

describe("approval body and version order", () => {
  it("orders plain versions numerically", () => {
    expect(isNewerOpenCodeVersion("2.5.2", "2.5.1")).toBe(true);
    expect(isNewerOpenCodeVersion("2.10.0", "2.9.9")).toBe(true);
    expect(isNewerOpenCodeVersion("3.0.0", "2.99.99")).toBe(true);
    expect(isNewerOpenCodeVersion("2.5.1", "2.5.1")).toBe(false);
    expect(isNewerOpenCodeVersion("2.4.9", "2.5.0")).toBe(false);
  });

  it("accepts only the exact version-1 body", () => {
    expect(parseOpenCodeRuntimeApprovalBody(approvalBody())).toEqual(approvalBody());
    const upstream = approvalBody().upstream;
    for (const value of [
      undefined,
      [],
      { ...approvalBody(), schemaVersion: 2 },
      JSON.parse(`{"__proto__": {"x": 1}, ${JSON.stringify(approvalBody()).slice(1)}`) as unknown,
      { ...approvalBody(), kind: "other" },
      { ...approvalBody(), target: "linux-x64" },
      { ...approvalBody(), packageName: "" },
      approvalBody({ upstream: { ...upstream, version: "2.5.2-beta.1", tag: "v2.5.2-beta.1" } }),
      approvalBody({ upstream: { ...upstream, tag: "2.5.2" } }),
      approvalBody({ upstream: { ...upstream, commit: "abc" } }),
      approvalBody({ upstream: { ...upstream, rawSchemaSha256: "E".repeat(64) } }),
      approvalBody({ payload: { ...approvalBody().payload, sbomSha256: "x" } }),
      approvalBody({
        qualifiedAgainst: {
          version: "v2",
          protocolSurfaceSha256: "0".repeat(64),
          keikoContractSha256: "0".repeat(64),
        },
      }),
      // An approval signed before the Keiko runtime contract was bound names none.
      {
        ...approvalBody(),
        qualifiedAgainst: {
          version: OPENCODE_PINNED_VERSION,
          protocolSurfaceSha256: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
        },
      },
    ]) {
      expect(parseOpenCodeRuntimeApprovalBody(value)).toBeUndefined();
    }
  });
});
