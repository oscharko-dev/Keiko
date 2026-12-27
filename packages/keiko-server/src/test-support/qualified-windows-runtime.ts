import { dirname } from "node:path";
import { createOpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import { createProductionOpenCodeBackend } from "../coding-runtime/productionOpenCodeBackend.js";
import type { ConfirmRunProtection } from "../coding-runtime/unguardedRunChoice.js";
import type { QualifiedPortableOpenCodeRuntime } from "../coding-runtime/productionPortableCodingRuntime.js";

export function qualifiedWindowsRuntime(
  installRoot: string,
  helperPath: string,
  nativeHelperSha256?: string,
): QualifiedPortableOpenCodeRuntime {
  const payloadRootPath = "runtime/sidecars/opencode-compatible";
  const digest = "a".repeat(64);
  return {
    installRoot,
    target: "windows-x64",
    platformAssurance: "release-qualified",
    manifest: {},
    sidecar: windowsSidecar(payloadRootPath, digest),
    qualification: {
      platform: "win32",
      arch: "x64",
      backend: "windows-job-object",
      releaseReceipt: `sha256:${digest}`,
    },
    nativeHelperPath: helperPath,
    ...(nativeHelperSha256 === undefined ? {} : { nativeHelperSha256 }),
  };
}

function windowsSidecar(
  payloadRootPath: string,
  digest: string,
): QualifiedPortableOpenCodeRuntime["sidecar"] {
  return {
    summary: {
      name: "opencode-compatible",
      kind: "coding-runtime",
      upstreamName: "opencode",
      upstreamVersion: "2.2.5",
      adapterName: "keiko-coding-sidecar",
      adapterVersion: "1",
      protocolVersion: "coding-sidecar-v1",
      platformTarget: "windows-x64",
      payloadSha256: digest,
      payloadSha256Prefix: digest.slice(0, 12),
      sizeBytes: 1,
      status: "verified",
    },
    payloadRootPath,
    executablePath: `${payloadRootPath}/opencode.exe`,
    shippedExecutableSha256: digest,
    executableTreeSha256: digest,
    licenseEvidencePath: "LICENSE.txt",
    licenseEvidenceSha256: digest,
    sbomEvidencePath: "sbom.cdx.json",
    sbomEvidenceSha256: digest,
    protocolSchemaRawSha256: digest,
    protocolHandshakeDigest: digest,
    protocolHandshakeAlgorithm: "keiko-opencode-protocol-surface-v2",
    availability: {
      redistributionApproved: true,
      payloadPresent: true,
      archiveDigestVerified: true,
      executableTreeDigestVerified: true,
      runtimeVersionVerified: true,
      protocolSchemaVerified: true,
      signatureVerified: true,
      qualificationVerified: true,
    },
  };
}

/** The production backend's checks of this helper, at the opening and before a start, on any host. */
export function windowsStartChecks(
  helperPath: string,
  helperSha256: string,
): {
  readonly warm: (correlationId: string) => void;
  readonly confirm: ConfirmRunProtection;
} {
  const root = dirname(helperPath);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const { warmWindowsSupervisor: warm, confirmRunProtection: confirm } =
      createProductionOpenCodeBackend({
        portable: qualifiedWindowsRuntime(root, helperPath, helperSha256),
        runtimeStateRoot: root,
        gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
        toolFacadeUrl: "http://127.0.0.1:1983/api/coding-sidecar/tool",
        runtimeEvidence: { observe: (): void => undefined },
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry(),
        activityLog: { write: (): void => undefined },
      });
    if (warm === undefined || confirm === undefined) throw new Error("expected the start checks");
    return { warm, confirm };
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
}
