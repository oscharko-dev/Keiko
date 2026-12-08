// A Pod that holds a repository but is no longer current is reported as outdated, so the clone route
// does not tell the person to add a repository they already added.

import { describe, expect, it, vi } from "vitest";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

vi.mock("../connector-pod-lifecycle.js", () => ({
  localConnectorPodOwnerDigest: (): string => "owner-1",
}));

const { inspectGitHubWorkspaceRemote } = await import("./workspaceBinding.js");

const PERMISSIONS = {
  metadata: "verified-read",
  pull_requests: "verified-read",
  contents: "not-yet-verified",
  checks: "not-yet-verified",
  statuses: "not-yet-verified",
  pullRequestWrite: "not-yet-verified",
} as const;

function pod(partial: Partial<GitHubPodView>): GitHubPodView {
  return {
    id: "pod-1",
    displayName: "Pod",
    revision: 1,
    generation: 1,
    connection: { id: "c1", generation: 1 },
    connectionCurrent: true,
    repositories: [{ id: 7, owner: "acme", name: "app", permissions: PERMISSIONS }],
    defaultRepositoryId: 7,
    templateSource: { kind: "repository" },
    ...partial,
  } as unknown as GitHubPodView;
}

function inspect(
  pods: readonly GitHubPodView[],
  resolve: () => unknown = () => undefined,
): ReturnType<typeof inspectGitHubWorkspaceRemote> {
  const deps = {
    githubPods: { list: () => pods, resolve, isCurrent: () => true },
  } as unknown as Parameters<typeof inspectGitHubWorkspaceRemote>[0];
  return inspectGitHubWorkspaceRemote(deps, "https://github.com/acme/app.git");
}

describe("an outdated Pod binding", () => {
  it("is reported when the Pod holding the repository has a replaced connection", () => {
    expect(inspect([pod({ connectionCurrent: false })])).toEqual({
      kind: "unbound",
      reason: "no-pod",
      outdated: true,
    });
  });

  it("is reported when the Pod's generation moved so it cannot be resolved", () => {
    expect(inspect([pod({})])).toMatchObject({ kind: "unbound", outdated: true });
  });

  it("is not reported for a Pod that holds another repository or for no Pod", () => {
    const other = pod({
      connectionCurrent: false,
      repositories: [{ id: 8, owner: "acme", name: "x", permissions: PERMISSIONS }],
    });
    expect(inspect([other])).toEqual({ kind: "unbound", reason: "no-pod" });
    expect(inspect([])).toEqual({ kind: "unbound", reason: "no-pod" });
  });
});
