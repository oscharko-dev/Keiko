import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import type { CommandResult } from "@oscharko-dev/keiko-tools";
import type {
  ReleaseImpactCatalog,
  UpdateInstallMode,
  UpdatePortableActivationSummary,
  UpdatePortableStagingSummary,
  UpdateRemediationStatusReport,
  UpdatePreflightReport,
  UpdateSession,
  UpdateSessionStatus,
} from "@oscharko-dev/keiko-contracts";
import { UPDATE_PREFLIGHT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/update-preflight";
import { UPDATE_SESSION_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/update-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCspHeader } from "./csp.js";
import { buildUiHandlerDeps } from "./deps.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "./index.js";
import { createRunRegistry } from "./runs.js";
import { createUiServer, UI_HOST } from "./server.js";
import { detectUpdateInstallMode, type UpdateRuntimeFacts } from "./update-install-mode.js";
import { createUpdateSessionManager, type UpdateSessionManagerOptions } from "./update-session.js";
import { createUpdatePreflightService } from "./update-preflight.js";
import { createUpdateCandidateAuthority } from "./update-candidate-authority.js";
import {
  createUpdateLocalStateManager,
  type UpdateLocalStateManager,
} from "./update-local-state.js";
import { createUpdateRemediationManager } from "./update-remediation.js";
import type {
  LocalKnowledgeRemediationPort,
  LocalKnowledgeRemediationRunResult,
  LocalKnowledgeRemediationScope,
} from "./local-knowledge-remediation.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";

// The routes here are human routes: requests come from one paired browser (ADR-0141 D2).
const pairedBrowser = createPairedBrowserFixture();

const PACKAGE_NAME = "@oscharko-dev/keiko";
const INSTALL_ROOT = `/usr/local/lib/node_modules/${PACKAGE_NAME}`;
const FIXED_NOW = Date.parse("2026-07-01T12:00:00.000Z");

interface ReleaseImpactCatalogOptions {
  readonly localKnowledgeReindexRequired?: boolean | undefined;
}

interface SyntheticPreflightReportOptions {
  readonly localKnowledgeReindexRequired?: boolean | undefined;
}

function nextPatchVersion(version: string): string {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  if (stable !== null) {
    const [, major, minor, patch] = stable;
    if (major === undefined || minor === undefined || patch === undefined) {
      throw new Error(`SDK_VERSION must include major, minor, and patch: ${version}`);
    }
    return `${major}.${minor}.${String(Number(patch) + 1)}`;
  }
  // Prerelease SDK version (for example 0.3.0 during release-branch stabilization):
  // the synthetic "next" release is that version's stable base, which the updater must treat
  // as newer than the running prerelease.
  const prerelease = /^((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))-[0-9A-Za-z.-]+$/u.exec(version);
  const base = prerelease?.[1];
  if (base === undefined) {
    throw new Error(`SDK_VERSION must be semver for this test: ${version}`);
  }
  return base;
}

function releaseImpactCatalog(
  targetVersion: string,
  supportedFrom: string,
  options: ReleaseImpactCatalogOptions = {},
): ReleaseImpactCatalog {
  const localKnowledgeReindexRequired = options.localKnowledgeReindexRequired === true;
  const affectedStateStores = localKnowledgeReindexRequired ? ["local-knowledge"] : [];
  const stateImpact = localKnowledgeReindexRequired
    ? [
        {
          store: "local-knowledge",
          description: "Local Knowledge vectors must be rebuilt after the package update.",
          remediation: "local-knowledge-reindex-required" as const,
          userActionRequired: true,
        },
      ]
    : [];
  const remediation = localKnowledgeReindexRequired
    ? "local-knowledge-reindex-required"
    : "no-action-required";
  const releaseNoteBullets = localKnowledgeReindexRequired
    ? ["Refresh Local Knowledge vectors before grounded workflows are fully ready."]
    : ["Exercises update detection without a real published release."];
  return {
    schemaVersion: 1,
    entries: [
      {
        id: `integration-${targetVersion}`,
        packageName: PACKAGE_NAME,
        packageVersion: targetVersion,
        distTag: "latest",
        registry: "https://registry.npmjs.org/",
        releaseTag: `v${targetVersion}`,
        releaseNoteCategory: localKnowledgeReindexRequired
          ? "state-or-compatibility-changes"
          : "update-notes",
        releaseNotePriority: localKnowledgeReindexRequired ? "high" : "normal",
        userVisibleChange: localKnowledgeReindexRequired ? "compatibility" : "observable",
        userVisibleSummary: localKnowledgeReindexRequired
          ? "Local Knowledge vectors need to be rebuilt after the update."
          : "Governed updater integration fixture.",
        affectedStateStores,
        stateImpact,
        userActionRequired: localKnowledgeReindexRequired,
        remediation,
        supportedFrom: [supportedFrom],
        releaseNoteBullets,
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
          reviewedAt: "2026-07-01",
          humanApproved: true,
          approvalReference: "github-pr-review:oscharko-dev/keiko#1717#1",
          rationale: "Synthetic release-impact metadata for the updater integration test.",
        },
      },
    ],
  };
}

function fixedUpdatePreflight(
  report: UpdatePreflightReport,
  candidateAuthority?: ReturnType<typeof createUpdateCandidateAuthority>,
  installMode?: UpdateInstallMode,
): UiHandlerDeps["updatePreflight"] {
  const offered = (): UpdatePreflightReport => {
    if (candidateAuthority === undefined || installMode === undefined) return report;
    const candidate = candidateAuthority.issue(report, installMode);
    return candidate === undefined ? report : { ...report, candidate };
  };
  return {
    getStartupReport: () => Promise.resolve(offered()),
    runManualCheck: () => Promise.resolve(offered()),
    runValidationCheck: () => Promise.resolve(report),
  };
}

function manualInstallMode(): UpdateInstallMode {
  return {
    schemaVersion: UPDATE_SESSION_SCHEMA_VERSION,
    status: "unsupported",
    packageName: PACKAGE_NAME,
    reason: "manifest-unavailable",
    manualInstructions:
      "Automatic update is unavailable: this simulated state requires a manual package install. Use your package manager outside Keiko, then restart Keiko.",
  };
}

function portableManagedMode(): UpdateInstallMode {
  return {
    schemaVersion: UPDATE_SESSION_SCHEMA_VERSION,
    status: "supported",
    packageName: PACKAGE_NAME,
    installKind: "portable-managed",
    portable: {
      status: "managed",
      target: "windows-x64",
      updateEligible: true,
      packageVersion: SDK_VERSION,
      stable: true,
    },
    recommendedAction: "portable-managed-update",
  };
}

function portableStageSummary(targetVersion: string): UpdatePortableStagingSummary {
  return {
    stageId: "portable-stage-1",
    status: "staged",
    target: "windows-x64",
    packageVersion: targetVersion,
    assetName: "keiko-windows-x64.zip",
    assetId: 1001,
    releaseId: 2002,
    sizeBytes: 3003,
    sha256: "a".repeat(64),
    manifestSha256: "b".repeat(64),
  };
}

function portableActivationSummary(targetVersion: string): UpdatePortableActivationSummary {
  return {
    activationId: "portable-activation-1",
    status: "activated",
    stageId: "portable-stage-1",
    target: "windows-x64",
    packageVersion: targetVersion,
    registrationRefreshed: true,
    shortcutRefreshed: true,
    relaunchRequested: true,
    versionVerified: true,
  };
}

function persistPortableStage(
  localState: UpdateLocalStateManager,
  summary: UpdatePortableStagingSummary,
): void {
  const current = localState.readRuntimeState();
  localState.writeRuntimeState({
    ...current,
    targetVersion: summary.packageVersion,
    portableStage: summary,
  });
}

function persistPortableActivation(
  localState: UpdateLocalStateManager,
  summary: UpdatePortableActivationSummary,
): void {
  const current = localState.readRuntimeState();
  localState.writeRuntimeState({
    ...current,
    targetVersion: summary.packageVersion,
    portableActivation: summary,
  });
}

function syntheticPreflightReport(
  targetVersion: string,
  options: SyntheticPreflightReportOptions = {},
): UpdatePreflightReport {
  const localKnowledgeReindexRequired = options.localKnowledgeReindexRequired === true;
  const stateImpact = localKnowledgeReindexRequired
    ? [
        {
          store: "local-knowledge",
          description: "Local Knowledge vectors must be rebuilt after the package update.",
          remediation: "local-knowledge-reindex-required" as const,
          userActionRequired: true,
        },
      ]
    : [];
  const releaseNoteBullets = localKnowledgeReindexRequired
    ? ["Refresh Local Knowledge vectors before grounded workflows are fully ready."]
    : ["Exercises injected updater wiring without a real published release."];
  return {
    schemaVersion: UPDATE_PREFLIGHT_SCHEMA_VERSION,
    checkedAt: new Date(FIXED_NOW).toISOString(),
    currentVersion: SDK_VERSION,
    targetVersion,
    updateAvailable: true,
    status: "update-available",
    availabilityState: "update-available",
    severity: localKnowledgeReindexRequired ? "high" : "normal",
    registryStatus: "ok",
    releaseMetadataStatus: "live",
    userActionRequired: localKnowledgeReindexRequired,
    affectedStateStores: localKnowledgeReindexRequired ? ["local-knowledge"] : [],
    blockers: [],
    manualUpdateRequired: false,
    oneClickEligible: true,
    release: {
      source: "github-release",
      tag: `v${targetVersion}`,
      title: `Keiko ${targetVersion}`,
      summary: "Injected reviewed update fixture.",
      notes: releaseNoteBullets,
    },
    portableAsset: {
      source: "github-release-asset",
      target: "windows-x64",
      requiredAssetName: "keiko-windows-x64.zip",
      status: "eligible",
      asset: {
        target: "windows-x64",
        assetName: "keiko-windows-x64.zip",
        assetId: 1001,
        releaseId: 2002,
        sizeBytes: 3003,
        uncompressedSizeBytes: 4004,
        sha256: "a".repeat(64),
        manifestAssetName: "release-manifest.json",
        manifestAssetId: 1002,
        manifestSizeBytes: 3004,
        manifestSha256: "b".repeat(64),
        checksumAssetName: "SHA256SUMS",
        checksumAssetId: 1003,
        checksumSizeBytes: 3005,
        checksumSha256: "c".repeat(64),
        checksumVerified: true,
      },
    },
    impact: {
      entries: [
        {
          packageVersion: targetVersion,
          releaseTag: `v${targetVersion}`,
          summary: localKnowledgeReindexRequired
            ? "Injected update with Local Knowledge reindex."
            : "Injected update fixture.",
          releaseNoteBullets,
          stateImpact,
          userActionRequired: localKnowledgeReindexRequired,
          remediation: localKnowledgeReindexRequired
            ? "local-knowledge-reindex-required"
            : "no-action-required",
        },
      ],
      releaseNoteBullets,
      stateImpact,
      affectedStateStores: localKnowledgeReindexRequired ? ["local-knowledge"] : [],
      userActionRequired: localKnowledgeReindexRequired,
      remediations: [
        localKnowledgeReindexRequired ? "local-knowledge-reindex-required" : "no-action-required",
      ],
    },
    warnings: [],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function createMetadataFetch(targetVersion: string): {
  readonly fetchImpl: typeof fetch;
  readonly calls: () => readonly string[];
} {
  const calls: string[] = [];
  const fakeFetch = vi.fn((input: Parameters<typeof fetch>[0]) => {
    const url = requestUrl(input);
    calls.push(url);
    if (url.startsWith("https://registry.npmjs.org/")) {
      return Promise.resolve(jsonResponse({ latest: targetVersion }));
    }
    if (url === `https://api.github.com/repos/oscharko-dev/keiko/releases/tags/v${targetVersion}`) {
      return Promise.resolve(
        jsonResponse({
          tag_name: `v${targetVersion}`,
          name: `Keiko ${targetVersion}`,
          html_url: `https://github.com/oscharko-dev/keiko/releases/tag/v${targetVersion}`,
          published_at: "2026-07-01T12:00:00.000Z",
          body: "- Integrated updater regression\n- No real release required",
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
  return { fetchImpl: fakeFetch, calls: () => calls };
}

function commandResult(input: {
  readonly command: string;
  readonly args: readonly string[];
}): CommandResult {
  return {
    command: input.command,
    args: [...input.args],
    exitCode: 0,
    signal: null,
    stdout: "installed token=SECRET",
    stderr: "",
    durationMs: 3,
    timedOut: false,
    truncated: false,
  };
}

function fakeLocalKnowledgeRemediation(): LocalKnowledgeRemediationPort & {
  readonly runs: () => number;
} {
  let runs = 0;
  const scope: LocalKnowledgeRemediationScope = {
    capsules: 2,
    sources: 3,
    documents: 11,
    chunks: 41,
    vectors: 39,
  };
  return {
    inspect: () => scope,
    reindexAll: (): Promise<LocalKnowledgeRemediationRunResult> => {
      runs += 1;
      return Promise.resolve({
        status: "completed",
        scope,
        failedCapsules: 0,
        message: "Reindexed synthetic Local Knowledge capsules.",
      });
    },
    runs: () => runs,
  };
}

function impactInput(report: UpdatePreflightReport): {
  readonly affectedStateStores: readonly string[];
  readonly stateImpact: NonNullable<UpdatePreflightReport["impact"]>["stateImpact"];
  readonly remediation: "local-knowledge-reindex-required";
  readonly userActionRequired: boolean;
} {
  const impact = report.impact;
  if (impact === undefined) throw new Error("Expected update impact in integration report");
  return {
    affectedStateStores: impact.affectedStateStores,
    stateImpact: impact.stateImpact,
    remediation: "local-knowledge-reindex-required",
    userActionRequired: impact.userActionRequired,
  };
}

let server: Server | undefined;
let staticRoot: string;
let port: number;

async function listen(srv: Server): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(0, UI_HOST, resolve));
  return (srv.address() as AddressInfo).port;
}

async function closeServer(srv: Server | undefined = server): Promise<void> {
  if (srv === undefined) return;
  await new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
  });
}

async function buildServer(handlerDeps: UiHandlerDeps): Promise<void> {
  const probe = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: 0,
    handlerDeps: { ...handlerDeps, codingAppSessionChannel: pairedBrowser.channel },
  });
  const chosenPort = await listen(probe);
  await closeServer(probe);
  const next = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: chosenPort,
    handlerDeps: { ...handlerDeps, codingAppSessionChannel: pairedBrowser.channel },
  });
  await new Promise<void>((resolve) => next.listen(chosenPort, UI_HOST, resolve));
  server = next;
  port = chosenPort;
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function csrfHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function updateSessionStatus(): Promise<UpdateSessionStatus> {
  const response = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`);
  expect(response.status).toBe(200);
  return readJson<UpdateSessionStatus>(response);
}

async function waitForPhase(phase: UpdateSession["phase"]): Promise<UpdateSessionStatus> {
  let latest: UpdateSessionStatus | undefined;
  await vi.waitFor(async () => {
    latest = await updateSessionStatus();
    expect(latest.activeSession?.phase ?? latest.lastSession?.phase).toBe(phase);
  });
  if (latest === undefined) throw new Error(`Update session never reached phase ${phase}`);
  return latest;
}

beforeEach(async () => {
  staticRoot = await mkdtemp(join(realpathSync(tmpdir()), "keiko-update-integration-"));
});

afterEach(async () => {
  await closeServer();
  await rm(staticRoot, { recursive: true, force: true });
});

describe("governed updater integration", () => {
  // The one-click session-path tests assume a STABLE current version: with a prerelease
  // current (release-branch beta stabilization) the preflight intentionally degrades to
  // manual-update-required / not one-click-eligible, which the dedicated prerelease test
  // below pins instead.
  const CURRENT_IS_PRERELEASE = SDK_VERSION.includes("-");

  it.runIf(CURRENT_IS_PRERELEASE)(
    "treats a prerelease current version as manual-update-only (fail-closed)",
    async () => {
      const targetVersion = nextPatchVersion(SDK_VERSION);
      const metadata = createMetadataFetch(targetVersion);
      const updatePreflight = createUpdatePreflightService({
        currentVersion: SDK_VERSION,
        bundledCatalog: releaseImpactCatalog(targetVersion, SDK_VERSION),
        clock: () => new Date(FIXED_NOW),
      });
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: join(staticRoot, "evidence"),
        env: { KEIKO_STATE_DIR: join(staticRoot, "state") },
        uiDbPath: join(staticRoot, "ui.db"),
        modelPortFactory: (): undefined => undefined,
        updatePreflight,
      });
      await buildServer({ ...deps, gatewayReadinessFetch: metadata.fetchImpl });

      const preflightResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
      const preflight = await readJson<UpdatePreflightReport>(preflightResponse);

      expect(preflightResponse.status).toBe(200);
      expect(preflight).toMatchObject({
        currentVersion: SDK_VERSION,
        targetVersion,
        status: "update-available",
        updateAvailable: true,
        manualUpdateRequired: true,
        oneClickEligible: false,
      });
    },
  );

  it.skipIf(CURRENT_IS_PRERELEASE)(
    "detects a synthetic release and completes the safe BFF update session path",
    async () => {
      const targetVersion = nextPatchVersion(SDK_VERSION);
      const metadata = createMetadataFetch(targetVersion);
      let runningVersion = SDK_VERSION;
      const candidateAuthority = createUpdateCandidateAuthority({ now: () => FIXED_NOW });
      const runCommandImpl = vi.fn<NonNullable<UpdateSessionManagerOptions["runCommandImpl"]>>();
      runCommandImpl.mockImplementation((input) => Promise.resolve(commandResult(input)));
      const updateSession = createUpdateSessionManager({
        processEnv: {},
        detector: () =>
          detectUpdateInstallMode({
            packageRoot: INSTALL_ROOT,
            packageName: PACKAGE_NAME,
            packageManagerHint: "npm",
            installScope: "global",
          }),
        currentVersion: () => runningVersion,
        idFactory: () => "update-integration-session",
        now: () => FIXED_NOW,
        redactor: (value) => value.replaceAll("SECRET", "[REDACTED]"),
        runCommandImpl,
        candidateAuthority,
      });
      const updatePreflight = createUpdatePreflightService({
        currentVersion: SDK_VERSION,
        bundledCatalog: releaseImpactCatalog(targetVersion, SDK_VERSION),
        clock: () => new Date(FIXED_NOW),
        installMode: () => updateSession.getStatus().installMode,
        candidateAuthority,
      });
      await buildServer({
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: (): string => "",
          list: (): readonly string[] => [],
          get: (): string | undefined => undefined,
          delete: (): void => undefined,
        },
        env: {},
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: (): undefined => undefined,
        store: createInMemoryUiStore(),
        gatewayReadinessFetch: metadata.fetchImpl,
        updatePreflight,
        updateSession,
      });

      const preflightResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
      const preflight = await readJson<UpdatePreflightReport>(preflightResponse);

      expect(preflightResponse.status).toBe(200);
      expect(preflight).toMatchObject({
        currentVersion: SDK_VERSION,
        targetVersion,
        updateAvailable: true,
        status: "update-available",
        registryStatus: "ok",
        releaseMetadataStatus: "live",
        oneClickEligible: true,
        manualUpdateRequired: false,
      });
      expect(metadata.calls()).toEqual([
        "https://registry.npmjs.org/-/package/%40oscharko-dev%2Fkeiko/dist-tags",
        `https://api.github.com/repos/oscharko-dev/keiko/releases/tags/v${targetVersion}`,
      ]);

      const startedResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          candidateId: preflight.candidate?.candidateId,
          confirmationDigest: preflight.candidate?.confirmationDigest,
          executionToken: preflight.candidate?.executionToken,
          requestId: "integration-test",
        }),
      });
      const started = await readJson<UpdateSession>(startedResponse);

      expect(startedResponse.status).toBe(202);
      expect(started).toMatchObject({
        sessionId: "update-integration-session",
        targetVersion,
        phase: "preparing",
      });

      const restartRequired = await waitForPhase("restart-required");
      expect(runCommandImpl).toHaveBeenCalledTimes(1);
      expect(runCommandImpl.mock.calls[0]?.[0]).toMatchObject({
        command: "npm",
        args: ["install", "--global", "--ignore-scripts", `${PACKAGE_NAME}@${targetVersion}`],
        cwd: undefined,
      });
      expect(restartRequired.activeSession).toMatchObject({
        targetVersion,
        phase: "restart-required",
        restartRequired: true,
        logs: { stdoutPreview: "installed token=[REDACTED]" },
      });

      runningVersion = targetVersion;
      const verifiedResponse = await pairedBrowser.fetch(
        `${baseUrl()}/api/update/session/verify-restart`,
        {
          method: "POST",
          headers: csrfHeaders(),
          body: JSON.stringify({ targetVersion }),
        },
      );
      const verified = await readJson<UpdateSession>(verifiedResponse);
      const finalStatus = await updateSessionStatus();

      expect(verifiedResponse.status).toBe(200);
      expect(verified).toMatchObject({
        targetVersion,
        phase: "succeeded",
        restartRequired: false,
      });
      expect(finalStatus.activeSession).toBeUndefined();
      expect(finalStatus.lastSession).toMatchObject({ targetVersion, phase: "succeeded" });
    },
  );

  it.skipIf(CURRENT_IS_PRERELEASE)(
    "rejects a reviewed claim when the real preflight producer retargets before start",
    async () => {
      const firstTarget = nextPatchVersion(SDK_VERSION);
      const [major, minor, patch] = firstTarget.split(".").map(Number);
      const secondTarget = `${String(major)}.${String(minor)}.${String((patch ?? 0) + 1)}`;
      let liveTarget = firstTarget;
      const fetchImpl: typeof fetch = (input) => {
        const url = requestUrl(input);
        if (url.startsWith("https://registry.npmjs.org/")) {
          return Promise.resolve(jsonResponse({ latest: liveTarget }));
        }
        return Promise.resolve(
          jsonResponse({
            tag_name: `v${liveTarget}`,
            name: `Keiko ${liveTarget}`,
            body: "- Reviewed producer result",
          }),
        );
      };
      const catalog: ReleaseImpactCatalog = {
        schemaVersion: 1,
        entries: [
          ...releaseImpactCatalog(firstTarget, SDK_VERSION).entries,
          ...releaseImpactCatalog(secondTarget, firstTarget).entries,
        ],
      };
      const candidateAuthority = createUpdateCandidateAuthority({ now: () => FIXED_NOW });
      const runCommandImpl = vi.fn<NonNullable<UpdateSessionManagerOptions["runCommandImpl"]>>();
      runCommandImpl.mockResolvedValue(commandResult({ command: "npm", args: [] }));
      const detector = (): UpdateInstallMode =>
        detectUpdateInstallMode({
          packageRoot: INSTALL_ROOT,
          packageName: PACKAGE_NAME,
          packageManagerHint: "npm",
          installScope: "global",
        });
      const updatePreflight = createUpdatePreflightService({
        currentVersion: SDK_VERSION,
        bundledCatalog: catalog,
        clock: () => new Date(FIXED_NOW),
        installMode: detector,
        candidateAuthority,
      });
      await buildServer({
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: (): string => "",
          list: (): readonly string[] => [],
          get: (): string | undefined => undefined,
          delete: (): void => undefined,
        },
        env: {},
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: (): undefined => undefined,
        store: createInMemoryUiStore(),
        gatewayReadinessFetch: fetchImpl,
        updatePreflight,
        updateSession: createUpdateSessionManager({
          detector,
          currentVersion: () => SDK_VERSION,
          candidateAuthority,
          runCommandImpl,
        }),
      });
      const offered = await readJson<UpdatePreflightReport>(
        await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`),
      );
      liveTarget = secondTarget;

      const response = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          candidateId: offered.candidate?.candidateId,
          confirmationDigest: offered.candidate?.confirmationDigest,
          executionToken: offered.candidate?.executionToken,
        }),
      });

      expect(response.status).toBe(409);
      expect(runCommandImpl).not.toHaveBeenCalled();
    },
  );

  // Built like the shipped server: without this wiring every npm installation is refused again.
  it("asks for the new version's own description in the default composition", async () => {
    const targetVersion = nextPatchVersion(SDK_VERSION);
    const metadata = createMetadataFetch(targetVersion);
    const prefix = join(staticRoot, "global");
    const packageRoot =
      process.platform === "win32"
        ? join(prefix, "node_modules", PACKAGE_NAME)
        : join(prefix, "lib", "node_modules", PACKAGE_NAME);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(staticRoot, "evidence"),
      env: { KEIKO_STATE_DIR: join(staticRoot, "state") },
      uiDbPath: join(staticRoot, "ui.db"),
      modelPortFactory: (): undefined => undefined,
      updateRuntimeFacts: () => ({
        packageRoot,
        packageName: PACKAGE_NAME,
        packageManagerHint: "npm",
        installScope: "global",
      }),
    });
    await buildServer({ ...deps, gatewayReadinessFetch: metadata.fetchImpl });
    const offered = await readJson<UpdatePreflightReport>(
      await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`),
    );
    expect(offered.blockers.map(({ code }) => code)).toEqual(["release-impact-not-loaded"]);
    expect(deps.updateSession?.restart).toBeTypeOf("function");
    expect(deps.updateSession?.settleAfterRestart).toBeTypeOf("function");
  });

  it.skipIf(CURRENT_IS_PRERELEASE).each([
    ["package manager", "package-manager"],
    ["global install root", "install-root"],
    ["portable installation facts", "portable"],
  ] as const)(
    "rejects a default-composition candidate after the %s changes",
    async (_label, changedFact) => {
      const targetVersion = nextPatchVersion(SDK_VERSION);
      const metadata = createMetadataFetch(targetVersion);
      const stateDir = join(staticRoot, "state");
      let facts: UpdateRuntimeFacts = {
        packageRoot: INSTALL_ROOT,
        packageName: PACKAGE_NAME,
        packageManagerHint: "npm",
        installScope: "global",
      };
      const runCommandImpl = vi.fn<NonNullable<UpdateSessionManagerOptions["runCommandImpl"]>>();
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: join(staticRoot, "evidence"),
        env: { KEIKO_STATE_DIR: stateDir },
        uiDbPath: join(staticRoot, "ui.db"),
        modelPortFactory: (): undefined => undefined,
        updateRuntimeFacts: () => facts,
        updateRunCommandImpl: runCommandImpl,
        updatePreflightCatalog: releaseImpactCatalog(targetVersion, SDK_VERSION),
      });
      await buildServer({ ...deps, gatewayReadinessFetch: metadata.fetchImpl });
      const offeredResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
      const offered = await readJson<UpdatePreflightReport>(offeredResponse);
      expect(offeredResponse.status).toBe(200);
      expect(offered.candidate).toBeDefined();

      if (changedFact === "package-manager") {
        facts = {
          ...facts,
          packageRoot: `/Users/test/.config/yarn/global/node_modules/${PACKAGE_NAME}`,
          packageManagerHint: "yarn",
        };
      } else if (changedFact === "install-root") {
        facts = {
          ...facts,
          packageRoot: `/opt/homebrew/lib/node_modules/${PACKAGE_NAME}`,
        };
      } else {
        const portablePackageRoot = join(staticRoot, "Keiko.app", "Contents", "Resources", "app");
        const manifestDir = join(portablePackageRoot, "..", ".portable");
        await mkdir(manifestDir, { recursive: true });
        await writeFile(
          join(manifestDir, "setup-manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            packageName: PACKAGE_NAME,
            packageVersion: SDK_VERSION,
            platformTarget: "macos-arm64",
            stable: true,
          }),
          "utf8",
        );
        facts = {
          packageRoot: portablePackageRoot,
          packageName: PACKAGE_NAME,
          portableStateDir: stateDir,
          portableManagement: "organization-managed",
        };
      }

      const response = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          candidateId: offered.candidate?.candidateId,
          confirmationDigest: offered.candidate?.confirmationDigest,
          executionToken: offered.candidate?.executionToken,
        }),
      });
      const body = await readJson<{ readonly error: { readonly code: string } }>(response);

      expect(response.status).toBe(409);
      expect(body.error.code).toBe("UPDATE_CANDIDATE_INVALID");
      expect(runCommandImpl).not.toHaveBeenCalled();
    },
  );

  it.skipIf(CURRENT_IS_PRERELEASE)(
    "keeps a synthetic update pending until Local Knowledge reindex remediation completes",
    async () => {
      const targetVersion = nextPatchVersion(SDK_VERSION);
      const metadata = createMetadataFetch(targetVersion);
      let runningVersion = SDK_VERSION;
      const candidateAuthority = createUpdateCandidateAuthority({ now: () => FIXED_NOW });
      const runCommandImpl = vi.fn<NonNullable<UpdateSessionManagerOptions["runCommandImpl"]>>();
      runCommandImpl.mockImplementation((input) => Promise.resolve(commandResult(input)));
      const updateSession = createUpdateSessionManager({
        processEnv: {},
        detector: () =>
          detectUpdateInstallMode({
            packageRoot: INSTALL_ROOT,
            packageName: PACKAGE_NAME,
            packageManagerHint: "npm",
            installScope: "global",
          }),
        currentVersion: () => runningVersion,
        idFactory: () => "update-reindex-integration-session",
        now: () => FIXED_NOW,
        redactor: (value) => value.replaceAll("SECRET", "[REDACTED]"),
        runCommandImpl,
        candidateAuthority,
      });
      const updatePreflight = createUpdatePreflightService({
        currentVersion: SDK_VERSION,
        bundledCatalog: releaseImpactCatalog(targetVersion, SDK_VERSION, {
          localKnowledgeReindexRequired: true,
        }),
        clock: () => new Date(FIXED_NOW),
        installMode: () => updateSession.getStatus().installMode,
        candidateAuthority,
      });
      const stateDir = join(staticRoot, ".keiko-state");
      await mkdir(stateDir, { recursive: true });
      const updateLocalState = createUpdateLocalStateManager({
        stateDir,
        now: () => FIXED_NOW,
        idFactory: () => "update-reindex-event",
      });
      const localKnowledge = fakeLocalKnowledgeRemediation();
      const updateRemediation = createUpdateRemediationManager({
        localState: updateLocalState,
        localKnowledge,
        now: () => FIXED_NOW,
      });
      await buildServer({
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: (): string => "",
          list: (): readonly string[] => [],
          get: (): string | undefined => undefined,
          delete: (): void => undefined,
        },
        env: {},
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: (): undefined => undefined,
        store: createInMemoryUiStore(),
        gatewayReadinessFetch: metadata.fetchImpl,
        updatePreflight,
        updateLocalState,
        updateRemediation,
        updateSession,
      });

      const preflightResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
      const preflight = await readJson<UpdatePreflightReport>(preflightResponse);
      const impact = impactInput(preflight);

      expect(preflightResponse.status).toBe(200);
      expect(preflight).toMatchObject({
        currentVersion: SDK_VERSION,
        targetVersion,
        updateAvailable: true,
        status: "update-available",
        severity: "high",
        affectedStateStores: ["local-knowledge"],
        userActionRequired: true,
        oneClickEligible: true,
        manualUpdateRequired: false,
      });
      expect(preflight.impact?.remediations).toEqual(["local-knowledge-reindex-required"]);

      const remediationStatusResponse = await pairedBrowser.fetch(
        `${baseUrl()}/api/update/remediation/status`,
        {
          method: "POST",
          headers: csrfHeaders(),
          body: JSON.stringify({ targetVersion, impact, persist: true }),
        },
      );
      const remediationStatus =
        await readJson<UpdateRemediationStatusReport>(remediationStatusResponse);

      expect(remediationStatusResponse.status).toBe(200);
      expect(remediationStatus).toMatchObject({
        targetVersion,
        overallStatus: "pending",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "unavailable",
          },
        ],
      });
      expect(remediationStatus.actions[0]).toMatchObject({
        actionId: "local-knowledge-reindex:local-knowledge",
        kind: "local-knowledge-reindex",
        status: "pending",
        canRun: true,
        canDefer: true,
        userApprovalRequired: true,
        scopeCounts: { capsules: 2, documents: 11, vectors: 39 },
      });

      const startedResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          candidateId: preflight.candidate?.candidateId,
          confirmationDigest: preflight.candidate?.confirmationDigest,
          executionToken: preflight.candidate?.executionToken,
          requestId: "reindex-integration-test",
        }),
      });
      const started = await readJson<UpdateSession>(startedResponse);

      expect(startedResponse.status).toBe(202);
      expect(started).toMatchObject({
        sessionId: "update-reindex-integration-session",
        targetVersion,
        phase: "preparing",
      });

      const restartRequired = await waitForPhase("restart-required");
      expect(restartRequired.activeSession).toMatchObject({
        targetVersion,
        phase: "restart-required",
        restartRequired: true,
      });

      runningVersion = targetVersion;
      const blockedRestartResponse = await pairedBrowser.fetch(
        `${baseUrl()}/api/update/session/verify-restart`,
        {
          method: "POST",
          headers: csrfHeaders(),
          body: JSON.stringify({ targetVersion }),
        },
      );
      const blockedRestart = await readJson<UpdateSession>(blockedRestartResponse);

      expect(blockedRestartResponse.status).toBe(200);
      expect(blockedRestart).toMatchObject({
        targetVersion,
        phase: "restart-required",
        restartRequired: false,
      });
      expect(blockedRestart.message).toContain("Complete remaining remediation");

      const actionResponse = await pairedBrowser.fetch(
        `${baseUrl()}/api/update/remediation/actions`,
        {
          method: "POST",
          headers: csrfHeaders(),
          body: JSON.stringify({
            actionId: "local-knowledge-reindex:local-knowledge",
            targetVersion,
            impact,
            decision: "run",
          }),
        },
      );
      const completedRemediation = await readJson<UpdateRemediationStatusReport>(actionResponse);

      expect(actionResponse.status).toBe(200);
      expect(localKnowledge.runs()).toBe(1);
      expect(completedRemediation).toMatchObject({
        targetVersion,
        overallStatus: "completed",
        updateCanComplete: true,
      });
      expect(completedRemediation.actions[0]).toMatchObject({
        actionId: "local-knowledge-reindex:local-knowledge",
        status: "completed",
      });

      const verifiedResponse = await pairedBrowser.fetch(
        `${baseUrl()}/api/update/session/verify-restart`,
        {
          method: "POST",
          headers: csrfHeaders(),
          body: JSON.stringify({ targetVersion }),
        },
      );
      const verified = await readJson<UpdateSession>(verifiedResponse);
      const finalStatus = await updateSessionStatus();

      expect(verifiedResponse.status).toBe(200);
      expect(verified).toMatchObject({
        targetVersion,
        phase: "succeeded",
        restartRequired: false,
      });
      expect(finalStatus.activeSession).toBeUndefined();
      expect(finalStatus.lastSession).toMatchObject({ targetVersion, phase: "succeeded" });
    },
  );

  it("finishes portable activation while release-impact remediation remains pending", async () => {
    const targetVersion = nextPatchVersion(SDK_VERSION);
    const preflight = syntheticPreflightReport(targetVersion, {
      localKnowledgeReindexRequired: true,
    });
    const candidateAuthority = createUpdateCandidateAuthority({ now: () => FIXED_NOW });
    const stateDir = join(staticRoot, ".keiko-portable-state");
    await mkdir(stateDir, { recursive: true });
    const updateLocalState = createUpdateLocalStateManager({
      stateDir,
      now: () => FIXED_NOW,
      idFactory: () => "portable-remediation-event",
    });
    const localKnowledge = fakeLocalKnowledgeRemediation();
    const updateRemediation = createUpdateRemediationManager({
      localState: updateLocalState,
      localKnowledge,
      now: () => FIXED_NOW,
    });
    const stage = vi.fn(() => {
      const summary = portableStageSummary(targetVersion);
      persistPortableStage(updateLocalState, summary);
      return Promise.resolve(summary);
    });
    const activate = vi.fn(() => {
      const summary = portableActivationSummary(targetVersion);
      persistPortableActivation(updateLocalState, summary);
      return Promise.resolve(summary);
    });
    const updateSession = createUpdateSessionManager({
      processEnv: {},
      detector: () => portableManagedMode(),
      currentVersion: () => SDK_VERSION,
      facts: () => ({
        packageRoot: "/Users/alice/Applications/Keiko/app",
        packageName: PACKAGE_NAME,
        portableStateDir: stateDir,
      }),
      idFactory: () => "portable-remediation-session",
      now: () => FIXED_NOW,
      portableStager: { stage },
      portableActivator: { activate },
      portableCompletionGate: (session) => {
        updateRemediation.completeRestart(session.targetVersion);
        return updateRemediation.updateCanComplete(session.targetVersion);
      },
      candidateAuthority,
    });
    await buildServer({
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: (): string => "",
        list: (): readonly string[] => [],
        get: (): string | undefined => undefined,
        delete: (): void => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: (): undefined => undefined,
      store: createInMemoryUiStore(),
      updatePreflight: fixedUpdatePreflight(preflight, candidateAuthority, portableManagedMode()),
      updateLocalState,
      updateRemediation,
      updateSession,
    });

    const preflightResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
    const loadedPreflight = await readJson<UpdatePreflightReport>(preflightResponse);
    const impact = impactInput(loadedPreflight);
    const remediationStatusResponse = await pairedBrowser.fetch(
      `${baseUrl()}/api/update/remediation/status`,
      {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ targetVersion, impact, persist: true }),
      },
    );
    const remediationStatus =
      await readJson<UpdateRemediationStatusReport>(remediationStatusResponse);

    expect(remediationStatus).toMatchObject({
      targetVersion,
      overallStatus: "pending",
      updateCanComplete: false,
    });

    const startedResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        candidateId: loadedPreflight.candidate?.candidateId,
        confirmationDigest: loadedPreflight.candidate?.confirmationDigest,
        executionToken: loadedPreflight.candidate?.executionToken,
        requestId: "portable-remediation-test",
      }),
    });
    expect(startedResponse.status).toBe(202);

    const completedStatus = await waitForPhase("succeeded");
    expect(stage).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
    expect(completedStatus.activeSession).toBeUndefined();
    expect(completedStatus.lastSession).toMatchObject({
      targetVersion,
      phase: "succeeded",
      restartRequired: false,
      portableActivation: { activationId: "portable-activation-1", status: "activated" },
    });
    expect(completedStatus.lastSession?.message).toContain("Complete remaining follow-up action");
    expect(updateLocalState.readRuntimeState()).toMatchObject({
      targetVersion,
      portableStage: { stageId: "portable-stage-1" },
      portableActivation: { activationId: "portable-activation-1" },
      remediations: [
        {
          store: "local-knowledge",
          remediation: "local-knowledge-reindex-required",
          status: "pending",
        },
      ],
    });
    const persisted = JSON.stringify(updateLocalState.readRuntimeState());
    expect(persisted).not.toContain("/Users/alice");
    expect(persisted).not.toContain("https://github.com");
    expect(persisted).not.toContain("SECRET");

    const actionResponse = await pairedBrowser.fetch(
      `${baseUrl()}/api/update/remediation/actions`,
      {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          actionId: "local-knowledge-reindex:local-knowledge",
          targetVersion,
          impact,
          decision: "run",
        }),
      },
    );
    const completedRemediation = await readJson<UpdateRemediationStatusReport>(actionResponse);
    expect(completedRemediation.updateCanComplete).toBe(true);

    const verifiedResponse = await pairedBrowser.fetch(
      `${baseUrl()}/api/update/session/verify-restart`,
      {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ targetVersion }),
      },
    );
    const verified = await readJson<{ readonly error: { readonly code: string } }>(
      verifiedResponse,
    );

    expect(verifiedResponse.status).toBe(409);
    expect(verified).toMatchObject({
      error: { code: "UPDATE_RESTART_NOT_PENDING" },
    });
    expect(localKnowledge.runs()).toBe(1);
  });

  it("rejects a legacy arbitrary target request when automatic update is unsupported", async () => {
    const targetVersion = nextPatchVersion(SDK_VERSION);
    const updateSession = createUpdateSessionManager({
      processEnv: {},
      detector: () => manualInstallMode(),
      currentVersion: () => SDK_VERSION,
      idFactory: () => "manual-install-integration-session",
      now: () => FIXED_NOW,
      redactor: (value) => value,
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(staticRoot, "evidence"),
      env: {
        KEIKO_STATE_DIR: join(staticRoot, "state"),
        KEIKO_SIMULATE_UPDATE_AVAILABLE: "1",
        KEIKO_SIMULATED_UPDATE_TARGET_VERSION: targetVersion,
        KEIKO_SIMULATED_UPDATE_MANUAL_INSTALL_REQUIRED: "1",
      },
      uiDbPath: join(staticRoot, "ui.db"),
      modelPortFactory: (): undefined => undefined,
      updatePreflight: fixedUpdatePreflight(syntheticPreflightReport(targetVersion)),
      updateSession,
    });
    await buildServer(deps);

    const preflightResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
    const preflight = await readJson<UpdatePreflightReport>(preflightResponse);

    expect(preflightResponse.status).toBe(200);
    expect(preflight).toMatchObject({
      currentVersion: SDK_VERSION,
      targetVersion,
      updateAvailable: true,
      status: "update-available",
      oneClickEligible: true,
      manualUpdateRequired: false,
    });

    const sessionStatusResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`);
    const sessionStatus = await readJson<UpdateSessionStatus>(sessionStatusResponse);

    expect(sessionStatusResponse.status).toBe(200);
    expect(sessionStatus).toMatchObject({
      installMode: {
        status: "unsupported",
        reason: "manifest-unavailable",
        manualInstructions:
          "Automatic update is unavailable: this simulated state requires a manual package install. Use your package manager outside Keiko, then restart Keiko.",
      },
    });

    const startedResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/session`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ targetVersion, requestId: "manual-install-integration-test" }),
    });
    const started = await readJson<{ readonly error: { readonly code: string } }>(startedResponse);

    expect(startedResponse.status).toBe(400);
    expect(started.error.code).toBe("BAD_REQUEST");
    expect(sessionStatus.activeSession).toBeUndefined();
    expect(sessionStatus.lastSession).toBeUndefined();
  });

  it("does not fabricate Local Knowledge remediation from env flags alone", async () => {
    const targetVersion = nextPatchVersion(SDK_VERSION);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(staticRoot, "evidence"),
      env: {
        KEIKO_STATE_DIR: join(staticRoot, "state"),
        KEIKO_SIMULATED_UPDATE_REINDEX_REQUIRED: "1",
      },
      uiDbPath: join(staticRoot, "ui.db"),
      modelPortFactory: (): undefined => undefined,
      updatePreflight: fixedUpdatePreflight(
        syntheticPreflightReport(targetVersion, { localKnowledgeReindexRequired: true }),
      ),
    });
    await buildServer(deps);

    const preflightResponse = await pairedBrowser.fetch(`${baseUrl()}/api/update/preflight`);
    const preflight = await readJson<UpdatePreflightReport>(preflightResponse);
    const impact = impactInput(preflight);
    const remediationStatusResponse = await pairedBrowser.fetch(
      `${baseUrl()}/api/update/remediation/status`,
      {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ targetVersion, impact, persist: true }),
      },
    );
    const remediationStatus =
      await readJson<UpdateRemediationStatusReport>(remediationStatusResponse);

    expect(preflightResponse.status).toBe(200);
    expect(preflight.impact?.remediations).toEqual(["local-knowledge-reindex-required"]);
    expect(remediationStatusResponse.status).toBe(200);
    expect(remediationStatus).toMatchObject({
      targetVersion,
      overallStatus: "not-required",
      updateCanComplete: true,
      affectedFeatures: [
        {
          featureId: "local-knowledge",
          label: "Local Knowledge",
          state: "ready",
        },
      ],
    });
    expect(remediationStatus.actions[0]).toMatchObject({
      actionId: "local-knowledge-reindex:local-knowledge",
      status: "not-needed",
      required: false,
      scopeCounts: { capsules: 0, documents: 0, vectors: 0 },
      message: "No Local Knowledge capsules are present.",
    });
  });
});
