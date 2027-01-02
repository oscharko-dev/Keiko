import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPortableReleaseTrust,
  portableReleaseTrustKeyId,
  type PortableReleaseTrustedKey,
} from "@oscharko-dev/keiko-security/portable-release-trust";
import type { IncomingMessage } from "node:http";
import type {
  ReleaseImpactCatalog,
  ReleaseImpactEntry,
  UpdateInstallMode,
  UpdatePortableTarget,
} from "@oscharko-dev/keiko-contracts";
import { UPDATE_PORTABLE_TARGET_ASSET_NAMES } from "@oscharko-dev/keiko-contracts/runtime/update-session";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { createInMemoryUiStore } from "./store/index.js";
import {
  compareSemver,
  createUpdatePreflightService,
  handleGetUpdatePreflight,
  handlePostUpdatePreflightCheck,
  runUpdatePreflight,
} from "./update-preflight.js";
import type { RouteContext } from "./routes.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { createUpdateCandidateAuthority } from "./update-candidate-authority.js";
import type { PackageImpactSource } from "./update-package-updates.js";
import { isStableVersionString } from "./update-preflight-registry.js";
import { detectUpdateInstallMode } from "./update-install-mode.js";
import { OPENCODE_RUNTIME_VERSION_PINS } from "./coding-runtime/opencodeRuntimeVersions.js";

/** The one approved OpenCode pin; every fixture identity derives from it. */
const PINNED_OPENCODE = ((): (typeof OPENCODE_RUNTIME_VERSION_PINS)[number] => {
  const [pin] = OPENCODE_RUNTIME_VERSION_PINS;
  if (pin === undefined) throw new Error("no OpenCode runtime pin");
  return pin;
})();

const APPROVED_RELEASE_REFERENCE = "github-pr-review:oscharko-dev/Keiko#1717#484740";
const ARCHIVE_SHA = "a".repeat(64);
const REVIEWED_COMMIT = "c".repeat(40);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain" },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function baseCatalog(): ReleaseImpactCatalog {
  return {
    schemaVersion: 1,
    entries: [
      {
        id: "0.2.10-a",
        packageName: "@oscharko-dev/keiko",
        packageVersion: "0.2.10",
        distTag: "latest",
        registry: "https://registry.npmjs.org/",
        releaseTag: "v0.2.10",
        releaseNoteCategory: "update-notes",
        releaseNotePriority: "normal",
        userVisibleChange: "observable",
        userVisibleSummary: "Catalog summary for 0.2.10",
        affectedStateStores: ["workspace"],
        stateImpact: [
          {
            store: "workspace",
            description: "Restart once to load the new workspace schema.",
            remediation: "restart-required",
            userActionRequired: true,
          },
        ],
        userActionRequired: true,
        remediation: "restart-required",
        supportedFrom: ["0.2.0"],
        releaseNoteBullets: ["Shared bullet", "Workspace reliability improvement"],
        internalOnly: false,
        observableImpact: true,
        defaultPatchNotes: true,
        oneClickEligible: true,
        publishGates: [
          "version-consistency",
          "publish-manifests",
          "release-impact",
          "package-surface",
          "qi-supply-chain",
        ],
        review: {
          status: "reviewed",
          reviewer: "release-owner",
          reviewedAt: "2026-06-30",
          humanApproved: true,
          approvalReference: APPROVED_RELEASE_REFERENCE,
          rationale: "Reviewed.",
        },
      },
      {
        id: "0.2.11-a",
        packageName: "@oscharko-dev/keiko",
        packageVersion: "0.2.11",
        distTag: "latest",
        registry: "https://registry.npmjs.org/",
        releaseTag: "v0.2.11",
        releaseNoteCategory: "update-notes",
        releaseNotePriority: "normal",
        userVisibleChange: "observable",
        userVisibleSummary: "Catalog summary for 0.2.11",
        affectedStateStores: ["workspace"],
        stateImpact: [
          {
            store: "workspace",
            description: "Restart once to load the new workspace schema.",
            remediation: "restart-required",
            userActionRequired: true,
          },
        ],
        userActionRequired: false,
        remediation: "no-action-required",
        supportedFrom: ["0.2.0"],
        releaseNoteBullets: ["Shared bullet", "Structured update preflight metadata"],
        internalOnly: false,
        observableImpact: true,
        defaultPatchNotes: true,
        oneClickEligible: true,
        publishGates: [
          "version-consistency",
          "publish-manifests",
          "release-impact",
          "package-surface",
          "qi-supply-chain",
        ],
        review: {
          status: "reviewed",
          reviewer: "release-owner",
          reviewedAt: "2026-06-30",
          humanApproved: true,
          approvalReference: APPROVED_RELEASE_REFERENCE,
          rationale: "Reviewed.",
        },
      },
      {
        id: "0.2.12-beta",
        packageName: "@oscharko-dev/keiko",
        packageVersion: "0.2.12-beta.1",
        distTag: "latest",
        registry: "https://registry.npmjs.org/",
        releaseTag: "v0.2.12-beta.1",
        releaseNoteCategory: "update-notes",
        releaseNotePriority: "normal",
        userVisibleChange: "observable",
        userVisibleSummary: "Ignored prerelease entry",
        affectedStateStores: [],
        stateImpact: [],
        userActionRequired: false,
        remediation: "no-action-required",
        supportedFrom: ["0.2.0"],
        releaseNoteBullets: ["Ignored prerelease bullet"],
        internalOnly: false,
        observableImpact: true,
        defaultPatchNotes: true,
        oneClickEligible: true,
        publishGates: [
          "version-consistency",
          "publish-manifests",
          "release-impact",
          "package-surface",
          "qi-supply-chain",
        ],
        review: {
          status: "reviewed",
          reviewer: "release-owner",
          reviewedAt: "2026-06-30",
          humanApproved: true,
          approvalReference: APPROVED_RELEASE_REFERENCE,
          rationale: "Reviewed.",
        },
      },
    ],
  };
}

function depsWith(fetchImpl: typeof fetch, overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    gatewayReadinessFetch: fetchImpl,
    ...overrides,
  };
}

function npmUpdateMode(): UpdateInstallMode {
  return detectUpdateInstallMode({
    packageRoot: "/opt/node/lib/node_modules/@oscharko-dev/keiko",
    packageName: "@oscharko-dev/keiko",
    packageManagerHint: "npm",
    installScope: "global",
  });
}

const NPM_MODE: UpdateInstallMode = {
  schemaVersion: "1",
  status: "supported",
  packageName: "@oscharko-dev/keiko",
  installKind: "package-manager",
  packageManager: "npm",
  installRoot: "/usr/local/lib/node_modules/@oscharko-dev/keiko",
};

function portableMode(target: UpdatePortableTarget = "macos-arm64"): UpdateInstallMode {
  return {
    schemaVersion: "1",
    status: "supported",
    packageName: "@oscharko-dev/keiko",
    installKind: "portable-managed",
    portable: {
      status: "managed",
      target,
      updateEligible: true,
      packageVersion: "0.2.10",
      stable: true,
    },
    recommendedAction: "portable-managed-update",
  };
}

function portableBootstrapMode(target: UpdatePortableTarget = "macos-arm64"): UpdateInstallMode {
  return {
    schemaVersion: "1",
    status: "unsupported",
    packageName: "@oscharko-dev/keiko",
    installKind: "portable-bootstrap",
    portable: {
      status: "bootstrap",
      target,
      updateEligible: false,
      packageVersion: "0.2.10",
      stable: true,
    },
    recommendedAction: "portable-bootstrap-setup",
    reason: "portable-bootstrap",
    manualInstructions: "Run portable setup before using in-app updates.",
  };
}

function portableItManagedMode(target: UpdatePortableTarget = "macos-arm64"): UpdateInstallMode {
  return {
    schemaVersion: "1",
    status: "unsupported",
    packageName: "@oscharko-dev/keiko",
    installKind: "portable-it-managed",
    portable: {
      status: "it-managed",
      target,
      updateEligible: false,
      packageVersion: "0.2.10",
      stable: true,
    },
    recommendedAction: "manual-download",
    reason: "portable-it-managed",
    manualInstructions:
      "This Keiko install is managed outside the app and is not eligible for self-update.",
  };
}

function portableAsset(name: string, id: number, size = 10_000): Record<string, unknown> {
  return {
    id,
    name,
    size,
    browser_download_url: `https://github.com/oscharko-dev/Keiko/releases/download/v0.2.11/${name}`,
  };
}

function portableRelease(target: UpdatePortableTarget): Record<string, unknown> {
  const archiveName = UPDATE_PORTABLE_TARGET_ASSET_NAMES[target];
  return {
    id: 987_654_321,
    tag_name: "v0.2.11",
    name: "Keiko 0.2.11",
    html_url: "https://github.com/oscharko-dev/Keiko/releases/tag/v0.2.11",
    published_at: "2026-07-01T12:00:00.000Z",
    draft: false,
    prerelease: false,
    body: "- Portable update metadata",
    assets: [
      portableAsset("keiko-windows-x64.zip", 10),
      portableAsset("keiko-macos-arm64.zip", 11),
      portableAsset("keiko-macos-x64.zip", 12),
      portableAsset(`${target}-portable-manifest.json`, 101, 2_048),
      portableAsset(`${target}-SHA256SUMS.txt`, 102, 128),
    ].map((asset) => (asset.name === archiveName ? { ...asset, id: 42, size: 99_000 } : asset)),
  };
}

function sidecarRuntime(target: UpdatePortableTarget): Record<string, unknown> {
  return {
    approvalSchemaVersion: 2,
    name: "opencode-compatible",
    kind: "coding-runtime",
    upstream: {
      owner: "anomalyco",
      repository: "opencode",
      name: "opencode",
      version: PINNED_OPENCODE.version,
      tag: PINNED_OPENCODE.tag,
      commit: PINNED_OPENCODE.commit,
    },
    adapterCompatibility: {
      adapterName: "keiko-coding-sidecar",
      adapterVersion: "2",
      transport: "http-sse",
    },
    protocolSchema: {
      path: "packages/protocol/openapi.json",
      sha256: PINNED_OPENCODE.rawSchemaSha256,
      hashAlgorithm: "sha256",
      hashEncoding: "lowercase-hex",
      digestInput: "upstream-raw-bytes",
      transport: "http-sse",
    },
    releaseApproval: { redistribution: { status: "approved" } },
    archive: {
      platformTarget: target,
      sha256:
        target === "windows-x64"
          ? "c8c0e0d05ac3dac544a0edfad8de9eb244bf46c6c7a131c38619d40fcf31bd1f"
          : target === "macos-arm64"
            ? "a5e43d6887386efc7d68ce49ae28e3bbdfdee3dfd1d7169b612c3ce67e53b1e8"
            : "7453007e58ff122401438d95ccb24334874b5908dcaee77883f96c23395d5710",
    },
    executableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
    executableTreeSha256: "c".repeat(64),
    platformTarget: target,
    payloadRootPath: "runtime/sidecars/opencode-compatible",
    executablePath: "runtime/sidecars/opencode-compatible/opencode.cmd",
    payloadSha256: "f".repeat(64),
    sizeBytes: 1234,
    licenseEvidence: {
      path: "runtime/sidecars/opencode-compatible/LICENSE.txt",
      sha256: "d".repeat(64),
    },
    sbomEvidence: {
      path: "runtime/sidecars/opencode-compatible/evidence/sbom.cdx.json",
      sha256: "e".repeat(64),
    },
    signing: {
      ...signingEvidence(target),
    },
  };
}

function signingEvidence(target: UpdatePortableTarget): Record<string, unknown> {
  return {
    verificationPolicy: "production",
    verificationStatus: "verified-production",
    verificationReasonCodes: [],
    signatureKind: target === "windows-x64" ? "authenticode" : "developer-id-notarized",
    signatureVerified: true,
    notarizationRequired: target !== "windows-x64",
    notarizationVerified: target !== "windows-x64",
    shippedExecutableSha256: "b".repeat(64),
    shippedExecutableTreeAlgorithm: "keiko-directory-tree-sha256-v1",
    shippedExecutableTreeSha256: "c".repeat(64),
    verificationChecks:
      target === "windows-x64"
        ? { publisherChainVerified: true, timestampVerified: true }
        : {
            developerIdVerified: true,
            notarizationVerified: true,
            stapleVerified: true,
            assessmentVerified: true,
          },
  };
}

function sidecarRuntimeWith(
  target: UpdatePortableTarget,
  mutate: (sidecar: Record<string, unknown>) => void,
): Record<string, unknown> {
  const sidecar = sidecarRuntime(target);
  mutate(sidecar);
  return sidecar;
}

function portableManifest(
  target: UpdatePortableTarget,
  sidecarRuntimes: readonly Record<string, unknown>[] = [],
): Record<string, unknown> {
  const archiveName = UPDATE_PORTABLE_TARGET_ASSET_NAMES[target];
  const windowsGeneration =
    target === "windows-x64"
      ? {
          schemaVersion: 1,
          resourceRoot: `.portable/generations/${"a".repeat(64)}`,
          treeHashSchema: "KHT1",
          treeSha256: "a".repeat(64),
          launcherPath: "Keiko.exe",
          launcherSha256: "b".repeat(64),
        }
      : undefined;
  return {
    schemaVersion: windowsGeneration === undefined ? 1 : 2,
    ...(windowsGeneration === undefined ? {} : { windowsGeneration }),
    product: {
      packageName: "@oscharko-dev/keiko",
      packageVersion: "0.2.11",
    },
    release: {
      releaseId: 987_654_321,
      releaseTag: "v0.2.11",
      stable: true,
      commitSha: REVIEWED_COMMIT,
    },
    artifact: {
      platformTarget: target,
      assetId: 42,
      assetName: archiveName,
      archiveFormat: "zip",
      sizeBytes: 99_000,
      uncompressedSizeBytes: 240_000,
      sha256: ARCHIVE_SHA,
    },
    releaseImpact: {
      entryPackageVersion: "0.2.11",
      entryReleaseTag: "v0.2.11",
      reviewedBinding: {
        releaseId: 987_654_321,
        releaseTag: "v0.2.11",
        assetId: 42,
        assetName: archiveName,
        assetSizeBytes: 99_000,
        platformTarget: target,
        packageVersion: "0.2.11",
        archiveSha256: ARCHIVE_SHA,
        platformSignatureLocallyVerified: true,
        ...(windowsGeneration === undefined ? {} : { windowsGeneration }),
        ...(sidecarRuntimes.length > 0 ? { sidecarRuntimes } : {}),
      },
    },
    provenance: windowsGeneration === undefined ? {} : { windowsGeneration },
    security: signingEvidence(target),
    ...(sidecarRuntimes.length > 0 ? { sidecarRuntimes } : {}),
    updateEligibility: {
      stableOnly: true,
      rollbackSupported: false,
      eligibleAfterSetupOnly: true,
      requiredPredicates: {
        artifactShaVerified: true,
        manifestReleaseImpactBound: true,
        platformSignatureLocallyVerified: true,
      },
    },
  };
}

function releaseTrustedManifest(
  target: UpdatePortableTarget,
  catalog?: unknown,
  platformSignedSidecars = true,
): {
  readonly manifest: Record<string, unknown>;
  readonly trustedKey: PortableReleaseTrustedKey;
} {
  const unsigned = portableManifest(target);
  if (!platformSignedSidecars) declareUnsignedMacosSidecars(unsigned);
  if (catalog !== undefined) {
    (unsigned.releaseImpact as Record<string, unknown>).catalog = catalog;
    (unsigned.releaseImpact as Record<string, unknown>).entryId = "0.2.11-a";
  }
  const security = unsigned.security as Record<string, unknown>;
  security.verificationPolicy = "release";
  security.verificationStatus = "platform-signature-optional";
  security.verificationReasonCodes = ["platform-signature-optional"];
  security.signatureVerified = false;
  security.notarizationVerified = false;
  security.verificationChecks =
    target === "windows-x64"
      ? { publisherChainVerified: false, timestampVerified: false }
      : {
          developerIdVerified: false,
          notarizationVerified: false,
          stapleVerified: false,
          assessmentVerified: false,
        };
  const binding = (unsigned.releaseImpact as Record<string, Record<string, unknown>>)
    .reviewedBinding;
  if (binding === undefined) throw new Error("portable release-impact binding fixture is missing");
  binding.platformSignatureLocallyVerified = false;
  const predicates = (unsigned.updateEligibility as Record<string, Record<string, unknown>>)
    .requiredPredicates;
  if (predicates === undefined) {
    throw new Error("portable update-eligibility predicates fixture is missing");
  }
  predicates.platformSignatureLocallyVerified = false;
  predicates.releaseTrustRequired = true;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  return {
    manifest: createPortableReleaseTrust(unsigned, {
      expiresAt: "2027-03-09T08:00:00.000Z",
      metadataVersion: 987_654_321,
      privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
      signedAt: "2026-09-10T08:00:00.000Z",
    }),
    trustedKey: { keyId: portableReleaseTrustKeyId(publicKeyPem), publicKeyPem },
  };
}

function declareUnsignedMacosSidecars(manifest: Record<string, unknown>): void {
  const sidecars = [sidecarRuntime("macos-arm64")];
  manifest.sidecarRuntimes = sidecars;
  for (const sidecar of sidecars) {
    Object.assign(sidecar.signing as Record<string, unknown>, {
      verificationPolicy: "evaluation",
      verificationStatus: "evaluation-unqualified",
      verificationReasonCodes: ["evaluation-artifact", "evaluation-unsigned-allowed"],
      signatureVerified: false,
      notarizationVerified: false,
      verificationChecks: {
        developerIdVerified: false,
        notarizationVerified: false,
        stapleVerified: false,
        assessmentVerified: false,
      },
    });
  }
  const impact = manifest.releaseImpact as Record<string, Record<string, unknown>>;
  Object.assign(impact.reviewedBinding ?? {}, { sidecarRuntimes: sidecars });
}

const ctx: RouteContext = {
  correlationId: undefined,
  req: {} as IncomingMessage,
  res: {} as RouteContext["res"],
  params: {},
  url: new URL("http://127.0.0.1/api/update/preflight"),
};

describe("update preflight service", () => {
  it("reports current with GitHub release notes when npm latest matches the running version", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.9" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.9",
          name: "Keiko 0.2.9",
          html_url: "https://github.com/oscharko-dev/keiko/releases/tag/v0.2.9",
          published_at: "2026-06-29T12:00:00.000Z",
          body: [
            "## Keiko 0.2.9 Release Notes",
            "### High · Improvements",
            "- Current release note",
            "### Normal · Fixes",
            "- Another current note",
            "<details>",
            "<summary>Technical release metadata</summary>",
            "- Package: `@oscharko-dev/keiko@0.2.9`",
            "- Generated by: `npm run release:publish`",
            "</details>",
          ].join("\n"),
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("current");
    expect(report.updateAvailable).toBe(false);
    expect(report.targetVersion).toBe("0.2.9");
    expect(report.releaseMetadataStatus).toBe("live");
    expect(report.release).toMatchObject({
      source: "github-release",
      tag: "v0.2.9",
      title: "Keiko 0.2.9",
      summary: "Current release note",
    });
    expect(report.release?.noteSections).toEqual([
      { title: "High · Improvements", bullets: ["Current release note"] },
      { title: "Normal · Fixes", bullets: ["Another current note"] },
    ]);
    expect(report.patchNotes).toMatchObject({
      collapsed: true,
      summary: "Current release note",
      bullets: ["Another current note"],
      sections: [
        { title: "High · Improvements", bullets: ["Current release note"] },
        { title: "Normal · Fixes", bullets: ["Another current note"] },
      ],
    });
    expect(report.patchNotes?.bullets).not.toContain("Current release note");
    expect(report.patchNotes?.bullets).not.toContain("Generated by: `npm run release:publish`");
    deps.store.close();
  });

  it("requests only the dist-tags document so the package metadata never trips the response cap", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.9" }));
    const deps = depsWith(fetchMock);

    await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    const firstCall = fetchMock.mock.calls[0];
    expect(firstCall?.[0]).toBe(
      "https://registry.npmjs.org/-/package/%40oscharko-dev%2Fkeiko/dist-tags",
    );
    expect(firstCall?.[1]?.headers).toEqual(
      expect.objectContaining({ Accept: "application/json" }),
    );
    deps.store.close();
  });

  it.each([
    { path: "team", manual: true },
    { path: "other", manual: false },
  ])(
    "checks updates but requires a manual install only for matching $path credentials",
    async ({ path, manual }) => {
      const dir = mkdtempSync(join(tmpdir(), "keiko-update-auth-"));
      const env = {
        NPM_CONFIG_GLOBALCONFIG: join(dir, "global"),
        NPM_CONFIG_USERCONFIG: join(dir, "user"),
        NPM_TOKEN: ["gateway", "fixture", "0123456789"].join("-"),
      };
      const events: ServerLogEvent[] = [];
      const authorized: boolean[] = [];
      const deps = depsWith(
        (input, init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (requestUrl(input).startsWith("https://registry.example.test/team/packages/")) {
            authorized.push(auth === `Bearer ${env.NPM_TOKEN}`);
            return Promise.resolve(jsonResponse({ latest: "0.2.11" }));
          }
          authorized.push(auth !== null);
          return Promise.resolve(textResponse("unavailable", 503));
        },
        { env, activityLog: { write: (event): void => void events.push(event) } },
      );
      try {
        writeFileSync(
          env.NPM_CONFIG_GLOBALCONFIG,
          `//registry.example.test/${path}/:_authToken=\${NPM_TOKEN}`,
        );
        writeFileSync(
          env.NPM_CONFIG_USERCONFIG,
          "@oscharko-dev:registry=https://registry.example.test/team/packages/",
        );
        const report = await runUpdatePreflight(deps, {
          currentVersion: "0.2.10",
          bundledCatalog: baseCatalog(),
          installMode: npmUpdateMode,
          candidateAuthority: createUpdateCandidateAuthority(),
        });
        expect(authorized).toEqual([manual, false]);
        expect(report.updateAvailable).toBe(true);
        expect(report.manualUpdateRequired).toBe(manual);
        expect(report.oneClickEligible).toBe(!manual);
        expect(report.candidate !== undefined).toBe(!manual);
        if (manual) expect(report.blockers[0]?.message).toContain("terminal");
        expect(JSON.stringify({ events, report })).not.toContain(env.NPM_TOKEN);
      } finally {
        deps.store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("finds a newer release while the package metadata exceeds the old 256 KB cap (#3904)", async () => {
    // The abbreviated packument of @oscharko-dev/keiko was 291,245 bytes at 1.3.2; read whole, it
    // tripped the cap and every check reported an unreachable registry.
    const versions = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [
        `0.0.${String(index)}`,
        { name: "@oscharko-dev/keiko", dist: { tarball: "x".repeat(700) } },
      ]),
    );
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/dist-tags")) return Promise.resolve(jsonResponse({ latest: "0.2.11" }));
      if (url.startsWith("https://registry.npmjs.org/")) {
        return Promise.resolve(jsonResponse({ "dist-tags": { latest: "0.2.11" }, versions }));
      }
      return Promise.resolve(textResponse("unavailable", 503));
    });
    const deps = depsWith(fetchMock);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
    });

    expect(report.registryStatus).toBe("ok");
    expect(report.updateAvailable).toBe(true);
    expect(report.targetVersion).toBe("0.2.11");
    deps.store.close();
  });

  it.each([
    [
      "an oversized document",
      (): Response => textResponse("x".repeat(20_000)),
      "unavailable",
      "size-exceeded",
    ],
    ["invalid JSON", (): Response => textResponse("{"), "malformed", "json-invalid"],
    [
      "a non-version latest tag",
      (): Response => jsonResponse({ latest: "not-a-version" }),
      "malformed",
      "malformed-version",
    ],
    ["an HTTP error", (): Response => textResponse("gone", 404), "unavailable", "http-status"],
  ] as const)(
    "names %s as the registry failure on the Activity Log",
    async (_label, response, status, failure) => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response());
      const events: ServerLogEvent[] = [];
      const deps = depsWith(fetchMock, {
        activityLog: { write: (event): void => void events.push(event) },
      });

      const report = await runUpdatePreflight(
        deps,
        { currentVersion: "0.2.10", bundledCatalog: baseCatalog() },
        "registry-check-0001",
      );

      expect(report.registryStatus).toBe(status);
      const line = events.find((event) => event.op === "update.registry.checked");
      expect(line).toMatchObject({ level: "warn", correlationId: "registry-check-0001" });
      expect(line?.extra).toMatchObject({ status, failure, updateAvailable: false });
      deps.store.close();
    },
  );

  it("records a usable registry check at info with the update decision", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(textResponse("unavailable", 503));
    const events: ServerLogEvent[] = [];
    const deps = depsWith(fetchMock, {
      activityLog: { write: (event): void => void events.push(event) },
    });

    await runUpdatePreflight(
      deps,
      { currentVersion: "0.2.10", bundledCatalog: baseCatalog() },
      "registry-check-0002",
    );

    const line = events.find((event) => event.op === "update.registry.checked");
    expect(line).toMatchObject({ level: "info", correlationId: "registry-check-0002" });
    expect(line?.extra).toMatchObject({ status: "ok", updateAvailable: false });
    expect(line?.extra).not.toHaveProperty("failure");
    deps.store.close();
  });

  it("keeps the current status when current release notes are unavailable", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.9" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("current");
    expect(report.updateAvailable).toBe(false);
    expect(report.releaseMetadataStatus).toBe("unavailable");
    expect(report.patchNotes).toBeUndefined();
    expect(report.warnings).toEqual(["Current release notes are unavailable."]);
    deps.store.close();
  });

  it("keeps the running version as target when it is ahead of the registry latest", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.12" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.13",
          name: "Keiko 0.2.13",
          html_url: "https://github.com/oscharko-dev/keiko/releases/tag/v0.2.13",
          published_at: "2026-07-05T12:00:00.000Z",
          body: "- Current development release note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.13",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("current");
    expect(report.updateAvailable).toBe(false);
    expect(report.targetVersion).toBe("0.2.13");
    expect(report.releaseMetadataStatus).toBe("live");
    expect(report.release?.tag).toBe("v0.2.13");
    expect(report.patchNotes?.summary).toBe("Current development release note");
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/oscharko-dev/keiko/releases/tags/v0.2.13",
      expect.anything(),
    );
    deps.store.close();
  });

  it("returns live GitHub release metadata when an update is available", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.11",
          name: "Keiko 0.2.11",
          html_url: "https://github.com/oscharko-dev/keiko/releases/tag/v0.2.11",
          published_at: "2026-06-30T12:00:00.000Z",
          body: "- Public release note\n- Another note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("update-available");
    expect(report.targetVersion).toBe("0.2.11");
    expect(report.releaseMetadataStatus).toBe("live");
    expect(report.release).toMatchObject({
      source: "github-release",
      tag: "v0.2.11",
      title: "Keiko 0.2.11",
      summary: "Public release note",
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/oscharko-dev/keiko/releases/tags/v0.2.11",
      expect.anything(),
    );
    const secondRequest = vi.mocked(fetchImpl).mock.calls[1]?.[1];
    expect(secondRequest?.headers).toMatchObject({
      Accept: "application/vnd.github+json",
      "User-Agent": "Keiko",
    });
    deps.store.close();
  });

  it.each([undefined, "https://mirror.example"])(
    "checks portable metadata and evidence via %s without npm",
    async (mirror) => {
      const target: UpdatePortableTarget = "macos-arm64";
      const fetchImpl = vi.fn<typeof fetch>((input) => {
        const url = requestUrl(input);
        if (url.endsWith("/releases/latest"))
          return Promise.resolve(jsonResponse(portableRelease(target)));
        if (url.endsWith(`${target}-portable-manifest.json`)) {
          return Promise.resolve(textResponse(JSON.stringify(portableManifest(target))));
        }
        if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
          return Promise.resolve(
            textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      });
      const deps = depsWith(fetchImpl, { env: { KEIKO_PORTABLE_RELEASE_MIRROR: mirror } });

      const report = await runUpdatePreflight(deps, {
        currentVersion: "0.2.10",
        bundledCatalog: baseCatalog(),
        installMode: () => portableMode(target),
      });

      expect(report.status).toBe("update-available");
      expect(report.registryStatus).toBe("not-used");
      expect(report.installabilitySource).toBe("github-release-asset");
      expect(report.targetVersion).toBe("0.2.11");
      expect(report.portableAsset).toMatchObject({
        source: "github-release-asset",
        target,
        status: "eligible",
        asset: {
          assetId: 42,
          releaseId: 987_654_321,
          sha256: ARCHIVE_SHA,
          checksumVerified: true,
        },
      });
      expect(report.oneClickEligible).toBe(true);
      expect(fetchImpl.mock.calls.map((call) => requestUrl(call[0]))).toEqual([
        `${mirror ?? "https://api.github.com"}/repos/oscharko-dev/keiko/releases/latest`,
        `${mirror ?? "https://github.com"}/oscharko-dev/Keiko/releases/download/v0.2.11/${target}-portable-manifest.json`,
        `${mirror ?? "https://github.com"}/oscharko-dev/Keiko/releases/download/v0.2.11/${target}-SHA256SUMS.txt`,
      ]);
      deps.store.close();
    },
  );

  it.each([true, false])(
    "allows release-trusted updates with platform-signed sidecars=%s",
    async (platformSignedSidecars) => {
      const target: UpdatePortableTarget = "macos-arm64";
      const trusted = releaseTrustedManifest(target, undefined, platformSignedSidecars);
      const events: {
        readonly op: string;
        readonly extra?: Readonly<Record<string, unknown>> | undefined;
      }[] = [];
      const fetchImpl = vi.fn<typeof fetch>((input) => {
        const url = requestUrl(input);
        if (url.endsWith("/releases/latest")) {
          return Promise.resolve(jsonResponse(portableRelease(target)));
        }
        if (url.endsWith(`${target}-portable-manifest.json`)) {
          return Promise.resolve(textResponse(JSON.stringify(trusted.manifest)));
        }
        if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
          return Promise.resolve(
            textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      });
      const deps = depsWith(fetchImpl, {
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
        updatePortableReleaseNow: () => Date.parse("2026-09-11T08:00:00.000Z"),
        updatePortableReleaseTrustedKeys: [trusted.trustedKey],
      });

      const report = await runUpdatePreflight(deps, {
        currentVersion: "0.2.10",
        bundledCatalog: baseCatalog(),
        installMode: () => portableMode(target),
      });

      expect(report.oneClickEligible).toBe(true);
      expect(report.portableAsset?.status).toBe("eligible");
      expect(events).toContainEqual(
        expect.objectContaining({
          op: "update.release-trust.verify",
          extra: {
            keyId: trusted.trustedKey.keyId,
            metadataVersion: 987_654_321,
            status: "succeeded",
            target,
            completeness: "complete",
            loss: "none",
          },
        }),
      );
      deps.store.close();
    },
  );

  it.each([false, true])(
    "resolves future impact only from authenticated metadata (tampered: %s)",
    async (tampered) => {
      const target: UpdatePortableTarget = "macos-arm64";
      const trusted = releaseTrustedManifest(target, {
        schemaVersion: 1,
        entries: baseCatalog().entries.filter(({ packageVersion }) =>
          isStableVersionString(packageVersion),
        ),
      });
      if (tampered) {
        (trusted.manifest.releaseImpact as Record<string, unknown>).catalog = {
          schemaVersion: 1,
          entries: [],
        };
      }
      const fetchImpl = vi.fn<typeof fetch>((input) => {
        const url = requestUrl(input);
        if (url.endsWith("/releases/latest"))
          return Promise.resolve(jsonResponse(portableRelease(target)));
        if (url.endsWith("-portable-manifest.json"))
          return Promise.resolve(jsonResponse(trusted.manifest));
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      });
      const events: ServerLogEvent[] = [];
      const deps = depsWith(fetchImpl, {
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
        updatePortableReleaseNow: () => Date.parse("2026-09-11T08:00:00.000Z"),
        updatePortableReleaseTrustedKeys: [trusted.trustedKey],
      });
      try {
        const report = await runUpdatePreflight(deps, {
          currentVersion: "0.2.10",
          bundledCatalog: { schemaVersion: 1, entries: [] },
          installMode: () => portableMode(target),
        });
        expect(report.oneClickEligible).toBe(!tampered);
        if (!tampered) {
          expect(report.impact?.entries).toHaveLength(1);
          const verified = events.find(({ op }) => op === "update.release-trust.verify");
          expect(verified?.extra?.catalogEntryCount).toBe(2);
          expect(verified?.extra?.status).toBe("succeeded");
          expect(JSON.stringify(events)).not.toContain("Catalog summary");
        } else
          expect(report.blockers.map(({ code }) => code)).toContain("portable-signing-unverified");
      } finally {
        deps.store.close();
      }
    },
  );

  it("logs a body-free security event when a portable asset redirect is refused", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const events: {
      readonly op: string;
      readonly extra?: Readonly<Record<string, unknown>> | undefined;
    }[] = [];
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest")) {
        return Promise.resolve(jsonResponse(portableRelease(target)));
      }
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://updates.example.invalid/portable-manifest.json" },
        }),
      );
    });
    const deps = depsWith(fetchImpl, {
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    });

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-manifest-malformed" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        category: "security",
        correlationId: UNKNOWN_CORRELATION_ID,
        errorKind: "unsafe-target",
        level: "warn",
        op: "update.portable-asset.redirect-refused",
        extra: {
          assetKind: "manifest",
          reason: "unsafe-target",
          target,
          completeness: "complete",
          loss: "none",
        },
      }),
    );
    deps.store.close();
  });

  it("logs a body-free deadline reason when portable manifest fetches time out", async () => {
    vi.useFakeTimers();
    const target: UpdatePortableTarget = "macos-arm64";
    const events: {
      readonly op: string;
      readonly extra?: Readonly<Record<string, unknown>> | undefined;
    }[] = [];
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      if (requestUrl(input).endsWith("/releases/latest")) {
        return Promise.resolve(jsonResponse(portableRelease(target)));
      }
      return Promise.reject(new DOMException("sensitive timeout detail", "TimeoutError"));
    });
    const deps = depsWith(fetchImpl, {
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    });

    try {
      const pending = runUpdatePreflight(
        deps,
        {
          currentVersion: "0.2.10",
          bundledCatalog: baseCatalog(),
          installMode: () => portableMode(target),
        },
        "request-portable-timeout-0001",
      );
      await vi.runAllTimersAsync();
      const report = await pending;

      expect(report).toMatchObject({
        releaseSource: "github",
        packageSourceCause: "unreachable",
        releaseMetadataStatus: "unavailable",
        oneClickEligible: false,
      });
      expect(report.blockers).toContainEqual(
        expect.objectContaining({ code: "portable-release-unavailable" }),
      );
      expect(JSON.stringify(report)).not.toContain("sensitive timeout detail");
      expect(events).toContainEqual(
        expect.objectContaining({
          category: "diagnostic",
          correlationId: "request-portable-timeout-0001",
          errorKind: "timeout",
          level: "warn",
          op: "update.portable-fetch.failed",
          extra: {
            assetKind: "manifest",
            reason: "deadline-exceeded",
            target,
            completeness: "complete",
            loss: "none",
          },
        }),
      );
      expect(JSON.stringify(events)).not.toContain("sensitive timeout detail");
    } finally {
      vi.useRealTimers();
      deps.store.close();
    }
  });

  it("reports redacted sidecar summaries for sidecar-bearing portable assets", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const sidecar = sidecarRuntime(target);
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(portableManifest(target, [sidecar]))));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.oneClickEligible).toBe(true);
    expect(report.portableAsset?.asset?.sidecarRuntimes?.[0]).toMatchObject({
      name: "opencode-compatible",
      upstreamVersion: PINNED_OPENCODE.version,
      platformTarget: target,
      payloadSha256: "f".repeat(64),
      payloadSha256Prefix: "f".repeat(12),
      status: "verified",
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("runtime/sidecars");
    expect(serialized).not.toContain("opencode.cmd");
    deps.store.close();
  });

  it("blocks portable one-click readiness when release-impact requires a missing sidecar", async () => {
    const target: UpdatePortableTarget = "macos-x64";
    const manifest = portableManifest(target);
    const releaseImpact = manifest.releaseImpact as Record<string, unknown>;
    releaseImpact.reviewedBinding = {
      ...(releaseImpact.reviewedBinding as Record<string, unknown>),
      sidecarRuntimes: [sidecarRuntime(target)],
    };
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(manifest)));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.oneClickEligible).toBe(false);
    expect(report.portableAsset).toMatchObject({ target, status: "malformed" });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-sidecar-verification-failed" }),
    );
    deps.store.close();
  });

  it.each([
    [
      "platform mismatch",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          sidecar.platformTarget = "windows-x64";
        }),
    ],
    [
      "missing license evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          delete sidecar.licenseEvidence;
        }),
    ],
    [
      "missing SBOM evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          delete sidecar.sbomEvidence;
        }),
    ],
    [
      "unverified signing evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          sidecar.signing = {
            ...(sidecar.signing as Record<string, unknown>),
            verificationStatus: "verification-failed",
          };
        }),
    ],
    [
      "missing signing evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          delete sidecar.signing;
        }),
    ],
    [
      "missing shipped executable evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          delete (sidecar.signing as Record<string, unknown>).shippedExecutableTreeSha256;
        }),
    ],
    [
      "malformed shipped executable evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          (sidecar.signing as Record<string, unknown>).shippedExecutableSha256 = "A".repeat(64);
        }),
    ],
    [
      "unexpected signing evidence",
      (target: UpdatePortableTarget): Record<string, unknown> =>
        sidecarRuntimeWith(target, (sidecar) => {
          (sidecar.signing as Record<string, unknown>).nativeProof = true;
        }),
    ],
  ])("blocks portable one-click readiness for sidecar %s", async (_label, makeSidecar) => {
    const target: UpdatePortableTarget = "macos-arm64";
    const sidecar = makeSidecar(target);
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(portableManifest(target, [sidecar]))));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.oneClickEligible).toBe(false);
    expect(report.portableAsset).toMatchObject({ target, status: "malformed" });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-sidecar-verification-failed" }),
    );
    deps.store.close();
  });

  it("blocks portable one-click readiness when artifact signing evidence is unverified", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const manifest = portableManifest(target);
    const security = manifest.security as Record<string, unknown>;
    security.verificationStatus = "verification-failed";
    security.signatureVerified = false;
    security.notarizationVerified = false;
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(manifest)));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const events: ServerLogEvent[] = [];
    const deps = depsWith(fetchImpl, {
      activityLog: { write: (event): void => void events.push(event) },
    });

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.oneClickEligible).toBe(false);
    expect(report.portableAsset).toMatchObject({ target, status: "malformed" });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({
        code: "portable-signing-unverified",
        message:
          "The portable update has neither valid Keiko release trust nor optional native signing evidence.",
      }),
    );
    const releaseTrustEvent = events.find(({ op }) => op === "update.release-trust.verify");
    expect(releaseTrustEvent).toMatchObject({
      level: "warn",
      errorKind: "validation-failed",
    });
    expect(releaseTrustEvent?.extra).toMatchObject({
      status: "failed",
      target,
      reason: "metadata-malformed",
    });
    deps.store.close();
  });

  it("blocks portable one-click readiness when the matching asset set is incomplete", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const release = portableRelease(target);
    const assets = release.assets as readonly Record<string, unknown>[];
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest")) {
        return Promise.resolve(
          jsonResponse({
            ...release,
            assets: assets.filter(
              (asset) => asset.name !== UPDATE_PORTABLE_TARGET_ASSET_NAMES[target],
            ),
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.updateAvailable).toBe(true);
    expect(report.registryStatus).toBe("not-used");
    expect(report.oneClickEligible).toBe(false);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.portableAsset).toMatchObject({ target, status: "missing" });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-asset-missing" }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    deps.store.close();
  });

  it("blocks portable one-click readiness when release-impact metadata is missing", async () => {
    const target: UpdatePortableTarget = "macos-x64";
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(portableManifest(target))));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: { schemaVersion: 1, entries: baseCatalog().entries.slice(0, 1) },
      installMode: () => portableMode(target),
    });

    expect(report.updateAvailable).toBe(true);
    expect(report.portableAsset?.status).toBe("eligible");
    expect(report.impact).toBeUndefined();
    expect(report.oneClickEligible).toBe(false);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "release-impact-missing" }),
    );
    deps.store.close();
  });

  it("blocks portable one-click readiness when manifest binding is malformed", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const manifest = portableManifest(target);
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(
          textResponse(
            JSON.stringify({
              ...manifest,
              releaseImpact: {
                ...(manifest.releaseImpact as Record<string, unknown>),
                reviewedBinding: {
                  archiveSha256: "b".repeat(64),
                },
              },
            }),
          ),
        );
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.updateAvailable).toBe(true);
    expect(report.registryStatus).toBe("not-used");
    expect(report.portableAsset).toMatchObject({ target, status: "malformed" });
    expect(report.oneClickEligible).toBe(false);
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-manifest-malformed" }),
    );
    deps.store.close();
  });

  it("rejects a Windows manifest whose provenance generation is rebound", async () => {
    const target: UpdatePortableTarget = "windows-x64";
    const manifest = portableManifest(target);
    const provenance = manifest.provenance as Record<string, unknown>;
    const generation = provenance.windowsGeneration as Record<string, unknown>;
    provenance.windowsGeneration = { ...generation, launcherSha256: "c".repeat(64) };
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest")) {
        return Promise.resolve(jsonResponse(portableRelease(target)));
      }
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(manifest)));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${ARCHIVE_SHA}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.portableAsset).toMatchObject({ target, status: "malformed" });
    expect(report.oneClickEligible).toBe(false);
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-manifest-malformed" }),
    );
    expect(fetchImpl).toHaveBeenCalled();
    deps.store.close();
  });

  it("blocks portable one-click readiness when checksum binding does not match", async () => {
    const target: UpdatePortableTarget = "windows-x64";
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest"))
        return Promise.resolve(jsonResponse(portableRelease(target)));
      if (url.endsWith(`${target}-portable-manifest.json`)) {
        return Promise.resolve(textResponse(JSON.stringify(portableManifest(target))));
      }
      if (url.endsWith(`${target}-SHA256SUMS.txt`)) {
        return Promise.resolve(
          textResponse(`${"b".repeat(64)}  ${UPDATE_PORTABLE_TARGET_ASSET_NAMES[target]}\n`),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.updateAvailable).toBe(true);
    expect(report.registryStatus).toBe("not-used");
    expect(report.portableAsset).toMatchObject({ target, status: "malformed" });
    expect(report.oneClickEligible).toBe(false);
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-checksum-mismatch" }),
    );
    deps.store.close();
  });

  it("fails closed on prerelease portable GitHub metadata without consulting npm", async () => {
    const target: UpdatePortableTarget = "windows-x64";
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith("/releases/latest")) {
        return Promise.resolve(
          jsonResponse({
            ...portableRelease(target),
            tag_name: "v0.2.12-beta.1",
            prerelease: true,
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableMode(target),
    });

    expect(report.status).toBe("degraded");
    expect(report.registryStatus).toBe("not-used");
    expect(report.releaseMetadataStatus).toBe("malformed");
    expect(report.updateAvailable).toBe(false);
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-release-malformed" }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    deps.store.close();
  });

  it("does not fall back to npm preflight for portable bootstrap folders", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableBootstrapMode(target),
    });

    expect(report.status).toBe("degraded");
    expect(report.registryStatus).toBe("not-used");
    expect(report.portableAsset).toMatchObject({ target, status: "install-mode-ineligible" });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-install-mode-ineligible" }),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    deps.store.close();
  });

  it("retains managed Windows update refusal with a distinct payload-capability blocker (#4400)", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = depsWith(fetchImpl);
    const mode: UpdateInstallMode = {
      ...portableBootstrapMode("windows-x64"),
      installKind: "portable-managed",
      reason: "portable-update-unavailable",
      manualInstructions:
        "This Windows package cannot update itself. Review the Windows release instructions before updating.",
      recommendedAction: "manual-download",
      portable: { status: "managed", target: "windows-x64", updateEligible: false },
    };
    const report = await runUpdatePreflight(deps, {
      currentVersion: "1.5.0",
      bundledCatalog: baseCatalog(),
      installMode: () => mode,
    });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-update-unavailable" }),
    );
    expect(report.blockers).not.toContainEqual(
      expect.objectContaining({ code: "portable-install-mode-ineligible" }),
    );
    expect(report.oneClickEligible).toBe(false);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.candidate).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    deps.store.close();
  });

  it("uses a distinct blocker for organization-managed portable installs", async () => {
    const target: UpdatePortableTarget = "macos-arm64";
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: baseCatalog(),
      installMode: () => portableItManagedMode(target),
    });

    expect(report.status).toBe("degraded");
    expect(report.registryStatus).toBe("not-used");
    expect(report.portableAsset).toMatchObject({ target, status: "install-mode-ineligible" });
    expect(report.blockers).toContainEqual(
      expect.objectContaining({ code: "portable-install-managed-externally" }),
    );
    expect(report.blockers).not.toContainEqual(
      expect.objectContaining({ code: "portable-install-mode-ineligible" }),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    deps.store.close();
  });

  // The npm folder package (ADR-0121 D9): npm installed Keiko into the folder's node_modules, and
  // its launcher declares the installation managed outside the app.
  function npmFolderCliPath(): { readonly cliPath: string; readonly cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), "keiko-npm-folder-"));
    const packageRoot = join(root, "Keiko", "node_modules", "@oscharko-dev", "keiko");
    mkdirSync(join(packageRoot, "dist", "cli"), { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.5.3" }),
    );
    const cliPath = join(packageRoot, "dist", "cli", "index.js");
    writeFileSync(cliPath, "");
    return {
      cliPath,
      cleanup: (): void => {
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it("asks no publisher for a Keiko the npm folder package installed (PR #4464)", async () => {
    // Review finding on PR #4464 (P1): without a portable manifest the declaration was never read,
    // so the folder's local npm install queried the public registry and GitHub.
    const folder = npmFolderCliPath();
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = depsWith(fetchImpl, {
      env: {
        KEIKO_CLI_BIN_PATH: folder.cliPath,
        KEIKO_PORTABLE_MANAGEMENT: "organization-managed",
      },
    });

    try {
      const report = await runUpdatePreflight(deps, {
        currentVersion: "1.5.3",
        bundledCatalog: baseCatalog(),
      });

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(report.status).toBe("degraded");
      expect(report.registryStatus).toBe("not-used");
      expect(report.releaseMetadataStatus).toBe("not-needed");
      expect(report.portableAsset).toBeUndefined();
      expect(report.blockers).toContainEqual(
        expect.objectContaining({ code: "portable-install-managed-externally" }),
      );
      expect(report.oneClickEligible).toBe(false);
    } finally {
      deps.store.close();
      folder.cleanup();
    }
  });

  it.each(["machine-managed", "Organization-Managed", "managed"])(
    "asks no publisher for the npm folder layout declared %s (PR #4464)",
    async (declared) => {
      // machine-managed is an outside management like organization-managed; a value Keiko cannot
      // read fails closed to the organization-managed result instead of querying a publisher.
      const folder = npmFolderCliPath();
      const fetchImpl = vi.fn<typeof fetch>();
      const deps = depsWith(fetchImpl, {
        env: { KEIKO_CLI_BIN_PATH: folder.cliPath, KEIKO_PORTABLE_MANAGEMENT: declared },
      });

      try {
        const report = await runUpdatePreflight(deps, {
          currentVersion: "1.5.3",
          bundledCatalog: baseCatalog(),
        });

        expect(fetchImpl).not.toHaveBeenCalled();
        expect(report.registryStatus).toBe("not-used");
        expect(report.blockers).toContainEqual(
          expect.objectContaining({ code: "portable-install-managed-externally" }),
        );
        expect(report.oneClickEligible).toBe(false);
      } finally {
        deps.store.close();
        folder.cleanup();
      }
    },
  );

  it("still asks the registry about the npm folder layout declared user-local (PR #4464)", async () => {
    const folder = npmFolderCliPath();
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("offline")));
    const deps = depsWith(fetchImpl, {
      env: { KEIKO_CLI_BIN_PATH: folder.cliPath, KEIKO_PORTABLE_MANAGEMENT: "user-local" },
    });

    try {
      const report = await runUpdatePreflight(deps, {
        currentVersion: "1.5.3",
        bundledCatalog: baseCatalog(),
      });
      expect(fetchImpl.mock.calls.map((call) => requestUrl(call[0]))).toContain(
        "https://registry.npmjs.org/-/package/%40oscharko-dev%2Fkeiko/dist-tags",
      );
      expect(report.blockers).not.toContainEqual(
        expect.objectContaining({ code: "portable-install-managed-externally" }),
      );
    } finally {
      deps.store.close();
      folder.cleanup();
    }
  });

  it("still asks the registry about the same layout without an outside management", async () => {
    const folder = npmFolderCliPath();
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("offline")));
    const deps = depsWith(fetchImpl, { env: { KEIKO_CLI_BIN_PATH: folder.cliPath } });

    try {
      await runUpdatePreflight(deps, { currentVersion: "1.5.3", bundledCatalog: baseCatalog() });
      expect(fetchImpl).toHaveBeenCalled();
    } finally {
      deps.store.close();
      folder.cleanup();
    }
  });

  it("fails quietly with a degraded report when the registry times out", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError")) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("degraded");
    expect(report.registryStatus).toBe("unavailable");
    expect(report.targetVersion).toBeUndefined();
    expect(report.releaseMetadataStatus).toBe("not-needed");
    deps.store.close();
  });

  it("falls back to the bundled catalog when GitHub is unavailable", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(new Response("nope", { status: 503 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.releaseMetadataStatus).toBe("fallback");
    expect(report.release).toMatchObject({
      source: "bundled-catalog",
      tag: "v0.2.11",
      summary: "Catalog summary for 0.2.11",
    });
    expect(report.severity).toBe("normal");
    expect(report.oneClickEligible).toBe(true);
    expect(report.userActionRequired).toBe(true);
    expect(report.manualUpdateRequired).toBe(false);
    expect(report.affectedStateStores).toEqual(["workspace"]);
    expect(report.blockers).toEqual([]);
    expect(report.patchNotes).toMatchObject({
      collapsed: true,
      summary: "Catalog summary for 0.2.11",
    });
    expect(report.warnings).toContain(
      "GitHub release metadata is unavailable; bundled release impact will be used.",
    );
    deps.store.close();
  });

  it("treats malformed GitHub metadata as fallback-able metadata", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(jsonResponse({ tag_name: "v0.2.10", body: 42 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.releaseMetadataStatus).toBe("fallback");
    expect(report.release?.source).toBe("bundled-catalog");
    expect(report.warnings).toContain(
      "GitHub release metadata was malformed; bundled release impact will be used.",
    );
    deps.store.close();
  });

  it("builds the release summary from the bundled catalog when GitHub is unavailable", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.release).toEqual({
      source: "bundled-catalog",
      tag: "v0.2.10",
      title: "Keiko 0.2.10",
      summary: "Catalog summary for 0.2.10",
      notes: ["Shared bullet", "Workspace reliability improvement"],
    });
    deps.store.close();
  });

  it("aggregates same-version bundled notes when GitHub fallback is forced", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(new Response("missing", { status: 503 })) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const followUpEntry = {
      id: "0.2.11-b",
      packageName: "@oscharko-dev/keiko",
      packageVersion: "0.2.11",
      distTag: "latest",
      registry: "https://registry.npmjs.org/",
      releaseTag: "v0.2.11",
      releaseNoteCategory: "update-notes",
      releaseNotePriority: "normal",
      userVisibleChange: "observable",
      userVisibleSummary: "Catalog follow-up summary for 0.2.11",
      affectedStateStores: ["workspace"],
      stateImpact: [
        {
          store: "workspace",
          description: "Restart once to load the new workspace schema.",
          remediation: "restart-required",
          userActionRequired: true,
        },
      ],
      userActionRequired: false,
      remediation: "no-action-required",
      supportedFrom: ["0.2.0"],
      releaseNoteBullets: ["Shared bullet", "Target release follow-up"],
      internalOnly: false,
      observableImpact: true,
      defaultPatchNotes: true,
      oneClickEligible: true,
      publishGates: [
        "version-consistency",
        "publish-manifests",
        "release-impact",
        "package-surface",
        "qi-supply-chain",
      ],
      review: {
        status: "reviewed",
        reviewer: "release-owner",
        reviewedAt: "2026-06-30",
        humanApproved: true,
        approvalReference: APPROVED_RELEASE_REFERENCE,
        rationale: "Reviewed.",
      },
    } satisfies ReleaseImpactEntry;
    const catalog = {
      ...baseCatalog(),
      entries: [...baseCatalog().entries, followUpEntry],
    };

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: catalog,
    });

    expect(report.releaseMetadataStatus).toBe("fallback");
    expect(report.release).toEqual({
      source: "bundled-catalog",
      tag: "v0.2.11",
      title: "Keiko 0.2.11",
      summary: "Catalog follow-up summary for 0.2.11",
      notes: ["Shared bullet", "Structured update preflight metadata", "Target release follow-up"],
    });
    deps.store.close();
  });

  it("blocks one-click readiness when the installed version is outside the reviewed supported path", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.10",
          name: "Keiko 0.2.10",
          body: "- Public release note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const catalog = {
      ...baseCatalog(),
      entries: baseCatalog().entries.map((entry, index) =>
        index === 0 ? { ...entry, supportedFrom: ["0.2.5"] } : entry,
      ),
    };

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.4",
      bundledCatalog: catalog,
    });

    expect(report.status).toBe("update-available");
    expect(report.releaseMetadataStatus).toBe("live");
    expect(report.release?.source).toBe("github-release");
    expect(report.blockers).toEqual([
      expect.objectContaining({
        code: "one-click-ineligible",
        userActionRequired: true,
      }),
    ]);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.oneClickEligible).toBe(false);
    deps.store.close();
  });

  it("uses the highest reviewed supported floor across the whole upgrade chain", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.11",
          name: "Keiko 0.2.11",
          body: "- Public release note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const catalog = {
      ...baseCatalog(),
      entries: baseCatalog().entries.map((entry) =>
        entry.packageVersion === "0.2.10"
          ? { ...entry, supportedFrom: ["0.2.8"] }
          : entry.packageVersion === "0.2.11"
            ? { ...entry, supportedFrom: ["0.2.5"] }
            : entry,
      ),
    };

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.6",
      bundledCatalog: catalog,
    });

    expect(report.impact?.entries.map((entry) => entry.packageVersion)).toEqual([
      "0.2.10",
      "0.2.11",
    ]);
    expect(report.blockers).toHaveLength(1);
    expect(report.blockers[0]?.code).toBe("one-click-ineligible");
    expect(report.blockers[0]?.message).toContain("starts at 0.2.8");
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.oneClickEligible).toBe(false);
    deps.store.close();
  });

  it("deduplicates cumulative impact bullets and state impact across included versions", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.impact?.entries.map((entry) => entry.packageVersion)).toEqual([
      "0.2.10",
      "0.2.11",
    ]);
    expect(report.impact?.releaseNoteBullets).toEqual([
      "Shared bullet",
      "Workspace reliability improvement",
      "Structured update preflight metadata",
    ]);
    expect(report.impact?.stateImpact).toHaveLength(1);
    expect(report.impact?.affectedStateStores).toEqual(["workspace"]);
    expect(report.impact?.remediations).toEqual(["restart-required", "no-action-required"]);
    expect(report.patchNotes?.bullets).toEqual([
      "Shared bullet",
      "Structured update preflight metadata",
      "Workspace reliability improvement",
    ]);
    expect(report.patchNotes?.details).toEqual([
      "0.2.10: Catalog summary for 0.2.10",
      "0.2.11: Catalog summary for 0.2.11",
    ]);
    deps.store.close();
  });

  it("drops malformed bundled catalog entries and fails closed without throwing", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const catalog = {
      schemaVersion: 1,
      entries: [
        {
          id: "0.2.10-malformed",
          packageName: "@oscharko-dev/keiko",
          packageVersion: "0.2.10",
          distTag: "latest",
          registry: "https://registry.npmjs.org/",
          releaseTag: "v0.2.10",
          releaseNoteCategory: "update-notes",
          releaseNotePriority: "normal",
          userVisibleChange: "observable",
          userVisibleSummary: "Malformed entry should be dropped.",
          affectedStateStores: ["workspace"],
          stateImpact: [
            {
              store: "workspace",
              description: "This malformed shape should never be used.",
              remediation: "restart-required",
              userActionRequired: true,
            },
            7,
          ],
          userActionRequired: false,
          remediation: "no-action-required",
          supportedFrom: ["0.2.0"],
          releaseNoteBullets: ["Valid bullet", 7],
          internalOnly: false,
          observableImpact: true,
          defaultPatchNotes: true,
          oneClickEligible: true,
          publishGates: [
            "version-consistency",
            "publish-manifests",
            "release-impact",
            "package-surface",
            "qi-supply-chain",
          ],
          review: {
            status: "reviewed",
            reviewer: "release-owner",
            reviewedAt: "2026-06-30",
            humanApproved: true,
            approvalReference: APPROVED_RELEASE_REFERENCE,
            rationale: "Reviewed.",
          },
        },
      ],
    } as unknown as ReleaseImpactCatalog;

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: catalog,
    });

    expect(report.releaseMetadataStatus).toBe("unavailable");
    expect(report.release).toBeUndefined();
    expect(report.impact).toBeUndefined();
    expect(report.blockers).toEqual([
      expect.objectContaining({
        code: "release-impact-missing",
        userActionRequired: true,
      }),
    ]);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.oneClickEligible).toBe(false);
    deps.store.close();
  });

  it("blocks one-click readiness when reviewed target release-impact metadata is missing", async () => {
    const catalog = baseCatalog();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.11",
          name: "Keiko 0.2.11",
          body: "- Public note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: { schemaVersion: 1, entries: catalog.entries.slice(0, 1) },
    });

    expect(report.updateAvailable).toBe(true);
    expect(report.releaseMetadataStatus).toBe("live");
    expect(report.release?.source).toBe("github-release");
    expect(report.impact).toBeUndefined();
    expect(report.oneClickEligible).toBe(false);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.blockers).toEqual([
      expect.objectContaining({
        code: "release-impact-missing",
        userActionRequired: true,
      }),
    ]);
    deps.store.close();
  });

  it("blocks one-click readiness when runtime metadata only has issue-scoped approval evidence", async () => {
    const catalog = {
      ...baseCatalog(),
      entries: baseCatalog().entries.map((entry) =>
        entry.packageVersion === "0.2.11"
          ? {
              ...entry,
              review: {
                ...entry.review,
                approvalReference: "issue:#1692",
              },
            }
          : entry,
      ),
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.11",
          name: "Keiko 0.2.11",
          body: "- Public note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: catalog,
    });

    expect(report.releaseMetadataStatus).toBe("live");
    expect(report.release?.source).toBe("github-release");
    expect(report.impact).toBeUndefined();
    expect(report.oneClickEligible).toBe(false);
    expect(report.manualUpdateRequired).toBe(true);
    expect(report.blockers).toEqual([
      expect.objectContaining({
        code: "release-impact-missing",
        userActionRequired: true,
      }),
    ]);
    deps.store.close();
  });

  it("keeps one-click readiness for an owner issue-comment approval the publish gate verifies", async () => {
    // 0.3.1 is approved by an owner comment on the release epic, not a pull-request review: the
    // 0.3.0 GitHub release was withdrawn during verification and its tag is immutable, so the
    // republication carries the artifact form scripts/check-release-impact.mjs verifies live
    // against the GitHub API. A runtime that accepted only `github-pr-review:` reported a release
    // the publish gate had approved as missing reviewed metadata and withheld the governed update.
    const catalog = {
      ...baseCatalog(),
      entries: baseCatalog().entries.map((entry) =>
        entry.packageVersion === "0.2.11"
          ? {
              ...entry,
              review: {
                ...entry.review,
                approvalReference: "github-issue-comment:oscharko-dev/Keiko#2802#5230996334",
              },
            }
          : entry,
      ),
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(
        jsonResponse({
          tag_name: "v0.2.11",
          name: "Keiko 0.2.11",
          body: "- Public note",
        }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: catalog,
    });

    expect(report.impact).toBeDefined();
    expect(report.blockers).not.toContainEqual(
      expect.objectContaining({ code: "release-impact-missing" }),
    );
    deps.store.close();
  });

  it("does not let an internal staging record block the operator's update", async () => {
    // A repository-machinery record (the portable runtime staging contract is the real one) is
    // reviewed, internal, and deliberately not one-click eligible — it describes a build lane, not
    // the product being updated. Aggregating its ineligibility into the operator's blockers made
    // every such historical record permanently disable the governed update for anyone below its
    // version. `releaseNoteBullets` already omits these records for the same reason.
    const base = baseCatalog();
    const customerEntry = base.entries.find((entry) => entry.packageVersion === "0.2.11");
    if (customerEntry === undefined) throw new Error("fixture must carry a 0.2.11 entry");
    const catalog: ReleaseImpactCatalog = {
      ...base,
      entries: [
        ...base.entries,
        {
          ...customerEntry,
          id: "0.2.11-internal-staging",
          internalOnly: true,
          observableImpact: false,
          oneClickEligible: false,
          releaseNoteBullets: [],
          // Attributes that would each leak into a different aggregation if the internal record
          // reached it: the severity ceiling, the operator-facing entry list, and the
          // supported-from floor (Codex finding on #3054 — one operator entry set, everywhere).
          releaseNotePriority: "critical",
          userActionRequired: true,
          supportedFrom: ["0.2.11"],
        },
      ],
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(
        jsonResponse({ tag_name: "v0.2.11", name: "Keiko 0.2.11", body: "- Public note" }),
      ) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.10",
      bundledCatalog: catalog,
    });

    expect(report.blockers).not.toContainEqual(
      expect.objectContaining({ code: "one-click-ineligible" }),
    );
    // The internal record must be absent from the WHOLE operator resolution, not merely from
    // blocker generation: no duplicated target entry in the report, no severity escalation, no
    // support floor. Only the one customer-facing 0.2.11 record may speak for the target.
    expect(
      report.impact?.entries.filter((entry) => entry.packageVersion === "0.2.11"),
    ).toHaveLength(1);
    expect(report.severity).not.toBe("critical");
    deps.store.close();
  });

  it("compares semver numerically instead of lexically", () => {
    expect(compareSemver("0.2.9", "0.2.10")).toBeLessThan(0);
    expect(compareSemver("0.2.10", "0.2.10")).toBe(0);
    expect(compareSemver("0.3.1", "0.2.99")).toBeGreaterThan(0);
  });

  it("rejects malformed semver comparisons instead of lexically sorting them", () => {
    expect(() => compareSemver("1.10.0", "not-a-version")).toThrow(TypeError);
  });

  it("treats only well-formed stable versions as stable tags and orders prereleases by SemVer", () => {
    // A malformed release tag once counted as stable and then threw inside the comparison.
    expect(isStableVersionString("garbage")).toBe(false);
    expect(isStableVersionString(undefined)).toBe(false);
    expect(isStableVersionString("1.2.3-rc.1")).toBe(false);
    expect(isStableVersionString("1.2.3")).toBe(true);
    expect(compareSemver("1.2.3-rc.10", "1.2.3-rc.9")).toBeGreaterThan(0);
    expect(compareSemver("1.2.3-rc.1", "1.2.3")).toBeLessThan(0);
  });

  it("surfaces malformed registry metadata as a degraded state", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse({ latest: 7 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("degraded");
    expect(report.registryStatus).toBe("malformed");
    expect(report.releaseMetadataStatus).toBe("not-needed");
    deps.store.close();
  });

  it("ignores prerelease latest tags in v1", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.12-beta.1" })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const report = await runUpdatePreflight(deps, {
      currentVersion: "0.2.11",
      bundledCatalog: baseCatalog(),
    });

    expect(report.status).toBe("current");
    expect(report.updateAvailable).toBe(false);
    expect(report.targetVersion).toBe("0.2.11");
    expect(report.warnings).toContain(
      "The registry latest dist-tag currently points to a prerelease and was ignored.",
    );
    deps.store.close();
  });

  it("caches the startup result per BFF while manual checks always retry", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.11" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const service = createUpdatePreflightService({
      currentVersion: "0.2.9",
      bundledCatalog: baseCatalog(),
    });

    const startupA = await service.getStartupReport(deps);
    const startupB = await service.getStartupReport(deps);
    const manual = await service.runManualCheck(deps);

    expect(startupA.targetVersion).toBe("0.2.10");
    expect(startupB.targetVersion).toBe("0.2.10");
    expect(manual.targetVersion).toBe("0.2.11");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    deps.store.close();
  });

  // A newer npm version is described in its own package (ADR-0099, npm updates). Before, every npm
  // installation refused every update as "release-impact-missing".
  it("reads what a newer npm version changes only when a person asks, and keeps the answer", async () => {
    const fetchImpl = vi.fn((input: Parameters<typeof fetch>[0]) =>
      Promise.resolve(
        requestUrl(input).includes("npm")
          ? jsonResponse({ latest: "0.2.11" })
          : new Response("missing", { status: 404 }),
      ),
    ) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const review = vi.fn(() =>
      Promise.resolve({ status: "reviewed" as const, catalog: baseCatalog() }),
    );
    const service = createUpdatePreflightService({
      currentVersion: "0.2.10",
      bundledCatalog: { schemaVersion: 1, entries: baseCatalog().entries.slice(0, 1) },
      installMode: () => NPM_MODE,
      packageImpact: { known: () => "not-loaded", review },
    });

    const startup = await service.getStartupReport(deps);
    expect(startup.blockers.map(({ code }) => code)).toEqual(["release-impact-not-loaded"]);
    expect(startup).toMatchObject({ updateAvailable: true, oneClickEligible: false });
    expect(startup.impact).toBeUndefined();
    expect(review).not.toHaveBeenCalled();

    const asked = await service.runManualCheck(deps, "asked-correlation");
    expect(review).toHaveBeenCalledWith(NPM_MODE, "0.2.11", "asked-correlation");
    expect(asked.blockers).toEqual([]);
    expect(asked).toMatchObject({ oneClickEligible: true, targetVersion: "0.2.11" });
    // A window opened later shows the same answer without reading it again.
    expect(await service.getStartupReport(deps)).toBe(asked);
    expect(review).toHaveBeenCalledTimes(1);
    deps.store.close();
  });

  it("names why the newer version could not be read and tries again the next time", async () => {
    const fetchImpl = vi.fn((input: Parameters<typeof fetch>[0]) =>
      Promise.resolve(
        requestUrl(input).includes("npm")
          ? jsonResponse({ latest: "0.2.11" })
          : new Response("missing", { status: 404 }),
      ),
    ) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const service = createUpdatePreflightService({
      currentVersion: "0.2.10",
      bundledCatalog: { schemaVersion: 1, entries: [] },
      installMode: () => NPM_MODE,
      packageImpact: {
        known: () => "not-loaded",
        review: () =>
          Promise.resolve({ status: "refused" as const, code: "package-sign-in-required" }),
      },
    });
    await service.getStartupReport(deps);
    const asked = await service.runManualCheck(deps);
    expect(asked.blockers.map(({ code }) => code)).toEqual(["package-sign-in-required"]);
    expect(asked.oneClickEligible).toBe(false);
    const later = await service.getStartupReport(deps);
    expect(later.blockers.map(({ code }) => code)).toEqual(["release-impact-not-loaded"]);
    deps.store.close();
  });

  const NPM_REFUSALS = [
    "package-sign-in-required",
    "package-download-failed",
    "package-checksum-mismatch",
    "package-disk-space-low",
    "package-folder-not-writable",
    "package-manager-unavailable",
    "package-unreadable",
  ] as const;

  it.each(NPM_REFUSALS)(
    "offers the command to run by hand for %s and says why the button is missing",
    async (code) => {
      const { deps, service } = npmService({
        known: () => "not-loaded",
        review: () => Promise.resolve({ status: "refused", code }),
      });
      const report = await service.runManualCheck(deps);
      expect(report).toMatchObject({ updateAvailable: true, oneClickEligible: false });
      expect(report.blockers).toHaveLength(1);
      expect(report.blockers[0]?.code).toBe(code);
      expect(report.blockers[0]?.message.length).toBeGreaterThan(20);
      expect(report.candidate).toBeUndefined();
      deps.store.close();
    },
  );

  function npmService(
    packageImpact: PackageImpactSource,
    patch: Parameters<typeof createUpdatePreflightService>[0] = {},
    latest = (): string | undefined => "0.2.11",
  ): {
    readonly deps: ReturnType<typeof depsWith>;
    readonly service: ReturnType<typeof createUpdatePreflightService>;
  } {
    const fetchImpl = vi.fn((input: Parameters<typeof fetch>[0]) => {
      const version = latest();
      return Promise.resolve(
        requestUrl(input).includes("npm") && version !== undefined
          ? jsonResponse({ latest: version })
          : new Response("missing", { status: 404 }),
      );
    }) as typeof fetch;
    return {
      deps: depsWith(fetchImpl),
      service: createUpdatePreflightService({
        currentVersion: "0.2.10",
        bundledCatalog: { schemaVersion: 1, entries: baseCatalog().entries.slice(0, 1) },
        installMode: () => NPM_MODE,
        packageImpact,
        ...patch,
      }),
    };
  }

  // A later check that finds the disk full is newer truth; one that read nothing is only a gap.
  it.each([
    ["package-disk-space-low", false],
    ["package-folder-not-writable", false],
    ["package-manager-unavailable", false],
    ["package-download-failed", true],
    ["package-sign-in-required", true],
  ] as const)("after %s an earlier offer stands: %s", async (code, stands) => {
    const review = vi
      .fn<PackageImpactSource["review"]>()
      .mockResolvedValueOnce({ status: "reviewed", catalog: baseCatalog() })
      .mockResolvedValue({ status: "refused", code });
    const { deps, service } = npmService({ known: () => "not-loaded", review });
    const offered = await service.runManualCheck(deps);
    const refused = await service.runManualCheck(deps);
    expect(await service.getStartupReport(deps)).toBe(stands ? offered : refused);
    deps.store.close();
  });

  it("replaces an earlier check that read nothing by any later one", async () => {
    const served: { version?: string } = {};
    const { deps, service } = npmService(
      {
        known: () => "not-loaded",
        review: () => Promise.resolve({ status: "refused", code: "package-sign-in-required" }),
      },
      {},
      () => served.version,
    );
    expect((await service.getStartupReport(deps)).registryStatus).toBe("unavailable");
    served.version = "0.2.11";
    const asked = await service.runManualCheck(deps);
    expect(await service.getStartupReport(deps)).toBe(asked);
    deps.store.close();
  });

  const REVIEWED: PackageImpactSource = {
    known: () => ({ status: "reviewed", catalog: baseCatalog() }),
    review: () => Promise.resolve({ status: "reviewed", catalog: baseCatalog() }),
  };

  const hour = 60 * 60_000;

  it("shares one passive check at 24 hours and one after sleeping for three days", async () => {
    let now = 0;
    const review = vi.fn(REVIEWED.review);
    const latest = vi.fn(() => "0.2.11");
    const { deps, service } = npmService(
      { known: () => "not-loaded", review },
      { clock: () => new Date(now) },
      latest,
    );
    const first = await service.getStartupReport(deps);
    const startupCalls = latest.mock.calls.length;
    now += 23 * hour;
    expect(await service.getStartupReport(deps)).toBe(first);
    expect(latest).toHaveBeenCalledTimes(startupCalls);
    now += hour;
    const [left, right] = await Promise.all([
      service.getStartupReport(deps),
      service.getStartupReport(deps),
    ]);
    expect(left).not.toBe(first);
    expect(right).toBe(left);
    expect(latest).toHaveBeenCalledTimes(2 * startupCalls);
    now += 72 * hour;
    const awake = await service.getStartupReport(deps);
    expect(awake).not.toBe(left);
    expect(await service.getStartupReport(deps)).toBe(awake);
    expect(latest).toHaveBeenCalledTimes(3 * startupCalls);
    expect(review).not.toHaveBeenCalled();
    deps.store.close();
  });

  it("hands out the current report while a manual check is still running", async () => {
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const reviewing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const reviewed = { status: "reviewed" as const, catalog: baseCatalog() };
    const { deps, service } = npmService(
      {
        known: () => reviewed,
        review: () =>
          new Promise((resolve) => {
            release = (): void => {
              resolve(reviewed);
            };
            entered();
          }),
      },
      { clock: () => new Date(0) },
    );
    const first = await service.getStartupReport(deps);
    const manual = service.runManualCheck(deps);
    await reviewing;
    await expect(service.getStartupReport(deps)).resolves.toBe(first);
    release();
    await manual;
    deps.store.close();
  });

  it("names a malformed mirror setting in the fetch failure line", async () => {
    const events: ServerLogEvent[] = [];
    const deps = depsWith(vi.fn<typeof fetch>(), {
      env: { KEIKO_PORTABLE_RELEASE_MIRROR: "http://mirror.example" },
      activityLog: { write: (event: ServerLogEvent): void => void events.push(event) },
    });
    await runUpdatePreflight(
      deps,
      {
        currentVersion: "0.2.10",
        bundledCatalog: baseCatalog(),
        installMode: () => portableMode("macos-arm64"),
      },
      "mirror-setting-0001",
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "update.portable-fetch.failed",
        correlationId: "mirror-setting-0001",
        errorKind: "validation-failed",
        extra: expect.objectContaining({
          reason: "mirror-setting-invalid",
          releaseOrigin: "mirror",
        }) as unknown,
      }),
    );
    deps.store.close();
  });

  it("keeps the good report and waits an hour after a failed repeat", async () => {
    let now = 0;
    let version: string | undefined = "0.2.11";
    const latest = vi.fn(() => version);
    const { deps, service } = npmService(REVIEWED, { clock: () => new Date(now) }, latest);
    const events: ServerLogEvent[] = [];
    const logged = {
      ...deps,
      activityLog: { write: (event: ServerLogEvent): void => void events.push(event) },
    };
    const good = await service.getStartupReport(logged);
    now += 24 * hour;
    version = undefined;
    latest.mockClear();
    expect(await service.getStartupReport(logged, "repeat-check-0001")).toBe(good);
    expect(latest).toHaveBeenCalled();
    const line = events.find(
      (event) =>
        event.correlationId === "repeat-check-0001" && event.op === "update.registry.checked",
    );
    expect(line).toMatchObject({ level: "warn" });
    expect(line?.extra).toMatchObject({ status: "unavailable", updateAvailable: false });
    version = "0.2.12";
    now += hour - 1;
    expect(await service.getStartupReport(deps)).toBe(good);
    now += 1;
    expect((await service.getStartupReport(deps)).targetVersion).toBe(version);
    deps.store.close();
  });

  it("retries a failed startup after an hour and dates the next day from manual success", async () => {
    let now = 0;
    const source: { version?: string } = {};
    const { deps, service } = npmService(
      REVIEWED,
      { clock: () => new Date(now) },
      () => source.version,
    );
    const failed = await service.getStartupReport(deps);
    source.version = "0.2.11";
    now += hour - 1;
    expect(await service.getStartupReport(deps)).toBe(failed);
    now += 1;
    expect((await service.getStartupReport(deps)).targetVersion).toBe(source.version);
    now += 23 * hour;
    const asked = await service.runManualCheck(deps);
    now += hour;
    expect(await service.getStartupReport(deps)).toBe(asked);
    now += 23 * hour;
    expect(await service.getStartupReport(deps)).not.toBe(asked);
    deps.store.close();
  });

  // The window is opened again hours after the check; a button that then only fails is no offer.
  it("offers an update that can still be started when the window is opened later", async () => {
    let now = Date.parse("2026-12-22T08:00:00.000Z");
    const candidateAuthority = createUpdateCandidateAuthority({ now: () => now });
    let version: string | undefined = "0.2.11";
    const { deps, service } = npmService(
      REVIEWED,
      { candidateAuthority, clock: () => new Date(now) },
      () => version,
    );
    const asked = await service.runManualCheck(deps, "asked-correlation");
    expect(await service.getStartupReport(deps)).toBe(asked);
    now += 3 * 60 * 60_000;
    const later = await service.getStartupReport(deps, "later-correlation");
    expect(later.candidate?.candidateId).not.toBe(asked.candidate?.candidateId);
    expect(Date.parse(later.candidate?.expiresAt ?? "")).toBeGreaterThan(now);
    expect({ ...later, candidate: undefined }).toEqual({ ...asked, candidate: undefined });
    // The renewed offer is the one that stays.
    expect(await service.getStartupReport(deps)).toBe(later);
    now += 24 * hour;
    version = undefined;
    const [first, second] = await Promise.all([
      service.getStartupReport(deps),
      service.getStartupReport(deps),
    ]);
    expect(Date.parse(first.candidate?.expiresAt ?? "")).toBeGreaterThan(now);
    expect(second).toBe(first);
    expect({ ...first, candidate: undefined }).toEqual({ ...asked, candidate: undefined });
    deps.store.close();
  });

  it("shows the newest successful check, not a later one that could not read anything", async () => {
    let latest: string | undefined = "0.2.11";
    const { deps, service } = npmService(REVIEWED, {}, () => latest);
    const good = await service.runManualCheck(deps);
    latest = undefined;
    expect((await service.runManualCheck(deps)).registryStatus).toBe("unavailable");
    expect(await service.getStartupReport(deps)).toBe(good);
    deps.store.close();
  });

  it("asks nobody for a package when it checks once more before the update starts", async () => {
    const review = vi.fn(REVIEWED.review);
    const { deps, service } = npmService({ known: () => "not-loaded", review });
    const report = await service.runValidationCheck?.(deps);
    expect(review).not.toHaveBeenCalled();
    expect(report?.blockers.map(({ code }) => code)).toEqual(["release-impact-not-loaded"]);
    deps.store.close();
  });

  it("uses a dynamic current version for manual checks after activation", async () => {
    let currentVersion = "0.2.9";
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.10" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);
    const service = createUpdatePreflightService({
      currentVersion: () => currentVersion,
      bundledCatalog: baseCatalog(),
    });

    const startup = await service.getStartupReport(deps);
    currentVersion = "0.2.10";
    const manual = await service.runManualCheck(deps);

    expect(startup).toMatchObject({
      currentVersion: "0.2.9",
      targetVersion: "0.2.10",
      status: "update-available",
      updateAvailable: true,
    });
    expect(manual).toMatchObject({
      currentVersion: "0.2.10",
      targetVersion: "0.2.10",
      status: "current",
      updateAvailable: false,
    });
    deps.store.close();
  });
});

describe.each(["1.13.0", "1.14.0"])(
  "while next is 1.14.0 and latest is 1.13.0",
  (currentVersion) => {
    it("keeps the npm installation at the running version", async () => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ latest: "1.13.0", next: "1.14.0" }))
        .mockResolvedValueOnce(
          jsonResponse({
            ...portableRelease("windows-x64"),
            tag_name: "v" + currentVersion,
            html_url: "https://github.com/oscharko-dev/Keiko/releases/tag/v" + currentVersion,
          }),
        );
      const deps = depsWith(fetchImpl);
      const report = await runUpdatePreflight(deps, { currentVersion });
      expect(report).toMatchObject({
        status: "current",
        updateAvailable: false,
        targetVersion: currentVersion,
        blockers: [],
        warnings: [],
        release: { tag: "v" + currentVersion },
      });
      expect(requestUrl(fetchImpl.mock.calls.at(0)?.[0] ?? "")).toContain("/dist-tags");
      deps.store.close();
    });
    it("leaves Windows downloads current without asking for an older archive", async () => {
      const release: unknown = JSON.parse(
        JSON.stringify(portableRelease("windows-x64")).replaceAll("0.2.11", "1.13.0"),
      );
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(release));
      const deps = depsWith(fetchImpl);
      const report = await runUpdatePreflight(deps, {
        currentVersion,
        installMode: () => portableMode("windows-x64"),
      });
      expect(report).toMatchObject({
        status: "current",
        updateAvailable: false,
        blockers: [],
        warnings: [],
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(requestUrl(fetchImpl.mock.calls.at(0)?.[0] ?? "")).toMatch(/\/releases\/latest$/u);
      deps.store.close();
    });
  },
);

describe("update preflight route handlers", () => {
  it("reuses the startup session on GET and retries on manual POST", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.12" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ latest: "0.2.12" }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 })) as typeof fetch;
    const deps = depsWith(fetchImpl);

    const first = await handleGetUpdatePreflight(ctx, deps);
    const second = await handleGetUpdatePreflight(ctx, deps);
    const manual = await handlePostUpdatePreflightCheck(ctx, deps);

    expect(first.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(manual.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    deps.store.close();
  });
});

it("records actual blocked portable preflight classification with the request correlation", async () => {
  const events: ServerLogEvent[] = [];
  const deps = {
    ...depsWith(vi.fn<typeof fetch>()),
    activityLog: {
      write: (event: ServerLogEvent): void => {
        events.push(event);
      },
    },
  };
  try {
    await runUpdatePreflight(
      deps,
      { currentVersion: "0.2.10", installMode: () => portableBootstrapMode() },
      "mode-owner-preflight",
    );
    const event = events.find((candidate) => candidate.op === "update.install-mode.detected");
    expect(event).toMatchObject({
      correlationId: "mode-owner-preflight",
      extra: {
        source: "preflight",
        status: "unsupported",
        installKind: "portable-bootstrap",
        reason: "portable-bootstrap",
        target: "macos-arm64",
      },
    });
    expect(typeof event?.extra?.durationMs).toBe("number");
  } finally {
    deps.store.close();
  }
});

// A release read follows a successful npm lookup. Evidence reads follow matching release metadata.
function loopbackSource(stage: string, origin: string): ReturnType<typeof depsWith> {
  const target = "macos-arm64";
  const localFetch: typeof fetch = async (input) => {
    const url = requestUrl(input);
    if (stage === "release" && new URL(url).hostname === "registry.npmjs.org")
      return jsonResponse({ latest: "9.0.0" });
    if ((stage === "manifest" || stage === "checksum") && url.endsWith("/latest"))
      return jsonResponse(portableRelease(target));
    if (stage === "checksum" && url.endsWith("manifest.json"))
      return jsonResponse(portableManifest(target));
    return fetch(origin);
  };
  const env = sourceEnvironment(stage, origin);
  return depsWith(localFetch, { env });
}

function expectedFailureOrigin(
  stage: string,
  origin: string,
): Pick<Awaited<ReturnType<typeof runUpdatePreflight>>, "registryHost" | "releaseSource"> {
  if (stage === "configured") return { registryHost: new URL(origin).host };
  if (stage === "default") return { registryHost: "registry.npmjs.org" };
  return { releaseSource: stage === "manifest" ? "mirror" : "github" };
}

function sourceEnvironment(stage: string, origin: string): Record<string, string> {
  if (stage === "configured") return { npm_config_registry: `${origin}/` };
  if (stage === "manifest") return { KEIKO_PORTABLE_RELEASE_MIRROR: "https://mirror.example" };
  return {};
}

describe("unanswered update sources", () => {
  it.each([
    [403, "proxy-blocked"],
    [407, "proxy-auth-required"],
  ] as const)("reports CONNECT %i from the proxy", async (status, cause) => {
    const proxy = createServer();
    let connects = 0;
    proxy.on("connect", (_request, socket) => {
      connects += 1;
      socket.end(`HTTP/1.1 ${String(status)} Refused\r\nConnection: close\r\n\r\n`);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing proxy address");
    const deps = depsWith(fetch, {
      env: { npm_config_registry: `https://127.0.0.1:${String(address.port)}/` },
      egress: {
        httpsProxy: `http://127.0.0.1:${String(address.port)}`,
        acknowledgeProxiedHostnamePolicy: true,
      },
    });
    try {
      const report = await runUpdatePreflight(deps, {
        currentVersion: "0.2.10",
        installMode: () => NPM_MODE,
      });
      expect(connects).toBeGreaterThan(0);
      expect(report.packageSourceCause).toBe(cause);
      expect(report.packageSourceHttpStatus).toBeUndefined();
    } finally {
      deps.store.close();
      proxy.close();
    }
  });

  it.each([
    ["portable", 0, "unreachable"],
    ["portable", 403, "rate-limited"],
    ["portable", 429, "rate-limited"],
    ["portable", 503, "unreachable"],
    ["manifest", 0, "unreachable"],
    ["manifest", 502, "unreachable"],
    ["checksum", 0, "unreachable"],
    ["checksum", 429, "rate-limited"],
    ["release", 429, "rate-limited"],
    ["release", 503, "unreachable"],
    ["release", 0, "unreachable"],
    ["configured", 503, "unreachable"],
    ["default", 503, "unreachable"],
    ["default", 429, "rate-limited"],
    ["configured", 429, "rate-limited"],
  ] as const)("names %s failure %i", async (stage, status, cause) => {
    const server = createServer((request, response) => {
      if (status === 0) {
        request.socket.destroy();
        return;
      }
      response.writeHead(status, { "x-ratelimit-remaining": "0", "retry-after": "0" });
      response.end("private-response");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const origin = `http://127.0.0.1:${String(address.port)}`;
    const deps = loopbackSource(stage, origin);
    try {
      const report = await runUpdatePreflight(deps, {
        currentVersion: "0.2.10",
        bundledCatalog: baseCatalog(),
        installMode: () =>
          ["default", "configured", "release"].includes(stage) ? NPM_MODE : portableMode(),
      });
      expect(report).toMatchObject(expectedFailureOrigin(stage, origin));
      expect(report.packageSourceCause).toBe(cause);
      expect(report.packageSourceHttpStatus).toBe(status === 0 ? undefined : status);
      expect(report.oneClickEligible).toBe(false);
      expect(report.status).not.toBe("current");
      expect(JSON.stringify(report)).not.toContain("private-response");
    } finally {
      deps.store.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
