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
