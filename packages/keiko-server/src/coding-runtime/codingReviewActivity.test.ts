import { expect, it, vi } from "vitest";
import { EDITOR_AGENT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { editorAgentWorkspaceRootDigest } from "../editor/agentAuthorityRegistry.js";
import {
  createCodingRuntimeEditorMutationLeaseCoordinator,
  type CodingRuntimeEditorMutationLeasePort,
  type CodingRuntimeEditorMutationLeaseRequest,
} from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import { codingRunWorks } from "./codingRuntimeSnapshotStore.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { createCodingToolReadEditPorts } from "./codingToolReadEditPorts.js";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { runtimeEditIdentity } from "./runtimeEditIdentity.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";

async function reviewedChange(
  runId: string,
  decide: (
    lease: CodingRuntimeEditorMutationLeasePort,
    request: CodingRuntimeEditorMutationLeaseRequest,
    controller: AbortController,
  ) => void,
): Promise<{ readonly status: string; readonly withdrawn: boolean }> {
  const run = { runId, state: "running" } as const;
  const authorityRef = { runId, envelopeDigest: "a".repeat(64) };
  const binding = {
    ...authorityRef,
    workspaceId: projectRuntimeAuthorityValue("workspace", privateWorkspaceId("review-workspace")),
    workspaceRootDigest: editorAgentWorkspaceRootDigest("review-root"),
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  const cancel = vi.fn((): number => 0);
  const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
    invocationRegistry: createCodingToolInvocationRegistry(),
    cancelPendingByAuthorityRun: cancel,
  });
  const controller = new AbortController();
  let edit: CodingRuntimeEditorMutationLeaseRequest | undefined;
  const ports = createCodingToolReadEditPorts({
    secureWorkspaceTextRead: { readText: vi.fn() },
    mutationLeaseCoordinator: coordinator,
    requiresEditorReview: () => true,
    resolveEditorActionContext: () => ({
      ...binding,
      sessionId: "review-session",
      authorityRef,
      origin: "agent",
    }),
    editorAgentClient: {
      action: (action) => {
        edit = runtimeEditIdentity(action, binding);
        expect(codingRunWorks(run)).toBe(false);
        decide(coordinator.lease, edit, controller);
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
  });
  try {
    const outcome = await ports.editorChangeset.execute(
      {
        action: "edit",
        actionId: "edit-review",
        idempotencyKey: "review-key",
        changeset: {
          patch: "--- a/item.ts\n+++ b/item.ts\n@@\n-first\n+second\n",
          files: [{ file: "item.ts", expectedContentHash: "b".repeat(64) }],
        },
      },
      controller.signal,
      { check: (): true => true, binding },
    );
    expect(codingRunWorks(run)).toBe(true);
    expect(edit).toBeDefined();
    if (edit) expect(coordinator.lease.claim(edit)).toBe(false);
    return { status: outcome.status, withdrawn: cancel.mock.calls.length === 1 };
  } finally {
    coordinator.dispose();
  }
}

it("releases the run when the caller withdraws an unanswered edit", async () => {
  const result = await reviewedChange("withdraw-review", (_lease, _edit, controller) => {
    controller.abort();
  });
  expect(result).toEqual({ status: "failed", withdrawn: true });
});

it("counts the approved write as work before the editor reports its result", async () => {
  const runId = "approved-review";
  const run = { runId, state: "running" } as const;
  const activity: boolean[] = [];
  const result = await reviewedChange(runId, (lease, edit) => {
    expect(lease.claim({ ...edit, actionId: "another-edit" })).toBe(false);
    activity.push(codingRunWorks(run));
    expect(lease.claim(edit)).toBe(true);
    activity.push(codingRunWorks(run));
    expect(lease.complete(edit, true)).toBe(true);
  });
  expect(activity).toEqual([false, true]);
  expect(result).toEqual({ status: "completed", withdrawn: false });
});
