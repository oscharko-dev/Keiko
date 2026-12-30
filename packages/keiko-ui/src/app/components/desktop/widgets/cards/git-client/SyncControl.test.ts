import { describe, expect, it } from "vitest";
import type { GitRepositorySummary } from "@/lib/types";
import { deriveSyncView } from "./SyncControl";

function summary(overrides: Partial<GitRepositorySummary> = {}): GitRepositorySummary {
  return {
    schemaVersion: "1",
    root: "/repo",
    state: "available",
    available: true,
    branch: "main",
    detached: false,
    upstream: { ref: "origin/main", remote: "origin", branch: "main" },
    ahead: 0,
    behind: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    clean: true,
    remotes: [{ name: "origin" }],
    truncated: false,
    ...overrides,
  };
}

describe("deriveSyncView (Issue #1576)", () => {
  it("reports a failed Git process without sending the person to open a repository", () => {
    const view = deriveSyncView(
      summary({ available: false, state: "unavailable", reason: "git-error" }),
      false,
    );
    expect(view).toMatchObject({
      action: "blocked",
      disabled: true,
      readFailed: true,
      description: "Could not read the sync state.",
    });
  });

  it.each(["timeout", "not-a-repository"] as const)("keeps %s distinct", (reason) => {
    const view = deriveSyncView(summary({ available: false, state: "unavailable", reason }), false);
    expect(view.readFailed).not.toBe(true);
  });

  it("resolves no-upstream branches with remotes to publish-upstream", () => {
    const view = deriveSyncView(summary({ upstream: undefined }), false);
    expect(view.action).toBe("publish-upstream");
    expect(view.remoteAlias).toBe("origin");
    expect(view.setUpstreamTracking).toBe(true);
  });

  it("resolves ahead-only branches to push", () => {
    expect(deriveSyncView(summary({ ahead: 2 }), false).action).toBe("push");
  });

  it("keeps the existing upstream when offering to recreate its deleted branch", () => {
    const view = deriveSyncView(
      summary({
        branch: "feature",
        upstream: { ref: "origin/topic", remote: "origin", branch: "topic", gone: true },
      }),
      false,
    );

    expect(view).toMatchObject({
      action: "push",
      remoteAlias: "origin",
      sourceBranchName: "feature",
      remoteBranchName: "topic",
      setUpstreamTracking: false,
      disabled: false,
    });
    expect(view.description).toContain("origin/topic");
  });

  it("resolves behind-only branches to pull", () => {
    expect(deriveSyncView(summary({ behind: 3 }), false).action).toBe("pull");
  });

  it("resolves up-to-date branches to fetch", () => {
    expect(deriveSyncView(summary(), false).action).toBe("fetch");
  });

  it("keeps diverged branches safe by fetching and pointing at merge reconciliation", () => {
    const view = deriveSyncView(summary({ ahead: 1, behind: 1 }), false);
    expect(view.action).toBe("fetch");
    expect(view.description).toContain("Diverged");
    expect(view.description).toContain("Merge");
  });

  it("blocks detached, conflicted, and no-remote states", () => {
    expect(deriveSyncView(summary({ detached: true }), false).disabled).toBe(true);
    expect(deriveSyncView(summary({ conflictedCount: 1 }), false).disabled).toBe(true);
    expect(deriveSyncView(summary({ remotes: [] }), false).disabled).toBe(true);
  });
});

describe("deriveSyncView with an unfinished operation (#4659)", () => {
  it.each(["merge", "rebase", "cherry-pick", "revert"] as const)(
    "offers no push or pull while a %s is in progress",
    (operationInProgress) => {
      const view = deriveSyncView(summary({ ahead: 2, operationInProgress }), false);
      expect(view.action).toBe("blocked");
      expect(view.disabled).toBe(true);
      expect(view.description).toContain("terminal");
      expect(view.description).not.toContain("create a branch");
    },
  );
});
