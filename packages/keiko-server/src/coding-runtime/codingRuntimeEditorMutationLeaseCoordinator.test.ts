import { defaultServerDiagnosticSink } from "../diagnostics-log.js";
import { privateWorkspaceId, editSessionId } from "./runtimeIdentifiers.js";
import type { CodingToolProducerBinding } from "./codingToolFacadePorts.js";
import type { PrivateWorkspaceId } from "./runtimeAuthorityProjection.js";
import type { RegisteredEditIdentity } from "./runtimeEditIdentity.js";
import { editorAgentWorkspaceRootDigest } from "../editor/agentAuthorityRegistry.js";
import {
  runtimeEditIdentity,
  reviewedEditIdentity,
  type EditIdentity,
} from "./runtimeEditIdentity.js";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import type { EditorAgentAction, EditorAgentSessionSnapshot } from "@oscharko-dev/keiko-contracts";
import { EDITOR_AGENT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";

import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import {
  type CodingRuntimeEditorMutationLeaseRegistration,
  createCodingRuntimeEditorMutationLeaseBroker,
  createCodingRuntimeEditorMutationLeaseCoordinator,
} from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import { createEditorAgentRegistry } from "../editor/agentSessionRegistry.js";

const RUN_ID = "runtime-run";
const OTHER_RUN_ID = "other-run";
const ENVELOPE_DIGEST = "a".repeat(64);
const ROOT_DIGEST = "b".repeat(64);
const CAPABILITY_DIGEST = "c".repeat(64);

function snapshot(sessionId = "session-1"): EditorAgentSessionSnapshot {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    sessionId,
    windowId: "window-1",
    workspaceRoot: "/managed/workspace",
    activePaneId: "pane-1",
    panes: [{ paneId: "pane-1", activeFile: "src/a.ts", openFiles: ["src/a.ts"] }],
    dirtyFiles: [],
    activeFile: "src/a.ts",
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    documentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: ENVELOPE_DIGEST },
    activeFileContentHash: ENVELOPE_DIGEST,
    textMode: "none",
    updatedAt: 1,
  };
}

function action(runId = RUN_ID, sessionId = "session-1"): EditorAgentAction {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    actionId: "edit-1",
    idempotencyKey: "edit-key-1",
    sessionId,
    type: "applyChangeset",
    authorityRef: { runId, envelopeDigest: ENVELOPE_DIGEST },
    changeset: {
      patch: "SENTINEL_RUNTIME_CHANGESET",
      files: [{ file: "src/a.ts", expectedContentHash: ENVELOPE_DIGEST }],
    },
  };
}

function registration(
  mutationGuard: () => boolean = () => true,
  runId = RUN_ID,
): CodingRuntimeEditorMutationLeaseRegistration {
  const edit = action(runId);
  const id = runtimeEditIdentity(edit, {
    runId,
    envelopeDigest: ENVELOPE_DIGEST,
    workspaceId: projectRuntimeAuthorityValue("workspace", privateWorkspaceId("workspace-1")),
    workspaceRootDigest: editorAgentWorkspaceRootDigest(snapshot().workspaceRoot),
  });
  return { ...id, requiresReview: true, mutationGuard };
}

function request(overrides: Partial<EditIdentity> = {}): EditIdentity {
  const authorityRef = overrides.authorityRef ?? registration().authorityRef;
  return {
    ...reviewedEditIdentity(action(authorityRef.runId), authorityRef, snapshot().workspaceRoot),
    ...overrides,
  };
}

describe("coding-runtime editor mutation lease coordinator (Issue #2332)", () => {
  it("keeps private workspace keys out of a projected edit identity", () => {
    type Direct = Parameters<typeof runtimeEditIdentity>;
    type Reviewed = Parameters<typeof reviewedEditIdentity>;
    expectTypeOf<RegisteredEditIdentity["runId"]>().not.toExtend<Direct[0]["sessionId"]>();
    expectTypeOf<RegisteredEditIdentity["sessionId"]>().not.toExtend<Direct[1]["runId"]>();
    expectTypeOf<RegisteredEditIdentity["runId"]>().not.toExtend<Reviewed[0]["sessionId"]>();
    expectTypeOf<RegisteredEditIdentity["sessionId"]>().not.toExtend<Reviewed[1]["runId"]>();
    expectTypeOf<PrivateWorkspaceId>().not.toExtend<RegisteredEditIdentity["workspaceId"]>();
    expectTypeOf<RegisteredEditIdentity["workspaceId"]>().not.toExtend<PrivateWorkspaceId>();
    expectTypeOf<string>().not.toExtend<RegisteredEditIdentity["workspaceId"]>();
    expectTypeOf<string>().not.toExtend<PrivateWorkspaceId>();
    expectTypeOf<PrivateWorkspaceId>().not.toExtend<CodingToolProducerBinding["workspaceId"]>();
    expectTypeOf<CodingToolProducerBinding["workspaceId"]>().toEqualTypeOf<
      RegisteredEditIdentity["workspaceId"]
    >();
    expectTypeOf<CodingToolProducerBinding["workspaceId"]>().not.toExtend<PrivateWorkspaceId>();
    expectTypeOf<RegisteredEditIdentity["runId"]>().not.toExtend<
      RegisteredEditIdentity["sessionId"]
    >();
    expectTypeOf<RegisteredEditIdentity["sessionId"]>().not.toExtend<
      RegisteredEditIdentity["runId"]
    >();
    expectTypeOf<string>().not.toExtend<RegisteredEditIdentity["workspaceRootDigest"]>();
    expectTypeOf<RegisteredEditIdentity["workspaceRootDigest"]>().not.toExtend<
      Parameters<typeof editorAgentWorkspaceRootDigest>[0]
    >();
  });

  it("rechecks the exact claimed lease through the broker before every effect", () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: () => 0,
    });
    const broker = createCodingRuntimeEditorMutationLeaseBroker();
    broker.attach(coordinator.lease);
    let live = true;
    coordinator.register({ ...registration(), mutationGuard: () => live });
    expect(broker.allowsEffect(request())).toBe(false);
    expect(broker.claim(request())).toBe(true);
    expect(broker.allowsEffect(request())).toBe(true);
    expect(broker.allowsEffect({ ...request(), idempotencyKey: "other" })).toBe(false);
    live = false;
    expect(broker.allowsEffect(request())).toBe(false);
    expect(broker.complete(request(), false)).toBe(true);
    live = true;
    expect(broker.allowsEffect(request())).toBe(false);
    coordinator.dispose();
  });

  it.each([
    ["legacy", "rollback-incomplete"],
    ["typed", { refused: "EDIT_ROLLBACK_INCOMPLETE" }],
  ] as const)(
    "latches %s incomplete rollback across the broker and an already claimed success",
    async (_kind, failure) => {
      const recordRollbackIncomplete = vi.fn();
      const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
        recordRollbackIncomplete,
        invocationRegistry: createCodingToolInvocationRegistry(),
        cancelPendingByAuthorityRun: () => 0,
      });
      const broker = createCodingRuntimeEditorMutationLeaseBroker();
      broker.attach(coordinator.lease);
      const second = { ...registration(), actionId: "edit-2", idempotencyKey: "key-2" };
      coordinator.register(registration());
      coordinator.register(second);
      const signal = new AbortController().signal;
      const firstResult = coordinator.waitForMutation(request(), signal);
      const secondResult = coordinator.waitForMutation(second, signal);
      expect(broker.claim(request())).toBe(true);
      expect(broker.claim(second)).toBe(true);
      expect(broker.complete(request(), false, failure)).toBe(true);
      // The write and its receipt must precede the terminal status, even with no tool reply.
      expect(recordRollbackIncomplete).toHaveBeenCalledExactlyOnceWith(request().runId);
      expect(broker.complete(second, true)).toBe(true);
      await expect(firstResult).resolves.toBe("rollback-incomplete");
      await expect(secondResult).resolves.toBe("succeeded");
      await expect(coordinator.waitForIdle(signal)).resolves.toBe("idle-failed");
      expect(coordinator.register(registration())).toBe(false);
      coordinator.dispose();
    },
  );

  it.each([
    "EDIT_WRITE_NOT_APPLIED",
    "EDIT_WRITE_ROLLED_BACK",
    "EDIT_CANCELLED_ROLLED_BACK",
    "EDIT_LEASE_ROLLED_BACK",
  ] as const)(
    "returns %s to the tool without changing the prior workspace outcome",
    async (refused) => {
      const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
        invocationRegistry: createCodingToolInvocationRegistry(),
        cancelPendingByAuthorityRun: () => 0,
      });
      const signal = new AbortController().signal;
      for (const prior of ["idle-succeeded", "idle-failed"] as const) {
        if (prior === "idle-failed") {
          coordinator.register(registration());
          expect(coordinator.lease.claim(request())).toBe(true);
          expect(coordinator.lease.complete(request(), false)).toBe(true);
        }
        expect(coordinator.register(registration())).toBe(true);
        const result = coordinator.waitForMutation(request(), signal);
        expect(coordinator.lease.claim(request())).toBe(true);
        expect(coordinator.lease.complete(request(), false, { refused })).toBe(true);
        await expect(result).resolves.toEqual({ refused });
        await expect(coordinator.waitForIdle(signal)).resolves.toBe(prior);
      }
      coordinator.dispose();
    },
  );

  it("counts failed browser review separately from a preclaim refusal", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: () => 0,
    });
    const signal = new AbortController().signal;
    expect(coordinator.register(registration())).toBe(true);
    expect(coordinator.lease.complete(request(), false, { refused: "EDIT_WRITE_BUSY" })).toBe(true);
    await expect(coordinator.waitForIdle(signal)).resolves.toBe("idle-succeeded");
    expect(coordinator.register({ ...registration(), requiresReview: true })).toBe(true);
    expect(coordinator.lease.complete(request(), false)).toBe(true);
    await expect(coordinator.waitForIdle(signal)).resolves.toBe("idle-failed");
    coordinator.dispose();
  });

  it("keeps concurrent mutation verdicts bound to their own exact leases", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: () => 0,
    });
    const second = { ...registration(), actionId: "edit-2", idempotencyKey: "key-2" };
    coordinator.register(registration());
    coordinator.register(second);
    const signal = new AbortController().signal;
    const firstResult = coordinator.waitForMutation(request(), signal);
    const secondResult = coordinator.waitForMutation(second, signal);
    expect(coordinator.lease.claim(request())).toBe(true);
    expect(coordinator.lease.complete(request(), false)).toBe(true);
    expect(coordinator.lease.claim(second)).toBe(true);
    expect(coordinator.lease.complete(second, true)).toBe(true);
    await expect(firstResult).resolves.toBe("failed");
    await expect(secondResult).resolves.toBe("succeeded");
    await expect(coordinator.waitForMutation(request(), signal)).resolves.toBe("failed");
    coordinator.dispose();
  });

  // Owner decision 2026-09-26 (ADR-0124 D6): the change review is the only approval an edit asks
  // for, and its "no" rejects that one change. Nothing was claimed or applied, so the run's mutation
  // outcome stays clean; a rejection after the claim still counts as a failed mutation.
  it.each([
    [false, "rejected", "idle-succeeded"],
    [true, "failed", "idle-failed"],
  ] as const)(
    "settles a change rejected in its review (claimed: %s) as %s with an %s run",
    async (claimed, settled, idle) => {
      const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
        invocationRegistry: createCodingToolInvocationRegistry(),
        cancelPendingByAuthorityRun: () => 0,
      });
      coordinator.register(registration());
      const signal = new AbortController().signal;
      const mutation = coordinator.waitForMutation(request(), signal);
      if (claimed) expect(coordinator.lease.claim(request())).toBe(true);
      const idleOutcome = coordinator.waitForIdle(signal);
      expect(coordinator.lease.reject(request())).toBe(true);
      await expect(mutation).resolves.toBe(settled);
      await expect(idleOutcome).resolves.toBe(idle);
      coordinator.dispose();
    },
  );

  it.each(["abort", "revoke", "dispose"] as const)(
    "cancels the exact unclaimed mutation and wakes idle waiters on %s",
    async (kind) => {
      const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
        invocationRegistry: createCodingToolInvocationRegistry(),
        cancelPendingByAuthorityRun: () => 0,
      });
      const controller = new AbortController();
      coordinator.register(registration(() => !controller.signal.aborted));
      const result = coordinator.waitForMutation(request(), controller.signal);
      const idle = coordinator.waitForIdle(new AbortController().signal);
      if (kind === "abort") controller.abort();
      if (kind === "revoke") coordinator.revokeRun(RUN_ID);
      if (kind === "dispose") coordinator.dispose();
      await expect(result).resolves.toBe("cancelled");
      expect(coordinator.lease.matches(request())).toBe(false);
      await expect(idle).resolves.toBe(
        {
          abort: "idle-succeeded",
          revoke: "idle-failed",
          dispose: "not-idle",
        }[kind],
      );
      coordinator.dispose();
    },
  );

  it("evicts the run's queued editor action when an UNCLAIMED mutation is cancelled", async () => {
    const cancelPendingByAuthorityRun = vi.fn((): number => 1);
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun,
    });
    const controller = new AbortController();
    coordinator.register(registration(() => !controller.signal.aborted));
    const result = coordinator.waitForMutation(request(), controller.signal);
    controller.abort();
    await expect(result).resolves.toBe("cancelled");
    // Settling the lease alone left the already-queued action in the agent registry, where it held
    // the session's only mutation slot until the 30-minute review timeout and refused every later
    // edit with MUTATION_IN_FLIGHT -- one cancelled edit costing the run all its remaining edits.
    expect(cancelPendingByAuthorityRun).toHaveBeenCalledWith(
      RUN_ID,
      expect.objectContaining({ ...request() }),
    );
    coordinator.dispose();
  });

  it("can approve A after B in the same run is cancelled before queueing", async () => {
    const registry = createEditorAgentRegistry();
    registry.registerSnapshot(snapshot(), CAPABILITY_DIGEST);
    const disconnect = registry.connect("session-1", () => undefined);
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: registry.cancelPendingByAuthorityRun,
    });
    const first = action();
    const next = { actionId: "edit-second", idempotencyKey: "key-second" };
    expect(coordinator.register(registration())).toBe(true);
    expect(coordinator.register({ ...registration(), ...next })).toBe(true);
    expect(registry.queueAction(first, first, { runtimeOwned: true }).kind).toBe("queued");
    const controller = new AbortController();
    const pending = coordinator.waitForMutation(request(next), controller.signal);
    controller.abort();
    await expect(pending).resolves.toBe("cancelled");
    expect(registry.takePendingAction(first.sessionId, first.actionId, CAPABILITY_DIGEST)).toBe(
      first,
    );
    expect(coordinator.lease.claim(request())).toBe(true);
    expect(coordinator.lease.complete(request(), true)).toBe(true);
    await expect(coordinator.waitForIdle(new AbortController().signal)).resolves.toBe(
      "idle-succeeded",
    );
    disconnect();
    coordinator.dispose();
  });

  it("retains the claimed write receipt after the caller cancelled", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: () => 0,
    });
    const controller = new AbortController();
    coordinator.register(registration());
    const receipt = coordinator.waitForMutation(request(), controller.signal, "effect");
    expect(coordinator.lease.claim(request())).toBe(true);
    controller.abort();
    expect(coordinator.lease.complete(request(), false, "rollback-incomplete")).toBe(true);
    await expect(receipt).resolves.toBe("rollback-incomplete");
    await expect(coordinator.waitForIdle(new AbortController().signal)).resolves.toBe(
      "idle-failed",
    );
    coordinator.dispose();
  });

  it("leaves the run's queued actions alone when a CLAIMED effect's waiter aborts", async () => {
    const cancelPendingByAuthorityRun = vi.fn((): number => 0);
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun,
    });
    coordinator.register(registration());
    const controller = new AbortController();
    const result = coordinator.waitForMutation(request(), controller.signal);
    expect(coordinator.lease.claim(request())).toBe(true);
    controller.abort();
    await expect(result).resolves.toBe("cancelled");
    // The counter-pin: a claimed effect is already authorised and may still settle successfully.
    // Evicting its queued action here would destroy a write the runtime committed to.
    expect(cancelPendingByAuthorityRun).not.toHaveBeenCalled();
    expect(coordinator.lease.complete(request(), true)).toBe(true);
    coordinator.dispose();
  });

  it("does not consume or discard a claimed effect when only its waiter aborts", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: () => 0,
    });
    coordinator.register(registration());
    const controller = new AbortController();
    const result = coordinator.waitForMutation(request(), controller.signal);
    expect(coordinator.lease.claim(request())).toBe(true);
    controller.abort();
    await expect(result).resolves.toBe("cancelled");
    expect(coordinator.lease.matches(request())).toBe(true);
    expect(coordinator.lease.complete(request(), true)).toBe(true);
    coordinator.dispose();
  });

  it("fails missing or mismatched mutation waiters closed and honors prior cancellation", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: () => 0,
    });
    coordinator.register(registration());
    const controller = new AbortController();
    await expect(
      coordinator.waitForMutation(
        request({ workspaceRootDigest: editorAgentWorkspaceRootDigest("/foreign-1") }),
        controller.signal,
      ),
    ).resolves.toBe("failed");
    controller.abort();
    await expect(coordinator.waitForMutation(request(), controller.signal)).resolves.toBe(
      "cancelled",
    );
    expect(coordinator.lease.matches(request())).toBe(false);
    coordinator.dispose();
  });

  it("registers a content-free lease with review policy and waits for its one-use claim", async () => {
    const invocationRegistry = createCodingToolInvocationRegistry();
    const cancelPendingByAuthorityRun = vi.fn((): number => 0);
    const mutationGuard = vi.fn((): boolean => true);
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry,
      cancelPendingByAuthorityRun,
    });
    const contentFreeRegistration = {
      ...registration(mutationGuard),
      get changeset(): never {
        throw new Error("the lease coordinator must never retain an edit payload");
      },
    };

    expect(coordinator.register(contentFreeRegistration)).toBe(true);
    expect(
      coordinator.lease.matches({ ...request(), sessionId: editSessionId("foreign-session") }),
    ).toBe(false);
    expect(
      coordinator.register({
        ...registration(),
        workspaceId: projectRuntimeAuthorityValue(
          "workspace",
          privateWorkspaceId("other-workspace"),
        ),
      }),
    ).toBe(false);
    expect(coordinator.lease.matches(request())).toBe(true);
    expect(coordinator.lease.requiresReview(request())).toBe(true);
    expect(coordinator.lease.matches(request({ actionId: "other-action" }))).toBe(false);
    expect(coordinator.lease.matches(request({ idempotencyKey: "other-key" }))).toBe(false);
    expect(
      coordinator.lease.matches(
        request({ authorityRef: { runId: OTHER_RUN_ID, envelopeDigest: ENVELOPE_DIGEST } }),
      ),
    ).toBe(false);
    expect(
      coordinator.lease.matches(
        request({ authorityRef: { runId: RUN_ID, envelopeDigest: ROOT_DIGEST } }),
      ),
    ).toBe(false);
    expect(
      coordinator.lease.matches(
        request({ workspaceRootDigest: editorAgentWorkspaceRootDigest("/foreign-2") }),
      ),
    ).toBe(false);

    const idle = coordinator.waitForIdle(new AbortController().signal);
    expect(coordinator.lease.claim(request())).toBe(true);
    expect(coordinator.lease.matches(request())).toBe(true);
    expect(coordinator.lease.complete(request(), true)).toBe(true);
    await expect(idle).resolves.toBe("idle-succeeded");
    expect(mutationGuard).toHaveBeenCalledTimes(1);
    expect(coordinator.lease.claim(request())).toBe(false);
    expect(mutationGuard).toHaveBeenCalledTimes(1);
    expect(cancelPendingByAuthorityRun).not.toHaveBeenCalled();
  });

  it("releases terminal waiters on rejection and cancellation without claiming mutation", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: (): number => 0,
    });
    expect(coordinator.register(registration())).toBe(true);
    const rejected = coordinator.waitForIdle(new AbortController().signal);
    expect(coordinator.lease.discard(request())).toBe(true);
    await expect(rejected).resolves.toBe("idle-failed");

    expect(coordinator.register(registration())).toBe(true);
    const controller = new AbortController();
    const cancelled = coordinator.waitForIdle(controller.signal);
    controller.abort();
    await expect(cancelled).resolves.toBe("not-idle");
    expect(coordinator.lease.matches(request())).toBe(true);
  });

  // Epic #3384 cascade: a REFUSED edit that never reached the editor route (no live Workbench
  // bridge -- codingToolReadEditPorts.ts's NO_ACTIVE_SESSION/WORKSPACE_ACCESS_LOST refusals) used
  // to fail the whole run with "pending-mutations-unsettled" even though nothing was pending or
  // ever touched the tree. The coordinator's OWN `discard` (as opposed to `lease.discard` above,
  // pinned to keep marking the outcome failed) must not do that for an UNCLAIMED lease.
  it("does not fail the run's mutation outcome when its own discard abandons an unclaimed lease before the commit boundary", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: (): number => 0,
    });
    expect(coordinator.register(registration())).toBe(true);
    const idle = coordinator.waitForIdle(new AbortController().signal);
    expect(coordinator.discard(request())).toBe(true);
    // Unclaimed + never touched the tree -> the turn's mutation outcome stays clean.
    await expect(idle).resolves.toBe("idle-succeeded");
    // Discarding an already-discarded (now unregistered) lease is a harmless no-op.
    expect(coordinator.discard(request())).toBe(false);
  });

  it("still fails the run's mutation outcome when its own discard abandons an already-CLAIMED lease", async () => {
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: (): number => 0,
    });
    expect(coordinator.register(registration())).toBe(true);
    expect(coordinator.lease.claim(request())).toBe(true);
    const idle = coordinator.waitForIdle(new AbortController().signal);
    expect(coordinator.discard(request())).toBe(true);
    await expect(idle).resolves.toBe("idle-failed");
  });

  it("revokes a run atomically: it closes staging, aborts raw reads, cancels pending browser work, and rejects a late result", () => {
    const scheduled = new Set<number>();
    let nextTimer = 0;
    const editorRegistry = createEditorAgentRegistry({
      setTimer: (): number => {
        const timer = (nextTimer += 1);
        scheduled.add(timer);
        return timer;
      },
      clearTimer: (timer): void => {
        scheduled.delete(timer as number);
      },
    });
    editorRegistry.registerSnapshot(snapshot(), CAPABILITY_DIGEST);
    editorRegistry.registerSnapshot(snapshot("session-2"), CAPABILITY_DIGEST);
    editorRegistry.connect("session-1", () => undefined);
    editorRegistry.connect("session-2", () => undefined);
    const invocationRegistry = createCodingToolInvocationRegistry();
    const payload = Buffer.from("SENTINEL_RAW_READ_PAYLOAD", "utf8");
    expect(
      invocationRegistry.stage({
        runId: RUN_ID,
        actionId: "read-1",
        idempotencyKey: "read-key-1",
        digest: ENVELOPE_DIGEST,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        payload,
      }),
    ).toEqual({ kind: "staged" });
    const revokeStaging = vi.spyOn(invocationRegistry, "revokeRun");
    const cancelPendingByAuthorityRun = vi.spyOn(editorRegistry, "cancelPendingByAuthorityRun");
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry,
      cancelPendingByAuthorityRun,
    });
    const runtimeAction = action();
    const otherRunAction = action(OTHER_RUN_ID, "session-2");
    editorRegistry.queueAction(runtimeAction, runtimeAction, { runtimeOwned: true });
    editorRegistry.queueAction(otherRunAction, otherRunAction);
    expect(coordinator.register(registration())).toBe(true);
    expect(scheduled.size).toBe(2);

    expect(coordinator.revokeRun(RUN_ID)).toBe(true);

    expect(cancelPendingByAuthorityRun).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(revokeStaging).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(editorRegistry.pendingCount("session-1")).toBe(0);
    expect(scheduled.size).toBe(1);
    expect(
      editorRegistry.takePendingAction("session-1", runtimeAction.actionId, CAPABILITY_DIGEST),
    ).toBeUndefined();
    expect(
      editorRegistry.takePendingAction("session-2", otherRunAction.actionId, CAPABILITY_DIGEST),
    ).toEqual(otherRunAction);
    expect(
      invocationRegistry.take({
        runId: RUN_ID,
        actionId: "read-1",
        idempotencyKey: "read-key-1",
      }),
    ).toEqual({ kind: "revoked" });
    expect(payload.equals(Buffer.alloc(payload.length))).toBe(true);
    expect(coordinator.lease.matches(request())).toBe(false);
    expect(coordinator.lease.requiresReview(request())).toBeUndefined();
    expect(coordinator.lease.claim(request())).toBe(false);
  });

  it.each(["matches", "requiresReview", "complete", "reject", "discard"] as const)(
    "reports a failure in the matching lease port's %s stage",
    (stage) => {
      const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
        invocationRegistry: createCodingToolInvocationRegistry(),
        cancelPendingByAuthorityRun: (): number => 0,
      });
      const broker = createCodingRuntimeEditorMutationLeaseBroker();
      const fail = vi.fn((): never => {
        throw new TypeError("private-lease-body");
      });
      broker.attach({ ...coordinator.lease, matches: () => true, [stage]: fail });
      const record = vi
        .spyOn(defaultServerDiagnosticSink, "record")
        .mockImplementation(() => undefined);
      try {
        const result =
          stage === "complete" ? broker.complete(request(), true) : broker[stage](request());
        expect(result).toBe(stage === "requiresReview" ? undefined : false);
        expect(fail).toHaveBeenCalledOnce();
        expect(record).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            source: `coding-runtime.edit-lease.${stage}`,
            correlationId: RUN_ID,
            errorClass: "TypeError",
          }),
        );
        expect(JSON.stringify(record.mock.calls)).not.toContain("private-lease-body");
      } finally {
        record.mockRestore();
      }
    },
  );

  it("reports failed guards and lease ports without including edit content", () => {
    const fail = (): never => {
      throw new TypeError("private-lease-body");
    };
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: (): number => 0,
    });
    const broker = createCodingRuntimeEditorMutationLeaseBroker();
    broker.attach({ ...coordinator.lease, matches: () => true, claim: fail, allowsEffect: fail });
    const record = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation(() => undefined);
    try {
      expect(coordinator.register(registration(fail))).toBe(true);
      expect(coordinator.lease.claim(request())).toBe(false);
      expect(broker.claim(request())).toBe(false);
      expect(broker.allowsEffect(request())).toBe(false);
      expect(record).toHaveBeenCalledTimes(3);
      for (const stage of ["guard", "claim", "effect"]) {
        expect(record).toHaveBeenCalledWith(
          expect.objectContaining({
            source: `coding-runtime.edit-lease.${stage}`,
            correlationId: RUN_ID,
            errorClass: "TypeError",
          }),
        );
      }
      expect(JSON.stringify(record.mock.calls)).not.toContain("private-lease-body");
    } finally {
      record.mockRestore();
    }
  });

  it("rejects old leases after restart or dispose, including a guard that throws", () => {
    const invocationRegistry = createCodingToolInvocationRegistry();
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry,
      cancelPendingByAuthorityRun: (): number => 0,
    });
    expect(
      coordinator.register(
        registration((): never => {
          throw new Error("live facts changed");
        }),
      ),
    ).toBe(true);

    expect(coordinator.lease.claim(request())).toBe(false);
    expect(coordinator.register(registration())).toBe(true);
    const oldLease = coordinator.lease;
    coordinator.dispose();
    const restarted = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: createCodingToolInvocationRegistry(),
      cancelPendingByAuthorityRun: (): number => 0,
    });
    const replacement = registration(undefined, "replacement-run");

    expect(oldLease.matches(request())).toBe(false);
    expect(oldLease.claim(request())).toBe(false);
    expect(restarted.register(replacement)).toBe(true);
    expect(
      restarted.lease.claim(
        request({ authorityRef: { runId: "replacement-run", envelopeDigest: ENVELOPE_DIGEST } }),
      ),
    ).toBe(true);
  });
});

describe("coding-runtime editor mutation lease broker (Issue #2483)", () => {
  it("routes one exact active match and detaches it with the run lifecycle", () => {
    const claim = vi.fn((): boolean => true);
    const complete = vi.fn((): boolean => true);
    const reject = vi.fn((): boolean => true);
    const discard = vi.fn((): boolean => true);
    const broker = createCodingRuntimeEditorMutationLeaseBroker();
    const detach = broker.attach({
      matches: () => true,
      requiresReview: () => false,
      allowsEffect: vi.fn((): boolean => true),
      claim,
      complete,
      reject,
      discard,
    });
    if (detach === undefined) throw new Error("expected attached runtime lease");

    expect(broker.matches(request())).toBe(true);
    expect(broker.requiresReview(request())).toBe(false);
    expect(broker.claim(request())).toBe(true);
    expect(broker.complete(request(), true)).toBe(true);
    expect(broker.discard(request())).toBe(true);
    expect(claim).toHaveBeenCalledExactlyOnceWith(request());
    expect(broker.reject(request())).toBe(true);
    expect(complete).toHaveBeenCalledExactlyOnceWith(request(), true);
    expect(reject).toHaveBeenCalledExactlyOnceWith(request());
    expect(discard).toHaveBeenCalledExactlyOnceWith(request());

    detach();
    expect(broker.matches(request())).toBe(false);
    expect(broker.requiresReview(request())).toBeUndefined();
    expect(broker.claim(request())).toBe(false);
    expect(broker.complete(request(), true)).toBe(false);
    expect(broker.reject(request())).toBe(false);
    expect(broker.discard(request())).toBe(false);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("fails closed for ambiguous or throwing active lease ports", () => {
    const firstClaim = vi.fn((): boolean => true);
    const secondClaim = vi.fn((): boolean => true);
    const broker = createCodingRuntimeEditorMutationLeaseBroker();
    broker.attach({
      matches: () => true,
      requiresReview: () => true,
      allowsEffect: vi.fn((): boolean => true),
      claim: firstClaim,
      complete: firstClaim,
      reject: firstClaim,
      discard: firstClaim,
    });
    broker.attach({
      matches: () => true,
      requiresReview: () => false,
      allowsEffect: vi.fn((): boolean => true),
      claim: secondClaim,
      complete: secondClaim,
      reject: secondClaim,
      discard: secondClaim,
    });

    expect(broker.matches(request())).toBe(false);
    expect(broker.requiresReview(request())).toBeUndefined();
    expect(broker.claim(request())).toBe(false);
    expect(firstClaim).not.toHaveBeenCalled();
    expect(secondClaim).not.toHaveBeenCalled();

    const throwing = createCodingRuntimeEditorMutationLeaseBroker();
    throwing.attach({
      matches: (): never => {
        throw new Error("unavailable");
      },
      allowsEffect: vi.fn((): boolean => true),
      claim: (): never => {
        throw new Error("unavailable");
      },
      complete: (): never => {
        throw new Error("unavailable");
      },
      reject: (): never => {
        throw new Error("unavailable");
      },
      requiresReview: (): never => {
        throw new Error("unavailable");
      },
      discard: (): never => {
        throw new Error("unavailable");
      },
    });
    expect(throwing.matches(request())).toBe(false);
    expect(throwing.requiresReview(request())).toBeUndefined();
    expect(throwing.claim(request())).toBe(false);
    expect(throwing.reject(request())).toBe(false);
  });

  it("invalidates every attached lease and rejects new attachments after disposal", () => {
    const broker = createCodingRuntimeEditorMutationLeaseBroker();
    const port = {
      matches: (): boolean => true,
      requiresReview: (): boolean => true,
      allowsEffect: vi.fn((): boolean => true),
      claim: (): boolean => true,
      complete: (): boolean => true,
      reject: (): boolean => true,
      discard: (): boolean => true,
    };
    expect(broker.attach(port)).toBeTypeOf("function");

    broker.dispose();

    expect(broker.matches(request())).toBe(false);
    expect(broker.requiresReview(request())).toBeUndefined();
    expect(broker.claim(request())).toBe(false);
    expect(broker.complete(request(), true)).toBe(false);
    expect(broker.reject(request())).toBe(false);
    expect(broker.discard(request())).toBe(false);
    expect(broker.attach(port)).toBeUndefined();
  });
});
