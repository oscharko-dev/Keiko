import { installationDenialCause } from "./launch-directory.js";
import {
  chatAuthorityFixture,
  CHAT_AUTHORITY_TEST_NOW,
} from "./editor/chatAuthority.test-support.js";
import { JIRA_DEFAULT_CATALOG_TOOLS } from "./atlassian/jiraChatCatalogRuntime.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  unlinkSync,
  symlinkSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { withGitIndexTransaction } from "@oscharko-dev/keiko-workspace/internal/git-index";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceFs, WorkspaceInfo, WorkspaceStat } from "@oscharko-dev/keiko-workspace";
import type {
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  MemoryAuditEvent,
  MemoryId,
  MemoryRecord,
  MemoryUserId,
  WorkspaceManifest,
} from "@oscharko-dev/keiko-contracts";
import { ATLASSIAN_CONNECTOR_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { DEFAULT_CONTEXT_PROFILE } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { composeCodingContextConnectors } from "./coding-context/codingContextRoutes.js";
import { gitHubCodeContextPortFor } from "./coding-context/githubIssueReaderAuthorization.js";
import * as gatewayCache from "./gateway-instance-cache.js";
import * as verifiedCommitComposition from "./coding-runtime/productionVerifiedCommitDependencies.js";
import * as draftDeliveryComposition from "./coding-runtime/productionDraftDeliveryDependencies.js";
import * as codingIssueIntake from "./coding-context/codingRuntimeIssueIntake.js";
import {
  resolveMemoryCaptureAutonomyMode,
  resolvePersistedMemoryAutonomyMode,
} from "./memory-capture-policy.js";
import { listMemoryAuditDays, readVerifiedMemoryAuditDay } from "./memory-audit-ledger.js";
import { deriveRepositoryId } from "./task-workspace/naming.js";
import { resolveAtlassianActionApprovalRegistry } from "./atlassian/actionApprovals.js";
import { resolveAtlassianSyncJobRegistry } from "./atlassian/syncService.js";
import { closeFileServerLogSinks, createFileServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  addSourceToCapsule,
  createCapsule,
  createDefaultParserRegistry,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  runIndexingJob,
  searchVectorsForScope,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  GatewayConfig,
  ModelCapability,
  ModelProviderConfig,
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import {
  buildRedactor,
  buildUiHandlerDeps,
  liveEgressReader,
  currentContextProfileForModel,
  currentConversationReady,
  currentConversationReadinessObservation,
  currentConversationReadinessPresentation,
  createLiveCodingChildModelPortFactory,
  createOperatorProvisioningQualification,
  currentGatewayEgressConfig,
  currentRedactionSecrets,
  disposeRuntimeServicesRecorded,
  ensureManagedTaskWorkspaceIdentity,
  reconcileTaskWorkspacesAtStartup,
  redactEvidenceString,
  updateCandidateGate,
  TeardownFaults,
  type UiHandlerDeps,
} from "./deps.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  defaultServerDiagnosticSink,
  type ServerDiagnosticRecord,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import type { WorkspaceReconciliationService } from "./task-workspace/types.js";
import { currentOpenSseStreamCount } from "./sse-write.js";
import { createWorkspaceWatchService } from "./editor/watch/workspaceWatchService.js";
import type {
  WorkspaceInstance,
  WorkspaceReconciliationReport,
} from "@oscharko-dev/keiko-contracts";
import { TASK_WORKSPACE_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import {
  createDefaultEmbeddingCapability,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import type { ServerLogEvent } from "./observability/index.js";
import { modelIdEvidence } from "./observability/model-id-evidence.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { DatabaseSync } from "node:sqlite";
import { buildCspHeader } from "./csp.js";
import { UI_HOST } from "./server.js";
import { startUiTestServer } from "./ui-test-server/_support.js";
import { createPairingHold } from "./coding-app-session/pairingHold.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import type { DapProductionProvisioning } from "./editor/dap/dapProductionService.js";
import type { ManagedLspControlService } from "./editor/lsp/managedLspControl.js";
import { createWorkspaceScriptTrustService } from "./workspace-script-trust.js";
import { buildBinding } from "./task-workspace/binding.js";
import { assertManagedRootOwned } from "./task-workspace/managed-root.js";
import { inspectManagedGitdirIdentity } from "./task-workspace/gitdir-identity.js";
import type { WorkspaceProvisioningService } from "./task-workspace/types.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { RuntimeShutdownCleanup } from "./deps-activity.js";
import { createCodingSafeActivityProjection } from "./coding-runtime/codingSafeActivityProjection.js";
import { createCodingRuntimeRunStore } from "./coding-runtime/codingRuntimeSnapshotStore.js";
import { githubComOrigin, githubOriginDigest } from "./github/repositoryOrigin.js";
import { resolvePrDescriptionApplicationServiceForContext } from "./gitDelivery/prDescriptionRoutes.js";
import { createUpdateRemediationManager } from "./update-remediation.js";
import { createUpdateLocalStateManager } from "./update-local-state.js";
import { strictRedactor } from "./content-redactor.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import * as mcpNativeProcessOwner from "./mcpNativeProcessOwner.js";
import * as keikoTools from "@oscharko-dev/keiko-tools";
import { processServerLogSink } from "./process-log-sink.js";
import { signalGitTree } from "@oscharko-dev/keiko-git";

const OCTO_REPO_DIGEST = githubOriginDigest(githubComOrigin("octo/repo"));

// The routes here are human routes: requests come from one paired browser (ADR-0141 D2).
const pairedBrowser = createPairedBrowserFixture();

const tmpDirs: string[] = [];

describe("redactEvidenceString", () => {
  it("fails closed when the evidence redactor returns a non-string value", () => {
    expect(() => redactEvidenceString(() => ({ raw: true }), "secret-value")).toThrow(TypeError);
  });

  it("returns the validated redacted string", () => {
    expect(redactEvidenceString(() => "[REDACTED]", "secret-value")).toBe("[REDACTED]");
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}

function seedShutdownRecoveries(uiDbPath: string): void {
  using db = new DatabaseSync(uiDbPath);
  const runs = createCodingRuntimeRunStore(db);
  const at = "2026-12-12T00:00:00.000Z";
  const digest = "a".repeat(64);
  for (const slot of [0, 4]) {
    runs.create(
      {
        schemaVersion: "1",
        runId: `run-shutdown-${String(slot)}`,
        state: "starting",
        revision: 0,
        requestedMode: "governed-assist",
        runtimeSource: "keiko-sidecar",
        modelSource: "keiko-model-gateway",
        createdAt: at,
        updatedAt: at,
        taskDigest: digest,
        workspaceDigest: digest,
        operatorDigest: digest,
        authorityDigest: digest,
        bindingDigest: digest,
        provenanceDigest: digest,
        patchByteCount: 0,
        modelRequestCount: 0,
      },
      slot,
    );
  }
}

function snapshotWorkspace(): WorkspaceInfo {
  const root = tmp("snapshot-composition-");
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: "/nonexistent",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "source.txt"), "transient snapshot content\n");
  git("add", "source.txt");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  writeFileSync(join(root, "source.txt"), "changed transient snapshot content\n");
  git("commit", "-qam", "change");
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

function isolatedMemoryEnv(env: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { ...env, KEIKO_MEMORY_DIR: tmp("deps-memory-") };
}

function memoryAuditFixture(): MemoryRecord {
  return {
    id: "memory-audit-restart" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "user", userId: "memory-audit-user" as MemoryUserId },
    type: "preference",
    body: "Restart audit fixture.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_750_000_000_000,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: 1_750_000_000_000 },
    status: "proposed",
    pinned: false,
    tags: [],
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
  };
}

function requiredMemoryVault(deps: UiHandlerDeps): NonNullable<UiHandlerDeps["memoryVault"]> {
  if (deps.memoryVault === undefined) {
    throw new TypeError("Expected production memory vault wiring.");
  }
  return deps.memoryVault;
}

function memoryAuditEvents(deps: UiHandlerDeps): readonly MemoryAuditEvent[] {
  const { evidenceStore } = deps;
  return listMemoryAuditDays(evidenceStore, 0).flatMap(([day, indices]) =>
    readVerifiedMemoryAuditDay(evidenceStore, day, indices),
  );
}

function operatorDapDocument(): Record<string, unknown> {
  const artifact = (name: string, capsulePath: string): Record<string, string> => ({
    hostPath: `/operator/runtime/${name}`,
    approvedRoot: "/operator/runtime",
    capsulePath,
  });
  return {
    schemaVersion: 1,
    adapter: {
      executableName: "js-debug",
      executableArgs: ["--server=/run/keiko-debug/dap.sock"],
      trustedRoots: ["/operator/runtime"],
      approvedPath: "/operator/runtime:/usr/bin",
    },
    launch: {
      adapterApprovedRoot: "/operator/runtime",
      node: artifact("node", "/opt/keiko-runtime/node"),
      npm: artifact("npm", "/opt/keiko-runtime/npm"),
      shell: artifact("shell", "/opt/keiko-runtime/shell"),
      npmUserConfig: artifact("npm-user", "/opt/keiko-debug/npm-user-config"),
      npmGlobalConfig: artifact("npm-global", "/opt/keiko-debug/npm-global-config"),
      backend: artifact("bwrap", "/opt/keiko-backend/bwrap"),
      runtimeClosure: [artifact("runtime-lib", "/opt/keiko-runtime/lib")],
    },
  };
}

describe("portable updater startup recovery composition", () => {
  it.each([
    ["corrupt", "{broken"],
    ["incompatible", JSON.stringify({ schemaVersion: 999 })],
  ])("surfaces %s runtime state through the non-throwing recovery port", async (_kind, raw) => {
    const stateDir = tmp("keiko-update-recovery-composition-");
    mkdirSync(join(stateDir, "updates"), { recursive: true });
    writeFileSync(join(stateDir, "updates", "runtime-state.json"), raw, "utf8");
    // The trace of an unfinished update: without one a damaged record counts as missing.
    writeFileSync(join(stateDir, "updates", "update-session.lock"), "", "utf8");

    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("keiko-update-recovery-evidence-"),
      env: { KEIKO_STATE_DIR: stateDir },
      store: createInMemoryUiStore(),
    });
    try {
      const recovery = deps.updateStartupRecovery;
      expect(recovery).toBeDefined();
      await expect(
        recovery?.reconcile({
          phase: "pre-listen",
          current: {
            pid: process.pid,
            launchId: "ab".repeat(16),
            host: "127.0.0.1",
            port: 1983,
            version: "0.3.17",
          },
        }),
      ).resolves.toMatchObject({ status: "recovery-required", reason: _kind });
    } finally {
      await deps.dispose?.();
    }
  });
});

it("starts the BFF and inspects MCP without attesting a native stdio owner", async () => {
  const discover = vi
    .spyOn(mcpNativeProcessOwner, "discoverMcpNativeProcessOwner")
    .mockImplementation(() => {
      throw new Error("Unexpected native attestation during startup");
    });
  try {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("mcp-owner-evidence-"),
      env: { KEIKO_STATE_DIR: tmp("mcp-owner-state-") },
      store: createInMemoryUiStore(),
    });
    try {
      expect(deps.mcpConnections?.inspect("startup-inspection")).toEqual([]);
      expect(discover).not.toHaveBeenCalled();
    } finally {
      await deps.dispose?.();
    }
  } finally {
    discover.mockRestore();
  }
});

it("ends an abandoned Git transfer on Windows with the verified tree kill", async () => {
  const ended: unknown[] = [];
  const kill = vi.spyOn(keikoTools, "nodeWindowsTreeKill").mockImplementation((pid) => {
    ended.push(pid);
    return ended.length === 1 ? "succeeded" : "failed";
  });
  const logged = vi.spyOn(processServerLogSink(), "write").mockImplementation(() => undefined);
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("git-tree-evidence-"),
    env: { KEIKO_UI_DATA_DIR: tmp("git-tree-state-") },
    store: createInMemoryUiStore(),
  });
  try {
    const child = { pid: 4242, kill: vi.fn() };
    signalGitTree(
      child as unknown as Parameters<typeof signalGitTree>[0],
      "SIGTERM",
      "timeout",
      "win32",
    );
    expect(ended).toEqual([4242]);
    expect(child.kill).not.toHaveBeenCalled();
    const terminated = (): unknown[] =>
      logged.mock.calls.map(([event]) => event).filter(({ op }) => op === "command.terminated");
    expect(terminated()).toEqual([]);

    // A transfer that could not be ended keeps running: that is said, and the child still signalled.
    signalGitTree(
      child as unknown as Parameters<typeof signalGitTree>[0],
      "SIGKILL",
      "timeout",
      "win32",
    );
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(terminated()).toMatchObject([
      { extra: { reason: "timeout", childPid: 4242, windowsTreeKill: "failed" } },
    ]);
  } finally {
    logged.mockRestore();
    kill.mockRestore();
    await deps.dispose?.();
  }
});

it("signs the Git locks Keiko takes with records in its own state folder", async () => {
  const stateDir = tmp("git-lock-state-");
  const repository = tmp("git-lock-repository-");
  execFileSync("git", ["init", "-q", repository]);
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("git-lock-evidence-"),
    env: { KEIKO_UI_DATA_DIR: stateDir, KEIKO_STATE_DIR: stateDir },
    store: createInMemoryUiStore(),
  });
  try {
    const held = await withGitIndexTransaction(
      repository,
      () =>
        Promise.resolve({
          lock: readFileSync(join(repository, ".git", "index.lock"), "utf8"),
          records: readdirSync(join(stateDir, "git-locks")),
        }),
      () => false,
    );
    expect(held.records).toEqual([held.lock.split(" ")[2]]);
  } finally {
    await deps.dispose?.();
  }
});

// While pairing is held no new browser can connect, so the composed registry must not end the
// connected one by inactivity: this pins that the deps graph hands it the hold.
it.each([
  { held: true, stays: true },
  { held: false, stays: false },
])("keeps a connected browser past the idle limit while pairing is held: %j", async (input) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pairingHold = createPairingHold();
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("pairing-hold-evidence-"),
    env: { KEIKO_STATE_DIR: tmp("pairing-hold-state-") },
    store: createInMemoryUiStore(),
    pairingHold,
    sessionPairingPort: createFakeSessionPairingPort(),
  });
  try {
    const channel = deps.codingAppSessionChannel;
    const paired = channel?.pair(fakePairingRequestBody({ issuedAtMs: Date.now() }));
    if (paired?.paired !== true) throw new Error("fixture-not-paired");
    if (input.held) pairingHold.hold("run-a");
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    expect(channel?.signOut(paired.cookieToken)).toBe(input.stays);
  } finally {
    vi.useRealTimers();
    await deps.dispose?.();
  }
});

describe("the repository credential relay of the deps graph (#4522)", () => {
  it("composes one relay whose upstream leaves through Keiko's own egress and never reaches its own port", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("keiko-repository-relay-deps-evidence-"),
      env: { KEIKO_STATE_DIR: tmp("keiko-repository-relay-deps-state-") },
      store: createInMemoryUiStore(),
    });
    try {
      const relay = deps.repositoryRelay;
      expect(relay).toBeDefined();
      // The egress policy refuses a denied loopback port before any connection is made.
      await expect(
        relay?.upstream("http://127.0.0.1:9/a.pom", {
          method: "GET",
          headers: {},
          signal: AbortSignal.timeout(5_000),
          correlationId: "relay-run",
          deniedLoopbackPorts: [9],
          allowPrivateNetwork: true,
          allowLoopback: true,
        }),
      ).rejects.toBeDefined();
    } finally {
      await deps.dispose?.();
    }
  });
});

describe("composed clocks", () => {
  // PR #4515 CI: the composed approval registry kept the real Date.now while a test had set the
  // system time, so a Jira read grant issued on that clock expired early on a slow runner.
  it("reads the clock at each check, so the composed approval registry follows a replaced clock", async () => {
    vi.useRealTimers();
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("keiko-composed-clock-evidence-"),
      env: { KEIKO_STATE_DIR: tmp("keiko-composed-clock-state-") },
      store: createInMemoryUiStore(),
    });
    try {
      const registry = deps.atlassianActionApprovalRegistry;
      if (registry === undefined) throw new TypeError("Missing approval registry");
      const requestedAt = 1_700_000_000_000;
      vi.setSystemTime(requestedAt);
      const approval = {
        schemaVersion: "1",
        approvalId: "composed-clock",
        connectorId: "cred-abc",
        provider: "jira",
        actionType: "create-issue",
        actionClass: "connector-write",
        requiredScope: "issue-tracker.write",
        risk: "high",
        reviewReason: "deterministic-risk-approval-required",
        targetRef: "PROJ",
        correlationId: "corr-composed-clock",
        requestedAt,
        expiresAt: requestedAt + 60_000,
      } as const;
      expect(
        registry.create({
          approval,
          authority: { runId: "run-1", envelopeDigest: "d".repeat(64), workspaceRoot: "/repo" },
          authRef: "atlassian-cred:AbCdEfGhIjKlMnOpQrStUv",
          payload: {
            kind: "write-action",
            action: { type: "create-issue", projectKey: "PROJ", issueTypeId: "1", summary: "s" },
          },
        }).ok,
      ).toBe(true);
      vi.setSystemTime(requestedAt + 59_999);
      expect(registry.get("composed-clock")).toBeDefined();
      vi.setSystemTime(requestedAt + 60_000);
      expect(registry.get("composed-clock")).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await deps.dispose?.();
    }
  });
});

describe("update candidate remediation gate", () => {
  it("blocks an immutable candidate while migration review is required", () => {
    const stateDir = tmp("keiko-update-candidate-gate-");
    const remediation = createUpdateRemediationManager({
      localState: createUpdateLocalStateManager({ stateDir }),
    });
    const gate = updateCandidateGate(remediation);

    expect(() => {
      gate(
        {
          schemaVersion: "1",
          candidateId: "candidate-reviewed",
          currentVersion: "0.3.17",
          targetVersion: "0.3.18",
          channel: "stable",
          install: {
            packageName: "@oscharko-dev/keiko",
            installKind: "package-manager",
            packageManager: "npm",
            installIdentitySha256: "a".repeat(64),
          },
          release: { source: "github-release", tag: "v0.3.18" },
          releaseImpactDigest: "b".repeat(64),
          issuedAt: "2026-09-10T12:00:00.000Z",
          expiresAt: "2026-09-10T12:10:00.000Z",
        },
        {
          stateImpact: [
            {
              store: "config",
              description: "Configuration migration requires review.",
              remediation: "migration-required",
              userActionRequired: true,
            },
          ],
        },
      );
    }).toThrow(
      expect.objectContaining({
        code: "UPDATE_REMEDIATION_REQUIRED",
        status: 409,
      }),
    );
  });
});

function qualifiedOperatorDapDocument(): {
  readonly document: Record<string, unknown>;
  readonly nodePath: string;
} {
  const approvedRoot = tmp("dap-qualified-artifacts-");
  const artifact = (name: string, capsulePath: string): Record<string, string> => ({
    hostPath: join(approvedRoot, name),
    approvedRoot,
    capsulePath,
  });
  for (const name of ["js-debug", "node", "npm", "shell", "bwrap"]) {
    const path = join(approvedRoot, name);
    writeFileSync(path, name, "utf8");
    chmodSync(path, 0o700);
  }
  writeFileSync(join(approvedRoot, "npm-user"), "", "utf8");
  writeFileSync(join(approvedRoot, "npm-global"), "", "utf8");
  writeFileSync(join(approvedRoot, "runtime-lib"), "runtime", "utf8");
  return {
    nodePath: join(approvedRoot, "node"),
    document: {
      schemaVersion: 1,
      adapter: {
        executableName: "js-debug",
        executableArgs: ["--server=/run/keiko-debug/dap.sock"],
        trustedRoots: [approvedRoot],
        approvedPath: approvedRoot,
      },
      launch: {
        adapterApprovedRoot: approvedRoot,
        node: artifact("node", "/opt/keiko-runtime/node"),
        npm: artifact("npm", "/opt/keiko-runtime/npm"),
        shell: artifact("shell", "/opt/keiko-runtime/shell"),
        npmUserConfig: artifact("npm-user", "/opt/keiko-debug/npm-user-config"),
        npmGlobalConfig: artifact("npm-global", "/opt/keiko-debug/npm-global-config"),
        backend: artifact("bwrap", "/opt/keiko-backend/bwrap"),
        runtimeClosure: [artifact("runtime-lib", "/opt/keiko-runtime/lib")],
      },
    },
  };
}

function realWorkspaceFs(): WorkspaceFs {
  return {
    readFileUtf8: (absolutePath): string => readFileSync(absolutePath, "utf8"),
    stat: (absolutePath): WorkspaceStat => {
      const stats = statSync(absolutePath);
      return {
        size: stats.size,
        isFile: stats.isFile(),
        isDirectory: stats.isDirectory(),
        isSymbolicLink: lstatSync(absolutePath).isSymbolicLink(),
        hardLinkCount: stats.nlink,
        mtimeMs: stats.mtimeMs,
      };
    },
    readDir: (absolutePath) =>
      readdirSync(absolutePath, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
        isSymbolicLink: entry.isSymbolicLink(),
      })),
    realPath: (absolutePath): string => realpathSync(absolutePath),
    exists: (absolutePath): boolean => {
      try {
        return statSync(absolutePath, { throwIfNoEntry: false }) !== undefined;
      } catch {
        return false;
      }
    },
    readFileBytes: (absolutePath, maxBytes): Promise<Uint8Array> => {
      const bytes = readFileSync(absolutePath);
      return Promise.resolve(bytes.subarray(0, Math.max(0, Math.floor(maxBytes))));
    },
  };
}

function managedWorkspaceInstance(
  repositoryRoot: string,
  managedRoot: string,
  // #3347 managed-worktree identity: resolveManagedWorkspaceRootAccess re-proves a real Git
  // linked-worktree pointer instead of trusting a path shape, so a caller that actually reaches
  // that resolver (verificationRunner.discover, provisioning.provision) must construct a genuine
  // `git worktree add` linkage and pass its real inspectManagedGitdirIdentity() result here. The
  // placeholder default keeps the other two callers below unchanged -- they exercise
  // ensureManagedTaskWorkspaceIdentity/workspaceScriptTrust directly and never validate this field.
  gitdirIdentity = "gitdir-identity",
): WorkspaceInstance {
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    workspaceId: "workspace-1",
    taskId: "coding-workbench-dev",
    repositoryId: "repo-1",
    repositoryRoot,
    baseBranch: "dev",
    taskBranch: "keiko/task/coding-workbench-dev",
    managedWorktreePath: managedRoot,
    gitdirIdentity,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: "workspace-1",
  };
}

function injectedProvisioning(instance: WorkspaceInstance): WorkspaceProvisioningService {
  const result = { instance, binding: buildBinding(instance), created: true } as const;
  return {
    provision: () => Promise.resolve(result),
    activate: () => Promise.resolve(result),
    getInstance: (workspaceId) => (workspaceId === instance.workspaceId ? instance : undefined),
  };
}

function requiredWorkspaceProvisioning(deps: UiHandlerDeps): WorkspaceProvisioningService {
  if (deps.workspaceProvisioning === undefined) throw new Error("workspace provisioning missing");
  return deps.workspaceProvisioning;
}

function requiredWorkspaceTrust(
  deps: UiHandlerDeps,
): NonNullable<UiHandlerDeps["workspaceScriptTrust"]> {
  if (deps.workspaceScriptTrust === undefined) throw new Error("workspace trust missing");
  return deps.workspaceScriptTrust;
}

function requiredManifestRootRef(store: UiStore, projectPath: string): string {
  const rootRef = store.findWorkspaceManifestRecordByProject(projectPath)?.rootProjects[0]?.rootRef;
  if (rootRef === undefined) throw new Error("manifest root missing");
  return rootRef;
}

function deterministicVector(input: string, dimensions: number): Float32Array {
  const vector = new Float32Array(dimensions);
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  vector[0] = input.length;
  for (let i = 1; i < dimensions; i += 1) {
    vector[i] = ((hash + i * 7) & 0xffff) / 0xffff;
  }
  return vector;
}

function localKnowledgeAdapter(dimensions = 1536): OpenAIEmbeddingAdapter {
  const responder = (request: OpenAIEmbeddingRequest): OpenAIEmbeddingOutcome => ({
    ok: true,
    value: {
      vector: deterministicVector(request.input, dimensions),
      modelId: request.modelId,
    },
  });
  return {
    endpoint: "https://example.test/v1",
    apiKey: ["sk-", "test"].join(""),
    request: async (request): Promise<OpenAIEmbeddingOutcome> =>
      Promise.resolve(responder(request)),
  };
}

async function drain<T>(stream: AsyncIterable<T>): Promise<readonly T[]> {
  const out: T[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

// Every table and column whose text holds the needle, as `table.column`, sorted.
function plaintextColumnsHolding(db: DatabaseSync, needle: string): readonly string[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    readonly name: string;
  }[];
  return tables
    .flatMap(({ name: table }) => {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as {
        readonly name: string;
      }[];
      return columns
        .filter(({ name: column }) =>
          db
            .prepare(
              `SELECT 1 FROM "${table}" WHERE instr(CAST("${column}" AS TEXT), :needle) > 0 LIMIT 1`,
            )
            .get({ needle }),
        )
        .map(({ name: column }) => `${table}.${column}`);
    })
    .sort((left, right) => left.localeCompare(right));
}

function readAllStoreBytes(dbPath: string): Buffer {
  const chunks: Buffer[] = [];
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(path)) chunks.push(readFileSync(path));
  }
  return Buffer.concat(chunks);
}

function chatCapability(
  modelId: string,
  contextWindow: number,
  maxOutputTokens: number,
  costClass: "low" | "medium" | "high" = "medium",
): ModelCapability {
  return {
    id: modelId,
    kind: "chat",
    contextWindow,
    maxOutputTokens,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass,
    latencyClass: "standard",
    throughputHint: "fixture",
    preferredUseCases: ["Chat"],
    knownLimitations: [],
  };
}

function codingCapability(modelId: string): ModelCapability {
  return {
    ...chatCapability(modelId, 128_000, 4_096),
    preferredUseCases: ["Coding"],
  };
}

function verifiedCodingCapability(provider: ModelProviderConfig): ModelCapability {
  return {
    ...codingCapability(provider.modelId),
    toolCallingVerification: {
      status: "verified",
      checkedAt: new Date().toISOString(),
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: toolCallingConfigurationFingerprint(provider),
    },
  };
}

function gatewayConfigWithCapabilities(
  capabilities: readonly ReturnType<typeof chatCapability>[],
): string {
  return JSON.stringify({
    providers: capabilities.map((capability) => ({
      modelId: capability.id,
      baseUrl: `https://${capability.id}.example.invalid/openai/v1`,
      apiKey: "fake-test-key",
      timeoutMs: 30000,
      maxRetries: 2,
      retryBaseDelayMs: 500,
    })),
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
    capabilities,
  });
}

function parsedGatewayConfigWithCapabilities(
  capabilities: readonly ReturnType<typeof chatCapability>[],
): GatewayConfig {
  return {
    providers: capabilities.map((capability) => ({
      modelId: capability.id,
      baseUrl: `https://${capability.id}.example.invalid/openai/v1`,
      apiKey: "fake-test-key",
      timeoutMs: 30000,
      maxRetries: 2,
      retryBaseDelayMs: 500,
    })),
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
    capabilities,
  };
}

describe("buildRedactor", () => {
  it("scrubs non-pattern secret values from sensitive environment variables", () => {
    const secret = ["CORPSECRET_", "123456789"].join("");
    const redactor = buildRedactor({ KEIKO_DEFAULT_API_KEY: secret });
    expect(redactor({ message: `token=${secret}` })).toEqual({ message: "token=[REDACTED]" });
  });

  it("scrubs Figma access tokens from env and local gateway config", () => {
    const envToken = "figd_env-redaction-token";
    const configToken = "figd_config-redaction-token";
    const config = parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat-model",
          baseUrl: "https://models.example.invalid/openai/v1",
          apiKey: "fake-test-key",
          timeoutMs: 30000,
          maxRetries: 2,
          retryBaseDelayMs: 500,
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      figma: { accessToken: configToken },
    });
    const redactor = buildRedactor({ FIGMA_ACCESS_TOKEN: envToken }, config);

    expect(redactor({ env: envToken, config: configToken })).toEqual({
      env: "[REDACTED]",
      config: "[REDACTED]",
    });
  });
});

describe("buildUiHandlerDeps — UiStore wiring (ADR-0013)", () => {
  it("keeps snapshot content scoped to one live server composition and discards it on disposal", async () => {
    const workspace = snapshotWorkspace();
    const stateA = tmp("snapshot-state-a-");
    const stateB = tmp("snapshot-state-b-");
    const depsA = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(stateA, "evidence"),
      env: {},
      uiDbPath: join(stateA, "keiko-ui.db"),
    });
    // #3897: a readiness fetch seam handed to the builder reaches the built dependencies, so a
    // fixture can answer the automatic conversation probe that starts during construction.
    const readinessFetch: typeof fetch = () => Promise.reject(new Error("seam-only"));
    const seamed = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(stateA, "evidence-seamed"),
      env: {},
      uiDbPath: join(stateA, "keiko-ui-seamed.db"),
      gatewayReadinessFetch: readinessFetch,
    });
    expect(seamed.gatewayReadinessFetch).toBe(readinessFetch);
    expect(depsA.gatewayReadinessFetch).toBeUndefined();
    await seamed.dispose?.();
    const depsB = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(stateB, "evidence"),
      env: {},
      uiDbPath: join(stateB, "keiko-ui.db"),
    });
    const a = depsA.gitChangeSnapshotService;
    const b = depsB.gitChangeSnapshotService;
    try {
      if (a === undefined || b === undefined) throw new Error("snapshot service not composed");
      const input = {
        workspace,
        baseRef: "main",
        headRef: "feature",
        accessScope: {},
        correlationId: "snapshot-composition",
      };
      const first = await a.capture(input);
      const second = await b.capture(input);
      if (first.reference === undefined || second.reference === undefined)
        throw new Error("snapshot capture failed");
      expect(a.read(first.reference, input.accessScope, input.correlationId)).toBeDefined();
      expect(b.read(first.reference, input.accessScope, input.correlationId)).toBeUndefined();
      await depsA.dispose?.();
      expect(a.read(first.reference, input.accessScope, input.correlationId)).toBeUndefined();
      expect(b.read(second.reference, input.accessScope, input.correlationId)).toBeDefined();
    } finally {
      await depsA.dispose?.();
      await depsB.dispose?.();
    }
  });

  it("uses the injected store unchanged when supplied", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {},
      store,
    });
    expect(deps.store).toBe(store);
    expect(deps.managedLspControl).toBeDefined();
    expect(deps.voiceRecapContentAttestations).toBeDefined();
  }, 15000);

  // AGENTS.md §8 Rule 2, learned the hard way (run 9, 2026-09-10): when this process goes away, the
  // activity log used to show only what a shutdown LEAVES BEHIND — streams closing, an aborted
  // gateway call, a run settling as "cancelled" — and nothing saying a shutdown had begun. The cause
  // lived in the dev runner's console, which a customer does not have. These two lines bracket the
  // teardown under one correlation id and say what was live when it started.
  it("brackets its own teardown with body-free shutdown evidence", async (): Promise<void> => {
    const records: ServerLogEvent[] = [];
    const stateDir = tmp("shutdown-evidence-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("shutdown-evidence-ev-"),
      env: {},
      uiDbPath: join(stateDir, "keiko-ui.db"),
      activityLog: { write: (event: ServerLogEvent): void => void records.push(event) },
    });

    // The module-level counter is whatever other suites left open; the line must carry exactly it.
    const openStreamsAtTeardown = currentOpenSseStreamCount();
    await deps.dispose?.();

    const shutdown = records.filter((event) => event.op === "server.runtime.shutdown");
    expect(shutdown).toHaveLength(2);
    expect(shutdown[0]).toMatchObject({
      level: "info",
      category: "process",
      extra: {
        state: "started",
        activeRunCount: 0,
        openSseStreamCount: openStreamsAtTeardown,
        completeness: "complete",
        loss: "none",
      },
    });
    expect(shutdown[1]).toMatchObject({
      level: "info",
      category: "process",
      extra: {
        state: "completed",
        // What the teardown achieved, not "the call did not throw": this composition has a control
        // plane with no live run, so its shutdown ends cleanly (owner review, PR #3452).
        runtimeShutdown: "ended",
        // The cleanup's own disposition rides on the same line, so a rejecting cleanup can never
        // leave only the `started` half behind (CodeRabbit review, 2026-09-10).
        cleanup: "completed",
        durationMs: expect.any(Number) as unknown,
        completeness: "complete",
        loss: "none",
      },
    });
    // One id joins the pair, so `keiko support analyze --correlation-id <id>` reads the teardown.
    expect(shutdown[0]?.correlationId).toBe(shutdown[1]?.correlationId);
    expect(shutdown[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(JSON.stringify(shutdown)).not.toContain(stateDir);
  }, 15000);

  it("disposes an idle graph after its public UI store closes", async () => {
    const records: ServerLogEvent[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("public-store-shutdown-evidence-"),
      env: {},
      uiDbPath: join(tmp("public-store-shutdown-"), "keiko-ui.db"),
      activityLog: { write: (event): void => void records.push(event) },
    });
    if (deps.mcpConnections === undefined || deps.gitChangeSnapshotService === undefined)
      throw new Error("Expected the server's cleanup services");
    const closeMcp = vi.spyOn(deps.mcpConnections, "close");
    const closeSnapshot = vi.spyOn(deps.gitChangeSnapshotService, "close");
    deps.store.close();
    expect(() => deps.store.listProjects()).toThrow();
    await expect(deps.dispose?.()).resolves.toBeUndefined();
    expect(closeMcp).toHaveBeenCalledOnce();
    expect(closeSnapshot).toHaveBeenCalledOnce();

    const shutdown = records.filter((event) => event.op === "server.runtime.shutdown");
    expect(shutdown).toMatchObject([
      { extra: { state: "started", activeRunCount: 0 } },
      {
        extra: {
          state: "completed",
          activeRunCount: 0,
          runtimeShutdown: "ended",
          cleanup: "completed",
        },
      },
    ]);
    expect(shutdown[0]?.correlationId).toBe(shutdown[1]?.correlationId);
  });

  it.each([
    ["open", false],
    ["closed", true],
  ] as const)(
    "counts no run an earlier process left as active, with the public store %s",
    async (_label, closeFirst) => {
      const records: ServerLogEvent[] = [];
      const options = {
        configPath: undefined,
        evidenceDir: tmp("shutdown-recovery-evidence-"),
        env: { KEIKO_PARALLEL_SESSION_LIMIT: "1" },
        uiDbPath: join(tmp("shutdown-recovery-db-"), "keiko-ui.db"),
      };
      await buildUiHandlerDeps(options).dispose?.();
      seedShutdownRecoveries(options.uiDbPath);
      const deps = buildUiHandlerDeps({
        ...options,
        activityLog: { write: (event): void => void records.push(event) },
      });
      for (const runId of ["run-shutdown-0", "run-shutdown-4"]) {
        expect(deps.codingRuntimeSnapshotStore?.get(runId)).toMatchObject({
          runId,
          state: "recovery-required",
        });
      }
      if (closeFirst) deps.store.close();
      await expect(deps.dispose?.()).resolves.toBeUndefined();
      const shutdown = records.filter((event) => event.op === "server.runtime.shutdown");
      expect(shutdown).toMatchObject([
        { extra: { state: "started", activeRunCount: 0 } },
        {
          extra: {
            state: "completed",
            activeRunCount: 0,
            runtimeShutdown: "ended",
            cleanup: "completed",
          },
        },
      ]);
      expect(shutdown[0]?.correlationId).toBe(shutdown[1]?.correlationId);
    },
  );

  // A process that owns its Activity Log (keiko ui, the dev BFF) wrote these shutdown lines after its
  // own close, so it exited with an active segment the next start recovered as an orphan, on every
  // restart of a live dev session. With the option set, dispose seals the segment as its last step.
  it("seals the Activity Log after the shutdown lines when the process owns it", async (): Promise<void> => {
    const stateDir = tmp("shutdown-seal-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("shutdown-seal-ev-"),
      env: {},
      uiDbPath: join(stateDir, "keiko-ui.db"),
      activityLog: createFileServerLogSink(stateDir),
      closeActivityLogOnDispose: true,
    });

    await deps.dispose?.();

    const names = readdirSync(join(stateDir, "logs"));
    expect(names.filter((name) => name.endsWith(".active.jsonl"))).toEqual([]);
    const segments = names.filter((name) => name.startsWith("activity-"));
    expect(segments).toHaveLength(1);
    const lines = readFileSync(join(stateDir, "logs", segments[0] ?? ""), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.op === "server.runtime.shutdown")).toHaveLength(2);
    expect(lines.at(-1)).toMatchObject({ op: "activity-log.segment.sealed", sealReason: "close" });
  }, 15000);

  it("leaves the Activity Log open for a caller that builds and disposes deps repeatedly", async (): Promise<void> => {
    const stateDir = tmp("shutdown-open-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("shutdown-open-ev-"),
      env: {},
      uiDbPath: join(stateDir, "keiko-ui.db"),
      activityLog: createFileServerLogSink(stateDir),
    });
    try {
      await deps.dispose?.();

      const active = readdirSync(join(stateDir, "logs")).filter((name) =>
        name.endsWith(".active.jsonl"),
      );
      expect(active).toHaveLength(1);
    } finally {
      closeFileServerLogSinks();
    }
  }, 15000);

  // #4068 (W9): the graph opened the memory vault's node:sqlite handle and never closed it, so
  // `dispose` left `keiko-memory.db` with its `-wal`/`-shm` siblings open. POSIX tolerates unlinking
  // an open file; Windows does not, so the state directory of a disposed graph could not be removed
  // and the WAL was never checkpointed. The closed handle is asserted on every OS; the removal is
  // the Windows-visible consequence.
  it("closes the memory vault it opened when the graph is disposed", async (): Promise<void> => {
    const stateDir = tmp("memory-vault-dispose-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("memory-vault-dispose-ev-"),
      env: { KEIKO_STATE_DIR: stateDir },
      uiDbPath: join(stateDir, "ui-db", "keiko-ui.db"),
    });
    const vault = deps.memoryVault;
    if (vault === undefined) throw new Error("memory vault not composed");
    expect(vault.listMemoryScopes()).toEqual([]);
    expect(existsSync(join(stateDir, "memory", "keiko-memory.db"))).toBe(true);

    await deps.dispose?.();

    expect(() => vault.listMemoryScopes()).toThrow();
    // A second dispose (SIGTERM plus the CLI's finally block) must not fault on the closed vault.
    await expect(deps.dispose?.()).resolves.toBeUndefined();
    expect(() => {
      rmSync(stateDir, { recursive: true, force: true });
    }).not.toThrow();
  }, 15000);

  // Owner review, PR #3452: the teardown's cleanup can fail on its own. Both branches of that failure
  // go through the helper the dispose closure runs in its `finally`, reproduced here in the same
  // shape: the faulted cleanup is recorded with its full body-free description either way, an earlier
  // failure is never masked, and the cleanup's own error surfaces when nothing else was failing.
  it("keeps the earlier failure when the cleanup also faults, and records why it faulted", async (): Promise<void> => {
    const records: RuntimeShutdownCleanup[] = [];
    const earlier = new Error("orchestrator shutdown failed");
    const cleanupError = new Error("cleanup failed", { cause: new TypeError("inner") });
    const teardown = async (): Promise<void> => {
      try {
        throw earlier;
      } finally {
        await disposeRuntimeServicesRecorded(
          () => Promise.reject(cleanupError),
          (cleanup): void => void records.push(cleanup),
          true,
        );
      }
    };

    await expect(teardown()).rejects.toBe(earlier);
    expect(records).toEqual([
      expect.objectContaining({
        cleanup: "faulted",
        errorClass: "Error",
        causeChain: ["TypeError"],
      }),
    ]);
  });

  it("surfaces the cleanup's own error when the shutdown itself succeeded", async (): Promise<void> => {
    const records: RuntimeShutdownCleanup[] = [];
    const cleanupError = new Error("cleanup failed");

    await expect(
      disposeRuntimeServicesRecorded(
        () => Promise.reject(cleanupError),
        (cleanup): void => void records.push(cleanup),
        false,
      ),
    ).rejects.toBe(cleanupError);
    expect(records).toEqual([expect.objectContaining({ cleanup: "faulted", errorClass: "Error" })]);
  });

  // Owner review, PR #3452: the two lines above exercise `recordRuntimeShutdown`'s warn-level
  // branch only through `disposeRuntimeServicesRecorded` called directly with a hand-rolled
  // record callback -- the level-selection branch inside `recordRuntimeShutdown` itself was never
  // driven through the composed `dispose()` a real process actually calls. This drives a teardown
  // step (`gitChangeSnapshotService.close`) that genuinely throws through `buildUiHandlerDeps`'s
  // own composed dispose(), so the warn level is proven from the seam a customer's process uses.
  it("marks the completion line a warning when a composed teardown step actually faults", async (): Promise<void> => {
    const records: ServerLogEvent[] = [];
    const stateDir = tmp("shutdown-fault-evidence-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("shutdown-fault-evidence-ev-"),
      env: {},
      uiDbPath: join(stateDir, "keiko-ui.db"),
      activityLog: { write: (event: ServerLogEvent): void => void records.push(event) },
    });
    if (deps.gitChangeSnapshotService === undefined) {
      throw new Error("snapshot service not composed");
    }
    const closeFailure = new Error("snapshot service close failed");
    const close = vi.spyOn(deps.gitChangeSnapshotService, "close").mockImplementation(() => {
      throw closeFailure;
    });

    let caught: unknown;
    try {
      await deps.dispose?.();
    } catch (error) {
      caught = error;
    } finally {
      close.mockRestore();
    }

    expect(caught).toBe(closeFailure);
    // Every later step still ran although the first one threw: the shared node:sqlite handle, which
    // the last step closes, is closed (CodeRabbit review, PR #3452).
    expect(() => {
      deps.store.listProjects();
    }).toThrow();
    const shutdown = records.filter((event) => event.op === "server.runtime.shutdown");
    expect(shutdown).toHaveLength(2);
    expect(shutdown[1]).toMatchObject({
      level: "warn",
      category: "process",
      extra: {
        state: "completed",
        cleanup: "faulted",
        errorClass: "Error",
        failedStepCount: 1,
        failedStepErrorClasses: ["Error"],
      },
    });
  }, 15000);

  // Owner review, PR #3452: when several steps fail, every failure survives in step order, the first
  // one leads the completion line, and the line names how many steps failed and their classes. One
  // failing step cannot tell "keep the first" from "keep the last"; two with different classes can.
  it("keeps every failed teardown step, the first one leading, when several steps fault", async (): Promise<void> => {
    const records: ServerLogEvent[] = [];
    const stateDir = tmp("shutdown-faults-evidence-");
    const workspaceWatchService = createWorkspaceWatchService();
    const watchFailure = new TypeError("watch service dispose failed");
    vi.spyOn(workspaceWatchService, "disposeAll").mockImplementation(() => {
      throw watchFailure;
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("shutdown-faults-evidence-ev-"),
      env: {},
      uiDbPath: join(stateDir, "keiko-ui.db"),
      workspaceWatchService,
      activityLog: { write: (event: ServerLogEvent): void => void records.push(event) },
    });
    if (deps.gitChangeSnapshotService === undefined) {
      throw new Error("snapshot service not composed");
    }
    const closeFailure = new Error("snapshot service close failed");
    const close = vi.spyOn(deps.gitChangeSnapshotService, "close").mockImplementation(() => {
      throw closeFailure;
    });

    let caught: unknown;
    try {
      await deps.dispose?.();
    } catch (error) {
      caught = error;
    } finally {
      close.mockRestore();
    }

    expect(caught).toBeInstanceOf(TeardownFaults);
    expect((caught as TeardownFaults).errors as unknown[]).toEqual([closeFailure, watchFailure]);
    // The steps after both failures still ran: the SQLite handle the last step closes is closed.
    expect(() => {
      deps.store.listProjects();
    }).toThrow();
    const completed = records.filter((event) => event.op === "server.runtime.shutdown")[1];
    expect(completed).toMatchObject({
      level: "warn",
      extra: {
        state: "completed",
        cleanup: "faulted",
        errorClass: "Error",
        failedStepCount: 2,
        failedStepErrorClasses: ["Error", "TypeError"],
      },
    });
  }, 15000);

  it("materializes the managed root before content-bearing routes classify ordinary roots", async (): Promise<void> => {
    const stateDir = tmp("managed-root-composition-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("managed-root-evidence-"),
      env: {},
      uiDbPath: join(stateDir, "keiko-ui.db"),
    });

    try {
      expect(deps.managedTaskWorkspaceRoot).toBe(join(stateDir, "task-workspaces"));
      expect(statSync(join(stateDir, "task-workspaces")).isDirectory()).toBe(true);
    } finally {
      await deps.dispose?.();
    }
  });

  it("gives a managed worktree its own exact trust identity from the selected root grant", async () => {
    // Production-shaped: `~/.keiko/ui/keiko-ui.db` puts the managed root below `.keiko`, a segment
    // the user-workspace deny list refuses as a workspace root. The derivation used to re-admit the
    // worktree through those rules and every trusted-repository bind on a default installation
    // failed PROVISIONING_FAILED (2026-09-10); a tmp root without the segment could not see it.
    const stateDir = join(tmp("managed-root-identity-"), ".keiko", "ui");
    mkdirSync(stateDir, { recursive: true });
    const repositoryRoot = tmp("managed-root-source-");
    const managedRoot = join(stateDir, "task-workspaces", "repo-1", "workspace-1");
    // This test reaches deps.verificationRunner.discover(managedRoot) below, which resolves
    // through resolveManagedWorkspaceRootAccess and therefore genuinely re-proves a Git linked
    // worktree pointer (#3347) -- a plain mkdir no longer admits, so build a real one.
    // assertManagedRootOwned must run BEFORE anything else touches "task-workspaces": a plain
    // recursive mkdir for the repo-1 subdirectory below would otherwise create it first with the
    // process umask's default mode, so buildUiHandlerDeps' own materializedManagedRoot call later
    // finds it "already exists" and never applies the 0700 mode + ownership marker this check needs.
    assertManagedRootOwned(join(stateDir, "task-workspaces"));
    execFileSync("git", ["init", "-q"], { cwd: repositoryRoot });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repositoryRoot });
    execFileSync("git", ["config", "user.name", "Keiko Test"], { cwd: repositoryRoot });
    const packageManifest = JSON.stringify({ name: "shared" });
    writeFileSync(join(repositoryRoot, "package.json"), packageManifest);
    execFileSync("git", ["add", "package.json"], { cwd: repositoryRoot });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repositoryRoot });
    mkdirSync(join(stateDir, "task-workspaces", "repo-1"), { recursive: true });
    execFileSync(
      "git",
      ["worktree", "add", "-q", "-b", "keiko/task/coding-workbench-dev", managedRoot, "HEAD"],
      { cwd: repositoryRoot },
    );
    writeFileSync(join(managedRoot, "package.json"), packageManifest);
    const gitdirInspection = inspectManagedGitdirIdentity(managedRoot, repositoryRoot);
    if (gitdirInspection === undefined) {
      throw new Error("fixture git worktree did not produce a resolvable gitdir identity");
    }
    const instance = managedWorkspaceInstance(
      repositoryRoot,
      managedRoot,
      gitdirInspection.identity,
    );
    const store = createInMemoryUiStore();
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("managed-root-identity-evidence-"),
      env: {},
      store,
      uiDbPath: join(stateDir, "keiko-ui.db"),
      workspaceProvisioning: injectedProvisioning(instance),
    });
    const trust = requiredWorkspaceTrust(deps);
    const provisioning = requiredWorkspaceProvisioning(deps);

    try {
      store.createProject(repositoryRoot);
      expect(trust.grant(repositoryRoot)).toEqual({ trusted: true });
      await provisioning.provision({
        repositoryRequestPath: repositoryRoot,
        taskId: instance.taskId,
        baseBranch: instance.baseBranch,
        requestedBy: "operator",
      });

      expect(store.findWorkspaceManifestRecordByProject(managedRoot)).toBeDefined();
      expect(trust.status(managedRoot)).toMatchObject({
        projectId: managedRoot,
        trust: "trusted",
        reason: "derived-from-trusted-root",
      });
      const sourceRootRef = requiredManifestRootRef(store, repositoryRoot);
      const managedRootRef = requiredManifestRootRef(store, managedRoot);
      expect(managedRootRef).not.toBe(sourceRootRef);
      expect(
        JSON.parse(store.readWorkspaceTrustRecord(sourceRootRef)?.recordJson ?? "{}"),
      ).not.toEqual(JSON.parse(store.readWorkspaceTrustRecord(managedRootRef)?.recordJson ?? "{}"));
      expect(deps.verificationRunner?.discover(managedRoot).projectId).toBe(managedRoot);

      const createProject = vi.spyOn(store, "createProject");
      expect(provisioning.ensureIdentity).toBeDefined();
      provisioning.ensureIdentity?.(instance);
      expect(createProject).not.toHaveBeenCalled();
      createProject.mockRestore();

      expect(trust.revoke(managedRoot)).toEqual({ trusted: false });
      await provisioning.provision({
        repositoryRequestPath: repositoryRoot,
        taskId: instance.taskId,
        baseBranch: instance.baseBranch,
        requestedBy: "operator",
      });
      expect(trust.status(managedRoot)).toMatchObject({
        projectId: managedRoot,
        trust: "restricted",
        reason: "human-revocation",
      });
    } finally {
      await deps.dispose?.();
      store.close();
    }
  });

  // Fresh-installation run (2026-09-10): a repository bound through the Coding Workbench was never a
  // registered project, so script trust could not be resolved for it at all, the Workspace Trust
  // panel had no row for it, and every verification inside its task workspace was refused with no
  // surface able to offer the grant. Registration is what makes it a trust SUBJECT; it is not a
  // grant, and the repository stays restricted until the operator decides.
  it("registers the bound repository as a restricted trust subject and logs it once", () => {
    const repositoryRoot = tmp("managed-root-register-source-");
    const managedRoot = tmp("managed-root-register-target-");
    const manifest = JSON.stringify({ name: "shared" });
    writeFileSync(join(repositoryRoot, "package.json"), manifest);
    writeFileSync(join(managedRoot, "package.json"), manifest);
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };

    try {
      expect(store.listProjects().some((project) => project.path === repositoryRoot)).toBe(false);

      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        correlationId: "provision-correlation-1",
        activityLog,
      });

      expect(store.listProjects().some((project) => project.path === repositoryRoot)).toBe(true);
      // Registered, never granted: the operator's decision is still outstanding, and the worktree
      // inherits nothing from a repository that carries no grant.
      expect(workspaceScriptTrust.trustLevelForRoot(repositoryRoot)).toBe("restricted");
      expect(workspaceScriptTrust.status(repositoryRoot)).toMatchObject({ trust: "restricted" });
      expect(
        store.readWorkspaceTrustRecord(requiredManifestRootRef(store, managedRoot)),
      ).toBeUndefined();
      expect(events).toEqual([
        expect.objectContaining({
          op: "task-workspace.repository.registered",
          correlationId: "provision-correlation-1",
          extra: {
            repositoryId: instance.repositoryId,
            granted: false,
            completeness: "complete",
            loss: "none",
          },
        }),
      ]);
      // The operator grants the repository through the existing surface; the next exposure derives.
      workspaceScriptTrust.grant(repositoryRoot);
      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        activityLog,
      });
      expect(workspaceScriptTrust.status(managedRoot)).toMatchObject({
        trust: "trusted",
        reason: "derived-from-trusted-root",
      });
      // Idempotent: the second exposure re-registers nothing and emits no second line.
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(repositoryRoot);
    } finally {
      store.close();
    }
  });

  // The removal of a repository ends its registration; a workspace that outlived it (a worktree that
  // held changes, a second window) must not register it again by being switched to or re-read.
  it("registers the worktree's own identity but never the repository when told not to", () => {
    const repositoryRoot = tmp("managed-root-no-register-source-");
    const managedRoot = tmp("managed-root-no-register-target-");
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };

    try {
      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        activityLog,
        registerRepository: false,
      });

      expect(store.listProjects().map((project) => project.path)).toEqual([managedRoot]);
      expect(events).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("reconnects a recreated managed root before the editor can use its stale manifest", () => {
    const repositoryRoot = tmp("managed-root-reconnect-source-");
    const managedRoot = tmp("managed-root-reconnect-target-");
    const packageManifest = JSON.stringify({ name: "shared" });
    writeFileSync(join(repositoryRoot, "package.json"), packageManifest);
    writeFileSync(join(managedRoot, "package.json"), packageManifest);
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };

    try {
      store.createProject(repositoryRoot);
      workspaceScriptTrust.grant(repositoryRoot);
      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        activityLog,
      });
      const previous = store.findWorkspaceManifestRecordByProject(managedRoot);
      if (previous === undefined) throw new Error("Expected a managed root manifest.");
      const previousManifest = JSON.parse(previous.recordJson) as WorkspaceManifest;
      expect(
        store.readWorkspaceTrustRecord(requiredManifestRootRef(store, managedRoot)),
      ).toBeDefined();

      workspaceScriptTrust.revoke(repositoryRoot);
      renameSync(managedRoot, `${managedRoot}-previous`);
      mkdirSync(managedRoot);
      writeFileSync(join(managedRoot, "package.json"), packageManifest);
      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        activityLog,
      });

      const refreshed = store.findWorkspaceManifestRecordByProject(managedRoot);
      if (refreshed === undefined) throw new Error("Expected a reconnected manifest.");
      const refreshedManifest = JSON.parse(refreshed.recordJson) as WorkspaceManifest;
      expect(refreshedManifest.roots[0]?.identityDigest).not.toBe(
        previousManifest.roots[0]?.identityDigest,
      );
      expect(refreshed.rootProjects[0]?.objectIdentityDigest).not.toBe(
        previous.rootProjects[0]?.objectIdentityDigest,
      );
      expect(
        store.readWorkspaceTrustRecord(requiredManifestRootRef(store, managedRoot)),
      ).toBeUndefined();
      expect(events.some((event) => event.op === "task-workspace.manifest.reconnected")).toBe(true);
    } finally {
      store.close();
    }
  });

  // PR #3452 review: the exclusion branch had no coverage anywhere, and it approximated
  // `assertUiDbOutsideProject` instead of asking it. Both cells of the canonical rule are pinned
  // here, against the SAME helper every other project-registration site uses.
  it.each([
    [
      "refuses a repository that would expose the UI database",
      (repositoryRoot: string): string => join(repositoryRoot, "state", "keiko-ui.db"),
      false,
    ],
    [
      "registers a self-hosted repository whose database sits in its runtime state root",
      (repositoryRoot: string): string =>
        join(repositoryRoot, ".keiko", "dev", "ui", "keiko-ui.db"),
      true,
    ],
    [
      "registers a repository whose database lives outside it",
      (): string => join(tmpdir(), "keiko-elsewhere", "keiko-ui.db"),
      true,
    ],
  ])("%s", (_label, dbPathFor, registered) => {
    const repositoryRoot = tmp("managed-root-uidb-source-");
    const managedRoot = tmp("managed-root-uidb-target-");
    const manifest = JSON.stringify({ name: "shared" });
    writeFileSync(join(repositoryRoot, "package.json"), manifest);
    writeFileSync(join(managedRoot, "package.json"), manifest);
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });
    const events: ServerLogEvent[] = [];

    try {
      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        uiDbPath: dbPathFor(repositoryRoot),
        activityLog: { write: (event: ServerLogEvent): void => void events.push(event) },
      });

      expect(store.listProjects().some((project) => project.path === repositoryRoot)).toBe(
        registered,
      );
      // A refusal is recorded too, never silent: it names why the repository stayed unregistered
      // and so why its verification is refused (CodeRabbit review, PR #3452).
      expect(events).toEqual([
        registered
          ? expect.objectContaining({ op: "task-workspace.repository.registered" })
          : expect.objectContaining({
              op: "task-workspace.repository.registration-refused",
              level: "warn",
              extra: {
                repositoryId: instance.repositoryId,
                reason: "ui-database-inside-repository",
                completeness: "complete",
                loss: "none",
              },
            }),
      ]);
      // The worktree's own identity is registered either way: the repository decision never gates it.
      expect(store.listProjects().some((project) => project.path === managedRoot)).toBe(true);
    } finally {
      store.close();
    }
  });

  it("does not infer managed trust from a registered root without a human selection grant", () => {
    const repositoryRoot = tmp("managed-root-untrusted-source-");
    const managedRoot = tmp("managed-root-untrusted-target-");
    writeFileSync(join(repositoryRoot, "package.json"), JSON.stringify({ name: "source" }));
    writeFileSync(join(managedRoot, "package.json"), JSON.stringify({ name: "managed" }));
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });

    try {
      store.createProject(repositoryRoot);
      ensureManagedTaskWorkspaceIdentity({ uiStore: store, workspaceScriptTrust, instance });

      const managedRootRef = requiredManifestRootRef(store, managedRoot);
      expect(store.readWorkspaceTrustRecord(managedRootRef)).toBeUndefined();
      expect(workspaceScriptTrust.status(managedRoot)).toMatchObject({
        projectId: managedRoot,
        trust: "restricted",
        reason: "state-unavailable",
      });
    } finally {
      store.close();
    }
  });

  it("does not derive managed trust when the package-script basis differs", () => {
    const repositoryRoot = tmp("managed-root-basis-source-");
    const managedRoot = tmp("managed-root-basis-target-");
    writeFileSync(join(repositoryRoot, "package.json"), JSON.stringify({ name: "source" }));
    writeFileSync(join(managedRoot, "package.json"), JSON.stringify({ name: "target" }));
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });

    try {
      store.createProject(repositoryRoot);
      workspaceScriptTrust.grant(repositoryRoot);
      ensureManagedTaskWorkspaceIdentity({ uiStore: store, workspaceScriptTrust, instance });

      expect(workspaceScriptTrust.status(managedRoot)).toMatchObject({
        projectId: managedRoot,
        trust: "restricted",
        reason: "state-unavailable",
      });
    } finally {
      store.close();
    }
  });

  // #3382/L-3 — the fix, and the two guards the retired `initializeTrust` flag stood for. The flag
  // let ONLY an explicit provision derive the worktree's record, so a worktree registered while its
  // repository carried no grant stayed restricted for the rest of its life: activate and
  // `ensureIdentity` re-registered the identity and skipped trust for good, and the editor's
  // restricted-mode level for that worktree root could never follow a grant given afterwards.
  // Relocated here from provisioning.test.ts's `[true, true, false]` assertion, which pinned the
  // flag rather than the invariant.
  it("derives managed trust on a later call once the repository grant arrives", () => {
    const repositoryRoot = tmp("managed-root-late-grant-source-");
    const managedRoot = tmp("managed-root-late-grant-target-");
    const manifest = JSON.stringify({ name: "shared" });
    writeFileSync(join(repositoryRoot, "package.json"), manifest);
    writeFileSync(join(managedRoot, "package.json"), manifest);
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });

    try {
      store.createProject(repositoryRoot);
      // First exposure: the repository is not granted yet, so nothing is derived.
      ensureManagedTaskWorkspaceIdentity({ uiStore: store, workspaceScriptTrust, instance });
      expect(
        store.readWorkspaceTrustRecord(requiredManifestRootRef(store, managedRoot)),
      ).toBeUndefined();

      workspaceScriptTrust.grant(repositoryRoot);
      // A later exposure (activate / ensureIdentity) now derives from the standing grant.
      ensureManagedTaskWorkspaceIdentity({ uiStore: store, workspaceScriptTrust, instance });

      expect(workspaceScriptTrust.status(managedRoot)).toMatchObject({
        projectId: managedRoot,
        trust: "trusted",
        reason: "derived-from-trusted-root",
      });
      expect(workspaceScriptTrust.trustLevelForRoot(managedRoot)).toBe("trusted");
    } finally {
      store.close();
    }
  });

  // The second guard, and the reason running the derivation on every exposure still never RENEWS
  // execution trust: a restricted record is authoritative evidence of revocation or drift, and no
  // later identity call may overwrite it — not even while the repository stays trusted.
  it("never overwrites an existing restricted record on a later call", () => {
    const repositoryRoot = tmp("managed-root-revoked-source-");
    const managedRoot = tmp("managed-root-revoked-target-");
    const manifest = JSON.stringify({ name: "shared" });
    writeFileSync(join(repositoryRoot, "package.json"), manifest);
    writeFileSync(join(managedRoot, "package.json"), manifest);
    const instance = managedWorkspaceInstance(repositoryRoot, managedRoot);
    const store = createInMemoryUiStore();
    const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });

    try {
      store.createProject(repositoryRoot);
      workspaceScriptTrust.grant(repositoryRoot);
      ensureManagedTaskWorkspaceIdentity({ uiStore: store, workspaceScriptTrust, instance });
      expect(workspaceScriptTrust.trustLevelForRoot(managedRoot)).toBe("trusted");

      expect(workspaceScriptTrust.revoke(managedRoot)).toEqual({ trusted: false });
      ensureManagedTaskWorkspaceIdentity({ uiStore: store, workspaceScriptTrust, instance });

      expect(workspaceScriptTrust.status(managedRoot)).toMatchObject({
        projectId: managedRoot,
        trust: "restricted",
        reason: "human-revocation",
      });
    } finally {
      store.close();
    }
  });

  it("fails startup when the managed workspace boundary cannot be materialized", () => {
    const stateDir = tmp("managed-root-failure-");
    writeFileSync(join(stateDir, "task-workspaces"), "occupied");

    expect(() =>
      buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: tmp("managed-root-failure-evidence-"),
        env: {},
        uiDbPath: join(stateDir, "keiko-ui.db"),
      }),
    ).toThrow("Managed task-workspace boundary initialization failed.");
  });

  // 0.3.0 audit item 7: `materializedManagedRoot` swallowed the mkdir error entirely. One caller then
  // threw a cause-less Error and the other silently returned `runtime-unqualified`, so a permission or
  // read-only-volume problem on the one directory the Coding runtime cannot work without had no
  // observable reason anywhere.
  it("diagnoses why the managed workspace boundary could not be materialized", () => {
    const records: ServerDiagnosticRecord[] = [];
    const diagnostics: ServerDiagnosticSink = {
      record: (entry) => {
        records.push(entry);
      },
    };
    const stateDir = tmp("managed-root-diagnostic-");
    writeFileSync(join(stateDir, "task-workspaces"), "occupied");

    expect(() =>
      buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: tmp("managed-root-diagnostic-evidence-"),
        env: {},
        uiDbPath: join(stateDir, "keiko-ui.db"),
        diagnostics,
      }),
    ).toThrow("Managed task-workspace boundary initialization failed.");

    expect(records).toHaveLength(1);
    expect(records[0]?.source).toBe("deps.managedTaskWorkspaceRoot");
    expect(records[0]?.operation).toBe("server.composition");
    expect(records[0]?.message).toBe("Managed task-workspace boundary materialization failed.");
    expect(records[0]?.correlationId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    // Content-free: the state directory path never enters the record.
    expect(JSON.stringify(records)).not.toContain(stateDir);
  });

  it("diagnoses a DAP production composition failure instead of only marking it unavailable", () => {
    const records: ServerDiagnosticRecord[] = [];
    const diagnostics: ServerDiagnosticSink = {
      record: (entry) => {
        records.push(entry);
      },
    };
    // The provisioning seam is the only injectable input to `createDapProductionService`; a throwing
    // accessor reproduces a composition fault without depending on a specific internal validator.
    const hostileProvisioning = {
      get backendQualification(): never {
        throw new Error("backend qualification exploded for /Users/op/.keiko/debug");
      },
    } as unknown as NonNullable<
      Parameters<typeof buildUiHandlerDeps>[0]["dapProductionProvisioning"]
    >;

    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("dap-composition-diagnostic-evidence-"),
      env: {},
      store: createInMemoryUiStore(),
      uiDbPath: join(tmp("dap-composition-diagnostic-state-"), "keiko-ui.db"),
      dapProductionProvisioning: hostileProvisioning,
      diagnostics,
    });

    expect(deps.dapDebug).toBeUndefined();
    const composition = records.filter((entry) => entry.source === "deps.dapProduction");
    expect(composition).toHaveLength(1);
    expect(composition[0]?.operation).toBe("server.composition");
    expect(composition[0]?.message).toBe("Debug production service composition failed.");
    expect(composition[0]?.correlationId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    expect(JSON.stringify(composition)).not.toContain("/Users/op/.keiko/debug");
  });

  it("constructs and composes the real fail-closed debug activation control (#2347)", async () => {
    const store = createInMemoryUiStore();
    const root = tmp("debug-activation-workspace-");
    store.createProject(root);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("debug-activation-evidence-"),
      env: {},
      store,
      uiDbPath: join(tmp("debug-activation-state-"), "keiko-ui.db"),
    });

    const snapshot = await deps.editorSettingsControl?.read(root);
    const started = await startUiTestServer({
      staticRoot: root,
      csp: buildCspHeader([]),
      handlerDeps: { ...deps, codingAppSessionChannel: pairedBrowser.channel },
    });
    const { port, server } = started;
    const response = await pairedBrowser.fetch(
      `http://${UI_HOST}:${String(port)}/api/editor/settings?root=${encodeURIComponent(root)}`,
    );
    const responseBody = (await response.json()) as {
      readonly debugging?: { readonly reasonCode: string; readonly policyResult: string };
    };
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );

    expect(deps.debugActivationControl).toBeDefined();
    expect(snapshot?.debugging).toMatchObject({
      policyResult: "denied",
    });
    expect(["PRODUCT_UNSUPPORTED", "POLICY_UNAVAILABLE"]).toContain(
      snapshot?.debugging?.reasonCode,
    );
    expect(response.status, JSON.stringify(responseBody)).toBe(200);
    expect(responseBody.debugging?.policyResult).toBe("denied");
    await deps.dispose?.();
  }, 15000);

  it("fails closed when explicit DAP provisioning lacks backend qualification (#2096)", async () => {
    const store = createInMemoryUiStore();
    const root = tmp("dap-production-workspace-");
    store.createProject(root);
    const provisioning = {
      adapter: {
        executableName: "adapter-bin",
        executableArgs: [],
        trustedRoots: ["/approved"],
        provisioningDigest: "a".repeat(64),
      },
      backendQualification: undefined,
      adapterPreflight: (): never => {
        throw new Error("not reached during composition");
      },
      launchContext: (): never => {
        throw new Error("not reached during composition");
      },
      targetCatalog: (): never => {
        throw new Error("not reached during composition");
      },
    } as unknown as DapProductionProvisioning;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("dap-production-evidence-"),
      env: {},
      store,
      uiDbPath: join(tmp("dap-production-state-"), "keiko-ui.db"),
      dapProductionProvisioning: provisioning,
      dapProductSupport: () => "supported",
      dapDeploymentPolicy: () => "allowed",
      dapProvisioning: () => "provisioned",
    });

    expect(deps.dapDebug).toBeUndefined();
    expect(await deps.editorSettingsControl?.read(root)).toMatchObject({
      debugging: { state: "disabled" },
    });
    await deps.dispose?.();
  }, 15000);

  it("does not compose DAP from a syntactically valid document with missing artifacts", async () => {
    const store = createInMemoryUiStore();
    const root = tmp("dap-operator-document-workspace-");
    store.createProject(root);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("dap-operator-document-evidence-"),
      env: { KEIKO_DAP_OPERATOR_PROVISIONING_JSON: JSON.stringify(operatorDapDocument()) },
      store,
      uiDbPath: join(tmp("dap-operator-document-state-"), "keiko-ui.db"),
      dapProductSupport: () => "supported",
      dapDeploymentPolicy: () => "allowed",
    });

    expect(deps.dapDebug).toBeUndefined();
    const enabled = await deps.editorSettingsControl?.mutate({
      action: "set",
      expectedRevision: 0,
      idempotencyKey: "enable-unqualified-debugging",
      realRoot: root,
      scope: "workspace",
      values: { debuggingEnabled: true },
    });
    expect(enabled).toMatchObject({
      kind: "ok",
      snapshot: { debugging: { state: "notProvisioned", reasonCode: "NOT_PROVISIONED" } },
    });
    await deps.dispose?.();
  }, 15000);

  it("requires non-spawning operator artifact qualification and denies identity drift", () => {
    const qualified = qualifiedOperatorDapDocument();
    let contentReads = 0;
    const qualification = createOperatorProvisioningQualification(
      {
        KEIKO_DAP_OPERATOR_PROVISIONING_JSON: JSON.stringify(qualified.document),
      },
      (hostPath) => {
        contentReads += 1;
        return readFileSync(hostPath);
      },
    );
    const initializationReads = contentReads;
    expect(qualification()).toBe("provisioned");
    expect(qualification()).toBe("provisioned");
    expect(contentReads).toBe(initializationReads);

    writeFileSync(qualified.nodePath, "drifted-node", "utf8");
    expect(qualification()).toBe("notProvisioned");
    expect(contentReads).toBeGreaterThan(initializationReads);
  });

  it("denies provisioning when artifact metadata changes during initial qualification", () => {
    const qualified = qualifiedOperatorDapDocument();
    let mutated = false;
    const qualification = createOperatorProvisioningQualification(
      {
        KEIKO_DAP_OPERATOR_PROVISIONING_JSON: JSON.stringify(qualified.document),
      },
      (hostPath) => {
        const content = readFileSync(hostPath);
        if (!mutated) {
          mutated = true;
          writeFileSync(qualified.nodePath, "drifted-during-qualification", "utf8");
        }
        return content;
      },
    );

    expect(mutated).toBe(true);
    expect(qualification()).toBe("notProvisioned");
  });

  it("rehashes metadata drift once and accepts an unchanged artifact identity", () => {
    const qualified = qualifiedOperatorDapDocument();
    let contentReads = 0;
    const qualification = createOperatorProvisioningQualification(
      {
        KEIKO_DAP_OPERATOR_PROVISIONING_JSON: JSON.stringify(qualified.document),
      },
      (hostPath) => {
        contentReads += 1;
        return readFileSync(hostPath);
      },
    );
    const initializationReads = contentReads;

    utimesSync(qualified.nodePath, new Date(1_000), new Date(1_000));
    expect(qualification()).toBe("provisioned");
    expect(contentReads).toBeGreaterThan(initializationReads);
    const refreshReads = contentReads;

    expect(qualification()).toBe("provisioned");
    expect(contentReads).toBe(refreshReads);
  });

  it("does not compose DAP from an invalid operator document", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("dap-invalid-operator-document-evidence-"),
      env: { KEIKO_DAP_OPERATOR_PROVISIONING_JSON: "{not-json" },
      store: createInMemoryUiStore(),
      uiDbPath: join(tmp("dap-invalid-operator-document-state-"), "keiko-ui.db"),
    });

    expect(deps.dapDebug).toBeUndefined();
    await deps.dispose?.();
  }, 15000);

  it("creates a node store at uiDbPath when no store is injected", () => {
    const uiDir = tmp("ui-");
    const evidenceDir = tmp("ev-");
    const dbPath = join(uiDir, "keiko-ui.db");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {},
      uiDbPath: dbPath,
    });
    expect(deps.store).toBeDefined();
    expect(deps.store.listProjects()).toEqual([]);
    deps.store.close();
  });

  it("constructs one production runtime control plane over the shared durable stores", () => {
    const uiDir = tmp("ui-runtime-");
    const evidenceDir = tmp("ev-runtime-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {},
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });

    expect(deps.codingRuntimeSnapshotStore).toBeDefined();
    expect(deps.codingRuntimeEvidenceAggregator).toBeDefined();
    expect(deps.codingRuntimeOrchestrator?.status()).toMatchObject({ state: "idle", revision: 0 });
    expect(deps.codingRuntimeEventHub).toBeDefined();
    void deps.dispose?.();
  });

  it("keeps the normal production runtime unavailable without a trusted confirmation consumer", () => {
    const createRun = vi.fn((): never => {
      throw new Error("backend must not be reached");
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-runtime-closed-"),
      env: {},
      uiDbPath: join(tmp("ui-runtime-closed-"), "keiko-ui.db"),
      codingRuntimeProductionPorts: {
        backend: { createRun },
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () => Promise.reject(new Error("editor must not be reached")),
        },
      },
    });

    expect(deps.codingRuntimeHostQualified).toBe(false);
    expect(createRun).not.toHaveBeenCalled();
    void deps.dispose?.();
  });

  it("exposes the runtime lease broker and configured MCP selection for qualified runs", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-runtime-lease-broker-"),
      env: {},
      uiDbPath: join(tmp("ui-runtime-lease-broker-"), "keiko-ui.db"),
      codingRuntimeStartConfirmationConsumer: { consume: () => undefined },
      codingRuntimeProductionPorts: {
        backend: {
          configuredMcpSelection: "explicit",
          createRun: (): never => {
            throw new Error("backend must not be reached");
          },
        },
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () => Promise.reject(new Error("editor must not be reached")),
        },
      },
    });

    expect(deps.codingRuntimeHostQualified).toBe(true);
    expect(deps.runtimeMutationLease).toBeDefined();
    expect(deps.codingRuntimeConfiguredMcpSelection).toBe("explicit");
    // Answered by the runtime itself, not merely absent: this one has no second way to run.
    void deps.dispose?.();
  });

  it("shares the mounted GitHub connection and Pod owners with Workbench issue intake and delivery", async () => {
    const delivery = vi.spyOn(
      draftDeliveryComposition,
      "createProductionDraftDeliveryDependencies",
    );
    const intake = vi.spyOn(codingIssueIntake, "createProductionCodingRuntimeIssueIntake");
    // Admission resolves the run's repository through these: without the Pods every run on a
    // connected GitHub server started as a foreign one, or was refused as issue drift.
    const admission = vi.spyOn(
      verifiedCommitComposition,
      "createProductionVerifiedCommitDependencies",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-runtime-github-connector-"),
      env: { KEIKO_OS_KEYCHAIN: "off" },
      uiDbPath: join(tmp("ui-runtime-github-connector-"), "keiko-ui.db"),
      codingRuntimeServerPrincipal: () => "synthetic-workbench-principal",
      codingRuntimeStartConfirmationConsumer: { consume: () => undefined },
      codingRuntimeProductionPorts: {
        backend: {
          createRun: (): never => {
            throw new Error("backend must not be reached");
          },
        },
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () => Promise.reject(new Error("editor must not be reached")),
        },
      },
    });
    try {
      expect(deps.codingRuntimeHostQualified).toBe(true);
      expect(deps.githubConnections).toBeDefined();
      expect(deps.githubPods).toBeDefined();
      for (const owner of [delivery.mock.lastCall?.[0], intake.mock.lastCall?.[0]]) {
        expect(owner?.githubConnections).toBe(deps.githubConnections);
        expect(owner?.githubPods).toBe(deps.githubPods);
        expect(owner?.serverPrincipal).toBe(deps.serverPrincipal);
      }
      expect(admission).toHaveBeenCalled();
      for (const [owner] of admission.mock.calls) {
        expect(owner.githubPods).toBe(deps.githubPods);
        expect(owner.serverPrincipal).toBe(deps.serverPrincipal);
      }
    } finally {
      admission.mockRestore();
      delivery.mockRestore();
      intake.mockRestore();
      await deps.dispose?.();
    }
  });

  // Review repair (#3399/#3400 production-wiring, description-production-wiring item): the
  // description authority minted for the composed production runtime must reach BOTH of its
  // production consumers -- prDescriptionRoutes.ts under `gitDeliveryDescriptionAuthority` and
  // chat-handlers.ts's git-change turn admission under `gitChangeDescriptionAuthorityPort` (read
  // via that module's documented optional-cast seam). Before this fix, `assembleUiHandlerDeps`
  // exposed only the first field, so a real `buildUiHandlerDeps()` composition left
  // `gitChangeDescriptionAuthorityPort` permanently `undefined` and every Chat turn on a
  // git-change-connected chat denied closed regardless of any live authority record.
  it("threads the SAME minted description authority onto both its production consumer field names", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-runtime-description-authority-"),
      env: {},
      uiDbPath: join(tmp("ui-runtime-description-authority-"), "keiko-ui.db"),
      codingRuntimeStartConfirmationConsumer: { consume: () => undefined },
      codingRuntimeProductionPorts: {
        backend: {
          createRun: (): never => {
            throw new Error("backend must not be reached");
          },
        },
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () => Promise.reject(new Error("editor must not be reached")),
        },
      },
    });

    expect(deps.codingRuntimeHostQualified).toBe(true);
    expect(deps.gitDeliveryDescriptionAuthority).toBeDefined();
    expect(deps.gitChangeDescriptionAuthorityPort).toBeDefined();
    expect(deps.gitChangeDescriptionAuthorityPort).toBe(deps.gitDeliveryDescriptionAuthority);
    void deps.dispose?.();
  });

  // Final-audit F4 (#3400 Chat-connected git-change): `deps.mintDescriptionAuthority` must reach
  // production composition too, or gitChangeRoutes.ts's connect flow has no mint capability to call
  // and every Chat turn on a connected chat denies closed regardless of the read port above being
  // wired. Proven end to end: mint a scope through the composed function, then read it back
  // through the composed read port under the SAME key.
  it("threads a real mint capability onto deps.mintDescriptionAuthority (F4)", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-runtime-description-authority-mint-"),
      env: {},
      uiDbPath: join(tmp("ui-runtime-description-authority-mint-"), "keiko-ui.db"),
      codingRuntimeStartConfirmationConsumer: { consume: () => undefined },
      codingRuntimeProductionPorts: {
        backend: {
          createRun: (): never => {
            throw new Error("backend must not be reached");
          },
        },
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () => Promise.reject(new Error("editor must not be reached")),
        },
      },
    });

    expect(deps.mintDescriptionAuthority).toBeDefined();
    expect(deps.gitChangeDescriptionAuthorityPort).toBeDefined();
    const scope = {
      remoteDigest: "a".repeat(64),
      pr: { baseRef: "main", headRef: "feature/x" },
      snapshotDigest: "b".repeat(64),
    };
    const nowIso = new Date().toISOString();
    deps.mintDescriptionAuthority?.({
      scope,
      requestedMode: "governed-assist",
      nowIso,
      correlationId: "description-test",
    });
    expect(deps.gitChangeDescriptionAuthorityPort?.current(scope, nowIso)).toBeDefined();
    void deps.dispose?.();
  });

  // Final-audit F7, relocated to the actual shared resolver after the dead global service was
  // removed: both a background Workbench producer and HTTP review/approve/apply must receive the
  // same stateful service from the exact composed deps identity.
  it("resolves one shared PrDescriptionApplicationService from the composed deps identity (F7)", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-pr-description-service-");
    const root = tmp("pr-description-project-");
    store.createProject(root);
    const deps = buildUiHandlerDeps({
      // A fake env-only Gateway profile — never a real network target — so
      // `createProductionPrDescriptionGeneration` composes a real generation deps object over a
      // real (but unreachable) Gateway instance, exactly like production would for a configured
      // deployment.
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_BASE_URL: "https://models.example.invalid/openai/v1",
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY: "fake-test-key",
      },
      store,
    });

    expect(deps.prDescriptionGeneration).toBeDefined();
    const workspace: WorkspaceInfo = {
      root,
      selectedRoot: root,
      name: undefined,
      version: undefined,
      testFramework: "unknown",
      sourceDirs: [],
      testDirs: [],
      languages: [],
      ignoreLines: [],
    };
    const accessScope = {};
    const context = (): {
      readonly workspace: WorkspaceInfo;
      readonly repository: string;
      readonly remoteDigest: string;
      readonly prNumber: number;
      readonly accessScope: object;
      readonly authorityDigest: string;
      readonly correlationId: string;
      readonly stillAuthorized: () => boolean;
    } => ({
      workspace,
      repository: "octo/repo",
      remoteDigest: OCTO_REPO_DIGEST,
      prNumber: 17,
      accessScope,
      authorityDigest: "a".repeat(64),
      correlationId: "description-test",
      stillAuthorized: (): boolean => true,
    });
    const request = {
      projectId: root,
      ownerAndRepo: "octo/repo",
      remoteDigest: OCTO_REPO_DIGEST,
      prNumber: 17,
    };
    const first = resolvePrDescriptionApplicationServiceForContext(deps, request, context);
    const repeated = resolvePrDescriptionApplicationServiceForContext(deps, request, context);
    expect(first.ok).toBe(true);
    expect(repeated.ok).toBe(true);
    if (!first.ok || !repeated.ok) throw new Error("expected shared description service");
    expect(repeated.service).toBe(first.service);

    void deps.dispose?.();
    store.close();
  });

  it("leaves the shared description service unavailable when no model profile is configured (F7)", () => {
    const store = createInMemoryUiStore();
    const root = tmp("pr-description-unavailable-project-");
    const evidenceDir = tmp("ev-pr-description-service-unavailable-");
    store.createProject(root);
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {},
      store,
    });

    expect(deps.prDescriptionGeneration).toBeUndefined();
    const workspace: WorkspaceInfo = {
      root,
      selectedRoot: root,
      name: undefined,
      version: undefined,
      testFramework: "unknown",
      sourceDirs: [],
      testDirs: [],
      languages: [],
      ignoreLines: [],
    };
    const accessScope = {};
    const result = resolvePrDescriptionApplicationServiceForContext(
      deps,
      {
        projectId: root,
        ownerAndRepo: "octo/repo",
        remoteDigest: OCTO_REPO_DIGEST,
        prNumber: 17,
      },
      () => ({
        workspace,
        repository: "octo/repo",
        remoteDigest: OCTO_REPO_DIGEST,
        prNumber: 17,
        accessScope,
        authorityDigest: "a".repeat(64),
        correlationId: "description-test",
        stillAuthorized: (): boolean => true,
      }),
    );
    expect(result.ok).toBe(false);

    void deps.dispose?.();
    store.close();
  });

  it("wires production Local Knowledge encryption for heading metadata and retrieval citations", async () => {
    const uiDir = tmp("ui-lk-");
    const evidenceDir = tmp("ev-lk-");
    const sourceDir = tmp("lk-src-");
    const uiDbPath = join(uiDir, "keiko-ui.db");
    const heading = "Server Heading ZGRZZY-SERVER-1322";
    const anchor = "anchor-zgrzzy-server-1322";
    const html = `<html><body><h1 id="${anchor}">${heading}</h1><p>retrieval needle for encrypted heading citations</p></body></html>`;
    writeFileSync(join(sourceDir, "guide.html"), html, "utf8");

    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_LOCAL_KNOWLEDGE_KEY: Buffer.alloc(32, 13).toString("base64") },
      uiDbPath,
    });
    const keyProvider = deps.localKnowledgeKeyProvider;
    expect(keyProvider).toBeDefined();
    if (keyProvider === undefined) throw new Error("expected Local Knowledge key provider");

    const knowledgeDbPath = resolveKnowledgeStorePath({ runtimeStateDir: uiDir });
    const knowledgeStore = openKnowledgeStore({
      dbPath: knowledgeDbPath,
      protection: { mode: "encrypted-key-provider", keyProvider },
    });
    try {
      const capsuleId = "cap-server-lk" as KnowledgeCapsuleId;
      const sourceId = "src-server-lk" as KnowledgeSourceId;
      const identity = {
        provider: "openai",
        modelId: "text-embedding-3-small",
        vectorDimensions: 1536,
        vectorMetric: "cosine",
      } as const;
      createCapsule(knowledgeStore, {
        id: capsuleId,
        displayName: "Server encrypted Local Knowledge",
        tags: [],
        retrievalEffort: "default",
        outputMode: "answers",
        answerGroundingPolicy: "require-citations",
        modelUsePolicy: standardPodModelUsePolicy(),
        embeddingModelIdentity: identity,
        lifecycleState: "draft",
        storageReference: "server/local-knowledge",
      });
      addSourceToCapsule(knowledgeStore, capsuleId, {
        id: sourceId,
        displayName: "HTML guide",
        tags: [],
        scope: { kind: "folder", rootPath: sourceDir, recursive: true },
      });
      const adapter = localKnowledgeAdapter(identity.vectorDimensions);
      const events = await drain(
        runIndexingJob({
          capsuleId,
          parserRegistry: createDefaultParserRegistry(),
          workspaceFs: realWorkspaceFs(),
          embeddingAdapter: adapter,
          store: knowledgeStore,
          chunkingOptions: { maxTokens: 48, minTokens: 0, overlapTokens: 0 },
        }),
      );
      expect(events.some((event) => event.kind === "job-completed")).toBe(true);

      const outcome = await searchVectorsForScope(
        knowledgeStore,
        adapter,
        { capsuleIds: [capsuleId] },
        "encrypted heading citations",
        { topK: 3, centralEmbeddingModel: undefined },
      );
      expect(outcome.references.some((ref) => ref.citation.sectionPath?.[0] === heading)).toBe(
        true,
      );
    } finally {
      knowledgeStore.close();
      deps.store.close();
      deps.memoryVault?.close();
    }

    // An anchor is metadata alone and stays out of every byte of the store. A heading is also text
    // of the document since #4235, and document text has one plaintext home: the lexical index
    // (ADR-0047). It may be found there and in no other column of any table.
    const bytes = readAllStoreBytes(knowledgeDbPath);
    expect(bytes.includes(Buffer.from(anchor, "utf8"))).toBe(false);
    const raw = new DatabaseSync(knowledgeDbPath);
    try {
      expect(plaintextColumnsHolding(raw, "ZGRZZY-SERVER-1322")).toEqual([
        "chunk_lexical_fts.exact_text",
        "chunk_lexical_fts.text",
        "chunk_lexical_index.exact_text",
        "chunk_lexical_index.text",
      ]);
      const row = raw
        .prepare("SELECT heading_path_json FROM parsed_units WHERE heading_path_json IS NOT NULL")
        .get() as { readonly heading_path_json: string };
      expect(row.heading_path_json.startsWith("kv1.")).toBe(true);
    } finally {
      raw.close();
    }
  });

  it("seeds an ambient launch directory without inferring package-script trust", async () => {
    const projectDir = tmp("launch-project-");
    const evidenceDir = tmp("ev-launch-");
    const dbPath = join(tmp("db-launch-"), "keiko-ui.db");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_STATE_DIR: tmp("state-launch-") },
      uiDbPath: dbPath,
      initialProjectPath: projectDir,
    });

    expect(deps.preferredProjectPath).toBe(projectDir);
    expect(deps.store.listProjects().map((project) => project.path)).toEqual([projectDir]);
    expect(deps.workspaceScriptTrust?.trustLevelForRoot(projectDir)).toBe("restricted");
    // Use the typed process-lifetime disposal contract instead of touching individual owned
    // resources; `dispose` closes the shared sqlite handle that backs the store and the vault
    // together (deps.ts PersistenceBundle.dispose).
    await deps.dispose?.();
  });

  // After a restart a new tab takes the project opened last. A start that renewed the time of the
  // folder Keiko was started in moved every "New chat" there.
  it("counts a launch folder the person names as opened, even when it is known", async () => {
    const launchDir = tmp("launch-named-");
    const options = {
      configPath: undefined,
      evidenceDir: tmp("ev-launch-named-"),
      env: { KEIKO_STATE_DIR: tmp("state-launch-named-") },
      uiDbPath: join(tmp("db-launch-named-"), "keiko-ui.db"),
      initialProjectPath: launchDir,
      initialProjectTrustSource: "explicit-launcher-selection",
    } as const;
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const first = buildUiHandlerDeps(options);
      await first.dispose?.();
      clock.mockReturnValue(3_000);
      const second = buildUiHandlerDeps(options);
      expect(second.store.listProjects()[0]?.lastOpenedAt).toBe(3_000);
      await second.dispose?.();
      expect(
        sink.events
          .filter((event) => event.op === "project.launch-directory.seeded")
          .map((event) => event.extra?.outcome),
      ).toEqual(["registered", "registered"]);
    } finally {
      resetServerLogger();
      clock.mockRestore();
    }
  });

  it("does not count a start as opening an already registered launch directory", async () => {
    const launchDir = tmp("launch-again-");
    const workedIn = tmp("launch-worked-in-");
    const dbPath = join(tmp("db-launch-again-"), "keiko-ui.db");
    const options = {
      configPath: undefined,
      evidenceDir: tmp("ev-launch-again-"),
      env: { KEIKO_STATE_DIR: tmp("state-launch-again-") },
      uiDbPath: dbPath,
      initialProjectPath: launchDir,
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const first = buildUiHandlerDeps(options);
      expect(first.store.listProjects()[0]?.lastOpenedAt).toBe(1_000);
      clock.mockReturnValue(2_000);
      first.store.createProject(workedIn);
      await first.dispose?.();

      clock.mockReturnValue(3_000);
      const second = buildUiHandlerDeps(options);
      const opened = new Map(second.store.listProjects().map((p) => [p.path, p.lastOpenedAt]));
      expect(opened.get(launchDir)).toBe(1_000);
      expect(opened.get(workedIn)).toBe(2_000);
      expect(second.preferredProjectPath).toBe(launchDir);
      await second.dispose?.();
      expect(
        sink.events
          .filter((event) => event.op === "project.launch-directory.seeded")
          .map((event) => event.extra?.outcome),
      ).toEqual(["registered", "kept"]);
    } finally {
      resetServerLogger();
      clock.mockRestore();
    }
  });

  // The person registered the folder under another spelling of its path (a symlinked parent, on
  // Windows and macOS also another letter case); the start names it by the path it really has.
  it("does not count a start as opening a launch directory registered under another spelling", async () => {
    const parent = realpathSync.native(tmp("launch-alias-"));
    const launchDir = join(parent, "repository");
    mkdirSync(launchDir);
    const link = join(tmp("launch-alias-link-"), "linked");
    symlinkSync(parent, link, "junction");
    const registeredAs = join(link, "repository");
    const workedIn = tmp("launch-alias-worked-in-");
    const options = {
      configPath: undefined,
      evidenceDir: tmp("ev-launch-alias-"),
      env: { KEIKO_STATE_DIR: tmp("state-launch-alias-") },
      uiDbPath: join(tmp("db-launch-alias-"), "keiko-ui.db"),
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const first = buildUiHandlerDeps(options);
      first.store.createProject(registeredAs);
      clock.mockReturnValue(2_000);
      first.store.createProject(workedIn);
      await first.dispose?.();

      clock.mockReturnValue(3_000);
      const second = buildUiHandlerDeps({ ...options, initialProjectPath: launchDir });
      const opened = new Map(second.store.listProjects().map((p) => [p.path, p.lastOpenedAt]));
      expect(opened).toEqual(
        new Map([
          [registeredAs, 1_000],
          [workedIn, 2_000],
        ]),
      );
      expect(second.preferredProjectPath).toBe(registeredAs);
      await second.dispose?.();
      const seeded = sink.events.filter((event) => event.op === "project.launch-directory.seeded");
      expect(seeded.map((event) => event.extra?.outcome)).toEqual(["kept"]);
      expect(seeded[0]?.correlationId).toEqual(expect.any(String));
    } finally {
      resetServerLogger();
      clock.mockRestore();
    }
  });

  // #4371 F21: the launch directory is the default project only when the read surface lets the
  // person use it. One inside a tool's own state area (here `.claude`) is refused by every Git and
  // Files read, so seeding it made the first project a refused one.
  it("does not seed a launch directory that the read surface refuses", async () => {
    const refused = join(tmp("launch-refused-"), ".claude", "worktrees", "keiko");
    mkdirSync(refused, { recursive: true });
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-launch-refused-"),
      env: {},
      uiDbPath: join(tmp("db-launch-refused-"), "keiko-ui.db"),
      initialProjectPath: refused,
    });

    try {
      expect(deps.preferredProjectPath).toBeUndefined();
      expect(deps.store.listProjects()).toEqual([]);
      // The skip is recorded body-free: the closed reason, never the path.
      const lines = activityLog.events.filter((event) => event.op === "workspace.root.denied");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ extra: { decision: "denied", reason: "denied-locus" } });
      expect(JSON.stringify(lines[0])).not.toContain("launch-refused-");
    } finally {
      await deps.dispose?.();
      resetServerLogger();
    }
  });

  interface OwnDataLayout {
    readonly db?: string;
    readonly state?: string;
  }
  // #4847: a launch folder that holds Keiko's own data (the documented npm folder, a source
  // checkout, a global start from the home folder: all keep `<cwd>/.keiko` or the UI data folder
  // below the launch folder) is no project. Keiko starts without one, and the skip is recorded
  // body-free with its closed reason.
  for (const [label, layout] of [
    [
      "the UI database",
      (project: string): OwnDataLayout => ({ db: join(project, ".keiko", "ui", "keiko-ui.db") }),
    ],
    [
      "the runtime state directory",
      (project: string): OwnDataLayout => ({ state: join(project, ".keiko") }),
    ],
  ] as const) {
    it(`does not seed a launch directory that holds ${label}`, async () => {
      const projectDir = tmp("launch-own-data-");
      const placed = layout(projectDir);
      const activityLog = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: tmp("ev-launch-own-data-"),
        env: { KEIKO_STATE_DIR: placed.state ?? tmp("state-launch-own-data-") },
        uiDbPath: placed.db ?? join(tmp("db-launch-own-data-"), "keiko-ui.db"),
        initialProjectPath: projectDir,
      });

      try {
        expect(deps.preferredProjectPath).toBeUndefined();
        expect(deps.store.listProjects()).toEqual([]);
        const lines = activityLog.events.filter((event) => event.op === "workspace.root.denied");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({
          extra: { decision: "denied", reason: "keiko-data-folder" },
        });
        expect(JSON.stringify(lines[0])).not.toContain("launch-own-data-");
      } finally {
        await deps.dispose?.();
        resetServerLogger();
      }
    });
  }

  // #4847: the UI data folder of an explicit `--ui-db` holds more than the database (the gateway
  // configuration and managed checkouts), so the folder and everything in it is Keiko's own.
  it("names the folder of an explicit UI database as a data folder", async () => {
    const data = realpathSync(tmp("db-folder-"));
    mkdirSync(join(data, "nested"));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-db-folder-"),
      env: { KEIKO_STATE_DIR: tmp("state-db-folder-") },
      uiDbPath: join(data, "keiko-ui.db"),
    });

    try {
      expect(installationDenialCause(data)).toBe("keiko-data-folder");
      expect(installationDenialCause(join(data, "nested"))).toBe("keiko-data-folder");
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps the learned reasoning demands beside the UI database", async () => {
    const configured = vi
      .spyOn(gatewayCache, "configureReasoningDemands")
      .mockImplementation(() => undefined);
    const state = tmp("db-demands-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-db-demands-"),
      env: { KEIKO_STATE_DIR: tmp("state-db-demands-") },
      uiDbPath: join(state, "keiko-ui.db"),
    });
    try {
      const deployment = "a".repeat(64);
      configured.mock.calls[0]?.[0].add(deployment);
      const file = join(state, "reasoning-demands.json");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([deployment]);
      expect(configured).toHaveBeenCalledOnce();
    } finally {
      configured.mockRestore();
      await deps.dispose?.();
    }
  });

  it("keeps refusing what a linked data folder pointed to at startup", async () => {
    const root = realpathSync(tmp("db-linked-"));
    const first = join(root, "first");
    const second = join(root, "second");
    const link = join(root, "memory-link");
    for (const folder of [first, second]) mkdirSync(folder);
    symlinkSync(first, link, "junction");
    vi.stubEnv("KEIKO_MEMORY_DIR", link);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-db-linked-"),
      env: { KEIKO_STATE_DIR: tmp("state-db-linked-") },
      uiDbPath: join(tmp("db-db-linked-"), "keiko-ui.db"),
    });

    try {
      // Re-pointed before the first root check: only the composition has seen the first target.
      unlinkSync(link);
      symlinkSync(second, link, "junction");
      expect(installationDenialCause(first)).toBe("keiko-data-folder");
      expect(installationDenialCause(second)).toBe("keiko-data-folder");
    } finally {
      await deps.dispose?.();
    }
  });

  it("does not turn the home folder into a data folder when the UI database lies in it", async () => {
    const home = realpathSync(tmp("db-home-"));
    mkdirSync(join(home, "work"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-db-home-"),
      env: { KEIKO_STATE_DIR: tmp("state-db-home-") },
      uiDbPath: join(home, "keiko-ui.db"),
    });

    try {
      expect(installationDenialCause(join(home, "work"))).toBeUndefined();
    } finally {
      await deps.dispose?.();
    }
  });

  // ADR-0121 D9: a Keiko that runs inside its own program folder (folder packages, managed portable
  // launch) holds program files and, in a team package, the gateway token; it starts with no
  // default project, and the skip is recorded body-free.
  it("does not seed the launch directory of a Keiko running in its own program folder", async () => {
    const programFolder = tmp("launch-program-folder-");
    vi.stubEnv("KEIKO_LAUNCH_FROM_PROGRAM_FOLDER", "1");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(programFolder);
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-launch-program-"),
      env: {},
      uiDbPath: join(tmp("db-launch-program-"), "keiko-ui.db"),
      initialProjectPath: programFolder,
    });

    try {
      expect(deps.preferredProjectPath).toBeUndefined();
      expect(deps.store.listProjects()).toEqual([]);
      const lines = activityLog.events.filter((event) => event.op === "workspace.root.denied");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        extra: { decision: "denied", reason: "program-folder-launch" },
      });
      expect(JSON.stringify(lines[0])).not.toContain("launch-program-folder-");
    } finally {
      cwd.mockRestore();
      await deps.dispose?.();
      resetServerLogger();
    }
  });

  // The rule refuses the program folder, not the launch: a folder outside it that the launcher
  // names explicitly is the person's own choice and is seeded as before.
  it("still seeds a folder outside the program folder on a program-folder launch", async () => {
    const programFolder = tmp("launch-program-folder-");
    const chosen = tmp("launch-chosen-project-");
    vi.stubEnv("KEIKO_LAUNCH_FROM_PROGRAM_FOLDER", "1");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(programFolder);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-launch-chosen-"),
      env: {},
      uiDbPath: join(tmp("db-launch-chosen-"), "keiko-ui.db"),
      initialProjectPath: chosen,
      initialProjectTrustSource: "explicit-launcher-selection",
    });

    try {
      expect(deps.preferredProjectPath).toBe(chosen);
      expect(deps.store.listProjects().map((project) => project.path)).toEqual([chosen]);
    } finally {
      cwd.mockRestore();
      await deps.dispose?.();
    }
  });

  it("grants package-script trust for an explicitly launcher-selected initial project", async () => {
    const projectDir = tmp("launcher-selected-project-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-launcher-selected-"),
      env: { KEIKO_STATE_DIR: tmp("state-launcher-selected-") },
      uiDbPath: join(tmp("db-launcher-selected-"), "keiko-ui.db"),
      initialProjectPath: projectDir,
      initialProjectTrustSource: "explicit-launcher-selection",
    });

    expect(deps.preferredProjectPath).toBe(projectDir);
    expect(deps.workspaceScriptTrust?.trustLevelForRoot(projectDir)).toBe("trusted");
    await deps.dispose?.();
  });

  // Relocated, not dropped. This asserted that assembly composes a GitHub port for the launch
  // project — the very snapshot that made the port a start-up fact: it won over the per-request
  // port whenever Keiko started with a project, so the grant was evaluated for the repository the
  // caller was working in while `gh` stayed confined to the launch directory. Production now
  // composes none, and the invariant that survives is the one that always mattered: a GitHub port
  // must be reachable for the repository actually being read.
  it("composes no launch-time GitHub port, and reaches one for the working repository", async () => {
    const projectDir = tmp("coding-context-project-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("coding-context-evidence-"),
      env: isolatedMemoryEnv(),
      initialProjectPath: projectDir,
      uiDbPath: join(tmp("coding-context-ui-"), "keiko-ui.db"),
    });

    try {
      expect(deps.codingContextGitHubPort).toBeUndefined();
      expect(gitHubCodeContextPortFor(projectDir, deps)).toBeDefined();
      // A repository the caller never names still yields no port.
      expect(gitHubCodeContextPortFor(undefined, deps)).toBeUndefined();
    } finally {
      await deps.dispose?.();
    }
  });

  // #3385 relocated this pin rather than dropping it. Its invariant is "an unauthorized deployment
  // cannot read GitHub", and that invariant now lives one layer down: the port is composed
  // unconditionally because it is an inert `gh api /repos/...` invoker, and the authorization is a
  // repository-scoped, server-persisted grant re-read on every composition. Asserting the port is
  // absent would no longer test the invariant; asserting the composed connector config denies the
  // read does, end to end through the real deps graph.
  it("denies the GitHub connector for a launch project with no stored authorization", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("coding-context-disabled-evidence-"),
      env: isolatedMemoryEnv(),
      initialProjectPath: tmp("coding-context-disabled-project-"),
      uiDbPath: join(tmp("coding-context-disabled-ui-"), "keiko-ui.db"),
    });

    try {
      expect(composeCodingContextConnectors(deps).connectorConfig).toMatchObject({
        github_connector_authorized: false,
      });
    } finally {
      await deps.dispose?.();
    }
  });

  it("admits the GitHub connector only for the exact repository that was authorized", async () => {
    const projectDir = tmp("coding-context-scoped-project-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("coding-context-scoped-evidence-"),
      env: isolatedMemoryEnv(),
      initialProjectPath: projectDir,
      uiDbPath: join(tmp("coding-context-scoped-ui-"), "keiko-ui.db"),
    });

    try {
      // A grant for a DIFFERENT repository must not authorize this one.
      deps.store.updateGitHubIssueReaderAuthorization(
        deriveRepositoryId(tmp("coding-context-other-project-")),
        true,
        0,
      );
      expect(composeCodingContextConnectors(deps).connectorConfig).toMatchObject({
        github_connector_authorized: false,
      });

      deps.store.updateGitHubIssueReaderAuthorization(deriveRepositoryId(projectDir), true, 0);
      expect(composeCodingContextConnectors(deps).connectorConfig).toMatchObject({
        github_connector_authorized: true,
      });

      // Revoking takes effect on the next read, with no restart.
      deps.store.updateGitHubIssueReaderAuthorization(deriveRepositoryId(projectDir), false, 1);
      expect(composeCodingContextConnectors(deps).connectorConfig).toMatchObject({
        github_connector_authorized: false,
      });
    } finally {
      await deps.dispose?.();
    }
  });

  it("ignores retired Jira env fallback fields and keeps the custody port available", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("coding-context-invalid-jira-evidence-"),
      env: isolatedMemoryEnv({
        KEIKO_JIRA_BASE_URL: "http://invalid.example.com",
        KEIKO_JIRA_EMAIL: "operator@example.com",
        KEIKO_JIRA_API_TOKEN: "secret-token",
      }),
      diagnostics: { record: (record) => diagnostics.push(record) },
      uiDbPath: join(tmp("coding-context-jira-ui-"), "keiko-ui.db"),
    });

    try {
      expect(deps.codingContextJiraPort).toBeDefined();
      expect(diagnostics).toEqual([]);
    } finally {
      await deps.dispose?.();
    }
  });

  it("retains usable models without publishing a missing credential or replacing the file", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const dir = tmp("config-partial-");
    const configPath = join(dir, "keiko.config.json");
    const providers = ["ready-chat", "incomplete-chat"].map((modelId) => ({
      modelId,
      baseUrl: "https://fixture.invalid/v1",
    }));
    const input = JSON.stringify({ providers });
    writeFileSync(configPath, input);
    const deps = buildUiHandlerDeps({
      configPath,
      diagnostics: { record: (record) => diagnostics.push(record) },
      evidenceDir: tmp("config-partial-evidence-"),
      env: isolatedMemoryEnv({
        KEIKO_MODEL_READY_CHAT_API_KEY: "fixture-only",
        KEIKO_OS_KEYCHAIN: "off",
      }),
      uiDbPath: join(tmp("config-partial-ui-"), "keiko-ui.db"),
    });
    try {
      const current = deps.gatewayConfig?.current();
      expect(current?.providers.map((provider) => provider.modelId)).toEqual(["ready-chat"]);
      expect(current?.modelsMissingCredentials).toEqual(["incomplete-chat"]);
      expect(deps.gatewayConfig?.storedConfigurationRevision?.()).toBeNull();
      expect(readFileSync(configPath, "utf8")).toBe(input);
      const records = diagnostics.filter((record) => record.operation === "gateway.config.load");
      expect(records).toHaveLength(1);
      expect(typeof records[0]?.correlationId).toBe("string");
      expect(records[0]).toMatchObject({
        source: "server.deps.resolveConfig",
        diagnosticOutcome: "source-skipped",
        errorClass: "ConfigInvalidError",
        code: "GATEWAY_CONFIG_INVALID",
      });
      expect(JSON.stringify(records)).not.toMatch(
        /incomplete-chat|ready-chat|fixture-only|fixture.invalid/u,
      );
    } finally {
      await deps.dispose?.();
    }
  });

  // A first start names the file it will write: nothing stored is not an unreadable connection.
  it("does not call a configuration file unreadable that does not exist yet", async () => {
    const deps = buildUiHandlerDeps({
      configPath: join(tmp("config-absent-"), "keiko.config.json"),
      evidenceDir: tmp("config-absent-evidence-"),
      env: isolatedMemoryEnv({}),
      uiDbPath: join(tmp("config-absent-ui-"), "keiko-ui.db"),
    });
    try {
      expect(deps.gatewayConfig?.unreadable?.()).toBe(false);
    } finally {
      await deps.dispose?.();
    }
  });

  // #4492 finding 7: an unreadable KEIKO_CONFIG_FILE became "no gateway configured" without a
  // line, and the person only saw the setup screen.
  it("records a configuration file it cannot load, without its path or contents", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const configDir = tmp("config-unreadable-");
    const configPath = join(configDir, "keiko.config.json");
    writeFileSync(configPath, "{ not json", "utf8");
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir: tmp("config-unreadable-evidence-"),
      env: isolatedMemoryEnv({}),
      diagnostics: { record: (record) => diagnostics.push(record) },
      uiDbPath: join(tmp("config-unreadable-ui-"), "keiko-ui.db"),
    });
    try {
      expect(deps.gatewayConfig?.unreadable?.()).toBe(true);
      const failures = diagnostics.filter((record) => record.operation === "gateway.config.load");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ source: "server.deps.resolveConfig" });
      expect(JSON.stringify(failures)).not.toContain(configDir);
      expect(JSON.stringify(failures)).not.toContain("not json");
    } finally {
      await deps.dispose?.();
    }
  });

  // FU-1225-02.6: a file that only carries the proxy and certificate settings is a normal state
  // before any model is saved, so it is not reported as a configuration that could not be loaded.
  it.each([
    ["an egress-only file", { egress: { noProxy: ["internal.example.test"] } }, 0],
    ["a file with an invalid egress block", { egress: { noProxy: 7 } }, 1],
    ["a file with other settings and no models", { egress: {}, reranker: {} }, 1],
  ])("reports %s as not loaded only when it lost something", async (_name, content, expected) => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const configPath = join(tmp("config-egress-"), "keiko.config.json");
    writeFileSync(configPath, JSON.stringify(content), "utf8");
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir: tmp("config-egress-evidence-"),
      env: isolatedMemoryEnv({}),
      diagnostics: { record: (record) => diagnostics.push(record) },
      uiDbPath: join(tmp("config-egress-ui-"), "keiko-ui.db"),
    });
    try {
      expect(
        diagnostics.filter((record) => record.operation === "gateway.config.load"),
      ).toHaveLength(expected);
    } finally {
      await deps.dispose?.();
    }
  });

  it("records nothing when the local configuration file simply does not exist", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("config-absent-evidence-"),
      env: isolatedMemoryEnv({}),
      diagnostics: { record: (record) => diagnostics.push(record) },
      uiDbPath: join(tmp("config-absent-ui-"), "keiko-ui.db"),
    });
    try {
      expect(diagnostics.filter((record) => record.operation === "gateway.config.load")).toEqual(
        [],
      );
    } finally {
      await deps.dispose?.();
    }
  });

  it("resolves the DB path via KEIKO_UI_DATA_DIR when no explicit path is supplied", () => {
    const uiDir = tmp("ui-env-");
    const evidenceDir = tmp("ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_UI_DATA_DIR: uiDir },
    });
    expect(deps.store).toBeDefined();
    expect(deps.store.listProjects()).toEqual([]);
    deps.store.close();
  });

  it("passes the injected env to the memory vault path resolver", () => {
    const memoryDir = tmp("mem-env-");
    const evidenceDir = tmp("ev-mem-env-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_MEMORY_DIR: memoryDir },
      store: createInMemoryUiStore(),
    });
    expect(existsSync(join(memoryDir, "keiko-memory.db"))).toBe(true);
    expect(
      deps.memoryVault?.listMemoriesAcrossScopes(deps.memoryVault.listMemoryScopes(), {
        includeExpired: true,
      }),
    ).toEqual([]);
    deps.store.close();
    deps.memoryVault?.close();
  });

  // Owner decision 2026-11-04. Everything a person reads and the model receives goes through
  // `deps.redactor`; everything stored as evidence, audit or memory goes through `strictRedactor`.
  it.each([
    [undefined, true],
    ["on", false],
    ["off", true],
    ["OFF", false],
  ] as const)(
    "with KEIKO_CONTENT_REDACTION=%j the reader's projection keeps standards and dates: %s",
    async (value, keepsContent) => {
      const stateDir = tmp("content-threshold-state-");
      const secret = "synthetic-configured-infrastructure-value";
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: tmp("content-threshold-evidence-"),
        uiDbPath: join(stateDir, "keiko-ui.db"),
        env: {
          KEIKO_DEFAULT_API_KEY: secret,
          ...(value === undefined ? {} : { KEIKO_CONTENT_REDACTION: value }),
        },
      });
      try {
        const contents = ["pacs.008.001.08", "camt.053.001.08", "Stand: 12.03.2026 10:15"];
        for (const content of contents) {
          expect(deps.redactor(content) === content).toBe(keepsContent);
          expect(strictRedactor(deps)(content)).not.toBe(content);
        }
        const credential = `key ${secret} Authorization: Bearer fixture-token-value`;
        for (const projected of [deps.redactor(credential), strictRedactor(deps)(credential)]) {
          expect(projected).not.toContain(secret);
          expect(projected).not.toContain("fixture-token-value");
        }
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it.each([
    [undefined, "preserve", "default", "info"],
    ["on", "redact", "on", "info"],
    ["off", "preserve", "off", "info"],
    ["OFF", "redact", "invalid", "warn"],
  ] as const)(
    "resolves KEIKO_CONTENT_REDACTION=%j once at startup into the Chat policy %s (#4098)",
    async (value, policy, setting, level) => {
      const stateDir = tmp("content-policy-state-");
      const activityLog = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: tmp("content-policy-evidence-"),
        uiDbPath: join(stateDir, "keiko-ui.db"),
        env: value === undefined ? {} : { KEIKO_CONTENT_REDACTION: value },
      });
      try {
        expect(deps.contentRedaction).toBe(policy);
        const lines = activityLog.events.filter(
          (event) => event.op === "chat.content-policy.resolved",
        );
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ level, extra: { policy, setting } });
        const opened = activityLog.events.find((event) => event.op === "store.opened");
        expect(lines[0]?.correlationId).toBe(opened?.correlationId);
      } finally {
        await deps.dispose?.();
        resetServerLogger();
      }
    },
  );

  it("uses one valid correlation for production bootstrap store and memory events", async () => {
    const stateDir = tmp("bootstrap-correlation-state-");
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("bootstrap-correlation-evidence-"),
      uiDbPath: join(stateDir, "keiko-ui.db"),
      env: {
        KEIKO_MEMORY_DIR: join(stateDir, "memory"),
        KEIKO_MEMORY_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    });

    try {
      const bootstrapOps = new Set([
        "store.journey-outcomes.migration",
        "store.opened",
        "memory-vault.store.opened",
        "memory.audit.state-cache.seeded",
      ]);
      const bootstrapEvents = activityLog.events.filter((event) => bootstrapOps.has(event.op));
      expect(bootstrapEvents.map((event) => event.op)).toEqual([
        "store.journey-outcomes.migration",
        "store.opened",
        "memory-vault.store.opened",
        "memory.audit.state-cache.seeded",
      ]);
      const correlationIds = new Set(bootstrapEvents.map((event) => event.correlationId));
      expect([...correlationIds]).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/u) as unknown]);
      expect(correlationIds.has(UNKNOWN_CORRELATION_ID)).toBe(false);
    } finally {
      await deps.dispose?.();
      resetServerLogger();
    }
  });

  it("starts without memory when the stored vault does not open with the available key", async () => {
    const memoryDir = tmp("memory-vault-unreadable-");
    const keyA = Buffer.alloc(32, 7).toString("base64");
    const keyB = Buffer.alloc(32, 9).toString("base64");
    const sealed = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("memory-vault-unreadable-evidence-"),
      env: { KEIKO_MEMORY_DIR: memoryDir, KEIKO_MEMORY_KEY: keyA },
      store: createInMemoryUiStore(),
    });
    requiredMemoryVault(sealed).insertMemory(memoryAuditFixture());
    await sealed.dispose?.();

    const diagnostics: ServerDiagnosticRecord[] = [];
    const withheld = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("memory-vault-unreadable-evidence-"),
      env: { KEIKO_MEMORY_DIR: memoryDir, KEIKO_MEMORY_KEY: keyB },
      diagnostics: { record: (record) => diagnostics.push(record) },
      store: createInMemoryUiStore(),
    });
    try {
      expect(withheld.memoryVault).toBeUndefined();
      expect(withheld.memoryAuthorization).toBeUndefined();
      expect(diagnostics).toEqual([
        expect.objectContaining({
          operation: "server.composition",
          source: "memory-vault.open",
          code: "vault-unreadable",
          errorClass: "MemoryStorageError",
          message: "The memory vault could not be opened with the available key.",
        }) as unknown,
      ]);
    } finally {
      await withheld.dispose?.();
    }

    const reopened = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("memory-vault-unreadable-evidence-"),
      env: { KEIKO_MEMORY_DIR: memoryDir, KEIKO_MEMORY_KEY: keyA },
      store: createInMemoryUiStore(),
    });
    try {
      expect(requiredMemoryVault(reopened).getMemory(memoryAuditFixture().id)).toBeDefined();
    } finally {
      await reopened.dispose?.();
    }
  });

  it("seeds memory audit transition state before the first post-restart mutation (#3189)", () => {
    const memoryDir = tmp("memory-audit-restart-");
    const evidenceDir = tmp("memory-audit-restart-evidence-");
    const fixture: MemoryRecord = { ...memoryAuditFixture(), status: "accepted" };
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
    const first = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_MEMORY_DIR: memoryDir },
      store: createInMemoryUiStore(),
    });

    try {
      requiredMemoryVault(first).insertMemory(fixture);
    } finally {
      first.store.close();
      first.memoryVault?.close();
    }

    const restarted = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_MEMORY_DIR: memoryDir },
      store: createInMemoryUiStore(),
    });
    try {
      const vault = requiredMemoryVault(restarted);
      vault.updateMemory(fixture.id, { status: "archived" }, fixture.updatedAt + 1);
      vault.updateMemory(fixture.id, { tags: ["metadata-change"] }, fixture.updatedAt + 2);

      expect(memoryAuditEvents(restarted)).toMatchObject([
        { kind: "memory:accepted", memoryId: fixture.id },
        { kind: "memory:archived", memoryId: fixture.id },
        { kind: "memory:updated", memoryId: fixture.id },
      ]);
    } finally {
      restarted.store.close();
      restarted.memoryVault?.close();
      resetServerLogger();
    }

    expect(activityLog.events).toContainEqual(
      expect.objectContaining({
        category: "memory",
        op: "memory.audit.state-cache.seeded",
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) as unknown,
        extra: { recordCount: 1, completeness: "complete", loss: "none" },
      }),
    );
    expect(
      activityLog.events.some(
        (event) =>
          event.op === "memory.audit.state-cache.seeded" &&
          event.correlationId === UNKNOWN_CORRELATION_ID,
      ),
    ).toBe(false);
  });

  // Wave 4a (epic #3233 §8): a UiStoreSchemaVersionError previously crashed startup as a bare,
  // undiagnosed exception. Fail-closed is still correct here — this binary genuinely cannot open a
  // newer schema — but the crash must be diagnosable, mirroring every other composition-root
  // boundary in this module (see "diagnoses why the managed workspace boundary..." above).
  it("diagnoses why the UI store could not be opened, and still fails closed", () => {
    const stateDir = tmp("ui-store-open-diagnostic-");
    const uiDbPath = join(stateDir, "keiko-ui.db");
    const seed = new DatabaseSync(uiDbPath);
    seed.exec("PRAGMA journal_mode = WAL");
    seed.exec("PRAGMA user_version = 9999");
    seed.close();
    const records: ServerDiagnosticRecord[] = [];
    const diagnostics: ServerDiagnosticSink = {
      record: (entry) => {
        records.push(entry);
      },
    };

    expect(() =>
      buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: tmp("ui-store-open-diagnostic-evidence-"),
        env: {},
        uiDbPath,
        diagnostics,
      }),
    ).toThrow(/newer than this binary supports/);

    expect(records).toHaveLength(1);
    expect(records[0]?.source).toBe("deps.composePersistence");
    expect(records[0]?.operation).toBe("server.composition");
    expect(records[0]?.message).toBe(DEFAULT_SERVER_DIAGNOSTIC_SUMMARY);
    expect(records[0]?.correlationId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    // Content-free: the state directory path never enters the record.
    expect(JSON.stringify(records)).not.toContain(stateDir);
  });
});

// #3347 P1: the production-composed workspaceRootAccessResolver's ordinary-root catch used to
// collapse a denied root and a merely missing/unreadable one to the same bare `undefined`, losing
// the correlated workspace.root.denied activity-log line for the denied case AND leaving every
// caller unable to tell a policy refusal from a not-found. These tests exercise the REAL
// buildUiHandlerDeps-composed resolver (never a hand-rolled fake) end to end: a denied root must
// stay refused with the "denied" decision AND emit the correlated, body-free denial event; a
// genuinely missing root must stay refused with the distinct "unresolved" decision and no denial
// event. The decision is what terminal.ts maps onto 403 CWD_DENIED vs 404 PROJECT_NOT_FOUND, so a
// regression here would be invisible at every route that depends on it.
describe("buildUiHandlerDeps — workspaceRootAccessResolver denial logging (#3347 P1)", () => {
  it("logs a correlated workspace.root.denied event for a denied ordinary root", () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-denied-root-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    // A denied path SEGMENT (".aws") refuses at the lexical check inside
    // resolveExistingAllowedWorkspaceRealRoot before any real filesystem read, so the directory
    // need not exist on disk (same fixture shape as grounded-orchestrator.denied-root-log.test.ts).
    const deniedRoot = join(tmp("denied-root-parent-"), ".aws", "workspace");
    const correlationId = "deps-denied-root-000001";

    let access: ReturnType<NonNullable<UiHandlerDeps["workspaceRootAccessResolver"]>> | undefined;
    try {
      access = deps.workspaceRootAccessResolver?.(deniedRoot, correlationId);
    } finally {
      deps.store.close();
      resetServerLogger();
    }

    expect(access).toEqual({ decision: "denied" });
    const denialEvents = activityLog.events.filter((event) => event.op === "workspace.root.denied");
    expect(denialEvents).toHaveLength(1);
    expect(denialEvents[0]).toMatchObject({
      level: "warn",
      category: "security",
      correlationId,
      errorKind: "permission-denied",
      extra: { decision: "denied", failureKind: "WORKSPACE_PATH_DENIED" },
    });
    // Body-free: the denied path itself never enters the logged event.
    expect(JSON.stringify(denialEvents[0])).not.toContain(deniedRoot);
  });

  it("refuses a genuinely missing ordinary root without misreporting it as a denial", () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-missing-root-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    const missingRoot = join(tmp("missing-root-parent-"), "does-not-exist");
    const correlationId = "deps-missing-root-000001";

    let access: ReturnType<NonNullable<UiHandlerDeps["workspaceRootAccessResolver"]>> | undefined;
    try {
      access = deps.workspaceRootAccessResolver?.(missingRoot, correlationId);
    } finally {
      deps.store.close();
      resetServerLogger();
    }

    expect(access).toEqual({ decision: "unresolved" });
    expect(activityLog.events.some((event) => event.op === "workspace.root.denied")).toBe(false);
  });
});

describe("buildUiHandlerDeps — coding-sidecar model-source wiring", () => {
  it("creates a dedicated coding-workbench evidence store by default", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-sidecar-store-"),
      env: {},
      store: createInMemoryUiStore(),
    });

    expect(deps.codingWorkbenchEvidenceStore).toBeDefined();
    expect(deps.codingWorkbenchEvidenceStore).not.toBe(deps.evidenceStore);
  });

  // #2958 (KEIKO-0115/KEIKO-0135): the autonomous-delivery approval store this used to assert was
  // deleted with its unmounted route group. #4083 threads the shared resolved deployment ceiling
  // into the surviving connector/coding readers without restoring any retired delivery surface.
  it("shares the all-mode deployment ceiling with connector consumers by default", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-autonomous-store-"),
      env: {},
      store: createInMemoryUiStore(),
    });

    expect(deps.autonomousDeliveryDeploymentCeiling).toBe("autonomous-delivery");
    expect("autonomousDeliveryApprovalStore" in deps).toBe(false);
  });

  it("derives the OpenAI API-key-through-gateway model source from the selected coding-safe provider", () => {
    const configPath = join(tmp("ev-sidecar-openai-"), "keiko.config.json");
    const provider: ModelProviderConfig = {
      modelId: "gpt-4.1-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "fake-test-key",
      timeoutMs: 30000,
      maxRetries: 2,
      retryBaseDelayMs: 500,
    };
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [provider],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
        capabilities: [verifiedCodingCapability(provider)],
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir: tmp("ev-sidecar-openai-store-"),
      env: {},
      store: createInMemoryUiStore(),
    });

    expect(deps.codingSidecarGatewayModelSourceResolver?.()).toBe("openai-api-key-through-gateway");
  });

  it("tracks runtime gateway config updates instead of freezing the initial sidecar model source", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-sidecar-runtime-"),
      env: {},
      store: createInMemoryUiStore(),
    });

    expect(deps.codingSidecarGatewayModelSourceResolver?.()).toBe("keiko-model-gateway");

    const provider: ModelProviderConfig = {
      modelId: "gpt-4.1-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "fake-test-key",
      timeoutMs: 30000,
      maxRetries: 2,
      retryBaseDelayMs: 500,
    };
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [provider],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
        capabilities: [verifiedCodingCapability(provider)],
      }),
      true,
    );

    expect(deps.codingSidecarGatewayModelSourceResolver?.()).toBe("openai-api-key-through-gateway");
  });

  it("stops resolving a removed child model while another gateway provider remains", () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-child-model-generation-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    const removed: ModelProviderConfig = {
      modelId: "removed-coding-model",
      baseUrl: "https://removed.example.invalid/v1",
      apiKey: "fake-removed-key",
      timeoutMs: 30_000,
      maxRetries: 2,
      retryBaseDelayMs: 500,
    };
    const retained: ModelProviderConfig = {
      ...removed,
      modelId: "retained-coding-model",
      baseUrl: "https://retained.example.invalid/v1",
      apiKey: "fake-retained-key",
    };
    const gatewayConfig = (providers: readonly ModelProviderConfig[]): GatewayConfig =>
      parseGatewayConfig({
        providers,
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: providers.map(verifiedCodingCapability),
      });

    const runtimeConfig = deps.gatewayConfig;
    if (runtimeConfig === undefined) throw new Error("expected runtime gateway config");
    const childModelPortFactory = createLiveCodingChildModelPortFactory(
      runtimeConfig,
      deps.modelPortFactory,
    );
    runtimeConfig.set(gatewayConfig([removed, retained]), true);
    expect(childModelPortFactory(removed.modelId)).toBeDefined();
    runtimeConfig.set(gatewayConfig([retained]), true);
    expect(childModelPortFactory(removed.modelId)).toBeUndefined();
    expect(childModelPortFactory(retained.modelId)).toBeDefined();
  });
});

describe("buildUiHandlerDeps — Gateway env fallback", () => {
  it("builds a safe gateway config from KEIKO_MODEL_* env when the config file is missing", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-env-");
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_BASE_URL: "https://models.example.invalid/openai/v1",
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY: "fake-test-key",
      },
      store,
    });

    expect(deps.configPresent).toBe(true);
    expect(deps.config?.providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
    ]);
    expect(deps.config?.providers[0]?.baseUrl).toBe("https://models.example.invalid/openai/v1");
    expect(deps.config?.providers[0]?.apiKey).toBe("fake-test-key");
    store.close();
  });

  it("derives model-keyed context profiles from configured chat capabilities", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-context-profile-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      gatewayConfigWithCapabilities([
        chatCapability("chat-32k", 32_000, 2_048, "high"),
        chatCapability("chat-128k", 128_000, 8_000, "low"),
        chatCapability("chat-200k", 200_000, 12_000, "medium"),
      ]),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: {},
      store,
    });
    const resolve = deps.contextProfileForModel;
    expect(resolve).toBeDefined();
    if (resolve === undefined) throw new Error("expected contextProfileForModel");

    const profile32 = resolve("chat-32k");
    const profile128 = resolve("chat-128k");
    const profile200 = resolve("chat-200k");
    expect(profile32.effectiveInputBudget).toBe(28_952);
    expect(profile128.effectiveInputBudget).toBe(DEFAULT_CONTEXT_PROFILE.effectiveInputBudget);
    expect(profile200.effectiveInputBudget).toBe(181_750);
    expect(deps.contextProfile).toEqual(profile128);
    store.close();
  });

  it("resolves model-keyed context profiles against the live runtime gateway config", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-context-profile-live-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      gatewayConfigWithCapabilities([chatCapability("chat-live", 32_000, 2_048, "high")]),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: {},
      store,
    });
    const resolve = deps.contextProfileForModel;
    if (resolve === undefined) throw new Error("expected contextProfileForModel");
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const updatedConfig: GatewayConfig = parsedGatewayConfigWithCapabilities([
      chatCapability("chat-live", 200_000, 12_000),
    ]);

    expect(resolve("chat-live").effectiveInputBudget).toBe(28_952);

    gatewayConfig.set(updatedConfig, true);

    expect(resolve("chat-live").effectiveInputBudget).toBe(181_750);
    store.close();
  });

  it("derives a bounded model profile when a handler only supplies gateway configuration", () => {
    const config = parsedGatewayConfigWithCapabilities([chatCapability("chat-small", 4096, 1024)]);
    const profile = currentContextProfileForModel({ config }, "chat-small");
    expect(profile?.maxInputTokens).toBe(4096);
    expect(profile?.reservedOutputTokens).toBe(1024);
    expect(profile?.model?.id).toBe("chat-small");
  });

  it("does not cache unknown model ids across live runtime gateway config updates", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-context-profile-unknown-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      gatewayConfigWithCapabilities([chatCapability("chat-known", 32_000, 2_048, "high")]),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: {},
      store,
    });
    const resolve = deps.contextProfileForModel;
    if (resolve === undefined) throw new Error("expected contextProfileForModel");
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const updatedConfig: GatewayConfig = parsedGatewayConfigWithCapabilities([
      chatCapability("chat-later", 200_000, 12_000),
    ]);

    expect(resolve("chat-later")).toBe(DEFAULT_CONTEXT_PROFILE);

    gatewayConfig.set(updatedConfig, true);

    expect(resolve("chat-later").effectiveInputBudget).toBe(181_750);
    store.close();
  });

  it("applies KEIKO_MODEL_* custom API key headers in env-only mode", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-env-header-");
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_BASE_URL: "https://models.example.invalid/openai/v1",
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY: "fake-test-key",
        KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY_HEADER_NAME: "X-Litellm-Key",
      },
      store,
    });

    expect(deps.configPresent).toBe(true);
    expect(deps.config?.providers[0]?.apiKeyHeaderName).toBe("x-litellm-key");
    store.close();
  });

  it("does not publish every registry model from KEIKO_DEFAULT_* alone", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-env-default-only-");
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        KEIKO_DEFAULT_BASE_URL: "https://models.example.invalid/openai/v1",
        KEIKO_DEFAULT_API_KEY: "fake-default-key",
      },
      store,
    });

    expect(deps.configPresent).toBe(false);
    expect(deps.config).toBeUndefined();
    store.close();
  });

  it("exposes env-only egress for Figma even when no model provider is configured", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-env-egress-only-");
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        KEIKO_HTTP_PROXY: "http://proxy.example.invalid:8080",
        KEIKO_CA_BUNDLE_PATH: "/tmp/corp-root-ca.pem",
      },
      store,
    });

    expect(deps.configPresent).toBe(false);
    expect(deps.config).toBeUndefined();
    expect(currentGatewayEgressConfig(deps)).toEqual({
      httpProxy: "http://proxy.example.invalid:8080/",
      caBundlePath: "/tmp/corp-root-ca.pem",
    });
    expect(currentRedactionSecrets(deps)).toContain("http://proxy.example.invalid:8080/");
    expect(currentRedactionSecrets(deps)).toContain("/tmp/corp-root-ca.pem");
    store.close();
  });

  it("keeps the file's egress after catalog discovery and drops it once Settings takes over", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-file-egress-catalog-");
    const configPath = join(evidenceDir, "keiko.config.json");
    const egress = { caBundlePath: "/etc/keiko/corp-root-ca.pem" };
    writeFileSync(configPath, JSON.stringify({ egress }), "utf8");
    const deps = buildUiHandlerDeps({ configPath, evidenceDir, env: {}, store });
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new Error("expected the runtime holder");
    const read = liveEgressReader(holder, {}, deps.egress);
    const catalog = parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat",
          baseUrl: "https://gateway.example.test/v1",
          apiKey: "x".repeat(8),
        },
      ],
    });

    expect(holder.replaceCatalog(catalog, holder.generation())).toBe(true);
    expect(read()?.caBundlePath).toBe(egress.caBundlePath);

    holder.set(catalog, true);
    expect(read()?.caBundlePath).toBeUndefined();
    store.close();
  });

  it("exposes config-file egress for Figma even when no model provider is configured", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-file-egress-only-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        egress: {
          httpsProxy: "http://proxy.config.invalid:8443",
          noProxy: "localhost,127.0.0.1",
          caBundlePath: "/etc/keiko/corp-root-ca.pem",
        },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: {},
      store,
    });

    expect(deps.configPresent).toBe(false);
    expect(deps.config).toBeUndefined();
    expect(deps.egress).toEqual({
      httpsProxy: "http://proxy.config.invalid:8443/",
      noProxy: ["localhost", "127.0.0.1"],
      caBundlePath: "/etc/keiko/corp-root-ca.pem",
    });
    expect(currentGatewayEgressConfig(deps)).toEqual(deps.egress);
    expect(currentRedactionSecrets(deps)).toContain("http://proxy.config.invalid:8443/");
    expect(currentRedactionSecrets(deps)).toContain("/etc/keiko/corp-root-ca.pem");
    expect(
      deps.redactor({
        proxy: "http://proxy.config.invalid:8443/",
        ca: "/etc/keiko/corp-root-ca.pem",
      }),
    ).toEqual({ proxy: "[REDACTED]", ca: "[REDACTED]" });
    store.close();
  });

  it("includes Figma env tokens and migrates config tokens out of current redaction secrets", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-figma-redaction-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://models.example.invalid/openai/v1",
            apiKey: "fake-test-key",
            timeoutMs: 30000,
            maxRetries: 2,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
        figma: { accessToken: "figd_config-redaction-token" },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: { FIGMA_ACCESS_TOKEN: "figd_env-redaction-token" },
      store,
    });

    expect(currentRedactionSecrets(deps)).toContain("figd_env-redaction-token");
    expect(currentRedactionSecrets(deps)).not.toContain("figd_config-redaction-token");
    expect(readFileSync(configPath, "utf8")).not.toContain("figd_config-redaction-token");
    store.close();
  });

  it("includes resolved reranker config secrets and topology in current redaction secrets", () => {
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-reranker-redaction-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://models.example.invalid/openai/v1",
            apiKey: "fake-test-key",
            timeoutMs: 30000,
            maxRetries: 2,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example.invalid/v1",
          apiKey: "reranker-config-secret",
        },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: {},
      store,
    });

    expect(currentRedactionSecrets(deps)).toContain("reranker-config-secret");
    expect(currentRedactionSecrets(deps)).toContain("https://reranker.example.invalid/v1");
    expect(readFileSync(configPath, "utf8")).not.toContain("reranker-config-secret");
    expect(
      deps.redactor({
        secret: "reranker-config-secret",
        endpoint: "https://reranker.example.invalid/v1",
      }),
    ).toEqual({ secret: "[REDACTED]", endpoint: "[REDACTED]" });
    store.close();
  });
});

describe("buildUiHandlerDeps — H1 production redactor wired into UiStore", () => {
  it("redacts API-key-shaped env value from persisted shortResult (H1)", () => {
    // Build deps with a real env containing a synthetic API-key-shaped secret.
    // The secret MUST NOT appear verbatim in the on-disk DB after a message is persisted.
    const SECRET = ["sk-", "keiko-test-h1-NOT-A-REAL-SECRET"].join("");
    const uiDir = tmp("h1-");
    const evidenceDir = tmp("h1-ev-");
    const dbPath = join(uiDir, "keiko-ui.db");

    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_DEFAULT_API_KEY: SECRET },
      uiDbPath: dbPath,
    });

    // Create the minimum store entities to reach createMessage.
    const proj = deps.store.createProject(uiDir);
    const chat = deps.store.createChat(proj.path, "t", "m");
    deps.store.createMessage({
      chatId: chat.id,
      role: "system",
      content: "content",
      timestamp: Date.now(),
      runId: "run-redacted",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: `leak ${SECRET} tail`,
      taskType: "verify",
    });

    // shortResult returned by listMessages must not contain the literal secret.
    const messages = deps.store.listMessages(chat.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.shortResult).not.toContain(SECRET);
    expect(messages[0]?.shortResult).toContain("[REDACTED]");

    deps.store.close();

    // On-disk raw row must also not contain the literal secret.
    const db = new DatabaseSync(dbPath);
    const row = db.prepare("SELECT short_result FROM chat_messages LIMIT 1").get() as {
      short_result: string | null;
    };
    db.close();
    expect(row.short_result).not.toContain(SECRET);
    expect(row.short_result).toContain("[REDACTED]");
  });

  // Issue #66 — the PATCH route's updateMessage seam must hit the same production redactor as
  // createMessage. The bug we are guarding against (memory #62 H1) is shipping a default-identity
  // redactor through createNodeUiStore for updateMessage while createMessage uses the real one.
  // The test uses the REAL buildUiHandlerDeps (no injection) and reads the raw row off disk.
  it("redacts API-key-shaped env value through updateMessage (#66 PATCH H1)", () => {
    const SECRET = ["sk-", "keiko-test-h1-patch-NOT-A-REAL-SECRET"].join("");
    const uiDir = tmp("h1p-");
    const evidenceDir = tmp("h1p-ev-");
    const dbPath = join(uiDir, "keiko-ui.db");

    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { KEIKO_DEFAULT_API_KEY: SECRET },
      uiDbPath: dbPath,
    });

    const proj = deps.store.createProject(uiDir);
    const chat = deps.store.createChat(proj.path, "t", "m");
    const created = deps.store.createMessage({
      chatId: chat.id,
      role: "system",
      content: "running",
      timestamp: Date.now(),
      runId: "r-66",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: "verify",
    });

    deps.store.updateMessage(created.id, {
      workflowStatus: "completed",
      shortResult: `leak ${SECRET} tail`,
    });

    const reread = deps.store.listMessages(chat.id);
    expect(reread).toHaveLength(1);
    expect(reread[0]?.shortResult).not.toContain(SECRET);
    expect(reread[0]?.shortResult).toContain("[REDACTED]");
    expect(reread[0]?.workflowStatus).toBe("completed");

    deps.store.close();

    const db = new DatabaseSync(dbPath);
    const row = db
      .prepare("SELECT short_result FROM chat_messages WHERE id = ?")
      .get(created.id) as { short_result: string | null };
    db.close();
    expect(row.short_result).not.toContain(SECRET);
    expect(row.short_result).toContain("[REDACTED]");
  });
});

// ---------------------------------------------------------------------------
// currentGatewayEgressConfig — fail-open env parse fix (item 1)
// ---------------------------------------------------------------------------

describe("currentGatewayEgressConfig — fault-tolerant env egress parsing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a credentialed HTTPS_PROXY does not silently produce undefined egress — caBundlePath survives", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-egress-ft-");
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        HTTPS_PROXY: "http://user:pass@corp-proxy.invalid:8080",
        KEIKO_CA_BUNDLE_PATH: "/etc/keiko/corp-ca.pem",
      },
      store,
    });
    const egress = currentGatewayEgressConfig(deps);
    // Bad HTTPS_PROXY must NOT cause caBundlePath to be silently dropped.
    expect(egress?.caBundlePath).toBe("/etc/keiko/corp-ca.pem");
    expect(egress?.httpsProxy).toBeUndefined();
    // A warning must have been logged naming the env var, never the value.
    expect(warn).toHaveBeenCalled();
    const warningText = (warn.mock.calls[0] as string[])[0] ?? "";
    expect(warningText).toContain("HTTPS_PROXY");
    expect(warningText).not.toContain("pass");
    store.close();
  });

  it("a malformed HTTP_PROXY does not discard a valid noProxy setting", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = createInMemoryUiStore();
    const evidenceDir = tmp("ev-egress-noproxy-");
    const deps = buildUiHandlerDeps({
      configPath: join(evidenceDir, "missing-keiko.config.json"),
      evidenceDir,
      env: {
        HTTP_PROXY: "ftp://invalid-scheme.invalid",
        NO_PROXY: "localhost,127.0.0.1",
      },
      store,
    });
    const egress = currentGatewayEgressConfig(deps);
    expect(egress?.httpProxy).toBeUndefined();
    expect(egress?.noProxy).toEqual(["localhost", "127.0.0.1"]);
    expect(warn).toHaveBeenCalled();
    store.close();
  });
});

// ---------------------------------------------------------------------------
// reconcileTaskWorkspacesAtStartup — synchronous-throw guard (Issue #447 / S4822 fix)
// ---------------------------------------------------------------------------

describe("reconcileTaskWorkspacesAtStartup", () => {
  function fakeReconciliationService(
    reconcile: WorkspaceReconciliationService["reconcile"],
  ): WorkspaceReconciliationService {
    return {
      report: (): WorkspaceReconciliationReport => {
        throw new Error("report() must never be called by startup reconciliation");
      },
      reconcile,
    };
  }

  it("is a no-op when no reconciliation service was composed", () => {
    expect(() => {
      reconcileTaskWorkspacesAtStartup(undefined);
    }).not.toThrow();
  });

  it("does not throw when reconcile() rejects and records a body-free diagnostic", async () => {
    const failure = new Error("sensitive reconciliation IO path");
    failure.stack =
      "Error: sensitive reconciliation IO path\n    at reconcile (file:///app/packages/keiko-server/dist/task-workspace/reconciliation.js:12:4)";
    const rejection = Promise.reject(failure);
    const service = fakeReconciliationService(() => rejection);
    const records: ServerDiagnosticRecord[] = [];

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    expect(() => {
      reconcileTaskWorkspacesAtStartup(
        service,
        { record: (record) => records.push(record) },
        "bootstrap-parent-correlation-1",
      );
    }).not.toThrow();

    // Flush microtasks so the `.catch` on the detached promise has a chance to settle before
    // asserting no unhandled rejection leaked to the process.
    await rejection.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));

    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) as unknown,
      parentCorrelationId: "bootstrap-parent-correlation-1",
      errorClass: "Error",
      frames: ["packages/keiko-server/dist/task-workspace/reconciliation.js:12:4"],
      message: DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      operation: "task-workspace.reconcile.startup",
      source: "task-workspace.bootstrap",
    });
    expect(JSON.stringify(records)).not.toContain("sensitive");
  });

  it("records a synchronous reconcile throw without failing construction", async () => {
    // A non-conforming implementation (e.g. a test double, or a degraded environment) could throw
    // synchronously instead of returning a rejected Promise. Startup construction must still
    // remain available — the persisted classification stays untouched until the next pass.
    const service = fakeReconciliationService(() => {
      throw new Error("synchronous reconciliation failure");
    });
    const records: ServerDiagnosticRecord[] = [];

    expect(() => {
      reconcileTaskWorkspacesAtStartup(
        service,
        { record: (record) => records.push(record) },
        "bootstrap-parent-correlation-1",
      );
    }).not.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) as unknown,
      parentCorrelationId: "bootstrap-parent-correlation-1",
      errorClass: "Error",
      operation: "task-workspace.reconcile.startup",
    });
    expect(JSON.stringify(records)).not.toContain("synchronous reconciliation failure");
  });

  it("does not throw when reconcile() resolves normally", async () => {
    let received: readonly unknown[] = [];
    const report: WorkspaceReconciliationReport = {
      schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
      generatedAt: new Date(0).toISOString(),
      entries: [],
      activeRestoration: { kind: "none" },
    };
    const service = fakeReconciliationService((...args) => {
      received = args;
      return Promise.resolve(report);
    });

    expect(() => {
      reconcileTaskWorkspacesAtStartup(service, undefined, "bootstrap-parent-correlation-1");
    }).not.toThrow();
    await Promise.resolve();
    expect(received).toEqual([
      undefined,
      expect.stringMatching(/^[0-9a-f-]{36}$/u) as unknown,
      "bootstrap-parent-correlation-1",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Coding-runtime deployment ceiling and readiness reason threading (#2475)
// ---------------------------------------------------------------------------

describe("buildUiHandlerDeps — coding-runtime ceiling and unavailable reason (#2475)", () => {
  function depsWithEnv(
    env: NodeJS.ProcessEnv,
    ceilingOption?: "supervised-coding",
  ): ReturnType<typeof buildUiHandlerDeps> {
    return buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-ceiling-"),
      // A prepared npm runtime package may be present beside this checkout after a staged
      // qualification run. Pin the absent CLI entry so this test always exercises the
      // platform-unqualified branch, independently of local install artifacts.
      env: { KEIKO_CLI_BIN_PATH: join(tmp("missing-cli-entry-"), "entry.js"), ...env },
      uiDbPath: join(tmp("ceiling-state-"), "keiko-ui.db"),
      ...(ceilingOption === undefined ? {} : { codingRuntimeDeploymentCeiling: ceilingOption }),
    });
  }

  // #3873: the Authority Envelope duration is an operator setting parsed once at composition, before
  // runtime activation; an invalid value fails the composition closed instead of minting a silently
  // defaulted envelope later, whether or not the runtime activates on this host. Keiko does not limit
  // tokens (#4346): the former `KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS` setting is no longer read, so
  // even an invalid value of it no longer fails the composition.
  it("fails closed at composition on an invalid envelope bound setting", () => {
    expect(() => depsWithEnv({ KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES: "0" })).toThrow(
      RangeError,
    );
    expect(() => depsWithEnv({ KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS: "1.5" })).not.toThrow();
  });

  it("records once, body-free, that the retired prompt-token setting is ignored (#4346)", () => {
    const record = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation(() => undefined);
    try {
      depsWithEnv({});
      expect(
        record.mock.calls.filter(([entry]) => entry.message === "retired-setting-ignored"),
      ).toEqual([]);
      depsWithEnv({ KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS: "200000" });
      const retired = record.mock.calls
        .map(([entry]) => entry)
        .filter((entry) => entry.message === "retired-setting-ignored");
      expect(retired).toHaveLength(1);
      expect(retired[0]).toMatchObject({
        operation: "coding-runtime.composition.retired-setting",
        diagnosticOutcome: "routine",
        code: "setting=prompt-token-allowance",
      });
      expect(JSON.stringify(retired[0])).not.toContain("200000");
    } finally {
      record.mockRestore();
    }
  });

  it("intersects explicit option and environment ceilings before defaulting to all-mode availability", () => {
    const fromOption = depsWithEnv(
      { KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery" },
      "supervised-coding",
    );
    expect(fromOption.codingRuntimeDeploymentCeiling).toBe("supervised-coding");
    const fromEnv = depsWithEnv({ KEIKO_CODING_DEPLOYMENT_CEILING: "supervised-coding" });
    expect(fromEnv.codingRuntimeDeploymentCeiling).toBe("supervised-coding");
    const fromDefault = depsWithEnv({});
    expect(fromDefault.codingRuntimeDeploymentCeiling).toBe("autonomous-delivery");
  });

  it("keeps memory approval semantics when all Coding modes are available by default", () => {
    const deps = depsWithEnv({});
    expect(deps.codingRuntimeDeploymentCeiling).toBe("autonomous-delivery");
    expect(resolveMemoryCaptureAutonomyMode(deps)).toBe("governed-assist");
    expect(resolveMemoryCaptureAutonomyMode(deps, "autonomous-delivery")).toBe("governed-assist");
    deps.store.updateMemoryAutonomyPolicy("autonomous-delivery", 0);
    expect(resolvePersistedMemoryAutonomyMode(deps)).toBe("governed-assist");
  });

  it("preserves explicitly configured Memory ceilings", () => {
    const fromOption = depsWithEnv({}, "supervised-coding");
    const fromEnv = depsWithEnv({ KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery" });
    expect(resolveMemoryCaptureAutonomyMode(fromOption)).toBe("supervised-coding");
    expect(resolveMemoryCaptureAutonomyMode(fromEnv)).toBe("autonomous-delivery");
  });

  it("rejects an unrecognized explicit ceiling environment value fail-closed", () => {
    for (const value of ["", "yolo", "AUTONOMOUS-DELIVERY", "supervised_coding"]) {
      const deps = depsWithEnv({ KEIKO_CODING_DEPLOYMENT_CEILING: value });
      expect(deps.codingRuntimeDeploymentCeiling).toBe("governed-assist");
    }
  });

  it("threads the precise activation unavailable reason for the readiness projection", () => {
    // No packaged install and no dev-lane opt-in: activation is honestly platform-unqualified.
    const unqualified = depsWithEnv({});
    expect(unqualified.codingRuntimeHostQualified).toBe(false);
    expect(unqualified.codingRuntimeUnavailableReason).toBe("platform-unqualified");
    // The kill switch dominates every other prerequisite.
    const disabled = depsWithEnv({ KEIKO_CODING_SIDECAR_DISABLED: "1" });
    expect(disabled.codingRuntimeUnavailableReason).toBe("runtime-disabled");
  });

  // ADR-0137 D1: the repository-instructions opt-out is parsed once at composition, next to the
  // deployment ceiling; an explicit value that is neither true nor false fails the composition
  // closed instead of silently picking a behaviour.
  it("accepts the repository-instructions opt-out and rejects any other explicit value", () => {
    expect(depsWithEnv({ KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED: "false" })).toBeDefined();
    expect(depsWithEnv({ KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED: "true" })).toBeDefined();
    for (const value of ["", "1", "yes", "off"]) {
      expect(() => depsWithEnv({ KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED: value })).toThrow(
        RangeError,
      );
    }
  });
});

// Epic #2285 Wave 2 audit follow-up (#2628). The only production wiring of
// "revoke trust -> stop running managed language servers" lives in buildPeripherals: the
// fallback WorkspaceScriptTrustService is created with an onRestricted callback that calls
// propagateManagedLspRestriction. When callers inject a trust service — which is how the
// route/integration suites construct one — the fallback branch is skipped and, without the
// fix, the restriction is silently dropped for the composition that production tests use.
// Both tests below drive the real assembly (buildUiHandlerDeps) and observe the injected
// managedLspControl's restrict() calls to prove the propagation on both paths.
describe("buildUiHandlerDeps — workspace-trust revocation stops managed language servers (#2628)", () => {
  const TRUST_LSP_MANIFEST = JSON.stringify({
    name: "trust-lsp-fixture",
    scripts: { test: "vitest run" },
    devDependencies: { vitest: "1.0.0" },
  });

  interface RestrictionRecorder {
    readonly control: ManagedLspControlService;
    readonly restricted: string[];
  }

  function recordingManagedLspControl(): RestrictionRecorder {
    const restricted: string[] = [];
    const notUsed = (name: string): (() => Promise<never>) => {
      return () => Promise.reject(new Error(`ManagedLspControlService.${name} not used in test`));
    };
    return {
      restricted,
      control: {
        stateDir: "/nonexistent-managed-lsp-state",
        read: notUsed("read"),
        readConfiguration: notUsed("readConfiguration"),
        mutate: notUsed("mutate"),
        restrict: (realRoot: string): Promise<void> => {
          restricted.push(realRoot);
          return Promise.resolve();
        },
      },
    };
  }

  function seedTrustFixture(prefix: string): { root: string; canonicalRoot: string } {
    const root = tmp(prefix);
    writeFileSync(join(root, "package.json"), TRUST_LSP_MANIFEST, "utf8");
    return { root, canonicalRoot: realpathSync(root) };
  }

  it("propagates revoke to the managed-LSP control when the trust service is the fallback service (regression pin)", async () => {
    const store = createInMemoryUiStore();
    const { root, canonicalRoot } = seedTrustFixture("keiko-trust-lsp-fallback-");
    store.createProject(root);
    const lsp = recordingManagedLspControl();
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("keiko-trust-lsp-fallback-ev-"),
      env: {},
      store,
      uiDbPath: join(tmp("keiko-trust-lsp-fallback-state-"), "keiko-ui.db"),
      managedLspControl: lsp.control,
    });
    try {
      deps.workspaceScriptTrust?.grant(root);
      expect(lsp.restricted).toEqual([]);
      deps.workspaceScriptTrust?.revoke(root);
      expect(lsp.restricted).toEqual([canonicalRoot]);
    } finally {
      await deps.dispose?.();
    }
  }, 15000);

  it("unsubscribes the injected trust service on dispose so a later revoke cannot reach a disposed managedLspControl (#2628)", async () => {
    // Guards the Qodo finding on PR #2688: resolveTrustAndManagedLspControl subscribes a
    // listener that captures the assembly-scoped managedLspControl closure; if the
    // injected trust service outlives the deps (test doubles reused across assemblies),
    // dispose() must remove the listener so a subsequent revoke does not fire into a
    // disposed dependency graph.
    const store = createInMemoryUiStore();
    const { root, canonicalRoot } = seedTrustFixture("keiko-trust-lsp-unsub-");
    store.createProject(root);
    const injectedTrust = createWorkspaceScriptTrustService({ store });
    const firstLsp = recordingManagedLspControl();
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("keiko-trust-lsp-unsub-ev-"),
      env: {},
      store,
      uiDbPath: join(tmp("keiko-trust-lsp-unsub-state-"), "keiko-ui.db"),
      workspaceScriptTrust: injectedTrust,
      managedLspControl: firstLsp.control,
    });
    injectedTrust.grant(root);
    injectedTrust.revoke(root);
    expect(firstLsp.restricted).toEqual([canonicalRoot]);
    await deps.dispose?.();
    firstLsp.restricted.length = 0;
    // Re-grant then revoke; the disposed deps' listener must not re-fire.
    injectedTrust.grant(root);
    injectedTrust.revoke(root);
    expect(firstLsp.restricted).toEqual([]);
  }, 15000);

  it("propagates revoke to the managed-LSP control when the trust service is INJECTED (failure-first, #2628)", async () => {
    // Before the fix, this call sequence produces `lsp.restricted === []` because
    // buildPeripherals only wires propagateManagedLspRestriction into the fallback
    // WorkspaceScriptTrustService and silently drops it whenever a trust service is
    // supplied via BuildHandlerDepsOptions.workspaceScriptTrust. After the fix,
    // propagation is wired regardless of injection, so revoke reaches the managed LSP
    // control and the injected recorder captures the canonical root.
    const store = createInMemoryUiStore();
    const { root, canonicalRoot } = seedTrustFixture("keiko-trust-lsp-injected-");
    store.createProject(root);
    const injectedTrust = createWorkspaceScriptTrustService({ store });
    const lsp = recordingManagedLspControl();
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("keiko-trust-lsp-injected-ev-"),
      env: {},
      store,
      uiDbPath: join(tmp("keiko-trust-lsp-injected-state-"), "keiko-ui.db"),
      workspaceScriptTrust: injectedTrust,
      managedLspControl: lsp.control,
    });
    try {
      injectedTrust.grant(root);
      expect(lsp.restricted).toEqual([]);
      injectedTrust.revoke(root);
      expect(lsp.restricted).toEqual([canonicalRoot]);
    } finally {
      await deps.dispose?.();
    }
  }, 15000);
});

describe("buildUiHandlerDeps — Atlassian registry isolation (KEIKO-0565, PR #3289 review)", () => {
  it("keeps two independently composed deps graphs from sharing approvals, sync jobs, or activity", async () => {
    const depsA = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("atlassian-isolation-a-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    const depsB = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("atlassian-isolation-b-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    try {
      // The composition root already builds two distinct instances per graph...
      expect(depsA.atlassianActionApprovalRegistry).toBeDefined();
      expect(depsA.atlassianActionApprovalRegistry).not.toBe(depsB.atlassianActionApprovalRegistry);
      expect(depsA.atlassianSyncJobRegistry).toBeDefined();
      expect(depsA.atlassianSyncJobRegistry).not.toBe(depsB.atlassianSyncJobRegistry);

      // ...and THE regression assertion: the resolver every real consumer (syncRoutes.ts,
      // writeActionRoutes.ts, actionActivity.ts, syncService.ts) actually calls at runtime must
      // pick each graph's OWN instance, never the process-wide module singleton — that mismatch
      // (consumers bypassing these already-isolated fields) was the actual KEIKO-0565 gap.
      expect(resolveAtlassianActionApprovalRegistry(depsA)).toBe(
        depsA.atlassianActionApprovalRegistry,
      );
      expect(resolveAtlassianSyncJobRegistry(depsA)).toBe(depsA.atlassianSyncJobRegistry);

      // Create an approval through depsA's resolved registry only; depsB's must not see it.
      const created = resolveAtlassianActionApprovalRegistry(depsA).create({
        approval: {
          schemaVersion: "1",
          approvalId: "apr_isolation-test",
          connectorId: "confluence:isolation-test",
          provider: "confluence",
          actionType: "add-page-comment",
          actionClass: "connector-write",
          requiredScope: "knowledge-base.write",
          risk: "low",
          reviewReason: "deterministic-risk-approval-required",
          correlationId: "req_isolation-test",
          requestedAt: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
        },
        authority: {
          runId: "run-isolation-test",
          envelopeDigest: "digest-isolation-test",
          workspaceRoot: "/repo",
        },
        authRef: "atlassian:confluence:isolation-test",
        payload: {
          kind: "write-action",
          action: { type: "add-page-comment", pageId: "1", commentText: "isolation" },
        },
      });
      expect(created.ok).toBe(true);
      expect(resolveAtlassianActionApprovalRegistry(depsA).listPending()).toHaveLength(1);
      expect(resolveAtlassianActionApprovalRegistry(depsB).listPending()).toHaveLength(0);

      // Record a sync-activity entry through depsA's resolved registry only; depsB's must not
      // see it either — the same registry backs both jobs and the activity ring.
      resolveAtlassianSyncJobRegistry(depsA).recordActivity({
        schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
        activityId: "act_isolation-test",
        occurredAt: Date.now(),
        connectorId: "confluence:isolation-test",
        provider: "confluence",
        actionType: "add-page-comment",
        actionClass: "connector-write",
        disposition: "allowed",
        outcome: "succeeded",
        correlationId: "req_isolation-test",
        durationMs: 0,
      });
      expect(
        resolveAtlassianSyncJobRegistry(depsA).listActivity("confluence:isolation-test"),
      ).toHaveLength(1);
      expect(
        resolveAtlassianSyncJobRegistry(depsB).listActivity("confluence:isolation-test"),
      ).toHaveLength(0);
    } finally {
      await depsA.dispose?.();
      await depsB.dispose?.();
    }
  }, 15000);
});

// Regression: #2906 round 2. createUiHandlerDispose never reset either graph-owned Atlassian
// registry: a pending approval or recorded activity written on a graph SURVIVED that graph's own
// dispose() call, indistinguishable from live state. Pins that dispose() actually clears both
// registries on the graph it belongs to, and that a SEPARATE, still-active graph is unaffected
// either way -- writes made on A never land on B, whether A is later disposed or not.
describe("buildUiHandlerDeps — Atlassian registry disposal (#2906 round 2)", () => {
  it("dispose() clears graph A's pending approvals and sync activity without touching graph B", async () => {
    const depsA = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("atlassian-dispose-a-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    const depsB = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("atlassian-dispose-b-"),
      env: {},
      store: createInMemoryUiStore(),
    });
    try {
      const created = resolveAtlassianActionApprovalRegistry(depsA).create({
        approval: {
          schemaVersion: "1",
          approvalId: "apr_dispose-test",
          connectorId: "confluence:dispose-test",
          provider: "confluence",
          actionType: "add-page-comment",
          actionClass: "connector-write",
          requiredScope: "knowledge-base.write",
          risk: "low",
          reviewReason: "deterministic-risk-approval-required",
          correlationId: "req_dispose-test",
          requestedAt: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
        },
        authority: {
          runId: "run-dispose-test",
          envelopeDigest: "digest-dispose-test",
          workspaceRoot: "/repo",
        },
        authRef: "atlassian:confluence:dispose-test",
        payload: {
          kind: "write-action",
          action: { type: "add-page-comment", pageId: "1", commentText: "dispose" },
        },
      });
      expect(created.ok).toBe(true);
      resolveAtlassianSyncJobRegistry(depsA).recordActivity({
        schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
        activityId: "act_dispose-test",
        occurredAt: Date.now(),
        connectorId: "confluence:dispose-test",
        provider: "confluence",
        actionType: "add-page-comment",
        actionClass: "connector-write",
        disposition: "allowed",
        outcome: "succeeded",
        correlationId: "req_dispose-test",
        durationMs: 0,
      });
      expect(resolveAtlassianActionApprovalRegistry(depsA).listPending()).toHaveLength(1);
      expect(
        resolveAtlassianSyncJobRegistry(depsA).listActivity("confluence:dispose-test"),
      ).toHaveLength(1);

      // Disposing graph A must clear ITS OWN registries -- before the fix, createUiHandlerDispose
      // never called reset(), so both the pending approval and the recorded activity survived
      // disposal, indistinguishable from a live graph.
      await depsA.dispose?.();
      expect(resolveAtlassianActionApprovalRegistry(depsA).listPending()).toHaveLength(0);
      expect(
        resolveAtlassianSyncJobRegistry(depsA).listActivity("confluence:dispose-test"),
      ).toHaveLength(0);

      // Graph B was never touched: no write from A ever landed there, disposing A notwithstanding.
      expect(resolveAtlassianActionApprovalRegistry(depsB).listPending()).toHaveLength(0);
      expect(
        resolveAtlassianSyncJobRegistry(depsB).listActivity("confluence:dispose-test"),
      ).toHaveLength(0);
    } finally {
      await depsB.dispose?.();
    }
  }, 15000);
});

describe("Local checkout activity projection composition", () => {
  it("purges prior workspace activity before a Local selection and keeps the real binding", async () => {
    const root = snapshotWorkspace().root;
    const projection = createCodingSafeActivityProjection({ now: () => 1_800_000_000_000 });
    projection.open({
      runId: "old-run",
      workspaceId: "old-workspace",
      authorityExpiresAt: new Date(1_800_000_060_000).toISOString(),
      workspaceIsCurrent: () => true,
    });
    const purge = vi.spyOn(projection, "purgeAll");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("local-activity-evidence-"),
      env: {},
      initialProjectPath: root,
      uiDbPath: join(tmp("local-activity-ui-"), "keiko-ui.db"),
      codingRuntimeStartConfirmationConsumer: { consume: () => undefined },
      codingRuntimeProductionPorts: {
        backend: {
          safeActivityProjection: projection,
          createRun: (): never => {
            throw new Error("No model run is expected");
          },
        },
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () => Promise.reject(new Error("No editor action is expected")),
        },
      },
    });
    try {
      expect(deps.codingSafeActivityProjection).toBe(projection);
      const selectLocal = deps.workspaceLifecycle?.selectLocal;
      if (selectLocal === undefined) throw new Error("Local selection was not composed");
      const active = selectLocal({ root, branch: "main", requestedBy: "operator" });
      expect(purge).toHaveBeenCalledWith("workspace-switch");
      expect(active.binding.activeRoot).toBe(root);
      expect(deps.workspaceLifecycle?.getActive()?.binding).toEqual(active.binding);
      expect(projection.currentContent()).toBeNull();
      // #4271: the activation route asks the composed lifecycle whether a Local checkout can be
      // reselected; the activity wrapper must not drop that answer.
      expect(deps.workspaceLifecycle?.selectable?.(active.instance.workspaceId)).toBe(true);
    } finally {
      await deps.dispose?.();
    }
  });
});

describe("runtime gateway accepted source and active inventory", () => {
  function inventoryDeps(): ReturnType<typeof buildUiHandlerDeps> {
    return buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-inventory-owner-"),
      env: {},
      store: createInMemoryUiStore(),
    });
  }

  function inventoryConfig(): GatewayConfig {
    return parseGatewayConfig({
      providers: ["retained-chat", "removed-chat"].map((modelId) => ({
        modelId,
        baseUrl: "https://inventory.example.invalid/v1",
        apiKey: "synthetic-inventory-credential",
        catalogOrigin: "discovered",
        timeoutMs: 1000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      })),
    });
  }

  function retrievalInventoryConfig(): GatewayConfig {
    const config = inventoryConfig();
    return parseGatewayConfig({
      ...config,
      providers: [
        ...config.providers,
        ...["vectors-primary", "vectors-secondary"].map((modelId) => ({
          modelId,
          baseUrl: "https://inventory.example.invalid/v1",
          apiKey: "synthetic-inventory-credential",
          capability: createDefaultEmbeddingCapability(modelId),
        })),
      ],
      reranker: {
        modelId: "previous-rank-engine",
        baseUrl: "https://ranking.example.invalid/v1",
        apiKey: "synthetic-rank-credential",
      },
    });
  }

  it("records central model changes only for the published configuration", async () => {
    const log = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: log, level: "info" }));
    const deps = inventoryDeps();
    const initial = retrievalInventoryConfig();
    const holder = deps.gatewayConfig;
    if (holder?.replaceConfigured === undefined || initial.reranker === undefined)
      throw new TypeError("Expected a gateway and reranker.");
    const changed: GatewayConfig = {
      ...initial,
      retrieval: { embeddingModelId: "vectors-secondary" },
      reranker: { ...initial.reranker, modelId: "next-rank-engine" },
    };

    try {
      holder.set(initial, true, "retrieval-initial");
      holder.replaceConfigured(changed, "retrieval-edited");
      holder.set({ ...changed }, true, "retrieval-resaved");

      const events = log.events.filter(
        (event) =>
          event.op === "gateway.retrieval.model-changed" &&
          event.correlationId !== "retrieval-initial",
      );
      expect(events).toHaveLength(2);
      expect(events).toMatchObject([
        {
          correlationId: "retrieval-edited",
          extra: {
            role: "embedding",
            previousModelIdDigest: modelIdEvidence("vectors-primary").modelIdDigest,
            nextModelIdDigest: modelIdEvidence("vectors-secondary").modelIdDigest,
          },
        },
        {
          correlationId: "retrieval-edited",
          extra: {
            role: "reranker",
            previousModelIdDigest: modelIdEvidence("previous-rank-engine").modelIdDigest,
            nextModelIdDigest: modelIdEvidence("next-rank-engine").modelIdDigest,
          },
        },
      ]);
      for (const event of events) {
        expectActivityLogProof(
          "gateway.retrieval.model-changed.line",
          formatActivityLogProofLine(event),
        );
      }
      expect(JSON.stringify(events)).not.toMatch(
        /vectors-|rank-engine|example\.invalid|credential/u,
      );
    } finally {
      await deps.dispose?.();
    }
  });

  it("records a central fallback when the catalog removes its prior embedding", async () => {
    const log = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: log, level: "info" }));
    const deps = inventoryDeps();
    const initial = retrievalInventoryConfig();
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new TypeError("Expected a gateway catalog.");
    try {
      holder.set(initial, true, "retrieval-initial");
      const generation = holder.generation();
      const revised = {
        ...initial,
        providers: initial.providers.filter(({ modelId }) => modelId !== "vectors-primary"),
      };
      expect(holder.replaceCatalog(revised, generation, "retrieval-catalog")).toBe(true);
      expect(holder.replaceCatalog(initial, generation, "retrieval-stale")).toBe(false);

      expect(
        log.events.filter(
          (event) =>
            event.op === "gateway.retrieval.model-changed" &&
            event.correlationId !== "retrieval-initial",
        ),
      ).toMatchObject([
        {
          correlationId: "retrieval-catalog",
          extra: {
            role: "embedding",
            previousModelIdDigest: modelIdEvidence("vectors-primary").modelIdDigest,
            nextModelIdDigest: modelIdEvidence("vectors-secondary").modelIdDigest,
          },
        },
      ]);
    } finally {
      await deps.dispose?.();
    }
  });

  it("binds transient Chat failure metadata to the current connection without readiness", async () => {
    const deps = inventoryDeps();
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new TypeError("Expected catalog owner.");
    const configured = inventoryConfig();
    holder.set(configured, true);
    const at = new Date().toISOString();
    const original = holder.generation();
    holder.recordVerifiedCapability(
      "retained-chat",
      { conversationReady: false },
      at,
      original,
      undefined,
      undefined,
      { conversationReadinessFailure: "transient" },
    );
    expect(holder.verifiedCapability("retained-chat")).toMatchObject({
      generation: original,
      conversationReadinessFailure: "transient",
      fields: { conversationReady: false },
    });
    expect(currentConversationReady(deps, "retained-chat")).toBe(false);
    expect(currentConversationReadinessPresentation(deps, "retained-chat")).toBeUndefined();
    holder.replaceCatalog({ ...configured, providers: configured.providers.slice(0, 1) }, original);
    expect(holder.verifiedCapability("retained-chat")).toMatchObject({
      generation: holder.generation(),
      conversationReadinessFailure: "transient",
    });
    expect(currentConversationReadinessPresentation(deps, "retained-chat")).toBeUndefined();
    holder.recordVerifiedCapability("retained-chat", { conversationReady: true }, at, original);
    expect(currentConversationReady(deps, "retained-chat")).toBe(false);
    const oldConnection = holder.generation();
    holder.set(
      {
        ...configured,
        providers: configured.providers.map((provider) => ({
          ...provider,
          apiKey: "rotated-synthetic-credential",
        })),
      },
      true,
    );
    holder.recordVerifiedCapability(
      "retained-chat",
      { conversationReady: false },
      at,
      oldConnection,
      undefined,
      undefined,
      { conversationReadinessFailure: "transient" },
    );
    expect(holder.verifiedCapability("retained-chat")).toBeUndefined();
    holder.recordVerifiedCapability("retained-chat", { conversationReady: false }, at);
    expect(holder.verifiedCapability("retained-chat")).not.toHaveProperty(
      "conversationReadinessFailure",
    );
    expect(currentConversationReadinessPresentation(deps, "retained-chat")).toBe(false);
    holder.recordVerifiedCapability(
      "retained-chat",
      { conversationReady: false },
      "invalid-time",
      holder.generation(),
      undefined,
      undefined,
      { conversationReadinessFailure: "transient" },
    );
    expect(currentConversationReadinessPresentation(deps, "retained-chat")).toBe(false);
    holder.recordVerifiedCapability(
      "retained-chat",
      { conversationReady: true },
      at,
      holder.generation(),
      undefined,
      undefined,
      { conversationReadinessFailure: "transient" },
    );
    expect(holder.verifiedCapability("retained-chat")).not.toHaveProperty(
      "conversationReadinessFailure",
    );
    expect(currentConversationReadinessPresentation(deps, "retained-chat")).toBe(true);
    await deps.dispose?.();
  });

  it("keeps accepted credentials and original checkedAt only for unchanged active providers", async () => {
    const deps = inventoryDeps();
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new TypeError("Expected catalog owner.");
    const configured = inventoryConfig();
    holder.set(configured, true);
    holder.recordVerifiedCapability(
      "retained-chat",
      { conversationReady: true },
      "2026-10-08T07:00:00.000Z",
    );
    holder.recordVerifiedCapability(
      "removed-chat",
      { conversationReady: true },
      "2026-10-08T07:01:00.000Z",
    );
    const observed = holder.generation();
    expect(
      holder.replaceCatalog(
        { ...configured, providers: configured.providers.slice(0, 1) },
        observed,
      ),
    ).toBe(true);
    expect(holder.configured?.()?.providers).toEqual(configured.providers);
    expect(holder.verifiedCapability("retained-chat")).toMatchObject({
      generation: holder.generation(),
      checkedAt: "2026-10-08T07:00:00.000Z",
      fields: { conversationReady: true },
    });
    expect(holder.verifiedCapability("removed-chat")).toBeUndefined();
    expect(holder.replaceCatalog(configured, observed)).toBe(false);
    holder.recordVerifiedCapability(
      "removed-chat",
      { conversationReady: true },
      "2026-10-08T08:00:00.000Z",
    );
    expect(holder.verifiedCapability("removed-chat")).toBeUndefined();
    await deps.dispose?.();
  });

  it("retains an empty active view and rejects stale observations after credential rotation", async () => {
    const deps = inventoryDeps();
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new TypeError("Expected catalog owner.");
    const configured = inventoryConfig();
    holder.set(configured, true);
    const before = holder.generation();
    expect(holder.replaceCatalog({ ...configured, providers: [], capabilities: [] }, before)).toBe(
      true,
    );
    expect(holder.current()?.providers).toEqual([]);
    expect(holder.forPersistence?.(holder.current() ?? configured).providers).toEqual(
      configured.providers,
    );
    expect(currentRedactionSecrets(deps)).toContain("synthetic-inventory-credential");
    holder.set(
      {
        ...configured,
        providers: configured.providers.map((provider) => ({
          ...provider,
          apiKey: "rotated-synthetic-credential",
        })),
      },
      true,
    );
    holder.recordVerifiedCapability(
      "retained-chat",
      { conversationReady: true },
      "2026-10-08T08:00:00.000Z",
      before,
    );
    expect(holder.verifiedCapability("retained-chat")).toBeUndefined();
    expect(holder.configured?.()?.providers[0]?.apiKey).toBe("rotated-synthetic-credential");
    await deps.dispose?.();
  });
  async function withFreshnessDeps(check: (deps: UiHandlerDeps) => void): Promise<void> {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          }),
        ),
      ),
    );
    const deps = inventoryDeps();
    try {
      deps.gatewayConfig?.set(inventoryConfig(), true);
      check(deps);
    } finally {
      await deps.dispose?.();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }

  it("retains a genuine startup success for the configuration generation without a five-minute recheck", async () => {
    await withFreshnessDeps((deps): void => {
      const holder = deps.gatewayConfig;
      holder?.recordVerifiedCapability(
        "retained-chat",
        { conversationReady: true },
        new Date().toISOString(),
      );
      const generation = holder?.generation();
      vi.setSystemTime(new Date("2026-10-08T12:04:59.999Z"));
      expect(currentConversationReady(deps, "retained-chat")).toBe(true);
      vi.setSystemTime(new Date("2026-10-08T12:05:00.000Z"));
      expect(holder?.generation()).toBe(generation);
      expect(currentConversationReady(deps, "retained-chat")).toBe(true);
      expect(currentConversationReadinessObservation(deps, "retained-chat")).toBe(true);
    });
  });

  it.each(["invalid-chat-time", "2026-10-08T12:05:00.000Z"])(
    "does not trust a successful chat timestamp that cannot describe the present: %s",
    async (checkedAt) => {
      await withFreshnessDeps((deps): void => {
        deps.gatewayConfig?.recordVerifiedCapability(
          "retained-chat",
          { conversationReady: true },
          checkedAt,
        );
        expect(currentConversationReady(deps, "retained-chat")).toBe(false);
        expect(currentConversationReadinessObservation(deps, "retained-chat")).toBeUndefined();
      });
    },
  );

  it("dates chat freshness separately from preserved feature evidence", async () => {
    await withFreshnessDeps((deps): void => {
      const holder = deps.gatewayConfig;
      const chatTime = new Date().toISOString();
      holder?.recordVerifiedCapability(
        "retained-chat",
        { streaming: true, conversationReady: true },
        "2026-10-07T12:00:00.000Z",
        holder.generation(),
        chatTime,
      );
      expect(holder?.verifiedCapability("retained-chat")).toMatchObject({
        checkedAt: "2026-10-07T12:00:00.000Z",
        conversationCheckedAt: chatTime,
        fields: { streaming: true, conversationReady: true },
      });
      expect(currentConversationReady(deps, "retained-chat")).toBe(true);
      vi.setSystemTime(new Date("2026-10-08T12:05:00.000Z"));
      expect(currentConversationReady(deps, "retained-chat")).toBe(true);
    });
  });
});

describe("production OpenCode tool profile (#3897)", () => {
  it("selects OpenCode's own tools on macOS and Windows and the direct profile on Linux", async () => {
    const { productionOpenCodeToolProfile } = await import("./deps.js");
    expect(productionOpenCodeToolProfile("darwin")).toBe("native");
    expect(productionOpenCodeToolProfile("linux")).toBe("direct");
    expect(productionOpenCodeToolProfile("win32")).toBe("native");
  });
});

function chatCatalogTestDeps(
  activityLog = createBufferedServerLogSink(),
): ReturnType<typeof buildUiHandlerDeps> {
  return buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("chat-catalog-"),
    env: {},
    store: createInMemoryUiStore(),
    activityLog,
  });
}

it("shares one lazy Jira catalog per graph and closes it on disposal (#4089)", async () => {
  const activityLog = createBufferedServerLogSink();
  const deps = chatCatalogTestDeps(activityLog);
  try {
    expect(deps.jiraChatCatalog).toBeDefined();
    const runtime = deps.jiraChatCatalog;
    if (runtime === undefined) throw new Error("Expected graph-owned managed catalog");
    const [first, second] = await Promise.all([runtime.get(), runtime.get()]);
    expect(second).toBe(first);
    // The default catalog offers exactly the curated production set (curated Jira tools, batch,
    // discovery and the local Knowledge tools); the rest of the canonical set is selected per turn.
    const toolCount = JIRA_DEFAULT_CATALOG_TOOLS.length;
    expect(first.handlerBindings.map((handler) => handler.catalogAction).sort()).toEqual(
      [...JIRA_DEFAULT_CATALOG_TOOLS].sort(),
    );
    expect(
      activityLog.events.filter((event) => event.op === "mcp.managed.lifecycle"),
    ).toMatchObject([
      { extra: { phase: "listed", toolCount, reason: "none" } },
      { extra: { phase: "admitted", toolCount, reason: "none" } },
    ]);
    expect(first.handlerBindings).toHaveLength(toolCount);
    expect(first.handlerBindings.every((handler) => handler.readiness() === "ready")).toBe(true);
    await deps.dispose?.();
    await expect(runtime.get()).rejects.toMatchObject({ reason: "handler-unavailable" });
    expect(first.handlerBindings.every((handler) => handler.readiness() === "unavailable")).toBe(
      true,
    );
  } finally {
    await deps.dispose?.();
  }
});

it("isolates Jira catalog hosts between application graphs (#4089)", async () => {
  const first = chatCatalogTestDeps();
  const second = chatCatalogTestDeps();
  try {
    const [a, b] = await Promise.all([first.jiraChatCatalog?.get(), second.jiraChatCatalog?.get()]);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
    await first.dispose?.();
    expect(b?.handlerBindings.every((handler) => handler.readiness() === "ready")).toBe(true);
    expect(await second.jiraChatCatalog?.get()).toBe(b);
  } finally {
    await first.dispose?.();
    await second.dispose?.();
  }
});

it.each([false, true])(
  "closes a Jira catalog before/during discovery: started=%s (#4089)",
  async (start) => {
    const deps = chatCatalogTestDeps();
    try {
      const runtime = deps.jiraChatCatalog;
      if (runtime === undefined) throw new Error("Expected graph-owned managed catalog");
      const pending = start ? runtime.get() : undefined;
      const results = await Promise.allSettled([pending, runtime.close(), runtime.close()]);
      expect(results[0].status).toBe(start ? "rejected" : "fulfilled");
      expect(results.slice(1).every((result) => result.status === "fulfilled")).toBe(true);
      await expect(runtime.get()).rejects.toMatchObject({ reason: "handler-unavailable" });
    } finally {
      await deps.dispose?.();
    }
  },
);

it("owns Chat authority per deps graph and clears only that graph on disposal (#4084)", async () => {
  const first = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("chat-authority-a-"),
    env: {},
    store: createInMemoryUiStore(),
  });
  const second = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("chat-authority-b-"),
    env: {},
    store: createInMemoryUiStore(),
  });
  try {
    expect(first.agentAuthorityRegistry).toBeDefined();
    expect(first.agentAuthorityRegistry).not.toBe(second.agentAuthorityRegistry);
    const firstRegistry = first.agentAuthorityRegistry;
    const secondRegistry = second.agentAuthorityRegistry;
    if (firstRegistry === undefined || secondRegistry === undefined)
      throw new Error("Expected graph-owned registries");
    const value = chatAuthorityFixture();
    const registered = firstRegistry.registerChat(
      value,
      "autonomous-delivery",
      CHAT_AUTHORITY_TEST_NOW,
    );
    if (!registered.ok) throw new Error("Expected graph-owned authority");
    expect(
      secondRegistry.resolveChat(
        registered.authorityRef,
        value.subject,
        "autonomous-delivery",
        CHAT_AUTHORITY_TEST_NOW,
      ).ok,
    ).toBe(false);
    const other = secondRegistry.registerChat(
      { ...value, runId: "graph-b-authority" },
      "autonomous-delivery",
      CHAT_AUTHORITY_TEST_NOW,
    );
    if (!other.ok) throw new Error("Expected independent authority");
    await first.dispose?.();
    expect(
      firstRegistry.resolveChat(
        registered.authorityRef,
        value.subject,
        "autonomous-delivery",
        CHAT_AUTHORITY_TEST_NOW,
      ).ok,
    ).toBe(false);
    expect(
      secondRegistry.resolveChat(
        other.authorityRef,
        value.subject,
        "autonomous-delivery",
        CHAT_AUTHORITY_TEST_NOW,
      ).ok,
    ).toBe(true);
  } finally {
    await first.dispose?.();
    await second.dispose?.();
  }
});
