import { describe, expect, it, vi } from "vitest";

import { createGovernedTaskBranches } from "./governedTaskBranches.js";
import { createProductionTaskBranchPort } from "./productionTaskBranchPort.js";

// #3907: the workspace side of a governed task branch. Three server-owned records move together
// and the one step that can refuse comes first, so a refusal or a later fault leaves nothing moved.

const adoption = {
  runId: "run-branch",
  workspaceDigest: "a".repeat(64),
  branch: "feature/x",
  baseBranch: "main",
  headSha: "1".repeat(40),
};

function fixture(
  options: {
    readonly rebind?: "refuse" | "ok";
    readonly adopt?: "ok" | "throw";
    readonly history?: boolean;
  } = {},
): {
  readonly port: ReturnType<typeof createProductionTaskBranchPort>;
  readonly calls: string[];
  readonly branches: ReturnType<typeof createGovernedTaskBranches>;
  readonly undo: ReturnType<typeof vi.fn>;
} {
  const calls: string[] = [];
  const branches = createGovernedTaskBranches();
  const undo = vi.fn(() => {
    calls.push("undo");
  });
  const port = createProductionTaskBranchPort({
    workspaceId: "local:one",
    lifecycle: {
      admitTaskBranch: (workspaceId) => {
        calls.push(`admit:${workspaceId}`);
        return "admitted";
      },
      adoptTaskBranch: (request) => {
        calls.push(`adopt:${request.workspaceId}:${request.branch}:${request.baseBranch}`);
        // The record must already be in place when the instance moves, or the run would lose its
        // workspace between the two.
        expect(branches.latest("run-branch")?.taskBranch).toBe("feature/x");
        if (options.adopt === "throw") throw new TypeError("instance refused");
        return {} as never;
      },
    },
    branches,
    authority: {
      rebindGitDeliveryBranch: (runId, rebound) => {
        calls.push(`rebind:${runId}:${rebound.headRef}:${rebound.baseRef}`);
        return options.rebind === "refuse" ? undefined : undo;
      },
    },
    ...(options.history === true
      ? {
          followHistory: (runId: string, branch: string): void => {
            calls.push(`history:${runId}:${branch}`);
          },
        }
      : {}),
  });
  return { port, calls, branches, undo };
}

describe("the workspace side of a governed task branch (#3907)", () => {
  it("asks the lifecycle about this run's own workspace", () => {
    const { port, calls } = fixture();
    expect(port?.admit()).toBe("admitted");
    expect(calls).toEqual(["admit:local:one"]);
  });

  it("moves the authority, records the branch and adopts it in the workspace, in that order", () => {
    const { port, calls, branches, undo } = fixture();
    expect(port?.adopt(adoption)).toBe(true);
    expect(calls).toEqual(["rebind:run-branch:feature/x:main", "adopt:local:one:feature/x:main"]);
    expect(branches.latest("run-branch")).toEqual({
      runId: "run-branch",
      taskBranch: "feature/x",
      baseBranch: "main",
      headSha: adoption.headSha,
      workspaceDigest: adoption.workspaceDigest,
    });
    expect(undo).not.toHaveBeenCalled();
  });

  // Seen in the 1.5.9 release walk (#4491): a Full access run created its own task branch, and the
  // task's next message was refused (`conversation-not-admitted`) because its Coding History record
  // still named the old branch while the workspace stood on the new one.
  it("moves the run's Coding History task onto the branch once the workspace adopted it", () => {
    const { port, calls } = fixture({ history: true });
    expect(port?.adopt(adoption)).toBe(true);
    expect(calls).toEqual([
      "rebind:run-branch:feature/x:main",
      "adopt:local:one:feature/x:main",
      "history:run-branch:feature/x",
    ]);
  });

  it("leaves the Coding History task where it was when the move is refused or undone", () => {
    const refused = fixture({ rebind: "refuse", history: true });
    expect(refused.port?.adopt(adoption)).toBe(false);
    expect(refused.calls).not.toContain("history:run-branch:feature/x");
    const undone = fixture({ adopt: "throw", history: true });
    expect(() => undone.port?.adopt(adoption)).toThrow("instance refused");
    expect(undone.calls).not.toContain("history:run-branch:feature/x");
  });

  it("changes nothing when the authority refuses the move", () => {
    const { port, calls, branches } = fixture({ rebind: "refuse" });
    expect(port?.adopt(adoption)).toBe(false);
    expect(calls).toEqual(["rebind:run-branch:feature/x:main"]);
    expect(branches.latest("run-branch")).toBeUndefined();
  });

  it("undoes the authority move and forgets the record when the workspace cannot adopt", () => {
    const { port, calls, branches, undo } = fixture({ adopt: "throw" });
    expect(() => port?.adopt(adoption)).toThrow("instance refused");
    expect(calls).toEqual([
      "rebind:run-branch:feature/x:main",
      "adopt:local:one:feature/x:main",
      "undo",
    ]);
    expect(undo).toHaveBeenCalledOnce();
    expect(branches.latest("run-branch")).toBeUndefined();
  });

  // #4681: the shared-checkout claim is asked for this run's own workspace, and a port composed
  // without one offers no claim rather than an always-granted one.
  it("asks the shared-checkout claim for this run's own workspace", () => {
    const release = vi.fn();
    const claims: string[] = [];
    const port = createProductionTaskBranchPort({
      workspaceId: "local:one",
      lifecycle: { admitTaskBranch: () => "admitted", adoptTaskBranch: () => ({}) as never },
      branches: createGovernedTaskBranches(),
      authority: { rebindGitDeliveryBranch: () => vi.fn() },
      claimCheckout: (workspaceId, correlationId) => {
        claims.push(`${workspaceId}:${String(correlationId)}`);
        return workspaceId === "local:one" ? release : "refused";
      },
    });
    expect(port?.claimCheckout?.("corr-1")).toBe(release);
    expect(claims).toEqual(["local:one:corr-1"]);
    expect(fixture().port?.claimCheckout).toBeUndefined();
  });

  it("offers no port when the lifecycle cannot admit or adopt a task branch", () => {
    const branches = createGovernedTaskBranches();
    const authority = { rebindGitDeliveryBranch: (): undefined => undefined };
    expect(
      createProductionTaskBranchPort({
        workspaceId: "local:one",
        lifecycle: {},
        branches,
        authority,
      }),
    ).toBeUndefined();
    expect(
      createProductionTaskBranchPort({
        workspaceId: "local:one",
        lifecycle: { admitTaskBranch: () => "admitted" },
        branches,
        authority,
      }),
    ).toBeUndefined();
  });
});
