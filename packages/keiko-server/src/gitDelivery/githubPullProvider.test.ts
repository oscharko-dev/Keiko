import { spawn as spawnProcess } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  createGitPullRequestAdapter,
  readGitRemoteUrl,
  type GitPullRequestProviderCall,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createGitHubPullProvider, gitHubPullFailureReporter } from "./githubPullProvider.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>()),
  readGitRemoteUrl: vi.fn(),
}));

const correlationId = "20723b8b-67a3-4f47-afc3-1598d802f640";
const repo = { id: 17, owner: "example", name: "project" };
const workspace = contentFreeWorkspaceFor("/workspace");
const remote = "https://github.com/example/project.git";
const headSha = "1".repeat(40);
const baseSha = "2".repeat(40);
const branch = "feat/connector";
const pod: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Project",
  connection: { id: "stored-connection", generation: 3 },
  connectionCurrent: true,
  revision: 1,
  generation: 2,
  repositories: [],
  defaultRepositoryId: repo.id,
  templateSource: { kind: "repository" },
};

const created = {
  number: 23,
  node_id: "PR_number23",
  html_url: "https://github.com/example/project/pull/23",
  state: "open",
  draft: true,
  base: { repo: { full_name: "example/project" }, ref: "dev", sha: baseSha },
  head: { repo: { full_name: "example/project" }, ref: branch, sha: headSha },
};

const createRequest = {
  ownerAndRepo: "example/project",
  headBranchName: branch,
  baseBranchName: "dev",
  title: "PR title",
  body: "Synthetic body",
  isDraft: true,
  canonicalGitHubIdentity: true,
  verifiedCommitSha: headSha,
} as const;

type Connections = NonNullable<Parameters<typeof createGitHubPullProvider>[0]["githubConnections"]>;

function fixture(): {
  readonly adapter: ReturnType<typeof createGitPullRequestAdapter>;
  readonly provider: ReturnType<typeof createGitHubPullProvider>;
  readonly request: ReturnType<typeof vi.fn<Connections["request"]>>;
  readonly write: ReturnType<typeof vi.fn<NonNullable<Connections["write"]>>>;
  readonly spawn: typeof spawnProcess;
} {
  const request = vi.fn<Connections["request"]>().mockResolvedValue({
    kind: "response",
    status: 200,
    headers: new Headers(),
    body: { ref: `refs/heads/${branch}`, object: { sha: headSha, type: "commit" } },
  });
  const write = vi.fn<NonNullable<Connections["write"]>>().mockResolvedValue({
    kind: "response",
    status: 201,
    headers: new Headers(),
    body: created,
  });
  const spawn = vi.mocked(spawnProcess);
  const provider = createGitHubPullProvider(
    {
      serverPrincipal: () => "local-principal",
      githubConnections: { request, write },
      githubPods: {
        list: () => [pod],
        isCurrent: () => true,
        resolve: () => ({
          pod,
          binding: {
            endpoints: {
              deployment: "github-com",
              webUrl: "https://github.com",
              restUrl: "https://api.github.com",
              graphqlUrl: "https://api.github.com/graphql",
            },
            scope: createGitHubRepositoryScope([repo], repo.id, pod.generation),
            accountId: 99,
          },
        }),
      },
    },
    { workspace },
  );
  const adapter = createGitPullRequestAdapter({ provider });
  return { adapter, provider, request, write, spawn };
}

beforeEach(() => {
  vi.mocked(spawnProcess).mockClear();
  vi.mocked(readGitRemoteUrl).mockReset().mockResolvedValue(remote);
});

describe("workspace GitHub pull request adapter", () => {
  it("reports a transport exception with correlation and without provider content", async () => {
    const { provider, write } = fixture();
    const record = vi.fn();
    const reportFailure = gitHubPullFailureReporter({ diagnostics: { record } }, correlationId);
    const adapter = createGitPullRequestAdapter({ provider, reportFailure });
    const body = "provider content must stay out of diagnostics";
    write.mockRejectedValueOnce(new Error(body));

    await expect(adapter.createPullRequest(createRequest)).resolves.toMatchObject({
      outcome: "failed",
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ correlationId, source: "github-pull-invocation" }),
    );
    expect(JSON.stringify(record.mock.calls)).not.toContain(body);
  });

  it("reports invalid creation before dispatching a connector write", async () => {
    const { provider, write } = fixture();
    const record = vi.fn();
    const reportFailure = gitHubPullFailureReporter({ diagnostics: { record } }, correlationId);
    const adapter = createGitPullRequestAdapter({ provider, reportFailure });

    await expect(adapter.createPullRequest({ ...createRequest, title: "" })).resolves.toMatchObject(
      {
        outcome: "failed",
      },
    );
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ correlationId, source: "github-pull-validation" }),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("uses the provider for both live-head checks and PR creation without spawning gh", async () => {
    const { adapter, request, write, spawn } = fixture();
    await expect(adapter.createPullRequest(createRequest)).resolves.toMatchObject({
      outcome: "succeeded",
      createdPrExternalId: "23",
      createdPrIdentity: { headSha, baseSha },
    });
    expect(request.mock.calls.map(([, operation]) => operation)).toMatchObject([
      { kind: "rest", path: "/repositories/17/git/ref/heads/feat/connector" },
      { kind: "rest", path: "/repositories/17/git/ref/heads/feat/connector" },
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[1]).toMatchObject({
      kind: "everyday",
      repositoryId: repo.id,
      tool: "github.create-pull-request",
      args: { head: branch, base: "dev", draft: true },
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses if the remote changes between live-head preflight and dispatch", async () => {
    const { adapter, request, write } = fixture();
    request.mockImplementationOnce((): Promise<GitHubHttpReadResult> => {
      vi.mocked(readGitRemoteUrl).mockResolvedValue("https://another.example/example/project.git");
      return Promise.resolve({
        kind: "response",
        status: 200,
        headers: new Headers(),
        body: { ref: `refs/heads/${branch}`, object: { sha: headSha, type: "commit" } },
      });
    });
    await expect(adapter.createPullRequest(createRequest)).resolves.toMatchObject({
      outcome: "failed",
      rejectionReason: "permission-denied",
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("dispatches a body-only PATCH without title, base or draft authority", async () => {
    const { adapter, write, spawn } = fixture();
    await expect(
      adapter.updatePullRequestBody({
        ownerAndRepo: "example/project",
        prExternalId: "23",
        body: "Prepared description",
      }),
    ).resolves.toMatchObject({ outcome: "succeeded" });
    expect(write.mock.calls[0]?.[1]).toEqual({
      kind: "everyday",
      repositoryId: repo.id,
      tool: "github.update-pull-request",
      args: { number: 23, body: "Prepared description" },
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not accept GraphQL status 200 as proof of the approved transition", async () => {
    const { provider, write } = fixture();
    const call: GitPullRequestProviderCall = {
      kind: "set-draft",
      request: { ownerAndRepo: "example/project", prExternalId: "23" },
      nodeId: created.node_id,
      draft: false,
    };
    write.mockImplementation((): Promise<GitHubReviewWriteResult> =>
      Promise.resolve({
        kind: "response",
        status: 200,
        headers: new Headers(),
        body: { errors: [{ type: "FORBIDDEN" }] },
      }),
    );
    await expect(provider(call, new AbortController().signal)).resolves.toMatchObject({
      exitCode: 1,
    });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([200, 502])(
    "stops a draft transition after a truncated PATCH with HTTP %s",
    async (status) => {
      const { adapter, request, write, spawn } = fixture();
      write.mockResolvedValue({
        kind: "response",
        status,
        headers: new Headers(),
        body: undefined,
        truncated: true,
      });
      const result = await adapter.updatePullRequest({
        ...createRequest,
        prExternalId: "23",
        convertToDraft: false,
        convertFromDraft: true,
      });
      expect(result).toMatchObject(
        status === 200
          ? { outcome: "failed", failureClass: "output-truncated" }
          : { outcome: "failed", rejectionReason: "provider-unavailable" },
      );
      expect(request).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("reports a truncated accepted create as unconfirmed", async () => {
    const { adapter, request, write } = fixture();
    write.mockResolvedValue({
      kind: "response",
      status: 201,
      headers: new Headers(),
      body: undefined,
      truncated: true,
    });
    await expect(adapter.createPullRequest(createRequest)).resolves.toMatchObject({
      outcome: "failed",
      failureClass: "output-truncated",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
