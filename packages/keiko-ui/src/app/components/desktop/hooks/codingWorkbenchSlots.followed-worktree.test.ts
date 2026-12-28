import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { followedWorktreeOf, followedWorktreeText } from "./codingWorkbenchSlots";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const WORKTREE = { root: "/work/repo", taskId: "task-1", baseBranch: "dev" };

beforeEach(() => vi.mocked(reportClientDiagnostic).mockClear());

describe("a saved worktree entry", () => {
  it("is read back, and nothing is reported", () => {
    expect(followedWorktreeOf(followedWorktreeText(WORKTREE))).toEqual(WORKTREE);
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
  });

  it("that is damaged names no worktree and is reported without its content", () => {
    expect(followedWorktreeOf('{"root":"/work/repo",')).toBeUndefined();
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "Saved worktree entry was unreadable; dropped.",
      { kind: "other", errorKind: "validation-failed" },
    );
  });
});
