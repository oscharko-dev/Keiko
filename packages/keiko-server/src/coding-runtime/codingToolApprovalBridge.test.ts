import { describe, expect, it } from "vitest";

import { createHash } from "node:crypto";

import {
  codingToolApprovalBindingDigest,
  codingToolBranchApprovalTargetId,
  codingToolVerificationApprovalTargetId,
  createCodingToolApprovalBridge,
  isApprovableToolRequest,
} from "./codingToolApprovalBridge.js";

const RUN_ID = "run-bounded-approvals";
const NOW_MS = Date.parse("2026-08-03T12:00:00.000Z");
const EXPIRES_AT = "2026-08-03T12:05:00.000Z";

function observe(
  bridge: ReturnType<typeof createCodingToolApprovalBridge>,
  index: number,
): boolean {
  const actionId = `action-${String(index)}`;
  const request = {
    action: "verification" as const,
    actionId,
    idempotencyKey: `idempotency-${String(index)}`,
    verifierId: "typecheck",
  };
  return bridge.observePermission({
    runId: RUN_ID,
    requestId: `permission-${String(index)}`,
    action: request.action,
    actionId: request.actionId,
    idempotencyKey: request.idempotencyKey,
    targetId: request.verifierId,
    proof: {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
    },
    expiresAt: EXPIRES_AT,
    nowMs: NOW_MS,
  });
}

describe("coding tool approval bridge capacity", () => {
  it("binds a targeted-test approval to the exact target digest", () => {
    const first = {
      action: "verification" as const,
      actionId: "targeted-action",
      idempotencyKey: "targeted-key",
      verifierId: "targeted-test",
      targetPath: "src/first.test.ts",
    };
    expect(codingToolApprovalBindingDigest(RUN_ID, first)).not.toBe(
      codingToolApprovalBindingDigest(RUN_ID, { ...first, targetPath: "src/second.test.ts" }),
    );
    expect(codingToolVerificationApprovalTargetId("targeted-test", "a".repeat(64))).toBe(
      `targeted-test:${"a".repeat(64)}`,
    );
    expect(codingToolVerificationApprovalTargetId("targeted-test")).toBeUndefined();
    expect(codingToolVerificationApprovalTargetId("test", "a".repeat(64))).toBeUndefined();
  });

  // #3907: a governed task branch is approved as the digest of its name, so approving one name
  // approves no other, and the name itself never enters the approval record.
  it("binds a task-branch approval to the exact branch name's digest", () => {
    const request = {
      action: "git" as const,
      operation: "branch" as const,
      branchName: "feature/x",
      actionId: "branch-action",
      idempotencyKey: "branch-key",
    };
    const digest = createHash("sha256").update("feature/x", "utf8").digest("hex");
    expect(codingToolBranchApprovalTargetId("feature/x")).toBe(`branch:${digest}`);
    expect(codingToolApprovalBindingDigest(RUN_ID, request)).not.toBe(
      codingToolApprovalBindingDigest(RUN_ID, { ...request, branchName: "feature/y" }),
    );
    expect(isApprovableToolRequest(request)).toBe(true);
    const bridge = createCodingToolApprovalBridge();
    const proof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
    };
    expect(
      bridge.observePermission({
        runId: RUN_ID,
        requestId: "permission-branch",
        action: "git",
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: codingToolBranchApprovalTargetId("feature/x"),
        proof,
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId: "permission-branch",
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    const redeem = (branchName: string): boolean =>
      bridge.matches({
        runId: RUN_ID,
        request: { ...request, branchName, approvalProof: proof },
        nowMs: NOW_MS,
      });
    expect(redeem("feature/y")).toBe(false);
    expect(redeem("feature/x")).toBe(true);
  });

  it("rejects excess pending observations without evicting a live approval", () => {
    const bridge = createCodingToolApprovalBridge();
    for (let index = 0; index < 64; index += 1) expect(observe(bridge, index)).toBe(true);

    expect(observe(bridge, 64)).toBe(false);
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId: "permission-0",
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(true);
  });

  it("keeps distinct full bindings independent when an action id is reused", () => {
    const bridge = createCodingToolApprovalBridge();
    const firstRequest = {
      action: "verification" as const,
      actionId: "shared-action",
      idempotencyKey: "first-idempotency",
      verifierId: "typecheck",
    };
    const secondRequest = {
      ...firstRequest,
      idempotencyKey: "second-idempotency",
      verifierId: "lint",
    };
    const observeRequest = (requestId: string, request: typeof firstRequest): boolean =>
      bridge.observePermission({
        runId: RUN_ID,
        requestId,
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.verifierId,
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
        },
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      });
    const activate = (requestId: string): boolean =>
      bridge.activatePermission({
        runId: RUN_ID,
        requestId,
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      });

    expect(observeRequest("permission-first", firstRequest)).toBe(true);
    expect(activate("permission-first")).toBe(true);
    expect(observeRequest("permission-second", secondRequest)).toBe(true);
    expect(activate("permission-second")).toBe(true);
    expect(
      bridge.consume({
        runId: RUN_ID,
        request: {
          ...firstRequest,
          approvalProof: {
            approvalId: firstRequest.actionId,
            approvalDigest: codingToolApprovalBindingDigest(RUN_ID, firstRequest),
          },
        },
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    expect(
      bridge.consume({
        runId: RUN_ID,
        request: {
          ...secondRequest,
          approvalProof: {
            approvalId: secondRequest.actionId,
            approvalDigest: codingToolApprovalBindingDigest(RUN_ID, secondRequest),
          },
        },
        nowMs: NOW_MS,
      }),
    ).toBe(true);
  });

  it("rejects an identical binding replayed under a new permission request id", () => {
    const bridge = createCodingToolApprovalBridge();
    const request = {
      action: "verification" as const,
      actionId: "replayed-action",
      idempotencyKey: "replayed-idempotency",
      verifierId: "typecheck",
    };
    const observeRequest = (requestId: string): boolean =>
      bridge.observePermission({
        runId: RUN_ID,
        requestId,
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.verifierId,
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
        },
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      });

    expect(observeRequest("permission-original")).toBe(true);
    expect(observeRequest("permission-replay")).toBe(false);
  });

  it("rejects a forged approval id even when the binding digest is correct", () => {
    const bridge = createCodingToolApprovalBridge();
    const request = {
      action: "verification" as const,
      actionId: "bound-action",
      idempotencyKey: "bound-idempotency",
      verifierId: "typecheck",
    };
    expect(
      bridge.observePermission({
        runId: RUN_ID,
        requestId: "permission-bound",
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.verifierId,
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
        },
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId: "permission-bound",
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(true);

    expect(
      bridge.consume({
        runId: RUN_ID,
        request: {
          ...request,
          approvalProof: {
            approvalId: "forged-action",
            approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
          },
        },
        nowMs: NOW_MS,
      }),
    ).toBe(false);
  });

  it("rejects replacement of a pending request id before activation", () => {
    const bridge = createCodingToolApprovalBridge();
    const requestId = "permission-shared";
    const observeRequest = (actionId: string, verifierId: string): boolean => {
      const request = {
        action: "verification" as const,
        actionId,
        idempotencyKey: `idempotency-${actionId}`,
        verifierId,
      };
      return bridge.observePermission({
        runId: RUN_ID,
        requestId,
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.verifierId,
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
        },
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      });
    };

    expect(observeRequest("original-action", "typecheck")).toBe(true);
    expect(observeRequest("replacement-action", "publish")).toBe(false);
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId,
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    const original = {
      action: "verification" as const,
      actionId: "original-action",
      idempotencyKey: "idempotency-original-action",
      verifierId: "typecheck",
    };
    expect(
      bridge.consume({
        runId: RUN_ID,
        request: {
          ...original,
          approvalProof: {
            approvalId: original.actionId,
            approvalDigest: codingToolApprovalBindingDigest(RUN_ID, original),
          },
        },
        nowMs: NOW_MS,
      }),
    ).toBe(true);
  });
});

// 3941816393 / authority-matrix-2: "git ci" and "connector" are approvable through the same
// pendingPermission mechanism as command/verification, not a second one. These pin the bridge half
// of that redemption directly, independent of codingToolAuthorityPort.ts's admission wiring.
describe("coding tool approval bridge redeems git-ci and connector observations", () => {
  it("observes, activates, and one-shot consumes a git-ci approval", () => {
    const bridge = createCodingToolApprovalBridge();
    const request = {
      action: "git" as const,
      operation: "ci" as const,
      actionId: "ci-observe",
      idempotencyKey: "ci-observe",
    };
    expect(
      bridge.observePermission({
        runId: RUN_ID,
        requestId: "permission-ci",
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: "ci",
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
        },
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId: "permission-ci",
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    const approvalProof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
    };
    expect(
      bridge.matches({ runId: RUN_ID, request: { ...request, approvalProof }, nowMs: NOW_MS }),
    ).toBe(true);
    expect(
      bridge.consume({ runId: RUN_ID, request: { ...request, approvalProof }, nowMs: NOW_MS }),
    ).toBe(true);
    // One-shot: the same proof cannot be redeemed a second time.
    expect(
      bridge.consume({ runId: RUN_ID, request: { ...request, approvalProof }, nowMs: NOW_MS }),
    ).toBe(false);
  });

  it("observes, activates, and one-shot consumes a connector approval bound to its scope", () => {
    const bridge = createCodingToolApprovalBridge();
    const request = {
      action: "connector" as const,
      actionId: "connector-observe",
      idempotencyKey: "connector-observe",
      scope: "issue-tracker.read",
    };
    expect(
      bridge.observePermission({
        runId: RUN_ID,
        requestId: "permission-connector",
        action: request.action,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        targetId: request.scope,
        proof: {
          approvalId: request.actionId,
          approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
        },
        expiresAt: EXPIRES_AT,
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId: "permission-connector",
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    const approvalProof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request),
    };
    // A different scope than the one reviewed and approved must never match this approval.
    expect(
      bridge.consume({
        runId: RUN_ID,
        request: { ...request, scope: "issue-tracker.write", approvalProof },
        nowMs: NOW_MS,
      }),
    ).toBe(false);
    expect(
      bridge.consume({ runId: RUN_ID, request: { ...request, approvalProof }, nowMs: NOW_MS }),
    ).toBe(true);
  });
});

// Owner decision 2026-09-26 (ADR-0124 D6): the operator's "no" to a server-raised Git stage, commit,
// push or pull-request proposal is what ends that proposal's own wait, so the bridge records it per
// run and proposal, bounded, and forgets it with the run.
describe("coding tool approval bridge records declined proposals", () => {
  it("records a decline for that run's proposal only", () => {
    const bridge = createCodingToolApprovalBridge();

    expect(bridge.proposalDeclined?.(RUN_ID, "commit-1")).toBe(false);
    bridge.declineProposal?.(RUN_ID, "commit-1");

    expect(bridge.proposalDeclined?.(RUN_ID, "commit-1")).toBe(true);
    expect(bridge.proposalDeclined?.(RUN_ID, "commit-2")).toBe(false);
    expect(bridge.proposalDeclined?.("run-other", "commit-1")).toBe(false);
  });

  it("records a system refusal apart from a person's decline", () => {
    const bridge = createCodingToolApprovalBridge();

    bridge.refuseProposal?.(RUN_ID, "commit-1");

    expect(bridge.proposalRefused?.(RUN_ID, "commit-1")).toBe(true);
    expect(bridge.proposalDeclined?.(RUN_ID, "commit-1")).toBe(false);
    bridge.invalidateRun(RUN_ID);
    expect(bridge.proposalRefused?.(RUN_ID, "commit-1")).toBe(false);
  });

  it("forgets a run's declines with the run", () => {
    const bridge = createCodingToolApprovalBridge();
    bridge.declineProposal?.(RUN_ID, "commit-1");
    bridge.declineProposal?.("run-other", "delivery-1");

    bridge.invalidateRun(RUN_ID);

    expect(bridge.proposalDeclined?.(RUN_ID, "commit-1")).toBe(false);
    expect(bridge.proposalDeclined?.("run-other", "delivery-1")).toBe(true);
  });

  it("keeps at most 64 declines, dropping the oldest first", () => {
    const bridge = createCodingToolApprovalBridge();
    for (let index = 0; index <= 64; index += 1) {
      bridge.declineProposal?.(RUN_ID, `stage-${String(index)}`);
    }

    expect(bridge.proposalDeclined?.(RUN_ID, "stage-0")).toBe(false);
    expect(bridge.proposalDeclined?.(RUN_ID, "stage-1")).toBe(true);
    expect(bridge.proposalDeclined?.(RUN_ID, "stage-64")).toBe(true);
  });
});

describe("verification plan bound to the approval that is spent (ADR-0124 D6)", () => {
  const request = (
    actionId: string,
  ): {
    readonly action: "verification";
    readonly actionId: string;
    readonly idempotencyKey: string;
    readonly verifierId: string;
  } => ({
    action: "verification",
    actionId,
    idempotencyKey: `key-${actionId}`,
    verifierId: "test",
  });

  /** Observes and activates an ask made under `askedAs` that showed (or did not show) a plan. */
  function approve(
    bridge: ReturnType<typeof createCodingToolApprovalBridge>,
    askedAs: string,
    plan: {
      readonly planShown?: boolean;
      readonly planDigest?: string;
      readonly packageDir?: string;
      readonly requestingSignal?: AbortSignal;
    },
    time: { readonly nowMs: number; readonly expiresAt: string } = {
      nowMs: NOW_MS,
      expiresAt: EXPIRES_AT,
    },
  ): boolean {
    const requestId = `permission-${askedAs}-${String(time.nowMs)}`;
    const asked = request(askedAs);
    const observed = bridge.observePermission({
      runId: RUN_ID,
      requestId,
      action: "verification",
      actionId: asked.actionId,
      idempotencyKey: asked.idempotencyKey,
      targetId: "test",
      proof: {
        approvalId: asked.actionId,
        approvalDigest: codingToolApprovalBindingDigest(RUN_ID, asked),
      },
      expiresAt: time.expiresAt,
      nowMs: time.nowMs,
      ...plan,
    });
    return (
      observed &&
      bridge.activatePermission({
        runId: RUN_ID,
        requestId,
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(time.expiresAt),
        nowMs: time.nowMs,
      })
    );
  }

  const call = (
    actionId: string,
  ): ReturnType<typeof request> & {
    readonly approvalProof: { readonly approvalId: string; readonly approvalDigest: string };
  } => ({
    ...request(actionId),
    approvalProof: {
      approvalId: actionId,
      approvalDigest: codingToolApprovalBindingDigest(RUN_ID, request(actionId)),
    },
  });

  it("binds the plan handover to the observed package without reopening the wire approval", () => {
    const bridge = createCodingToolApprovalBridge();
    const planDigest = "d".repeat(64);
    const packageDir = "packages/main";
    const scoped = { ...call("call-1"), packageDir };
    expect(approve(bridge, "call-1", { planShown: true, planDigest, packageDir })).toBe(true);
    const later = { nowMs: NOW_MS + 1, expiresAt: EXPIRES_AT };
    expect(approve(bridge, "call-1", { packageDir: "packages/other" }, later)).toBe(false);
    expect(bridge.consume({ runId: RUN_ID, request: scoped, nowMs: later.nowMs })).toBe(true);
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("call-1") })).toBeUndefined();
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: scoped })).toBe(planDigest);
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: scoped })).toBeUndefined();
  });

  it("hands the shown plan's digest to the call that spends the approval, once", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "call-1", { planShown: true, planDigest: "d".repeat(64) })).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("call-1"), nowMs: NOW_MS })).toBe(true);
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("call-1") })).toBe(
      "d".repeat(64),
    );
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("call-1") })).toBeUndefined();
  });

  it("does not carry a spent approval's digest over to a later approval without a plan", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "call-1", { planShown: true, planDigest: "d".repeat(64) })).toBe(true);
    // The first approval is spent but its digest is never taken (the call died before the check).
    expect(bridge.consume({ runId: RUN_ID, request: call("call-1"), nowMs: NOW_MS })).toBe(true);
    // The spent binding is remembered only until it expires; the same ask is then approved anew.
    const later = { nowMs: NOW_MS + 600_000, expiresAt: "2026-08-03T12:15:00.000Z" };
    expect(approve(bridge, "call-1", {}, later)).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("call-1"), nowMs: later.nowMs })).toBe(
      true,
    );
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("call-1") })).toBeUndefined();
  });

  it("an ask under another actionId cannot get a call past the check: no approval, no digest", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "asked-as", { planShown: true, planDigest: "d".repeat(64) })).toBe(true);
    // The call that actually runs has a different identity: it spends nothing and receives nothing.
    expect(bridge.consume({ runId: RUN_ID, request: call("runs-as"), nowMs: NOW_MS })).toBe(false);
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("runs-as") })).toBeUndefined();
  });

  it("fails closed when an approval showed commands but holds no digest", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "call-2", { planShown: true })).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("call-2"), nowMs: NOW_MS })).toBe(false);
  });

  it("an approval that showed no commands carries no digest and still spends", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "call-3", {})).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("call-3"), nowMs: NOW_MS })).toBe(true);
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("call-3") })).toBeUndefined();
  });

  it("refuses a digest that is not a digest", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "call-4", { planShown: true, planDigest: "not-a-digest" })).toBe(false);
  });

  it("withholds a cancelled plan before any subsequent call", () => {
    const bridge = createCodingToolApprovalBridge();
    const controller = new AbortController();
    const plan = {
      planShown: true,
      planDigest: "d".repeat(64),
      requestingSignal: controller.signal,
    };
    expect(approve(bridge, "cancel", plan)).toBe(true);
    const input = { runId: RUN_ID, request: call("cancel"), nowMs: NOW_MS };
    expect(bridge.consume(input)).toBe(true);
    controller.abort();
    expect(bridge.takeApprovedPlan(input)).toBeUndefined();
    expect(bridge.consume(input)).toBe(false);
  });

  it("releases a cancelled handover without reviving its spent permission", () => {
    const bridge = createCodingToolApprovalBridge();
    const controller = new AbortController();
    const plan = { planShown: true, planDigest: "d".repeat(64) };
    for (let index = 0; index < 64; index += 1) {
      const id = "live-" + String(index);
      expect(
        approve(bridge, id, {
          ...plan,
          ...(index === 0 ? { requestingSignal: controller.signal } : {}),
        }),
      ).toBe(true);
      expect(bridge.consume({ runId: RUN_ID, request: call(id), nowMs: NOW_MS })).toBe(true);
    }
    controller.abort();
    expect(approve(bridge, "live-0", plan)).toBe(false);
    expect(approve(bridge, "next", plan)).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("next"), nowMs: NOW_MS })).toBe(true);
    const take = (id: string): string | undefined =>
      bridge.takeApprovedPlan({ runId: RUN_ID, request: call(id) });
    expect(take("live-0")).toBeUndefined();
    expect(take("live-1")).toBe(plan.planDigest);
    expect(take("next")).toBe(plan.planDigest);
    expect(take("next")).toBeUndefined();
  });

  it("never fails open at capacity: past the bounded records the approval cannot be spent", () => {
    const bridge = createCodingToolApprovalBridge();
    for (let index = 0; index < 64; index += 1) {
      const id = `fill-${String(index)}`;
      expect(approve(bridge, id, { planShown: true, planDigest: "d".repeat(64) })).toBe(true);
      expect(bridge.consume({ runId: RUN_ID, request: call(id), nowMs: NOW_MS })).toBe(true);
    }
    const overflow = approve(bridge, "overflow", { planShown: true, planDigest: "d".repeat(64) });
    expect(
      overflow && bridge.consume({ runId: RUN_ID, request: call("overflow"), nowMs: NOW_MS }),
    ).toBe(false);
  });

  it("keeps a used or declined ask out of the next one's way, and still refuses it again (#4885)", () => {
    const bridge = createCodingToolApprovalBridge();
    for (let index = 0; index < 200; index += 1) {
      const id = `done-${String(index)}`;
      expect(approve(bridge, id, {})).toBe(true);
      expect(bridge.consume({ runId: RUN_ID, request: call(id), nowMs: NOW_MS })).toBe(true);
    }
    expect(approve(bridge, "done-0", {})).toBe(false);
    expect(approve(bridge, "next", {})).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("next"), nowMs: NOW_MS })).toBe(true);
  });

  it("never approves an ask it let go, and does not take the same ask again (#4885)", () => {
    const bridge = createCodingToolApprovalBridge();
    const asked = request("let-go");
    const observation = {
      runId: RUN_ID,
      requestId: "permission-let-go",
      action: "verification" as const,
      actionId: asked.actionId,
      idempotencyKey: asked.idempotencyKey,
      targetId: "test",
      proof: {
        approvalId: asked.actionId,
        approvalDigest: codingToolApprovalBindingDigest(RUN_ID, asked),
      },
      expiresAt: EXPIRES_AT,
      nowMs: NOW_MS,
    };
    expect(bridge.observePermission(observation)).toBe(true);
    bridge.forgetPermission?.(RUN_ID, "permission-let-go");
    expect(
      bridge.activatePermission({
        runId: RUN_ID,
        requestId: "permission-let-go",
        approvalAuthorityDigest: "a".repeat(64),
        expiresAtMs: Date.parse(EXPIRES_AT),
        nowMs: NOW_MS,
      }),
    ).toBe(false);
    expect(bridge.observePermission(observation)).toBe(false);
    expect(bridge.consume({ runId: RUN_ID, request: call("let-go"), nowMs: NOW_MS })).toBe(false);
  });

  it("forgets a run's hand-overs with the run", () => {
    const bridge = createCodingToolApprovalBridge();
    expect(approve(bridge, "call-5", { planShown: true, planDigest: "d".repeat(64) })).toBe(true);
    expect(bridge.consume({ runId: RUN_ID, request: call("call-5"), nowMs: NOW_MS })).toBe(true);
    bridge.invalidateRun(RUN_ID);
    expect(bridge.takeApprovedPlan({ runId: RUN_ID, request: call("call-5") })).toBeUndefined();
  });
});
