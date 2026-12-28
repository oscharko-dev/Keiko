import { describe, expect, it, vi } from "vitest";
import type { CommandTerminationEvidence } from "@oscharko-dev/keiko-contracts";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { NodeGitWorktreeReaderDeps } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";

// F1 pins the caller's termination evidence through the actual native git dispatch seams: one
// workspace preflight lookup and a connector continuity lookup for each HTTP observation.
const readGitRemoteUrlCalls: NodeGitWorktreeReaderDeps[] = [];
vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>();
  return {
    ...actual,
    readGitRemoteUrl: (deps: NodeGitWorktreeReaderDeps, remoteAlias: string): Promise<string> => {
      readGitRemoteUrlCalls.push(deps);
      return Promise.resolve(`https://github.com/oscharko-dev/${remoteAlias}.git`);
    },
  };
});

function connectorDependencies(): GitHubDeliveryTransportDeps {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new Error("Missing GitHub test endpoints");
  const repository = { id: 21, owner: "oscharko-dev", name: "origin" };
  const pod: GitHubPodView = {
    id: "11111111-1111-4111-8111-111111111111",
    displayName: "Project",
    connection: { id: "stored-connection", generation: 1 },
    connectionCurrent: true,
    revision: 1,
    generation: 1,
    repositories: [],
    defaultRepositoryId: repository.id,
    templateSource: { kind: "repository" },
  };
  return {
    serverPrincipal: () => "local-principal",
    githubPods: {
      list: () => [pod],
      resolve: () => ({
        pod,
        binding: {
          endpoints,
          scope: createGitHubRepositoryScope([repository], repository.id, pod.generation),
          accountId: 7,
        },
      }),
      isCurrent: () => true,
    },
    githubConnections: {
      request: (_connection, request) =>
        Promise.resolve({
          kind: "response",
          status: request.kind === "rest" && request.path.endsWith("/protection") ? 404 : 200,
          headers: new Headers(),
          body: { name: "dev", protected: false },
        }),
      write: () => Promise.reject(new Error("Unexpected GitHub write")),
      preparePushCredential: (): never => {
        throw new Error("Unexpected GitHub push");
      },
    },
  };
}

import {
  createTrustedGitDeliveryBranchProtectionReader,
  signatureRequirementOf,
} from "./branchProtectionPreflight.js";
import { githubOwnerAndRepoFromRemoteUrl } from "../github/repositoryOrigin.js";

describe("githubOwnerAndRepoFromRemoteUrl", () => {
  it.each([
    ["https://github.com/oscharko-dev/Keiko.git", "oscharko-dev/Keiko"],
    ["ssh://git@github.com/oscharko-dev/Keiko.git", "oscharko-dev/Keiko"],
    ["git@github.com:oscharko-dev/Keiko.git", "oscharko-dev/Keiko"],
    ["https://alice@github.com/oscharko-dev/Keiko.git", "oscharko-dev/Keiko"],
  ])("derives a bounded repository operand from %s", (remoteUrl, expected) => {
    expect(githubOwnerAndRepoFromRemoteUrl(remoteUrl)).toBe(expected);
  });

  it.each([
    "https://example.com/oscharko-dev/Keiko.git",
    "https://github.com/oscharko-dev/../Keiko.git",
    "https://token@github.com/oscharko-dev/Keiko.git?credential=secret",
    "--hostname=evil",
  ])("rejects unsupported or ambiguous remote URL %s", (remoteUrl) => {
    expect(githubOwnerAndRepoFromRemoteUrl(remoteUrl)).toBeUndefined();
  });

  // `runCommand` replaces the value of every non-allowlisted env var with `[REDACTED]` before output
  // leaves the spawn boundary. Parsing such a string would silently address a DIFFERENT repository
  // than the checkout's own — and, on the coding-context path, would decide an authorization
  // comparison against a name that is not the real one.
  //
  // These pass because `validRepositorySegment` rejects the marker's brackets, not because of a
  // dedicated marker check: an explicit one was written here and then removed, because removing it
  // changed no case and AGENTS.md §6 prefers deletion to redundant code. They are kept as the pin on
  // that behaviour, so loosening the segment rule cannot quietly re-admit a redacted operand.
  it.each([
    "https://github.com/[REDACTED]-dev/Keiko.git",
    "https://github.com/oscharko-dev/[REDACTED].git",
    "git@github.com:[REDACTED]/Keiko.git",
  ])("refuses a remote URL the spawn boundary redacted: %s", (remoteUrl) => {
    expect(githubOwnerAndRepoFromRemoteUrl(remoteUrl)).toBeUndefined();
  });
});

describe("signatureRequirementOf", () => {
  it("does not collapse provider unavailability into not-required", () => {
    expect(signatureRequirementOf({ outcome: "unavailable" })).toBe("unavailable");
    expect(signatureRequirementOf({ outcome: "unknown" })).toBe("unavailable");
    expect(signatureRequirementOf({ outcome: "unprotected" })).toBe("not-required");
  });
});

function testWorkspace(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

describe("createTrustedGitDeliveryBranchProtectionReader — runCommand termination-evidence wiring (F1)", () => {
  it("passes the SAME onTerminated callback into preflight and both connector remote lookups", async () => {
    readGitRemoteUrlCalls.length = 0;
    const events: CommandTerminationEvidence[] = [];
    const onTerminated = (evidence: CommandTerminationEvidence): void => {
      events.push(evidence);
    };
    const reader = createTrustedGitDeliveryBranchProtectionReader(onTerminated, {
      deps: connectorDependencies(),
    });
    const result = await reader(
      testWorkspace("/nonexistent/keiko-gd-branch-protection"),
      "origin",
      "dev",
    );
    expect(result).toEqual({ outcome: "unprotected" });
    expect(readGitRemoteUrlCalls).toHaveLength(3);
    for (const call of readGitRemoteUrlCalls) expect(call.onTerminated).toBe(onTerminated);
    // The callback genuinely round-trips through to the caller's own sink.
    onTerminated({ reason: "timeout", childPid: 321, windowsTreeKill: "not-attempted" });
    expect(events).toHaveLength(1);
    expect(events[0]?.childPid).toBe(321);
  });

  it("omits a caller callback and uses the owning server sink for connector lookups", async () => {
    readGitRemoteUrlCalls.length = 0;
    const reader = createTrustedGitDeliveryBranchProtectionReader(undefined, {
      deps: connectorDependencies(),
    });
    const result = await reader(
      testWorkspace("/nonexistent/keiko-gd-branch-protection"),
      "origin",
      "dev",
    );
    expect(result).toEqual({ outcome: "unprotected" });
    expect(readGitRemoteUrlCalls).toHaveLength(3);
    expect(readGitRemoteUrlCalls[0]?.onTerminated).toBeUndefined();
    for (const call of readGitRemoteUrlCalls.slice(1))
      expect(call.onTerminated).toBeTypeOf("function");
  });

  it("fails closed without a connector or caller callback", async () => {
    readGitRemoteUrlCalls.length = 0;
    const result = await createTrustedGitDeliveryBranchProtectionReader()(
      testWorkspace("/nonexistent/keiko-gd-branch-protection"),
      "origin",
      "dev",
    );
    expect(result).toEqual({ outcome: "unavailable" });
    expect(readGitRemoteUrlCalls).toHaveLength(1);
    expect(readGitRemoteUrlCalls[0]?.onTerminated).toBeUndefined();
  });
});
