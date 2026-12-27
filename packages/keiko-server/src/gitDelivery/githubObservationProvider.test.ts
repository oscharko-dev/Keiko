import { beforeEach, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  assessGitCiFacts,
  createGitHubCiReader,
  createGitHubJourneyReader,
  GitWorktreeReadError,
  readGitRemoteUrl,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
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
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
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

function fixture(
  repositories = [WORKSPACE_REPO, WORKFLOW_REPO],
  connected = true,
  current = (): boolean => true,
  webUrl = WEB_URL,
): {
  readonly observe: ReturnType<typeof createGitHubObservationProvider>;
  readonly request: ReturnType<typeof vi.fn<Connections["request"]>>;
  readonly log: ReturnType<typeof captureActivityLog>;
} {
  const endpoints = githubConnectionEndpoints(webUrl);
  if (endpoints === undefined) throw new Error("Invalid fixture installation");
  const scope = createGitHubRepositoryScope(repositories, WORKSPACE_REPO.id, POD.generation);
  const request = vi.fn<Connections["request"]>();
  const log = captureActivityLog();
  const observe = createGitHubObservationProvider(
    {
      serverPrincipal: () => "local-principal",
      activityLog: log.sink,
      githubConnections: connected ? { request } : undefined,
      githubPods: {
        list: () => [POD],
        resolve: () => ({ pod: POD, binding: { endpoints, scope, accountId: 7 } }),
        isCurrent: () => true,
      },
    },
    { repositoryDigest: undefined, workspace: contentFreeWorkspaceFor("/workspace"), current },
  );
  return { observe, request, log };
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

it.each([
  "connection-unavailable",
  "binding-unavailable",
  "repository-mismatch",
  "invalid-request",
  "authority-changed",
  "workflow-outside-scope",
] as const)("records a body-free delivery observation refusal for %s", async (reason) => {
  const { observe, request, log } = fixture(
    [WORKSPACE_REPO],
    reason !== "connection-unavailable",
    () => reason !== "authority-changed",
  );
  if (reason === "binding-unavailable")
    vi.mocked(readGitRemoteUrl).mockResolvedValue("https://other.example/team/project.git");
  const observation =
    reason === "workflow-outside-scope"
      ? ({ kind: "workflow-repository", id: WORKFLOW_REPO.id, repository: WORKSPACE_SLUG } as const)
      : {
          ...ANNOTATIONS,
          repository: reason === "repository-mismatch" ? "team/another" : WORKSPACE_SLUG,
          page: reason === "invalid-request" ? 100 : 1,
        };
  const result = await observe(observation, new AbortController().signal);
  expect(result).toMatchObject({ exitCode: 1, stdout: "" });
  expect(request).not.toHaveBeenCalled();
  const [event] = log.withOp("github.observation.refused");
  const fields = expectActivityLogProof(
    "github.observation.refused.body-free",
    formatActivityLogProofLine(event ?? {}),
  );
  expect(fields).toMatchObject({ operation: observation.kind, reason });
  expect(JSON.stringify(event)).not.toContain(WORKSPACE_SLUG);
});

it.each([
  ["its deadline", new DOMException("deadline", "TimeoutError"), "timed-out", "timeout", "timeout"],
  ["a cancelled request", undefined, "cancelled", "cancelled", "cancelled"],
] as const)(
  "names a read stopped by %s for what it is, not as an authority change",
  async (_, abortReason, reason, failure, errorKind) => {
    const { observe, request, log } = fixture();
    const controller = new AbortController();
    request.mockImplementation(() => {
      controller.abort(abortReason);
      return Promise.resolve({
        kind: "transport-failure",
        reason: "unreachable",
        timedOut: true,
      } as const);
    });
    expect(await observe(ANNOTATIONS, controller.signal)).toMatchObject({
      exitCode: 1,
      stdout: "",
      observationFailure: { reason: failure },
    });
    const [event] = log.withOp("github.observation.refused");
    expect(event).toMatchObject({ level: "warn", errorKind });
    const fields = expectActivityLogProof(
      "github.observation.refused.body-free",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(fields).toMatchObject({ operation: "failure", reason });
  },
);

it.each([
  ["its deadline", new DOMException("deadline", "TimeoutError"), "timed-out", "timeout"],
  ["a cancelled request", undefined, "cancelled", "cancelled"],
] as const)(
  "names a read stopped by %s while the scope is acquired, not as an authority change",
  async (_, abortReason, reason, errorKind) => {
    const { observe, request, log } = fixture();
    const controller = new AbortController();
    vi.mocked(readGitRemoteUrl).mockImplementation(() => {
      controller.abort(abortReason);
      return Promise.resolve(`${WEB_URL}/${WORKSPACE_SLUG}.git`);
    });
    expect(await observe(ANNOTATIONS, controller.signal)).toMatchObject({
      exitCode: 1,
      observationFailure: { reason: errorKind },
    });
    expect(request).not.toHaveBeenCalled();
    const [event] = log.withOp("github.observation.refused");
    expect(event).toMatchObject({ level: "warn", errorKind });
    const fields = expectActivityLogProof(
      "github.observation.refused.body-free",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(fields).toMatchObject({ operation: "failure", reason });
  },
);

it.each([200, 429])("retains a bounded provider rate limit from HTTP %i", async (status) => {
  const { observe, request } = fixture();
  request.mockResolvedValue({
    ...response({ errors: [{ type: "RATE_LIMITED" }], data: null }),
    status,
    headers: new Headers({ "retry-after": "7" }),
  });
  const result = await observe(
    { kind: "journey", repository: WORKSPACE_SLUG, pull: 2, issue: 1, cursor: undefined },
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    exitCode: 1,
    stdout: "",
    observationFailure: { reason: "rate-limited", state: "pending", retryAfterMs: 7000 },
  });
  const reader = createGitHubJourneyReader({ observe, stillAuthorized: () => true });
  expect(
    await reader.readJourney({
      repository: WORKSPACE_SLUG,
      prNumber: 2,
      prNodeId: "PULL_2",
      issueNumber: 1,
      issueIdDigest: "b".repeat(64),
    }),
  ).toMatchObject({ status: "unavailable", failure: { reason: "rate-limited" } });
});

it("waits for the end a primary rate limit names", async () => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  try {
    const { observe, request } = fixture();
    request.mockResolvedValue({
      ...response({ message: "API rate limit exceeded" }),
      status: 403,
      headers: new Headers({
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(1_700_000_000 + 12),
      }),
    });
    expect(await observe(ANNOTATIONS, new AbortController().signal)).toMatchObject({
      observationFailure: { reason: "rate-limited", state: "pending", retryAfterMs: 12_000 },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the wait of a primary rate limit that resets in 45 minutes", async () => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  try {
    const { observe, request } = fixture();
    request.mockResolvedValue({
      ...response({ message: "API rate limit exceeded" }),
      status: 403,
      headers: new Headers({
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(1_700_000_000 + 45 * 60),
      }),
    });
    expect(await observe(ANNOTATIONS, new AbortController().signal)).toMatchObject({
      observationFailure: { reason: "rate-limited", state: "pending", retryAfterMs: 2_700_000 },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("records a missing native remote as a refused observation", async () => {
  const { observe, request, log } = fixture();
  vi.mocked(readGitRemoteUrl).mockRejectedValue(
    new GitWorktreeReadError("Synthetic missing remote"),
  );
  expect(await observe(ANNOTATIONS, new AbortController().signal)).toMatchObject({
    observationFailure: { reason: "invalid-binding", state: "blocked" },
  });
  expect(log.withOp("github.observation.refused")).toHaveLength(1);
  expect(request).not.toHaveBeenCalled();
});

function nativeCiResponse(
  conclusion: "success" | "failure",
  path: string,
  webUrl = "https://github.com",
): GitHubHttpReadResult {
  const paths: Readonly<Record<string, unknown>> = {
    "/pulls/2": {
      number: 2,
      node_id: "PR_2",
      html_url: `${webUrl}/${WORKSPACE_SLUG}/pull/2`,
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      merged: false,
      base: { ref: "main", sha: BASE, repo: { id: 21, full_name: WORKSPACE_SLUG } },
      head: { ref: "work/sample", sha: HEAD, repo: { id: 21, full_name: WORKSPACE_SLUG } },
      title: "Synthetic text outside the CI projection",
    },
    "/branches/main": { name: "main", protected: true, commit: { sha: BASE } },
    "/branches/main/protection": {
      required_status_checks: { strict: false, checks: [{ context: "build", app_id: 7 }] },
    },
    "/rules/branches/main": [],
    [`/commits/${HEAD}/check-runs`]: {
      total_count: 1,
      check_runs: [
        {
          id: 17,
          name: "build",
          app: { id: 7 },
          head_sha: HEAD,
          status: "completed",
          conclusion,
          started_at: "2026-03-01T10:00:00Z",
          completed_at: "2026-03-01T10:01:00Z",
          check_suite: { id: 18 },
          output: { annotations_count: 0, text: "Synthetic annotation kept outside the CI facts" },
        },
      ],
    },
    [`/commits/${HEAD}/statuses`]: [],
    "/actions/runs": { total_count: 0, workflow_runs: [] },
    "/pulls/2/reviews": [],
  };
  const body = paths[path.slice("/repositories/21".length)];
  if (body === undefined) throw new Error("Unexpected GitHub CI read");
  return response(body);
}

it.each([
  ["success", "required-checks-passed"],
  ["failure", "required-checks-failed"],
] as const)(
  "derives %s from native check and branch protection responses",
  async (conclusion, reason) => {
    vi.mocked(readGitRemoteUrl).mockResolvedValue(`https://github.com/${WORKSPACE_SLUG}.git`);
    const { observe, request } = fixture(undefined, true, undefined, "https://github.com");
    request.mockImplementation((_connection, operation) => {
      if (operation.kind !== "rest") throw new Error("Expected a GitHub REST read");
      return Promise.resolve(nativeCiResponse(conclusion, operation.path));
    });
    const reader = createGitHubCiReader({ observe, stillAuthorized: () => true });
    const facts = await reader.readFacts({
      ownerAndRepo: WORKSPACE_SLUG,
      prExternalId: "2",
      baseBranchName: "main",
      headSha: HEAD,
    });
    if (facts.status !== "observed")
      throw new Error(`Native facts refused: ${facts.failure.reason}`);
    expect(assessGitCiFacts(facts)).toMatchObject({ reason });
    expect(JSON.stringify(facts)).not.toContain("Synthetic annotation");
    expect(JSON.stringify(facts)).not.toContain("Synthetic text");
  },
);

it.each([
  ["the bound server", WEB_URL, "observed"],
  ["github.com", "https://github.com", "unavailable"],
  ["a server that looks alike", `${WEB_URL}.attacker.test`, "unavailable"],
])(
  "reads a pull request of a connected server only when it names %s",
  async (_case, named, status) => {
    const { observe, request, log } = fixture();
    request.mockImplementation((_connection, operation) => {
      if (operation.kind !== "rest") throw new Error("Expected a GitHub REST read");
      return Promise.resolve(nativeCiResponse("success", operation.path, named));
    });
    const reader = createGitHubCiReader({ observe, stillAuthorized: () => true });
    const facts = await reader.readFacts({
      ownerAndRepo: WORKSPACE_SLUG,
      prExternalId: "2",
      baseBranchName: "main",
      headSha: HEAD,
    });
    expect(facts.status).toBe(status);
    const refusals = log.withOp("github.observation.refused");
    expect(refusals.map((event) => event.extra?.reason)).toEqual(
      status === "observed" ? [] : ["repository-identity-mismatch"],
    );
    expect(JSON.stringify(refusals)).not.toContain("attacker");
  },
);

it.each([
  ["the bound server", WEB_URL, 0],
  ["github.com", "https://github.com", 1],
])("reads the delivery journey only from %s", async (_case, named, exitCode) => {
  const { observe, request, log } = fixture();
  const url = `${named}/${WORKSPACE_SLUG}/pull/2`;
  const pullRequest = { url, number: 2, repository: { nameWithOwner: WORKSPACE_SLUG } };
  request.mockResolvedValue(
    response({ data: { repository: { databaseId: WORKSPACE_REPO.id, pullRequest } } }),
  );
  const journey = {
    kind: "journey",
    repository: WORKSPACE_SLUG,
    pull: 2,
    issue: 1,
    cursor: undefined,
  } as const;
  const result = await observe(journey, new AbortController().signal);
  expect(result.exitCode).toBe(exitCode);
  expect(log.withOp("github.observation.refused").map((event) => event.extra?.reason)).toEqual(
    exitCode === 0 ? [] : ["repository-identity-mismatch"],
  );
});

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
