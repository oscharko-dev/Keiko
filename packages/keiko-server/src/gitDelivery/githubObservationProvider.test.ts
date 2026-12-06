import { beforeEach, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { readGitRemoteUrl } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createGitHubObservationProvider } from "./githubObservationProvider.js";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (original) => ({
  ...(await original<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>()),
  readGitRemoteUrl: vi.fn(),
}));

const WEB_URL = "https://forge.example";
const WORKSPACE_REPO = { id: 21, owner: "team", name: "project" };
const WORKFLOW_REPO = { id: 22, owner: "team", name: "policy" };
const WORKSPACE_SLUG = "team/project";
const POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Project",
  connection: { id: "stored-connection", generation: 1 },
  connectionCurrent: true,
  generation: 1,
  revision: 1,
  repositories: [],
  defaultRepositoryId: WORKSPACE_REPO.id,
  templateSource: { kind: "repository" },
};
type Connections = NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>;

function fixture(repositories = [WORKSPACE_REPO, WORKFLOW_REPO]): {
  readonly observe: ReturnType<typeof createGitHubObservationProvider>;
  readonly request: ReturnType<typeof vi.fn<Connections["request"]>>;
} {
  const endpoints = githubConnectionEndpoints(WEB_URL);
  if (endpoints === undefined) throw new Error("Invalid fixture installation");
  const scope = createGitHubRepositoryScope(repositories, WORKSPACE_REPO.id, POD.generation);
  const request = vi.fn<Connections["request"]>();
  const observe = createGitHubObservationProvider(
    {
      serverPrincipal: () => "local-principal",
      githubConnections: { request },
      githubPods: {
        list: () => [POD],
        resolve: () => ({ pod: POD, binding: { endpoints, scope, accountId: 7 } }),
        isCurrent: () => true,
      },
    },
    { workspace: contentFreeWorkspaceFor("/workspace") },
  );
  return { observe, request };
}

function response(body: unknown): Extract<GitHubHttpReadResult, { kind: "response" }> {
  return { kind: "response", status: 200, headers: new Headers(), body };
}

beforeEach(() => {
  vi.mocked(readGitRemoteUrl).mockReset().mockResolvedValue(`${WEB_URL}/${WORKSPACE_SLUG}.git`);
});

const ANNOTATIONS = {
  kind: "failure",
  repository: WORKSPACE_SLUG,
  id: 2,
  attempt: 1,
  page: 1,
  view: "annotations",
} as const;

it("keeps sanitized GitHub failure text available to the delivery reader", async () => {
  const { observe, request } = fixture();
  const text = `A fixture failure with token=ghp_${"a".repeat(36)}`;
  request.mockResolvedValue(
    response([{ path: "test.txt", annotation_level: "failure", message: text }]),
  );
  const result = await observe(ANNOTATIONS, new AbortController().signal);
  expect(result).toMatchObject({ exitCode: 0, outputRedacted: true });
  expect(JSON.parse(result.stdout)).toMatchObject([{ path: "test.txt" }]);
  expect(result.stdout).toContain("A fixture failure");
  expect(result.stdout).not.toContain(text);
  expect(result.stdout).not.toContain("ghp_");
});

it("refuses failure text containing the GitHub connection's own credential", async () => {
  const { observe, request } = fixture();
  const sample = "synthetic-owner-credential";
  request.mockResolvedValue({
    ...response([{ annotation_level: "failure", message: sample }]),
    exposesCredential: (text: string) => text.includes(sample),
  });
  const result = await observe(ANNOTATIONS, new AbortController().signal);
  expect(result).toMatchObject({ exitCode: 1, stdout: "", outputRedacted: true });
  expect(result.stderr).not.toContain(sample);
});

it("does not return redacted typed provider metadata as a successful read", async () => {
  const { observe, request } = fixture();
  request.mockResolvedValue(
    response({ total_count: 1, check_runs: [{ name: `ghp_${"c".repeat(36)}` }] }),
  );
  const result = await observe(
    {
      kind: "ci",
      repository: WORKSPACE_SLUG,
      pull: "1",
      head: "a".repeat(40),
      branch: "main",
      page: 1,
      view: "check-runs",
    },
    new AbortController().signal,
  );
  expect(result).toMatchObject({ exitCode: 1, stdout: "", outputRedacted: true });
});

it("reads the required workflow repository when the current Pod includes it", async () => {
  const { observe, request } = fixture();
  request.mockResolvedValue(response({ id: WORKFLOW_REPO.id, full_name: "team/policy" }));
  const result = await observe(
    {
      kind: "workflow-repository",
      repository: WORKSPACE_SLUG,
      id: WORKFLOW_REPO.id,
    },
    new AbortController().signal,
  );
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ id: WORKFLOW_REPO.id, repository: "team/policy" });
  expect(request.mock.calls.map(([, operation]) => operation)).toMatchObject([
    { path: "/repositories/22" },
  ]);
});

it("does not send a request for a required workflow outside the current Pod", async () => {
  const { observe, request } = fixture([WORKSPACE_REPO]);
  const result = await observe(
    {
      kind: "workflow-repository",
      repository: WORKSPACE_SLUG,
      id: WORKFLOW_REPO.id,
    },
    new AbortController().signal,
  );
  expect(result).toMatchObject({ exitCode: 1, stdout: "" });
  expect(request).not.toHaveBeenCalled();
});

it("keeps workflow revision reads on the selected installation and immutable repository", async () => {
  const { observe, request } = fixture();
  const sha = "d".repeat(40);
  request.mockResolvedValue(response({ sha }));
  const operation = {
    kind: "workflow-revision",
    workspaceRepository: WORKSPACE_SLUG,
    repository: "team/policy",
    repositoryId: WORKFLOW_REPO.id,
    ref: "refs/heads/main",
  } as const;
  const signal = new AbortController().signal;
  const result = await observe(operation, signal);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ sha });
  await expect(
    observe({ ...operation, repository: "other/policy" }, signal),
  ).resolves.toMatchObject({
    exitCode: 1,
  });
  expect(request.mock.calls.map(([, request]) => request)).toMatchObject([
    { path: "/repositories/22/commits/refs%2Fheads%2Fmain" },
  ]);
});
