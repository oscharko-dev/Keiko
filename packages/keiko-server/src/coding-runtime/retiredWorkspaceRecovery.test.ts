import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { runMigrations } from "../store/schema.js";
import type { ActiveWorkspaceView } from "../task-workspace/types.js";
import {
  createCodingRuntimeRunStore,
  type CodingRuntimeRunStore,
} from "./codingRuntimeSnapshotStore.js";
import { retiredWorkspaceRecovery } from "./retiredWorkspaceRecovery.js";

const AT = "2026-12-22T00:00:00.000Z";
const DIGEST = "a".repeat(64);
const ROOT = "/work/interrupted";

function ledgerWithRun(slot: number, interrupted: boolean): CodingRuntimeRunStore {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const ledger = createCodingRuntimeRunStore(db);
  ledger.forWorkbench(slot).create({
    schemaVersion: "1",
    runId: "run-retired",
    state: "starting",
    revision: 0,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: AT,
    updatedAt: AT,
    taskDigest: DIGEST,
    workspaceDigest: createHash("sha256").update(ROOT, "utf8").digest("hex"),
    operatorDigest: DIGEST,
    authorityDigest: DIGEST,
    bindingDigest: DIGEST,
    provenanceDigest: DIGEST,
    patchByteCount: 0,
    modelRequestCount: 0,
  });
  if (interrupted) ledger.markNonterminalRecoveryRequired(AT);
  return ledger;
}

/** Reading the selected checkout proves it on disk; the test only counts how often that happens. */
function selected(root: string): () => ActiveWorkspaceView | undefined {
  return vi.fn(() => ({ binding: { activeRoot: root } }) as ActiveWorkspaceView);
}

describe("retiredWorkspaceRecovery", () => {
  it.each([
    ["no interrupted run", 3, false],
    ["an interrupted run in a window that is still offered", 2, true],
  ])("does not touch the disk when the ledger knows %s", (_name, slot, interrupted) => {
    const readActive = selected(ROOT);
    expect(
      retiredWorkspaceRecovery(ledgerWithRun(slot, interrupted), readActive, 3),
    ).toBeUndefined();
    expect(readActive).not.toHaveBeenCalled();
  });

  it("offers the interrupted run of a window above the lowered limit on its own checkout only", () => {
    const ledger = ledgerWithRun(3, true);
    expect(retiredWorkspaceRecovery(ledger, selected(ROOT), 3)?.runId).toBe("run-retired");
    expect(retiredWorkspaceRecovery(ledger, selected("/work/other"), 3)).toBeUndefined();
    expect(retiredWorkspaceRecovery(ledger, () => undefined, 3)).toBeUndefined();
  });

  it("stays quiet without a ledger", () => {
    const readActive = selected(ROOT);
    expect(retiredWorkspaceRecovery(undefined, readActive, 1)).toBeUndefined();
    expect(readActive).not.toHaveBeenCalled();
  });
});
