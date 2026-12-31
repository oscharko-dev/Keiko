import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  defaultGitProcessRunner,
  gitEnv,
  type GitProcessOptions,
  type GitProcessResult,
} from "@oscharko-dev/keiko-git";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import "../routes.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";
import {
  configuredSyncRemote,
  runGitHubNativeSync,
  type GitHubNativeSyncDeps,
} from "./githubNativeSync.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";
import { runSyncExecute } from "./syncExecution.js";

vi.mock("./githubNativeFetch.js", () => ({ createGitHubNativeFetch: vi.fn() }));

const WEB_URL = "https://forge.example:8443/github";
const REMOTE = `${WEB_URL}/team/project`;
const REPO = { owner: "Team", name: "Project", id: 21 };
const POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  generation: 1,
  displayName: "Project",
  connection: { id: "connection", generation: 2 },
  connectionCurrent: true,
  repositories: [],
  defaultRepositoryId: REPO.id,
  templateSource: { kind: "repository" },
};
const cleanup: (() => void)[] = [];

afterEach(() => {
  vi.resetAllMocks();
  for (const dispose of cleanup.splice(0)) dispose();
});

function nativeGit(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root, env: gitEnv(), stdio: "ignore" });
}

function repository(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-native-sync-"));
  cleanup.push(() => {
    rmSync(root, { force: true, recursive: true });
  });
  nativeGit(root, "init", "--initial-branch=main", "--template=", "--quiet");
  nativeGit(root, "remote", "add", "origin", REMOTE);
  return root;
}

function connector(current: () => boolean): GitHubNativeSyncDeps {
  const endpoints = githubConnectionEndpoints(WEB_URL);
  if (endpoints === undefined) throw new Error("Synthetic GitHub instance is invalid");
  return {
    serverPrincipal: () => "synthetic-owner",
    githubConnections: {
      prepareFetchCredential: vi.fn(() => ({
        configArgs: [],
        wrapSpawn: (spawn: SpawnFn): SpawnFn => spawn,
      })),
    },
    githubPods: {
      list: () => [POD],
      resolve: () => ({
        pod: POD,
        binding: {
          endpoints,
          scope: createGitHubRepositoryScope([REPO], REPO.id, POD.generation),
          accountId: 7,
        },
      }),
      isCurrent: current,
    },
  };
}

function success(): GitProcessResult {
  return { exitCode: 0, signal: null, stdout: "", stderr: "", truncated: false };
}

describe("Git Delivery HTTPS fetch on a verified GitHub instance", () => {
  it.each([
    ["private", { ...success(), exitCode: 128, stderr: "remote: Repository not found." }],
    ["public", success()],
  ] as const)(
    "reports the result of an anonymous fetch to a %s origin",
    async (access, processResult) => {
      const root = repository();
      const preview = {
        schemaVersion: "1",
        operation: "fetch",
        available: true,
        state: "available",
        remote: "origin",
        detached: false,
        hasRemote: true,
        hasUpstream: false,
        ahead: 0,
        behind: 0,
        dirty: false,
        executable: true,
      } as const;
      const activity = captureActivityLog();
      const fallback = vi.fn(() => Promise.resolve(processResult));
      const result = await runGitHubNativeSync(
        {},
        {
          args: ["fetch", "--no-tags", "origin"],
          options: {
            cwd: root,
            timeoutMs: 1000,
            maxBytes: 1024,
            githubCredentialWebUrls: [WEB_URL],
          },
          preview,
          read: () => Promise.resolve({ ...success(), stdout: `${REMOTE}\n` }),
          fallback,
          correlationId: "synthetic-missing-sync-connection",
          activityLog: activity.sink,
        },
      );
      expect(result).toBe(access === "private" ? "github-connection-required" : processResult);
      expect(fallback).toHaveBeenCalledExactlyOnceWith(
        ["fetch", "--no-tags", "origin"],
        expect.objectContaining({ withoutCredentialHelpers: true }),
      );
      const event = activity.events.find(({ op }) => op === "github.sync.preflight");
      expect(event).toMatchObject({
        op: "github.sync.preflight",
        correlationId: "synthetic-missing-sync-connection",
        level: "warn",
        errorKind: "authority-denied",
        extra: { bindingOutcome: "no-pod" },
      });
      const line = formatActivityLogProofLine(event ?? {});
      expect(line).not.toContain(REMOTE);
      expect(line).not.toContain(root);
      expectActivityLogProof("github.sync.preflight.body-free", line);
    },
  );

  // #4615 AC2: a remote that is not GitHub keeps plain Git and the person's own credential helpers,
  // the same route over HTTPS, SSH and a local path, so the walked local remote stands for each.
  it.each([
    ["fetch", "https://git.example.invalid/team/project.git"],
    ["fetch", "ssh://git@git.example.invalid/team/project.git"],
    ["pull", "git@git.example.invalid:team/project.git"],
    ["pull", "/srv/git/project.git"],
  ] as const)("keeps plain Git for a %s from %s", async (operation, remote) => {
    const root = repository();
    const args =
      operation === "pull" ? ["pull", "--ff-only", "--no-edit"] : ["fetch", "--no-tags", "origin"];
    const preview = {
      schemaVersion: "1",
      operation,
      available: true,
      state: "available",
      remote: "origin",
      detached: false,
      hasRemote: true,
      hasUpstream: operation === "pull",
      ahead: 0,
      behind: 0,
      dirty: false,
      executable: true,
    } as const;
    const activity = captureActivityLog();
    const fallback = vi.fn(() => Promise.resolve(success()));
    const result = await runGitHubNativeSync(
      {},
      {
        args,
        options: { cwd: root, timeoutMs: 1000, maxBytes: 1024, githubCredentialWebUrls: [WEB_URL] },
        preview,
        read: () => Promise.resolve({ ...success(), stdout: `${remote}\n` }),
        fallback,
        correlationId: "synthetic-other-host-sync",
        activityLog: activity.sink,
      },
    );
    expect(result).toEqual(success());
    expect(fallback).toHaveBeenCalledExactlyOnceWith(
      args,
      expect.objectContaining({ withoutCredentialHelpers: false }),
    );
    expect(activity.events.filter(({ op }) => op === "github.sync.preflight")).toEqual([]);
  });

  it("routes the ordinary sync entry point to a scoped connector fetch and refuses a changed remote before import", async () => {
    const root = repository();
    const deps = connector(() => true);
    const activity = captureActivityLog();
    vi.mocked(createGitHubNativeFetch).mockImplementation(
      (scope) => async (): Promise<GitProcessResult> => {
        expect(scope.fetchIsCurrent()).toBe(true);
        scope.reportNegotiation?.("none-shallow");
        expect(await scope.importIsCurrent()).toBe(true);
        nativeGit(root, "remote", "set-url", "origin", `${WEB_URL}/team/other`);
        expect(await scope.importIsCurrent()).toBe(false);
        return success();
      },
    );
    const result = await runSyncExecute("fetch", root, undefined, {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: deps,
      correlationId: "synthetic-fetch",
      activityLog: activity.sink,
    });
    expect(result.outcome).toBe("succeeded");
    expect(deps.githubConnections?.prepareFetchCredential).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ connection: POD.connection, repository: REPO }),
      expect.objectContaining({ correlationId: "synthetic-fetch" }),
    );
    expect(createGitHubNativeFetch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        remoteAlias: "origin",
        remoteUrl: `${WEB_URL}/Team/Project.git`,
      }),
    );
    expect(activity.events.filter((event) => event.op === "github.sync.preflight")).toMatchObject([
      {
        correlationId: "synthetic-fetch",
        extra: { bindingOutcome: "connected", negotiation: "none-shallow" },
      },
    ]);
  });

  it.each([
    ["the repository the card showed", `${WEB_URL}/Team/Project.git`, false],
    ["another repository", `${WEB_URL}/Team/Other.git`, true],
  ] as const)(
    "fetches natively only from the reviewed address when the remote reaches %s",
    async (_case, reviewed, stops) => {
      const deps = connector(() => true);
      const activity = captureActivityLog();
      const onChanged = vi.fn();
      vi.mocked(createGitHubNativeFetch).mockImplementation(
        () => (): Promise<GitProcessResult> => Promise.resolve(success()),
      );
      const result = await runSyncExecute("fetch", repository(), "origin", {
        githubCredentialWebUrls: () => [WEB_URL],
        githubNativeSync: deps,
        correlationId: "synthetic-pinned-fetch",
        activityLog: activity.sink,
        destinationPin: { remoteAlias: "origin", url: reviewed, onChanged },
      });
      expect(result.outcome).toBe(stops ? "git-error" : "succeeded");
      expect(onChanged).toHaveBeenCalledTimes(stops ? 1 : 0);
      expect(createGitHubNativeFetch).toHaveBeenCalledTimes(stops ? 0 : 1);
      // The import is handed the reviewed card, so a pull merges the upstream it showed by name.
      if (!stops)
        expect(createGitHubNativeFetch).toHaveBeenCalledWith(
          expect.objectContaining({
            reviewed: expect.objectContaining({
              pullMerge: expect.any(Function) as unknown,
              stop: expect.any(Function) as unknown,
            }) as unknown,
          }),
        );
      expect(deps.githubConnections?.prepareFetchCredential).toHaveBeenCalledTimes(stops ? 0 : 1);
      expect(
        activity.events.filter(({ op }) => op === "git.sync.destination-pin.stopped"),
      ).toMatchObject(
        stops
          ? [
              {
                correlationId: "synthetic-pinned-fetch",
                errorKind: "target-mutated",
                extra: { stage: "destination-changed" },
              },
            ]
          : [],
      );
    },
  );

  it("carries a pull request checkout's one refspec through the connection, never through Git", async () => {
    const deps = connector(() => true);
    const activity = captureActivityLog();
    vi.mocked(createGitHubNativeFetch).mockImplementation(
      () => (): Promise<GitProcessResult> => Promise.resolve(success()),
    );
    const result = await runSyncExecute("fetch", repository(), "origin", {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: deps,
      correlationId: "synthetic-pull-request-fetch",
      activityLog: activity.sink,
      destinationPin: {
        remoteAlias: "origin",
        url: `${WEB_URL}/Team/Project.git`,
        onChanged: vi.fn(),
        fetchRefspec: "refs/pull/7/head",
      },
    });
    expect(result.outcome).toBe("succeeded");
    expect(deps.githubConnections?.prepareFetchCredential).toHaveBeenCalledOnce();
    expect(createGitHubNativeFetch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ explicitRefspec: "refs/pull/7/head" }),
    );
    expect(activity.events.filter((event) => event.op === "github.sync.preflight")).toMatchObject([
      { correlationId: "synthetic-pull-request-fetch", extra: { bindingOutcome: "connected" } },
    ]);
  });

  it.each([
    [
      "the configured proxy when the egress names one",
      {
        env: {},
        egress: { httpsProxy: "http://proxy.example:3128", noProxy: ["intranet.example"] },
      },
      { httpsProxy: "http://proxy.example:3128" },
    ],
    [
      "no proxy for a host the egress exempts",
      {
        env: {},
        egress: { httpsProxy: "http://proxy.example:3128", noProxy: ["*.example:8443"] },
      },
      { direct: true },
    ],
    ["no proxy when the egress names none", { env: {}, egress: {} }, undefined],
    ["no proxy to a seam that knows no environment", {}, undefined],
  ] as const)("hands the connected fetch %s", async (_, egressSource, expected) => {
    const deps = { ...connector(() => true), ...egressSource };
    vi.mocked(createGitHubNativeFetch).mockImplementation(
      () => (): Promise<GitProcessResult> => Promise.resolve(success()),
    );
    const result = await runSyncExecute("fetch", repository(), "origin", {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: deps,
      correlationId: "synthetic-governed-proxy-fetch",
      activityLog: captureActivityLog().sink,
    });
    expect(result.outcome).toBe("succeeded");
    expect(createGitHubNativeFetch).toHaveBeenCalledOnce();
    expect(vi.mocked(createGitHubNativeFetch).mock.calls[0]?.[0].transport).toEqual(expected);
  });

  it("never starts an anonymous fetch after the admitted connection is revoked", async () => {
    const deps = connector(() => false);
    const result = await runSyncExecute("fetch", repository(), "origin", {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: deps,
    });
    expect(result.outcome).toBe("git-error");
    expect(result.truncated).toBe(true);
    expect(deps.githubConnections?.prepareFetchCredential).not.toHaveBeenCalled();
    expect(createGitHubNativeFetch).not.toHaveBeenCalled();
  });
});

// The 30 s transport deadline is merged into the abort signal for the network phase; the join that
// writes the checkout afterwards must not be killed by it (#4659 review).
function fixtureGit(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    stdio: "ignore",
  });
}

describe("a pull whose checkout takes longer than the transport deadline", () => {
  function pullFixture(): string {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-join-")));
    cleanup.push(() => {
      rmSync(state, { force: true, recursive: true });
    });
    isolateGitConfiguration(join(state, "home"));
    const remote = join(state, "remote.git");
    const root = join(state, "repository");
    const incoming = join(state, "incoming");
    fixtureGit(state, "init", "--quiet", "--bare", "--initial-branch=main", remote);
    fixtureGit(state, "clone", "--quiet", remote, root);
    writeFileSync(join(root, "README.md"), "base\n");
    fixtureGit(root, "add", "--all");
    fixtureGit(root, "commit", "--quiet", "-m", "Base");
    fixtureGit(root, "push", "--quiet", "origin", "main");
    fixtureGit(state, "clone", "--quiet", remote, incoming);
    writeFileSync(join(incoming, ".gitattributes"), "*.dat filter=slow\n");
    writeFileSync(join(incoming, "big.dat"), "payload\n");
    fixtureGit(incoming, "add", "--all");
    fixtureGit(incoming, "commit", "--quiet", "-m", "Incoming");
    fixtureGit(incoming, "push", "--quiet", "origin", "main");
    // The smudge filter runs while Git writes the incoming file: slower than the test's deadline.
    fixtureGit(root, "config", "filter.slow.smudge", "sleep 4; cat");
    return root;
  }

  it("finishes the join the deadline would have killed, through the ordinary sync entry point", async () => {
    const root = pullFixture();
    const result = await runSyncExecute("pull", root, "origin", {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: connector(() => true),
      timeoutMs: 2_000,
      activityLog: captureActivityLog().sink,
    });
    expect(result.outcome).toBe("succeeded");
    expect(existsSync(join(root, "big.dat"))).toBe(true);
    expect(existsSync(join(root, ".gitattributes"))).toBe(true);
  }, 30_000);

  it("is still cancelled by the person's own abort", async () => {
    const root = pullFixture();
    const person = new AbortController();
    const running = runSyncExecute("pull", root, "origin", {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: connector(() => true),
      timeoutMs: 2_000,
      abortSignal: person.signal,
      activityLog: captureActivityLog().sink,
    });
    setTimeout(() => {
      person.abort();
    }, 1_000);
    const result = await running;
    expect(result.outcome).not.toBe("succeeded");
  }, 30_000);
});

describe("what stops the join of a pull once the transport deadline has passed", () => {
  it("keeps the join startable for the connection and the person's cancel, not the deadline", async () => {
    const root = repository();
    const person = new AbortController();
    const seen: { deadline: boolean; join: boolean; cancelled: boolean }[] = [];
    vi.mocked(createGitHubNativeFetch).mockImplementation(
      (scope) => async (): Promise<GitProcessResult> => {
        while (scope.fetchIsCurrent()) await new Promise<void>((resolve) => setImmediate(resolve));
        const join = scope.joinIsCurrent?.() ?? false;
        person.abort();
        seen.push({
          deadline: !scope.fetchIsCurrent(),
          join,
          cancelled: scope.joinIsCurrent?.() === false,
        });
        return success();
      },
    );
    await runSyncExecute("fetch", root, undefined, {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: connector(() => true),
      timeoutMs: 1_500,
      abortSignal: person.signal,
      activityLog: captureActivityLog().sink,
    });
    expect(seen).toEqual([{ deadline: true, join: true, cancelled: true }]);
  }, 30_000);
});

describe("a connected pull of a branch that shares its name with a tag", () => {
  // #4659 review: `symbolic-ref --short` prints `heads/main` when a tag is also named `main`, so the
  // pull stopped before its import as though the checkout had moved.
  it("imports and joins instead of stopping as a changed checkout", async () => {
    const root = repository();
    nativeGit(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "Base",
    );
    nativeGit(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    nativeGit(root, "branch", "--set-upstream-to=origin/main");
    nativeGit(root, "tag", "main");
    const importAdmitted: boolean[] = [];
    vi.mocked(createGitHubNativeFetch).mockImplementation(
      (scope) => async (): Promise<GitProcessResult> => {
        importAdmitted.push(await scope.importIsCurrent());
        return success();
      },
    );
    const result = await runSyncExecute("pull", root, "origin", {
      githubCredentialWebUrls: () => [WEB_URL],
      githubNativeSync: connector(() => true),
      activityLog: captureActivityLog().sink,
    });
    expect(importAdmitted).toEqual([true]);
    expect(result.outcome).toBe("succeeded");
  });
});

describe("the remote a branch with a non-ASCII name is configured for", () => {
  it("is read from the branch's own configuration, not replaced by origin", async () => {
    const root = repository();
    nativeGit(root, "remote", "add", "firma", `${WEB_URL}/team/firma`);
    nativeGit(root, "config", "branch.Prüfung.remote", "firma");
    const read = (args: readonly string[], options: GitProcessOptions): Promise<GitProcessResult> =>
      defaultGitProcessRunner(args, options);
    const options = { cwd: root, timeoutMs: 5000, maxBytes: 16_384 };
    await expect(configuredSyncRemote("Prüfung", { options, read })).resolves.toBe("firma");
    await expect(configuredSyncRemote("Pr\nüfung", { options, read })).resolves.toBe("origin");
  });
});
