import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { CODING_RUN_PAUSE_CREDIT_MAX_MS } from "./codingRunActiveClock.js";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  CODING_RUN_PAUSE_GATE_MAX_CALLS,
  CODING_RUN_PAUSE_HOLD_MAX_MS,
  type CodingRunPauseOutcome,
} from "./codingRunPauseHold.js";
import type {
  CodingWorkbenchRuntimeAuthorityFacts,
  CodingWorkbenchRuntimeIntent,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import {
  validateCodingWorkbenchRuntimeAuthorityFacts,
  validateCodingWorkbenchRuntimeState,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  planLongLivedRuntimeSandbox,
  planWindowsGatewayRuntimeSandbox,
} from "@oscharko-dev/keiko-sandbox";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  createInMemoryRuntimeCapabilityStore,
  type RuntimeCapabilityBinding,
} from "./runtimeCapabilityStore.js";
import { createInMemorySupervisedCodingApprovalStore } from "./supervisedCodingApprovalStore.js";
import {
  CodingRuntimeAuthorityService,
  codingRuntimeActionClassesForMode,
  codingRuntimeBudgetDigest,
  codingRuntimeCommandPolicyForMode,
  codingRuntimeConnectorScopesForMode,
  codingRuntimeConnectorScopesForSelection,
  codingRuntimeFactDigest,
  codingRuntimeNetworkPolicyForMode,
  type CodingRuntimeMintResult,
  type CodingRuntimeResolution,
  type CodingRuntimeTrustedContext,
} from "./runtimeAuthorityService.js";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { RuntimeRunAuthorities } from "./runtimeRunAuthorities.js";
import type { CiRepairBudgetBlockReason } from "./codingRuntimeCiRepairBudgetTypes.js";
import {
  CLOSED_RUNTIME_LAUNCH_PROFILE,
  createRuntimeProcessSupervisor,
  type RuntimeReapReceipt,
  type RuntimeTreeExitResult,
} from "./runtimeProcessSupervisor.js";

const NOW = "2026-07-11T12:00:00.000Z";
const ROOT = "/managed/project/task-2252";
const DIGEST = "a".repeat(64);

async function reapReceipt(runId: string, treeBindingId: string): Promise<RuntimeReapReceipt> {
  const result = await shutdownReceipt(runId, treeBindingId, false);
  if (result.status !== "reaped") throw new Error("expected reap proof");
  return result.receipt;
}

async function shutdownReceipt(
  runId: string,
  treeBindingId: string,
  rootOnly: boolean,
): Promise<RuntimeTreeExitResult> {
  const qualification = {
    platform: "win32" as const,
    arch: "x64" as const,
    backend: "windows-job-object" as const,
    releaseReceipt: `sha256:${"b".repeat(64)}`,
  };
  const supervisor = createRuntimeProcessSupervisor({
    qualifications: [qualification],
    backend: {
      identity: qualification,
      processGuardUnavailable: () => rootOnly,
      rootExitWithoutTable: () => rootOnly,
      spawnOwnedTree: () => ({
        ...(rootOnly ? { isolation: () => "process-guard-unavailable" as const } : {}),
        treeId: `tree-${runId}`,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        onTreeExit: (): void => undefined,
      }),
      signalTree: (): void => undefined,
      waitForCompleteTreeExit: (): Promise<boolean> => Promise.resolve(!rootOnly),
      reconcileTreeExit: (): Promise<boolean> => Promise.resolve(!rootOnly),
    },
    planSandbox: rootOnly
      ? planWindowsGatewayRuntimeSandbox
      : (request): ReturnType<typeof planLongLivedRuntimeSandbox> =>
          planLongLivedRuntimeSandbox(
            request,
            { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
            "darwin",
          ),
  });
  const launched = supervisor.spawnOwnedTree({
    runId,
    recoveryHandle: "f".repeat(32),
    treeBindingId,
    executable: "/managed/runtime",
    args: [],
    cwd: ROOT,
    env: {},
    qualification,
    launchProfile: CLOSED_RUNTIME_LAUNCH_PROFILE,
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: DIGEST,
    egressPolicy: {
      kind: "loopback-only",
      reviewedEgressReceipt: qualification.releaseReceipt,
    },
  });
  if (!launched.ok) throw new Error("expected qualified test launch");
  return supervisor.waitForCompleteTreeExit(launched.tree, 1);
}

const TREE_BINDINGS = new WeakMap<CodingRuntimeAuthorityService, string>();

function treeBinding(authority: CodingRuntimeAuthorityService): string {
  const binding = TREE_BINDINGS.get(authority);
  if (binding === undefined) throw new Error("expected tree binding");
  return binding;
}
const intent: Extract<CodingWorkbenchRuntimeIntent, { readonly command: "start" }> = {
  schemaVersion: "1",
  requestId: "request-1",
  command: "start",
  taskIntent: "Implement issue",
  requestedMode: "supervised-coding",
  modelSource: "keiko-model-gateway",
};

const LEGAL_TRANSITION_PAIRS: readonly (readonly [
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchRuntimeStateName,
])[] = [
  ["idle", "starting"],
  ["idle", "recovery-required"],
  ["starting", "ready"],
  ["starting", "failed"],
  ["starting", "cancelled"],
  ["starting", "taken-over"],
  ["starting", "recovery-required"],
  ["ready", "running"],
  ["ready", "stopping"],
  ["ready", "failed"],
  ["ready", "taken-over"],
  ["ready", "recovery-required"],
  ["running", "awaiting-approval"],
  ["running", "stopping"],
  ["running", "succeeded"],
  ["running", "failed"],
  ["running", "taken-over"],
  ["running", "recovery-required"],
  ["awaiting-approval", "running"],
  ["awaiting-approval", "stopping"],
  ["awaiting-approval", "failed"],
  ["awaiting-approval", "taken-over"],
  ["awaiting-approval", "recovery-required"],
  ["stopping", "cancelled"],
  ["stopping", "succeeded"],
  ["stopping", "failed"],
  ["stopping", "recovery-required"],
  ["succeeded", "idle"],
  ["succeeded", "recovery-required"],
  ["failed", "idle"],
  ["failed", "recovery-required"],
  ["cancelled", "idle"],
  ["cancelled", "recovery-required"],
  ["taken-over", "idle"],
  ["taken-over", "recovery-required"],
];

const STATE_PATHS: Partial<
  Readonly<Record<CodingWorkbenchRuntimeStateName, readonly CodingWorkbenchRuntimeStateName[]>>
> = {
  starting: [],
  ready: ["ready"],
  running: ["ready", "running"],
  "awaiting-approval": ["ready", "running", "awaiting-approval"],
  stopping: ["ready", "stopping"],
  succeeded: ["ready", "running", "succeeded"],
  failed: ["failed"],
  cancelled: ["cancelled"],
  "taken-over": ["taken-over"],
};

function context(): CodingRuntimeTrustedContext {
  return {
    operatorId: "operator-1",
    taskId: "task-2252",
    projectId: "project-1",
    projectDigest: DIGEST,
    workspaceId: privateWorkspaceId("workspace-1"),
    workspaceRoot: ROOT,
    branchRef: "issue-2252",
    branchHeadDigest: DIGEST,
    branch: {
      baseRef: "dev",
      headRef: "issue-2252",
      allowDetachedHead: false,
      allowedPrefixes: ["issue-"],
    },
    deploymentCeiling: "autonomous-delivery",
    runtimeSource: "keiko-sidecar",
    actionClasses: ["workspace-read", "workspace-write", "command-execution", "verification"],
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-1",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 60_000,
      requirePerCommandApproval: false,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval"],
    budget: {
      maxRuntimeMs: 60_000,
      maxToolCalls: 10,
      maxPatchBytes: 65_536,
    },
    expiresAt: "2026-07-11T13:00:00.000Z",
  };
}

function facts(
  overrides: Partial<CodingWorkbenchRuntimeAuthorityFacts> = {},
): CodingWorkbenchRuntimeAuthorityFacts {
  const trusted = context();
  const headRef = projectRuntimeAuthorityValue("branch", trusted.branch.headRef);
  const projectedBranch = {
    ...trusted.branch,
    baseRef: projectRuntimeAuthorityValue("branch", trusted.branch.baseRef),
    headRef,
    allowedPrefixes: [headRef],
  };
  const projectedModelProfile = {
    ...trusted.modelProfile,
    profileId: projectRuntimeAuthorityValue("profile", trusted.modelProfile.profileId),
  };
  return {
    binding: {
      taskId: projectRuntimeAuthorityValue("task", trusted.taskId),
      projectId: projectRuntimeAuthorityValue("project", trusted.projectId),
      projectDigest: trusted.projectDigest,
      workspaceId: projectRuntimeAuthorityValue("workspace", trusted.workspaceId),
      workspaceRootDigest: createHash("sha256").update(ROOT).digest("hex"),
      branchRef: projectRuntimeAuthorityValue("branch", trusted.branchRef),
      branchHeadDigest: trusted.branchHeadDigest,
    },
    actionClasses: trusted.actionClasses,
    connectorScopes: [],
    runtimeSource: trusted.runtimeSource,
    modelSource: trusted.modelProfile.source,
    budgetDigest: codingRuntimeBudgetDigest(trusted.budget),
    commandPolicyDigest: codingRuntimeFactDigest(trusted.commandPolicy),
    networkPolicyDigest: codingRuntimeFactDigest(trusted.networkPolicy),
    gatesDigest: codingRuntimeFactDigest(trusted.gates),
    branchConstraintsDigest: codingRuntimeFactDigest(projectedBranch),
    modelProfileDigest: codingRuntimeFactDigest(projectedModelProfile),
    ...overrides,
  };
}

function service(
  capabilities = createInMemoryRuntimeCapabilityStore(),
): CodingRuntimeAuthorityService {
  // A file-backed Activity Log has a segment timer of its own.
  return new CodingRuntimeAuthorityService(
    new EditorAgentAuthorityRegistry(),
    () => "run-1",
    () => "nonce-1",
    undefined,
    capabilities,
    createBufferedServerLogSink(),
  );
}

function mintFailureService(
  activity: ServerLogEvent[],
  registry = new EditorAgentAuthorityRegistry(),
  capabilities = createInMemoryRuntimeCapabilityStore(),
): CodingRuntimeAuthorityService {
  return new CodingRuntimeAuthorityService(
    registry,
    () => "run-0001",
    () => "nonce-1",
    createInMemorySupervisedCodingApprovalStore(),
    capabilities,
    { write: (event): void => void activity.push(event) },
  );
}

function runService(): CodingRuntimeAuthorityService {
  return new CodingRuntimeAuthorityService(
    new EditorAgentAuthorityRegistry(),
    () => "run-1",
    () => "nonce-1",
    undefined,
    createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) }),
  );
}

function mint(
  authority: CodingRuntimeAuthorityService,
  startIntent = intent,
  makeRunning = true,
): CodingRuntimeMintResult {
  const trusted = context();
  const confirmation = authority.confirmStart(startIntent, trusted.taskId, trusted.operatorId, NOW);
  const minted = authority.mintStart(startIntent, trusted, confirmation, NOW);
  if (minted.ok) {
    TREE_BINDINGS.set(authority, minted.treeBindingId);
    if (makeRunning) {
      authority.transition(minted.authorityRef.runId, "ready", NOW);
      authority.transition(minted.authorityRef.runId, "running", NOW);
    }
  }
  return minted;
}

function resolve(
  authority: CodingRuntimeAuthorityService,
  reference: { readonly runId: string; readonly envelopeDigest: string },
  live = facts(),
  delegationId = "delegation-1",
  usage = { toolCalls: 1, patchBytes: 1 },
  idempotencyKey = `key-${delegationId}`,
): CodingRuntimeResolution {
  return authority.resolveForDelegation(reference, {
    liveFacts: live,
    delegationId,
    idempotencyKey,
    usage,
    workspaceRoot: ROOT,
    deploymentCeiling: "autonomous-delivery",
    nowIso: NOW,
  });
}

function bindBudgetRun(
  authorities: RuntimeRunAuthorities,
  runId: string,
): {
  readonly authority: CodingRuntimeAuthorityService;
  readonly capability: string;
} {
  const authority = authorities.begin(runId);
  const trusted = context();
  const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
  const minted = authority.mintStartForRun(runId, intent, trusted, confirmation, NOW);
  if (!minted.ok) throw new Error(`Expected runtime mint: ${minted.reason}`);
  expect(authority.transition(runId, "ready", NOW)).toBe(true);
  expect(authority.transition(runId, "running", NOW)).toBe(true);
  return { authority, capability: minted.toolFacadeCapability };
}

function budgetDelegation(
  capability: string,
  delegationId: string,
  toolCalls: number,
): Parameters<CodingRuntimeAuthorityService["resolveCapabilityForDelegation"]>[0] {
  return {
    capability,
    adapterKind: "model-gateway-sidecar",
    liveFacts: facts(),
    delegationId,
    idempotencyKey: `key-${delegationId}`,
    usage: { toolCalls, patchBytes: 0 },
    workspaceRoot: ROOT,
    deploymentCeiling: "autonomous-delivery",
    nowIso: NOW,
  };
}

function serviceInState(state: CodingWorkbenchRuntimeStateName): {
  readonly authority: CodingRuntimeAuthorityService;
  readonly runId: string | undefined;
} {
  const authority = service();
  if (state === "idle") return { authority, runId: undefined };
  if (state === "recovery-required") {
    authority.transition(undefined, "recovery-required", NOW, "recovery-required");
    return { authority, runId: undefined };
  }
  const minted = mint(authority, intent, false);
  if (!minted.ok) throw new Error("mint");
  for (const target of STATE_PATHS[state] ?? []) {
    const failure = target === "failed" ? "runtime-failed" : undefined;
    if (!authority.transition(minted.authorityRef.runId, target, NOW, failure))
      throw new Error(`transition to ${target}`);
  }
  return { authority, runId: minted.authorityRef.runId };
}

// Enters the run's pause gate and waits there, as the gateway, tool facade and relay do.
function whilePaused(
  authority: CodingRuntimeAuthorityService,
  capability: string,
  signal: AbortSignal,
  now?: () => number,
): Promise<CodingRunPauseOutcome> {
  const pass = authority.enterPause(capability, { kind: "model", correlationId: "call-1" }, now);
  if (pass === undefined) return Promise.resolve("not-held");
  return pass.wait(signal);
}

describe("CodingRuntimeAuthorityService", () => {
  it.each([
    {
      selection: "ordinary scopes without a Jira Pod",
      connectorScopes: ["source-control.read", "source-control.write"],
    },
    {
      selection: "all seven explicitly authorized connector scopes",
      connectorScopes: [
        "source-control.read",
        "source-control.write",
        "issue-tracker.read",
        "issue-tracker.write",
        "issue-tracker.admin",
        "knowledge-base.read",
        "knowledge-base.write",
      ],
    },
  ] as const)("persists the exact minted grants for $selection", ({ connectorScopes }) => {
    const activity: ServerLogEvent[] = [];
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-0001",
      () => "nonce-1",
      createInMemorySupervisedCodingApprovalStore(),
      createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) }),
      { write: (event): void => void activity.push(event) },
    );
    const trusted: CodingRuntimeTrustedContext = {
      ...context(),
      actionClasses: [
        "workspace-read",
        "workspace-write",
        "verification",
        "command-execution",
        "delivery-substrate",
        "connector-access",
      ],
      connectorScopes,
      networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    };
    const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    expect(authority.mintStart(intent, trusted, confirmation, NOW).ok).toBe(true);

    expect(activity).toContainEqual({
      category: "security",
      op: "coding-runtime.authority.minted",
      correlationId: "run-0001",
      level: "info",
      extra: {
        completeness: "complete",
        loss: "none",
        runId: "run-0001",
        effectiveMode: "supervised-coding",
        actionClasses: trusted.actionClasses,
        connectorScopes: trusted.connectorScopes,
        networkPolicyMode: "deny-all",
        // #3873: the minted duration is reported so a run that later fails closed on expiry can be
        // reconstructed from this one line without the envelope body.
        maxRuntimeMs: trusted.budget.maxRuntimeMs,
        maxToolCalls: trusted.budget.maxToolCalls,
      },
    });
    const mintedEvent = activity.find((event) => event.op === "coding-runtime.authority.minted");
    if (mintedEvent === undefined) throw new Error("expected authority.minted line");
    // The physical sink compares the whole registration, even when this event uses no Jira
    // scopes. A stale generated six-scope registration must fail this proof, never drop the
    // ordinary mint silently; the explicit seven-scope case also exercises its vocabulary/bound.
    expect(
      expectActivityLogProof(
        "coding-runtime.authority.minted.emitted-line",
        formatActivityLogProofLine(mintedEvent),
      ),
    ).toMatchObject({ runId: "run-0001", effectiveMode: "supervised-coding" });
    // #3873 review: a 1.2.0 line was written before `maxRuntimeMs` existed. It must still validate
    // as a complete record, so the field is optional although every new line carries it.
    const persisted = JSON.parse(formatActivityLogProofLine(mintedEvent)) as Record<
      string,
      unknown
    >;
    expect(persisted).toHaveProperty("maxRuntimeMs");
    const { maxRuntimeMs: _added, ...olderLine } = persisted;
    expect(
      expectActivityLogProof(
        "coding-runtime.authority.minted.emitted-line",
        JSON.stringify(olderLine),
      ),
    ).not.toHaveProperty("maxRuntimeMs");
  });

  // Keiko does not limit tokens (#4346): the former cumulative prompt allowance (10,000 tokens in
  // this fixture, 2,000,000 by default) refused the call that crossed it. A live run's model calls
  // are now all admitted, one after another and concurrently, and book nothing.
  it("admits every model call of a live run and never refuses one for its prompt size", async () => {
    const authority = runService();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.state()).toMatchObject({ state: "running", runId: "run-1" });
    expect(
      authority.authenticateCapability(
        minted.modelGatewayCapability,
        "model-gateway",
        Date.parse(NOW),
      ),
    ).toMatchObject({ ok: true, binding: { runId: "run-1" } });

    for (let call = 0; call < 25; call += 1) {
      expect(authority.admitModelCall(minted.modelGatewayCapability, Date.parse(NOW))).toEqual({
        ok: true,
        runId: "run-1",
      });
    }

    const concurrent = runService();
    const concurrentMint = mint(concurrent);
    if (!concurrentMint.ok) throw new Error("expected mint");
    const admissions = await Promise.all(
      Array.from({ length: 8 }, async () => {
        await Promise.resolve();
        return concurrent.admitModelCall(concurrentMint.modelGatewayCapability, Date.parse(NOW));
      }),
    );
    expect(admissions.filter((result) => result.ok)).toHaveLength(8);
  });

  it("admits a model call as soon as the run reaches ready, ahead of its own running transition (#3390), while a paused run or a mismatched run id are still refused", () => {
    // #3390: reproduces the real #3390 race -- the sidecar's first model call can reach the
    // gateway while the orchestrator's own initial-turn dispatch is still between its "ready" and
    // "running" transitions. A reservation issued in exactly that window must be admitted, not
    // refused as an authority-resolution failure.
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition(minted.authorityRef.runId, "ready", NOW)).toBe(true);
    expect(authority.state()).toMatchObject({ state: "ready", runId: "run-1" });

    expect(authority.admitModelCall(minted.modelGatewayCapability, Date.parse(NOW))).toEqual({
      ok: true,
      runId: "run-1",
    });

    // A wrong run id must still be refused: the widened state gate never substitutes for the
    // per-run identity checks.
    const wrongRun = capabilities.issue({
      runId: "run-mismatch",
      workspaceRootDigest: DIGEST,
      envelopeDigest: DIGEST,
      adapterKind: "model-gateway-sidecar",
      audience: "model-gateway",
      expiresAtMs: Date.parse(NOW) + 60_000,
    });
    if (!wrongRun.ok) throw new Error("expected wrong-run capability issue");
    expect(authority.admitModelCall(wrongRun.capability, Date.parse(NOW))).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });

    // A paused run must still be refused: the widened gate covers only the "ready" dispatch
    // window, never the sticky-pause hold.
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(authority.admitModelCall(minted.modelGatewayCapability, Date.parse(NOW))).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });
  });

  // #4698 R10: a call that reaches a paused run waits for the person's Resume or Stop instead of
  // failing the turn; the hold books nothing, and the ordinary admission decides afterwards.
  it("holds a paused run's call until Resume, Stop or the caller leaves, booking nothing", async () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    const capability = minted.modelGatewayCapability;
    const AT = Date.parse(NOW);
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    // Running: nothing to hold.
    await expect(
      whilePaused(authority, capability, new AbortController().signal, () => AT),
    ).resolves.toBe("not-held");
    expect(authority.heldByPause()).toBe(0);

    // Paused, then resumed: the held call is admitted by the ordinary admission.
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    let released = false;
    const resumed = whilePaused(authority, capability, new AbortController().signal, () => AT).then(
      (outcome) => {
        released = true;
        return outcome;
      },
    );
    await Promise.resolve();
    expect(released).toBe(false);
    expect(authority.heldByPause()).toBe(1);
    expect(authority.resume("run-1", "supervised-coding", NOW)).toMatchObject({ ok: true });
    await expect(resumed).resolves.toBe("resumed");
    expect(authority.heldByPause()).toBe(0);
    expect(authority.admitModelCall(capability, Date.parse(NOW))).toEqual({
      ok: true,
      runId: "run-1",
    });

    // The caller leaves while held: released, nothing booked.
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    const leaving = new AbortController();
    const left = whilePaused(authority, capability, leaving.signal, () => AT);
    leaving.abort();
    await expect(left).resolves.toBe("ended");
    expect(authority.heldByPause()).toBe(0);

    // Stop while held: released, and the admission that follows refuses it.
    const stopped = whilePaused(authority, capability, new AbortController().signal, () => AT);
    expect(authority.heldByPause()).toBe(1);
    expect(authority.transition("run-1", "stopping", NOW)).toBe(true);
    await expect(stopped).resolves.toBe("ended");
    expect(authority.heldByPause()).toBe(0);
    expect(authority.admitModelCall(capability, Date.parse(NOW)).ok).toBe(false);
  });

  it("leaves a wait for a person's decision out of the run's time, capabilities included", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    const issued = authority.runtimeDeadline("run-1", Date.parse(NOW));
    if (issued === undefined) throw new Error("expected a run deadline");
    const later = (ms: number): string => new Date(Date.parse(NOW) + ms).toISOString();

    authority.awaitDecision("run-1", true, NOW);
    expect(authority.runtimeDeadline("run-1", Date.parse(later(3_600_000)))).toBe(
      issued + 3_600_000,
    );
    // Still admitted while it waits, also past the issued expiry.
    expect(authority.admitModelCall(minted.modelGatewayCapability, issued + 1_000)).toMatchObject({
      ok: true,
    });
    authority.awaitDecision("run-1", false, later(3_600_000));
    expect(authority.runtimeDeadline("run-1", Date.parse(later(7_200_000)))).toBe(
      issued + 3_600_000,
    );
  });

  it("renews nothing for a wait that opens after the run's time ran out", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    const issued = authority.runtimeDeadline("run-1", Date.parse(NOW));
    if (issued === undefined) throw new Error("expected a run deadline");
    const renew = vi.spyOn(capabilities, "renewRun");
    authority.awaitDecision("run-1", true, new Date(issued + 1).toISOString());
    expect(renew).not.toHaveBeenCalled();
  });

  it("holds a paused run's call past the tool and header bounds until Resume, and ends it at the pause's upper bound", async () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    try {
      const authority = service();
      const longRun = context();
      const trusted = {
        ...longRun,
        budget: { ...longRun.budget, maxRuntimeMs: CODING_RUN_PAUSE_HOLD_MAX_MS },
        expiresAt: new Date(Date.parse(NOW) + 2 * CODING_RUN_PAUSE_HOLD_MAX_MS).toISOString(),
      };
      const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
      const minted = authority.mintStart(intent, trusted, confirmation, NOW);
      if (!minted.ok) throw new Error(`expected mint: ${minted.reason}`);
      expect(authority.transition("run-1", "ready", NOW)).toBe(true);
      expect(authority.transition("run-1", "running", NOW)).toBe(true);
      expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });

      // A tool call held beyond its client's old 125 s and a model call beyond OpenCode's old
      // 30-minute header bound: both still held, then admitted after Resume.
      const tool = whilePaused(
        authority,
        minted.toolFacadeCapability,
        new AbortController().signal,
      );
      const model = whilePaused(
        authority,
        minted.modelGatewayCapability,
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(authority.heldByPause()).toBe(2);
      expect(
        authority.resume("run-1", "supervised-coding", new Date().toISOString()),
      ).toMatchObject({
        ok: true,
      });
      await expect(tool).resolves.toBe("resumed");
      await expect(model).resolves.toBe("resumed");
      expect(vi.getTimerCount()).toBe(0);

      // The paused time is no working time (FU-1214-13.1): the limit the run had when it paused
      // does not end the hold, the pause's own upper bound does.
      expect(authority.pause("run-1", new Date().toISOString())).toMatchObject({ ok: true });
      const late = whilePaused(
        authority,
        minted.toolFacadeCapability,
        new AbortController().signal,
      );
      const oldDeadlineMs = authority.runtimeDeadline("run-1");
      if (oldDeadlineMs === undefined) throw new Error("expected a run deadline");
      await vi.advanceTimersByTimeAsync(oldDeadlineMs - Date.now() + 60_000);
      expect(authority.heldByPause()).toBe(1);
      await vi.advanceTimersByTimeAsync(
        CODING_RUN_PAUSE_CREDIT_MAX_MS + CODING_RUN_PAUSE_HOLD_MAX_MS,
      );
      await expect(late).resolves.toBe("ended");
      expect(authority.heldByPause()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a held call when its paused run is released", async () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    const held = whilePaused(
      authority,
      minted.modelGatewayCapability,
      new AbortController().signal,
      () => Date.parse(NOW),
    );
    expect(authority.heldByPause()).toBe(1);
    capabilities.forgetRun("run-1");
    authority.wakeHeldCalls();
    await expect(held).resolves.toBe("ended");
    expect(authority.heldByPause()).toBe(0);
  });

  // #4698 review: relayed work asks the run's authority affirmatively before it is dispatched and
  // ends with it; a registered binding or a call that met no pause proves nothing.
  it("watches a run's authority: admits only while it runs, ends its work once it no longer holds", () => {
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    const AT = (): number => Date.parse(NOW);
    let live = true;
    // A starting run holds its authority (its runtime may connect) but admits no work yet.
    const watch = authority.watchRun("run-1", () => live, AT);
    expect(watch.admits()).toBe(false);
    expect(watch.signal.aborted).toBe(false);
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(watch.admits()).toBe(true);
    expect(authority.watchRun("run-other", () => true, AT).admits()).toBe(false);
    // A pause admits no new work, but its work in flight goes on.
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(watch.admits()).toBe(false);
    expect(watch.signal.aborted).toBe(false);
    expect(authority.resume("run-1", "supervised-coding", NOW)).toMatchObject({ ok: true });
    expect(watch.admits()).toBe(true);
    // The run released: the next check ends the work.
    live = false;
    authority.wakeHeldCalls();
    expect(watch.signal.aborted).toBe(true);
    expect(watch.admits()).toBe(false);
    // A run that leaves its live states ends its watches at that state change.
    live = true;
    const other = authority.watchRun("run-1", () => live, AT);
    expect(other.admits()).toBe(true);
    expect(authority.transition("run-1", "stopping", NOW)).toBe(true);
    expect(other.signal.aborted).toBe(true);
  });

  it("ends a run's watched work at its own time limit", async () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    try {
      const authority = service();
      const minted = mint(authority, intent, false);
      if (!minted.ok) throw new Error("expected mint");
      expect(authority.transition("run-1", "ready", NOW)).toBe(true);
      expect(authority.transition("run-1", "running", NOW)).toBe(true);
      const watch = authority.watchRun("run-1", () => true);
      const deadlineMs = authority.runtimeDeadline("run-1");
      if (deadlineMs === undefined) throw new Error("expected a run deadline");
      await vi.advanceTimersByTimeAsync(deadlineMs - Date.now() - 1);
      expect(watch.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(watch.signal.aborted).toBe(true);
      expect(watch.admits()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a paused run's calls held across a Resume until its replacement took over", async () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const AT = (): number => Date.parse(NOW);
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    const predecessor = new AbortController();
    const held = whilePaused(authority, minted.toolFacadeCapability, predecessor.signal, AT);
    const keep = authority.keepPauseHold("run-1");
    expect(authority.resume("run-1", "supervised-coding", NOW)).toMatchObject({ ok: true });
    await Promise.resolve();
    // Running again, yet the predecessor's call is still held while the replacement interrupts it.
    expect(authority.heldByPause()).toBe(1);
    predecessor.abort();
    await expect(held).resolves.toBe("ended");
    // A call that arrives while the hold is kept waits for the release, then goes on.
    const late = whilePaused(
      authority,
      minted.toolFacadeCapability,
      new AbortController().signal,
      AT,
    );
    expect(authority.heldByPause()).toBe(1);
    keep.release();
    keep.release();
    await expect(late).resolves.toBe("resumed");
    expect(authority.heldByPause()).toBe(0);
  });

  // #4698 review: the replaced task's calls, also one that lands after the hold began but before
  // the predecessor's turn was terminal, end once it is; the successor's calls go on after release.
  it("ends the replaced task's calls at the predecessor's end and lets the successor's go on", async () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const AT = (): number => Date.parse(NOW);
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    const open = (): Promise<string> =>
      whilePaused(authority, minted.toolFacadeCapability, new AbortController().signal, AT);
    const early = open();
    const keep = authority.keepPauseHold("run-1");
    expect(authority.resume("run-1", "supervised-coding", NOW)).toMatchObject({ ok: true });
    // Between the hold and the predecessor's end, an old-task call still lands at the gate.
    const late = open();
    keep.endPredecessor();
    await expect(early).resolves.toBe("ended");
    await expect(late).resolves.toBe("ended");
    const successor = open();
    expect(authority.heldByPause()).toBe(1);
    keep.release();
    await expect(successor).resolves.toBe("resumed");
    expect(authority.heldByPause()).toBe(0);
  });

  it("keeps a refused replacement's predecessor held when its turn never ended", async () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    try {
      const authority = service();
      const minted = mint(authority, intent, false);
      if (!minted.ok) throw new Error("expected mint");
      expect(authority.transition("run-1", "ready", NOW)).toBe(true);
      expect(authority.transition("run-1", "running", NOW)).toBe(true);
      expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
      const caller = new AbortController();
      const held = whilePaused(authority, minted.toolFacadeCapability, caller.signal);
      try {
        const keep = authority.keepPauseHold("run-1");
        keep.release();
        await Promise.resolve();
        expect(authority.heldByPause()).toBe(1);
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        caller.abort();
        await held;
      }
      await expect(held).resolves.toBe("ended");
      expect(authority.heldByPause()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // #4698 review: revoking a run's authority changes no state, yet a call the pause holds must end
  // with it rather than keep its connection until the run's deadline.
  it("ends a call the pause holds when the run's authority is revoked", async () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    const held = whilePaused(
      authority,
      minted.modelGatewayCapability,
      new AbortController().signal,
      () => Date.parse(NOW),
    );
    expect(authority.revokeBeforeTerminate("run-1")).toBe(true);
    await expect(held).resolves.toBe("ended");
  });

  it("queues a paused run's call beyond the gate's bound instead of refusing it", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const AT = (): number => Date.parse(NOW);
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    const call = { kind: "model", correlationId: "call-1" } as const;
    for (let place = 0; place < CODING_RUN_PAUSE_GATE_MAX_CALLS; place += 1)
      expect(authority.enterPause(minted.modelGatewayCapability, call, AT)?.queued()).toBe(false);
    expect(authority.enterPause(minted.modelGatewayCapability, call, AT)?.queued()).toBe(true);
    expect(authority.enterPause("unknown-capability", call)).toBeUndefined();
  });

  it('admits a model call issued from inside the managed runtime\'s own start() -- while runtimeState is still "starting", ahead of any "ready"/"running" transition (#3390 real window), while a paused run or a mismatched run id are still refused', () => {
    // #3390 (review repair): production wiring (productionCodingRuntimePorts.ts's
    // startProductionRuntime) only transitions runtimeState to "ready" then "running" AFTER the
    // managed runtime's own start() promise resolves. If the sidecar becomes reachable and issues
    // its first model call while that start() call is still in flight, runtimeState is "starting"
    // -- not "ready" -- so a reservation must be admissible in that exact state, with no
    // transition call made at all (this is the actual real-world race window; the "ready" pin
    // above covers the orchestrator's local, related-but-distinct dispatch ordering).
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.state()).toMatchObject({ state: "starting", runId: "run-1" });

    expect(authority.admitModelCall(minted.modelGatewayCapability, Date.parse(NOW))).toEqual({
      ok: true,
      runId: "run-1",
    });

    // A wrong run id must still be refused even while "starting": the widened state gate never
    // substitutes for the per-run identity checks.
    const wrongRun = capabilities.issue({
      runId: "run-mismatch",
      workspaceRootDigest: DIGEST,
      envelopeDigest: DIGEST,
      adapterKind: "model-gateway-sidecar",
      audience: "model-gateway",
      expiresAtMs: Date.parse(NOW) + 60_000,
    });
    if (!wrongRun.ok) throw new Error("expected wrong-run capability issue");
    expect(authority.admitModelCall(wrongRun.capability, Date.parse(NOW))).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });

    // A paused run must still be refused: reaching "starting" never substitutes for the sticky
    // pause hold once the run has actually progressed past it.
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(authority.admitModelCall(minted.modelGatewayCapability, Date.parse(NOW))).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });
  });

  it("fails retained model-call and pause or resume operations closed after runtime exhaustion", () => {
    const afterRuntimeBudget = "2026-07-11T12:01:00.001Z";
    const modelAuthority = runService();
    const modelMint = mint(modelAuthority);
    if (!modelMint.ok) throw new Error("expected model-authority mint");

    expect(
      modelAuthority.admitModelCall(
        modelMint.modelGatewayCapability,
        Date.parse(afterRuntimeBudget),
      ),
    ).toEqual({ ok: false, reason: "authority-budget-exceeded" });

    const pauseAuthority = service();
    expect(mint(pauseAuthority)).toMatchObject({ ok: true });
    expect(pauseAuthority.pause("run-1", afterRuntimeBudget)).toEqual({
      ok: false,
      reason: "authority-budget-exceeded",
    });

    const resumeAuthority = service();
    expect(mint(resumeAuthority)).toMatchObject({ ok: true });
    expect(resumeAuthority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(
      resumeAuthority.resume("run-1", "supervised-coding", "2026-07-12T14:00:00.000Z"),
    ).toEqual({ ok: false, reason: "authority-expired" });
  });

  // #3873 review (PR #3876): a CI-repair refusal for the repair's runtime limit, which counts the
  // same `maxRuntimeMs` over the repair, is the time limit; every other closed reason names no limit
  // and still supersedes the run's earlier answer.
  it("reports a CI-repair refusal for the repair's runtime limit as the time limit", () => {
    const authority = runService();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    // Well inside the envelope: nothing but the repair's own limit can make the time limit true.
    const insideEnvelope = Date.parse(NOW) + 1_000;
    expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(false);

    authority.recordCiRepairModelCallRefusal("run-1", "deadline-exhausted");

    expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(true);
    // Only the active run's refusals count, and the next admission describes the call that ended
    // the turn instead.
    authority.recordCiRepairModelCallRefusal("run-other", "deadline-exhausted");
    expect(authority.envelopeDurationExhausted("run-other", insideEnvelope)).toBe(false);
    expect(authority.admitModelCall(minted.modelGatewayCapability, Date.parse(NOW))).toMatchObject({
      ok: true,
    });
    expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(false);
  });

  it("replaces a refusal of one kind with the next, so a run names only its last one", () => {
    const authority = runService();
    expect(mint(authority).ok).toBe(true);
    const insideEnvelope = Date.parse(NOW) + 1_000;

    authority.recordCiRepairModelCallRefusal("run-1", "deadline-exhausted");
    expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(true);

    authority.recordCiRepairModelCallRefusal("run-1", "authority-denied");
    expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(false);
  });

  // Every closed reason but the runtime limit, as a record that the compiler keeps complete: a reason
  // added to the budget's vocabulary must be classified here before this file compiles.
  const REASONS_NAMING_NO_LIMIT: Record<
    Exclude<CiRepairBudgetBlockReason, "deadline-exhausted">,
    true
  > = {
    "authority-denied": true,
    "invalid-binding": true,
    "invalid-input": true,
    "stale-revision": true,
    "clock-drift": true,
    "tool-budget-exhausted": true,
    "attempt-budget-exhausted": true,
    "storage-capacity": true,
    "attempt-active": true,
    "attempt-replayed": true,
    "attempt-missing": true,
    "recovery-required": true,
    "storage-unavailable": true,
  };

  it.each(Object.keys(REASONS_NAMING_NO_LIMIT))(
    "names no limit for a CI-repair refusal for %s, and clears an earlier time-limit refusal",
    (reason) => {
      const authority = runService();
      expect(mint(authority).ok).toBe(true);
      const insideEnvelope = Date.parse(NOW) + 1_000;
      authority.recordCiRepairModelCallRefusal("run-1", "deadline-exhausted");
      expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(true);

      authority.recordCiRepairModelCallRefusal("run-1", reason as CiRepairBudgetBlockReason);

      expect(authority.envelopeDurationExhausted("run-1", insideEnvelope)).toBe(false);
    },
  );

  // F9 (#3873): run `run-272120967981827964065820685403290179367` reached its 30-minute envelope with
  // a model call in flight and settled `runtime-failed`, an internal error. The authority answers
  // whether a run's envelope ran out of time: `maxRuntimeMs` after minting or its `expiresAt`,
  // whichever comes first — and keeps answering after the end, when the failed turn settles.
  it("reports an envelope that ran out of time from its earlier bound", () => {
    const authority = runService();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    // The context's budget allows 60 s from minting at NOW; its expiry is an hour later.
    const budgetEnd = Date.parse("2026-07-11T12:01:00.000Z");
    expect(authority.envelopeDurationExhausted("run-1", budgetEnd - 1)).toBe(false);
    expect(authority.envelopeDurationExhausted("run-1", budgetEnd)).toBe(true);
    expect(authority.envelopeDurationExhausted("run-1", budgetEnd + 3_600_000)).toBe(true);
    expect(authority.envelopeDurationExhausted("run-other", budgetEnd)).toBe(false);
    expect(authority.envelopeDurationExhausted("run-1", Number.NaN)).toBe(false);

    const early = runService();
    const trusted = { ...context(), expiresAt: "2026-07-11T12:00:30.000Z" };
    const confirmation = early.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    expect(early.mintStart(intent, trusted, confirmation, NOW)).toMatchObject({ ok: true });
    expect(early.envelopeDurationExhausted("run-1", Date.parse("2026-07-11T12:00:29.999Z"))).toBe(
      false,
    );
    expect(early.envelopeDurationExhausted("run-1", Date.parse("2026-07-11T12:00:30.000Z"))).toBe(
      true,
    );
  });

  it("reports no envelope end for a run no envelope was minted for", () => {
    expect(runService().envelopeDurationExhausted("run-1", Date.parse(NOW) + 1e9)).toBe(false);
  });

  it("revalidates expiry and permits only idempotent or monotonically narrower resume", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");

    expect(authority.pause("run-1", NOW)).toEqual({ ok: true, effectiveMode: "supervised-coding" });
    expect(authority.pause("run-1", NOW)).toEqual({ ok: true, effectiveMode: "supervised-coding" });
    expect(authority.resume("run-1", "governed-assist", NOW)).toEqual({
      ok: true,
      effectiveMode: "governed-assist",
    });
    expect(authority.resume("run-1", "governed-assist", NOW)).toEqual({
      ok: true,
      effectiveMode: "governed-assist",
    });
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(authority.resume("run-1", "supervised-coding", NOW)).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });
    // The envelope's end, moved by the pause's upper bound of a day.
    expect(authority.resume("run-1", "governed-assist", "2026-07-12T13:00:00.000Z")).toEqual({
      ok: false,
      reason: "authority-expired",
    });
  });

  it.each([
    ["github-origin", "9".repeat(64)],
    ["foreign-origin", undefined],
    ["local", undefined],
  ] as const)("binds Git-delivery authority of a %s run to its repository", (kind, expected) => {
    const authority = service();
    const repositoryIdentity = { kind, digest: "9".repeat(64) };
    const trusted = { ...context(), repositoryIdentity };
    const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    const minted = authority.mintStart(intent, trusted, confirmation, NOW);
    if (!minted.ok) throw new Error("expected mint");
    const { runId } = minted.authorityRef;
    expect(authority.transition(runId, "ready", NOW)).toBe(true);
    expect(authority.transition(runId, "running", NOW)).toBe(true);
    const bound = authority.gitDeliveryAuthorityPort().current(NOW);
    expect(bound).toBeDefined();
    expect(bound?.repositoryDigest).toBe(expected);
  });

  it("projects the narrowed resume mode to Git-delivery authority", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");

    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(authority.resume("run-1", "governed-assist", NOW)).toEqual({
      ok: true,
      effectiveMode: "governed-assist",
    });

    expect(authority.gitDeliveryAuthorityPort().current(NOW)).toMatchObject({
      projectId: ROOT,
      workspaceRoot: ROOT,
      authority: { effectiveMode: "governed-assist" },
    });
  });

  it("narrows every retained authority field when a Full access run resumes in Ask for approval", () => {
    const authority = service();
    const fullContext: CodingRuntimeTrustedContext = {
      ...context(),
      actionClasses: [
        "workspace-read",
        "workspace-write",
        "command-execution",
        "verification",
        "delivery-substrate",
        "connector-access",
        "network-egress",
      ],
      connectorScopes: [
        "source-control.read",
        "source-control.write",
        "issue-tracker.read",
        "issue-tracker.write",
        "issue-tracker.admin",
      ],
      commandPolicy: {
        mode: "governed",
        allow: [],
        deny: [],
        maxCommandTimeoutMs: 60_000,
        requirePerCommandApproval: false,
      },
      networkPolicy: {
        mode: "connector-scoped-egress",
        allowLoopback: false,
        connectorScopes: [
          "source-control.read",
          "source-control.write",
          "issue-tracker.read",
          "issue-tracker.write",
          "issue-tracker.admin",
        ],
      },
    };
    const fullIntent = { ...intent, requestedMode: "autonomous-delivery" as const };
    const confirmation = authority.confirmStart(
      fullIntent,
      fullContext.taskId,
      fullContext.operatorId,
      NOW,
    );
    const minted = authority.mintStart(fullIntent, fullContext, confirmation, NOW);
    if (!minted.ok) throw new Error("expected mint");
    authority.transition(minted.authorityRef.runId, "ready", NOW);
    authority.transition(minted.authorityRef.runId, "running", NOW);
    expect(authority.pause("run-1", NOW)).toMatchObject({ ok: true });
    expect(authority.resume("run-1", "governed-assist", NOW)).toMatchObject({ ok: true });

    const live = facts({
      actionClasses: fullContext.actionClasses,
      connectorScopes: fullContext.connectorScopes,
      commandPolicyDigest: codingRuntimeFactDigest(fullContext.commandPolicy),
      networkPolicyDigest: codingRuntimeFactDigest(fullContext.networkPolicy),
    });
    const resolution = resolve(authority, minted.authorityRef, live);
    if (!resolution.ok) throw new Error("expected narrowed resolution");
    // ADR-0138 D2: Ask for approval's workspace-contained/internet effects are approval-required,
    // never denied outright, so a narrowed authority retains "command-execution" (gated by
    // commandPolicy.requirePerCommandApproval, not stripped) and the authority-level connector
    // scopes an approved request would need. The network policy itself stays deny-all with no
    // scopes: the envelope contract forbids scopes on a deny-all policy, and an approved
    // connector-scoped request is redeemed through its approval proof, not through the policy.
    expect(resolution.envelope.authority).toMatchObject({
      effectiveMode: "governed-assist",
      actionClasses: [
        "workspace-read",
        "workspace-write",
        "command-execution",
        "verification",
        "delivery-substrate",
        "connector-access",
      ],
      connectorScopes: [
        "source-control.read",
        "source-control.write",
        "issue-tracker.read",
        "issue-tracker.write",
        "issue-tracker.admin",
      ],
      commandPolicy: { mode: "governed", requirePerCommandApproval: true },
      networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    });
    expect(authority.gitDeliveryAuthorityPort().current(NOW)?.authority).toMatchObject({
      effectiveMode: "governed-assist",
      actionClasses: [
        "workspace-read",
        "workspace-write",
        "command-execution",
        "verification",
        "delivery-substrate",
        "connector-access",
      ],
      connectorScopes: [
        "source-control.read",
        "source-control.write",
        "issue-tracker.read",
        "issue-tracker.write",
        "issue-tracker.admin",
      ],
      commandPolicy: { mode: "governed", requirePerCommandApproval: true },
      networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    });
  });

  it("fails pause closed when retained authority is expired or revoked", () => {
    const expired = service();
    expect(mint(expired)).toMatchObject({ ok: true });
    expect(expired.pause("run-1", context().expiresAt)).toEqual({
      ok: false,
      reason: "authority-expired",
    });

    const registry = new EditorAgentAuthorityRegistry();
    const revoked = new CodingRuntimeAuthorityService(
      registry,
      () => "run-1",
      () => "nonce-1",
    );
    const minted = mint(revoked);
    if (!minted.ok) throw new Error("expected mint");
    registry.revoke(minted.authorityRef);
    expect(revoked.pause("run-1", NOW)).toEqual({ ok: false, reason: "revoked" });
  });

  it("uses a one-use confirmation to mint retained server authority", () => {
    const authority = service();
    const trusted = context();
    const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    const minted = authority.mintStart(intent, trusted, confirmation, NOW);
    expect(minted).toMatchObject({ ok: true, authorityRef: { runId: "run-1" } });
    expect(authority.mintStart(intent, trusted, confirmation, NOW)).toEqual({
      ok: false,
      reason: "active-run-conflict",
    });
    if (!minted.ok) throw new Error("expected mint");
    authority.transition(minted.authorityRef.runId, "ready", NOW);
    authority.transition(minted.authorityRef.runId, "running", NOW);
    expect(resolve(authority, minted.authorityRef)).toMatchObject({
      ok: true,
      envelope: {
        authority: { localUser: projectRuntimeAuthorityValue("operator", "operator-1") },
      },
    });
    expect(resolve(authority, minted.authorityRef, facts(), "delegation-2")).toMatchObject({
      ok: true,
    });
    expect(
      JSON.stringify(resolve(authority, minted.authorityRef, facts(), "delegation-3")),
    ).not.toContain(intent.taskIntent);
  });

  it("mints a private capability bound to the exact authority without exposing it in public state", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore();
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");

    expect(
      capabilities.resolve({
        capability: minted.toolFacadeCapability,
        ...capabilityBinding(minted.authorityRef),
        nowMs: Date.parse(NOW),
      }),
    ).toMatchObject({ ok: true });
    const delegated = resolve(authority, minted.authorityRef, facts(), "private-capability");
    expect(minted.treeBindingId).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify({ state: authority.state(), delegated })).not.toContain(
      minted.toolFacadeCapability,
    );
    expect(JSON.stringify({ state: authority.state(), delegated })).not.toContain(
      minted.treeBindingId,
    );
  });

  // Relocated for epic #3384 correction 8 (the execution binding never carries `issueBinding` —
  // only the run's public snapshot does). The invariant this pin encodes is unchanged and must
  // stay exactly as strict: a run minted while bound to one issue must reject a delegation that
  // reports a different bound issue as `task-drift`. What moved is the comparison's data shape:
  // the registry now compares the content-free `issueBindingDigest` fingerprint retained at mint
  // time (`AuthorityRecord.runtimeIssueBindingDigest`) against the live fingerprint, never the
  // binding object itself — so this pin is strengthened, not relaxed, with an explicit assertion
  // that the retained envelope's binding carries no `issueBinding` at all.
  it("binds admitted issue identity at mint time and rejects rebinding on delegation (epic #3384 correction 8)", () => {
    const authority = service();
    const issueBinding = {
      schemaVersion: "1" as const,
      repositoryId: "repo_123",
      remoteDigest: DIGEST,
      issueNumber: 42,
      issueIdDigest: "b".repeat(64),
      defaultBaseRef: "dev",
      contentRevisionDigest: "c".repeat(64),
      bindingDigest: "d".repeat(64),
    };
    const trusted = { ...context(), issueBinding };
    const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    const minted = authority.mintStart(intent, trusted, confirmation, NOW);
    if (!minted.ok) throw new Error("expected mint");
    authority.transition(minted.authorityRef.runId, "ready", NOW);
    authority.transition(minted.authorityRef.runId, "running", NOW);
    const admitted = resolve(
      authority,
      minted.authorityRef,
      facts({ issueBindingDigest: issueBinding.bindingDigest }),
    );
    expect(admitted).toMatchObject({ ok: true });
    expect(JSON.stringify(admitted)).not.toContain("issueBinding");
    expect(
      resolve(
        authority,
        minted.authorityRef,
        facts({ issueBindingDigest: "e".repeat(64) }),
        "changed-issue",
      ),
    ).toMatchObject({
      ok: false,
      reason: "task-drift",
    });
  });

  it("keeps projected authority evidence separate from private runtime model binding", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(NOW) });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const trusted = context();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const projectedProfileId = projectRuntimeAuthorityValue(
      "profile",
      trusted.modelProfile.profileId,
    );

    expect(
      capabilities.resolve({
        capability: minted.modelGatewayCapability,
        ...capabilityBinding(minted.authorityRef),
        audience: "model-gateway",
        nowMs: Date.parse(NOW),
      }),
    ).toMatchObject({
      ok: true,
      binding: { modelProfileId: trusted.modelProfile.profileId },
    });
    expect(
      capabilities.resolve({
        capability: minted.modelGatewayCapability,
        ...capabilityBinding(minted.authorityRef),
        audience: "model-gateway",
        modelProfileId: projectedProfileId,
        nowMs: Date.parse(NOW),
      }),
    ).toEqual({ ok: false, reason: "invalid" });

    const delegated = resolve(authority, minted.authorityRef, facts(), "private-model-binding");
    expect(JSON.stringify(delegated)).not.toContain(trusted.modelProfile.profileId);
  });

  it("mints distinct run-scoped gateway and tool capabilities that cannot cross audiences", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore();
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const privateResult = minted as typeof minted & {
      readonly modelGatewayCapability?: string;
      readonly toolFacadeCapability?: string;
    };

    expect(privateResult.modelGatewayCapability).toMatch(/^[A-Za-z0-9_-]{32,256}$/u);
    expect(privateResult.toolFacadeCapability).toMatch(/^[A-Za-z0-9_-]{32,256}$/u);
    expect(privateResult.modelGatewayCapability).not.toBe(privateResult.toolFacadeCapability);
    expect(
      capabilities.resolve({
        capability: privateResult.modelGatewayCapability,
        ...capabilityBinding(minted.authorityRef),
        audience: "tool-facade",
        nowMs: Date.parse(NOW),
      } as never),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(
      capabilities.resolve({
        capability: privateResult.toolFacadeCapability,
        ...capabilityBinding(minted.authorityRef),
        audience: "model-gateway",
        nowMs: Date.parse(NOW),
      } as never),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(JSON.stringify(authority.state())).not.toContain(privateResult.modelGatewayCapability);
    expect(JSON.stringify(authority.state())).not.toContain(privateResult.toolFacadeCapability);
  });

  it("derives the private capability adapter kind from the trusted Codex runtime source", () => {
    const capabilities = createInMemoryRuntimeCapabilityStore();
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      capabilities,
    );
    const codexIntent = { ...intent, modelSource: "chatgpt-codex-subscription-profile" as const };
    const trusted = {
      ...context(),
      runtimeSource: "codex-cli-adapter" as const,
      modelProfile: {
        ...context().modelProfile,
        source: "chatgpt-codex-subscription-profile" as const,
      },
    };
    const confirmation = authority.confirmStart(
      codexIntent,
      trusted.taskId,
      trusted.operatorId,
      NOW,
    );
    const minted = authority.mintStart(codexIntent, trusted, confirmation, NOW);
    if (!minted.ok) throw new Error("expected mint");

    expect(
      capabilities.resolve({
        capability: minted.toolFacadeCapability,
        ...capabilityBinding(minted.authorityRef),
        adapterKind: "codex-cli-adapter",
        nowMs: Date.parse(NOW),
      }),
    ).toMatchObject({ ok: true });
  });

  it("rejects replay of a delegation identity while retaining the run envelope", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    expect(resolve(authority, minted.authorityRef)).toMatchObject({ ok: true });
    expect(resolve(authority, minted.authorityRef)).toEqual({
      ok: false,
      reason: "authority-replayed",
    });
  });

  // Run 12 (2026-09-10): a verification refused while its sibling paused the run surfaced only as
  // `verification-authority-revoked`; the authority's own refusal left no line. Every refusal now
  // names its condition, so a paused run reads as exactly that in a customer's log.
  it("records why a tool-path recheck is refused, naming the state the run was actually in", () => {
    const activity: ServerLogEvent[] = [];
    const authority = mintFailureService(activity);
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const recheck = {
      capability: minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar" as const,
      liveFacts: facts(),
      workspaceRoot: ROOT,
      deploymentCeiling: "autonomous-delivery" as const,
      nowIso: NOW,
    };
    expect(authority.pause(minted.authorityRef.runId, NOW)).toMatchObject({ ok: true });
    expect(authority.revalidateCapabilityForMutation(recheck)).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });
    const revalidationRefusals = activity.filter(
      (event) => event.op === "coding-runtime.authority.revalidation-refused",
    );
    expect(revalidationRefusals).toEqual([
      expect.objectContaining({
        level: "warn",
        errorKind: "authority-denied",
        correlationId: minted.authorityRef.runId,
        extra: {
          completeness: "complete",
          loss: "none",
          condition: "state-not-admissible",
          runtimeState: "paused",
          admissibleStates: ["running"],
        },
      }),
    ]);
    const [refusedRevalidation] = revalidationRefusals;
    if (refusedRevalidation === undefined) {
      throw new Error("expected authority.revalidation-refused line");
    }
    expect(
      expectActivityLogProof(
        "coding-runtime.authority.revalidation-refused.emitted-line",
        formatActivityLogProofLine(refusedRevalidation),
      ),
    ).toMatchObject({ condition: "state-not-admissible", runtimeState: "paused" });
    // The operator-admission variant admits the paused run and therefore writes nothing.
    expect(authority.revalidateCapabilityForOperatorAdmission(recheck)).toMatchObject({ ok: true });
    expect(
      activity.filter((event) => event.op === "coding-runtime.authority.revalidation-refused"),
    ).toHaveLength(1);
  });

  it("admits operator operations on a paused run while the tool path stays running-only", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const recheck = {
      capability: minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar" as const,
      liveFacts: facts(),
      workspaceRoot: ROOT,
      deploymentCeiling: "autonomous-delivery" as const,
      nowIso: NOW,
    };
    expect(authority.pause(minted.authorityRef.runId, NOW)).toMatchObject({ ok: true });
    // Sticky pause holds the RUNTIME: a paused run must never execute a child tool mutation.
    expect(authority.revalidateCapabilityForMutation(recheck)).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });
    // The operator's own admissions (follow-up dispatch, abort, question answers) keep their
    // authority while paused — the coordinator deliberately admits a follow-up task turn there,
    // and holding it to running-only silently 403'd every paused follow-up (post-#2644 stall).
    expect(authority.revalidateCapabilityForOperatorAdmission(recheck)).toMatchObject({
      ok: true,
    });
  });

  it("#3417: answers whether one more delegation fits without reserving budget or replay identity", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const probe = {
      capability: minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar" as const,
      liveFacts: facts(),
      usage: { toolCalls: 1, patchBytes: 0 },
      workspaceRoot: ROOT,
      deploymentCeiling: "autonomous-delivery" as const,
      nowIso: NOW,
    };

    expect(authority.delegationFits(probe)).toBe(true);
    expect(authority.delegationFits(probe)).toBe(true);
    // The probe took no replay identity: the delegation it described is still admitted once.
    expect(
      authority.resolveCapabilityForDelegation({
        ...probe,
        delegationId: "probe-action-1",
        idempotencyKey: "probe-key-1",
      }),
    ).toMatchObject({ ok: true });
    // The exact boundary: nine calls on top of the one just charged still fit the ten.
    expect(
      authority.delegationFits({
        ...probe,
        usage: { toolCalls: 9, patchBytes: 0 },
      }),
    ).toBe(true);
    // Ten tool calls on top of the one just charged exceed the envelope's ten.
    expect(
      authority.delegationFits({
        ...probe,
        usage: { toolCalls: 10, patchBytes: 0 },
      }),
    ).toBe(false);
    expect(
      authority.delegationFits({
        ...probe,
        capability: "forged-capability-material-that-is-invalid",
      }),
    ).toBe(false);
    expect(authority.delegationFits({ ...probe, capability: "" })).toBe(false);
    expect(authority.pause(minted.authorityRef.runId, NOW)).toMatchObject({ ok: true });
    expect(authority.delegationFits(probe)).toBe(false);
  });

  // #4491: a refused delegation that names the exhausted budget is the one fact a run's settlement
  // reads to say the budget was used up before a check could run.
  it("remembers that the run's tool-call budget refused a delegation, and only for that run", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const input = {
      capability: minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar" as const,
      liveFacts: facts(),
      delegationId: "budget-action-1",
      idempotencyKey: "budget-key-1",
      usage: { toolCalls: 1, patchBytes: 0 },
      workspaceRoot: ROOT,
      deploymentCeiling: "autonomous-delivery" as const,
      nowIso: NOW,
    };

    expect(authority.toolBudgetExhausted("run-1")).toBe(false);
    expect(authority.resolveCapabilityForDelegation(input)).toMatchObject({ ok: true });
    expect(authority.toolBudgetExhausted("run-1")).toBe(false);
    expect(
      authority.resolveCapabilityForDelegation({
        ...input,
        delegationId: "budget-action-2",
        idempotencyKey: "budget-key-2",
        usage: { toolCalls: 10, patchBytes: 0 },
      }),
    ).toEqual({ ok: false, reason: "authority-budget-exceeded" });
    expect(authority.toolBudgetExhausted("run-1")).toBe(true);
    expect(authority.toolBudgetExhausted("run-other")).toBe(false);
  });

  it("serves another run after one run's tool allowance is exhausted on the shared host", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    try {
      const authorities = new RuntimeRunAuthorities(new EditorAgentAuthorityRegistry());
      const first = bindBudgetRun(authorities, "run-0001");
      const second = bindBudgetRun(authorities, "run-0002");
      const spend = context().budget.maxToolCalls;
      expect(authorities.authenticate(first.capability, "tool-facade")).toMatchObject({
        ok: true,
        binding: { runId: "run-0001" },
      });
      expect(
        first.authority.resolveCapabilityForDelegation(
          budgetDelegation(first.capability, "spend-1", spend),
        ),
      ).toMatchObject({ ok: true });
      expect(
        first.authority.resolveCapabilityForDelegation(
          budgetDelegation(first.capability, "over-budget", 1),
        ),
      ).toEqual({ ok: false, reason: "authority-budget-exceeded" });
      expect(first.authority.toolBudgetExhausted("run-0001")).toBe(true);
      expect(
        second.authority.resolveCapabilityForDelegation(
          budgetDelegation(first.capability, "cross-run", 1),
        ),
      ).toMatchObject({ ok: false });
      expect(authorities.authenticate(second.capability, "tool-facade")).toMatchObject({
        ok: true,
        binding: { runId: "run-0002" },
      });
      expect(
        second.authority.resolveCapabilityForDelegation(
          budgetDelegation(second.capability, "spend-2", spend),
        ),
      ).toMatchObject({ ok: true });
      expect(second.authority.toolBudgetExhausted("run-0002")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("authenticates the server-private capability before live-fact and replay admission", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const input = {
      capability: minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar" as const,
      liveFacts: facts(),
      delegationId: "capability-action-1",
      idempotencyKey: "capability-key-1",
      usage: { toolCalls: 1, patchBytes: 0 },
      workspaceRoot: ROOT,
      deploymentCeiling: "autonomous-delivery" as const,
      nowIso: NOW,
    };

    expect(authority.resolveCapabilityForDelegation(input)).toMatchObject({ ok: true });
    const recheck = {
      capability: input.capability,
      adapterKind: input.adapterKind,
      liveFacts: input.liveFacts,
      workspaceRoot: input.workspaceRoot,
      deploymentCeiling: input.deploymentCeiling,
      nowIso: input.nowIso,
    };
    expect(authority.revalidateCapabilityForMutation(recheck)).toMatchObject({ ok: true });
    expect(authority.revalidateCapabilityForMutation(recheck)).toMatchObject({ ok: true });
    expect(authority.resolveCapabilityForDelegation(input)).toEqual({
      ok: false,
      reason: "authority-replayed",
    });
    expect(
      authority.resolveCapabilityForDelegation({
        ...input,
        capability: "forged-capability-material-that-is-invalid",
        delegationId: "capability-action-2",
        idempotencyKey: "capability-key-2",
      }),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });
    expect(
      authority.resolveCapabilityForDelegation({
        ...input,
        adapterKind: "codex-cli-adapter",
        delegationId: "capability-action-3",
        idempotencyKey: "capability-key-3",
      }),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });
    expect(authority.revokeBeforeTerminate("run-1")).toBe(true);
    expect(authority.revalidateCapabilityForMutation(recheck)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  it.each([
    ["awaiting-approval", ["awaiting-approval"]],
    ["stopping", ["stopping"]],
    ["succeeded", ["succeeded"]],
    ["failed", ["failed"]],
    ["cancelled", ["stopping", "cancelled"]],
    ["taken-over", ["taken-over"]],
    ["recovery-required", ["recovery-required"]],
  ] as const)("denies final mutation revalidation in %s state", (_state, path) => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    for (const target of path) {
      expect(
        authority.transition(
          "run-1",
          target,
          NOW,
          target === "failed" || target === "recovery-required" ? "runtime-failed" : undefined,
        ),
      ).toBe(true);
    }

    expect(
      authority.revalidateCapabilityForMutation({
        capability: minted.toolFacadeCapability,
        adapterKind: "model-gateway-sidecar",
        liveFacts: facts(),
        workspaceRoot: ROOT,
        deploymentCeiling: "autonomous-delivery",
        nowIso: NOW,
      }),
    ).toMatchObject({ ok: false });
  });

  it("rejects reuse of either delegation identity and binds the original usage", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("mint");
    expect(
      resolve(
        authority,
        minted.authorityRef,
        facts(),
        "d-1",
        { toolCalls: 1, patchBytes: 2 },
        "key-1",
      ),
    ).toMatchObject({ ok: true });
    expect(
      resolve(
        authority,
        minted.authorityRef,
        facts(),
        "d-1",
        { toolCalls: 9, patchBytes: 9 },
        "key-2",
      ),
    ).toEqual({ ok: false, reason: "authority-replayed" });
    expect(
      resolve(
        authority,
        minted.authorityRef,
        facts(),
        "d-2",
        { toolCalls: 1, patchBytes: 2 },
        "key-1",
      ),
    ).toEqual({ ok: false, reason: "authority-replayed" });
  });

  it("returns a deterministic concurrent-start conflict", () => {
    const authority = service();
    expect(mint(authority)).toMatchObject({ ok: true });
    expect(mint(authority, { ...intent, requestId: "request-2" })).toEqual({
      ok: false,
      reason: "active-run-conflict",
    });
  });

  it.each([
    ["task-drift", { binding: { ...facts().binding, taskId: "other" } }],
    ["workspace-drift", { binding: { ...facts().binding, workspaceId: "other" } }],
    ["project-drift", { binding: { ...facts().binding, projectDigest: "b".repeat(64) } }],
    ["branch-drift", { binding: { ...facts().binding, branchHeadDigest: "b".repeat(64) } }],
    ["scope-drift", { actionClasses: ["workspace-read"] }],
    ["budget-drift", { budgetDigest: "b".repeat(64) }],
    ["source-drift", { runtimeSource: "codex-cli-adapter" }],
    ["scope-drift", { commandPolicyDigest: "b".repeat(64) }],
    ["scope-drift", { networkPolicyDigest: "b".repeat(64) }],
    ["scope-drift", { gatesDigest: "b".repeat(64) }],
    ["scope-drift", { branchConstraintsDigest: "b".repeat(64) }],
    ["scope-drift", { modelProfileDigest: "b".repeat(64) }],
  ] as const)("rejects %s", (reason, override) => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    expect(resolve(authority, minted.authorityRef, facts(override))).toEqual({ ok: false, reason });
  });

  it.each([
    { requestId: "swapped" },
    { taskIntent: "swapped" },
    { requestedMode: "governed-assist" as const },
    { modelSource: "chatgpt-codex-subscription-profile" as const },
  ])("rejects a start-intent swap: $requestId$taskIntent$requestedMode$modelSource", (swap) => {
    const authority = service();
    const confirmation = authority.confirmStart(
      intent,
      context().taskId,
      context().operatorId,
      NOW,
    );
    expect(authority.mintStart({ ...intent, ...swap }, context(), confirmation, NOW)).toMatchObject(
      { ok: false },
    );
  });

  it("rejects confirmation consumption by another authenticated operator", () => {
    const authority = service();
    const trusted = context();
    const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    expect(
      authority.mintStart(intent, { ...trusted, operatorId: "operator-2" }, confirmation, NOW),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });
  });

  it("reserves all delegation budgets once per id", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("mint");
    const usage = { toolCalls: 10, patchBytes: 65_536 };
    expect(validateCodingWorkbenchRuntimeAuthorityFacts(facts())).toMatchObject({ ok: true });
    expect(resolve(authority, minted.authorityRef, facts(), "budgeted", usage)).toMatchObject({
      ok: true,
    });
    expect(resolve(authority, minted.authorityRef, facts(), "budgeted", usage)).toEqual({
      ok: false,
      reason: "authority-replayed",
    });
    expect(
      resolve(authority, minted.authorityRef, facts(), "fresh", {
        toolCalls: 1,
        patchBytes: 0,
      }),
    ).toEqual({ ok: false, reason: "authority-budget-exceeded" });
  });

  it("owns legal lifecycle transitions and rejects illegal or wrong-run transitions", async () => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("mint");
    expect(authority.state()).toMatchObject({ state: "starting", runId: "run-1", revision: 1 });
    expect(authority.transition("run-1", "running", NOW)).toBe(false);
    expect(authority.transition("other", "ready", NOW)).toBe(false);
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.transition("run-1", "succeeded", NOW)).toBe(true);
    expect(authority.transition("run-1", "idle", NOW)).toBe(false);
    expect(
      authority.confirmReaped("run-1", await reapReceipt("run-1", treeBinding(authority)), NOW),
    ).toBe(true);
    expect(authority.transition(undefined, "recovery-required", NOW, "recovery-required")).toBe(
      true,
    );
    expect(validateCodingWorkbenchRuntimeState(authority.state())).toMatchObject({ ok: true });
  });

  // KEIKO-0618: the shared `starting` -> `cancelled` contract edge is genuinely reachable through
  // REAP_SETTLEMENT_TRANSITIONS, via confirmReaped, when a Codex/OpenCode sidecar fails its startup
  // handshake before productionCodingRuntimePorts.ts ever advances authority state past `starting`.
  // Pinned so a future edit does not remove this edge on the mistaken belief that it is dead code.
  it("settles a starting run's reap through the starting->cancelled edge (KEIKO-0618)", async () => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("mint");
    expect(authority.state()).toMatchObject({ state: "starting", runId: "run-1" });
    expect(authority.revokeBeforeTerminate("run-1")).toBe(true);
    expect(authority.state()).toMatchObject({ state: "starting", runId: "run-1" });
    const receipt = await reapReceipt("run-1", treeBinding(authority));
    expect(authority.confirmReaped("run-1", receipt, NOW)).toBe(true);
    expect(authority.state()).toMatchObject({ state: "idle", runId: undefined });
  });

  it("rejects an invalid transition candidate atomically", () => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("mint");
    const before = authority.state();
    expect(authority.transition("run-1", "ready", "2026-02-30T12:00:00.000Z")).toBe(false);
    expect(authority.state()).toEqual(before);
  });

  it("keeps recovery-required fail-closed until orchestration supplies reap proof", () => {
    const authority = service();
    expect(authority.transition(undefined, "recovery-required", NOW, "recovery-required")).toBe(
      true,
    );
    expect(authority.transition(undefined, "idle", NOW)).toBe(false);
    expect(authority.state()).toMatchObject({ state: "recovery-required" });
  });

  it.each(LEGAL_TRANSITION_PAIRS)(
    "emits a valid state for legal transition %s -> %s",
    async (from, to) => {
      const { authority, runId } = serviceInState(from);
      if (from === "idle" && to === "starting") {
        expect(mint(authority, intent, false)).toMatchObject({ ok: true });
      } else {
        const failure =
          to === "failed"
            ? "runtime-failed"
            : to === "recovery-required"
              ? "recovery-required"
              : undefined;
        const transitioned = authority.transition(runId, to, NOW, failure);
        if (to === "idle" && runId !== undefined) {
          expect(transitioned).toBe(false);
          expect(
            authority.confirmReaped(runId, await reapReceipt(runId, treeBinding(authority)), NOW),
          ).toBe(true);
        } else {
          expect(transitioned).toBe(true);
        }
      }
      expect(validateCodingWorkbenchRuntimeState(authority.state())).toMatchObject({ ok: true });
    },
  );

  it.each([
    ["starting", []],
    ["ready", ["ready"]],
    ["running", ["ready", "running"]],
    ["awaiting-approval", ["ready", "running", "awaiting-approval"]],
    ["stopping", ["ready", "stopping"]],
    ["succeeded", ["ready", "running", "succeeded"]],
    ["failed", ["failed"]],
    ["cancelled", ["cancelled"]],
    ["taken-over", ["taken-over"]],
    ["recovery-required", ["recovery-required"]],
    ["idle", ["cancelled", "idle"]],
  ] as const)("permits productive delegation only in %s state", async (state, path) => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("mint");
    for (const target of path) {
      const runId = authority.state().runId;
      const transitioned = authority.transition(
        runId,
        target,
        NOW,
        target === "failed" || target === "recovery-required" ? "runtime-failed" : undefined,
      );
      if (target === "idle" && runId !== undefined) {
        expect(transitioned).toBe(false);
        expect(
          authority.confirmReaped(runId, await reapReceipt(runId, treeBinding(authority)), NOW),
        ).toBe(true);
      } else {
        expect(transitioned).toBe(true);
      }
      expect(validateCodingWorkbenchRuntimeState(authority.state())).toMatchObject({ ok: true });
    }
    expect(validateCodingWorkbenchRuntimeState(authority.state())).toMatchObject({ ok: true });
    const result = resolve(authority, minted.authorityRef);
    expect(result.ok).toBe(state === "running");
  });

  it("accepts only a separate root-only receipt for the exact revoked plain tree", async () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const runId = minted.authorityRef.runId;
    const valid = await shutdownReceipt(runId, treeBinding(authority), true);
    const foreign = await shutdownReceipt(runId, "d".repeat(64), true);
    expect(valid.status).toBe("root-exited");
    if (valid.status !== "root-exited" || foreign.status !== "root-exited")
      throw new Error("expected root exit");
    expect(authority.confirmRootExit(runId, valid.receipt, NOW)).toBe(false);
    expect(authority.revokeBeforeTerminate(runId)).toBe(true);
    expect(resolve(authority, minted.authorityRef)).toEqual({ ok: false, reason: "revoked" });
    expect(authority.confirmReaped(runId, valid.receipt, NOW)).toBe(false);
    expect(authority.confirmRootExit(runId, { ...valid.receipt }, NOW)).toBe(false);
    expect(authority.confirmRootExit(runId, foreign.receipt, NOW)).toBe(false);
    expect(authority.confirmRootExit("other", valid.receipt, NOW)).toBe(false);
    expect(authority.confirmRootExit(runId, valid.receipt, NOW)).toBe(true);
    expect(authority.confirmRootExit(runId, valid.receipt, NOW)).toBe(false);
    expect(authority.state().state).toBe("idle");
    expect(resolve(authority, minted.authorityRef)).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });
  });

  it("revokes stop/takeover authority and releases the active-run slot only after reap proof", async () => {
    let nextRun = 0;
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => `run-${String((nextRun += 1))}`,
      () => "nonce-1",
    );
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    // KEIKO-0737: revoke() was a dead combinator; call its two primitives directly instead.
    authority.revokeBeforeTerminate(minted.authorityRef.runId);
    authority.transition(minted.authorityRef.runId, "taken-over", NOW);
    expect(resolve(authority, minted.authorityRef)).toEqual({
      ok: false,
      reason: "revoked",
    });
    expect(mint(authority, { ...intent, requestId: "request-2" })).toMatchObject({ ok: false });
    expect(authority.transition("run-1", "idle", NOW)).toBe(false);
    const receipt = await reapReceipt("run-1", treeBinding(authority));
    const foreignReceipt = await reapReceipt("run-1", "d".repeat(64));
    expect(authority.confirmReaped("other", receipt, NOW)).toBe(false);
    expect(authority.confirmReaped("run-1", { ...receipt }, NOW)).toBe(false);
    expect(authority.confirmReaped("run-1", foreignReceipt, NOW)).toBe(false);
    expect(authority.confirmReaped("run-1", receipt, NOW)).toBe(true);
    expect(mint(authority, { ...intent, requestId: "request-2" })).toMatchObject({ ok: true });
  });

  it("keeps a failed termination occupied until the exact supervisor reap proof arrives", async () => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    expect(authority.transition("run-1", "ready", NOW)).toBe(true);
    expect(authority.transition("run-1", "running", NOW)).toBe(true);
    expect(authority.revokeBeforeTerminate("run-1")).toBe(true);
    expect(authority.markRecoveryRequired("run-1", NOW)).toBe(true);
    expect(authority.transition("run-1", "idle", NOW)).toBe(false);
    const receipt = await reapReceipt("run-1", treeBinding(authority));
    expect(authority.confirmReaped("other", receipt, NOW)).toBe(false);
    expect(authority.confirmReaped("run-1", receipt, NOW)).toBe(true);
    expect(authority.state()).toMatchObject({ state: "idle", runId: undefined });
  });

  it("revokes authority, run capabilities, and run approvals before terminal lifecycle confirmation", () => {
    const approvals = createInMemorySupervisedCodingApprovalStore();
    const capabilities = createInMemoryRuntimeCapabilityStore({ nowMs: () => 1 });
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      approvals,
      capabilities,
    );
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const capability = capabilities.issue({
      runId: minted.authorityRef.runId,
      workspaceRootDigest: createHash("sha256").update(ROOT).digest("hex"),
      envelopeDigest: minted.authorityRef.envelopeDigest,
      adapterKind: "model-gateway-sidecar",
      audience: "tool-facade",
      expiresAtMs: Date.parse(context().expiresAt),
    });
    if (!capability.ok) throw new Error("expected capability");
    const approvalBinding = {
      grantScope: "once" as const,
      runId: minted.authorityRef.runId,
      requestId: "action-1",
      actionKind: "system-mutation" as const,
      scopeDigest: "a".repeat(64),
      connectorScopes: [],
    };
    const approval = approvals.issue({
      binding: approvalBinding,
      approvedByUserId: "operator-1",
      nowMs: 1,
    });

    expect(authority.revokeBeforeTerminate(minted.authorityRef.runId)).toBe(true);
    expect(authority.state().state).toBe("running");
    expect(resolve(authority, minted.authorityRef)).toEqual({ ok: false, reason: "revoked" });
    expect(
      capabilities.resolve({
        capability: capability.capability,
        ...capabilityBinding(minted.authorityRef),
        nowMs: 1,
      }),
    ).toEqual({ ok: false, reason: "revoked" });
    expect(
      approvals.consume({ approval: approval.approval, binding: approvalBinding, nowMs: 2 }),
    ).toBeUndefined();
  });
});

function capabilityBinding(reference: {
  readonly runId: string;
  readonly envelopeDigest: string;
}): RuntimeCapabilityBinding {
  return {
    runId: reference.runId,
    workspaceRootDigest: createHash("sha256").update(ROOT).digest("hex"),
    envelopeDigest: reference.envelopeDigest,
    adapterKind: "model-gateway-sidecar" as const,
    modelProfileId: context().modelProfile.profileId,
    audience: "tool-facade",
    expiresAtMs: Date.parse(context().expiresAt),
  };
}

describe("CodingRuntimeAuthorityService fail-closed mint and release guards", () => {
  it("refuses a confirmed mint while a run is active", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("mint");
    expect(authority.mintConfirmedStartForRun("run-2", intent, context(), DIGEST, NOW)).toEqual({
      ok: false,
      reason: "active-run-conflict",
    });
  });

  it("refuses a confirmed mint for a mismatched model source or malformed approval digest", () => {
    expect(
      authority.mintConfirmedStartForRun(
        "run-1",
        { ...intent, modelSource: "chatgpt-codex-subscription-profile" },
        context(),
        DIGEST,
        NOW,
      ),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });
    expect(
      authority.mintConfirmedStartForRun("run-1", intent, context(), "not-a-digest", NOW),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });
    expect(authority.state().state).toBe("idle");
  });

  it("records the closed stage and reason for every start-mint refusal", () => {
    const events: ServerLogEvent[] = [];
    const sourceMismatch = mintFailureService(events);
    const sourceConfirmation = sourceMismatch.confirmStart(
      intent,
      context().taskId,
      context().operatorId,
      NOW,
    );
    expect(
      sourceMismatch.mintStartForRun(
        "run-source",
        { ...intent, modelSource: "chatgpt-codex-subscription-profile" },
        context(),
        sourceConfirmation,
        NOW,
      ),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });

    const confirmationRefused = mintFailureService(events);
    const rejectedConfirmation = confirmationRefused.confirmStart(
      intent,
      context().taskId,
      context().operatorId,
      NOW,
    );
    expect(
      confirmationRefused.mintStartForRun(
        "run-confirmation",
        intent,
        context(),
        { ...rejectedConfirmation, taskId: "different-task" },
        NOW,
      ),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });

    const mismatched = mintFailureService(events);
    expect(
      mismatched.mintConfirmedStartForRun(
        "run-model",
        { ...intent, modelSource: "chatgpt-codex-subscription-profile" },
        context(),
        DIGEST,
        NOW,
      ),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });

    const malformedDigest = mintFailureService(events);
    expect(
      malformedDigest.mintConfirmedStartForRun(
        "run-digest",
        intent,
        context(),
        "not-a-digest",
        NOW,
      ),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });

    const invalidEnvelope = mintFailureService(events);
    expect(
      invalidEnvelope.mintConfirmedStartForRun(
        "run-envelope",
        intent,
        { ...context(), projectDigest: "not-a-digest" },
        DIGEST,
        NOW,
      ),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });

    const refusingRegistry = new EditorAgentAuthorityRegistry();
    vi.spyOn(refusingRegistry, "registerRuntime").mockReturnValue({
      ok: false,
      reason: "invalid",
    });
    const registration = mintFailureService(events, refusingRegistry);
    expect(
      registration.mintConfirmedStartForRun("run-0001", intent, context(), DIGEST, NOW),
    ).toEqual({
      ok: false,
      reason: "authority-resolution-failed",
    });

    const capabilityIssuance = mintFailureService(
      events,
      new EditorAgentAuthorityRegistry(),
      createInMemoryRuntimeCapabilityStore({
        maxRecords: 1,
        nowMs: () => Date.parse(NOW),
      }),
    );
    expect(
      capabilityIssuance.mintConfirmedStartForRun("run-0001", intent, context(), DIGEST, NOW),
    ).toEqual({ ok: false, reason: "authority-resolution-failed" });

    expect(
      events.map((event) => ({
        op: event.op,
        correlationId: event.correlationId,
        stage: event.extra?.stage,
        reason: event.extra?.reason,
        errorKind: event.errorKind,
      })),
    ).toEqual([
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-source",
        stage: "intent-binding",
        reason: "model-source-mismatch",
        errorKind: "authority-denied",
      },
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-confirmation",
        stage: "confirmation-consumption",
        reason: "confirmation-refused",
        errorKind: "authority-denied",
      },
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-model",
        stage: "intent-binding",
        reason: "model-source-mismatch",
        errorKind: "authority-denied",
      },
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-digest",
        stage: "approval-digest",
        reason: "approval-digest-invalid",
        errorKind: "validation-failed",
      },
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-envelope",
        stage: "envelope-validation",
        reason: "envelope-invalid",
        errorKind: "validation-failed",
      },
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-0001",
        stage: "authority-registration",
        reason: "registration-refused",
        errorKind: "authority-denied",
      },
      {
        op: "coding-runtime.authority.mint-failed",
        correlationId: "run-0001",
        stage: "capability-issuance",
        reason: "capability-issuance-refused",
        errorKind: "authority-denied",
      },
    ]);
    const [firstFailure] = events;
    if (firstFailure === undefined) throw new Error("expected authority.mint-failed line");
    expect(
      expectActivityLogProof(
        "coding-runtime.authority.mint-failed.emitted-line",
        formatActivityLogProofLine(firstFailure),
      ),
    ).toMatchObject({ stage: "intent-binding", reason: "model-source-mismatch" });
  });

  it("rejects a tampered one-use mint confirmation", () => {
    const authority = service();
    const trusted = context();
    const confirmation = authority.confirmStart(intent, trusted.taskId, trusted.operatorId, NOW);
    const tampered = { ...confirmation, taskId: "task-attacker" };
    expect(authority.mintStart(intent, trusted, tampered, NOW).ok).toBe(false);
    // The untampered confirmation stays consumable exactly once afterwards.
    expect(authority.mintStart(intent, trusted, confirmation, NOW).ok).toBe(true);
  });

  it("rejects a capability presented to the wrong audience", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("mint");
    expect(
      authority.authenticateCapability(
        minted.toolFacadeCapability,
        "model-gateway",
        Date.parse(NOW),
      ),
    ).toMatchObject({ ok: false });
    expect(
      authority.authenticateCapability(minted.toolFacadeCapability, "tool-facade", Date.parse(NOW)),
    ).toMatchObject({ ok: true });
  });

  it("refuses both issued local capabilities once the run ends", () => {
    const authority = runService();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("mint");
    const credentials = [
      [minted.modelGatewayCapability, "model-gateway"],
      [minted.toolFacadeCapability, "tool-facade"],
    ] as const;
    for (const [credential, audience] of credentials) {
      expect(authority.authenticateCapability(credential, audience, Date.parse(NOW))).toMatchObject(
        {
          ok: true,
        },
      );
    }
    expect(authority.revokeBeforeTerminate(minted.authorityRef.runId)).toBe(true);
    for (const [credential, audience] of credentials) {
      expect(authority.authenticateCapability(credential, audience, Date.parse(NOW))).toMatchObject(
        {
          ok: false,
        },
      );
    }
  });

  it("abandons only an unlaunched starting run and returns the slot to idle", () => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("mint");
    expect(authority.abandonUnlaunched("run-9", NOW)).toBe(false);
    expect(authority.abandonUnlaunched("run-1", NOW)).toBe(true);
    expect(authority.state()).toMatchObject({ state: "idle" });
    // The slot is released exactly once; a replay cannot double-release it.
    expect(authority.abandonUnlaunched("run-1", NOW)).toBe(false);
    // And the slot is genuinely reusable for a fresh mint.
    expect(mint(authority, intent, false).ok).toBe(true);
  });

  const authority = service();
});

// #3399 (epic #3384 correction 4): the server-minted, bounded description authority that admits
// description generation and the "pull-request" body-only apply outside a running Code task.
describe("CodingRuntimeAuthorityService description authority", () => {
  const SCOPE = {
    remoteDigest: "d".repeat(64),
    pr: { ownerAndRepo: "oscharko-dev/Keiko", prNumber: 3399 },
    snapshotDigest: "e".repeat(64),
  };

  it("mints an effective mode clamped by the deployment ceiling, never the requested mode alone", () => {
    const authority = service();
    const minted = authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "autonomous-delivery",
      deploymentCeiling: "supervised-coding",
      nowIso: NOW,
    });
    expect(minted.effectiveMode).toBe("supervised-coding");
    expect(minted.scope).toEqual(SCOPE);
  });

  it("the port returns the live record for the exact scope and nothing for a different one", () => {
    const authority = service();
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: NOW,
    });
    const port = authority.gitDeliveryDescriptionAuthorityPort();
    expect(port.current(SCOPE, NOW)?.effectiveMode).toBe("governed-assist");
    expect(port.current({ ...SCOPE, snapshotDigest: "f".repeat(64) }, NOW)).toBeUndefined();
  });

  it("expires the record after its TTL", () => {
    const authority = service();
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: NOW,
      ttlMs: 1_000,
    });
    const port = authority.gitDeliveryDescriptionAuthorityPort();
    expect(port.current(SCOPE, "2026-07-11T12:00:00.500Z")).toBeDefined();
    expect(port.current(SCOPE, "2026-07-11T12:00:01.500Z")).toBeUndefined();
  });

  // #3400/#3401 final-audit F1: before `expired()` existed, `current()` alone could not tell
  // `authorizeGitDeliveryModelEgress` whether a record for this exact scope had passed its
  // `expiresAt` or had never been minted at all — both were the SAME `undefined`. This is the
  // failing-before case for the read path: `expired()` must report `true` once the TTL has
  // elapsed, and `false` for a scope that was never minted, even though `current()` returns
  // `undefined` for both.
  it("expired() distinguishes a past record from one that was never minted for this scope", () => {
    const authority = service();
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: NOW,
      ttlMs: 1_000,
    });
    const port = authority.gitDeliveryDescriptionAuthorityPort();
    const laterIso = "2026-07-11T12:00:01.500Z";
    expect(port.current(SCOPE, laterIso)).toBeUndefined();
    expect(port.expired?.(SCOPE, laterIso)).toBe(true);
    const neverMinted = { ...SCOPE, snapshotDigest: "f".repeat(64) };
    expect(port.current(neverMinted, laterIso)).toBeUndefined();
    expect(port.expired?.(neverMinted, laterIso)).toBe(false);
  });

  // Review repair (final-audit F1): `mintGitDeliveryDescriptionAuthority` used to sweep every
  // expired entry out of the map on EVERY mint, for any scope. That meant a wholly unrelated mint
  // for scope B, happening after scope A's record had passed its `expiresAt`, silently erased
  // scope A's record before anyone asked `expired()` about it — collapsing "A had an authority
  // that expired" back into the indistinguishable "A was never minted" case the whole audit item
  // exists to fix. This is the failing-before case for that erasure: `expired(A)` must still
  // report `true` after an intervening, unrelated mint for scope B.
  it("keeps reporting authority-expired for a scope after an unrelated scope is minted", () => {
    const authority = service();
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: NOW,
      ttlMs: 1_000,
    });
    const port = authority.gitDeliveryDescriptionAuthorityPort();
    const laterIso = "2026-07-11T12:00:01.500Z";
    expect(port.expired?.(SCOPE, laterIso)).toBe(true);

    const unrelatedScope = { ...SCOPE, snapshotDigest: "c".repeat(64) };
    authority.mintGitDeliveryDescriptionAuthority({
      scope: unrelatedScope,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: laterIso,
      ttlMs: 1_000,
    });

    expect(port.expired?.(SCOPE, laterIso)).toBe(true);
  });

  it("revokes the record explicitly on a scope change or stale re-check the caller detected", () => {
    const authority = service();
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: NOW,
    });
    authority.revokeGitDeliveryDescriptionAuthority(SCOPE);
    expect(authority.gitDeliveryDescriptionAuthorityPort().current(SCOPE, NOW)).toBeUndefined();
  });

  it("re-minting the same scope replaces the prior grant rather than accumulating records", () => {
    const authority = service();
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      nowIso: NOW,
    });
    authority.mintGitDeliveryDescriptionAuthority({
      scope: SCOPE,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      nowIso: NOW,
    });
    expect(authority.gitDeliveryDescriptionAuthorityPort().current(SCOPE, NOW)?.effectiveMode).toBe(
      "governed-assist",
    );
  });
});

// B3-1 / authority-matrix-1: Ask for approval (governed-assist) must mint an approval-required
// command policy, not a hard "deny" -- ADR-0138 D2's workspace-contained row is approval-required,
// never denied, at every mode. Regression: before the fix, codingRuntimeCommandPolicyForMode
// hardcoded mode:"deny" for governed-assist and codingRuntimeActionClassesForMode excluded
// "command-execution" from its envelope, so no approval proof could ever unlock a command.
describe("codingRuntimeCommandPolicyForMode / codingRuntimeActionClassesForMode", () => {
  it("mints an approval-required, never a hard-denied, command policy for every product mode", () => {
    expect(codingRuntimeCommandPolicyForMode("governed-assist")).toMatchObject({
      mode: "governed",
      requirePerCommandApproval: true,
    });
    expect(codingRuntimeCommandPolicyForMode("supervised-coding")).toMatchObject({
      mode: "governed",
      requirePerCommandApproval: true,
    });
    expect(codingRuntimeCommandPolicyForMode("autonomous-delivery")).toMatchObject({
      mode: "governed",
      requirePerCommandApproval: false,
    });
  });

  it("includes command-execution in governed-assist's action classes so an approved command is not double-denied", () => {
    expect(codingRuntimeActionClassesForMode("governed-assist", undefined)).toContain(
      "command-execution",
    );
    expect(codingRuntimeActionClassesForMode("supervised-coding", undefined)).toContain(
      "command-execution",
    );
    expect(codingRuntimeActionClassesForMode("autonomous-delivery", undefined)).toContain(
      "command-execution",
    );
  });
});

// B3-2 / authority-matrix-2: the authority-level connector scopes follow deliveryScopeGranted at
// every mode (codingRuntimeConnectorScopesForMode), but the envelope contract
// (validateNetworkPolicyConnectorScopesConsistency) forbids scopes on a deny-all network policy.
// A deny-all mint therefore carries none; the policies that admit egress carry the delivery scopes.
describe("Coding connector scope selection", () => {
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "uses the canonical source-control scopes in %s without a Pod-specific grant",
    (mode) => {
      expect(codingRuntimeConnectorScopesForSelection(mode, false, undefined)).toEqual([
        "source-control.read",
        "source-control.write",
      ]);
    },
  );
});

describe("codingRuntimeNetworkPolicyForMode", () => {
  it("carries the delivery connector scopes only on policies that admit egress", () => {
    expect(codingRuntimeNetworkPolicyForMode("governed-assist", undefined).connectorScopes).toEqual(
      [],
    );
    expect(
      codingRuntimeNetworkPolicyForMode("supervised-coding", undefined).connectorScopes,
    ).toEqual([]);
    expect(codingRuntimeNetworkPolicyForMode("governed-assist", true).connectorScopes).toEqual(
      codingRuntimeConnectorScopesForMode("governed-assist"),
    );
    expect(codingRuntimeNetworkPolicyForMode("governed-assist", true).connectorScopes).toEqual([
      "source-control.read",
      "source-control.write",
    ]);
    expect(
      codingRuntimeNetworkPolicyForMode("autonomous-delivery", undefined).connectorScopes,
    ).toEqual(["source-control.read", "source-control.write"]);
  });

  it("still keeps deny-all/governed-egress mode gating unchanged by the scope population", () => {
    expect(codingRuntimeNetworkPolicyForMode("governed-assist", undefined).mode).toBe("deny-all");
    expect(codingRuntimeNetworkPolicyForMode("governed-assist", true).mode).toBe("governed-egress");
    expect(codingRuntimeNetworkPolicyForMode("autonomous-delivery", undefined).mode).toBe(
      "connector-scoped-egress",
    );
  });
});

// B1-3: a run's git-delivery authority is minted before any PR necessarily exists. Once the run's
// PR is published, bindPublishedPullRequest lets the caller that learns of it attach that identity
// so downstream admission (prDescriptionRoutes.ts's admitDescriptionModelEgress) can compare a
// request's PR identity against the run's actual scope instead of admitting any PR in the project.
describe("CodingRuntimeAuthorityService.bindPublishedPullRequest", () => {
  it("binds the pull request identity onto the active run's projected Git-delivery authority", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");

    expect(
      authority.bindPublishedPullRequest(minted.authorityRef.runId, {
        ownerAndRepo: "acme/widgets",
        prNumber: 42,
      }),
    ).toBe(true);
    expect(authority.gitDeliveryAuthorityPort().current(NOW)).toMatchObject({
      pullRequest: { ownerAndRepo: "acme/widgets", prNumber: 42 },
    });
  });

  it("refuses to bind onto a run that is not the currently active one", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");

    expect(
      authority.bindPublishedPullRequest("some-other-run", {
        ownerAndRepo: "acme/widgets",
        prNumber: 42,
      }),
    ).toBe(false);
    expect(authority.gitDeliveryAuthorityPort().current(NOW)).not.toMatchObject({
      pullRequest: { ownerAndRepo: "acme/widgets", prNumber: 42 },
    });
  });

  it("refuses to bind when no run is active", () => {
    const authority = service();
    expect(
      authority.bindPublishedPullRequest("run-1", { ownerAndRepo: "acme/widgets", prNumber: 42 }),
    ).toBe(false);
  });
});

// #3907: Keiko's own governed `keiko_git_branch` moves a run onto a task branch. The minted
// envelope stays immutable; the projection Git delivery reads follows the run, against the base the
// run started from, and can be put back if the rest of the move could not be completed.
describe("CodingRuntimeAuthorityService.rebindGitDeliveryBranch", () => {
  function projected(authority: CodingRuntimeAuthorityService): {
    readonly branch: { readonly headRef: string; readonly baseRef: string };
    readonly runId: string;
    readonly envelopeDigest: string;
  } {
    const current = authority.gitDeliveryAuthorityPort().current(NOW);
    if (current === undefined) throw new Error("expected an active Git-delivery authority");
    return current;
  }

  it("moves the projected head branch to the task branch and keeps the base branch", () => {
    const authority = service();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const before = projected(authority);
    const undo = authority.rebindGitDeliveryBranch(minted.authorityRef.runId, {
      headRef: "feature/x",
      baseRef: before.branch.baseRef,
    });
    expect(undo).toBeTypeOf("function");
    const after = projected(authority);
    expect(after.branch).toEqual({
      ...before.branch,
      headRef: "feature/x",
      allowedPrefixes: ["feature/x"],
    });
    expect(after.branch.baseRef).toBe("dev");
    expect(after.runId).toBe(before.runId);
    expect(after.envelopeDigest).toBe(before.envelopeDigest);
    undo?.();
    expect(projected(authority).branch).toEqual(before.branch);
  });

  it("refuses another run, a base that is not the run's own, and no active run at all", () => {
    const authority = service();
    expect(
      authority.rebindGitDeliveryBranch("run-1", { headRef: "feature/x", baseRef: "dev" }),
    ).toBeUndefined();
    const minted = mint(authority);
    if (!minted.ok) throw new Error("expected mint");
    const before = projected(authority).branch;
    expect(
      authority.rebindGitDeliveryBranch("some-other-run", {
        headRef: "feature/x",
        baseRef: "dev",
      }),
    ).toBeUndefined();
    expect(
      authority.rebindGitDeliveryBranch(minted.authorityRef.runId, {
        headRef: "feature/x",
        baseRef: "not-the-base",
      }),
    ).toBeUndefined();
    expect(projected(authority).branch).toEqual(before);
  });
});

describe("accepted pending-spawn authority", () => {
  it("admits only the exact starting capability without admitting a tool mutation", () => {
    const authority = service();
    const minted = mint(authority, intent, false);
    if (!minted.ok) throw new Error("expected mint");
    const recheck = {
      capability: minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar" as const,
      liveFacts: facts(),
      workspaceRoot: ROOT,
      deploymentCeiling: "autonomous-delivery" as const,
      nowIso: NOW,
    };
    expect(authority.revalidateCapabilityForPendingSpawn(recheck)).toMatchObject({ ok: true });
    expect(authority.revalidateCapabilityForMutation(recheck)).toMatchObject({ ok: false });
    expect(authority.revalidateCapabilityForOperatorAdmission(recheck)).toMatchObject({
      ok: false,
    });
    expect(
      authority.revalidateCapabilityForPendingSpawn({
        ...recheck,
        capability: `${minted.toolFacadeCapability}invalid`,
      }),
    ).toMatchObject({ ok: false });
    expect(
      authority.revalidateCapabilityForPendingSpawn({
        ...recheck,
        workspaceRoot: `${ROOT}-foreign`,
      }),
    ).toMatchObject({ ok: false });
    expect(
      authority.revalidateCapabilityForPendingSpawn({
        ...recheck,
        deploymentCeiling: "governed-assist",
      }),
    ).toMatchObject({ ok: false });
    expect(authority.transition(minted.authorityRef.runId, "ready", NOW)).toBe(true);
    expect(authority.revalidateCapabilityForPendingSpawn(recheck)).toMatchObject({ ok: false });
  });

  it.each(["revoked", "expired", "workspace-drift"] as const)(
    "refuses %s before spawn with existing authority evidence",
    (kind) => {
      const activity: ServerLogEvent[] = [];
      const authority = mintFailureService(activity);
      const minted = mint(authority, intent, false);
      if (!minted.ok) throw new Error("expected mint");
      if (kind === "revoked") authority.revokeBeforeTerminate(minted.authorityRef.runId);
      const recheck = {
        capability: minted.toolFacadeCapability,
        adapterKind: "model-gateway-sidecar" as const,
        liveFacts: facts(),
        workspaceRoot: ROOT,
        deploymentCeiling: "autonomous-delivery" as const,
        nowIso: kind === "expired" ? "2026-07-11T13:01:00.000Z" : NOW,
      };
      const drifted =
        kind === "workspace-drift"
          ? {
              ...recheck,
              liveFacts: {
                ...recheck.liveFacts,
                binding: { ...recheck.liveFacts.binding, workspaceId: "foreign-workspace" },
              },
            }
          : recheck;
      expect(authority.revalidateCapabilityForPendingSpawn(drifted)).toMatchObject({ ok: false });
      const refusal = activity.find(
        (event) => event.op === "coding-runtime.authority.revalidation-refused",
      );
      expect(refusal?.extra).toMatchObject({
        runtimeState: "starting",
        admissibleStates: ["starting"],
      });
      expect(
        expectActivityLogProof(
          "coding-runtime.authority.revalidation-refused.emitted-line",
          formatActivityLogProofLine(refusal ?? {}),
        ),
      ).toMatchObject({ runtimeState: "starting" });
    },
  );
});

describe("a pause costs no working time (FU-1214-13.1)", () => {
  const HOUR = 3_600_000;
  const at = (ms: number): string => new Date(Date.parse(NOW) + ms).toISOString();

  function clocked(): {
    readonly authority: CodingRuntimeAuthorityService;
    readonly capability: string;
  } {
    const authority = new CodingRuntimeAuthorityService(
      new EditorAgentAuthorityRegistry(),
      () => "run-1",
      () => "nonce-1",
      undefined,
      createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.now() }),
    );
    const minted = mint(authority);
    if (!minted.ok) throw new Error("mint");
    return { authority, capability: minted.toolFacadeCapability };
  }

  const delegate = (
    authority: CodingRuntimeAuthorityService,
    capability: string,
    id: string,
    nowIso: string,
  ): ReturnType<CodingRuntimeAuthorityService["resolveCapabilityForDelegation"]> =>
    authority.resolveCapabilityForDelegation({ ...budgetDelegation(capability, id, 1), nowIso });

  it("leaves the full rest of the time after a pause of three hours", () => {
    const { authority, capability } = clocked();
    // 45 of the run's 60 seconds are used when it pauses.
    expect(authority.pause("run-1", at(45_000))).toMatchObject({ ok: true });
    expect(authority.resume("run-1", "supervised-coding", at(3 * HOUR + 45_000))).toMatchObject({
      ok: true,
    });
    const resumed = 3 * HOUR + 45_000;
    expect(delegate(authority, capability, "d-1", at(resumed + 14_000)).ok).toBe(true);
    expect(authority.runtimeDeadline("run-1", Date.parse(at(resumed)))).toBe(
      Date.parse(at(3 * HOUR + 60_000)),
    );
    expect(delegate(authority, capability, "d-2", at(resumed + 16_000))).toMatchObject({
      ok: false,
    });
  });

  it("moves the expiry Git delivery checks by the pause", () => {
    const { authority } = clocked();
    const issued = authority.gitDeliveryAuthorityPort().current(at(1_000))?.authority.expiresAt;
    expect(authority.pause("run-1", at(45_000))).toMatchObject({ ok: true });
    expect(authority.resume("run-1", "supervised-coding", at(3 * HOUR + 45_000))).toMatchObject({
      ok: true,
    });
    const resumed = authority.gitDeliveryAuthorityPort().current(at(3 * HOUR + 46_000));
    expect(Date.parse(resumed?.authority.expiresAt ?? "")).toBe(
      Date.parse(issued ?? "") + 3 * HOUR,
    );
  });

  it("ends the authority of a run paused for longer than the upper bound", () => {
    const { authority, capability } = clocked();
    expect(authority.pause("run-1", at(1_000))).toMatchObject({ ok: true });
    expect(authority.resume("run-1", "supervised-coding", at(26 * HOUR))).toMatchObject({
      ok: false,
    });
    expect(authority.admitModelCall(capability, Date.parse(at(26 * HOUR))).ok).toBe(false);
  });

  it("lets no call pass while paused, although the clock stands still", async () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    try {
      const { authority, capability } = clocked();
      expect(authority.pause("run-1", at(1_000))).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      let passed = "held";
      void whilePaused(authority, capability, new AbortController().signal).then((outcome) => {
        passed = outcome;
      });
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(passed).toBe("held");
      expect(delegate(authority, capability, "d-1", at(5 * HOUR))).toMatchObject({ ok: false });
      expect(authority.resume("run-1", "supervised-coding", at(5 * HOUR))).toMatchObject({
        ok: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(passed).toBe("resumed");
    } finally {
      vi.useRealTimers();
    }
  });

  // A restart keeps no authority: the pause of the old process cannot be taken up by the new one.
  it("has nothing to resume after a restart in the middle of a pause", () => {
    const { authority, capability } = clocked();
    expect(authority.pause("run-1", at(1_000))).toMatchObject({ ok: true });
    const restarted = new CodingRuntimeAuthorityService(new EditorAgentAuthorityRegistry());
    expect(restarted.resume("run-1", "supervised-coding", at(2_000))).toMatchObject({ ok: false });
    expect(restarted.admitModelCall(capability, Date.parse(at(2_000))).ok).toBe(false);
    expect(restarted.runtimeDeadline("run-1")).toBeUndefined();
  });
});
