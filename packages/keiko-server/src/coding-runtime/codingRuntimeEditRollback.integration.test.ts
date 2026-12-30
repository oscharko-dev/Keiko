import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import type { EditorAgentAction } from "@oscharko-dev/keiko-contracts";
import { EDITOR_AGENT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { createContainedNodeWorkspaceWriter } from "@oscharko-dev/keiko-tools/internal/writer";
import { editorAgentWorkspaceRootDigest } from "../editor/agentAuthorityRegistry.js";
import {
  _resetEditorAgentStateForTests,
  _setEditorAgentPatchWriterForTests,
  createRuntimeChangesetApplyPort,
} from "../editor/agentRoutes.js";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "../store/db.js";
import type { BoundWorkspaceView } from "../task-workspace/types.js";
import {
  createOrdinaryWorkspaceRootAccess,
  grantedWorkspaceRootAccess,
} from "../task-workspace/workspace-root-access.js";
import {
  type CodingRuntimeEditorMutationLeaseCoordinator,
  type CodingRuntimeMutationOutcome,
  createCodingRuntimeEditorMutationLeaseBroker,
  createCodingRuntimeEditorMutationLeaseCoordinator,
} from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import {
  createCodingRuntimeRunStore,
  type CodingRuntimeSnapshotStore,
} from "./codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./codingRuntimeWorkspaceBinding.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { runtimeEditIdentity, runtimeEditSession } from "./runtimeEditIdentity.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { secureWorkspaceTextDigest } from "./secureWorkspaceTextRead.js";

const runId = "run-rollback";
const envelopeDigest = "a".repeat(64);
const at = "2026-12-21T12:00:00.000Z";
const workspaceId = "local:rollback";
const files = ["a.txt", "b.txt"];

function edit(root: string, actionId: string, paths: readonly string[]): EditorAgentAction {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    actionId,
    idempotencyKey: actionId + "-key",
    sessionId: runtimeEditSession(runId),
    authorityRef: { runId, envelopeDigest },
    type: "applyChangeset",
    changeset: {
      patch: paths
        .map((file) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-before\n+after\n`)
        .join(""),
      files: paths.map((file) => ({
        file,
        expectedContentHash: secureWorkspaceTextDigest(readFileSync(join(root, file), "utf8")),
      })),
    },
  };
}

function openRun(
  path: string,
  root: string,
): {
  readonly ui: ReturnType<typeof buildUiStoreOverDatabase>;
  readonly owner: CodingRuntimeSnapshotStore;
  readonly bound: BoundWorkspaceView;
} {
  const db = openNodeUiDatabase(path);
  const ui = buildUiStoreOverDatabase(db);
  onTestFinished(() => {
    if (db.isOpen) ui.close();
  });
  ui.createProject(root);
  const bound = {
    instance: { workspaceId, executionLocation: "local", repositoryRoot: root },
    binding: { workspaceId, activeRoot: root },
  } as BoundWorkspaceView;
  const owner = createCodingRuntimeRunStore(db).forWorkbench(2);
  owner.create({
    schemaVersion: "1",
    runId,
    state: "running",
    revision: 0,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: at,
    updatedAt: at,
    taskDigest: envelopeDigest,
    operatorDigest: envelopeDigest,
    authorityDigest: envelopeDigest,
    provenanceDigest: envelopeDigest,
    patchByteCount: 0,
    modelRequestCount: 0,
    ...runtimeWorkspaceBindingFacts(bound),
  });
  return { ui, owner, bound };
}

function interruptSecondWrite(root: string): void {
  const writer = createContainedNodeWorkspaceWriter(root);
  _setEditorAgentPatchWriterForTests({
    ...writer,
    writeFileUtf8(path, text, receipt): void {
      if (path === join(root, "b.txt")) throw new Error("blocked write");
      if (receipt === undefined) throw new Error("missing receipt");
      writer.writeFileUtf8(path, text, {
        ...receipt,
        retain(effect): void {
          receipt.retain({
            ...effect,
            restore(): never {
              throw new Error("blocked restore");
            },
          });
        },
      });
    },
  });
}

interface PreparedEdit {
  readonly receipt: Promise<CodingRuntimeMutationOutcome>;
  readonly apply: () => Promise<{ readonly status: string }>;
}

function edits(
  path: string,
  root: string,
): {
  readonly coordinator: CodingRuntimeEditorMutationLeaseCoordinator;
  readonly signal: AbortSignal;
  readonly owner: CodingRuntimeSnapshotStore;
  readonly prepare: (action: EditorAgentAction) => PreparedEdit;
  readonly acknowledge: () => boolean;
  readonly close: () => void;
} {
  const { ui, owner, bound } = openRun(path, root);
  const invocations = createCodingToolInvocationRegistry();
  onTestFinished(() => {
    invocations.dispose();
  });
  const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
    recordRollbackIncomplete: (id) => {
      expect(owner.recordRollbackIncomplete?.(id)).toBe(true);
    },
    invocationRegistry: invocations,
    cancelPendingByAuthorityRun: () => 0,
  });
  const broker = createCodingRuntimeEditorMutationLeaseBroker();
  broker.attach(coordinator.lease);
  const signal = new AbortController().signal;
  // Hold a successful writer's acknowledgement until the other edit has tried to undo.
  let acknowledge: (() => boolean) | undefined;
  const apply = createRuntimeChangesetApplyPort({
    runtimeMutationLease: {
      ...broker,
      complete(request, succeeded, failure): boolean {
        if (!succeeded) return broker.complete(request, false, failure);
        acknowledge = (): boolean => broker.complete(request, true);
        return true;
      },
    },
    store: ui,
    codingRuntimeSnapshotStore: owner,
    workspaceRootAccessResolver: (path) =>
      grantedWorkspaceRootAccess(createOrdinaryWorkspaceRootAccess(path)),
    workspaceLifecycle: {
      getBoundWorkspace: (id, correlation) =>
        id === workspaceId && correlation === runId ? bound : undefined,
    },
  });
  function prepare(action: EditorAgentAction): PreparedEdit {
    const leaseRequest = runtimeEditIdentity(action, {
      runId,
      envelopeDigest,
      workspaceId: projectRuntimeAuthorityValue("workspace", privateWorkspaceId(workspaceId)),
      workspaceRootDigest: editorAgentWorkspaceRootDigest(root),
    });
    const registration = {
      ...leaseRequest,
      requiresReview: false,
      mutationGuard: (): true => true,
    };
    expect(coordinator.register(registration)).toBe(true);
    return {
      receipt: coordinator.waitForMutation(leaseRequest, signal),
      apply: () => apply({ action, leaseRequest, workspaceRoot: root, signal }),
    };
  }
  onTestFinished(() => {
    coordinator.dispose();
    broker.dispose();
  });
  return {
    coordinator,
    signal,
    owner,
    prepare,
    acknowledge: (): boolean => acknowledge?.() ?? false,
    close: (): void => {
      ui.close();
    },
  };
}

it("retains a partial rollback across an overlapping edit and a database reopen", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-rollback-roundtrip-")));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "project");
  mkdirSync(root);
  for (const file of [...files, "c.txt"]) writeFileSync(join(root, file), "before\n");
  const path = join(dir, "runs.db");
  const { coordinator, acknowledge, signal, owner, prepare, close } = edits(path, root);
  onTestFinished(_resetEditorAgentStateForTests);
  const first = prepare(edit(root, "edit-one", files));
  const other = prepare(edit(root, "edit-two", ["c.txt"]));
  expect(await other.apply()).toMatchObject({ status: "succeeded" });
  expect(readFileSync(join(root, "c.txt"), "utf8")).toBe("after\n");
  const idle = coordinator.waitForIdle(signal);
  interruptSecondWrite(root);
  expect(await first.apply()).toMatchObject({ status: "failed" });
  expect(owner.get(runId)?.rollbackIncomplete).toBe(true);
  await expect(first.receipt).resolves.toMatchObject({ refused: "EDIT_ROLLBACK_INCOMPLETE" });
  expect(acknowledge()).toBe(true);
  await expect(other.receipt).resolves.toBe("succeeded");
  await expect(idle).resolves.toBe("idle-failed");
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("after\n");
  expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("before\n");
  owner.transition(runId, {
    state: "failed",
    failureCode: "edits-blocked",
    updatedAt: at,
    terminalAt: at,
    revision: 1,
  });
  close();
  const db = openNodeUiDatabase(path);
  try {
    const store = createCodingRuntimeRunStore(db);
    expect(store.forWorkbench(2).get(runId)).toMatchObject({
      state: "failed",
      rollbackIncomplete: true,
    });
    expect(store.forWorkbench(2).recordRollbackIncomplete?.(runId)).toBe(false);
  } finally {
    db.close();
  }
});
