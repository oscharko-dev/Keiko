import type { CodingToolEditOutcome } from "./codingToolFacadePorts.js";
import { projectedWorkspace } from "./runtimeIdentifiers.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

import { describe, expect, it, vi, type Mock } from "vitest";

import type {
  CodingWorkbenchRuntimeAuthorityEnvelope,
  CodingWorkbenchRuntimeAuthorityFacts,
  CodingWorkbenchRuntimeDelegationUsage,
  EditorAgentAction,
} from "@oscharko-dev/keiko-contracts";
import { EDITOR_AGENT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";

import {
  createCodingToolAuthorityPort,
  type CodingToolAuthorityContext,
  createCodingToolAuthorityPreview,
  createRuntimeCodingToolFacade,
} from "./codingToolAuthorityPort.js";
import { createCodingToolReadEditPorts } from "./codingToolReadEditPorts.js";
import type { GovernedNativeFileIO } from "./codingToolReadEditPorts.js";
import { secureWorkspaceTextDigest } from "./secureWorkspaceTextRead.js";
import {
  codingToolApprovalBindingDigest,
  codingToolBranchApprovalTargetId,
  createCodingToolApprovalBridge,
  type ApprovableToolRequest,
} from "./codingToolApprovalBridge.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import type { CodingToolGovernedPorts } from "./codingToolGovernedDelegate.js";
import {
  codingRuntimeActionClassesForMode,
  codingRuntimeCommandPolicyForMode,
  codingRuntimeConnectorScopesForMode,
  codingRuntimeNetworkPolicyForMode,
  type CodingRuntimeAuthorityService,
  type CodingRuntimeCapabilityDelegationInput,
} from "./runtimeAuthorityService.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

const DIGEST = "a".repeat(64);
const liveFacts: CodingWorkbenchRuntimeAuthorityFacts = {
  binding: {
    taskId: "task-1",
    projectId: "project-1",
    projectDigest: DIGEST,
    workspaceId: "workspace-1",
    workspaceRootDigest: DIGEST,
    branchRef: "issue-2251",
    branchHeadDigest: DIGEST,
  },
  actionClasses: ["command-execution"],
  connectorScopes: [],
  runtimeSource: "keiko-sidecar",
  modelSource: "keiko-model-gateway",
  budgetDigest: DIGEST,
  commandPolicyDigest: DIGEST,
  networkPolicyDigest: DIGEST,
  gatesDigest: DIGEST,
  branchConstraintsDigest: DIGEST,
  modelProfileDigest: DIGEST,
};

const fullyAuthorizedEnvelope = {
  authority: {
    effectiveMode: "supervised-coding",
    actionClasses: [
      "workspace-read",
      "workspace-write",
      "command-execution",
      "verification",
      "connector-access",
      "network-egress",
      "delivery-substrate",
    ],
    connectorScopes: [
      "source-control.read",
      "source-control.write",
      "issue-tracker.read",
      "issue-tracker.write",
    ],
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      requirePerCommandApproval: false,
    },
    networkPolicy: {
      mode: "allowlist",
      connectorScopes: [
        "source-control.read",
        "source-control.write",
        "issue-tracker.read",
        "issue-tracker.write",
      ],
    },
  },
} as never;

function restrictedEnvelope(
  overrides: Readonly<Record<string, unknown>>,
): CodingWorkbenchRuntimeAuthorityEnvelope {
  const base = (fullyAuthorizedEnvelope as CodingWorkbenchRuntimeAuthorityEnvelope).authority;
  return {
    authority: { ...base, ...overrides },
  } as unknown as CodingWorkbenchRuntimeAuthorityEnvelope;
}

function governedPorts(
  editorOutcome: "completed" | "failed" = "completed",
): CodingToolGovernedPorts {
  const failed = (): Promise<{ readonly status: "failed" }> =>
    Promise.resolve({ status: "failed" });
  return {
    repositoryRead: { execute: failed },
    repositoryDiscover: { execute: failed },
    repositorySearch: { execute: failed },
    editorChangeset: { execute: () => Promise.resolve({ status: editorOutcome }) },
    commandRunner: { execute: failed },
    verificationRunner: { execute: failed },
    gitAuthority: { execute: failed },
    deliveryAuthority: { execute: failed },
    connectorAuthority: { execute: failed },
    egressAuthority: { execute: failed },
  };
}

function runtimeContext(): {
  readonly adapterKind: "model-gateway-sidecar";
  readonly liveFacts: CodingWorkbenchRuntimeAuthorityFacts;
  readonly workspaceRoot: string;
  readonly deploymentCeiling: "supervised-coding";
  readonly nowIso: string;
  readonly runId: string;
  readonly envelopeDigest: string;
  readonly authorityExpiresAt: string;
} {
  return {
    adapterKind: "model-gateway-sidecar",
    liveFacts,
    workspaceRoot: "/managed/workspace",
    deploymentCeiling: "supervised-coding",
    nowIso: "2026-07-12T09:00:00.000Z",
    runId: "run-authority-a",
    envelopeDigest: DIGEST,
    authorityExpiresAt: "2026-07-12T12:00:00.000Z",
  };
}

function discoveryPort(
  workspaceRoot: string,
): ReturnType<typeof createCodingToolReadEditPorts>["repositoryDiscover"] {
  return createCodingToolReadEditPorts({
    secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
    editorAgentClient: { action: () => Promise.reject(new Error("unused-editor-route")) },
    resolveEditorActionContext: () => {
      throw new Error("unused-edit-context");
    },
    resolveWorkspaceRootAccess: () => ({
      kind: "managed-task",
      canonicalRoot: workspaceRoot,
      repositoryRoot: workspaceRoot,
      fs: nodeWorkspaceFs,
    }),
    resolveRepositoryReadContext: () => ({
      runId: runtimeContext().runId,
      envelopeDigest: runtimeContext().envelopeDigest,
      ...projectedWorkspace(liveFacts.binding),
      expiresAt: runtimeContext().authorityExpiresAt,
    }),
  }).repositoryDiscover;
}

function approvableRequest(
  action: "command" | "verification",
): Extract<ApprovableToolRequest, { readonly action: "command" | "verification" }> {
  const identity = {
    actionId: "action-approved",
    idempotencyKey: "action-approved",
  };
  return action === "command"
    ? { ...identity, action, commandId: "test" }
    : { ...identity, action, verifierId: "test" };
}

async function duplicateResults(
  runtime: ReturnType<typeof createRuntimeCodingToolFacade>,
  body: string,
): Promise<readonly import("./codingToolIpc.js").CodingToolResult[]> {
  const results = [];
  for (let index = 0; index < 1_000; index += 1) {
    results.push(await runtime.execute({ body, capability: "runtime-capability-secret" }));
  }
  return results;
}

describe("CodingToolAuthorityPort", () => {
  it("#3417: admits a skill discovery only under workspace-read", () => {
    const request = {
      action: "skill-discover",
      actionId: "discover-1",
      idempotencyKey: "discover-1",
    } as const;
    for (const [actionClasses, expected] of [
      [["workspace-read"], true],
      [["command-execution"], false],
    ] as const) {
      const envelope = restrictedEnvelope({ actionClasses });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext);
      expect(port.admit("capability", request).ok).toBe(expected);
    }
  });

  it("keeps a binding on the run's expiry when a pause moves it under a call (#4883)", () => {
    const envelope = fullyAuthorizedEnvelope as CodingWorkbenchRuntimeAuthorityEnvelope;
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    let expiresAt: string = runtimeContext().authorityExpiresAt;
    const context = (): CodingToolAuthorityContext => ({
      ...runtimeContext(),
      readAuthorityExpiresAt: (): string => expiresAt,
    });
    const admitted = createCodingToolAuthorityPort(authority, context).admit("capability", {
      action: "skill",
      skillId: "skl_a@1",
      actionId: "skill-1",
      idempotencyKey: "skill-1",
    });
    if (!admitted.ok) throw new Error("expected admission");

    expiresAt = "2099-01-01T00:00:00.000Z";
    expect(admitted.mutationGuard.binding?.expiresAt).toBe(expiresAt);
  });

  it("#3417: answers a delegated read's fit from the authority, and no when it cannot answer", () => {
    const envelope = fullyAuthorizedEnvelope as CodingWorkbenchRuntimeAuthorityEnvelope;
    const delegationFits = vi.fn((_input: unknown) => true);
    const base = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const request = {
      action: "skill",
      skillId: "skl_a@1",
      actionId: "skill-1",
      idempotencyKey: "skill-1",
    } as const;
    const admitted = createCodingToolAuthorityPort(
      { ...base, delegationFits },
      runtimeContext,
    ).admit("capability", request);
    if (!admitted.ok) throw new Error("expected admission");

    expect(admitted.mutationGuard.canChargeDelegatedRead?.()).toBe(true);
    expect(delegationFits).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: "capability",
        usage: { toolCalls: 1, patchBytes: 0 },
      }),
    );
    delegationFits.mockReturnValue(false);
    expect(admitted.mutationGuard.canChargeDelegatedRead?.()).toBe(false);

    const unanswered = createCodingToolAuthorityPort(base, runtimeContext).admit(
      "capability",
      request,
    );
    if (!unanswered.ok) throw new Error("expected admission");
    expect(unanswered.mutationGuard.canChargeDelegatedRead?.()).toBe(false);
  });

  it.each([
    { actionClasses: ["workspace-read"] },
    { connectorScopes: ["source-control.write"] },
    { networkPolicy: { mode: "deny-all", connectorScopes: ["source-control.read"] } },
    { networkPolicy: { mode: "allowlist", connectorScopes: [] } },
  ])("requires the existing source-control network grant for CI metadata %j", (restriction) => {
    const envelope = restrictedEnvelope(restriction);
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const port = createCodingToolAuthorityPort(authority, runtimeContext);
    expect(
      port.admit("capability", {
        action: "git",
        operation: "ci",
        actionId: "ci-1",
        idempotencyKey: "ci-1",
      }).ok,
    ).toBe(false);
    expect(authority.resolveCapabilityForDelegation).not.toHaveBeenCalled();
  });
  // B3-2/authority-matrix-2: codingRuntimeNetworkPolicyForMode now populates
  // networkPolicy.connectorScopes at every mode (not only autonomous-delivery), which is the fix
  // this port relies on for CI to ever be admittable outside autonomous-delivery. That population
  // alone must never be sufficient: CI still requires internetPolicyAllowed (an approval proof, or
  // the mode's own internet effect already being "allowed"), so a mode-derived envelope that now
  // carries the connector scope stays denied at governed-assist without a proof.
  it("still denies CI at governed-assist once the connector scope is present but no internet-policy allowance exists", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "governed-assist",
      networkPolicy: {
        mode: "deny-all",
        connectorScopes: ["source-control.read", "source-control.write"],
      },
    });
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const port = createCodingToolAuthorityPort(authority, runtimeContext);
    expect(
      port.admit("capability", {
        action: "git",
        operation: "ci",
        actionId: "ci-1",
        idempotencyKey: "ci-1",
      }).ok,
    ).toBe(false);
  });
  it("admits CI at autonomous-delivery with the mode-derived connector scope and internet policy", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      networkPolicy: {
        mode: "connector-scoped-egress",
        connectorScopes: ["source-control.read", "source-control.write"],
      },
    });
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const port = createCodingToolAuthorityPort(authority, runtimeContext);
    expect(
      port.admit("capability", {
        action: "git",
        operation: "ci",
        actionId: "ci-1",
        idempotencyKey: "ci-1",
      }).ok,
    ).toBe(true);
  });
  // 3941816393 / authority-matrix-2: CI observation and connector reads are approval-required, not
  // permanently denied, in governed-assist/supervised-coding. A per-run pendingPermission approval
  // (the same review flow command/verification already redeem) makes them admittable there, exactly
  // like the mode-derived envelope already does unconditionally at autonomous-delivery above.
  it("admits CI at governed-assist once a redeemed pendingPermission approval matches the request", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "governed-assist",
      actionClasses: codingRuntimeActionClassesForMode("governed-assist", true),
      connectorScopes: codingRuntimeConnectorScopesForMode("governed-assist"),
      networkPolicy: codingRuntimeNetworkPolicyForMode("governed-assist", true),
    });
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const approvalProofVerifier = createCodingToolApprovalBridge();
    const port = createCodingToolAuthorityPort(authority, runtimeContext, {
      approvalProofVerifier,
    });
    const request = {
      action: "git" as const,
      operation: "ci" as const,
      actionId: "ci-redeemed",
      idempotencyKey: "ci-redeemed",
    };

    // Red (pre-fix behavior): denied even though the envelope already carries the connector scope
    // and network egress -- verifyApprovalProof could not redeem anything for "git ci".
    expect(port.admit("capability", request).ok).toBe(false);

    expect(
      approvalProofVerifier.observePermission({
        runId: "run-authority-a",
        requestId: "permission-ci-redeemed",
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: "ci",
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest("run-authority-a", request),
        },
        expiresAt: "2026-07-12T09:05:00.000Z",
        nowMs: Date.parse("2026-07-12T09:00:00.000Z"),
      }),
    ).toBe(true);
    expect(
      approvalProofVerifier.activatePermission({
        runId: "run-authority-a",
        requestId: "permission-ci-redeemed",
        approvalAuthorityDigest: "c".repeat(64),
        expiresAtMs: Date.parse("2026-07-12T09:05:00.000Z"),
        nowMs: Date.parse("2026-07-12T09:00:00.000Z"),
      }),
    ).toBe(true);

    const approved = {
      ...request,
      approvalProof: {
        approvalId: request.actionId,
        approvalDigest: codingToolApprovalBindingDigest("run-authority-a", request),
      },
    };
    // Green: the redeemed approval admits the exact same action.
    expect(port.admit("capability", approved).ok).toBe(true);
    // One-shot: the same proof cannot be redeemed twice.
    expect(port.admit("capability", approved).ok).toBe(false);
  });

  // #3902 AC2: a governed fetch or pull meets the Git sync owner's decision. Full access admits it
  // within the production envelope; below Full access it is approval-required, and only the
  // operator's approval of that exact call admits it -- once, and never for the other operation.
  // The production envelope there carries no network egress at all: the owner defers that gate to
  // the mode matrix, as it does for the Git Client's own Fetch and Pull.
  it.each(["governed-assist", "supervised-coding"] as const)(
    "admits a fetch or pull at %s only through the operator's approval of that exact call",
    (mode) => {
      const envelope = restrictedEnvelope({
        effectiveMode: mode,
        actionClasses: codingRuntimeActionClassesForMode(mode, false),
        connectorScopes: codingRuntimeConnectorScopesForMode(mode),
        networkPolicy: codingRuntimeNetworkPolicyForMode(mode, false),
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const approvalProofVerifier = createCodingToolApprovalBridge();
      const port = createCodingToolAuthorityPort(authority, runtimeContext, {
        approvalProofVerifier,
      });
      const nowMs = Date.parse("2026-07-12T09:00:00.000Z");
      for (const operation of ["fetch", "pull"] as const) {
        const request = {
          action: "git" as const,
          operation,
          actionId: `${operation}-${mode}`,
          idempotencyKey: `${operation}-${mode}`,
        };
        const approvalProof = {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest("run-authority-a", request),
        };
        expect(port.admit("capability", request).ok).toBe(false);
        expect(port.admit("capability", { ...request, approvalProof }).ok).toBe(false);
        expect(
          approvalProofVerifier.observePermission({
            runId: "run-authority-a",
            requestId: `permission-${request.actionId}`,
            action: "git",
            actionId: request.actionId,
            idempotencyKey: request.idempotencyKey,
            targetId: operation,
            proof: approvalProof,
            expiresAt: "2026-07-12T09:05:00.000Z",
            nowMs,
          }),
        ).toBe(true);
        expect(
          approvalProofVerifier.activatePermission({
            runId: "run-authority-a",
            requestId: `permission-${request.actionId}`,
            approvalAuthorityDigest: "c".repeat(64),
            expiresAtMs: Date.parse("2026-07-12T09:05:00.000Z"),
            nowMs,
          }),
        ).toBe(true);
        const other = operation === "fetch" ? "pull" : "fetch";
        expect(port.admit("capability", { ...request, operation: other, approvalProof }).ok).toBe(
          false,
        );
        expect(port.admit("capability", { ...request, approvalProof }).ok).toBe(true);
        expect(port.admit("capability", { ...request, approvalProof }).ok).toBe(false);
      }
    },
  );

  it("admits a fetch and a pull at autonomous-delivery within its production envelope, without an approval", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      actionClasses: codingRuntimeActionClassesForMode("autonomous-delivery", false),
      connectorScopes: codingRuntimeConnectorScopesForMode("autonomous-delivery"),
      networkPolicy: codingRuntimeNetworkPolicyForMode("autonomous-delivery", false),
    });
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const port = createCodingToolAuthorityPort(authority, runtimeContext);
    for (const operation of ["fetch", "pull"] as const)
      expect(
        port.admit("capability", {
          action: "git",
          operation,
          actionId: operation,
          idempotencyKey: operation,
        }).ok,
      ).toBe(true);
    const narrowed = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      networkPolicy: { mode: "deny-all", connectorScopes: [] },
    });
    const refused = createCodingToolAuthorityPort(
      {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope: narrowed })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope: narrowed })),
      },
      runtimeContext,
    );
    expect(
      refused.admit("capability", {
        action: "git",
        operation: "fetch",
        actionId: "fetch",
        idempotencyKey: "fetch",
      }).ok,
    ).toBe(false);
  });

  // #3907 (owner decision 2026-10-31): a task branch is created without an ask only in Full access.
  // Below it, the operator's approval of that exact branch name admits it -- once, and for no other
  // name.
  it.each(["governed-assist", "supervised-coding"] as const)(
    "admits a task branch at %s only through the operator's approval of that exact name",
    (mode) => {
      const envelope = restrictedEnvelope({
        effectiveMode: mode,
        actionClasses: codingRuntimeActionClassesForMode(mode, false),
        connectorScopes: codingRuntimeConnectorScopesForMode(mode),
        networkPolicy: codingRuntimeNetworkPolicyForMode(mode, false),
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const original = new AbortController();
      const approvalProofVerifier = createCodingToolApprovalBridge();
      const port = createCodingToolAuthorityPort(authority, runtimeContext, {
        approvalProofVerifier,
      });
      const nowMs = Date.parse("2026-07-12T09:00:00.000Z");
      const request = {
        action: "git" as const,
        operation: "branch" as const,
        branchName: "feature/x",
        actionId: `branch-${mode}`,
        idempotencyKey: `branch-${mode}`,
      };
      const approvalProof = {
        approvalId: request.actionId,
        approvalDigest: codingToolApprovalBindingDigest("run-authority-a", request),
      };
      expect(port.admit("capability", request).ok).toBe(false);
      expect(port.admit("capability", { ...request, approvalProof }).ok).toBe(false);
      expect(
        approvalProofVerifier.observePermission({
          runId: "run-authority-a",
          requestId: `permission-${request.actionId}`,
          action: "git",
          actionId: request.actionId,
          idempotencyKey: request.idempotencyKey,
          targetId: codingToolBranchApprovalTargetId("feature/x"),
          proof: approvalProof,
          requestingSignal: original.signal,
          expiresAt: "2026-07-12T09:05:00.000Z",
          nowMs,
        }),
      ).toBe(true);
      expect(
        approvalProofVerifier.activatePermission({
          runId: "run-authority-a",
          requestId: `permission-${request.actionId}`,
          approvalAuthorityDigest: "c".repeat(64),
          expiresAtMs: Date.parse("2026-07-12T09:05:00.000Z"),
          nowMs,
        }),
      ).toBe(true);
      // The approval names the branch: another name, or another operation, finds none.
      expect(
        port.admit("capability", { ...request, branchName: "feature/y", approvalProof }).ok,
      ).toBe(false);
      expect(
        port.admit("capability", {
          action: "git",
          operation: "fetch",
          actionId: request.actionId,
          idempotencyKey: request.idempotencyKey,
          approvalProof,
        }).ok,
      ).toBe(false);
      const admitted = port.admit("capability", { ...request, approvalProof });
      if (!admitted.ok) throw new Error("Expected approved branch action");
      expect(admitted.mutationGuard.check()).toBe(true);
      original.abort();
      expect(admitted.mutationGuard.check()).toBe(false);
      expect(port.admit("capability", { ...request, approvalProof }).ok).toBe(false);
    },
  );

  it("admits a task branch at autonomous-delivery without an approval, and none without workspace-write", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      actionClasses: codingRuntimeActionClassesForMode("autonomous-delivery", false),
      connectorScopes: codingRuntimeConnectorScopesForMode("autonomous-delivery"),
      networkPolicy: codingRuntimeNetworkPolicyForMode("autonomous-delivery", false),
    });
    const request = {
      action: "git" as const,
      operation: "branch" as const,
      branchName: "feature/x",
      actionId: "branch",
      idempotencyKey: "branch",
    };
    const admitted = createCodingToolAuthorityPort(
      {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      },
      runtimeContext,
    );
    expect(admitted.admit("capability", request).ok).toBe(true);
    const readOnly = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      actionClasses: ["workspace-read"],
    });
    const refused = createCodingToolAuthorityPort(
      {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope: readOnly })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope: readOnly })),
      },
      runtimeContext,
    );
    expect(refused.admit("capability", request).ok).toBe(false);
  });

  it("admits a connector read at supervised-coding once its scoped approval is redeemed, never a mismatched scope", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "supervised-coding",
      actionClasses: codingRuntimeActionClassesForMode("supervised-coding", true),
      connectorScopes: codingRuntimeConnectorScopesForMode("supervised-coding"),
      networkPolicy: codingRuntimeNetworkPolicyForMode("supervised-coding", true),
    });
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const approvalProofVerifier = createCodingToolApprovalBridge();
    const port = createCodingToolAuthorityPort(authority, runtimeContext, {
      approvalProofVerifier,
    });
    const request = {
      action: "connector" as const,
      actionId: "connector-redeemed",
      idempotencyKey: "connector-redeemed",
      scope: "source-control.read",
    };

    expect(port.admit("capability", request).ok).toBe(false);
    expect(
      approvalProofVerifier.observePermission({
        runId: "run-authority-a",
        requestId: "permission-connector-redeemed",
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.scope,
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest("run-authority-a", request),
        },
        expiresAt: "2026-07-12T09:05:00.000Z",
        nowMs: Date.parse("2026-07-12T09:00:00.000Z"),
      }),
    ).toBe(true);
    expect(
      approvalProofVerifier.activatePermission({
        runId: "run-authority-a",
        requestId: "permission-connector-redeemed",
        approvalAuthorityDigest: "c".repeat(64),
        expiresAtMs: Date.parse("2026-07-12T09:05:00.000Z"),
        nowMs: Date.parse("2026-07-12T09:00:00.000Z"),
      }),
    ).toBe(true);

    const approvalProof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest("run-authority-a", request),
    };
    // A scope the reviewer never saw must never redeem this approval.
    expect(
      port.admit("capability", { ...request, scope: "source-control.write", approvalProof }).ok,
    ).toBe(false);
    expect(port.admit("capability", { ...request, approvalProof }).ok).toBe(true);
  });

  // B2-4: a raw git "write" bypasses the propose/stage review path entirely, so it carries
  // delivery's risk class and must require an approval proof unconditionally, in every mode --
  // never merely the connector scope alone, which (per deliveryScopeGranted) is present at every
  // mode by design and would otherwise leave this port silently open the moment any caller wires a
  // real git write request through it.
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "denies git write without an approval proof at %s",
    (effectiveMode) => {
      const envelope = restrictedEnvelope({
        effectiveMode,
        connectorScopes: ["source-control.read", "source-control.write"],
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext);
      expect(
        port.admit("capability", {
          action: "git",
          operation: "write",
          actionId: "write-1",
          idempotencyKey: "write-1",
        }).ok,
      ).toBe(false);
    },
  );
  it("never turns a hard command denial into an approval request", () => {
    const envelope = restrictedEnvelope({
      commandPolicy: {
        mode: "governed",
        allow: [],
        deny: ["test"],
        requirePerCommandApproval: true,
      },
    });
    const resolveCapabilityForDelegation = vi.fn(() => ({ ok: true as const, envelope }));
    const revalidateCapabilityForMutation = vi.fn(() => ({ ok: true as const, envelope }));
    const preview = createCodingToolAuthorityPreview(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      runtimeContext,
    );
    expect(preview("capability", approvableRequest("command"))).toEqual({
      ok: false,
      reason: "action-not-authorized",
    });
    expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
  });
  it.each(["governed-assist", "supervised-coding"] as const)(
    "denies connector and egress dispatch under a stale broad envelope narrowed to %s",
    (effectiveMode) => {
      const envelope = restrictedEnvelope({ effectiveMode });
      const resolveCapabilityForDelegation = vi.fn(() => ({ ok: true as const, envelope }));
      const revalidateCapabilityForMutation = vi.fn(() => ({ ok: true as const, envelope }));
      const port = createCodingToolAuthorityPort(
        { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
        runtimeContext,
      );

      expect(
        port.admit("capability", {
          action: "connector",
          actionId: "connector-after-narrow",
          idempotencyKey: "connector-after-narrow",
          scope: "issue-tracker.write",
        }),
      ).toEqual({ ok: false, reason: "action-not-authorized" });
      expect(
        port.admit("capability", {
          action: "egress",
          actionId: "egress-after-narrow",
          idempotencyKey: "egress-after-narrow",
          target: "approved-target",
        }),
      ).toEqual({ ok: false, reason: "action-not-authorized" });
      expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
    },
  );
  it.each(["governed-assist", "supervised-coding"] as const)(
    "hands %s research egress to the grant-gated research port under governed egress",
    async (effectiveMode) => {
      // #2387: below Full access a deployment opens research only through the `governed-egress`
      // policy, whose single delegate asks the human for a request-line-bound grant and fails the
      // call closed until that grant exists. Refusing it here left the ask unreachable, so research
      // could never be approved in these modes. The envelope comes from the production mints.
      const envelope = restrictedEnvelope({
        effectiveMode,
        actionClasses: codingRuntimeActionClassesForMode(effectiveMode, true),
        connectorScopes: codingRuntimeConnectorScopesForMode(effectiveMode),
        networkPolicy: codingRuntimeNetworkPolicyForMode(effectiveMode, true),
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const log = createBufferedServerLogSink();
      const egress = vi.fn(() => Promise.resolve({ status: "failed" as const }));
      const runtime = createRuntimeCodingToolFacade(
        authority,
        () => ({ ...runtimeContext(), correlationId: "research-ask" }),
        { ...governedPorts(), egressAuthority: { execute: egress } },
        { catalogActivityLog: log, disableCatalogBridge: true },
      );

      await expect(
        runtime.execute({
          capability: "capability",
          body: JSON.stringify({
            action: "egress",
            actionId: "research-ask",
            idempotencyKey: "research-ask",
            target: "https://docs.example.org/guide",
          }),
        }),
      ).resolves.toMatchObject({ status: "failed" });

      expect(egress).toHaveBeenCalledTimes(1);
      expect(log.events.map((event) => event.op)).not.toContain(
        "coding-runtime.tool-authority.denied",
      );
    },
  );
  it.each(["governed-assist", "supervised-coding"] as const)(
    "keeps %s egress denied when the deployment did not open governed research",
    (effectiveMode) => {
      const envelope = restrictedEnvelope({
        effectiveMode,
        actionClasses: [...codingRuntimeActionClassesForMode(effectiveMode, true)],
        connectorScopes: codingRuntimeConnectorScopesForMode(effectiveMode),
        networkPolicy: codingRuntimeNetworkPolicyForMode(effectiveMode, false),
      });
      const resolveCapabilityForDelegation = vi.fn(() => ({ ok: true as const, envelope }));
      const port = createCodingToolAuthorityPort(
        {
          resolveCapabilityForDelegation,
          revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        },
        runtimeContext,
      );

      expect(
        port.admit("capability", {
          action: "egress",
          actionId: "research-without-policy",
          idempotencyKey: "research-without-policy",
          target: "https://docs.example.org/guide",
        }),
      ).toEqual({ ok: false, reason: "action-not-authorized" });
      expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
    },
  );
  it("reports every delegation's budget answer, so a looping program can be ended (FU-1220-01.1)", async () => {
    const envelope = restrictedEnvelope({ effectiveMode: "autonomous-delivery" });
    let exhausted = false;
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() =>
        exhausted
          ? { ok: false as const, reason: "authority-budget-exceeded" as const }
          : { ok: true as const, envelope },
      ),
    };
    const observed: CodingToolEditOutcome[] = [];
    const runtime = createRuntimeCodingToolFacade(authority, runtimeContext, governedPorts(), {
      catalogActivityLog: createBufferedServerLogSink(),
      disableCatalogBridge: true,
      observeEditOutcome: (outcome) => observed.push(outcome),
    });
    const call = (id: string): Promise<unknown> =>
      runtime.execute({
        capability: "capability",
        body: JSON.stringify({
          action: "read",
          actionId: id,
          idempotencyKey: id,
          relativePath: "src/a.ts",
        }),
      });

    await call("admitted");
    exhausted = true;
    await call("refused-1");
    await call("refused-2");

    expect(observed.filter((outcome) => outcome.kind === "budget")).toEqual([
      { kind: "budget", source: "authority", refused: true },
      { kind: "budget", source: "authority", refused: true },
    ]);
  });

  it("emits body-free denial evidence when narrowed internet effects reach the facade", async () => {
    const envelope = restrictedEnvelope({ effectiveMode: "governed-assist" });
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
    };
    const log = createBufferedServerLogSink();
    const connector = vi.fn(() => Promise.resolve({ status: "completed" as const }));
    const egress = vi.fn(() => Promise.resolve({ status: "completed" as const }));
    const runtime = createRuntimeCodingToolFacade(
      authority,
      () => ({ ...runtimeContext(), correlationId: "authority-narrowing" }),
      {
        ...governedPorts(),
        connectorAuthority: { execute: connector },
        egressAuthority: { execute: egress },
      },
      { catalogActivityLog: log, disableCatalogBridge: true },
    );

    await expect(
      runtime.execute({
        capability: "capability",
        body: JSON.stringify({
          action: "connector",
          actionId: "connector-after-narrow",
          idempotencyKey: "connector-after-narrow",
          scope: "issue-tracker.write",
        }),
      }),
    ).resolves.toEqual({ status: "denied", evidence: [] });
    await expect(
      runtime.execute({
        capability: "capability",
        body: JSON.stringify({
          action: "egress",
          actionId: "egress-after-narrow",
          idempotencyKey: "egress-after-narrow",
          target: "private.example.test",
        }),
      }),
    ).resolves.toEqual({ status: "denied", evidence: [] });

    expect(connector).not.toHaveBeenCalled();
    expect(egress).not.toHaveBeenCalled();
    expect(log.events).toEqual([
      expect.objectContaining({
        category: "security",
        op: "coding-runtime.tool-authority.denied",
        correlationId: "authority-narrowing",
        errorKind: "authority-denied",
        extra: {
          completeness: "complete",
          loss: "none",
          action: "connector",
          effectiveMode: "governed-assist",
        },
      }),
      expect.objectContaining({
        category: "security",
        op: "coding-runtime.tool-authority.denied",
        correlationId: "authority-narrowing",
        errorKind: "authority-denied",
        extra: {
          completeness: "complete",
          loss: "none",
          action: "egress",
          effectiveMode: "governed-assist",
        },
      }),
    ]);
    expect(log.lines().join("\n")).not.toContain("private.example.test");
    const persisted = expectActivityLogProof(
      "coding-runtime.tool-authority.denied.emitted-line",
      formatActivityLogProofLine(log.events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ action: "connector", effectiveMode: "governed-assist" });
  });
  it.each(["governed-assist", "supervised-coding"] as const)(
    "keeps approved commit delivery available after narrowing to %s",
    (effectiveMode) => {
      const envelope = restrictedEnvelope({
        effectiveMode,
        actionClasses: ["workspace-read", "delivery-substrate", "connector-access"],
        connectorScopes: ["source-control.read", "source-control.write"],
        networkPolicy: { mode: "deny-all", connectorScopes: [] },
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const approvalProofVerifier = {
        matches: vi.fn(() => false),
        consume: vi.fn(() => false),
        takeApprovedPlan: vi.fn(() => undefined),
        matchesCommit: vi.fn(() => true),
        consumeCommit: vi.fn(() => ({ approvalId: "commit-approved" })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext, {
        approvalProofVerifier,
      });
      const request = {
        action: "delivery" as const,
        actionId: "commit-after-narrow",
        idempotencyKey: "commit-after-narrow",
        intent: "commit" as const,
        phase: "execute" as const,
        proposalId: "commit-proposal",
      };

      const admitted = port.admit("capability", request);
      expect(admitted.ok).toBe(true);
      // #3384 F4: admission must not consume the one-use commit approval here -- doing so would
      // burn it on any later legitimate preflight block inside VerifiedCommitService.execute()
      // (staged-tree drift, unresolved conflict markers). The un-consumed claim is threaded
      // through the guard instead; execute() alone decides whether to spend it.
      expect(approvalProofVerifier.consumeCommit).not.toHaveBeenCalled();
      expect(admitted.ok && admitted.mutationGuard.deliveryApproval).toEqual({ claim: undefined });
    },
  );
  // Confirmed HIGH finding: an approved commit-execute in any mode other than
  // autonomous-delivery must still require the envelope to actually carry `delivery-substrate`
  // (actionClassesAllowed) and `source-control.write` (commitPolicyAllowed's deliveryAllowed
  // check) -- a matched per-action approval is not a substitute for either. Mirrors "keeps
  // approved commit delivery available after narrowing to %s" above, but with the class/scope an
  // Authority Envelope that never granted delivery authority would be missing.
  it.each(["governed-assist", "supervised-coding"] as const)(
    "denies an approved commit delivery when the narrowed envelope lost delivery-substrate (%s)",
    (effectiveMode) => {
      const envelope = restrictedEnvelope({
        effectiveMode,
        actionClasses: ["workspace-read", "connector-access"],
        connectorScopes: ["source-control.read", "source-control.write"],
        networkPolicy: { mode: "deny-all", connectorScopes: [] },
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const approvalProofVerifier = {
        matches: vi.fn(() => false),
        consume: vi.fn(() => false),
        takeApprovedPlan: vi.fn(() => undefined),
        matchesCommit: vi.fn(() => true),
        consumeCommit: vi.fn(() => ({ approvalId: "commit-approved" })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext, {
        approvalProofVerifier,
      });
      const request = {
        action: "delivery" as const,
        actionId: "commit-missing-class",
        idempotencyKey: "commit-missing-class",
        intent: "commit" as const,
        phase: "execute" as const,
        proposalId: "commit-proposal",
      };
      expect(port.admit("capability", request).ok).toBe(false);
    },
  );
  it.each(["governed-assist", "supervised-coding"] as const)(
    "denies an approved commit delivery when the narrowed envelope lost the source-control.write scope (%s)",
    (effectiveMode) => {
      const envelope = restrictedEnvelope({
        effectiveMode,
        actionClasses: ["workspace-read", "delivery-substrate", "connector-access"],
        connectorScopes: [],
        networkPolicy: { mode: "deny-all", connectorScopes: [] },
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const approvalProofVerifier = {
        matches: vi.fn(() => false),
        consume: vi.fn(() => false),
        takeApprovedPlan: vi.fn(() => undefined),
        matchesCommit: vi.fn(() => true),
        consumeCommit: vi.fn(() => ({ approvalId: "commit-approved" })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext, {
        approvalProofVerifier,
      });
      const request = {
        action: "delivery" as const,
        actionId: "commit-missing-scope",
        idempotencyKey: "commit-missing-scope",
        intent: "commit" as const,
        phase: "execute" as const,
        proposalId: "commit-proposal",
      };
      expect(port.admit("capability", request).ok).toBe(false);
    },
  );
  it("admits approval-free Full access delivery only from the complete live policy envelope", () => {
    const request = {
      action: "delivery" as const,
      actionId: "full-access-commit",
      idempotencyKey: "full-access-commit",
      intent: "commit" as const,
      phase: "execute" as const,
      proposalId: "commit-proposal",
    };
    const envelope = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      actionClasses: ["workspace-read", "delivery-substrate"],
      connectorScopes: ["source-control.write"],
    });
    let currentEnvelope = envelope;
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({
        ok: true as const,
        envelope: currentEnvelope,
      })),
      resolveCapabilityForDelegation: vi.fn(() => ({
        ok: true as const,
        envelope: currentEnvelope,
      })),
    };
    const port = createCodingToolAuthorityPort(authority, runtimeContext);

    const admitted = port.admit("capability", request);
    expect(admitted.ok).toBe(true);
    currentEnvelope = restrictedEnvelope({
      effectiveMode: "autonomous-delivery",
      actionClasses: ["workspace-read", "delivery-substrate"],
      connectorScopes: [],
    });
    expect(admitted.ok && admitted.mutationGuard.check()).toBe(false);
    for (const incomplete of [
      restrictedEnvelope({
        effectiveMode: "autonomous-delivery",
        actionClasses: ["workspace-read"],
        connectorScopes: ["source-control.write"],
      }),
      restrictedEnvelope({
        effectiveMode: "autonomous-delivery",
        actionClasses: ["workspace-read", "delivery-substrate"],
        connectorScopes: [],
      }),
      restrictedEnvelope({
        effectiveMode: "supervised-coding",
        actionClasses: ["workspace-read", "delivery-substrate"],
        connectorScopes: ["source-control.write"],
      }),
    ]) {
      currentEnvelope = incomplete;
      expect(port.admit("capability", request).ok).toBe(false);
    }
  });
  it("previews live authority without reserving delegation or returning mutation authority", () => {
    const resolveCapabilityForDelegation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const revalidateCapabilityForMutation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const preview = createCodingToolAuthorityPreview(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      runtimeContext,
      { requireProducerBinding: true },
    );
    const request = {
      action: "read" as const,
      actionId: "preview",
      idempotencyKey: "preview",
      relativePath: "file.ts",
    };
    expect(preview("capability", request)).toEqual({ ok: true });
    expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
    expect(revalidateCapabilityForMutation).toHaveBeenCalledOnce();
    expect(preview(undefined, request)).toEqual({ ok: false, reason: "capability-missing" });
  });
  it("keeps a matched approval unconsumed during preview and rechecks current policy", () => {
    const envelope = restrictedEnvelope({
      commandPolicy: { mode: "governed", allow: [], deny: [], requirePerCommandApproval: true },
    });
    const resolveCapabilityForDelegation = vi.fn(() => ({ ok: true as const, envelope }));
    const revalidateCapabilityForMutation = vi.fn(() => ({ ok: true as const, envelope }));
    const matches = vi.fn(() => true);
    const consume = vi.fn(() => true);
    const preview = createCodingToolAuthorityPreview(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      runtimeContext,
      { approvalProofVerifier: { matches, consume, takeApprovedPlan: () => undefined } },
    );
    const request = {
      ...approvableRequest("command"),
      approvalProof: { approvalId: "approval-1", approvalDigest: DIGEST },
    };
    expect(preview("capability", request)).toEqual({ ok: true });
    expect(matches).toHaveBeenCalledOnce();
    expect(consume).not.toHaveBeenCalled();
    expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
    matches.mockReturnValue(false);
    expect(preview("capability", request)).toEqual({ ok: false, reason: "approval-required" });
  });
  it("binds capability admission to live facts, replay identity, and usage", () => {
    const resolveCapabilityForDelegation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const revalidateCapabilityForMutation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const port = createCodingToolAuthorityPort(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      () => ({
        adapterKind: "model-gateway-sidecar",
        liveFacts,
        workspaceRoot: "/managed/workspace",
        deploymentCeiling: "supervised-coding",
        nowIso: "2026-07-11T12:00:00.000Z",
      }),
    );

    const admission = port.admit("runtime-capability-secret", {
      action: "read",
      actionId: "action-1",
      idempotencyKey: "key-1",
      relativePath: "src/file.ts",
    });
    expect(admission.ok).toBe(true);
    if (!admission.ok) throw new Error("expected admission");
    expect(admission.mutationGuard.check()).toBe(true);
    expect(resolveCapabilityForDelegation).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: "runtime-capability-secret",
        delegationId: "action-1",
        idempotencyKey: "key-1",
        usage: { toolCalls: 1, patchBytes: 0 },
        liveFacts,
      }),
    );
    expect(revalidateCapabilityForMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: "runtime-capability-secret",
        liveFacts,
      }),
    );
  });

  it("returns the admitted immutable run, envelope, workspace, and expiry binding for producer carriage", () => {
    const resolveCapabilityForDelegation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const revalidateCapabilityForMutation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const port = createCodingToolAuthorityPort(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      () =>
        ({
          adapterKind: "model-gateway-sidecar",
          liveFacts,
          workspaceRoot: "/managed/workspace",
          deploymentCeiling: "supervised-coding",
          nowIso: "2026-07-11T12:00:00.000Z",
          runId: "run-authority-a",
          envelopeDigest: DIGEST,
          authorityExpiresAt: "2026-07-12T12:00:00.000Z",
        }) as never,
    );

    expect(
      port.admit("runtime-capability-secret", {
        action: "read",
        actionId: "read-1",
        idempotencyKey: "read-key",
        relativePath: "src/a.ts",
      }),
    ).toMatchObject({
      ok: true,
      binding: {
        runId: "run-authority-a",
        envelopeDigest: DIGEST,
        workspaceId: "workspace-1",
        workspaceRootDigest: DIGEST,
        expiresAt: "2026-07-12T12:00:00.000Z",
      },
    });
  });

  it("fails closed for missing capability and authority denial", () => {
    const resolveCapabilityForDelegation = vi.fn(() => ({
      ok: false as const,
      reason: "revoked" as const,
    }));
    const revalidateCapabilityForMutation = vi.fn(() => ({
      ok: false as const,
      reason: "revoked" as const,
    }));
    const port = createCodingToolAuthorityPort(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      () => ({
        adapterKind: "model-gateway-sidecar",
        liveFacts,
        workspaceRoot: "/managed/workspace",
        deploymentCeiling: "supervised-coding",
        nowIso: "2026-07-11T12:00:00.000Z",
      }),
    );
    const request = {
      action: "command" as const,
      actionId: "action-1",
      idempotencyKey: "key-1",
      commandId: "verification-1",
    };

    expect(port.admit(undefined, request)).toEqual({
      ok: false,
      reason: "capability-missing",
    });
    expect(port.admit("runtime-capability-secret", request)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  it("preflights edits without consuming the runtime replay or budget reservation owned by the editor route", () => {
    const resolveCapabilityForDelegation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const revalidateCapabilityForMutation = vi.fn(() => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }));
    const port = createCodingToolAuthorityPort(
      { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
      () => ({
        adapterKind: "model-gateway-sidecar",
        liveFacts,
        workspaceRoot: "/managed/workspace",
        deploymentCeiling: "supervised-coding",
        nowIso: "2026-07-12T09:00:00.000Z",
      }),
    );

    const admission = port.admit("runtime-capability-secret", {
      action: "edit",
      actionId: "edit-2332",
      idempotencyKey: "edit-key-2332",
      changeset: {
        patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n",
        files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
      },
    } as unknown as import("./codingToolIpc.js").CodingToolActionRequest);

    expect(admission.ok).toBe(true);
    expect(revalidateCapabilityForMutation).toHaveBeenCalledTimes(1);
    expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
  });

  it("routes raw canonical edit bytes through the invocation registry before its one-use producer claim and terminal wipe", async () => {
    const registry = createCodingToolInvocationRegistry({ now: () => 0 });
    const stage = vi.spyOn(registry, "stage");
    const take = vi.spyOn(registry, "take");
    const authority = {
      resolveCapabilityForDelegation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
      revalidateCapabilityForMutation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
    };
    const runtime = createRuntimeCodingToolFacade(
      authority,
      () => ({
        adapterKind: "model-gateway-sidecar",
        liveFacts,
        workspaceRoot: "/managed/workspace",
        deploymentCeiling: "supervised-coding",
        nowIso: "2026-07-12T09:00:00.000Z",
        runId: "run-authority-a",
        envelopeDigest: DIGEST,
        authorityExpiresAt: "2026-07-12T12:00:00.000Z",
      }),
      governedPorts(),
      { invocationRegistry: registry },
    );
    const rawBody = Buffer.from(
      JSON.stringify({
        action: "edit",
        actionId: "registry-edit",
        idempotencyKey: "registry-key",
        changeset: {
          edits: [{ file: "src/a.ts", oldString: "old", newString: "new", replaceAll: false }],
          deletions: [],
          renames: [],
          files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
          selectedFiles: ["src/a.ts"],
        },
      }),
      "utf8",
    );

    await expect(
      runtime.execute({ body: rawBody, capability: "runtime-capability-secret" }),
    ).resolves.toMatchObject({
      status: "completed",
    });

    expect(stage).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "registry-edit",
        idempotencyKey: "registry-key",
      }),
    );
    expect(take).toHaveBeenCalledOnce();
    expect(rawBody.every((byte) => byte === 0)).toBe(true);
    expect(registry.tombstoneFor("run-authority-a", "registry-edit", "registry-key")).toEqual({});
  });

  it("executes one productive repository read and one budget/replay charge across 1,000 reconnect duplicates", async () => {
    const successfulReservationIdentities = new Set<string>();
    const repositoryRead = vi.fn(() =>
      Promise.resolve({
        status: "completed" as const,
        read: { text: "const governed = true;\n", byteCount: 22, digest: DIGEST },
      }),
    );
    const authority = {
      resolveCapabilityForDelegation: vi.fn((input: CodingRuntimeCapabilityDelegationInput) => {
        const identity = `${input.delegationId}:${input.idempotencyKey}`;
        if (successfulReservationIdentities.has(identity))
          return { ok: false as const, reason: "authority-replayed" as const };
        successfulReservationIdentities.add(identity);
        return { ok: true as const, envelope: fullyAuthorizedEnvelope };
      }),
      revalidateCapabilityForMutation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
    };
    const runtime = createRuntimeCodingToolFacade(authority, runtimeContext, {
      ...governedPorts(),
      repositoryRead: { execute: repositoryRead },
    });
    const body = JSON.stringify({
      action: "read",
      actionId: "reconnect-read",
      idempotencyKey: "reconnect-read-key",
      relativePath: "src/a.ts",
    });

    await expect(
      runtime.execute({ body, capability: "runtime-capability-secret" }),
    ).resolves.toMatchObject({
      status: "completed",
    });
    const duplicates = await duplicateResults(runtime, body);

    expect(duplicates).toHaveLength(1_000);
    expect(duplicates.every((result) => result.status === "denied")).toBe(true);
    expect(repositoryRead).toHaveBeenCalledOnce();
    expect(successfulReservationIdentities).toEqual(new Set(["reconnect-read:reconnect-read-key"]));
    expect(successfulReservationIdentities.size).toBe(1);
    expect(authority.resolveCapabilityForDelegation).toHaveBeenCalledTimes(1_001);
  });

  it("executes one productive editor edit and one replay reservation across 1,000 reconnect duplicates", async () => {
    const registry = createCodingToolInvocationRegistry({ now: () => 0 });
    const stageOriginal = registry.stage.bind(registry);
    let successfulReservations = 0;
    let replayChecks = 0;
    const stage = vi.spyOn(registry, "stage").mockImplementation((request) => {
      const result = stageOriginal(request);
      if (result.kind === "staged") successfulReservations += 1;
      if (result.kind === "replayed" || result.kind === "duplicate") replayChecks += 1;
      return result;
    });
    const take = vi.spyOn(registry, "take");
    const editorChangeset = vi.fn(() => Promise.resolve({ status: "completed" as const }));
    const authority = {
      resolveCapabilityForDelegation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
      revalidateCapabilityForMutation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
    };
    const runtime = createRuntimeCodingToolFacade(
      authority,
      runtimeContext,
      { ...governedPorts(), editorChangeset: { execute: editorChangeset } },
      { invocationRegistry: registry },
    );
    const body = JSON.stringify({
      action: "edit",
      actionId: "reconnect-edit",
      idempotencyKey: "reconnect-edit-key",
      changeset: {
        edits: [{ file: "src/a.ts", oldString: "old", newString: "new", replaceAll: false }],
        deletions: [],
        renames: [],
        files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
        selectedFiles: ["src/a.ts"],
      },
    });

    await expect(
      runtime.execute({ body, capability: "runtime-capability-secret" }),
    ).resolves.toMatchObject({
      status: "completed",
    });
    const duplicates = await duplicateResults(runtime, body);

    expect(duplicates).toHaveLength(1_000);
    expect(duplicates.every((result) => result.status === "denied")).toBe(true);
    expect(editorChangeset).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenCalledTimes(1_001);
    expect(successfulReservations).toBe(1);
    expect(replayChecks).toBe(1_000);
    expect(take).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "edit",
      {
        action: "edit",
        actionId: "a",
        idempotencyKey: "k",
        changeset: {
          patch: "--- a/a.ts\n+++ b/a.ts\n@@\n-old\n+new\n",
          files: [{ file: "a.ts", expectedContentHash: DIGEST }],
        },
      },
      { actionClasses: ["workspace-read"] },
    ],
    [
      "command",
      { action: "command", actionId: "a", idempotencyKey: "k", commandId: "test" },
      {
        commandPolicy: {
          mode: "deny",
          allow: [],
          deny: [],
          requirePerCommandApproval: false,
        },
      },
    ],
    [
      "verification",
      { action: "verification", actionId: "a", idempotencyKey: "k", verifierId: "unit" },
      { actionClasses: ["workspace-read"] },
    ],
    [
      "verification after live mode narrowing",
      { action: "verification", actionId: "a", idempotencyKey: "k", verifierId: "unit" },
      { effectiveMode: "governed-assist" },
    ],
    [
      "deny-listed command",
      { action: "command", actionId: "a", idempotencyKey: "k", commandId: "deploy" },
      {
        commandPolicy: {
          mode: "governed",
          allow: [],
          deny: ["deploy"],
          requirePerCommandApproval: false,
        },
      },
    ],
    [
      "non-allowlisted command",
      { action: "command", actionId: "a", idempotencyKey: "k", commandId: "deploy" },
      {
        commandPolicy: {
          mode: "allowlisted",
          allow: ["test"],
          deny: [],
          requirePerCommandApproval: false,
        },
      },
    ],
    [
      "command awaiting per-command approval",
      { action: "command", actionId: "a", idempotencyKey: "k", commandId: "test" },
      {
        commandPolicy: {
          mode: "governed",
          allow: [],
          deny: [],
          requirePerCommandApproval: true,
        },
      },
    ],
    [
      "git read",
      { action: "git", actionId: "a", idempotencyKey: "k", operation: "read" },
      { actionClasses: ["verification"] },
    ],
    [
      "git write",
      { action: "git", actionId: "a", idempotencyKey: "k", operation: "write" },
      { connectorScopes: ["source-control.read"] },
    ],
    [
      "delivery",
      { action: "delivery", actionId: "a", idempotencyKey: "k", intent: "commit" },
      { actionClasses: ["workspace-write"] },
    ],
    [
      "connector",
      { action: "connector", actionId: "a", idempotencyKey: "k", scope: "issue-tracker.write" },
      { connectorScopes: ["source-control.read"] },
    ],
    [
      "remote delivery without network scope",
      { action: "delivery", actionId: "a", idempotencyKey: "k", intent: "push" },
      {
        networkPolicy: {
          mode: "allowlist",
          connectorScopes: ["source-control.read"],
        },
      },
    ],
    [
      "egress",
      { action: "egress", actionId: "a", idempotencyKey: "k", target: "approved-target" },
      { networkPolicy: { mode: "deny-all", connectorScopes: [] } },
    ],
  ] as const)(
    "denies %s before replay or budget reservation when envelope policy is missing",
    (_label, request, overrides) => {
      const resolveCapabilityForDelegation = vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      }));
      const revalidateCapabilityForMutation = vi.fn(() => ({
        ok: true as const,
        envelope: restrictedEnvelope(overrides),
      }));
      const port = createCodingToolAuthorityPort(
        { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
        () => ({
          adapterKind: "model-gateway-sidecar",
          liveFacts,
          workspaceRoot: "/managed/workspace",
          deploymentCeiling: "supervised-coding",
          nowIso: "2026-07-11T12:00:00.000Z",
        }),
      );

      expect(port.admit("runtime-capability-secret", request)).toEqual({
        ok: false,
        reason: "action-not-authorized",
      });
      expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
    },
  );

  it.each(["verification", "command"] as const)(
    "admits a governed-assist %s only with its exact approved proof",
    (action) => {
      // B3-1/authority-matrix-1 (AGENTS.md §7 fixture rule): derive the envelope's actionClasses
      // and commandPolicy from the real production mint functions instead of hand-restating their
      // output, so a future regression in codingRuntimeCommandPolicyForMode/
      // codingRuntimeActionClassesForMode (e.g. governed-assist reverting to a hard "deny") fails
      // this test instead of leaving it green against a shape production can no longer produce.
      const envelope = restrictedEnvelope({
        effectiveMode: "governed-assist",
        actionClasses: codingRuntimeActionClassesForMode("governed-assist", undefined),
        commandPolicy: codingRuntimeCommandPolicyForMode("governed-assist"),
      });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi
          .fn()
          .mockReturnValueOnce({ ok: false as const, reason: "budget-exceeded" as const })
          .mockReturnValueOnce({
            ok: true as const,
            envelope: restrictedEnvelope({ actionClasses: ["workspace-read"] }),
          })
          .mockReturnValue({ ok: true as const, envelope }),
      };
      const approvalProofVerifier = createCodingToolApprovalBridge();
      const port = createCodingToolAuthorityPort(
        authority,
        () => ({
          ...runtimeContext(),
          deploymentCeiling: "supervised-coding",
          nowIso: "2026-07-12T09:00:00.000Z",
        }),
        { approvalProofVerifier },
      );
      const bareRequest = approvableRequest(action);
      const approvalProof = {
        approvalId: bareRequest.actionId,
        approvalDigest: codingToolApprovalBindingDigest("run-authority-a", bareRequest),
      };
      const request = { ...bareRequest, approvalProof };
      const targetId = request.action === "command" ? request.commandId : request.verifierId;

      expect(port.admit("runtime-capability-secret", request).ok).toBe(false);
      expect(
        approvalProofVerifier.observePermission({
          runId: "run-authority-a",
          requestId: "permission-approved",
          action: request.action,
          actionId: request.actionId,
          idempotencyKey: request.idempotencyKey,
          targetId,
          proof: approvalProof,
          expiresAt: "2026-07-12T09:05:00.000Z",
          nowMs: Date.parse("2026-07-12T09:00:00.000Z"),
        }),
      ).toBe(true);
      expect(port.admit("runtime-capability-secret", request).ok).toBe(false);
      expect(
        approvalProofVerifier.activatePermission({
          runId: "run-authority-a",
          requestId: "permission-approved",
          approvalAuthorityDigest: "c".repeat(64),
          expiresAtMs: Date.parse("2026-07-12T09:05:00.000Z"),
          nowMs: Date.parse("2026-07-12T09:00:00.000Z"),
        }),
      ).toBe(true);

      const mismatched =
        request.action === "command"
          ? { ...request, commandId: "different-command" }
          : { ...request, verifierId: "different-verifier" };
      expect(port.admit("runtime-capability-secret", mismatched).ok).toBe(false);

      expect(port.admit("runtime-capability-secret", request)).toEqual({
        ok: false,
        reason: "budget-exceeded",
      });
      expect(port.admit("runtime-capability-secret", request)).toEqual({
        ok: false,
        reason: "action-not-authorized",
      });
      expect(port.admit("runtime-capability-secret", request).ok).toBe(true);
      expect(port.admit("runtime-capability-secret", request).ok).toBe(false);
    },
  );

  it("refuses an approval that reaches its deadline during delegation", () => {
    const envelope = restrictedEnvelope({
      effectiveMode: "governed-assist",
      actionClasses: codingRuntimeActionClassesForMode("governed-assist", undefined),
      commandPolicy: codingRuntimeCommandPolicyForMode("governed-assist"),
    });
    let clock = runtimeContext().nowIso;
    const expiresAt = "2026-07-12T10:00:00.000Z";
    const authority = {
      revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
      resolveCapabilityForDelegation: vi.fn(() => {
        clock = expiresAt;
        return { ok: true as const, envelope };
      }),
    };
    const approvalProofVerifier = createCodingToolApprovalBridge();
    const port = createCodingToolAuthorityPort(
      authority,
      () => ({ ...runtimeContext(), nowIso: clock }),
      {
        approvalProofVerifier,
      },
    );
    const request = {
      action: "verification",
      actionId: "check-at-deadline",
      idempotencyKey: "check-at-deadline",
      verifierId: "test",
    } as const;
    const { runId } = runtimeContext();
    const proof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest(runId, request),
    };
    const challenge = { runId, requestId: "check-approval", nowMs: Date.parse(clock) };
    expect(
      approvalProofVerifier.observePermission({
        ...challenge,
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.verifierId,
        proof,
        expiresAt,
      }),
    ).toBe(true);
    expect(
      approvalProofVerifier.activatePermission({
        ...challenge,
        expiresAtMs: Date.parse(expiresAt),
        approvalAuthorityDigest: "c".repeat(64),
      }),
    ).toBe(true);
    expect(port.admit("runtime-capability-secret", { ...request, approvalProof: proof })).toEqual({
      ok: false,
      reason: "action-not-authorized",
    });
    expect(authority.resolveCapabilityForDelegation).toHaveBeenCalledOnce();
  });

  describe("search admission is read-class, exactly like read and discover (#3386 H1)", () => {
    const searchRequest = {
      action: "search" as const,
      actionId: "search-1",
      idempotencyKey: "search-1",
      repositoryRequest: {
        kind: "search" as const,
        mode: "literal" as const,
        query: "safeActivity",
        caseSensitive: false,
        includeGlobs: [],
        excludeGlobs: [],
        maxResults: 20,
      },
    };

    it("admits a search with only workspace-read and consumes no approval", () => {
      const envelope = restrictedEnvelope({ actionClasses: ["workspace-read"] });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext);

      expect(port.admit("capability", searchRequest).ok).toBe(true);
    });

    it("denies a search when workspace-read is missing, the same class read/discover require", () => {
      const envelope = restrictedEnvelope({ actionClasses: ["workspace-write"] });
      const authority = {
        revalidateCapabilityForMutation: vi.fn(() => ({ ok: true as const, envelope })),
        resolveCapabilityForDelegation: vi.fn(() => ({ ok: true as const, envelope })),
      };
      const port = createCodingToolAuthorityPort(authority, runtimeContext);

      expect(port.admit("capability", searchRequest)).toEqual({
        ok: false,
        reason: "action-not-authorized",
      });
    });

    it("previews search availability without reserving delegation or consuming an approval", () => {
      const envelope = restrictedEnvelope({ actionClasses: ["workspace-read"] });
      const resolveCapabilityForDelegation = vi.fn(() => ({ ok: true as const, envelope }));
      const revalidateCapabilityForMutation = vi.fn(() => ({ ok: true as const, envelope }));
      const preview = createCodingToolAuthorityPreview(
        { resolveCapabilityForDelegation, revalidateCapabilityForMutation },
        runtimeContext,
      );

      expect(preview("capability", searchRequest)).toEqual({ ok: true });
      expect(resolveCapabilityForDelegation).not.toHaveBeenCalled();
    });
  });

  // #3413 F8: the CatalogToolBinder lifecycle/settlement primitives were unmounted production
  // code -- nothing outside packages/keiko-server/src/tool-catalog imported them, so no
  // tool-catalog.* line was ever emitted for a real dispatch. These three tests fail before the
  // facade/authority-port wiring in this change (createRuntimeCodingToolFacade threw
  // "catalogActivityLog is not a function" / never called it -- there was no such option) and pass
  // after it.
  describe("catalog facade bridge wiring (#3413 F8)", () => {
    const authority = {
      resolveCapabilityForDelegation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
      revalidateCapabilityForMutation: vi.fn(() => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      })),
    };

    it("does not read an unavailable context at construction when a registry is supplied", async () => {
      const workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-lazy-discovery-")));
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(runtimeContext().nowIso));
      try {
        let available = false;
        const contextProvider = vi.fn(() => {
          if (!available) throw new Error("context-not-ready-private");
          return { ...runtimeContext(), workspaceRoot: workspace };
        });
        const repositoryDiscover = vi.fn(discoveryPort(workspace).execute);
        const runtime = createRuntimeCodingToolFacade(
          authority,
          contextProvider,
          { ...governedPorts(), repositoryDiscover: { execute: repositoryDiscover } },
          { invocationRegistry: createCodingToolInvocationRegistry({ now: () => 0 }) },
        );
        expect(contextProvider).not.toHaveBeenCalled();

        available = true;
        await expect(
          runtime.execute({
            body: JSON.stringify({
              action: "discover",
              actionId: "lazy-context",
              idempotencyKey: "lazy-context",
              query: "needle",
              maxResults: 1,
            }),
            capability: "runtime-capability-secret",
          }),
        ).resolves.toMatchObject({ status: "completed" });
        expect(repositoryDiscover).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        rmSync(workspace, { recursive: true, force: true });
      }
    });

    it("emits real tool-catalog.* binding + settlement lines with a correlation id and no bodies for a real discover dispatch", async () => {
      const log = createBufferedServerLogSink();
      const repositoryDiscover = vi.fn(() =>
        Promise.resolve({
          status: "completed" as const,
          read: { text: "match.ts\n", byteCount: 9, digest: DIGEST, totalLines: 1 },
        }),
      );
      const runtime = createRuntimeCodingToolFacade(
        authority,
        () => ({ ...runtimeContext(), correlationId: "b".repeat(36) }),
        { ...governedPorts(), repositoryDiscover: { execute: repositoryDiscover } },
        { catalogActivityLog: log },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "discover",
          actionId: "discover-1",
          idempotencyKey: "discover-1",
          query: "top secret needle",
          maxResults: 5,
        }),
        capability: "runtime-capability-secret",
      });

      expect(result.status).toBe("completed");
      expect(repositoryDiscover).toHaveBeenCalledOnce();
      const catalogEvents = log.events.filter((event) => event.op.startsWith("tool-catalog."));
      expect(catalogEvents.map((event) => event.op)).toEqual([
        "tool-catalog.bind-ready",
        "tool-catalog.projection",
        "tool-catalog.invocation-started",
        "tool-catalog.invocation-settled",
      ]);
      for (const event of catalogEvents) {
        expect(event.correlationId).toBe("b".repeat(36));
        expect(JSON.stringify(event)).not.toContain("top secret needle");
      }
      const settled = catalogEvents[3]?.extra as Record<string, unknown>;
      expect(settled.status).toBe("completed");
    });

    it("preserves an escaped 65,536-byte read through the structured canonical result bound", async () => {
      const text = '"'.repeat(65_536);
      const repositoryRead = vi.fn(() =>
        Promise.resolve({
          status: "completed" as const,
          read: { text, byteCount: 65_536, digest: DIGEST, totalLines: 1 },
        }),
      );
      const runtime = createRuntimeCodingToolFacade(authority, runtimeContext, {
        ...governedPorts(),
        repositoryRead: { execute: repositoryRead },
      });

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "read",
          actionId: "read-max-window",
          idempotencyKey: "read-max-window",
          relativePath: "src/quoted.ts",
          startLine: 1,
          maxLines: 1,
        }),
        capability: "runtime-capability-secret",
      });

      expect(result).toMatchObject({
        status: "completed",
        read: { text, byteCount: 65_536 },
      });
      expect(repositoryRead).toHaveBeenCalledOnce();
    });

    it("fails closed before the handler runs when the catalog budget disposition denies the call", async () => {
      const log = createBufferedServerLogSink();
      const repositoryDiscover = vi.fn(() =>
        Promise.resolve({
          status: "completed" as const,
          read: { text: "x\n", byteCount: 1, digest: DIGEST, totalLines: 1 },
        }),
      );
      const runtime = createRuntimeCodingToolFacade(
        authority,
        runtimeContext,
        { ...governedPorts(), repositoryDiscover: { execute: repositoryDiscover } },
        {
          catalogActivityLog: log,
          catalogBudget: {
            available: () => false,
            reserve: () => {
              throw new Error("must not reserve when unavailable");
            },
            check: () => false,
            commit: () => undefined,
            release: () => undefined,
          },
        },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "discover",
          actionId: "discover-2",
          idempotencyKey: "discover-2",
          query: "needle",
          maxResults: 5,
        }),
        capability: "runtime-capability-secret",
      });

      expect(result).toEqual({ status: "denied", evidence: [] });
      expect(repositoryDiscover).not.toHaveBeenCalled();
      const settled = log.events.find((event) => event.op === "tool-catalog.invocation-settled");
      expect((settled?.extra as Record<string, unknown> | undefined)?.status).toBe("denied");
      expect((settled?.extra as Record<string, unknown> | undefined)?.reason).toBe(
        "budget-exhausted",
      );
    });

    it("records handler-failed and charges started governed work when the delegate throws", async () => {
      const log = createBufferedServerLogSink();
      const repositoryDiscover = vi.fn(() =>
        Promise.reject(new Error("discover blew up", { cause: new TypeError("private cause") })),
      );
      const runtime = createRuntimeCodingToolFacade(
        authority,
        runtimeContext,
        { ...governedPorts(), repositoryDiscover: { execute: repositoryDiscover } },
        { catalogActivityLog: log },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "discover",
          actionId: "discover-3",
          idempotencyKey: "discover-3",
          query: "needle",
          maxResults: 5,
        }),
        capability: "runtime-capability-secret",
      });

      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "failed" }],
      });
      expect(repositoryDiscover).toHaveBeenCalledOnce();
      const settled = log.events.find((event) => event.op === "tool-catalog.invocation-settled");
      const fields = settled?.extra as Record<string, unknown> | undefined;
      expect(fields?.status).toBe("failed");
      expect(fields?.reason).toBe("handler-failed");
      // ADR-0175 D6: started work consumes its reservation even when its result fails.
      expect(fields?.effectStarted).toBe(true);
      expect(fields?.budgetDisposition).toBe("committed");
      expect(fields?.frames).toEqual(
        expect.arrayContaining([
          expect.stringContaining("coding-runtime/codingToolAuthorityPort.test.ts:"),
        ]),
      );
      expect(fields?.causeChain).toEqual(["TypeError"]);
      expect(JSON.stringify(settled)).not.toContain("discover blew up");
      expect(JSON.stringify(settled)).not.toContain("private cause");
    });

    it("settles a second covered action family (verification) end to end, not only discover", async () => {
      const log = createBufferedServerLogSink();
      const verificationRunner = vi.fn(() => Promise.resolve({ status: "completed" as const }));
      const runtime = createRuntimeCodingToolFacade(
        authority,
        () => ({ ...runtimeContext(), correlationId: "c".repeat(36) }),
        { ...governedPorts(), verificationRunner: { execute: verificationRunner } },
        { catalogActivityLog: log },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "verification",
          actionId: "verify-1",
          idempotencyKey: "verify-1",
          verifierId: "typecheck",
        }),
        capability: "runtime-capability-secret",
      });

      expect(result.status).toBe("completed");
      expect(verificationRunner).toHaveBeenCalledOnce();
      const catalogEvents = log.events.filter((event) => event.op.startsWith("tool-catalog."));
      expect(catalogEvents.map((event) => event.op)).toEqual([
        "tool-catalog.bind-ready",
        "tool-catalog.projection",
        "tool-catalog.invocation-started",
        "tool-catalog.invocation-settled",
      ]);
      for (const event of catalogEvents) expect(event.correlationId).toBe("c".repeat(36));
      const started = catalogEvents[2]?.extra as Record<string, unknown>;
      expect(started.toolCanonicalId).toBe("keiko.verification.run");
    });

    // #3413 F8: `edit` is the one covered action whose real production path is `executeStagedEdit`
    // (a real invocation registry, exactly as `createRuntimeCodingToolFacade` always wires it), not
    // the plain-action path the other tests in this describe block exercise -- so this proves
    // coverage on the path production actually takes, not merely on `executePlainAction`.
    it("settles keiko.changeset.edit through the real staged-edit production path", async () => {
      const log = createBufferedServerLogSink();
      const registry = createCodingToolInvocationRegistry({ now: () => 0 });
      const editorChangeset = vi.fn(() => Promise.resolve({ status: "completed" as const }));
      const runtime = createRuntimeCodingToolFacade(
        authority,
        () => ({ ...runtimeContext(), correlationId: "d".repeat(36) }),
        { ...governedPorts(), editorChangeset: { execute: editorChangeset } },
        { invocationRegistry: registry, catalogActivityLog: log },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "edit",
          actionId: "catalog-edit",
          idempotencyKey: "catalog-edit-key",
          changeset: {
            edits: [{ file: "src/a.ts", oldString: "old", newString: "new", replaceAll: false }],
            deletions: [],
            renames: [],
            files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
            selectedFiles: ["src/a.ts"],
          },
        }),
        capability: "runtime-capability-secret",
      });

      expect(result.status).toBe("completed");
      expect(editorChangeset).toHaveBeenCalledOnce();
      const catalogEvents = log.events.filter((event) => event.op.startsWith("tool-catalog."));
      expect(catalogEvents.map((event) => event.op)).toEqual([
        "tool-catalog.bind-ready",
        "tool-catalog.projection",
        "tool-catalog.invocation-started",
        "tool-catalog.invocation-settled",
      ]);
      for (const event of catalogEvents) expect(event.correlationId).toBe("d".repeat(36));
      const started = catalogEvents[2]?.extra as Record<string, unknown>;
      expect(started.toolCanonicalId).toBe("keiko.changeset.edit");
    });

    // #3873 review: the run's maxPatchBytes used to be charged with what the model sent (six bytes
    // for `foo` -> `bar`), not with the diff Keiko applies. The materialized diff is charged against
    // the same authority record once it exists, before the editor sees the action; a charge the
    // budget refuses refuses the edit, and the editor never receives it.
    function materializedEditFixture(
      budgetAccepts: (usage: CodingWorkbenchRuntimeDelegationUsage) => boolean,
    ): {
      readonly runtime: ReturnType<typeof createRuntimeCodingToolFacade>;
      readonly usages: CodingWorkbenchRuntimeDelegationUsage[];
      readonly actions: EditorAgentAction[];
      readonly delegations: CodingRuntimeCapabilityDelegationInput[];
      readonly text: string;
      readonly log: ReturnType<typeof createBufferedServerLogSink>;
    } {
      const text = "foo\n".repeat(200);
      const context = { ...runtimeContext(), authorityExpiresAt: "2099-01-01T00:00:00.000Z" };
      const binding = {
        runId: context.runId,
        envelopeDigest: context.envelopeDigest,
        ...projectedWorkspace(liveFacts.binding),
        expiresAt: context.authorityExpiresAt,
      };
      const usages: CodingWorkbenchRuntimeDelegationUsage[] = [];
      const delegations: CodingRuntimeCapabilityDelegationInput[] = [];
      const actions: EditorAgentAction[] = [];
      const log = createBufferedServerLogSink();
      const authority = {
        resolveCapabilityForDelegation: vi.fn((input: CodingRuntimeCapabilityDelegationInput) => {
          usages.push(input.usage);
          delegations.push(input);
          return budgetAccepts(input.usage)
            ? { ok: true as const, envelope: fullyAuthorizedEnvelope }
            : { ok: false as const, reason: "authority-budget-exceeded" as const };
        }),
        revalidateCapabilityForMutation: vi.fn(() => ({
          ok: true as const,
          envelope: fullyAuthorizedEnvelope,
        })),
      };
      const ports = createCodingToolReadEditPorts({
        activityLog: log,
        secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: true as const, text }) },
        editorAgentClient: {
          action: (action) => {
            actions.push(action);
            return Promise.resolve({
              ok: true as const,
              value: {
                result: {
                  schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
                  actionId: action.actionId,
                  sessionId: action.sessionId,
                  status: "queued" as const,
                },
              },
            });
          },
        },
        resolveEditorActionContext: () => ({
          sessionId: "session-charge",
          authorityRef: { runId: binding.runId, envelopeDigest: binding.envelopeDigest },
          origin: "agent",
          workspaceId: binding.workspaceId,
          workspaceRootDigest: binding.workspaceRootDigest,
          expiresAt: binding.expiresAt,
        }),
        resolveRepositoryReadContext: () => binding,
        mutationLeaseCoordinator: {
          register: () => true,
          discard: () => true,
          waitForMutation: () => Promise.resolve("succeeded"),
        },
      });
      const runtime = createRuntimeCodingToolFacade(
        authority,
        () => context,
        { ...governedPorts(), editorChangeset: ports.editorChangeset },
        {
          invocationRegistry: createCodingToolInvocationRegistry({ now: () => 0 }),
          catalogActivityLog: log,
          reserveEditDelegation: true,
        },
      );
      return { runtime, usages, actions, delegations, text, log };
    }

    function replaceAllBody(text: string): string {
      return JSON.stringify({
        action: "edit",
        actionId: "edit-charge",
        idempotencyKey: "edit-charge-key",
        changeset: {
          edits: [{ file: "src/a.ts", oldString: "foo", newString: "bar", replaceAll: true }],
          deletions: [],
          renames: [],
          files: [{ file: "src/a.ts", expectedContentHash: secureWorkspaceTextDigest(text) }],
          selectedFiles: ["src/a.ts"],
        },
      });
    }

    it("charges the run's patch budget with the materialized diff of a replaceAll edit (#3873 review)", async () => {
      const fixture = materializedEditFixture(() => true);

      const result = await fixture.runtime.execute({
        body: replaceAllBody(fixture.text),
        capability: "runtime-capability-secret",
      });

      expect(result.status).toBe("completed");
      const patch = fixture.actions[0]?.changeset?.patch ?? "";
      const materializedBytes = Buffer.byteLength(patch, "utf8");
      expect(materializedBytes).toBeGreaterThan(1_000);
      expect(fixture.usages.map((usage) => usage.toolCalls)).toEqual([1, 0]);
      expect(fixture.usages.reduce((sum, usage) => sum + usage.patchBytes, 0)).toBe(
        materializedBytes,
      );
      expect(fixture.delegations[1]).toMatchObject({
        delegationId: expect.stringMatching(/^materialized-patch:[a-f0-9]{64}$/u) as string,
        idempotencyKey: expect.stringMatching(/^materialized-patch:[a-f0-9]{64}$/u) as string,
        usage: { toolCalls: 0 },
      });
    });

    it("refuses the edit before any editor action when the materialized diff does not fit the budget", async () => {
      const fixture = materializedEditFixture((usage) => usage.toolCalls === 1);

      const result = await fixture.runtime.execute({
        body: replaceAllBody(fixture.text),
        capability: "runtime-capability-secret",
      });

      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "LIMIT_EXCEEDED" }],
      });
      expect(fixture.actions).toEqual([]);
      expect(fixture.usages).toHaveLength(2);
      const refused = fixture.log.events.find(
        (event) => event.op === "coding-runtime.edit.refused",
      );
      expect(refused).toMatchObject({
        level: "warn",
        errorKind: "validation-failed",
        extra: {
          reasonCode: "LIMIT_EXCEEDED",
          replacementRefusal: "patch-budget-exhausted",
          editForm: "replacements",
        },
      });
    });

    it("denies a staged edit before the editor delegate ever runs when the catalog budget denies it", async () => {
      const log = createBufferedServerLogSink();
      const registry = createCodingToolInvocationRegistry({ now: () => 0 });
      const editorChangeset = vi.fn(() => Promise.resolve({ status: "completed" as const }));
      const runtime = createRuntimeCodingToolFacade(
        authority,
        runtimeContext,
        { ...governedPorts(), editorChangeset: { execute: editorChangeset } },
        {
          invocationRegistry: registry,
          catalogActivityLog: log,
          catalogBudget: {
            available: () => false,
            reserve: () => {
              throw new Error("must not reserve when unavailable");
            },
            check: () => false,
            commit: () => undefined,
            release: () => undefined,
          },
        },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "edit",
          actionId: "catalog-edit-denied",
          idempotencyKey: "catalog-edit-denied-key",
          changeset: {
            edits: [{ file: "src/a.ts", oldString: "old", newString: "new", replaceAll: false }],
            deletions: [],
            renames: [],
            files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
            selectedFiles: ["src/a.ts"],
          },
        }),
        capability: "runtime-capability-secret",
      });

      expect(result).toEqual({ status: "denied", evidence: [] });
      expect(editorChangeset).not.toHaveBeenCalled();
      const settled = log.events.find((event) => event.op === "tool-catalog.invocation-settled");
      expect((settled?.extra as Record<string, unknown> | undefined)?.status).toBe("denied");
      expect((settled?.extra as Record<string, unknown> | undefined)?.reason).toBe(
        "budget-exhausted",
      );
    });

    it("records handler-failed and charges started staged-edit work when the delegate throws", async () => {
      const log = createBufferedServerLogSink();
      const registry = createCodingToolInvocationRegistry({ now: () => 0 });
      const editorChangeset = vi.fn(() => Promise.reject(new Error("editor blew up")));
      const runtime = createRuntimeCodingToolFacade(
        authority,
        runtimeContext,
        { ...governedPorts(), editorChangeset: { execute: editorChangeset } },
        { invocationRegistry: registry, catalogActivityLog: log },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "edit",
          actionId: "catalog-edit-failed",
          idempotencyKey: "catalog-edit-failed-key",
          changeset: {
            edits: [{ file: "src/a.ts", oldString: "old", newString: "new", replaceAll: false }],
            deletions: [],
            renames: [],
            files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
            selectedFiles: ["src/a.ts"],
          },
        }),
        capability: "runtime-capability-secret",
      });

      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "failed" }],
      });
      expect(editorChangeset).toHaveBeenCalledOnce();
      const settled = log.events.find((event) => event.op === "tool-catalog.invocation-settled");
      const fields = settled?.extra as Record<string, unknown> | undefined;
      expect(fields?.status).toBe("failed");
      expect(fields?.reason).toBe("handler-failed");
      // ADR-0175 D6: started work consumes its reservation even when its result fails.
      expect(fields?.effectStarted).toBe(true);
      expect(fields?.budgetDisposition).toBe("committed");
      expect(JSON.stringify(settled)).not.toContain("editor blew up");
    });

    it("runs an action the catalog does not cover (command) unwrapped with one dispatch-unbound line", async () => {
      const log = createBufferedServerLogSink();
      const commandRunner = vi.fn(() => Promise.resolve({ status: "completed" as const }));
      const runtime = createRuntimeCodingToolFacade(
        authority,
        runtimeContext,
        { ...governedPorts(), commandRunner: { execute: commandRunner } },
        { catalogActivityLog: log },
      );

      const result = await runtime.execute({
        body: JSON.stringify({
          action: "command",
          actionId: "command-1",
          idempotencyKey: "command-1",
          commandId: "test",
        }),
        capability: "runtime-capability-secret",
      });

      expect(result.status).toBe("completed");
      expect(commandRunner).toHaveBeenCalledOnce();
      const catalogEvents = log.events.filter((event) => event.op.startsWith("tool-catalog."));
      expect(catalogEvents.map((event) => event.op)).toEqual(["tool-catalog.dispatch-unbound"]);
      expect(catalogEvents[0]?.extra).toEqual({
        completeness: "complete",
        loss: "none",
        action: "command",
      });
    });
  });
});

describe("private native snapshot constructor admission", () => {
  const authority = {
    resolveCapabilityForDelegation: (): {
      readonly ok: true;
      readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope;
    } => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }),
    revalidateCapabilityForMutation: (): {
      readonly ok: true;
      readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope;
    } => ({
      ok: true as const,
      envelope: fullyAuthorizedEnvelope,
    }),
  };
  it("keeps the private facet absent without its actual producer or canonical bridge", () => {
    expect(
      createRuntimeCodingToolFacade(authority, runtimeContext, governedPorts()).nativeTextRead,
    ).toBeUndefined();
    const producer = { readTextSnapshot: vi.fn() };
    expect(
      createRuntimeCodingToolFacade(authority, runtimeContext, governedPorts(), {
        nativeTextRead: producer,
        disableCatalogBridge: true,
      }).nativeTextRead,
    ).toBeUndefined();
    expect(producer.readTextSnapshot).not.toHaveBeenCalled();
  });

  it("captures the actual private producer once without changing the model execute method", async () => {
    const log = createBufferedServerLogSink();
    const original = {
      readTextSnapshot: vi.fn(() =>
        Promise.resolve({ ok: false as const, reason: "snapshot-unavailable" as const }),
      ),
    };
    const replacement = { readTextSnapshot: vi.fn() };
    let selected = original;
    const readSelection = vi.fn(() => selected);
    const facade = createRuntimeCodingToolFacade(authority, runtimeContext, governedPorts(), {
      get nativeTextRead() {
        return readSelection();
      },
      catalogActivityLog: log,
    });
    selected = replacement;
    expect(Object.isFrozen(facade.nativeTextRead)).toBe(true);
    const result = await facade.nativeTextRead?.readTextSnapshot({
      capability: "runtime-capability-secret",
      body: JSON.stringify({
        action: "read",
        actionId: "private-constructor",
        idempotencyKey: "private-constructor",
        relativePath: "src/a.ts",
      }),
    });
    expect(result).toEqual({ ok: false, reason: "snapshot-unavailable" });
    expect(original.readTextSnapshot).toHaveBeenCalledOnce();
    expect(replacement.readTextSnapshot).not.toHaveBeenCalled();
    expect(readSelection).toHaveBeenCalledOnce();
    expect(typeof facade.execute).toBe("function");
  });
  it("fails a technically unavailable private authority context closed with body-free evidence", async () => {
    const log = createBufferedServerLogSink();
    const diagnostics: unknown[] = [];
    const producer = { readTextSnapshot: vi.fn() };
    const facade = createRuntimeCodingToolFacade(
      authority,
      () => {
        throw new Error("PRIVATE_NATIVE_AUTHORITY_CONTEXT_SENTINEL");
      },
      governedPorts(),
      {
        nativeTextRead: producer,
        invocationRegistry: createCodingToolInvocationRegistry({ now: () => 0 }),
        catalogActivityLog: log,
        catalogDiagnostics: { record: (value): void => void diagnostics.push(value) },
      },
    );
    await expect(
      facade.nativeTextRead?.readTextSnapshot({
        capability: "runtime-capability-secret",
        body: JSON.stringify({
          action: "read",
          actionId: "private-context",
          idempotencyKey: "private-context",
          relativePath: "src/private.ts",
        }),
      }),
    ).resolves.toEqual({ ok: false, reason: "dispatch-refused" });
    expect(producer.readTextSnapshot).not.toHaveBeenCalled();
    expect(log.events).toMatchObject([
      {
        op: "coding-runtime.tool-result",
        extra: { actionKind: "read", state: "discarded", reason: "authority-resolution-failed" },
      },
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(JSON.stringify({ events: log.events, diagnostics })).not.toContain(
      "PRIVATE_NATIVE_AUTHORITY_CONTEXT_SENTINEL",
    );
    expect(JSON.stringify({ events: log.events, diagnostics })).not.toContain("src/private.ts");
  });
});

it.each(["late-bytes", "technical-rejection"] as const)(
  "retains the actual private native delegate after catalog cancellation: %s",
  async (outcome) => {
    let finish!: () => void;
    const producer = {
      readTextSnapshot: vi.fn(
        () =>
          new Promise<{
            readonly ok: true;
            readonly text: string;
            readonly info: {
              readonly type: "file";
              readonly size: number;
              readonly mtimeMs: number;
            };
          }>((resolve, reject) => {
            finish = (): void => {
              if (outcome === "technical-rejection")
                reject(new Error("PRIVATE_LATE_NATIVE_FAILURE"));
              else
                resolve({
                  ok: true,
                  text: "PRIVATE_LATE_NATIVE_BYTES",
                  info: { type: "file", size: 25, mtimeMs: 0 },
                });
            };
          }),
      ),
    };
    const authority: Parameters<typeof createRuntimeCodingToolFacade>[0] = {
      resolveCapabilityForDelegation: () => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      }),
      revalidateCapabilityForMutation: () => ({
        ok: true as const,
        envelope: fullyAuthorizedEnvelope,
      }),
    };
    const log = createBufferedServerLogSink();
    const registry = createCodingToolInvocationRegistry({ now: () => 0 });
    const diagnostics: unknown[] = [];
    let contextUnavailable = false;
    const facade = createRuntimeCodingToolFacade(
      authority,
      () => {
        if (contextUnavailable) throw new Error("PRIVATE_CONTEXT_AFTER_PRODUCER");
        return { ...runtimeContext(), correlationId: "native-producer-correlation" };
      },
      governedPorts(),
      {
        nativeTextRead: producer,
        invocationRegistry: registry,
        catalogActivityLog: log,
        catalogDiagnostics: {
          record: (record): void => {
            diagnostics.push(record);
          },
        },
      },
    );
    const abort = new AbortController();
    let returned = false;
    const pending = facade.nativeTextRead
      ?.readTextSnapshot({
        capability: "runtime-capability-secret",
        signal: abort.signal,
        body: JSON.stringify({
          action: "read",
          actionId: "private-held-delegate",
          idempotencyKey: "private-held-delegate",
          relativePath: "fixture.ts",
        }),
      })
      .then((result) => {
        returned = true;
        return result;
      });
    try {
      await vi.waitFor(() => {
        expect(producer.readTextSnapshot).toHaveBeenCalledOnce();
      });
      abort.abort();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(
        log.events.some(
          (event) =>
            event.op === "tool-catalog.invocation-settled" && event.extra?.status === "cancelled",
        ),
      ).toBe(true);
      expect(returned).toBe(false);
      contextUnavailable = outcome === "technical-rejection";
      finish();
      expect(await pending).toEqual({ ok: false, reason: "dispatch-refused" });
      if (outcome === "technical-rejection") {
        const failure = log.events.find(
          (event) => event.extra?.reason === "native-producer-failed",
        );
        expect(failure).toMatchObject({
          op: "coding-runtime.tool-result",
          correlationId: "native-producer-correlation",
          errorKind: "unavailable",
          extra: { reason: "native-producer-failed", state: "discarded" },
        });
        expect(diagnostics).toContainEqual(
          expect.objectContaining({
            correlationId: "native-producer-correlation",
          }),
        );
      }
      expect(JSON.stringify({ events: log.events, diagnostics })).not.toMatch(
        /PRIVATE_LATE_NATIVE/u,
      );
    } finally {
      finish();
      await pending;
      registry.dispose();
    }
  },
);

function nativeInvocationAuthorityFixture(nativeFileIO?: GovernedNativeFileIO): {
  readonly facet: NonNullable<
    NonNullable<ReturnType<typeof createRuntimeCodingToolFacade>["nativeTextRead"]>["invocations"]
  >;
  readonly producer: ReturnType<typeof vi.fn>;
  readonly charges: ReturnType<typeof vi.fn>;
  readonly settles: ReturnType<typeof vi.fn>;
  readonly readGetter: ReturnType<typeof vi.fn>;
  readonly registry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
} {
  const log = createBufferedServerLogSink();
  const registry = createCodingToolInvocationRegistry({ now: () => 0 });
  const producer = vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      text: "PRIVATE_NATIVE_IO",
      info: { type: "file" as const, size: 17, mtimeMs: 0 },
    }),
  );
  const readGetter = vi.fn();
  const settles = vi.fn();
  const charges = vi.fn((): { readonly check: () => boolean; readonly settle: typeof settles } => ({
    check: () => true,
    settle: settles,
  }));
  const authority: Parameters<typeof createRuntimeCodingToolFacade>[0] = {
    resolveCapabilityForDelegation: () => ({ ok: true, envelope: fullyAuthorizedEnvelope }),
    revalidateCapabilityForMutation: () => ({ ok: true, envelope: fullyAuthorizedEnvelope }),
  };
  const facade = createRuntimeCodingToolFacade(authority, runtimeContext, governedPorts(), {
    nativeFileIO,
    nativeTextRead: {
      get readTextSnapshot(): typeof producer {
        readGetter();
        if (readGetter.mock.calls.length > 1) throw new TypeError("PRIVATE_SECOND_PRODUCER_GETTER");
        return producer;
      },
    },
    invocationRegistry: registry,
    catalogActivityLog: log,
    ciRepairBudget: {
      admitTool: charges,
      admitModelCall: () => ({ accepted: true }),
      observed: () => undefined,
    },
  });
  const facet = facade.nativeTextRead?.invocations;
  if (facet === undefined) throw new TypeError("Expected private native invocation facet");
  return { facet, producer, charges, settles, readGetter, registry, log };
}

function originalReadBeginInput(): import("./codingToolFacadePorts.js").CodingToolNativeReadBeginInput {
  return {
    capability: "runtime-capability-secret",
    body: JSON.stringify({
      action: "read",
      relativePath: "fixture.ts",
      actionId: "native-original",
      idempotencyKey: "native-original",
    }),
    context: { sessionID: "session", messageID: "message", id: "call", agent: "build" },
  };
}

it("retains one CI lease across target and instruction reads, settling only at canonical completion", async () => {
  const f = nativeInvocationAuthorityFixture();
  try {
    const begun = await f.facet.begin(originalReadBeginInput());
    expect(begun.ok).toBe(true);
    if (!begun.ok) throw new TypeError("Expected admitted native invocation");
    for (const ordinal of [1, 2, 3])
      expect(
        (await f.facet.readTextSnapshot(begun.identity, { ordinal, relativePath: "fixture.ts" }))
          .ok,
      ).toBe(true);
    expect(f.charges).toHaveBeenCalledOnce();
    expect(f.settles).not.toHaveBeenCalled();
    expect(f.producer).toHaveBeenCalledTimes(3);
    expect(f.readGetter).toHaveBeenCalledOnce();
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
    await begun.settled;
    expect(f.settles).toHaveBeenCalledOnce();
    expect(
      f.log.events.filter((event) => event.op === "tool-catalog.invocation-settled"),
    ).toHaveLength(1);
    expect(JSON.stringify(f.log.events)).not.toContain("PRIVATE_NATIVE_IO");
  } finally {
    f.registry.dispose();
  }
});

it("records an original-read child failure without exposing its body and releases its parent at terminal settlement", async () => {
  const f = nativeInvocationAuthorityFixture();
  f.producer.mockRejectedValueOnce(new Error("PRIVATE_NATIVE_CHILD_FAILURE"));
  try {
    const begun = await f.facet.begin(originalReadBeginInput());
    if (!begun.ok) throw new TypeError("Expected admitted native invocation");
    expect(
      await f.facet.readTextSnapshot(begun.identity, { ordinal: 1, relativePath: "fixture.ts" }),
    ).toEqual({ ok: false, reason: "dispatch-refused" });
    expect(f.settles).not.toHaveBeenCalled();
    expect(await f.facet.close(begun.identity, "failed")).toBe(false);
    await begun.settled;
    expect(f.settles).toHaveBeenCalledOnce();
    expect(
      f.log.events.filter((event) => event.extra?.reason === "native-producer-failed"),
    ).toMatchObject([
      {
        op: "coding-runtime.tool-result",
        correlationId: "run-authority-a",
        extra: {
          actionKind: "read",
          state: "discarded",
          reason: "native-producer-failed",
        },
      },
    ]);
    expect(JSON.stringify(f.log.events)).not.toMatch(/PRIVATE_NATIVE_CHILD_FAILURE|fixture\.ts/u);
  } finally {
    f.registry.dispose();
  }
});

it.each(["accessor", "inherited", "symbol", "authority-claim", "header", "invalid-limit"] as const)(
  "refuses %s original context or authority input before physical work",
  async (kind) => {
    const f = nativeInvocationAuthorityFixture();
    const base = originalReadBeginInput();
    const accessor = vi.fn(() => "PRIVATE_ACCESSOR");
    const context = { ...base.context };
    let input: import("./codingToolFacadePorts.js").CodingToolNativeReadBeginInput = {
      ...base,
      context,
    };
    if (kind === "accessor") Object.defineProperty(context, "id", { get: accessor });
    else if (kind === "inherited") Object.setPrototypeOf(context, { PRIVATE_INHERITED: true });
    else if (kind === "symbol") Object.assign(context, { [Symbol("PRIVATE_SYMBOL")]: true });
    else if (kind === "authority-claim") input = { ...input, authority: "forged" } as typeof input;
    else if (kind === "header") input = { ...input, headers: new Headers() };
    else input = { ...input, limit: -1 };
    try {
      expect(await f.facet.begin(input)).toEqual({ ok: false, reason: "invalid-request" });
      expect(accessor).not.toHaveBeenCalled();
      expect(f.charges).not.toHaveBeenCalled();
      expect(f.producer).not.toHaveBeenCalled();
    } finally {
      f.registry.dispose();
    }
  },
);

it("refuses forged identities and packet replay while retaining the real current parent", async () => {
  const f = nativeInvocationAuthorityFixture();
  try {
    const begun = await f.facet.begin(originalReadBeginInput());
    if (!begun.ok) throw new TypeError("Expected admitted native invocation");
    const packet = { ordinal: 1, relativePath: "fixture.ts" };
    expect(
      (await f.facet.readTextSnapshot({ ...begun.identity, invocationId: "forged" }, packet)).ok,
    ).toBe(false);
    expect((await f.facet.readTextSnapshot(begun.identity, packet)).ok).toBe(true);
    expect((await f.facet.readTextSnapshot(begun.identity, packet)).ok).toBe(false);
    expect(
      (await f.facet.readTextSnapshot(begun.identity, { ...packet, relativePath: "other.ts" })).ok,
    ).toBe(false);
    for (const relativePath of ["../escape", ".env", "/absolute", "a".repeat(513)])
      expect(
        (await f.facet.readTextSnapshot(begun.identity, { ordinal: 2, relativePath })).ok,
      ).toBe(false);
    expect(f.producer).toHaveBeenCalledOnce();
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
    expect(
      (await f.facet.readTextSnapshot(begun.identity, { ordinal: 3, relativePath: "fixture.ts" }))
        .ok,
    ).toBe(false);
    expect(await f.facet.begin(originalReadBeginInput())).toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.producer).toHaveBeenCalledOnce();
    expect(f.charges).toHaveBeenCalledOnce();
    const discarded = f.log.events.filter(
      (event) => event.op === "coding-runtime.tool-result" && event.extra?.reason === "denied",
    );
    expect(discarded.length).toBeGreaterThanOrEqual(3);
    expect(
      expectActivityLogProof(
        "coding-runtime.tool-result.emitted-line",
        formatActivityLogProofLine(discarded[0] ?? {}),
      ),
    ).toMatchObject({ actionKind: "read", state: "discarded", reason: "denied" });
    expect(JSON.stringify(discarded)).not.toMatch(/fixture\.ts|other\.ts|forged/u);
  } finally {
    f.registry.dispose();
  }
});

it("owns original native context and body before admission awaits, while refusing accessor child packets without reading them", async () => {
  const f = nativeInvocationAuthorityFixture();
  const input = originalReadBeginInput();
  const context = { ...input.context };
  const body = Buffer.from(input.body);
  const pending = f.facet.begin({ ...input, context, body });
  context.id = "PRIVATE_MUTATED_NATIVE_CONTEXT";
  body.fill(0);
  try {
    const begun = await pending;
    if (!begun.ok) throw new TypeError("Expected captured native invocation");
    const getter = vi.fn(() => "fixture.ts");
    const packet = Object.defineProperty({ ordinal: 1 }, "relativePath", { get: getter }) as {
      readonly ordinal: number;
      readonly relativePath: string;
    };
    expect(await f.facet.readTextSnapshot(begun.identity, packet)).toEqual({
      ok: false,
      reason: "invalid-request",
    });
    expect(getter).not.toHaveBeenCalled();
    expect(f.producer).not.toHaveBeenCalled();
    const forged = Object.defineProperty({ ...begun.identity }, "invocationId", { get: getter });
    expect(f.facet.signalFor(forged)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    expect(
      (await f.facet.readTextSnapshot(begun.identity, { ordinal: 1, relativePath: "fixture.ts" }))
        .ok,
    ).toBe(true);
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
    expect(f.readGetter).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.log.events)).not.toContain("PRIVATE_MUTATED_NATIVE_CONTEXT");
    expect(JSON.stringify(f.log.events)).not.toContain("PRIVATE_SECOND_PRODUCER_GETTER");
  } finally {
    f.registry.dispose();
  }
});

it.each([
  { relativePath: "long-segment/".repeat(50) + "é.ts", offset: 1, limit: 2000 },
  { relativePath: "", offset: 0, limit: 0 },
  { relativePath: "fixture.ts", offset: 0, limit: 0 },
])("admits the original native path/page facts without the public text cap: %j", async (facts) => {
  const f = nativeInvocationAuthorityFixture();
  const original = originalReadBeginInput();
  const input = {
    ...original,
    body: JSON.stringify({
      action: "read",
      relativePath: facts.relativePath,
      actionId: "original-native-path",
      idempotencyKey: "original-native-path",
    }),
    offset: facts.offset,
    limit: facts.limit,
  };
  try {
    const begun = await f.facet.begin(input);
    expect(begun.ok).toBe(true);
    if (!begun.ok) throw new TypeError("Expected original native path admission");
    expect(f.charges).toHaveBeenCalledOnce();
    expect(f.producer).not.toHaveBeenCalled();
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
  } finally {
    f.registry.dispose();
  }
});

function nativeFileAuthorityFixture(): ReturnType<typeof nativeInvocationAuthorityFixture> & {
  readonly io: GovernedNativeFileIO;
  readonly read: ReturnType<typeof vi.fn<GovernedNativeFileIO["readBytes"]>>;
  readonly stat: ReturnType<typeof vi.fn<GovernedNativeFileIO["stat"]>>;
  readonly list: ReturnType<typeof vi.fn<GovernedNativeFileIO["list"]>>;
} {
  const info = { type: "file" as const, size: 5, mtimeMs: 0 };
  const read = vi.fn<GovernedNativeFileIO["readBytes"]>(() =>
    Promise.resolve({ ok: true, bytes: Buffer.from([137, 80, 78, 71, 255]), info }),
  );
  const stat = vi.fn<GovernedNativeFileIO["stat"]>(() => Promise.resolve({ ok: true, info }));
  const list = vi.fn<GovernedNativeFileIO["list"]>(() =>
    Promise.resolve({
      ok: true,
      info: { ...info, type: "directory" },
      entries: [{ name: "fixture.ts", type: "file" }],
    }),
  );
  const io = { readBytes: read, stat, list };
  return { ...nativeInvocationAuthorityFixture(io), io, read, stat, list };
}

async function beginFileAuthorityRead(
  f: ReturnType<typeof nativeFileAuthorityFixture>,
): Promise<
  Extract<
    import("./codingToolFacadePorts.js").CodingToolNativeReadBeginResult,
    { readonly ok: true }
  >
> {
  const begun = await f.facet.begin(originalReadBeginInput());
  if (!begun.ok) throw new TypeError("Expected original Read parent");
  return begun;
}

it("owns bytes, metadata, directory and instruction IO under one actual canonical CI lease", async () => {
  const f = nativeFileAuthorityFixture();
  try {
    const begun = await beginFileAuthorityRead(f);
    const io = f.facet.fileIO;
    if (io === undefined) throw new TypeError("Expected private native file primitives");
    const target = { ordinal: 1, relativePath: "fixture.png", purpose: "native-tool-io" as const };
    expect(await io.readBytes(begun.identity, target)).toMatchObject({
      ok: true,
      bytes: Buffer.from([137, 80, 78, 71, 255]),
    });
    expect(await io.stat(begun.identity, { ...target, ordinal: 2 })).toMatchObject({ ok: true });
    expect(
      await io.list(begun.identity, { ...target, ordinal: 3, relativePath: "" }),
    ).toMatchObject({
      ok: true,
      entries: [{ name: "fixture.ts", type: "file" }],
    });
    expect(
      await io.readBytes(begun.identity, {
        ...target,
        ordinal: 4,
        relativePath: "deep/AGENTS.md",
        purpose: "native-instructions",
        range: { offset: 0, length: 0 },
      }),
    ).toMatchObject({ ok: true });
    expect(f.charges).toHaveBeenCalledOnce();
    expect(f.settles).not.toHaveBeenCalled();
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.stat).toHaveBeenCalledOnce();
    expect(f.list).toHaveBeenCalledOnce();
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
    await begun.settled;
    expect(f.settles).toHaveBeenCalledOnce();
    expect(f.facet.signalFor(begun.identity)).toBeUndefined();
    expect(JSON.stringify(f.log.events)).not.toMatch(/fixture\.png|AGENTS\.md/u);
  } finally {
    f.registry.dispose();
  }
});

it.each(["duplicate", "operation", "range", "purpose", "path"] as const)(
  "refuses %s packet reuse without a second physical effect",
  async (fault) => {
    const f = nativeFileAuthorityFixture();
    try {
      const begun = await beginFileAuthorityRead(f);
      const io = f.facet.fileIO;
      if (io === undefined) throw new TypeError("Expected native file primitives");
      const packet = {
        ordinal: 1,
        relativePath: "fixture.ts",
        purpose: "native-tool-io" as const,
        range: { offset: 1, length: 2 },
      };
      expect((await io.readBytes(begun.identity, packet)).ok).toBe(true);
      let result;
      if (fault === "operation") {
        const { range: _range, ...metadata } = packet;
        result = await io.stat(begun.identity, metadata);
      } else {
        result = await io.readBytes(begun.identity, {
          ...packet,
          ...(fault === "range" ? { range: { offset: 2, length: 2 } } : {}),
          ...(fault === "path" ? { relativePath: "other.ts" } : {}),
          ...(fault === "purpose" ? { purpose: "native-instructions" } : {}),
        });
      }
      expect(result).toEqual({ ok: false, reason: "dispatch-refused" });
      expect(f.read).toHaveBeenCalledOnce();
      expect(f.stat).not.toHaveBeenCalled();
      expect(f.charges).toHaveBeenCalledOnce();
      expect(await f.facet.close(begun.identity, "completed")).toBe(true);
    } finally {
      f.registry.dispose();
    }
  },
);

it("owns each primitive packet before awaiting and refuses accessor range/authority data", async () => {
  const f = nativeFileAuthorityFixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.read.getMockImplementation();
  f.read.mockImplementationOnce(async (request, signal, guard) => {
    await held;
    if (original === undefined) throw new TypeError("Expected primitive fixture");
    return original(request, signal, guard);
  });
  try {
    const begun = await beginFileAuthorityRead(f);
    const io = f.facet.fileIO;
    if (io === undefined) throw new TypeError("Expected native file primitives");
    const packet = {
      ordinal: 1,
      relativePath: "fixture.ts",
      purpose: "native-tool-io" as const,
      range: { offset: 0, length: 1 },
    };
    const reading = io.readBytes(begun.identity, packet);
    packet.relativePath = "PRIVATE_MUTATED_PATH";
    packet.range.offset = 3;
    release();
    expect((await reading).ok).toBe(true);
    expect(f.read.mock.calls[0]?.[0]).toEqual({
      ordinal: 1,
      relativePath: "fixture.ts",
      purpose: "native-tool-io",
      range: { offset: 0, length: 1 },
    });
    const getter = vi.fn(() => 0);
    const range = Object.defineProperty({ offset: 0, length: 1 }, "offset", { get: getter });
    expect(await io.readBytes(begun.identity, { ...packet, ordinal: 2, range })).toEqual({
      ok: false,
      reason: "invalid-request",
    });
    expect(getter).not.toHaveBeenCalled();
    expect(f.read).toHaveBeenCalledOnce();
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
  } finally {
    release();
    f.registry.dispose();
  }
});

it("keeps actual private byte work pending after parent cancellation and withholds late bytes", async () => {
  const f = nativeFileAuthorityFixture();
  let release!: (result: Awaited<ReturnType<GovernedNativeFileIO["readBytes"]>>) => void;
  const physical = new Promise<Awaited<ReturnType<GovernedNativeFileIO["readBytes"]>>>(
    (resolve) => {
      release = resolve;
    },
  );
  f.read.mockImplementationOnce(() => physical);
  const abort = new AbortController();
  try {
    const begun = await f.facet.begin({ ...originalReadBeginInput(), signal: abort.signal });
    if (!begun.ok || f.facet.fileIO === undefined) throw new TypeError("Expected private Read");
    const reading = f.facet.fileIO.readBytes(begun.identity, {
      ordinal: 1,
      relativePath: "fixture.png",
      purpose: "native-tool-io",
    });
    await vi.waitFor(() => {
      expect(f.read).toHaveBeenCalledOnce();
    });
    abort.abort();
    expect(f.facet.signalFor(begun.identity)).toBeUndefined();
    expect(f.settles).not.toHaveBeenCalled();
    const bytes = Buffer.from("PRIVATE_LATE_NATIVE_BYTES");
    release({ ok: true, bytes, info: { type: "file", size: bytes.length, mtimeMs: 0 } });
    expect(await reading).toEqual({ ok: false, reason: "dispatch-refused" });
    expect(bytes).toEqual(Buffer.alloc(bytes.length));
    await begun.settled;
    expect(f.settles).toHaveBeenCalledOnce();
    expect(f.settles).toHaveBeenLastCalledWith({ status: "failed" });
  } finally {
    release({ ok: false, reason: "cancelled" });
    f.registry.dispose();
  }
});

it("captures every supplied private native producer getter only once", async () => {
  const f = nativeFileAuthorityFixture();
  const getters = [vi.fn(), vi.fn(), vi.fn()];
  const io = Object.defineProperties(
    {},
    Object.fromEntries(
      (["readBytes", "stat", "list"] as const).map((method, index) => [
        method,
        {
          get: (): GovernedNativeFileIO[typeof method] => {
            const getter = getters[index];
            getter?.();
            if (getter?.mock.calls.length !== 1)
              throw new TypeError("Repeated private producer getter");
            return f.io[method].bind(f.io);
          },
        },
      ]),
    ),
  ) as GovernedNativeFileIO;
  const captured = nativeInvocationAuthorityFixture(io);
  try {
    const begun = await captured.facet.begin(originalReadBeginInput());
    if (!begun.ok || captured.facet.fileIO === undefined) throw new TypeError("Expected Read");
    expect(
      (
        await captured.facet.fileIO.stat(begun.identity, {
          ordinal: 1,
          relativePath: "fixture.ts",
          purpose: "native-tool-io",
        })
      ).ok,
    ).toBe(true);
    for (const getter of getters) expect(getter).toHaveBeenCalledOnce();
    expect(await captured.facet.close(begun.identity, "completed")).toBe(true);
  } finally {
    captured.registry.dispose();
    f.registry.dispose();
  }
});

it.each([
  { relativePath: "../outside.ts" },
  { relativePath: "/outside.ts" },
  { relativePath: ".env" },
  { relativePath: ".git/config" },
  { relativePath: "a".repeat(4097) },
  { relativePath: "é".repeat(2049) },
  { relativePath: "nul\u0000file" },
  { relativePath: "d/".repeat(64) + "file" },
  { purpose: "arbitrary" },
  { authority: "forged" },
  { range: { offset: -1, length: 1 } },
  { range: { offset: 0, length: 64 * 1024 * 1024 + 1 } },
  { range: { offset: Number.MAX_SAFE_INTEGER, length: 1 } },
  { range: { offset: 0.5, length: 1 } },
] as const)("refuses malformed private primitive before physical IO (%#)", async (change) => {
  const f = nativeFileAuthorityFixture();
  try {
    const begun = await beginFileAuthorityRead(f);
    const io = f.facet.fileIO;
    if (io === undefined) throw new TypeError("Expected native file primitives");
    const packet = { ordinal: 1, relativePath: "fixture.ts", purpose: "native-tool-io", ...change };
    expect(
      await io.readBytes(begun.identity, packet as Parameters<typeof io.readBytes>[1]),
    ).toEqual({
      ok: false,
      reason: "invalid-request",
    });
    expect(f.read).not.toHaveBeenCalled();
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
  } finally {
    f.registry.dispose();
  }
});

it("refuses private metadata ranges and forged or terminal parents before any physical IO", async () => {
  const f = nativeFileAuthorityFixture();
  try {
    const begun = await beginFileAuthorityRead(f);
    const io = f.facet.fileIO;
    if (io === undefined) throw new TypeError("Expected native file primitives");
    const packet = { ordinal: 1, relativePath: "fixture.ts", purpose: "native-tool-io" as const };
    for (const method of [io.stat.bind(io), io.list.bind(io)])
      expect(await method(begun.identity, { ...packet, range: { offset: 0, length: 0 } })).toEqual({
        ok: false,
        reason: "invalid-request",
      });
    expect(await io.readBytes({ ...begun.identity, invocationId: "forged" }, packet)).toMatchObject(
      { ok: false },
    );
    expect(await f.facet.close(begun.identity, "completed")).toBe(true);
    await begun.settled;
    expect(await io.readBytes(begun.identity, packet)).toMatchObject({ ok: false });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.stat).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
  } finally {
    f.registry.dispose();
  }
});

it("emits the existing body-free failure proof for rejected real private byte work", async () => {
  const f = nativeFileAuthorityFixture();
  f.read.mockRejectedValueOnce(new Error("PRIVATE_NATIVE_BYTE_REJECTION_SENTINEL"));
  try {
    const begun = await beginFileAuthorityRead(f);
    const io = f.facet.fileIO;
    if (io === undefined) throw new TypeError("Expected native file primitives");
    expect(
      await io.readBytes(begun.identity, {
        ordinal: 1,
        relativePath: "fixture.ts",
        purpose: "native-tool-io",
      }),
    ).toEqual({ ok: false, reason: "dispatch-refused" });
    const failure = f.log.events.find((event) => event.op === "coding-runtime.tool-result");
    expect(
      expectActivityLogProof(
        "coding-runtime.tool-result.emitted-line",
        formatActivityLogProofLine(failure ?? {}),
      ),
    ).toMatchObject({
      actionKind: "read",
      state: "discarded",
      reason: "native-producer-failed",
    });
    expect(JSON.stringify(f.log.events)).not.toContain("PRIVATE_NATIVE_BYTE_REJECTION_SENTINEL");
    expect(await f.facet.close(begun.identity, "failed")).toBe(false);
    await begun.settled;
    expect(f.settles).toHaveBeenCalledOnce();
  } finally {
    f.registry.dispose();
  }
});

describe("private original-read request and failure boundaries", () => {
  it.each(['{"action":"read"', "{}"])(
    "classifies malformed begin %s before any authority or producer work",
    async (body) => {
      const f = nativeInvocationAuthorityFixture();
      try {
        expect(await f.facet.begin({ ...originalReadBeginInput(), body })).toEqual({
          ok: false,
          reason: "invalid-request",
        });
        expect(f.charges).not.toHaveBeenCalled();
        expect(f.producer).not.toHaveBeenCalled();
        expect(
          f.log.events.filter((event) => event.op === "tool-catalog.dispatch-unbound"),
        ).toHaveLength(1);
        expect(
          f.log.events.some((event) => event.extra?.reason === "authority-resolution-failed"),
        ).toBe(false);
      } finally {
        f.registry.dispose();
      }
    },
  );

  it("preserves an unexpected parser fault as a body-free technical failure", async () => {
    const f = nativeInvocationAuthorityFixture();
    const input = originalReadBeginInput();
    const parse = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new TypeError("PRIVATE_NATIVE_PARSE_FAULT");
    });
    try {
      expect(await f.facet.begin(input)).toEqual({ ok: false, reason: "dispatch-refused" });
      expect(f.charges).not.toHaveBeenCalled();
      expect(f.producer).not.toHaveBeenCalled();
      expect(f.log.events.find((event) => event.op === "coding-runtime.tool-result")).toMatchObject(
        { errorKind: "unavailable", extra: { reason: "authority-resolution-failed" } },
      );
      expect(JSON.stringify(f.log.events)).not.toContain("PRIVATE_NATIVE_PARSE_FAULT");
    } finally {
      parse.mockRestore();
      f.registry.dispose();
    }
  });

  it.each(["actionId", "idempotencyKey"] as const)(
    "rejects over-unit %s before CI admission while retaining matching boundary identities",
    async (field) => {
      for (const value of ["a".repeat(257), "a".repeat(300), "漢".repeat(256)]) {
        const f = nativeInvocationAuthorityFixture();
        const input = originalReadBeginInput();
        try {
          expect(
            await f.facet.begin({
              ...input,
              body: JSON.stringify({
                action: "read",
                relativePath: "fixture.ts",
                actionId: "native-original",
                idempotencyKey: "native-original",
                [field]: value,
              }),
            }),
          ).toEqual({ ok: false, reason: "invalid-request" });
          expect(f.charges).not.toHaveBeenCalled();
          expect(f.producer).not.toHaveBeenCalled();
        } finally {
          f.registry.dispose();
        }
      }
      for (const value of ["a".repeat(256), "é".repeat(256), "😀".repeat(128)]) {
        const f = nativeInvocationAuthorityFixture();
        try {
          const begun = await f.facet.begin({
            ...originalReadBeginInput(),
            body: JSON.stringify({
              action: "read",
              relativePath: "fixture.ts",
              actionId: "native-original",
              idempotencyKey: "native-original",
              [field]: value,
            }),
          });
          expect(begun.ok).toBe(true);
          if (!begun.ok) throw new TypeError("Expected valid boundary identity");
          expect(await f.facet.close(begun.identity, "completed")).toBe(true);
          await begun.settled;
          expect(f.charges).toHaveBeenCalledOnce();
          expect(f.settles).toHaveBeenCalledOnce();
        } finally {
          f.registry.dispose();
        }
      }
    },
  );

  it("records genuine child packet capacity as unavailable while replay and closed parents remain denied", async () => {
    const f = nativeInvocationAuthorityFixture();
    try {
      const begun = await f.facet.begin(originalReadBeginInput());
      if (!begun.ok) throw new TypeError("Expected admitted native invocation");
      let accepted = 0;
      for (let ordinal = 1; ordinal <= 2_049; ordinal++) {
        const result = await f.facet.readTextSnapshot(begun.identity, {
          ordinal,
          relativePath: "fixture.ts",
        });
        if (!result.ok) {
          expect(result.reason).toBe("busy");
          break;
        }
        accepted++;
      }
      expect(accepted).toBe(2_048);
      expect(f.producer).toHaveBeenCalledTimes(accepted);
      const capacity = f.log.events.at(-1);
      expect(capacity).toMatchObject({
        op: "coding-runtime.tool-result",
        correlationId: "run-authority-a",
        errorKind: "unavailable",
        extra: { actionKind: "read", state: "discarded", reason: "unavailable" },
      });
      expect(
        expectActivityLogProof(
          "coding-runtime.tool-result.emitted-line",
          formatActivityLogProofLine(capacity ?? {}),
        ),
      ).toMatchObject({
        reason: "unavailable",
        errorKind: "unavailable",
        correlationId: "run-authority-a",
      });
      for (const packet of [
        { ordinal: 1, relativePath: "fixture.ts" },
        { ordinal: 1, relativePath: "other.ts" },
      ]) {
        expect(await f.facet.readTextSnapshot(begun.identity, packet)).toEqual({
          ok: false,
          reason: "dispatch-refused",
        });
        expect(f.log.events.at(-1)).toMatchObject({
          errorKind: "authority-denied",
          extra: { reason: "denied" },
        });
      }
      expect(await f.facet.close(begun.identity, "completed")).toBe(true);
      await begun.settled;
      expect(
        await f.facet.readTextSnapshot(begun.identity, {
          ordinal: 2_049,
          relativePath: "fixture.ts",
        }),
      ).toEqual({ ok: false, reason: "dispatch-refused" });
      expect(f.log.events.at(-1)).toMatchObject({
        errorKind: "authority-denied",
        extra: { reason: "denied" },
      });
      expect(f.charges).toHaveBeenCalledOnce();
      expect(f.settles).toHaveBeenCalledOnce();
      expect(f.producer).toHaveBeenCalledTimes(accepted);
    } finally {
      f.registry.dispose();
    }
  });
});

it.each(["context", "producer"] as const)(
  "records an undefined %s failure exactly once at its actual stage",
  async (stage) => {
    const log = createBufferedServerLogSink();
    const diagnostics: unknown[] = [];
    const producer = { readTextSnapshot: vi.fn().mockRejectedValue(undefined) };
    const delegated = vi.fn(() => ({ ok: true as const, envelope: fullyAuthorizedEnvelope }));
    const authority: Parameters<typeof createRuntimeCodingToolFacade>[0] = {
      resolveCapabilityForDelegation: delegated,
      revalidateCapabilityForMutation: () => ({ ok: true, envelope: fullyAuthorizedEnvelope }),
    };
    const contextFailure = (error: unknown): never => {
      throw error;
    };
    const context = (): ReturnType<typeof runtimeContext> & { readonly correlationId: string } => {
      if (stage === "context") contextFailure(undefined);
      return { ...runtimeContext(), correlationId: "undefined-producer-correlation" };
    };
    const registry = createCodingToolInvocationRegistry({ now: () => 0 });
    const facade = createRuntimeCodingToolFacade(authority, context, governedPorts(), {
      nativeTextRead: producer,
      invocationRegistry: registry,
      catalogActivityLog: log,
      catalogDiagnostics: {
        record: (record): void => {
          diagnostics.push(record);
        },
      },
    });
    try {
      expect(
        await facade.nativeTextRead?.readTextSnapshot({
          body: originalReadBeginInput().body,
          capability: "runtime-capability-secret",
        }),
      ).toEqual({ ok: false, reason: "dispatch-refused" });
      const facts = log.events.filter((event) => event.op === "coding-runtime.tool-result");
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({
        correlationId:
          stage === "context" ? "unknown-correlation-id" : "undefined-producer-correlation",
        extra: {
          reason: stage === "context" ? "authority-resolution-failed" : "native-producer-failed",
        },
      });
      expect(diagnostics).toHaveLength(1);
      expect(producer.readTextSnapshot).toHaveBeenCalledTimes(stage === "context" ? 0 : 1);
      expect(delegated).toHaveBeenCalledTimes(stage === "context" ? 0 : 1);
    } finally {
      registry.dispose();
    }
  },
);

describe("native effect admission (#3897 review)", () => {
  const nativeContext = (): ReturnType<Parameters<typeof createRuntimeCodingToolFacade>[1]> => ({
    adapterKind: "model-gateway-sidecar",
    liveFacts,
    workspaceRoot: "/managed/workspace",
    deploymentCeiling: "autonomous-delivery",
    nowIso: "2026-07-12T09:00:00.000Z",
    runId: "run-native-effect",
    envelopeDigest: DIGEST,
    authorityExpiresAt: "2026-07-12T12:00:00.000Z",
  });
  const call = {
    sessionId: "ses_primary",
    messageId: "msg_1",
    callId: "call_1",
  };
  type RevalidateFn = CodingRuntimeAuthorityService["revalidateCapabilityForMutation"];
  type ReserveFn = CodingRuntimeAuthorityService["resolveCapabilityForDelegation"];
  const mockedAuthority = (
    envelope: CodingWorkbenchRuntimeAuthorityEnvelope = fullyAuthorizedEnvelope,
  ): {
    readonly revalidateCapabilityForMutation: Mock<RevalidateFn>;
    readonly resolveCapabilityForDelegation: Mock<ReserveFn>;
  } => ({
    revalidateCapabilityForMutation: vi.fn<RevalidateFn>(() => ({ ok: true, envelope })),
    resolveCapabilityForDelegation: vi.fn<ReserveFn>(() => ({ ok: true, envelope })),
  });

  it("admits an effect through the delegation path, reserving one tool call under the invocation's identity", () => {
    const authority = mockedAuthority();
    const facade = createRuntimeCodingToolFacade(authority, nativeContext, governedPorts());
    expect(facade.nativeEffect).toBeDefined();
    expect(
      facade.nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "command-execution",
        invocation: call,
      }),
    ).toEqual({ ok: true, charge: "charged" });
    expect(authority.resolveCapabilityForDelegation).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: "runtime-capability-secret",
        delegationId: expect.stringMatching(/^native-invocation-[a-f0-9]{64}$/u) as string,
        usage: { toolCalls: 1, patchBytes: 0 },
        workspaceRoot: "/managed/workspace",
        deploymentCeiling: "autonomous-delivery",
      }),
    );
    const reserved = authority.resolveCapabilityForDelegation.mock.calls[0]?.[0];
    expect(reserved?.idempotencyKey).toBe(reserved?.delegationId);
    // The identity carries no session, message or call text.
    expect(reserved?.delegationId).not.toContain("msg_1");
    expect(reserved?.delegationId).not.toContain("call_1");
  });

  // CORRECTED INVARIANT (PR #4064 audit). This test replaces "revalidates a read without reserving a
  // tool call", which pinned the defect: the read exemption let 100 distinct native reads through a
  // 10-call envelope. A read is a tool call like any other: every check revalidates live authority,
  // and the invocation's one call is reserved on its first check, whatever the action class.
  it("revalidates every check and charges a read once per invocation like any other tool call", () => {
    const authority = mockedAuthority();
    const facade = createRuntimeCodingToolFacade(authority, nativeContext, governedPorts());
    const admitRead = (callId: string): unknown =>
      facade.nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "workspace-read",
        invocation: { ...call, callId },
      });
    expect(admitRead("call_1")).toEqual({ ok: true, charge: "charged" });
    expect(authority.revalidateCapabilityForMutation).toHaveBeenCalledOnce();
    expect(authority.resolveCapabilityForDelegation).toHaveBeenCalledOnce();
    // The authority's replay ledger answers the second check of the same invocation: no new charge,
    // but live authority is revalidated again.
    authority.resolveCapabilityForDelegation.mockReturnValueOnce({
      ok: false,
      reason: "authority-replayed",
    });
    expect(admitRead("call_1")).toEqual({ ok: true, charge: "already-charged" });
    expect(authority.revalidateCapabilityForMutation).toHaveBeenCalledTimes(2);
    const identities = authority.resolveCapabilityForDelegation.mock.calls.map(
      ([input]) => input.delegationId,
    );
    expect(identities[0]).toBe(identities[1]);
    // Another call id is another invocation, hence another identity.
    expect(admitRead("call_2")).toEqual({ ok: true, charge: "charged" });
    expect(authority.resolveCapabilityForDelegation.mock.calls[2]?.[0].delegationId).not.toBe(
      identities[0],
    );
  });

  it("charges a check that names no invocation on its own, and never treats a replay of it as charged", () => {
    const authority = mockedAuthority();
    const facade = createRuntimeCodingToolFacade(authority, nativeContext, governedPorts());
    const admit = (): unknown =>
      facade.nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "workspace-read",
      });
    expect(admit()).toEqual({ ok: true, charge: "per-check" });
    expect(admit()).toEqual({ ok: true, charge: "per-check" });
    const [first, second] = authority.resolveCapabilityForDelegation.mock.calls.map(
      ([input]) => input.delegationId,
    );
    expect(first).toMatch(/^native-[a-f0-9]{24}$/u);
    expect(second).not.toBe(first);
    authority.resolveCapabilityForDelegation.mockReturnValueOnce({
      ok: false,
      reason: "authority-replayed",
    });
    expect(admit()).toEqual({ ok: false, reason: "authority-replayed" });
  });

  it("refuses a read on an expired authority without attempting a reservation", () => {
    const authority = {
      ...mockedAuthority(),
      revalidateCapabilityForMutation: vi.fn<RevalidateFn>(() => ({
        ok: false,
        reason: "authority-expired",
      })),
    };
    expect(
      createRuntimeCodingToolFacade(authority, nativeContext, governedPorts()).nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "workspace-read",
        invocation: call,
      }),
    ).toEqual({ ok: false, reason: "authority-expired" });
    expect(authority.resolveCapabilityForDelegation).not.toHaveBeenCalled();
  });

  it("refuses when the budget is exhausted, and when the envelope lacks the class without reserving", () => {
    const exhausted = {
      ...mockedAuthority(),
      resolveCapabilityForDelegation: vi.fn<ReserveFn>(() => ({
        ok: false,
        reason: "authority-budget-exceeded",
      })),
    };
    expect(
      createRuntimeCodingToolFacade(exhausted, nativeContext, governedPorts()).nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "workspace-read",
        invocation: call,
      }),
    ).toEqual({ ok: false, reason: "authority-budget-exceeded" });

    const narrow = mockedAuthority(restrictedEnvelope({ actionClasses: ["workspace-read"] }));
    const facade = createRuntimeCodingToolFacade(narrow, nativeContext, governedPorts());
    expect(
      facade.nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "command-execution",
        invocation: call,
      }),
    ).toEqual({ ok: false, reason: "action-not-authorized" });
    expect(narrow.resolveCapabilityForDelegation).not.toHaveBeenCalled();
    expect(
      facade.nativeEffect?.admit({
        capability: "runtime-capability-secret",
        actionClass: "workspace-read",
        invocation: call,
      }),
    ).toEqual({ ok: true, charge: "charged" });
  });
});
