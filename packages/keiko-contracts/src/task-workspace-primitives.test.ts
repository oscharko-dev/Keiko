import { describe, expect, it } from "vitest";

import {
  FOLDER_WORKSPACE_ID_PREFIX,
  isInPlaceWorkspaceId,
  isWorkspaceId,
  TASK_WORKSPACE_ID_DIGEST_LENGTH,
  TASK_WORKSPACE_ID_PREFIX,
  isWorkspaceFailureClass,
  LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX,
  WORKSPACE_FAILURE_CLASSES,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace-primitives";
import * as taskWorkspace from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

const DIGEST = "0123456789abcdef".repeat(4);

describe("task-workspace primitives", () => {
  it("accepts exactly the caller-facing failure classes", () => {
    for (const failureClass of WORKSPACE_FAILURE_CLASSES) {
      expect(isWorkspaceFailureClass(failureClass)).toBe(true);
    }
    for (const value of [undefined, null, 0, "", "Retryable", "retryable ", "toString", {}]) {
      expect(isWorkspaceFailureClass(value)).toBe(false);
    }
  });

  it("recognises an in-place workspace id only with its namespace and full digest", () => {
    expect(isInPlaceWorkspaceId(`${LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX}${DIGEST}`)).toBe(true);
    expect(isInPlaceWorkspaceId(`${FOLDER_WORKSPACE_ID_PREFIX}${DIGEST}`)).toBe(true);
    for (const value of [
      DIGEST,
      `managed:${DIGEST}`,
      `${FOLDER_WORKSPACE_ID_PREFIX}${DIGEST.slice(1)}`,
      `${FOLDER_WORKSPACE_ID_PREFIX}${DIGEST}0`,
      `${FOLDER_WORKSPACE_ID_PREFIX}${DIGEST.toUpperCase()}`,
      `${LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX}${DIGEST}\n`,
      "",
    ]) {
      expect(isInPlaceWorkspaceId(value)).toBe(false);
    }
  });

  it("keeps the task-workspace exports bound to the same primitives", () => {
    expect(taskWorkspace.isWorkspaceFailureClass).toBe(isWorkspaceFailureClass);
    expect(taskWorkspace.WORKSPACE_FAILURE_CLASSES).toBe(WORKSPACE_FAILURE_CLASSES);
    expect(taskWorkspace.isInPlaceWorkspaceId).toBe(isInPlaceWorkspaceId);
    expect(taskWorkspace.LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX).toBe(
      LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX,
    );
    expect(taskWorkspace.FOLDER_WORKSPACE_ID_PREFIX).toBe(FOLDER_WORKSPACE_ID_PREFIX);
  });
});

describe("isWorkspaceId", () => {
  const digest = "a1".repeat(32);
  const worktree = `${TASK_WORKSPACE_ID_PREFIX}${digest.slice(0, TASK_WORKSPACE_ID_DIGEST_LENGTH)}`;

  it("accepts a task worktree, a local checkout and a folder", () => {
    for (const id of [
      worktree,
      `${LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX}${digest}`,
      `${FOLDER_WORKSPACE_ID_PREFIX}${digest}`,
    ])
      expect(isWorkspaceId(id)).toBe(true);
  });

  it("refuses every other shape", () => {
    for (const id of ["", "ws_", `${worktree}0`, `x${worktree}`, `${worktree} `, "ws-a", digest])
      expect(isWorkspaceId(id)).toBe(false);
  });
});
