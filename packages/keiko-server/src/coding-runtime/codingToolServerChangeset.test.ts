import { deferred } from "../_support.js";
import { codingToolEditPresentation, createCodingToolFacade } from "./codingToolFacade.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { createCodingToolAuthorityPort } from "./codingToolAuthorityPort.js";
import { runNativeWorkspaceWrite } from "./nativeWriteGate.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { DatabaseSync } from "node:sqlite";
import { runMigrations } from "../store/schema.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./codingRuntimeWorkspaceBinding.js";
import { runtimeEditSession } from "./runtimeEditIdentity.js";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  CodingWorkbenchRuntimeEvent,
  EditorAgentSessionSnapshot,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  executeVerificationEnforced,
  timedNetworkIsolationProbe,
  type ExecuteVerificationResult,
} from "../editor/verificationExecution.js";
import { createVerificationRunnerManager } from "../editor/verificationRunner.js";
import { CodingRuntimeRunEffortLedger } from "./codingRuntimeRunEffort.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { WorkspaceRootAccessOutcome } from "../task-workspace/workspace-root-access.js";
import {
  grantedWorkspaceRootAccess,
  createOrdinaryWorkspaceRootAccess,
  resolveLifecycleManagedWorkspaceRootAccess,
  workspaceRootAccessOrUndefined,
} from "../task-workspace/workspace-root-access.js";
import { deriveManagedWorktreePath } from "../task-workspace/naming.js";
import { inspectManagedGitdirIdentity } from "../task-workspace/gitdir-identity.js";
import { assertManagedRootOwned } from "../task-workspace/managed-root.js";
import {
  EditorAgentAuthorityRegistry,
  editorAgentWorkspaceRootDigest,
} from "../editor/agentAuthorityRegistry.js";
import { editorAgentRegistry } from "../editor/agentSessionRegistry.js";
import * as editorRoutes from "../editor/agentRoutes.js";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { buildBinding } from "../task-workspace/binding.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { createMaterializedPatchRegistry } from "./materializedPatchRegistry.js";
import { codingVerificationTargetDigest } from "./projectCheckTargets.js";
import {
  createProductionManagedWorktreeToolFacade,
  type ProductionManagedWorktreeToolInput,
} from "./productionManagedWorktreeTools.js";
import {
  productionRuntimeAuthorityFacts,
  resolveProductionRuntimeContext,
  type ProductionWorkspaceAuthorityInput,
} from "./productionRuntimeWorkspaceAuthority.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import type { CodingToolResult } from "./codingToolIpc.js";
import type { CodingToolReplacementEdit } from "./codingToolReplacementEdits.js";
import {
  createCodingRuntimeEditorMutationLeaseBroker,
  createCodingRuntimeEditorMutationLeaseCoordinator,
} from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import {
  createCodingToolReadEditPorts,
  type CodingToolReadEditPortDeps,
  type CodingToolReadEditPorts,
} from "./codingToolReadEditPorts.js";
import {
  secureWorkspaceTextDigest,
  type SecureWorkspaceTextReadPort,
  type SecureWorkspaceTextReadResult,
} from "./secureWorkspaceTextRead.js";
import { decodeSecureWorkspaceText } from "./secureWorkspaceTextReadProtocol.js";
import type {
  RuntimeChangesetApplyInput,
  RuntimeChangesetApplyPort,
} from "../editor/agentRoutes.js";
import type { CodingToolEditOutcome, CodingToolMutationGuard } from "./codingToolFacadePorts.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  createProductionRuntimeOperationGuard,
  createProductionRuntimeTaskDispatcher,
  type ProductionRuntimeRunRecord,
} from "./productionCodingRuntimePorts.js";
import { createContainedNodeWorkspaceWriter } from "@oscharko-dev/keiko-tools/internal/writer";
import { createInMemoryUiStore, createNodeUiStore, type UiStore } from "../store/index.js";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";

const RUN_ID = "run-4933";
const ENVELOPE_DIGEST = "a".repeat(64);
const roots: string[] = [];
const disposers: (() => void)[] = [];

function git(root: string, args: readonly string[]): void {
  execFileSync("git", ["-c", "commit.gpgsign=false", "-C", root, ...args], { stdio: "ignore" });
}

function managedInstance(root: string, repositoryRoot: string): WorkspaceInstance {
  const identity = inspectManagedGitdirIdentity(root, repositoryRoot)?.identity;
  if (identity === undefined) throw new Error("Managed fixture identity is missing");
  return {
    schemaVersion: "1",
    workspaceId: "ws_0123456789abcdef01234567",
    taskId: "server-changeset",
    repositoryId: "repo_0123456789abcdef",
    repositoryRoot,
    baseBranch: "dev",
    taskBranch: "keiko/task/server-changeset",
    managedWorktreePath: root,
    gitdirIdentity: identity,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: RUN_ID,
  };
}

function managedFixture(): {
  readonly instance: WorkspaceInstance;
  readonly managedRoot: string;
  readonly root: string;
  readonly resolveAccess: (root: string) => WorkspaceRootAccessOutcome;
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-server-changeset-")));
  roots.push(base);
  const repositoryRoot = join(base, "repository");
  mkdirSync(repositoryRoot);
  git(repositoryRoot, ["init", "-q"]);
  git(repositoryRoot, ["config", "user.email", "test@example.invalid"]);
  git(repositoryRoot, ["config", "user.name", "Keiko Test"]);
  writeFileSync(join(repositoryRoot, "README.md"), "fixture\n");
  git(repositoryRoot, ["add", "README.md"]);
  git(repositoryRoot, ["commit", "-qm", "fixture"]);
  const managedRoot = join(base, ".keiko", "task-workspaces");
  assertManagedRootOwned(managedRoot);
  const root = deriveManagedWorktreePath({
    managedRoot,
    repositoryId: "repo_0123456789abcdef",
    workspaceId: "ws_0123456789abcdef01234567",
  });
  mkdirSync(join(managedRoot, "repo_0123456789abcdef"), { recursive: true });
  git(repositoryRoot, ["worktree", "add", "-q", "-b", "keiko/task/server-changeset", root, "HEAD"]);
  const instance = managedInstance(root, repositoryRoot);
  writeFileSync(join(root, "component.tsx"), "before\n");
  return {
    root,
    managedRoot,
    instance,
    resolveAccess: (requestedRoot): WorkspaceRootAccessOutcome => {
      const access = resolveLifecycleManagedWorkspaceRootAccess(
        { managedRoot, store: { getById: (): WorkspaceInstance => instance } },
        requestedRoot,
      );
      return access === undefined ? { decision: "denied" } : grantedWorkspaceRootAccess(access);
    },
  };
}

type ProducerBinding = NonNullable<CodingToolMutationGuard["binding"]>;
type SessionList = NonNullable<CodingToolReadEditPortDeps["editorAgentClient"]["listSessions"]>;
interface PortFixture extends ReturnType<typeof managedFixture> {
  readonly events: readonly ServerLogEvent[];
  readonly diagnosticRecords: readonly ServerDiagnosticRecord[];
  readonly binding: ProducerBinding;
  readonly coordinator: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly apply: Mock<RuntimeChangesetApplyPort>;
  readonly listSessions: Mock<SessionList>;
  readonly ports: CodingToolReadEditPorts;
}
interface FixtureOptions {
  readonly currentStore?: () => UiStore;
  readonly review?: "allowed" | "required" | "unknown";
  readonly serviceReview?: "required" | "unknown";
  readonly beforeApply?: () => void;
  readonly observeLog?: (event: ServerLogEvent) => void;
  readonly accessLost?: () => boolean;
  readonly rewriteInput?: (input: RuntimeChangesetApplyInput) => RuntimeChangesetApplyInput;
}

function editAuthority(fixture: EditCheckout): {
  readonly port: ReturnType<typeof createCodingToolAuthorityPort>;
  readonly capability: string;
} {
  const { authority, trusted, minted, input } = mintEditRun(fixture, RUN_ID);
  const port = createCodingToolAuthorityPort(
    authority,
    () => ({
      ...minted.authorityRef,
      adapterKind: "model-gateway-sidecar",
      liveFacts: productionRuntimeAuthorityFacts(input, trusted),
      workspaceRoot: fixture.root,
      deploymentCeiling: input.deploymentCeiling,
      nowIso: new Date().toISOString(),
      authorityExpiresAt: trusted.expiresAt,
    }),
    { requireProducerBinding: true, reserveEditDelegation: true },
  );
  return { port, capability: minted.toolFacadeCapability };
}

function admittedBinding(fixture: EditCheckout): ProducerBinding {
  const { port, capability } = editAuthority(fixture);
  const admitted = port.admit(capability, editRequest());
  if (!admitted.ok || !admitted.binding) throw new Error("Missing admitted edit binding");
  return admitted.binding;
}

function portFixture(options: FixtureOptions = {}): PortFixture {
  const fixture = managedFixture();
  const events: ServerLogEvent[] = [];
  const diagnosticRecords: ServerDiagnosticRecord[] = [];
  const binding = admittedBinding(fixture);
  const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
    invocationRegistry: { revokeRun: vi.fn() },
    cancelPendingByAuthorityRun: (runId): number =>
      editorAgentRegistry.cancelPendingByAuthorityRun(runId),
  });
  const store = createInMemoryUiStore();
  disposers.push(coordinator.dispose);
  const apply = vi.fn<RuntimeChangesetApplyPort>((input) => {
    options.beforeApply?.();
    return Promise.resolve(
      editorRoutes.applyRuntimeChangeset(options.rewriteInput?.(input) ?? input, {
        runtimeMutationLease: coordinator.lease,
        workspaceRootAccessResolver: (root) =>
          options.accessLost?.() ? { decision: "denied" } : fixture.resolveAccess(root),
        diagnostics: {
          record: (record): void => {
            diagnosticRecords.push(record);
          },
        },
        store: options.currentStore?.() ?? store,
        ...(options.serviceReview === undefined
          ? {}
          : {
              runtimeMutationLease: {
                ...coordinator.lease,
                requiresReview: (): boolean | undefined =>
                  options.serviceReview === "required" ? true : undefined,
              },
            }),
      }),
    );
  });
  const listSessions = vi.fn<SessionList>(() =>
    Promise.resolve({ ok: true as const, value: { sessions: [] } }),
  );
  const ports = createFixturePorts({
    fixture,
    events,
    diagnosticRecords,
    binding,
    coordinator,
    apply,
    listSessions,
    options,
  });
  return {
    ...fixture,
    events,
    diagnosticRecords,
    binding,
    coordinator,
    apply,
    listSessions,
    ports,
  };
}

function createFixturePorts({
  fixture,
  events,
  diagnosticRecords,
  binding,
  coordinator,
  apply,
  listSessions,
  options,
}: {
  readonly fixture: ReturnType<typeof managedFixture>;
  readonly events: ServerLogEvent[];
  readonly diagnosticRecords: ServerDiagnosticRecord[];
  readonly binding: ProducerBinding;
  readonly coordinator: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly apply: RuntimeChangesetApplyPort;
  readonly listSessions: SessionList;
  readonly options: FixtureOptions;
}): CodingToolReadEditPorts {
  return createCodingToolReadEditPorts({
    diagnostics: {
      record: (record): void => {
        diagnosticRecords.push(record);
      },
    },
    activityLog: {
      write: (event: ServerLogEvent): void => {
        options.observeLog?.(event);
        events.push(event);
      },
    },
    secureWorkspaceTextRead: diskTextRead(fixture.root),
    resolveRepositoryReadContext: (): ProducerBinding => binding,
    editorAgentClient: { action: vi.fn(), listSessions },
    resolveEditorActionContext: (): ReturnType<
      CodingToolReadEditPortDeps["resolveEditorActionContext"]
    > => ({
      sessionId: runtimeEditSession(RUN_ID),
      authorityRef: { runId: binding.runId, envelopeDigest: binding.envelopeDigest },
      origin: "agent" as const,
      workspaceRoot: fixture.root,
      workspaceId: binding.workspaceId,
      workspaceRootDigest: binding.workspaceRootDigest,
      expiresAt: binding.expiresAt,
    }),
    resolveWorkspaceRoot: (): string => fixture.root,
    resolveWorkspaceRootAccess: (): ReturnType<
      NonNullable<CodingToolReadEditPortDeps["resolveWorkspaceRootAccess"]>
    > => {
      const outcome = fixture.resolveAccess(fixture.root);
      return outcome.decision === "granted" ? outcome.access : undefined;
    },
    ...(options.review === "unknown"
      ? {}
      : { requiresEditorReview: (): boolean => options.review === "required" }),
    enforceProducerBinding: true,
    mutationLeaseCoordinator: coordinator,
    serverRuntimeChangeset: apply,
  });
}

// The secure read's own decoding of the file's real bytes (the helper process only carries them),
// so the read tool's digest and the materializer's precondition see what production reads see.
function diskTextRead(root: string): SecureWorkspaceTextReadPort {
  return {
    readText: ({ relativePath }): Promise<SecureWorkspaceTextReadResult> => {
      const path = join(root, relativePath);
      if (!existsSync(path)) return Promise.resolve({ ok: false, reason: "not-found" });
      const decoded = decodeSecureWorkspaceText(readFileSync(path));
      return Promise.resolve(decoded.ok ? { ok: true, text: decoded.text } : decoded);
    },
  };
}

function editRequest(): Parameters<CodingToolReadEditPorts["editorChangeset"]["execute"]>[0] {
  return {
    action: "edit" as const,
    actionId: "edit-server-changeset",
    idempotencyKey: "edit-server-changeset-key",
    changeset: {
      patch: "--- a/component.tsx\n+++ b/component.tsx\n@@ -1 +1 @@\n-before\n+after\n",
      files: [
        { file: "component.tsx", expectedContentHash: secureWorkspaceTextDigest("before\n") },
      ],
    },
  };
}

function runEdit(
  fixture: PortFixture,
  signal?: AbortSignal,
  check: () => boolean = (): true => true,
): ReturnType<CodingToolReadEditPorts["editorChangeset"]["execute"]> {
  return fixture.ports.editorChangeset.execute(editRequest(), signal, {
    check,
    binding: fixture.binding,
  });
}

function passiveBuffer(root: string, dirtyFiles: readonly string[]): EditorAgentSessionSnapshot {
  return {
    schemaVersion: "1",
    sessionId: "buffer:manual-editor",
    windowId: "manual-editor",
    workspaceRoot: root,
    activePaneId: null,
    panes: [],
    dirtyFiles,
    activeFile: null,
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    textMode: "none",
    updatedAt: Date.now(),
  };
}

function registerDirty(root: string, files: readonly string[]): void {
  expect(
    editorAgentRegistry.registerBufferSnapshot(passiveBuffer(root, files), "b".repeat(64)),
  ).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
  for (const dispose of disposers.splice(0)) dispose();
  editorRoutes._resetEditorAgentStateForTests();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Coding Workbench allowed edits without a browser bridge", () => {
  it.each(["absent", "disconnected"] as const)(
    "applies an allowed edit with the bridge %s",
    async (bridge) => {
      const fixture = portFixture();
      if (bridge === "disconnected") {
        editorAgentRegistry.registerSnapshot({
          schemaVersion: "1",
          sessionId: "old-browser",
          windowId: "coding-workbench",
          workspaceRoot: fixture.root,
          activePaneId: null,
          panes: [],
          dirtyFiles: [],
          activeFile: null,
          cursor: null,
          selection: null,
          diagnosticsSummary: null,
          textMode: "none",
          updatedAt: Date.now(),
        });
        const disconnect = editorAgentRegistry.connect("old-browser", () => undefined);
        disconnect();
      }
      const retained = editorAgentRegistry.listSessions();
      vi.useFakeTimers();
      const pending = fixture.ports.editorChangeset.execute(editRequest(), undefined, {
        check: () => true,
        binding: fixture.binding,
      });
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({ status: "completed" });
      expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("after\n");
      expect(fixture.listSessions).not.toHaveBeenCalled();
      expect(fixture.apply).toHaveBeenCalledOnce();
      expect(editorAgentRegistry.listSessions()).toEqual(retained);
    },
  );

  it.each(["required", "unknown"] as const)(
    "keeps %s human review on the browser path",
    async (review) => {
      const fixture = portFixture({ review });
      vi.useFakeTimers();
      const pending = runEdit(fixture);
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({ status: "failed", reasonCode: "NO_ACTIVE_SESSION" });
      expect(fixture.apply).not.toHaveBeenCalled();
      expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    },
  );

  it.each(["required", "unknown"] as const)(
    "refuses a lease requiring %s review at the transaction",
    async (serviceReview) => {
      const fixture = portFixture({ serviceReview });
      expect(await runEdit(fixture)).toMatchObject({ status: "failed" });
      expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    },
  );

  it.each(["authority", "workspace", "root", "action", "idempotency"] as const)(
    "rejects a mismatched %s identity",
    async (field) => {
      const fixture = portFixture({ rewriteInput: (input) => rewriteIdentity(input, field) });
      expect(await runEdit(fixture)).toMatchObject({ status: "failed" });
      expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    },
  );

  it("does not commit a valid lease presented by another edit session", async () => {
    const fixture = portFixture({
      rewriteInput: (input) => ({
        ...input,
        action: { ...input.action, sessionId: "runtime-other" },
      }),
    });
    expect(await runEdit(fixture)).toMatchObject({ status: "failed" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("records a guard exception during a real lease claim and refuses the edit", async () => {
    let dispatching = false;
    const fixture = portFixture({
      beforeApply: (): void => {
        dispatching = true;
      },
    });
    const diagnostic = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation(() => undefined);
    try {
      const result = await runEdit(fixture, undefined, (): boolean => {
        if (dispatching) throw new TypeError("PRIVATE_GUARD_BODY");
        return true;
      });
      expect(dispatching).toBe(true);
      expect(result).toMatchObject({ status: "failed" });
      expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
      expect(diagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: RUN_ID,
          source: "coding-runtime.edit-lease.guard",
          errorClass: "TypeError",
        }),
      );
      expect(JSON.stringify([diagnostic.mock.calls, result, fixture.events])).not.toContain(
        "PRIVATE_GUARD_BODY",
      );
    } finally {
      diagnostic.mockRestore();
    }
  });

  it("gives the model and log the cause of a refused lease", async () => {
    const fixture = portFixture({ rewriteInput: (input) => rewriteIdentity(input, "authority") });
    const result = await runEdit(fixture);
    expect(result).toMatchObject({ status: "failed", reasonCode: "EDIT_IDENTITY_MISMATCH" });
    expect(result).toHaveProperty("message", expect.stringMatching(/session|run/i));
    const refusal = fixture.events.find((event) => event.op === "coding-runtime.edit.refused");
    expect(refusal).toMatchObject({
      correlationId: RUN_ID,
      extra: { reasonCode: "EDIT_IDENTITY_MISMATCH" },
    });
  });

  it("keeps a busy checkout refusal before claim separate from a failed write", async () => {
    const fixture = portFixture();
    await runNativeWorkspaceWrite(fixture.root, async () => {
      expect(await runEdit(fixture)).toMatchObject({
        status: "failed",
        reasonCode: "EDIT_WRITE_BUSY",
      });
    });
    expect(await fixture.coordinator.waitForIdle(new AbortController().signal)).toBe(
      "idle-succeeded",
    );
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    expect(await runEdit(fixture)).toMatchObject({ status: "completed" });
  });

  it("a missing workspace before claim gives a cause and never poisons the next edit", async () => {
    let missing = true;
    const fixture = portFixture({ accessLost: () => missing });
    expect(await runEdit(fixture)).toMatchObject({
      status: "failed",
      reasonCode: "EDIT_WORKSPACE_UNAVAILABLE",
    });
    missing = false;
    expect(await fixture.coordinator.waitForIdle(new AbortController().signal)).toBe(
      "idle-succeeded",
    );
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    expect(await runEdit(fixture)).toMatchObject({ status: "completed" });
  });

  it("rechecks live authority before claiming the write", async () => {
    let live = true;
    const fixture = portFixture({
      beforeApply: (): void => {
        live = false;
      },
    });
    expect(await runEdit(fixture, undefined, (): boolean => live)).toMatchObject({
      status: "failed",
    });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("refuses a replaced managed root before writing", async () => {
    const fixture = portFixture({
      beforeApply: (): void => {
        replaceManagedRoot(fixture.root);
      },
    });
    expect(await runEdit(fixture)).toMatchObject({ status: "failed" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("replacement-root\n");
    expect(readFileSync(join(`${fixture.root}-original`, "component.tsx"), "utf8")).toBe(
      "before\n",
    );
  });

  it("cancels before the transaction without returning a successful edit", async () => {
    const controller = new AbortController();
    const fixture = portFixture({
      beforeApply: (): void => {
        controller.abort();
      },
    });
    expect(await runEdit(fixture, controller.signal)).toMatchObject({
      status: "failed",
      reasonCode: "CANCELLED",
    });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("protects a retained manual Editor dirty target without activating that Editor", async () => {
    const fixture = portFixture();
    registerDirty(fixture.root, ["component.tsx"]);
    expect(await runEdit(fixture)).toMatchObject({ status: "failed", reasonCode: "DIRTY" });
    expect(editorAgentRegistry.snapshotFor("buffer:manual-editor")).toBeUndefined();
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("allows unrelated dirty targets and retains their safety state", async () => {
    const fixture = portFixture();
    registerDirty(fixture.root, ["unrelated.tsx"]);
    expect(await runEdit(fixture)).toEqual({ status: "completed" });
    expect(editorAgentRegistry.listSessions()).toContainEqual(
      expect.objectContaining({ workspaceRoot: fixture.root, dirtyFiles: ["unrelated.tsx"] }),
    );
  });

  it("fails closed when a dirty buffer root can no longer be resolved", async () => {
    const fixture = portFixture();
    registerDirty(join(fixture.root, "missing-root"), ["component.tsx"]);
    expect(await runEdit(fixture)).toMatchObject({ status: "failed", reasonCode: "DIRTY" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("does not let an unrelated deleted dirty root block the current workspace", async () => {
    const fixture = portFixture();
    const unrelated = `${fixture.root}-unrelated`;
    mkdirSync(unrelated);
    registerDirty(unrelated, ["component.tsx"]);
    rmSync(unrelated, { recursive: true });
    expect(await runEdit(fixture)).toEqual({ status: "completed" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("after\n");
  });

  it("preserves a concurrent disk edit instead of overwriting stale input", async () => {
    const fixture = portFixture({
      beforeApply: (): void => {
        writeFileSync(join(fixture.root, "component.tsx"), "concurrent\n");
      },
    });
    expect(await runEdit(fixture)).toMatchObject({
      status: "failed",
      reasonCode: "CONTENT_HASH_MISMATCH",
    });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("concurrent\n");
  });

  it("rejects a creation collision without replacing the existing file", async () => {
    const fixture = portFixture();
    const request = {
      ...editRequest(),
      changeset: {
        patch: "--- /dev/null\n+++ b/component.tsx\n@@ -0,0 +1 @@\n+new\n",
        files: [{ file: "component.tsx", expectedContentHash: secureWorkspaceTextDigest("") }],
      },
    };
    expect(
      await fixture.ports.editorChangeset.execute(request, undefined, {
        check: (): true => true,
        binding: fixture.binding,
      }),
    ).toMatchObject({ status: "failed" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("consumes the exact mutation lease once", async () => {
    const fixture = portFixture();
    expect(await runEdit(fixture)).toEqual({ status: "completed" });
    const [input] = fixture.apply.mock.calls[0] ?? [];
    if (input === undefined) throw new Error("Production apply input is missing");
    expect(
      await editorRoutes.applyRuntimeChangeset(input, {
        runtimeMutationLease: fixture.coordinator.lease,
        workspaceRootAccessResolver: fixture.resolveAccess,
      }),
    ).toMatchObject({ status: "failed" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("after\n");
  });

  type WriteReceipt = Parameters<
    ReturnType<typeof createContainedNodeWorkspaceWriter>["writeFileUtf8"]
  >[2];

  // Intercept the writer's actual undo, which restores the original inode rather than
  // publishing a second text write. A test adapter must forward the production receipt.
  function observeUndo(
    receipt: WriteReceipt,
    restore: (undo: () => void) => void,
  ): NonNullable<WriteReceipt> {
    if (receipt === undefined) throw new Error("Missing patch receipt");
    return {
      ...receipt,
      retain: (effect): void => {
        receipt.retain({
          ...effect,
          restore: (): void => {
            restore(effect.restore);
          },
        });
      },
    };
  }

  function twoFileEdit(): ReturnType<typeof editRequest> {
    return {
      ...editRequest(),
      changeset: {
        patch:
          "--- a/component.tsx\n+++ b/component.tsx\n@@ -1 +1 @@\n-before\n+after\n--- a/second.tsx\n+++ b/second.tsx\n@@ -1 +1 @@\n-second-before\n+second-after\n",
        files: [
          ...editRequest().changeset.files,
          { file: "second.tsx", expectedContentHash: secureWorkspaceTextDigest("second-before\n") },
        ],
      },
    };
  }

  // Inject the native failure only at the writer boundary, after admission and reads.
  function sharingLock(
    session: EditSession,
    name: string,
    platform: NodeJS.Platform = "win32",
    code = "EBUSY",
    otherRename = false,
  ): { attempts: number[]; blocked: Promise<undefined>; release: () => void } {
    const writer = createContainedNodeWorkspaceWriter(session.root);
    const blocked = deferred<undefined>();
    const attempts: number[] = [];
    let held = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8(path, text, receipt): void {
        if (path !== join(session.root, name)) {
          writer.writeFileUtf8(path, text, receipt);
          return;
        }
        attempts.push(performance.now());
        if (!held) {
          writer.writeFileUtf8(path, text, receipt);
          return;
        }
        const host = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        queueMicrotask(() => {
          host.mockRestore();
          blocked.resolve(undefined);
        });
        const dest = otherRename ? path + ".tmp" : path;
        throw Object.assign(new Error("PRIVATE_lock"), { code, syscall: "rename", path, dest });
      },
    });
    return {
      attempts,
      blocked: blocked.promise,
      release: (): void => {
        held = false;
      },
    };
  }

  it.each(["during", "after"] as const)(
    "can edit when the lock clears %s the retry window",
    async (when) => {
      const session = editSession(managedFixture());
      const name = "component.tsx";
      const file = await projectFile(session, name);
      const lock = sharingLock(session, name);
      const edit = (): Promise<CodingToolResult> =>
        change(session, [file], [replace(name, "before", "after")]);
      const pending = edit();
      await lock.blocked;
      const signal = new AbortController().signal;
      const idle = session.coordinator.waitForIdle(signal);
      if (when === "during") {
        lock.release();
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(pending).resolves.toMatchObject({ status: "completed" });
        expect(lock.attempts).toHaveLength(2);
        expect(session.apply).toHaveBeenCalledOnce();
      } else {
        await vi.advanceTimersByTimeAsync(2_000);
        const refused = await pending;
        expect(codingToolEditPresentation(refused)).toMatchObject({
          refusalReason: "EDIT_WRITE_NOT_APPLIED",
          affectedRelativePath: name,
        });
        expect(disk(session, name)).toBe("before\n");
        await expect(idle).resolves.toBe("idle-succeeded");
        lock.release();
        await expect(edit()).resolves.toMatchObject({ status: "completed" });
        expect(session.apply).toHaveBeenCalledTimes(2);
      }
      await expect(idle).resolves.toBe("idle-succeeded");
      expect(disk(session, name)).toBe("after\n");
    },
  );

  it.each([false, true])(
    "settles the real turn after a held file, model retries %s",
    async (retry) => {
      const session = editSession(managedFixture());
      const name = "component.tsx";
      const file = await projectFile(session, name);
      const lock = sharingLock(session, name);
      const runId = "run-4931";
      const observed: string[] = [];
      const run: ProductionRuntimeRunRecord = {
        controller: new AbortController(),
        operationGuard: createProductionRuntimeOperationGuard(runId, () => true),
        waitForPendingMutations: session.coordinator.waitForIdle,
        turnPort: {
          submitTurn: () => Promise.resolve(true),
          abortTurn: () => Promise.resolve(true),
          waitForTerminal: async () => {
            const edit = (): Promise<CodingToolResult> =>
              change(session, [file], [replace(name, "before", "after")]);
            observed.push((await edit()).status);
            lock.release();
            if (retry) observed.push((await edit()).status);
            return "succeeded";
          },
        },
      };
      const dispatcher = createProductionRuntimeTaskDispatcher(new Map([[runId, run]]));
      const turn = await dispatcher.dispatch({
        runId,
        requestId: "req-1",
        expectedRevision: 1,
        taskIntent: "edit",
      });
      if (!turn.ok) throw new Error("Expected an accepted turn");
      await lock.blocked;
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(turn.completion).resolves.toBe("succeeded");
      expect(observed).toEqual(retry ? ["failed", "completed"] : ["failed"]);
      expect(disk(session, name)).toBe(retry ? "after\n" : "before\n");
    },
  );

  it("stops a waiting edit without waiting for another timer or writing after release", async () => {
    const session = editSession(managedFixture());
    const name = "component.tsx";
    const file = await projectFile(session, name);
    const lock = sharingLock(session, name);
    const stop = new AbortController();
    const changeset = {
      files: [file],
      selectedFiles: [name],
      edits: [replace(name, "before", "after")],
      renames: [],
      deletions: [],
    };
    const pending = session.call({ action: "edit", changeset }, stop.signal);
    await lock.blocked;
    const idle = session.coordinator.waitForIdle(new AbortController().signal);
    stop.abort();
    lock.release();
    await expect(idle).resolves.toBe("idle-succeeded");
    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(lock.attempts).toHaveLength(1);
    expect(disk(session, name)).toBe("before\n");
  });

  it.each(["dirty", "changed"] as const)("rechecks a %s target before retrying", async (drift) => {
    const session = editSession(managedFixture());
    const name = "component.tsx";
    const file = await projectFile(session, name);
    const lock = sharingLock(session, name);
    const pending = change(session, [file], [replace(name, "before", "after")]);
    await lock.blocked;
    if (drift === "dirty") registerDirty(session.root, [name]);
    else writeFileSync(join(session.root, name), "elsewhere\n");
    lock.release();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject({ status: "failed" });
    expect(lock.attempts).toHaveLength(1);
    expect(disk(session, name)).toBe(drift === "dirty" ? "before\n" : "elsewhere\n");
    await expect(session.coordinator.waitForIdle(new AbortController().signal)).resolves.toBe(
      "idle-succeeded",
    );
  });

  it.each([
    ["win32", "EBUSY", "first", true],
    ["win32", "EBUSY", "second", true],
    ["win32", "EPERM", "first", false],
    ["win32", "EBUSY", "other rename", false],
    ["linux", "EBUSY", "first", false],
  ] as const)(
    "attributes only the Windows sharing probe to an open file (%s %s %s)",
    async (platform, code, failure, shared) => {
      const session = editSession(managedFixture());
      const first = "component.tsx";
      const second = "src/second.tsx";
      mkdirSync(join(session.root, "src"));
      writeFileSync(join(session.root, second), "second-before\n");
      const files = [await projectFile(session, first), await projectFile(session, second)];
      const name = failure === "second" ? second : first;
      const lock = sharingLock(session, name, platform, code, failure === "other rename");
      const pending = change(session, files, [
        replace(first, "before", "after"),
        replace(second, "second-before", "second-after"),
      ]);
      await lock.blocked;
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(lock.attempts.length > 1).toBe(shared);
      if (shared) {
        expect(lock.attempts.at(-1)).toBeGreaterThanOrEqual(1_500);
        expect(lock.attempts.at(-1)).toBeLessThan(2_000);
      }
      expect(session.apply).toHaveBeenCalledOnce();
      await expect(session.coordinator.waitForIdle(new AbortController().signal)).resolves.toBe(
        "idle-succeeded",
      );
      const reason = failure === "second" ? "EDIT_WRITE_ROLLED_BACK" : "EDIT_WRITE_NOT_APPLIED";
      expect(codingToolEditPresentation(result)).toEqual({
        refusalReason: reason,
        failureOrigin: "tool-error",
        ...(shared ? { affectedRelativePath: name } : {}),
      });
      const advice = shared ? "open in another program" : "check folder access";
      expect(result).toHaveProperty("guidance", expect.stringContaining(advice));
      if (shared) expect(result).toHaveProperty("guidance", expect.stringContaining("retry"));
      const refusal = session.events.find((event) => event.op === "coding-runtime.edit.refused");
      expect(refusal).toMatchObject({ correlationId: "run-4931", extra: { reasonCode: reason } });
      expect(JSON.stringify([session.events, session.outcomes, result])).not.toContain(name);
      expect(disk(session, first)).toBe("before\n");
      expect(disk(session, second)).toBe("second-before\n");
    },
  );

  it.each(["mkdir", "replaced"] as const)(
    "reports no file written when the first target cannot be published (%s)",
    async (failure) => {
      const session = editSession(managedFixture());
      const name = "component.tsx";
      const file = await projectFile(session, name);
      const target = join(session.root, name);
      const writer = createContainedNodeWorkspaceWriter(session.root);
      const write = vi.fn(writer.writeFileUtf8);
      editorRoutes._setEditorAgentPatchWriterForTests({
        ...writer,
        mkdirp: (): void => {
          if (failure === "mkdir") throw new Error("PRIVATE_mkdir");
          renameSync(target, target + ".old");
          writeFileSync(target, "concurrent\n");
        },
        writeFileUtf8: write,
      });
      const result = await change(session, [file], [replace(name, "before", "after")]);
      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "EDIT_WRITE_NOT_APPLIED" }],
      });
      expect(write).not.toHaveBeenCalled();
      expect(disk(session, name)).toBe(failure === "mkdir" ? "before\n" : "concurrent\n");
      const refusal = session.events.find((event) => event.op === "coding-runtime.edit.refused");
      expect(refusal).toMatchObject({
        correlationId: "run-4931",
        errorKind: "internal",
        extra: { reasonCode: "EDIT_WRITE_NOT_APPLIED" },
      });
      expect(JSON.stringify([result, refusal])).not.toContain("PRIVATE_");
    },
  );

  it.each(["pending", "unproven"] as const)(
    "never retries a sharing refusal with %s staging cleanup",
    async (state) => {
      const session = editSession(managedFixture());
      const name = "component.tsx";
      const file = await projectFile(session, name);
      const writer = createContainedNodeWorkspaceWriter(session.root);
      const entered = deferred<undefined>();
      const restore = vi.fn((): void => {
        if (state === "unproven") throw new Error("PRIVATE_unconfirmed");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      editorRoutes._setEditorAgentPatchWriterForTests({
        ...writer,
        writeFileUtf8(path, _text, receipt): never {
          const host = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
          queueMicrotask(() => {
            host.mockRestore();
            entered.resolve(undefined);
          });
          const cause = Object.assign(new Error("PRIVATE_lock"), {
            code: "EBUSY",
            syscall: "rename",
            path,
            dest: path,
          });
          receipt?.retain({
            verificationOnly: true,
            pendingAlias: () => ({
              cause,
              receipt: (): never => {
                throw new Error("PRIVATE_receipt");
              },
            }),
            restore,
          });
          throw cause;
        },
      });
      const pending = change(session, [file], [replace(name, "before", "after")]);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      const proven = state === "pending";
      expect(codingToolEditPresentation(result).refusalReason).toBe(
        proven ? "EDIT_WRITE_NOT_APPLIED" : "EDIT_ROLLBACK_INCOMPLETE",
      );
      expect(restore).toHaveBeenCalledOnce();
      await expect(session.coordinator.waitForIdle(new AbortController().signal)).resolves.toBe(
        proven ? "idle-succeeded" : "idle-failed",
      );
      expect(JSON.stringify([...session.events, result])).not.toContain("PRIVATE_");
    },
  );

  it("never calls a leftover the person's original after an incomplete rollback", async () => {
    const fixture = portFixture();
    const writer = createContainedNodeWorkspaceWriter(fixture.root);
    const name = ".keiko-remove.913dc4e0-e201-4365-ad80-8020c8ccaa1d.tmp";
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8(_path, _text, receipt): never {
        receipt?.retain({
          pendingCreation: () => ({ name, cause: new Error("PRIVATE_held") }),
          restore: (): void => {
            throw new Error("PRIVATE_restore");
          },
        });
        throw new Error("PRIVATE_write");
      },
    });
    const result = await runEdit(fixture);
    expect(result).toMatchObject({ status: "failed", reasonCode: "EDIT_ROLLBACK_INCOMPLETE" });
    expect(result).not.toHaveProperty("affectedRelativePath");
  });

  it("reports expired permission before the first write without claiming a restore", async () => {
    const fixture = portFixture();
    let live = true;
    const writer = createContainedNodeWorkspaceWriter(fixture.root);
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      mkdirp: (): void => {
        live = false;
      },
    });
    const result = await runEdit(fixture, undefined, () => live);
    expect(result).toMatchObject({ status: "failed", reasonCode: "EDIT_LEASE_REFUSED" });
    expect(fixture.diagnosticRecords[0]?.message).not.toContain("restored");
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
  });

  it("stops a claimed edit when its guard expires between files, retaining rollback authority", async () => {
    const fixture = portFixture();
    const first = join(fixture.root, "component.tsx");
    const second = join(fixture.root, "second.tsx");
    writeFileSync(second, "second-before\n");
    let expired = false;
    const result = await fixture.ports.editorChangeset.execute(twoFileEdit(), undefined, {
      check: (): boolean => {
        if (readFileSync(first, "utf8") === "after\n") expired = true;
        return !expired;
      },
      binding: fixture.binding,
    });
    expect(expired).toBe(true);
    expect(result).toMatchObject({ status: "failed", reasonCode: "EDIT_LEASE_ROLLED_BACK" });
    const refusal = fixture.events.find((event) => event.op === "coding-runtime.edit.refused");
    expect(refusal).toMatchObject({
      correlationId: RUN_ID,
      errorKind: "authority-denied",
      extra: { reasonCode: "EDIT_LEASE_ROLLED_BACK" },
    });
    expect(readFileSync(first, "utf8")).toBe("before\n");
    expect(readFileSync(second, "utf8")).toBe("second-before\n");
  });

  it("recovers a locked original on another authorized edit after the store reopens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-originals-"));
    roots.push(dir);
    const dbPath = join(dir, "server.db");
    let store = createNodeUiStore(dbPath);
    disposers.push(() => {
      store.close();
    });
    const fixture = portFixture({ currentStore: () => store });
    const writer = createContainedNodeWorkspaceWriter(fixture.root);
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8(path, text, receipt): void {
        if (receipt === undefined) throw new Error("Missing receipt");
        writer.writeFileUtf8(path, text, {
          ...receipt,
          retain(effect): void {
            receipt.retain({
              ...effect,
              discard(): never {
                throw new Error("PRIVATE_locked");
              },
            });
          },
        });
      },
    });
    expect(await runEdit(fixture)).toEqual({ status: "completed" });
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("after\n");
    const pending = (): string[] =>
      readdirSync(fixture.root).filter((file) => file.startsWith(".keiko-remove."));
    expect(pending()).toHaveLength(1);
    store.close();
    store = createNodeUiStore(dbPath);
    editorRoutes._setEditorAgentPatchWriterForTests(undefined);
    const edit = {
      ...editRequest(),
      actionId: "next-edit",
      idempotencyKey: "next-edit-key",
      changeset: {
        patch: "--- a/component.tsx\n+++ b/component.tsx\n@@ -1 +1 @@\n-after\n+final\n",
        files: [
          { file: "component.tsx", expectedContentHash: secureWorkspaceTextDigest("after\n") },
        ],
      },
    };
    expect(
      await fixture.ports.editorChangeset.execute(edit, undefined, {
        check: (): true => true,
        binding: fixture.binding,
      }),
    ).toEqual({ status: "completed" });
    expect(pending()).toEqual([]);
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("final\n");
  });

  it("reports incomplete rollback to the run without disclosing either write error", async () => {
    const fixture = portFixture();
    writeFileSync(join(fixture.root, "second.tsx"), "second-before\n");
    const writer = createContainedNodeWorkspaceWriter(fixture.root);
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8: (path, content, receipt): void => {
        if (path === join(fixture.root, "second.tsx")) throw new TypeError("PRIVATE_write");
        writer.writeFileUtf8(
          path,
          content,
          observeUndo(receipt, () => {
            throw new Error("PRIVATE_restore");
          }),
        );
      },
    });
    const result = await fixture.ports.editorChangeset.execute(twoFileEdit(), undefined, {
      check: (): true => true,
      binding: fixture.binding,
    });
    const kept = readdirSync(fixture.root).filter((name) => name.startsWith(".keiko-remove."));
    expect(kept).toHaveLength(1);
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "EDIT_ROLLBACK_INCOMPLETE",
      affectedRelativePath: kept[0],
    });
    expect(JSON.stringify([fixture.events, fixture.diagnosticRecords])).not.toContain(kept[0]);
    const refusal = fixture.events.find((event) => event.op === "coding-runtime.edit.refused");
    expect(refusal).toMatchObject({
      correlationId: RUN_ID,
      errorKind: "internal",
      extra: { reasonCode: "EDIT_ROLLBACK_INCOMPLETE" },
    });
    // The failed restoration and the failed write are two facts under one run.
    const message =
      "The changeset write failed. Some files could not be restored. Review the workspace.";
    expect(fixture.diagnosticRecords).toMatchObject([
      { source: "editor.agent.restoreChangeset", correlationId: RUN_ID, message },
      {
        source: "editor.agent.commitChangeset",
        correlationId: RUN_ID,
        message,
        causeChain: ["TypeError"],
      },
    ]);
    expect(JSON.stringify([result, refusal, fixture.diagnosticRecords])).not.toContain("PRIVATE_");
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("after\n");
  });

  it("rolls back the first write when the second write fails", async () => {
    const fixture = portFixture();
    writeFileSync(join(fixture.root, "second.tsx"), "second-before\n");
    const writer = createContainedNodeWorkspaceWriter(fixture.root);
    const writes: { readonly path: string; readonly content: string }[] = [];
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8: (path, content, receipt): void => {
        writes.push({ path, content });
        if (path === join(fixture.root, "second.tsx"))
          throw new TypeError("PRIVATE_write", { cause: new RangeError("PRIVATE_nested") });
        writer.writeFileUtf8(
          path,
          content,
          observeUndo(receipt, (undo) => {
            undo();
            writes.push({ path, content: readFileSync(path, "utf8") });
          }),
        );
      },
    });
    const request = twoFileEdit();
    expect(
      await fixture.ports.editorChangeset.execute(request, undefined, {
        check: (): true => true,
        binding: fixture.binding,
      }),
    ).toMatchObject({ status: "failed", reasonCode: "EDIT_WRITE_ROLLED_BACK" });
    expect(fixture.diagnosticRecords).toContainEqual(
      expect.objectContaining({
        correlationId: RUN_ID,
        source: "editor.agent.commitChangeset",
        causeChain: ["TypeError", "RangeError"],
      }),
    );
    expect(fixture.diagnosticRecords[0]?.frames?.length).toBeGreaterThan(0);
    const diagnostic = JSON.stringify(fixture.diagnosticRecords);
    expect(diagnostic).not.toContain("PRIVATE_");
    expect(diagnostic).not.toContain("second.tsx");
    expect(diagnostic).not.toContain(fixture.root);
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    expect(readFileSync(join(fixture.root, "second.tsx"), "utf8")).toBe("second-before\n");
    expect(writes).toEqual([
      { path: join(fixture.root, "component.tsx"), content: "after\n" },
      { path: join(fixture.root, "second.tsx"), content: "second-after\n" },
      { path: join(fixture.root, "component.tsx"), content: "before\n" },
    ]);
  });

  it("records the existing settled operation with a body-free server path", async () => {
    const fixture = portFixture();
    expect(await runEdit(fixture)).toEqual({ status: "completed" });
    const event = fixture.events.find(
      (entry) => entry.op === "coding-runtime.editor-mutation.settled",
    );
    const line = formatActivityLogProofLine(event ?? {});
    expect(
      expectActivityLogProof("coding-runtime.editor-mutation.settled.emitted-line", line),
    ).toMatchObject({ state: "succeeded", executionPath: "server" });
    expect(line).not.toContain(fixture.root);
    expect(line).not.toContain("component.tsx");
    expect(line).not.toContain("before\n");
  });

  function abortDuringWrite(root: string, restore: boolean): AbortSignal {
    const controller = new AbortController();
    const writer = createContainedNodeWorkspaceWriter(root);
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8(path, content, receipt): void {
        writer.writeFileUtf8(
          path,
          content,
          observeUndo(receipt, (undo) => {
            if (!restore) throw new Error("PRIVATE_undo");
            undo();
          }),
        );
        controller.abort();
      },
    });
    return controller.signal;
  }

  it.each([
    [true, "EDIT_CANCELLED_ROLLED_BACK", "cancelled"],
    [false, "EDIT_ROLLBACK_INCOMPLETE", "tool-error"],
  ] as const)(
    "reports the real restore result after catalog cancellation (restore succeeds %s)",
    async (restore, reasonCode, failureOrigin) => {
      const session = editSession(managedFixture());
      writeFileSync(join(session.root, "second.tsx"), "second-before\n");
      const signal = abortDuringWrite(session.root, restore);
      // The writer runs to completion. Only its response is held until the caller has left.
      const apply = session.apply.getMockImplementation();
      if (!apply) throw new Error("Missing runtime apply port");
      const release = deferred<undefined>();
      session.apply.mockImplementationOnce(async (input) => {
        const response = await apply(input);
        await release.promise;
        return response;
      });
      const changeset = {
        files: twoFileEdit().changeset.files,
        selectedFiles: ["component.tsx", "second.tsx"],
        edits: [
          replace("component.tsx", "before", "after"),
          replace("second.tsx", "second-before", "second-after"),
        ],
        renames: [],
        deletions: [],
      };
      const result = await session.call({ action: "edit", changeset }, signal);
      expect(result).toEqual({ status: "cancelled", evidence: [] });
      expect(session.outcomes).toEqual([]);
      release.resolve(undefined);
      await session.discarded;
      expect(session.late).toHaveBeenCalledExactlyOnceWith({
        refusalReason: reasonCode,
        failureOrigin,
      });
      expect(session.outcomes).toEqual([{ kind: "refused", reasonCode }]);
      expect(codingToolEditPresentation(result)).toEqual({
        refusalReason: reasonCode,
        failureOrigin,
      });
      const settled = session.events.filter(
        (event) => event.op === "tool-catalog.invocation-settled",
      );
      expect(settled).toMatchObject([
        {
          correlationId: "run-4931",
          errorKind: "cancelled",
          extra: { status: "cancelled", reason: "parent-cancelled", effectStarted: true },
        },
      ]);
      const refusal = session.events.find((event) => event.op === "coding-runtime.edit.refused");
      expect(refusal).toMatchObject({
        errorKind: restore ? "cancelled" : "internal",
        extra: { reasonCode },
      });
      expect(session.apply).toHaveBeenCalledOnce();
      expect(disk(session, "component.tsx")).toBe(restore ? "before\n" : "after\n");
      expect(disk(session, "second.tsx")).toBe("second-before\n");
      expect(JSON.stringify([result, session.outcomes, session.events])).not.toContain("PRIVATE_");
    },
  );

  it.each(["EDIT_CANCELLED_ROLLED_BACK", "EDIT_ROLLBACK_INCOMPLETE", "INVALID_EDITS", "unproven"])(
    "forwards only a real rollback outcome on staged cancellation (%s)",
    async (reasonCode) => {
      const { port, capability } = editAuthority(managedFixture());
      const registry = createCodingToolInvocationRegistry();
      disposers.push(() => {
        registry.dispose();
      });
      const controller = new AbortController();
      const outcomes: CodingToolEditOutcome[] = [];
      const facade = createCodingToolFacade(
        {
          authority: port,
          delegate: {
            execute: () => {
              controller.abort();
              return Promise.resolve(
                reasonCode === "unproven"
                  ? { outcome: "completed", committed: true }
                  : { outcome: "failed", reasonCode },
              );
            },
          },
        },
        {
          invocationRegistry: registry,
          requireInvocationRegistryForEdits: true,
          observeEditOutcome: (outcome): void => void outcomes.push(outcome),
        },
      );
      const result = await facade.execute({
        capability,
        signal: controller.signal,
        body: JSON.stringify(editRequest()),
      });
      expect(controller.signal.aborted).toBe(true);
      expect(result).toEqual({ status: "cancelled", evidence: [] });
      expect(outcomes).toEqual(
        reasonCode === "INVALID_EDITS" || reasonCode === "unproven"
          ? []
          : [{ kind: "refused", reasonCode }],
      );
    },
  );

  it("rolls back an earlier write when cancellation arrives between file effects", async () => {
    const controller = new AbortController();
    const fixture = portFixture();
    writeFileSync(join(fixture.root, "second.tsx"), "second-before\n");
    const writer = createContainedNodeWorkspaceWriter(fixture.root);
    const contents: string[] = [];
    editorRoutes._setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8: (path, content, receipt): void => {
        writer.writeFileUtf8(
          path,
          content,
          observeUndo(receipt, (undo) => {
            undo();
            contents.push(readFileSync(path, "utf8"));
          }),
        );
        contents.push(content);
        if (content === "after\n") controller.abort();
      },
    });
    const request = {
      ...editRequest(),
      changeset: {
        patch:
          "--- a/component.tsx\n+++ b/component.tsx\n@@ -1 +1 @@\n-before\n+after\n--- a/second.tsx\n+++ b/second.tsx\n@@ -1 +1 @@\n-second-before\n+second-after\n",
        files: [
          ...editRequest().changeset.files,
          { file: "second.tsx", expectedContentHash: secureWorkspaceTextDigest("second-before\n") },
        ],
      },
    };
    expect(
      await fixture.ports.editorChangeset.execute(request, controller.signal, {
        check: (): true => true,
        binding: fixture.binding,
      }),
    ).toMatchObject({ status: "failed", reasonCode: "EDIT_CANCELLED_ROLLED_BACK" });
    const refusal = fixture.events.find((event) => event.op === "coding-runtime.edit.refused");
    expect(refusal).toMatchObject({
      correlationId: RUN_ID,
      errorKind: "cancelled",
      extra: { reasonCode: "EDIT_CANCELLED_ROLLED_BACK" },
    });
    expect(contents).toEqual(["after\n", "before\n"]);
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    expect(readFileSync(join(fixture.root, "second.tsx"), "utf8")).toBe("second-before\n");
  });

  it("keeps an applied write successful when its settlement evidence fails", async () => {
    const fixture = portFixture({
      observeLog: (event): void => {
        if (event.op === "coding-runtime.editor-mutation.settled") throw new Error("PRIVATE_sink");
      },
    });
    expect(await runEdit(fixture)).toEqual({ status: "completed" });
    expect(fixture.apply).toHaveBeenCalledOnce();
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("after\n");
    expect(fixture.diagnosticRecords).toMatchObject([
      {
        correlationId: RUN_ID,
        operation: "coding-runtime.editor-changeset",
        source: "coding-tool-read-edit-ports.evidence",
      },
    ]);
    expect(JSON.stringify(fixture.diagnosticRecords)).not.toContain("PRIVATE_");
    expect(fixture.events.some((event) => event.op === "coding-runtime.edit.refused")).toBe(false);
    expect(await fixture.coordinator.waitForIdle(new AbortController().signal)).toBe(
      "idle-succeeded",
    );
  });

  it("records anchored frames and cause classes when the internal apply port throws", async () => {
    const fixture = portFixture({
      beforeApply: (): never => {
        throw new Error("PRIVATE_INPUT_BODY", { cause: new TypeError("PRIVATE_CAUSE_BODY") });
      },
    });
    expect(await runEdit(fixture)).toEqual({
      status: "failed",
      reasonCode: "EDIT_RESULT_UNAVAILABLE",
    });
    expect(
      fixture.events.find((event) => event.op === "coding-runtime.edit.refused"),
    ).toMatchObject({
      correlationId: RUN_ID,
      errorKind: "unavailable",
      extra: { executionPath: "server", reasonCode: "EDIT_RESULT_UNAVAILABLE" },
    });
    expect(fixture.diagnosticRecords).toHaveLength(1);
    expect(fixture.diagnosticRecords[0]?.frames?.length).toBeGreaterThan(0);
    expect(fixture.diagnosticRecords[0]?.causeChain).toEqual(["TypeError"]);
    expect(JSON.stringify(fixture.diagnosticRecords)).not.toContain("PRIVATE_");
    expect(readFileSync(join(fixture.root, "component.tsx"), "utf8")).toBe("before\n");
    expect(await fixture.coordinator.waitForIdle(new AbortController().signal)).toBe(
      "idle-succeeded",
    );
  });
});

// 2026-11-06: every keiko_changeset_edit of a file that starts with a UTF-8 byte order mark was
// refused CONTENT_HASH_MISMATCH (a BOM + CRLF file as Windows PowerShell 5 writes it). The read
// tool and the materializer see the secure read's decoded text, which has no mark; the patch
// inspection hashed the raw text with it. Each file goes from the model's read through the
// replacement edit to the route's inspection and write, every step on its production code.
describe("files with and without a UTF-8 byte order mark from the read to the write", () => {
  const BOM = "﻿";
  const guard = (fixture: PortFixture): CodingToolMutationGuard => ({
    check: (): true => true,
    binding: fixture.binding,
  });

  async function readDigest(fixture: PortFixture): Promise<string> {
    const read = await fixture.ports.repositoryRead.execute(
      {
        action: "read",
        actionId: "read-greet",
        idempotencyKey: "read-greet-key",
        relativePath: "greet.js",
      },
      undefined,
      guard(fixture),
    );
    if (read.status !== "completed" || read.read === undefined) {
      throw new Error("expected a completed read");
    }
    return read.read.digest;
  }

  function editGreet(
    fixture: PortFixture,
    digest: string,
    oldString: string,
    newString: string,
  ): ReturnType<CodingToolReadEditPorts["editorChangeset"]["execute"]> {
    return fixture.ports.editorChangeset.execute(
      {
        action: "edit",
        actionId: "edit-greet",
        idempotencyKey: "edit-greet-key",
        changeset: {
          edits: [{ file: "greet.js", oldString, newString }],
          files: [{ file: "greet.js", expectedContentHash: digest }],
        },
      },
      undefined,
      guard(fixture),
    );
  }

  function refusals(fixture: PortFixture): readonly ServerLogEvent[] {
    return fixture.events.filter((event) => event.op === "coding-runtime.edit.refused");
  }

  it.each([
    ["a mark and LF", `${BOM}const greeting = "hi";\nconsole.log(greeting);\n`],
    ["a mark and CRLF", `${BOM}const greeting = "hi";\r\nconsole.log(greeting);\r\n`],
    ["no mark and CRLF", `const greeting = "hi";\r\nconsole.log(greeting);\r\n`],
  ])("edits the first line of a file with %s and keeps every other byte", async (_name, source) => {
    const fixture = portFixture();
    writeFileSync(join(fixture.root, "greet.js"), source, "utf8");

    const digest = await readDigest(fixture);
    const outcome = await editGreet(
      fixture,
      digest,
      'const greeting = "hi";',
      'const greeting = "hello";',
    );

    expect(refusals(fixture)).toEqual([]);
    expect(outcome).toEqual({ status: "completed" });
    expect(readFileSync(join(fixture.root, "greet.js"))).toEqual(
      Buffer.from(source.replace('"hi"', '"hello"'), "utf8"),
    );
  });

  it.each([
    ["an empty file", ""],
    ["a file that holds only a mark", BOM],
  ])("fills %s through the empty-content digest", async (_name, source) => {
    const fixture = portFixture();
    writeFileSync(join(fixture.root, "greet.js"), source, "utf8");

    const digest = await readDigest(fixture);
    const outcome = await editGreet(fixture, digest, "", 'console.log("hi");\n');

    expect(digest).toBe(secureWorkspaceTextDigest(""));
    expect(refusals(fixture)).toEqual([]);
    expect(outcome).toEqual({ status: "completed" });
    expect(readFileSync(join(fixture.root, "greet.js"))).toEqual(
      Buffer.from(`${source}console.log("hi");\n`, "utf8"),
    );
  });
});

type EditCheckout = ReturnType<typeof managedFixture>;

function localFixture(): EditCheckout {
  const { instance, managedRoot } = managedFixture();
  const root = instance.repositoryRoot;
  writeFileSync(join(root, "component.tsx"), "before\n");
  const taskBranch = execFileSync("git", ["-C", root, "branch", "--show-current"], {
    encoding: "utf8",
  }).trim();
  return {
    root,
    managedRoot,
    instance: { ...instance, executionLocation: "local", managedWorktreePath: root, taskBranch },
    resolveAccess: (requestedRoot): WorkspaceRootAccessOutcome =>
      requestedRoot === root
        ? grantedWorkspaceRootAccess(createOrdinaryWorkspaceRootAccess(root))
        : { decision: "denied" },
  };
}

function mintEditRun(
  checkout: EditCheckout,
  runId: string,
): {
  readonly authority: CodingRuntimeAuthorityService;
  readonly trusted: ReturnType<typeof resolveProductionRuntimeContext>;
  readonly minted: Extract<
    ReturnType<CodingRuntimeAuthorityService["mintStartForRun"]>,
    { ok: true }
  >;
  readonly input: ProductionWorkspaceAuthorityInput;
} {
  const { root, managedRoot, instance } = checkout;
  const lastVerifiedHead = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const active = { instance: { ...instance, lastVerifiedHead }, binding: buildBinding(instance) };
  const input: ProductionWorkspaceAuthorityInput = {
    workspaceLifecycle: {
      getBoundWorkspace: (id, owner) =>
        id === instance.workspaceId && owner === runId ? active : undefined,
    },
    managedTaskWorkspaceRoot: managedRoot,
    readWorkspaceHead: () => lastVerifiedHead,
    deploymentCeiling: "autonomous-delivery",
  };
  const intent = {
    schemaVersion: "1",
    requestId: "request-" + runId,
    command: "start",
    taskIntent: "Change the selected project and run its test",
    requestedMode: "autonomous-delivery",
    modelSource: "keiko-model-gateway",
  } as const;
  const trusted = resolveProductionRuntimeContext(input, {
    runId,
    requestId: intent.requestId,
    taskIntent: intent.taskIntent,
    requestedMode: intent.requestedMode,
    workspaceId: instance.workspaceId,
    workspaceRoot: root,
    serverPrincipal: "test-operator",
  });
  const activityLog = createBufferedServerLogSink();
  const authority = new CodingRuntimeAuthorityService(
    new EditorAgentAuthorityRegistry(),
    undefined,
    undefined,
    undefined,
    undefined,
    activityLog,
  );
  const now = new Date().toISOString();
  const approval = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, now);
  const minted = authority.mintStartForRun(runId, intent, trusted, approval, now);
  if (!minted.ok)
    throw new Error(minted.reason + " " + String(activityLog.events.at(-1)?.extra?.reason));
  expect(authority.transition(runId, "ready", now)).toBe(true);
  expect(authority.transition(runId, "running", now)).toBe(true);
  return { authority, trusted, minted, input };
}

interface EditSession {
  readonly coordinator: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly root: string;
  readonly events: ServerLogEvent[];
  readonly apply: Mock<RuntimeChangesetApplyPort>;
  readonly outcomes: CodingToolEditOutcome[];
  readonly discarded: Promise<undefined>;
  readonly late: ReturnType<typeof vi.fn>;
  readonly call: (
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<CodingToolResult>;
}

interface ProjectChecks {
  readonly executions: ExecuteVerificationResult[];
  readonly summaries: CodingWorkbenchRuntimeEvent[];
}

function editVerification(
  checkout: EditCheckout,
  runId: string,
  checks: ProjectChecks | undefined,
): Pick<
  ProductionManagedWorktreeToolInput,
  "verificationRunner" | "verificationRevision" | "observeEditOutcome"
> {
  if (!checks) return { verificationRunner: { runToReport: vi.fn() } };
  const store = createInMemoryUiStore();
  disposers.push(() => {
    store.close();
  });
  store.createProject(checkout.root, "fixture");
  const effort = new CodingRuntimeRunEffortLedger();
  effort.begin(runId);
  return {
    observeEditOutcome: (outcome): void => {
      if (outcome.kind === "applied") effort.edit(runId, outcome.changedPaths);
    },
    verificationRevision: () => effort.verificationRevision(runId),
    verificationRunner: createVerificationRunnerManager({
      store,
      evidenceStore: createInMemoryEvidenceStore(),
      resolveWorkspaceRootAccess: (root) =>
        workspaceRootAccessOrUndefined(checkout.resolveAccess(root)),
      probeIsolation: (cwd, correlationId, sharedHost) =>
        timedNetworkIsolationProbe(cwd, undefined, correlationId, sharedHost),
      execute: async (args) => {
        const executed = await executeVerificationEnforced(args);
        checks.executions.push(executed);
        return executed;
      },
    }),
  };
}

function editSession(
  checkout: EditCheckout,
  foreign?: "run" | EditCheckout,
  checks?: ProjectChecks,
): EditSession {
  const { root } = checkout;
  const { authority, trusted, minted, input } = mintEditRun(checkout, "run-4931");
  const registry = createCodingToolInvocationRegistry();
  const broker = createCodingRuntimeEditorMutationLeaseBroker();
  const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
    invocationRegistry: registry,
    cancelPendingByAuthorityRun: (id) => editorAgentRegistry.cancelPendingByAuthorityRun(id),
  });
  disposers.push(coordinator.dispose, broker.dispose, () => {
    registry.dispose();
  });
  expect(broker.attach(coordinator.lease)).toBeTypeOf("function");
  const materializedPatches = createMaterializedPatchRegistry();
  const apply = editRoute(checkout, broker, materializedPatches, foreign, { input, minted });
  const events: ServerLogEvent[] = [];
  const outcomes: CodingToolEditOutcome[] = [];
  const discarded = deferred<undefined>();
  const late = vi.fn();
  const verification = editVerification(checkout, minted.authorityRef.runId, checks);
  const facade = createProductionManagedWorktreeToolFacade({
    authority,
    authorityRef: minted.authorityRef,
    workspaceRoot: root,
    resolveWorkspaceRootAccess: () => workspaceRootAccessOrUndefined(checkout.resolveAccess(root)),
    authorityExpiresAt: trusted.expiresAt,
    effectiveMode: "autonomous-delivery",
    deploymentCeiling: input.deploymentCeiling,
    liveFacts: () => productionRuntimeAuthorityFacts(input, trusted),
    secureWorkspaceTextRead: diskTextRead(root),
    editorAgentClient: { action: vi.fn() },
    mutationLeaseCoordinator: coordinator,
    serverRuntimeChangeset: apply,
    materializedPatches,
    invocationRegistry: registry,
    activityLog: {
      write(event): void {
        events.push(event);
        if (event.op === "tool-catalog.completion-discarded") discarded.resolve(undefined);
      },
    },
    ...verification,
    observeEditOutcome: (outcome): void => {
      verification.observeEditOutcome?.(outcome);
      outcomes.push(outcome);
    },
    onRuntimeEvent: (event): void => {
      if (event.kind === "verification-summarized") checks?.summaries.push(event);
    },
  });
  let sequence = 0;
  return {
    root,
    coordinator,
    events,
    apply,
    outcomes,
    discarded: discarded.promise,
    late,
    call: (request, signal): Promise<CodingToolResult> => {
      const actionId = "tool-" + String(++sequence);
      return facade.execute({
        capability: minted.toolFacadeCapability,
        signal,
        onInterruptedEdit: late,
        body: JSON.stringify({ ...request, actionId, idempotencyKey: actionId }),
      });
    },
  };
}

// A different valid caller or root may be presented at dispatch. Never alter the registered lease.
function editLedger(
  { input, minted }: Pick<ReturnType<typeof mintEditRun>, "input" | "minted">,
  instance: WorkspaceInstance,
): ReturnType<typeof createCodingRuntimeSnapshotStore> {
  const { runId, envelopeDigest } = minted.authorityRef;
  const active = input.workspaceLifecycle.getBoundWorkspace?.(instance.workspaceId, runId);
  if (!active) throw new Error("Missing admitted fixture workspace");
  const db = new DatabaseSync(":memory:");
  disposers.push(() => {
    db.close();
  });
  runMigrations(db);
  const ledger = createCodingRuntimeSnapshotStore(db);
  const now = new Date().toISOString();
  ledger.create({
    schemaVersion: "1",
    runId,
    state: "starting",
    revision: 0,
    requestedMode: "autonomous-delivery",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: now,
    updatedAt: now,
    taskDigest: ENVELOPE_DIGEST,
    operatorDigest: ENVELOPE_DIGEST,
    authorityDigest: envelopeDigest,
    provenanceDigest: ENVELOPE_DIGEST,
    patchByteCount: 0,
    modelRequestCount: 0,
    ...runtimeWorkspaceBindingFacts(active),
  });
  return ledger;
}

function editRoute(
  checkout: EditCheckout,
  broker: ReturnType<typeof createCodingRuntimeEditorMutationLeaseBroker>,
  materializedPatches: ReturnType<typeof createMaterializedPatchRegistry>,
  foreign: "run" | EditCheckout | undefined,
  admission: Pick<ReturnType<typeof mintEditRun>, "input" | "minted">,
): Mock<RuntimeChangesetApplyPort> {
  const other = foreign === "run" ? mintEditRun(checkout, "run-4932").minted : undefined;
  const project = foreign === "run" ? undefined : foreign;
  const store = createInMemoryUiStore();
  store.createProject(checkout.instance.repositoryRoot);
  if (project) store.createProject(project.instance.repositoryRoot);
  const route = editorRoutes.createRuntimeChangesetApplyPort({
    runtimeMutationLease: broker,
    workspaceLifecycle: admission.input.workspaceLifecycle,
    codingRuntimeSnapshotStore: editLedger(admission, checkout.instance),
    materializedPatches,
    workspaceRootAccessResolver: (root) =>
      project?.root === root ? project.resolveAccess(root) : checkout.resolveAccess(root),
    store,
  });
  return vi.fn<RuntimeChangesetApplyPort>((input) => {
    if (other !== undefined) {
      return route({ ...input, action: { ...input.action, authorityRef: other.authorityRef } });
    }
    return route(project === undefined ? input : { ...input, workspaceRoot: project.root });
  });
}

async function projectFile(
  session: EditSession,
  file: string,
): Promise<ReturnType<typeof emptyFile>> {
  const result = await session.call({ action: "read", relativePath: file });
  expect(result).toMatchObject({ status: "completed", read: { text: disk(session, file) } });
  if (result.status !== "completed" || !("read" in result)) throw new Error("Missing file read");
  return { file, expectedContentHash: result.read.digest };
}

function disk(session: EditSession, file: string): string {
  return readFileSync(join(session.root, file), "utf8");
}

function replace(file: string, oldString: string, newString: string): CodingToolReplacementEdit {
  return { file, oldString, newString, replaceAll: false };
}

function emptyFile(file: string): { file: string; expectedContentHash: string } {
  return { file, expectedContentHash: secureWorkspaceTextDigest("") };
}

async function change(
  session: EditSession,
  files: readonly ReturnType<typeof emptyFile>[],
  edits: readonly ReturnType<typeof replace>[],
  extra: { deletions?: string[]; renames?: { from: string; to: string }[] } = {},
): Promise<CodingToolResult> {
  const selectedFiles = files.map(({ file }) => file);
  const changeset = { files, selectedFiles, edits, renames: [], deletions: [], ...extra };
  return session.call({ action: "edit", changeset });
}

function writeProjectTest(root: string): void {
  writeFileSync(join(root, "value.cjs"), "module.exports = 40 + 2;\n");
  writeFileSync(
    join(root, "project.test.cjs"),
    "require('node:test')('correct value', () => " +
      "require('node:assert/strict').equal(require('./value.cjs'), 42));\n",
  );
}

function checkFailedProjectTest(checks: ProjectChecks, result: CodingToolResult): boolean {
  expect(checks.executions).toHaveLength(1);
  const [execution] = checks.executions;
  if (!execution) throw new Error("The verification tool never reached the project runner");
  // A Windows Workbench host execution can have no isolation backend and still run the check.
  if (!execution.probe.available && execution.networkEnforcement === "enforce-or-fail-closed") {
    expect(execution.report.results).toMatchObject([
      { kind: "test", status: "denied", durationMs: 0 },
    ]);
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_ISOLATION_UNAVAILABLE",
    });
    expect(result).not.toHaveProperty("verificationFailure");
    expect(checks.summaries).toMatchObject([
      { verificationSummary: { verifierId: "test", deniedCount: 1, notRunCount: 1 } },
    ]);
    return false;
  }
  expect(execution.report.results).toMatchObject([{ kind: "test", status: "failed", exitCode: 1 }]);
  expect(result).toMatchObject({
    status: "failed",
    reasonCode: "VERIFICATION_FAILED",
  });
  expect(result).toHaveProperty(
    "verificationFailure.excerpt",
    expect.stringContaining("correct value"),
  );
  expect(checks.summaries).toMatchObject([
    {
      verificationTargetDigest: codingVerificationTargetDigest("test"),
      verificationEditRevision: 1,
      verificationSummary: { verifierId: "test", status: "failed", failedCount: 1, passedCount: 0 },
    },
  ]);
  return true;
}

function runProjectTest(root: string, expected: 0 | 1): void {
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "project.test.cjs"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  expect(child.status).toBe(expected);
  expect(child.stdout).toContain(
    expected === 0 ? "ok 1 - correct value" : "not ok 1 - correct value",
  );
  expect(child.stdout).toContain("# fail " + String(expected));
}

describe.each([
  ["managed", managedFixture],
  ["local", localFixture],
] as const)(
  "Workbench tool calls through a production lease to the %s checkout",
  (_kind, fixture) => {
    const name = "component.tsx";

    function start(): EditSession {
      return editSession(fixture());
    }

    it("replaces text without touching adjacent lines", async () => {
      const s = start();
      writeFileSync(join(s.root, name), "before\nkeep\n");
      const file = await projectFile(s, name);
      expect(await change(s, [file], [replace(name, "before", "after")])).toMatchObject({
        status: "completed",
      });
      expect(disk(s, name)).toBe("after\nkeep\n");
    });

    it("replaces the whole file", async () => {
      const s = start();
      const file = await projectFile(s, name);
      const edit = replace(name, "before\n", "a different\nwhole file\n");
      expect(await change(s, [file], [edit])).toMatchObject({ status: "completed" });
      expect(disk(s, name)).toBe(edit.newString);
    });

    it("creates a file", async () => {
      const s = start();
      const file = "new.ts";
      expect(await change(s, [emptyFile(file)], [replace(file, "", "created\n")])).toMatchObject({
        status: "completed",
      });
      expect(disk(s, file)).toBe("created\n");
    });

    it("deletes the file", async () => {
      const s = start();
      const file = await projectFile(s, name);
      expect(await change(s, [file], [], { deletions: [name] })).toMatchObject({
        status: "completed",
      });
      expect(existsSync(join(s.root, name))).toBe(false);
    });

    it("renames the file", async () => {
      const s = start();
      const to = "moved.tsx";
      const files = [await projectFile(s, name), emptyFile(to)];
      expect(await change(s, files, [], { renames: [{ from: name, to }] })).toMatchObject({
        status: "completed",
      });
      expect(existsSync(join(s.root, name))).toBe(false);
      expect(disk(s, to)).toBe("before\n");
    });

    it("edits two files with one tool call and one committed mutation", async () => {
      const s = start();
      const files = [await projectFile(s, name), emptyFile("second.ts")];
      const edits = [replace(name, "before", "after"), replace("second.ts", "", "created\n")];
      expect(await change(s, files, edits)).toMatchObject({ status: "completed" });
      expect(s.apply).toHaveBeenCalledOnce();
      expect(disk(s, name)).toBe("after\n");
      expect(disk(s, "second.ts")).toBe("created\n");
      expect(
        s.events.filter((e) => e.op === "coding-runtime.editor-mutation.settled"),
      ).toMatchObject([{ extra: { state: "succeeded", actionKind: "edit" } }]);
    });

    it("reads, edits, fails a real project test, repairs against fresh bytes and passes", async () => {
      const s = start();
      const file = "value.cjs";
      writeProjectTest(s.root);
      const original = await projectFile(s, file);
      expect(await change(s, [original], [replace(file, "40 + 2", "40 + 1")])).toMatchObject({
        status: "completed",
      });
      runProjectTest(s.root, 1);
      const broken = await projectFile(s, file);
      expect(broken.expectedContentHash).not.toBe(original.expectedContentHash);
      expect(await change(s, [broken], [replace(file, "40 + 1", "41 + 1")])).toMatchObject({
        status: "completed",
      });
      runProjectTest(s.root, 0);
      expect(disk(s, file)).toBe("module.exports = 41 + 1;\n");
      expect(s.apply).toHaveBeenCalledTimes(2);
    });

    it("reports a project test failure and repair through Workbench verification", async ({
      skip,
    }) => {
      const checkout = fixture();
      writeProjectTest(checkout.root);
      const scripts = { test: "node --test --test-reporter=tap project.test.cjs" };
      const manifest = JSON.stringify({ name: "fixture", scripts });
      writeFileSync(join(checkout.root, "package.json"), manifest);
      const checks: ProjectChecks = { executions: [], summaries: [] };
      const s = editSession(checkout, undefined, checks);
      const file = "value.cjs";
      const verify = { action: "verification", verifierId: "test" };
      const original = await projectFile(s, file);
      expect(await change(s, [original], [replace(file, "40 + 2", "40 + 1")])).toMatchObject({
        status: "completed",
      });
      if (!checkFailedProjectTest(checks, await s.call(verify)))
        skip("No supported verification backend on this host");

      const broken = await projectFile(s, file);
      expect(broken.expectedContentHash).not.toBe(original.expectedContentHash);
      expect(await change(s, [broken], [replace(file, "40 + 1", "41 + 1")])).toMatchObject({
        status: "completed",
      });
      const repaired = await s.call(verify);
      expect(repaired).toMatchObject({
        status: "completed",
        verification: { status: "passed", completed: ["test"] },
      });
      expect(repaired).not.toHaveProperty("verificationFailure");
      expect(checks.executions).toHaveLength(2);
      expect(checks.executions[1]?.report.results).toMatchObject([
        { kind: "test", status: "passed", exitCode: 0 },
      ]);
      expect(checks.summaries).toHaveLength(2);
      expect(checks.summaries[1]).toMatchObject({
        runId: checks.summaries[0]?.runId,
        verificationTargetDigest: codingVerificationTargetDigest("test"),
        verificationEditRevision: 2,
        verificationSummary: {
          verifierId: "test",
          status: "passed",
          failedCount: 0,
          passedCount: 1,
        },
      });
      expect(JSON.stringify([...checks.summaries, ...s.events])).not.toContain("correct value");
      expect(disk(s, file)).toBe("module.exports = 41 + 1;\n");
    });

    it("refuses an edit presented by a different minted run on the same checkout", async () => {
      const s = editSession(fixture(), "run");
      const file = await projectFile(s, name);
      expect(await change(s, [file], [replace(name, "before", "after")])).toMatchObject({
        status: "failed",
      });
      expect(s.apply).toHaveBeenCalledOnce();
      expect(disk(s, name)).toBe("before\n");
    });

    it("refuses a different valid project even when the target bytes match", async () => {
      const other = fixture();
      const s = editSession(fixture(), other);
      const file = await projectFile(s, name);
      expect(await change(s, [file], [replace(name, "before", "after")])).toMatchObject({
        status: "failed",
      });
      expect(s.apply).toHaveBeenCalledOnce();
      expect(disk(s, name)).toBe("before\n");
      expect(readFileSync(join(other.root, name), "utf8")).toBe("before\n");
    });

    it("refuses to write outside the checkout at tool admission", async () => {
      const s = start();
      const outside = "../outside.ts";
      writeFileSync(join(s.root, outside), "before\n");
      const file = { file: outside, expectedContentHash: secureWorkspaceTextDigest("before\n") };
      expect(await change(s, [file], [replace(outside, "before", "after")])).toMatchObject({
        status: "invalid",
      });
      expect(s.apply).not.toHaveBeenCalled();
      expect(disk(s, outside)).toBe("before\n");
    });
  },
);

function rewriteIdentity(
  input: RuntimeChangesetApplyInput,
  field: "authority" | "workspace" | "root" | "action" | "idempotency",
): RuntimeChangesetApplyInput {
  const leaseRequest = input.leaseRequest;
  const overrides = {
    authority: { authorityRef: { ...leaseRequest.authorityRef, runId: "another-run" } },
    workspace: {
      workspaceId: projectRuntimeAuthorityValue(
        "workspace",
        privateWorkspaceId("ws_ffffffffffffffffffffffff"),
      ),
    },
    root: { workspaceRootDigest: editorAgentWorkspaceRootDigest("other-root") },
    action: { actionId: "another-action" },
    idempotency: { idempotencyKey: "another-key" },
  };
  return { ...input, leaseRequest: { ...leaseRequest, ...overrides[field] } };
}

function replaceManagedRoot(root: string): void {
  renameSync(root, `${root}-original`);
  mkdirSync(root);
  writeFileSync(join(root, "component.tsx"), "replacement-root\n");
}
