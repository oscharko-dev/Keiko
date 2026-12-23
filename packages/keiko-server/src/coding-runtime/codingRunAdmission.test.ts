import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkoutReservation } from "../workbench-checkout.js";
import { createCodingRunAdmission, createWorkbenchStartReservation } from "./codingRunAdmission.js";
import type { CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";

describe("coding run admission", () => {
  it("admits a task once across competing human and scheduled starts", () => {
    const admission = createCodingRunAdmission();
    const releaseHumanRun = admission.claim("task-1", "run-human");
    const releaseOtherRun = admission.claim("task-2", "run-other");

    expect(releaseHumanRun).toBeTypeOf("function");
    expect(releaseOtherRun).toBeTypeOf("function");
    expect(admission.claim("task-1", "run-wake")).toBeUndefined();
    expect(admission.claim("task-1", "run-human")).toBeUndefined();
    expect(admission.owner("task-1")).toBe("run-human");
    expect(admission.owner("task-2")).toBe("run-other");

    releaseHumanRun?.();

    expect(admission.claim("task-1", "run-wake")).toBeTypeOf("function");
    expect(admission.owner("task-1")).toBe("run-wake");
    expect(admission.owner("task-2")).toBe("run-other");
  });

  it("allows a repeated cleanup without releasing a later claim with the same IDs", () => {
    const admission = createCodingRunAdmission();
    const previous = admission.claim("task-1", "run-1");
    expect(previous).toBeTypeOf("function");
    previous?.();
    expect(admission.owner("task-1")).toBeUndefined();

    const current = admission.claim("task-1", "run-1");
    expect(current).toBeTypeOf("function");
    previous?.();
    expect(admission.owner("task-1")).toBe("run-1");

    current?.();
    expect(admission.owner("task-1")).toBeUndefined();
  });
});

// #4944: an ended run keeps its folder exactly as long as one of its actions may still write there.
describe("the folder of an ended run whose last action still finishes", () => {
  let base: string;
  let folder: WorkspaceInstance;
  let sameFolder: WorkspaceInstance;
  let otherFolder: WorkspaceInstance;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-finishing-folder-")));
    mkdirSync(join(base, "repo"));
    mkdirSync(join(base, "worktree"));
    symlinkSync(join(base, "repo"), join(base, "alias"), "dir");
    const at = (name: string): WorkspaceInstance =>
      ({ managedWorktreePath: join(base, name) }) as WorkspaceInstance;
    [folder, sameFolder, otherFolder] = [at("repo"), at("alias"), at("worktree")];
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("refuses a start there from any window by name and allows every other folder at once", () => {
    const admission = createCodingRunAdmission();
    const reserve = createWorkbenchStartReservation(undefined, admission);
    const release = admission.holdFinishingWorkspace("run-ended", folder);

    expect(reserve("run-next", folder)).toBe("action-finishing");
    expect(reserve("run-other-window", sameFolder)).toBe("action-finishing");
    const elsewhere = reserve("run-elsewhere", otherFolder);
    expect(elsewhere).toBeTypeOf("function");

    release();
    expect(reserve("run-next", folder)).toBeTypeOf("function");
  });

  it("refuses to remove or change the branch of that folder until the action has ended", () => {
    const admission = createCodingRunAdmission();
    const release = admission.holdFinishingWorkspace("run-ended", folder);
    const holds = ({ managedWorktreePath }: WorkspaceInstance): boolean =>
      managedWorktreePath === folder.managedWorktreePath;
    const branchChange = (): (() => void) | undefined =>
      checkoutReservation({
        admission,
        hasBlockingRun: () => false,
        runId: "run-peer",
        workspaceRoot: folder.managedWorktreePath,
      }).reserve();

    // The removal of a worktree and the branch guards ask for the owner of a starting folder.
    expect(admission.startingWorkspaceOwner(holds)).toBe("run-ended");
    expect(admission.startingWorkspaceOwner(holds, "run-ended")).toBeUndefined();
    expect(branchChange()).toBeUndefined();

    release();
    expect(admission.startingWorkspaceOwner(holds)).toBeUndefined();
    const change = branchChange();
    expect(change).toBeTypeOf("function");
    change?.();
  });

  it("names a run that still needs an answer before the finishing action", () => {
    const admission = createCodingRunAdmission();
    admission.holdFinishingWorkspace("run-ended", folder);
    const waiting = { runId: "run-old", windowsCleanup: "pending" } as CodingRuntimeSnapshot;
    const reserve = createWorkbenchStartReservation(
      { workspaceRecovery: () => waiting },
      admission,
    );
    expect(reserve("run-next", folder)).toBe("windows-cleanup-pending");
  });
});
