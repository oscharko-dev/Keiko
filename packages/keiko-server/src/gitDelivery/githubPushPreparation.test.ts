import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  readGitPushRemoteUrls,
  readGitRemoteUrl,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createGitHubPushPreparation } from "./githubPushPreparation.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", () => ({
  readGitPushRemoteUrls: vi.fn(),
  readGitRemoteUrl: vi.fn(),
}));

const REPO = { id: 21, owner: "Team", name: "Project" };
const WORKSPACE = contentFreeWorkspaceFor("/workspace");
const pod: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Project",
  connection: { id: "stored-connection", generation: 1 },
  connectionCurrent: true,
  revision: 1,
  generation: 1,
  repositories: [],
  defaultRepositoryId: REPO.id,
  templateSource: { kind: "repository" },
};
type PreparationDeps = Parameters<typeof createGitHubPushPreparation>[0];
type PrepareCredential = NonNullable<
  NonNullable<PreparationDeps["githubConnections"]>["preparePushCredential"]
>;

function fixture(webUrl: string): {
  readonly deps: PreparationDeps;
  readonly preparePushCredential: ReturnType<typeof vi.fn<PrepareCredential>>;
} {
  const endpoints = githubConnectionEndpoints(webUrl);
  if (endpoints === undefined) throw new Error("Invalid fixture instance");
  const preparePushCredential = vi.fn<PrepareCredential>(() => ({
    configArgs: ["-c", "credential.helper=synthetic"],
    wrapSpawn: (spawn: SpawnFn): SpawnFn => spawn,
  }));
  return {
    preparePushCredential,
    deps: {
      serverPrincipal: () => "local-principal",
      githubConnections: { preparePushCredential },
      githubPods: {
        list: () => [pod],
        resolve: () => ({
          pod,
          binding: {
            endpoints,
            scope: createGitHubRepositoryScope([REPO], REPO.id, pod.generation),
            accountId: 7,
          },
        }),
        isCurrent: () => true,
      },
    },
  };
}

beforeEach(() => {
  vi.mocked(readGitPushRemoteUrls).mockReset();
  vi.mocked(readGitRemoteUrl).mockReset();
});

describe("connected GitHub push preparation", () => {
  it.each(["https://github.com", "https://region.ghe.com", "https://forge.example:8443/github"])(
    "pins the verified repository credential on %s",
    async (webUrl) => {
      const { deps, preparePushCredential } = fixture(webUrl);
      vi.mocked(readGitPushRemoteUrls).mockResolvedValue([`${webUrl}/team/project`]);
      vi.mocked(readGitRemoteUrl).mockResolvedValue(`${webUrl}/team/project`);
      const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
      await expect(prepare("fork", new AbortController().signal)).resolves.toMatchObject({
        kind: "connected",
        remoteUrl: `${webUrl}/Team/Project.git`,
        credential: { pinnedEnv: {} },
      });
      expect(preparePushCredential).toHaveBeenCalledTimes(1);
      expect(preparePushCredential.mock.calls[0]?.[0]).toMatchObject({
        repository: REPO,
        connection: pod.connection,
      });
    },
  );

  it("denies a second destination or a repository outside the connected Pod", async () => {
    const webUrl = "https://forge.example/github";
    const { deps, preparePushCredential } = fixture(webUrl);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    vi.mocked(readGitPushRemoteUrls)
      .mockResolvedValueOnce([`${webUrl}/team/project`, `${webUrl}/team/other`])
      .mockResolvedValueOnce([`${webUrl}/team/other`]);
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
        kind: "refused",
      });
    expect(preparePushCredential).not.toHaveBeenCalled();
  });

  it("returns an unconnected response for a Git remote on a separate host", async () => {
    const { deps, preparePushCredential } = fixture("https://github.com");
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue(["https://git.example/team/project.git"]);
    await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
      kind: "unconnected",
    });
    expect(preparePushCredential).not.toHaveBeenCalled();
  });

  it("refuses a connected push URL that does not match the remote's fetch identity", async () => {
    const { deps, preparePushCredential } = fixture("https://forge.example/github");
    vi.mocked(readGitRemoteUrl).mockResolvedValue("https://forge.example/github/team/other");
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([
      "https://forge.example/github/team/project",
    ]);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
      kind: "refused",
    });
    expect(preparePushCredential).not.toHaveBeenCalled();
  });

  it("revalidates the tracking remote without minting another push credential", async () => {
    const webUrl = "https://forge.example/github";
    const { deps, preparePushCredential } = fixture(webUrl);
    const remote = `${webUrl}/team/project`;
    vi.mocked(readGitRemoteUrl).mockResolvedValueOnce(remote).mockResolvedValue(`${remote}-other`);
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([remote]);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    const target = await prepare("origin", new AbortController().signal);
    expect(target.kind).toBe("connected");
    if (target.kind !== "connected") throw new Error("connected fixture was not admitted");
    await expect(target.trackingRemoteIsCurrent()).resolves.toBe(false);
    expect(preparePushCredential).toHaveBeenCalledTimes(1);
  });

  it("uses the hosted credential for an SSH clone of the connected repository", async () => {
    const { deps, preparePushCredential } = fixture("https://forge.example/github");
    const remote = "git@forge.example:github/team/project.git";
    vi.mocked(readGitRemoteUrl).mockResolvedValue(remote);
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([remote]);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    await expect(prepare("origin", new AbortController().signal)).resolves.toMatchObject({
      kind: "connected",
      remoteUrl: "https://forge.example/github/Team/Project.git",
    });
    expect(preparePushCredential).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["git@github.com:/team/project.git", "refused"],
    ["git@github.com:team/project.git", "connected"],
    ["git@git.example:team/project.git", "unconnected"],
  ])("routes the SCP remote %s as %s", async (remote, kind) => {
    const { deps, preparePushCredential } = fixture("https://github.com");
    vi.mocked(readGitRemoteUrl).mockResolvedValue(remote);
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([remote]);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    await expect(prepare("origin", new AbortController().signal)).resolves.toMatchObject({ kind });
    expect(preparePushCredential).toHaveBeenCalledTimes(kind === "connected" ? 1 : 0);
  });

  it("refuses malformed remote credentials on a configured Enterprise host", async () => {
    const { deps, preparePushCredential } = fixture("https://forge.example/github");
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([
      "https://wrong-user@forge.example/github/team/project.git",
    ]);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
      kind: "refused",
    });
    expect(preparePushCredential).not.toHaveBeenCalled();
  });
});
