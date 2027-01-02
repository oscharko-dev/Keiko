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
import {
  connectionIdentity,
  createGitHubPushPreparation,
  reviewGitHubPushDestination,
} from "./githubPushPreparation.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", () => ({
  readGitPushRemoteUrls: vi.fn(),
  readGitRemoteUrl: vi.fn(),
}));

// Node loads NODE_EXTRA_CA_CERTS before the test starts. Use only a CA explicitly configured by
// these fixtures so the governed proxy assertion stays independent of machine TLS settings.
vi.mock("@oscharko-dev/keiko-model-gateway/internal/http", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-model-gateway/internal/http")>();
  return {
    ...actual,
    gatewayTrustsAddedCaCertificates: (path?: string): boolean => path !== undefined,
  };
});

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
      githubConnections: { preparePushCredential, listNativeSyncWebUrls: () => [webUrl] },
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

  it.each([
    [
      "through the governed proxy",
      "intranet.example",
      ["-c", "http.proxy=http://proxy.example:3128"],
      {},
    ],
    ["directly to a host it exempts", "*.example:8443", [], { NO_PROXY: "*", no_proxy: "*" }],
  ] as const)("sends the connected push %s", async (_, rule, proxyArgs, pinnedEnv) => {
    const webUrl = "https://forge.example:8443/github";
    const { deps } = fixture(webUrl);
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([`${webUrl}/team/project`]);
    vi.mocked(readGitRemoteUrl).mockResolvedValue(`${webUrl}/team/project`);
    const prepare = createGitHubPushPreparation(
      {
        ...deps,
        env: {},
        egress: { httpsProxy: "http://proxy.example:3128", noProxy: [rule] },
      },
      { workspace: WORKSPACE },
    );
    const prepared = await prepare("origin", new AbortController().signal);
    if (prepared.kind !== "connected") throw new Error(`push was ${prepared.kind}`);
    expect(prepared.credential.configArgs).toEqual([
      ...proxyArgs,
      ...["-c", "credential.helper=synthetic"],
    ]);
    expect(prepared.credential.pinnedEnv).toEqual(pinnedEnv);
  });

  it("stops a push whose governed transport is unusable before it attaches the credential", async () => {
    const webUrl = "https://forge.example:8443/github";
    const { deps, preparePushCredential } = fixture(webUrl);
    const activity = captureActivityLog();
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([`${webUrl}/team/project`]);
    vi.mocked(readGitRemoteUrl).mockResolvedValue(`${webUrl}/team/project`);
    const prepare = createGitHubPushPreparation(
      {
        ...deps,
        env: {},
        egress: { httpsProxy: "socks5://proxy.example:3128" },
        activityLog: activity.sink,
      },
      { workspace: WORKSPACE, correlationId: "fixture-push-transport" },
    );
    await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
      kind: "refused",
      rejection: "transport-unavailable",
    });
    expect(preparePushCredential).not.toHaveBeenCalled();
    const events = activity.events.filter(({ op }) => op === "github.push.preflight");
    expect(events).toMatchObject([
      {
        correlationId: "fixture-push-transport",
        level: "warn",
        errorKind: "unavailable",
        extra: { bindingOutcome: "transport-unavailable" },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("intranet.example");
  });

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
      remoteUrls: ["https://git.example/team/project.git"],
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

  it("routes an underscore Enterprise SSH remote through its verified connection", async () => {
    const webUrl = "https://ghe_internal.example/github";
    const { deps, preparePushCredential } = fixture(webUrl);
    const remote = "git@ghe_internal.example:github/team/project.git";
    vi.mocked(readGitRemoteUrl).mockResolvedValue(remote);
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([remote]);
    const prepare = createGitHubPushPreparation(deps, { workspace: WORKSPACE });
    await expect(prepare("origin", new AbortController().signal)).resolves.toMatchObject({
      kind: "connected",
      remoteUrl: `${webUrl}/Team/Project.git`,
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

const REFUSAL_ERROR_KIND = {
  "not-in-scope": "authority-denied",
  "url-mismatch": "authority-denied",
  "multiple-push-urls": "invalid-request",
  "expected-mismatch": "authority-denied",
  authority: "authority-denied",
  aborted: "cancelled",
} as const;

describe("push destination classification and evidence", () => {
  const projectUrl = "https://github.com/team/project.git";
  const differentUrl = "https://github.com/team/different.git";

  it.each([
    ["not-in-scope", [differentUrl], projectUrl, undefined, true],
    ["url-mismatch", [projectUrl], differentUrl, undefined, true],
    ["multiple-push-urls", [projectUrl, differentUrl], projectUrl, undefined, true],
    ["expected-mismatch", [projectUrl], projectUrl, differentUrl, true],
    ["authority", [projectUrl], projectUrl, undefined, false],
    ["aborted", [projectUrl], projectUrl, undefined, true],
  ] as const)(
    "records one body-free %s refusal",
    async (reason, pushUrls, fetchUrl, expected, current) => {
      const { deps, preparePushCredential } = fixture("https://github.com");
      const activity = captureActivityLog();
      const controller = new AbortController();
      if (reason === "aborted") controller.abort();
      vi.mocked(readGitPushRemoteUrls).mockResolvedValue(pushUrls);
      vi.mocked(readGitRemoteUrl).mockResolvedValue(fetchUrl);
      const prepare = createGitHubPushPreparation(
        { ...deps, activityLog: activity.sink },
        {
          workspace: WORKSPACE,
          correlationId: "fixture-push-refusal",
          expectedRemoteUrl: expected,
          current: () => current,
        },
      );
      await expect(prepare("origin", controller.signal)).resolves.toEqual({ kind: "refused" });
      expect(preparePushCredential).not.toHaveBeenCalled();
      const events = activity.events.filter(({ op }) => op === "github.push.preflight");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        correlationId: "fixture-push-refusal",
        level: "warn",
        errorKind: REFUSAL_ERROR_KIND[reason],
        extra: { bindingOutcome: reason },
      });
      expect(JSON.stringify(events)).not.toContain("github.com/team");
    },
  );

  it.each([
    ["a re-pointed remote", [differentUrl], "refused", "destination-changed"],
    ["a second address", [projectUrl, differentUrl], "refused", "destination-changed"],
    ["the reviewed address", [projectUrl], "connected", "connected"],
  ] as const)(
    "decides the push destination from the read it compares with the card: %s",
    async (_case, pushUrls, kind, outcome) => {
      const { deps, preparePushCredential } = fixture("https://github.com");
      const activity = captureActivityLog();
      vi.mocked(readGitPushRemoteUrls).mockResolvedValue(pushUrls);
      vi.mocked(readGitRemoteUrl).mockResolvedValue(projectUrl);
      const prepared = await createGitHubPushPreparation(
        { ...deps, activityLog: activity.sink },
        { workspace: WORKSPACE, correlationId: "fixture-reviewed", reviewedPushUrls: [projectUrl] },
      )("origin", new AbortController().signal);
      expect(prepared.kind).toBe(kind);
      if (prepared.kind === "refused") expect(prepared.rejection).toBe("destination-changed");
      expect(preparePushCredential).toHaveBeenCalledTimes(kind === "connected" ? 1 : 0);
      expect(readGitPushRemoteUrls).toHaveBeenCalledTimes(1);
      const events = activity.events.filter(({ op }) => op === "github.push.preflight");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        correlationId: "fixture-reviewed",
        ...(kind === "refused"
          ? { level: "warn", errorKind: "target-mutated" }
          : { level: "info" }),
        extra: { bindingOutcome: outcome },
      });
    },
  );

  it.each([
    ["the confirmed connection", undefined, "connected"],
    ["another connection than the confirmed one", '["other",1,1]', "refused"],
    ["no connection where one was confirmed as absent", "none", "refused"],
  ] as const)("sends over %s only", async (_case, reviewed, kind) => {
    const { deps, preparePushCredential } = fixture("https://github.com");
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([projectUrl]);
    vi.mocked(readGitRemoteUrl).mockResolvedValue(projectUrl);
    const target = reviewGitHubPushDestination(deps, projectUrl, "fixture-reviewed");
    const own = connectionIdentity(target.kind === "bound" ? target.binding : undefined);
    expect(own).not.toBe("none");
    const prepared = await createGitHubPushPreparation(deps, {
      workspace: WORKSPACE,
      reviewedPushUrls: [projectUrl],
      reviewedConnection: reviewed ?? own,
    })("origin", new AbortController().signal);
    expect(prepared.kind).toBe(kind);
    if (prepared.kind === "refused") expect(prepared.rejection).toBe("destination-changed");
    expect(preparePushCredential).toHaveBeenCalledTimes(kind === "connected" ? 1 : 0);
  });

  it("refuses a re-pointed generic remote before its addresses reach the push", async () => {
    const { deps } = fixture("https://github.com");
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue(["https://git.example/team/other.git"]);
    await expect(
      createGitHubPushPreparation(deps, {
        workspace: WORKSPACE,
        reviewedPushUrls: ["https://git.example/team/project.git"],
      })("origin", new AbortController().signal),
    ).resolves.toEqual({ kind: "refused", rejection: "destination-changed" });
  });

  it.each([
    ["https://github.com./team/project.git", "refused"],
    ["HTTPS://GITHUB.COM/team/project.git", "connected"],
    ["https://ＧＩＴＨＵＢ．ＣＯＭ/team/project.git", "refused"],
    ["git@ｇｉｔｈｕｂ。ｃｏｍ:team/project.git", "refused"],
    ["ssh://git@ssh.github.com:443/team/project.git", "refused"],
    ["https://github.com.invalid/team/project.git", "unconnected"],
    ["https://github.com:invalid/team/project.git", "refused"],
  ])("routes a GitHub host alias or a distinct remote %s", async (remote, kind) => {
    const { deps, preparePushCredential } = fixture("https://github.com");
    vi.mocked(readGitRemoteUrl).mockResolvedValue(remote);
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([remote]);
    await expect(
      createGitHubPushPreparation(deps, { workspace: WORKSPACE })(
        "origin",
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ kind });
    expect(preparePushCredential).toHaveBeenCalledTimes(kind === "connected" ? 1 : 0);
  });

  it("keeps a configured Enterprise host protected after its Pod expires", async () => {
    const webUrl = "https://stale-enterprise.invalid/github";
    const { deps, preparePushCredential } = fixture(webUrl);
    const stale = {
      ...deps,
      githubPods: {
        list: (): readonly GitHubPodView[] => [{ ...pod, connectionCurrent: false }],
        resolve: vi.fn(() => undefined),
        isCurrent: (): boolean => false,
      },
    };
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([`${webUrl}/team/project`]);
    const activity = captureActivityLog();
    const prepare = createGitHubPushPreparation(
      { ...stale, activityLog: activity.sink },
      { workspace: WORKSPACE, correlationId: "fixture-expired-pod" },
    );
    await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
      kind: "refused",
      rejection: "github-connection-required",
    });
    expect(preparePushCredential).not.toHaveBeenCalled();
    expect(stale.githubPods.resolve).not.toHaveBeenCalled();
    const preflights = activity.events.filter(({ op }) => op === "github.push.preflight");
    expect(preflights).toHaveLength(1);
    const [event] = preflights;
    if (event === undefined) throw new Error("fixture expected push preparation evidence");
    expect(event.correlationId).toBe("fixture-expired-pod");
    expect(
      expectActivityLogProof("github.push.preflight.body-free", formatActivityLogProofLine(event)),
    ).toMatchObject({ bindingOutcome: "no-pod" });
    expect(JSON.stringify(preflights)).not.toContain(webUrl);
    expect(JSON.stringify(preflights)).not.toContain("team/project");
  });

  it("refuses an ambiguous GitHub binding before either connection can mint a credential", async () => {
    const { deps, preparePushCredential } = fixture("https://github.com");
    const first = deps.githubPods?.resolve("fixture-owner", pod.id, pod.generation);
    if (first === undefined) throw new Error("fixture expected a resolved Pod");
    const second = {
      ...pod,
      id: "22222222-2222-4222-8222-222222222222",
      connection: { ...pod.connection, id: "another-connection" },
    };
    const activity = captureActivityLog();
    vi.mocked(readGitPushRemoteUrls).mockResolvedValue([projectUrl]);
    const prepare = createGitHubPushPreparation(
      {
        ...deps,
        activityLog: activity.sink,
        githubPods: {
          list: () => [pod, second],
          resolve: (_owner, id) => ({ ...first, pod: id === pod.id ? pod : second }),
          isCurrent: () => true,
        },
      },
      { workspace: WORKSPACE, correlationId: "fixture-ambiguous-push" },
    );
    await expect(prepare("origin", new AbortController().signal)).resolves.toEqual({
      kind: "refused",
    });
    expect(preparePushCredential).not.toHaveBeenCalled();
    expect(readGitRemoteUrl).not.toHaveBeenCalled();
    const events = activity.events.filter(({ op }) => op === "github.push.preflight");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId: "fixture-ambiguous-push",
      extra: { bindingOutcome: "ambiguous" },
    });
  });
});
