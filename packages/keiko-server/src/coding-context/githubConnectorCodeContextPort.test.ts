import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { readGitRemoteUrl } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { ResolvedGitHubPod } from "../github/podRuntime.js";
import {
  buildGitHubCodeContextArgv,
  buildGitHubCodeContextCommentsArgv,
} from "./codeContextConnector.js";
import { createGitHubConnectorCodeContextPort } from "./githubConnectorCodeContextPort.js";
import { contentFreeWorkspaceFor } from "./githubIssueReaderAuthorization.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", () => ({
  readGitRemoteUrl: vi.fn(),
}));

const remote = "https://github.com/example/project.git";
const workspace = contentFreeWorkspaceFor("/workspace");
const repo = { id: 17, owner: "Example", name: "Project" };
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
const endpoints = {
  deployment: "github-com",
  webUrl: "https://github.com",
  restUrl: "https://api.github.com",
  graphqlUrl: "https://api.github.com/graphql",
} as const;
const ref = {
  source: "github",
  objectKind: "issue",
  objectId: "5",
  ownerAndRepo: "example/project",
} as const;
const issue = {
  id: 23,
  node_id: "native-id",
  state: "open",
  title: "Issue",
  body: "Synthetic body",
  comments: 2,
  html_url: "https://github.com/example/project/issues/5",
};

function fixture(pods: readonly GitHubPodView[] = [pod]): {
  readonly deps: Parameters<typeof createGitHubConnectorCodeContextPort>[0];
  readonly events: ServerLogEvent[];
  readonly request: ReturnType<typeof vi.fn<Request>>;
  readonly current: ReturnType<typeof vi.fn<() => boolean>>;
} {
  const events: ServerLogEvent[] = [];
  const request = vi.fn<Request>().mockResolvedValue({
    kind: "response",
    status: 200,
    headers: new Headers(),
    body: issue,
  });
  const current = vi.fn<() => boolean>().mockReturnValue(true);
  return {
    events,
    request,
    current,
    deps: {
      env: { PATH: "/verified-bin" },
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
      serverPrincipal: () => "local-principal",
      githubConnections: { request },
      githubPods: {
        list: () => pods,
        resolve: (_owner, id): ResolvedGitHubPod | undefined => {
          const found = pods.find((candidate) => candidate.id === id);
          return found === undefined
            ? undefined
            : {
                pod: found,
                binding: {
                  endpoints,
                  scope: createGitHubRepositoryScope([repo], repo.id, pod.generation),
                  accountId: 99,
                },
              };
        },
        isCurrent: current,
      },
    },
  };
}

type Request = NonNullable<
  Parameters<typeof createGitHubConnectorCodeContextPort>[0]["githubConnections"]
>["request"];

beforeEach(() => {
  vi.mocked(readGitRemoteUrl).mockReset().mockResolvedValue(remote);
});

describe("GitHub connector code context", () => {
  it("uses the composed environment for local Git and dispatches a typed issue read by immutable repository ID", async () => {
    const { deps, request, events } = fixture();
    const port = createGitHubConnectorCodeContextPort(deps, workspace);
    await expect(port.readJson(buildGitHubCodeContextArgv(ref))).resolves.toMatchObject({
      id: "23",
      nodeId: "native-id",
      isPullRequest: false,
      body: issue.body,
      url: issue.html_url,
    });
    expect(readGitRemoteUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workspace, processEnv: deps.env }),
      "origin",
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      pod.connection,
      expect.objectContaining({ kind: "rest", path: "/repositories/17/issues/5" }),
      expect.objectContaining({ current: expect.any(Function) as unknown }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ outcome: "succeeded" });
    expect(events[0]?.extra?.byteCount).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(issue.body);
  });

  it("preserves the bounded conversation-comments projection", async () => {
    const { deps, request } = fixture();
    request.mockResolvedValue({
      kind: "response",
      status: 200,
      headers: new Headers(),
      body: [{ id: 32, body: "Comment" }],
    });
    const port = createGitHubConnectorCodeContextPort(deps, workspace);
    await expect(port.readJson(buildGitHubCodeContextCommentsArgv(ref))).resolves.toEqual([
      { id: "32", body: "Comment" },
    ]);
    const operation = request.mock.calls[0]?.[1];
    expect(operation).toMatchObject({ kind: "rest", path: "/repositories/17/issues/5/comments" });
    expect(operation?.kind === "rest" && operation.query.get("per_page")).toBe("50");
  });

  it("uses one workspace binding for concurrent issue and comment reads", async () => {
    const { deps, request } = fixture();
    request.mockImplementation((_connection, operation): Promise<GitHubHttpReadResult> => {
      const comments = operation.kind === "rest" && operation.path.endsWith("/comments");
      return Promise.resolve({
        kind: "response",
        status: 200,
        headers: new Headers(),
        body: comments ? [] : issue,
      });
    });
    const port = createGitHubConnectorCodeContextPort(deps, workspace);
    await expect(
      Promise.all([
        port.readJson(buildGitHubCodeContextArgv(ref)),
        port.readJson(buildGitHubCodeContextCommentsArgv(ref)),
      ]),
    ).resolves.toEqual([expect.objectContaining({ id: "23" }), []]);
    expect(readGitRemoteUrl).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(([connection]) => connection)).toEqual([
      pod.connection,
      pod.connection,
    ]);
  });

  it("refuses a different repository before the connector dispatch", async () => {
    const { deps, request, events } = fixture();
    const port = createGitHubConnectorCodeContextPort(deps, workspace);
    await expect(
      port.readJson(buildGitHubCodeContextArgv({ ...ref, ownerAndRepo: "outside/project" })),
    ).rejects.toMatchObject({ code: "connector-denied" });
    expect(request).not.toHaveBeenCalled();
    expect(events[0]?.extra).toMatchObject({ outcome: "connector-denied", byteCount: 0 });
  });

  it("refuses multiple eligible credentials for the same remote", async () => {
    const { deps, request } = fixture([
      pod,
      { ...pod, id: "other-pod", connection: { ...pod.connection, id: "other-connection" } },
    ]);
    const port = createGitHubConnectorCodeContextPort(deps, workspace);
    await expect(port.readJson(buildGitHubCodeContextArgv(ref))).rejects.toMatchObject({
      code: "connector-denied",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("rechecks the Pod before returning the connector response", async () => {
    const { deps, request, current } = fixture();
    request.mockImplementation(
      (_connection, _operation, context): Promise<GitHubHttpReadResult> => {
        expect(context.current()).toBe(true);
        current.mockReturnValue(false);
        expect(context.current()).toBe(false);
        return Promise.resolve({ kind: "stale-connection" });
      },
    );
    const port = createGitHubConnectorCodeContextPort(deps, workspace);
    await expect(port.readJson(buildGitHubCodeContextArgv(ref))).rejects.toMatchObject({
      code: "connector-denied",
    });
  });
});
