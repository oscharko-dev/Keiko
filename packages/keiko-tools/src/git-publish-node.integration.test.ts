// Integration coverage for the Node governed remote publish adapter (Issue #476) — AC3/AC4/AC5.
// Exercises the real spawn boundary against disposable, hermetic git repositories. The authentication
// control uses a loopback Git HTTP backend and a synthetic account. It proves:
//   * a governed push actually runs through `git push` with the DEDICATED publish allowlist and reaches
//     the remote;
//   * the execution-time rejection classification turns a real non-fast-forward push failure into the
//     typed reason without any string parsing leaking out;
//   * a force push is blocked by policy and the remote is never touched (AC4);
//   * a content-free evidence record is produced for the allowed AND the blocked attempt (AC5).
// Uses local repo config only, so no global git state is read or written and runs are deterministic.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGitDeliveryEvidenceRecord } from "./git-mutation-evidence.js";
import { GIT_MUTATION_ALLOWED_SUBCOMMANDS } from "./git-mutation-adapter.js";
import { readGitWorktreeSnapshot } from "./git-worktree-snapshot-node.js";
import { createNodeGitPublishAdapter } from "./git-publish-node.js";
import { createNodeGitWorktreeAdapter } from "./git-worktree-adapter.js";
import { defaultResolveExecutable, nodeSpawnFn, type SpawnFn } from "./exec.js";
import { GOVERNED_GIT_REMOTE_SANDBOX_POLICY } from "./types.js";
import { prepareGitHubPushAuthentication } from "./git-push-cli-regression/_support.js";
import {
  GIT_PUBLISH_ALLOWED_SUBCOMMANDS,
  runGitPublish,
  type GitPublishLifecycleResult,
  type GitPushCommand,
} from "./git-publish-gateway.js";
import type {
  CommandTerminationEvidence,
  GitDeliveryRepoPolicyPack,
} from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_POLICY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";

let remote: string;
let work: string;
let info: WorkspaceInfo;
let transportError = "";
let transportArguments: readonly string[] = [];
const APPROVED_URL = "https://github.com/owner/repository.git";

const GIT_INTEGRATION_TIMEOUT_MS = 20_000;

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" });
}

function configure(repo: string): void {
  git(repo, ["config", "user.email", "dev@example.com"]);
  git(repo, ["config", "user.name", "Dev"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
}

function workspaceInfo(rootPath: string): WorkspaceInfo {
  return {
    root: rootPath,
    selectedRoot: rootPath,
    name: "demo",
    version: undefined,
    testFramework: "vitest",
    sourceDirs: ["src"],
    testDirs: ["tests"],
    languages: ["typescript"],
    ignoreLines: [],
  };
}

function publishAdapter(
  beforeSpawn?: () => void,
  preserveLegacyHelperAssertion = false,
): ReturnType<typeof createNodeGitPublishAdapter> {
  const processEnv = { PATH: process.env.PATH ?? "" };
  const fixtureCredential = preserveLegacyHelperAssertion
    ? prepareGitHubPushAuthentication(APPROVED_URL, {
        workspace: info,
        processEnv,
        resolveExecutable: () => process.execPath,
      })
    : { configArgs: [], pinnedEnv: {} };
  return createNodeGitPublishAdapter({
    workspace: info,
    processEnv,
    now: () => Date.now(),
    verifiedRemoteUrl: APPROVED_URL,
    spawn: localTransport(beforeSpawn),
    prepareConnectedPush: () =>
      Promise.resolve({
        kind: "connected",
        remoteUrl: APPROVED_URL,
        credential: { ...fixtureCredential, wrapSpawn: (spawn: SpawnFn): SpawnFn => spawn },
        current: () => true,
        trackingRemoteIsCurrent: () => Promise.resolve(true),
      }),
  });
}

function localTransport(beforeSpawn?: () => void): SpawnFn {
  return (command, args, options) => {
    transportArguments = [...args];
    beforeSpawn?.();
    const child = nodeSpawnFn(
      command,
      args.map((arg) => (arg === APPROVED_URL ? remote : arg)),
      options,
    );
    child.stderr?.on("data", (chunk: Buffer) => {
      transportError += chunk.toString("utf8");
    });
    return child;
  };
}

function connectedPublishAdapter(
  options: {
    readonly trackingCurrent?: () => boolean;
    readonly dispatchCurrent?: () => boolean;
    readonly onTrackingFailure?: () => void;
    readonly signal?: AbortSignal;
    readonly onTerminated?: (evidence: CommandTerminationEvidence) => void;
    readonly spawn?: SpawnFn;
    readonly timeoutMs?: number;
  } = {},
): ReturnType<typeof createNodeGitPublishAdapter> {
  return createNodeGitPublishAdapter({
    workspace: info,
    processEnv: { PATH: process.env.PATH ?? "" },
    spawn: options.spawn ?? localTransport(),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    signal: options.signal,
    onTerminated: options.onTerminated,
    beforeUpstreamTracking: options.trackingCurrent,
    ...(options.dispatchCurrent === undefined
      ? {}
      : { beforeRemoteDispatch: options.dispatchCurrent }),
    onUpstreamTrackingFailure: options.onTrackingFailure,
    prepareConnectedPush: () =>
      Promise.resolve({
        kind: "connected",
        remoteUrl: APPROVED_URL,
        credential: {
          configArgs: [],
          pinnedEnv: {},
          wrapSpawn: (spawn: SpawnFn): SpawnFn => spawn,
        },
        current: () => true,
        trackingRemoteIsCurrent: () => Promise.resolve(true),
      }),
  });
}

// A pack permitting push to the `feat/` namespace within the publish ceiling (blocks force).
const SAFE_PACK: GitDeliveryRepoPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  repoId: "test",
  rules: [
    {
      actionKind: "push",
      decision: "constrained",
      constraints: [
        { kind: "risk-class-ceiling", maxRiskClass: "publish" },
        { kind: "branch-pattern", patterns: [{ matchKind: "prefix", value: "feat/" }] },
      ],
    },
  ],
  defaultRule: { decision: "blocked" },
};

// #3394 review: `verifiedCommitSha` defaults to the WORK repo's actual current HEAD (read fresh, at
// call time) so every existing test in this file — none of which cares about drift — keeps
// publishing a command whose pinned commit genuinely matches local state, without each needing to
// know or restate it. A test that DOES want to exercise a stale/moved commit overrides it explicitly
// (see "publishes the approved commit even if the local source branch moves before dispatch" below).
function pushCommand(overrides: Partial<GitPushCommand> = {}): GitPushCommand {
  return {
    kind: "push",
    sourceBranchName: "feat/x",
    remoteAlias: "origin",
    remoteBranchName: "feat/x",
    forcePush: false,
    setUpstreamTracking: false,
    verifiedCommitSha: git(work, ["rev-parse", "HEAD"]).trim(),
    ...overrides,
  };
}

async function governedPush(
  command: GitPushCommand,
  pack: GitDeliveryRepoPolicyPack = SAFE_PACK,
): Promise<GitPublishLifecycleResult> {
  const raw = await readGitWorktreeSnapshot({
    workspace: info,
    processEnv: { PATH: process.env.PATH ?? "" },
    now: () => Date.now(),
  });
  // #3394 review (Decision Point A): mirrors draftDeliveryEffects.ts's `pushSnapshot` exactly. This
  // file exercises ONLY the issue-bound canonical-URL dispatch path (`publishAdapter()` always wires
  // `verifiedRemoteUrl`), which trusts its OWN, stronger drift protection (the caller re-reads and
  // reconciles the actual remote head after every attempt) rather than the interactive route's new
  // local-head preflight comparison — so it must still be able to publish the exact previously
  // approved commit even after this SAME workspace has advanced locally in the meantime (ADR-0085 D1:
  // "a moving local branch can never substitute another commit after approval" — which also means an
  // ADVANCING one must never BLOCK publishing the exact commit that was approved).
  const snapshot = { ...raw, headSha: command.verifiedCommitSha };
  return runGitPublish(
    { command, approval: { required: false } },
    {
      adapter: publishAdapter(),
      snapshot,
      repoPolicyPack: pack,
      now: () => 1_000,
      newActionId: () => "action-int",
    },
  );
}

beforeEach(() => {
  transportError = "";
  transportArguments = [];
  const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-git-publish-")));
  remote = join(base, "remote.git");
  work = join(base, "work");
  git(base, ["init", "--bare", "-q", "remote.git"]);
  git(base, ["init", "-q", "-b", "feat/x", "work"]);
  configure(work);
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, ["add", "--", "a.txt"]);
  git(work, ["commit", "-q", "-m", "feat(x): one"]);
  git(work, ["remote", "add", "origin", remote]);
  info = workspaceInfo(work);
});

afterEach(() => {
  rmSync(join(work, ".."), { recursive: true, force: true });
});

describe("governed remote publish (Node) — AC5", () => {
  it(
    "reports termination for the native publish command after Git reaches the receiver",
    async () => {
      const controller = new AbortController();
      const terminations: CommandTerminationEvidence[] = [];
      let requestPath: string | undefined;
      let childPid: number | undefined;
      const server = createServer((request) => {
        requestPath = request.url;
        controller.abort();
      });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        if (address === null || typeof address === "string")
          throw new Error("Git fixture is not listening");
        const destination = `http://127.0.0.1:${String(address.port)}/remote.git`;
        const adapter = connectedPublishAdapter({
          signal: controller.signal,
          onTerminated: (evidence) => {
            terminations.push(evidence);
          },
          spawn: (command, args, options) => {
            const child = nodeSpawnFn(
              command,
              args.map((arg) => (arg === APPROVED_URL ? destination : arg)),
              options,
            );
            childPid = child.pid;
            return child;
          },
        });
        expect((await adapter.publish(pushCommand())).outcome).toBe("aborted");
        expect(requestPath).toBe("/remote.git/info/refs?service=git-receive-pack");
        expect(terminations).toEqual([expect.objectContaining({ reason: "abort", childPid })]);
        expect(git(remote, ["for-each-ref", "--format=%(refname)"])).toBe("");
      } finally {
        server.closeAllConnections();
        await new Promise<void>((done) => {
          server.close(() => {
            done();
          });
        });
      }
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it("refuses an admitted GitHub URL without a connector credential despite injected process ports", async () => {
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
      verifiedRemoteUrl: APPROVED_URL,
      resolveExecutable: (command, deps): string =>
        command === "gh" ? process.execPath : defaultResolveExecutable(command, deps),
      spawn: localTransport(),
    });
    expect(await adapter.publish(pushCommand())).toMatchObject({
      outcome: "failed",
      rejectionReason: "github-connection-required",
    });
    expect(transportArguments).toEqual([]);
    expect(git(remote, ["for-each-ref", "--format=%(refname)"])).toBe("");
  });
  it("creates the local tracking ref after a connected first push from private Git metadata", async () => {
    git(work, ["branch", "origin/feat/x"]);
    const command = pushCommand({ setUpstreamTracking: true });
    const result = await connectedPublishAdapter().publish(command);
    expect(result.outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
    expect(git(work, ["rev-parse", "--symbolic-full-name", "feat/x@{upstream}"]).trim()).toBe(
      "refs/remotes/origin/feat/x",
    );
  });

  it("asks for the push itself, not for the local record, before anything went out", async () => {
    const trackingCurrent = vi.fn(() => true);
    const result = await connectedPublishAdapter({
      dispatchCurrent: () => false,
      trackingCurrent,
    }).publish(pushCommand());
    expect(result.outcome).not.toBe("succeeded");
    expect(trackingCurrent).not.toHaveBeenCalled();
    expect(git(remote, ["for-each-ref", "--format=%(refname)"])).toBe("");
  });

  it("creates a tracking ref from the effective multi-valued fetch mapping", async () => {
    git(work, [
      "config",
      "--replace-all",
      "remote.origin.fetch",
      "+refs/heads/main:refs/remotes/origin/main",
    ]);
    git(work, [
      "config",
      "--add",
      "remote.origin.fetch",
      "refs/heads/feat/x:refs/remotes/origin/feat/x",
    ]);
    git(work, ["config", "--add", "remote.origin.fetch", "^refs/heads/feat/draft*"]);
    const command = pushCommand({ setUpstreamTracking: true });
    expect((await connectedPublishAdapter().publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
    expect(git(work, ["rev-parse", "--symbolic-full-name", "feat/x@{upstream}"]).trim()).toBe(
      "refs/remotes/origin/feat/x",
    );
  });

  it("leaves tracking unset when a negative fetch mapping excludes an existing tracking ref", async () => {
    const command = pushCommand({ setUpstreamTracking: true });
    git(work, ["update-ref", "refs/remotes/origin/feat/x", command.verifiedCommitSha]);
    git(work, ["config", "--add", "remote.origin.fetch", "^refs/heads/feat/*"]);
    expect((await connectedPublishAdapter().publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["config", "--default", "", "--get", "branch.feat/x.merge"]).trim()).toBe("");
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
  });

  it("moves a tracking ref an earlier fetch left behind to the commit it pushed", async () => {
    const earlier = git(work, ["rev-parse", "HEAD"]).trim();
    git(work, ["push", "origin", `${earlier}:refs/heads/feat/x`]);
    git(work, ["commit", "--allow-empty", "-qm", "next verified commit"]);
    const command = pushCommand({ setUpstreamTracking: true });
    expect((await connectedPublishAdapter().publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
    expect(git(work, ["rev-parse", "--symbolic-full-name", "feat/x@{upstream}"]).trim()).toBe(
      "refs/remotes/origin/feat/x",
    );
  });

  it("keeps a configured upstream when a connected push succeeds", async () => {
    const command = pushCommand({ setUpstreamTracking: true });
    git(work, ["push", "origin", `${command.verifiedCommitSha}:refs/heads/feat/existing`]);
    git(work, ["branch", "--set-upstream-to=origin/feat/existing", "feat/x"]);
    expect((await connectedPublishAdapter().publish(command)).outcome).toBe("succeeded");
    expect(git(work, ["rev-parse", "--symbolic-full-name", "feat/x@{upstream}"]).trim()).toBe(
      "refs/remotes/origin/feat/existing",
    );
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
  });

  it("knows what a repeated connected push left on the server, without asking for tracking", async () => {
    git(work, ["push", "origin", "HEAD:refs/heads/feat/x"]);
    git(work, ["commit", "-qm", "Second push", "--allow-empty"]);
    const command = pushCommand();
    expect((await connectedPublishAdapter().publish(command)).outcome).toBe("succeeded");
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
    expect(git(work, ["config", "--default", "", "--get", "branch.feat/x.merge"]).trim()).toBe("");
  });

  it("keeps a newer tracking ref an own fetch set while a connected push ran", async () => {
    git(work, ["push", "origin", "HEAD:refs/heads/feat/x"]);
    git(work, ["commit", "-qm", "Second push", "--allow-empty"]);
    const command = pushCommand();
    git(work, ["commit", "-qm", "Independent advance", "--allow-empty"]);
    const concurrentSha = git(work, ["rev-parse", "HEAD"]).trim();
    const transport = localTransport();
    let trackingFailures = 0;
    const adapter = connectedPublishAdapter({
      onTrackingFailure: (): void => {
        trackingFailures += 1;
      },
      spawn: (executable, args, options) => {
        if (args.includes("push"))
          git(work, ["update-ref", "refs/remotes/origin/feat/x", concurrentSha]);
        return transport(executable, args, options);
      },
    });
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(concurrentSha);
    expect(trackingFailures).toBe(1);
  });

  it("records the upstream when an own fetch already moved the tracking ref to the push", async () => {
    const command = { ...pushCommand(), setUpstreamTracking: true };
    const transport = localTransport();
    let trackingFailures = 0;
    const adapter = connectedPublishAdapter({
      onTrackingFailure: (): void => {
        trackingFailures += 1;
      },
      spawn: (executable, args, options) => {
        if (args.includes("push"))
          git(work, ["update-ref", "refs/remotes/origin/feat/x", command.verifiedCommitSha]);
        return transport(executable, args, options);
      },
    });
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(git(work, ["rev-parse", "--symbolic-full-name", "feat/x@{upstream}"]).trim()).toBe(
      "refs/remotes/origin/feat/x",
    );
    expect(trackingFailures).toBe(0);
  });

  it("keeps the successful connected push when authority stops local tracking", async () => {
    let trackingFailures = 0;
    const adapter = connectedPublishAdapter({
      trackingCurrent: () => false,
      onTrackingFailure: (): void => {
        trackingFailures += 1;
      },
    });
    const command = pushCommand({ setUpstreamTracking: true });
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/feat/x"])).toBe(
      "",
    );
    expect(trackingFailures).toBe(1);
  });

  it("reports an unanswered connection attempt before the first byte was sent", async () => {
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
      spawn: (_command, _args, options) =>
        nodeSpawnFn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], options),
      timeoutMs: 300,
    });
    expect(await adapter.publish(pushCommand())).toMatchObject({
      outcome: "failed",
      errorCode: "timeout",
      rejectionReason: "remote-unavailable",
    });
  });

  // The commits arrive, and what the push then prints or does is all Keiko gets to see.
  function arrivesThen(script: string): SpawnFn {
    return (_command, _args, options) => {
      git(work, ["push", "-q", remote, "HEAD:refs/heads/feat/x"]);
      return nodeSpawnFn(process.execPath, ["-e", script], options);
    };
  }

  it.each([
    [
      "the connection ends before the server's answer",
      `process.stderr.write("send-pack: unexpected disconnect while reading sideband packet\\nerror: error in sideband demultiplexer\\n"); process.exitCode = 1;`,
      undefined,
      "network-failure",
    ],
    ["Keiko stops a push that takes too long", "setInterval(() => {}, 1000);", 300, "timeout"],
  ])(
    "never calls a push refused when %s",
    async (_case, script, timeoutMs, errorCode) => {
      const command = pushCommand();
      const adapter = connectedPublishAdapter({
        spawn: arrivesThen(script),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      expect(await adapter.publish(command)).toMatchObject({
        outcome: "failed",
        rejectionReason: "no-answer",
        errorCode,
      });
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(
        command.verifiedCommitSha,
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it("installs only the trusted host-scoped HTTPS credential helper after the reset", async () => {
    const commit = git(work, ["rev-parse", "HEAD"]).trim();
    expect(
      (await publishAdapter(undefined, true).publish(pushCommand({ verifiedCommitSha: commit })))
        .outcome,
    ).toBe("succeeded");
    const helper = transportArguments.find((arg) =>
      arg.startsWith("credential.https://github.com.helper="),
    );
    expect(helper).toContain(" auth git-credential");
    expect(transportArguments.indexOf(helper ?? "")).toBeGreaterThan(
      transportArguments.lastIndexOf("credential.helper="),
    );
    expect(transportArguments).toContain("http.followRedirects=false");
  });

  it.each(["pushurl", "insteadOf", "pushInsteadOf", "multiple-urls"])(
    "keeps the approved destination when live %s configuration changes at dispatch",
    async (kind) => {
      const commit = git(work, ["rev-parse", "HEAD"]).trim();
      const diverted = join(work, "..", "diverted.git");
      git(join(work, ".."), ["init", "--bare", "-q", diverted]);
      const adapter = publishAdapter(() => {
        if (kind === "pushurl") git(work, ["config", "remote.origin.pushurl", diverted]);
        else if (kind === "multiple-urls") {
          git(work, ["config", "--add", "remote.origin.pushurl", remote]);
          git(work, ["config", "--add", "remote.origin.pushurl", diverted]);
        } else {
          git(work, ["config", `url.${diverted}.${kind}`, remote]);
          git(work, ["config", "--add", `url.${diverted}.${kind}`, APPROVED_URL]);
        }
      });
      const result = await adapter.publish(pushCommand({ verifiedCommitSha: commit }));
      expect(result.outcome, JSON.stringify({ result, transportError })).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(commit);
      expect(git(diverted, ["for-each-ref", "--format=%(refname)"])).toBe("");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "publishes the approved commit even if the local source branch moves before dispatch",
    async () => {
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      expect(
        (await governedPush(pushCommand({ setUpstreamTracking: true }))).lifecycle.outcome.status,
      ).toBe("succeeded");
      const approved = pushCommand({ verifiedCommitSha });
      writeFileSync(join(work, "a.txt"), "unapproved later change\n");
      git(work, ["add", "--", "a.txt"]);
      git(work, ["commit", "-q", "-m", "feat(x): later"]);
      const movedHead = git(work, ["rev-parse", "HEAD"]).trim();
      expect(movedHead).not.toBe(verifiedCommitSha);

      const result = await governedPush(approved);
      expect(result.lifecycle.outcome.status).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(verifiedCommitSha);
      expect(git(work, ["rev-parse", "HEAD"]).trim()).toBe(movedHead);
      expect(result.lifecycle.envelope.resolvedInputs).toMatchObject({ verifiedCommitSha });
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "publishes the branch to the remote through the dedicated push allowlist",
    async () => {
      const result = await governedPush(pushCommand({ setUpstreamTracking: true }));
      expect(result.lifecycle.outcome.status).toBe("succeeded");
      // The remote actually received the ref.
      expect(git(remote, ["rev-parse", "feat/x"]).trim()).toMatch(/^[0-9a-f]{40}$/);
      // The evidence record for the allowed attempt is content-free and classifies the outcome.
      const record = buildGitDeliveryEvidenceRecord(
        {
          result: result.lifecycle,
          snapshot: contentFreeSnapshot(),
          workflowRunId: "wf",
          repoId: work,
        },
        { now: () => 2_000 },
      );
      expect(record.actionKind).toBe("push");
      expect(record.outcomeClass).toBe("succeeded");
      expect(JSON.stringify(record)).not.toContain(work);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "classifies a real non-fast-forward rejection at execution time",
    async () => {
      // Establish the upstream, then advance the remote from a second clone so the work repo's push is
      // non-fast-forward — but DON'T fetch, so preflight's tracking-ref distance is stale (behind 0) and
      // the rejection is surfaced by the execution-time classifier, not preflight.
      await governedPush(pushCommand({ setUpstreamTracking: true }));
      const other = join(work, "..", "other");
      // Clone the published feat/x branch so the second worktree builds ON c1 and its push fast-forwards
      // the remote to c2.
      git(join(work, ".."), ["clone", "-q", "-b", "feat/x", remote, "other"]);
      configure(other);
      writeFileSync(join(other, "b.txt"), "two\n");
      git(other, ["add", "--", "b.txt"]);
      git(other, ["commit", "-q", "-m", "feat(x): two"]);
      git(other, ["push", "-q", "origin", "feat/x:feat/x"]);
      // The work repo makes its own divergent commit; its stale tracking ref still points at c1.
      writeFileSync(join(work, "a.txt"), "one-prime\n");
      git(work, ["commit", "-q", "-am", "feat(x): one-prime"]);

      const result = await governedPush(pushCommand());
      expect(result.lifecycle.outcome.status).not.toBe("succeeded");
      expect(result.rejection?.reason).toMatch(/non-fast-forward|fetch-first/);
      expect(result.rejection?.disposition).toBe("user-fixable");
      // The remote was NOT advanced to the work repo's commit.
      expect(git(remote, ["log", "--oneline", "feat/x"])).toContain("two");
      expect(git(remote, ["log", "--oneline", "feat/x"])).not.toContain("one-prime");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "classifies a real protected-ref rejection (pre-receive hook declined) at execution time",
    async () => {
      // A SECOND real execution-time category (not non-fast-forward), guarding the phrase table against
      // git-version drift: a declining pre-receive hook on the remote makes a real `git push` print
      // "pre-receive hook declined", which the classifier maps to protected-ref via the genuine
      // execution-time path (the push PASSES preflight + policy first).
      await governedPush(pushCommand({ setUpstreamTracking: true }));
      const hook = join(remote, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(hook, 0o755);
      writeFileSync(join(work, "a.txt"), "declined\n");
      git(work, ["commit", "-q", "-am", "feat(x): declined"]);

      const result = await governedPush(pushCommand());
      expect(result.lifecycle.outcome.status).not.toBe("succeeded");
      expect(result.rejection?.reason).toBe("protected-ref");
      expect(result.rejection?.actionHint).toBe("adjust-policy-target");
      expect(result.rejection?.disposition).toBe("user-fixable");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "blocks a force push by policy and never touches the remote (AC4)",
    async () => {
      await governedPush(pushCommand({ setUpstreamTracking: true }));
      const before = git(remote, ["rev-parse", "feat/x"]).trim();
      // A divergent local history that a force push WOULD overwrite.
      writeFileSync(join(work, "a.txt"), "forced\n");
      git(work, ["commit", "-q", "-am", "feat(x): forced"]);

      const result = await governedPush(pushCommand({ forcePush: true }));
      expect(result.lifecycle.outcome).toMatchObject({
        status: "blocked",
        category: "policy-block",
      });
      // Evidence for the BLOCKED attempt is still recorded (AC5).
      const record = buildGitDeliveryEvidenceRecord(
        {
          result: result.lifecycle,
          snapshot: contentFreeSnapshot(),
          workflowRunId: "wf",
          repoId: work,
        },
        { now: () => 2_000 },
      );
      expect(record.outcomeClass).toBe("blocked");
      expect(git(remote, ["rev-parse", "feat/x"]).trim()).toBe(before);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "blocks a push to a protected/shared target the safe pack does not permit (AC2)",
    async () => {
      await governedPush(pushCommand({ setUpstreamTracking: true }));
      const result = await governedPush(pushCommand({ remoteBranchName: "dev" }));
      expect(result.lifecycle.outcome).toMatchObject({
        status: "blocked",
        category: "policy-block",
      });
      // No `dev` ref was created on the remote.
      expect(() => git(remote, ["rev-parse", "dev"])).toThrow();
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it("keeps push out of the LOCAL mutation allowlist and inside the publish allowlist", () => {
    // #3394 review, §0.1: `branch` joined the publish allowlist for the local-only
    // `--set-upstream-to` tracking follow-up; push itself still never reaches the local allowlist.
    expect(GIT_PUBLISH_ALLOWED_SUBCOMMANDS).toEqual(["push", "branch"]);
    expect(GIT_MUTATION_ALLOWED_SUBCOMMANDS).not.toContain("push");
  });
});

// #3394 review, Decision Point A (§0.1): the interactive route (no canonical GitHub URL wired) must
// dispatch through the SAME remote-alias pinned-refspec path as any other remote host, never through
// `runVerifiedPush` (which requires a literal GitHub URL and would refuse with `precondition-failed`
// for every non-GitHub / interactive push once `verifiedCommitSha` becomes mandatory). No URL
// substitution is needed here at all: "origin" already IS the real bare remote this suite created.
function interactivePublishAdapter(
  onUpstreamTrackingFailure?: () => void,
): ReturnType<typeof createNodeGitPublishAdapter> {
  return createNodeGitPublishAdapter({
    workspace: info,
    processEnv: { PATH: process.env.PATH ?? "" },
    now: () => Date.now(),
    // No `verifiedRemoteUrl` — this is the exact seam shape `pushExecution.ts`'s `publishAdapterFor`
    // uses for every real interactive push (no canonical URL is ever wired for that route).
    spawn: nodeSpawnFn,
    ...(onUpstreamTrackingFailure === undefined ? {} : { onUpstreamTrackingFailure }),
  });
}

it("keeps the no-connection verdict with a one-character proxy login", async () => {
  git(work, ["remote", "set-url", "origin", "http://127.0.0.1/app.git"]);
  const attempt = await createNodeGitPublishAdapter({
    workspace: info,
    processEnv: { PATH: process.env.PATH ?? "" },
    policy: {
      ...GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
      pinnedEnv: { ...GOVERNED_GIT_REMOTE_SANDBOX_POLICY.pinnedEnv, GIT_CONFIG_NOSYSTEM: "1" },
    },
    transport: {
      systemFile: join(work, "test-system"),
      governed: () => ({ httpsProxy: "http://x:s@127.0.0.1" }),
    },
    spawn: (_command, _args, options) =>
      nodeSpawnFn(
        process.execPath,
        [
          "-e",
          // A verdict that is not the fallback, spelt with both login characters.
          "process.stderr.write('fatal: server certificate verification failed for x509');process.exitCode=1;",
        ],
        options,
      ),
  }).publish(pushCommand());
  expect(attempt.rejectionReason).toBe("certificate-not-trusted");
});

it("names unusable proxy settings, never an unreachable server", async () => {
  git(work, ["remote", "set-url", "origin", "http://127.0.0.1/app.git"]);
  const spawned: string[] = [];
  const attempt = await createNodeGitPublishAdapter({
    workspace: info,
    processEnv: { PATH: process.env.PATH ?? "" },
    transport: {
      systemFile: join(work, "test-system"),
      governed: () => {
        throw new Error("git-transport-unavailable");
      },
    },
    spawn: (command, args, options) => {
      spawned.push(...args);
      return nodeSpawnFn(command, args, options);
    },
  }).publish(pushCommand());
  expect(attempt).toMatchObject({
    outcome: "failed",
    errorCode: "precondition-failed",
    rejectionReason: "transport-unavailable",
  });
  expect(spawned).not.toContain("push");
});

it("reports a stopped run, not bad settings, when the person cancels during the lookup", async () => {
  git(work, ["remote", "set-url", "origin", "http://127.0.0.1/app.git"]);
  const controller = new AbortController();
  const attempt = await createNodeGitPublishAdapter({
    workspace: info,
    processEnv: { PATH: process.env.PATH ?? "" },
    signal: controller.signal,
    transport: {
      systemFile: join(work, "test-system"),
      governed: () => {
        controller.abort();
        throw new Error("git-transport-unavailable");
      },
    },
  }).publish(pushCommand());
  expect(attempt.outcome).toBe("aborted");
  expect(attempt.rejectionReason).toBeUndefined();
});

it.each(["global", "url", "environment", "system", "authenticated"])(
  "routes a private push via the %s proxy",
  async (source) => {
    const calls: boolean[] = [];
    const server = createServer((request, response) => {
      if (source === "authenticated" && request.headers["proxy-authorization"] === undefined) {
        request.resume();
        response.setHeader("Connection", "close");
        response.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test fixture"' }).end();
        return;
      }
      calls.push(request.url?.startsWith("http://127.0.0.1/remote.git/") === true);
      response.setHeader("Connection", "close");
      const { username, password } = FIXTURE_ACCOUNT;
      request.headers.authorization =
        "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
      void serveProtectedGit(request, response).catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing port");
      const account = join(work, "..", "proxy-user");
      mkdirSync(account);
      const marker = source === "authenticated" ? "fixture-login:opaque-fixture@" : "";
      const proxy = `http://${marker}127.0.0.1:${String(address.port)}`;
      const url = "http://127.0.0.1/remote.git";
      git(work, ["remote", "set-url", "origin", url]);
      const file = join(account, source === "system" ? "system" : ".gitconfig");
      const section = source === "url" ? `http "${url}"` : "http";
      if (source !== "environment")
        writeFileSync(file, `[${section}]\n proxy = ${proxy}\n proxyAuthMethod = basic\n`);
      // A recording helper stands where the person's keychain would: the leading empty value
      // drops every helper of the host, so no real credential store is reachable.
      const stored = join(account, "stored");
      writeFileSync(stored, "");
      appendFileSync(
        join(account, ".gitconfig"),
        `[credential]\n helper =\n helper = "!f() { { echo $1; cat; } >> '${stored}'; }; f"\n`,
      );
      const argsSeen: string[] = [];

      const result = await createNodeGitPublishAdapter({
        workspace: info,
        timeoutMs: 5000,
        policy: {
          ...GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
          pinnedEnv: { ...GOVERNED_GIT_REMOTE_SANDBOX_POLICY.pinnedEnv, GIT_CONFIG_NOSYSTEM: "1" },
        },
        processEnv: { PATH: process.env.PATH ?? "", HOME: account },
        transport: {
          systemFile: source === "system" ? file : join(account, "isolated-system"),
          governed: () => (source === "environment" ? { httpsProxy: proxy } : undefined),
        },
        spawn: (command, args, options) => {
          argsSeen.push(...args);
          if (args.includes("push")) expect(Object.values(options.env).includes(proxy)).toBe(true);
          return nodeSpawnFn(command, args, options);
        },
      }).publish(pushCommand());
      expect(calls, JSON.stringify(result)).toContain(true);
      expect(result.outcome).toBe("succeeded");
      expect(JSON.stringify({ argsSeen, result })).not.toContain(proxy);
      expect(readFileSync(stored, "utf8")).not.toMatch(/fixture-login|opaque-fixture/u);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  },
);

const FIXTURE_ACCOUNT = { username: "fixture-account", password: "fixture-value" };

async function serveProtectedGit(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { username, password } = FIXTURE_ACCOUNT;
  const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  if (request.headers.authorization !== expected) {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="Git fixture"' }).end();
    return;
  }
  const location = new URL(request.url ?? "/", "http://127.0.0.1");
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Git fixture expected bytes");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const result = execFileSync("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: dirname(remote),
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: username,
      PATH_INFO: location.pathname,
      QUERY_STRING: location.search.slice(1),
      REQUEST_METHOD: request.method ?? "GET",
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      CONTENT_LENGTH: String(body.length),
    },
    input: body,
  });
  const boundary = result.indexOf("\r\n\r\n");
  if (boundary < 0) throw new Error("Git fixture response has no header boundary");
  for (const header of result.subarray(0, boundary).toString().split("\r\n")) {
    const separator = header.indexOf(":");
    const name = header.slice(0, separator);
    const value = header.slice(separator + 1).trim();
    if (name === "Status") response.statusCode = Number.parseInt(value, 10);
    else response.setHeader(name, value);
  }
  response.end(result.subarray(boundary + 4));
}

describe("governed remote publish (Node) — interactive route, remote-alias pinned dispatch (#3394)", () => {
  it("refuses a GitHub origin even if no connector preparation is wired", async () => {
    git(work, ["remote", "set-url", "origin", APPROVED_URL]);
    let spawned = false;
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
      spawn: () => {
        spawned = true;
        throw new Error("Synthetic process boundary");
      },
    });
    expect(await adapter.publish(pushCommand())).toMatchObject({
      outcome: "failed",
      rejectionReason: "github-connection-required",
    });
    expect(spawned).toBe(false);
  });

  it("pins the non-GitHub destination when the remote alias changes at dispatch", async () => {
    const diverted = join(work, "..", "diverted.git");
    git(join(work, ".."), ["init", "--bare", "-q", diverted]);
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
      spawn: (command, args, options) => {
        if (args.includes("push")) git(work, ["remote", "set-url", "--push", "origin", diverted]);
        return nodeSpawnFn(command, [...args], options);
      },
    });
    const command = pushCommand();
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(diverted, ["for-each-ref", "--format=%(refname)"])).toBe("");
  });

  it("refreshes the mapped local tracking ref without setting the branch upstream", async () => {
    git(work, ["push", "origin", "HEAD:refs/heads/feat/x"]);
    git(work, ["commit", "-qm", "Verified publish", "--allow-empty"]);
    const command = pushCommand();
    expect((await interactivePublishAdapter().publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(
      command.verifiedCommitSha,
    );
    expect(git(work, ["config", "--default", "", "--get", "branch.feat/x.merge"]).trim()).toBe("");
  });

  it("preserves a newer tracking ref set after a generic push has captured the old ref", async () => {
    git(work, ["push", "origin", "HEAD:refs/heads/feat/x"]);
    git(work, ["commit", "-qm", "Verified publish", "--allow-empty"]);
    const command = pushCommand();
    git(work, ["commit", "-qm", "Independent advance", "--allow-empty"]);
    const concurrentSha = git(work, ["rev-parse", "HEAD"]).trim();
    let trackingFailures = 0;
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
      onUpstreamTrackingFailure: () => {
        trackingFailures += 1;
      },
      spawn: (executable, args, options) => {
        if (args.includes("push"))
          git(work, ["update-ref", "refs/remotes/origin/feat/x", concurrentSha]);
        return nodeSpawnFn(executable, [...args], options);
      },
    });
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(git(work, ["rev-parse", "refs/remotes/origin/feat/x"]).trim()).toBe(concurrentSha);
    expect(trackingFailures).toBe(1);
  });

  it.skipIf(process.platform === "win32")(
    "uses a protected account helper for non-GitHub HTTP push",
    async () => {
      const server = createServer((request, response) => {
        void serveProtectedGit(request, response).catch((error: unknown) =>
          response.destroy(new Error("Git fixture failed", { cause: error })),
        );
      });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        if (typeof address !== "object" || address === null)
          throw new Error("Git fixture is not listening");
        const accountHome = join(work, "..", "account");
        mkdirSync(accountHome);
        const { username, password } = FIXTURE_ACCOUNT;
        const fixtureHelper = join(accountHome, "credential-fixture");
        writeFileSync(
          fixtureHelper,
          `#!/bin/sh\nprintf '%s\\n' 'username=${username}' 'password=${password}'\n`,
          { mode: 0o755 },
        );
        writeFileSync(
          join(accountHome, ".gitconfig"),
          `[credential]\n\thelper =\n\thelper = "!'${fixtureHelper}'"\n`,
        );
        git(work, [
          "remote",
          "set-url",
          "origin",
          `http://127.0.0.1:${String(address.port)}/remote.git`,
        ]);
        git(work, ["config", "credential.helper", "!exit 1"]);
        const adapter = createNodeGitPublishAdapter({
          workspace: info,
          processEnv: { PATH: process.env.PATH ?? "", HOME: accountHome },
          policy: {
            ...GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
            pinnedEnv: {
              ...GOVERNED_GIT_REMOTE_SANDBOX_POLICY.pinnedEnv,
              GIT_CONFIG_NOSYSTEM: "1",
            },
          },
        });
        const command = pushCommand();
        const outcome = await adapter.publish(command);
        expect(outcome.outcome, JSON.stringify(outcome)).toBe("succeeded");
        expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(
          command.verifiedCommitSha,
        );
      } finally {
        server.close();
        await once(server, "close");
      }
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "pins the refspec to the exact verified commit and publishes through the plain remote alias (no canonical URL)",
    async () => {
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      const result = await interactivePublishAdapter().publish({
        remoteAlias: "origin",
        sourceBranchName: "feat/x",
        remoteBranchName: "feat/x",
        setUpstreamTracking: false,
        verifiedCommitSha,
      });
      expect(result.outcome).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(verifiedCommitSha);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "still establishes upstream tracking via the local-only follow-up when requested, even though the wire refspec is a raw commit",
    async () => {
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      // Before this fix: `git push --set-upstream origin <sha>:refs/heads/feat/x` succeeds and
      // creates the remote branch, but `-u` silently no-ops on a raw-SHA source — no tracking is
      // configured. The Node adapter now runs a separate, local-only `git branch
      // --set-upstream-to=origin/feat/x feat/x` immediately after a successful pinned push.
      const result = await interactivePublishAdapter().publish({
        remoteAlias: "origin",
        sourceBranchName: "feat/x",
        remoteBranchName: "feat/x",
        setUpstreamTracking: true,
        verifiedCommitSha,
      });
      expect(result.outcome).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(verifiedCommitSha);
      expect(git(work, ["rev-parse", "--abbrev-ref", "feat/x@{upstream}"]).trim()).toBe(
        "origin/feat/x",
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  // Review 2026-11-29: tracking is set where the branch has none; an upstream the operator chose,
  // here another branch, is never redirected by a delivery push.
  it(
    "keeps an existing upstream that names another branch, and sets one where none exists",
    async () => {
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      git(work, ["push", "origin", `${verifiedCommitSha}:refs/heads/feat/kept-target`]);
      git(work, ["fetch", "origin"]);
      git(work, ["branch", "--set-upstream-to=origin/feat/kept-target", "feat/x"]);
      const result = await interactivePublishAdapter().publish({
        remoteAlias: "origin",
        sourceBranchName: "feat/x",
        remoteBranchName: "feat/x",
        setUpstreamTracking: true,
        verifiedCommitSha,
      });
      expect(result.outcome).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(verifiedCommitSha);
      expect(git(work, ["rev-parse", "--abbrev-ref", "feat/x@{upstream}"]).trim()).toBe(
        "origin/feat/kept-target",
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  // Review 2026-11-29: a configured upstream whose remote has no fetch mapping does not resolve to a
  // tracking ref, yet it is still the operator's choice and is never redirected.
  it(
    "keeps a configured upstream whose remote has no fetch mapping",
    async () => {
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      git(work, ["remote", "add", "backup", remote]);
      git(work, ["config", "--unset-all", "remote.backup.fetch"]);
      git(work, ["config", "branch.feat/x.remote", "backup"]);
      git(work, ["config", "branch.feat/x.merge", "refs/heads/review"]);
      const result = await interactivePublishAdapter().publish({
        remoteAlias: "origin",
        sourceBranchName: "feat/x",
        remoteBranchName: "feat/x",
        setUpstreamTracking: true,
        verifiedCommitSha,
      });
      expect(result.outcome).toBe("succeeded");
      expect(git(work, ["config", "--get", "branch.feat/x.remote"]).trim()).toBe("backup");
      expect(git(work, ["config", "--get", "branch.feat/x.merge"]).trim()).toBe(
        "refs/heads/review",
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "still reports the push as succeeded even if the best-effort tracking follow-up cannot run, and reports the failure through onUpstreamTrackingFailure",
    async () => {
      // `sourceBranchName` is unused by the pinned push argv itself (the wire refspec is built from
      // `verifiedCommitSha`, never the branch name), but the local-only tracking follow-up DOES need
      // it (`git branch --set-upstream-to=<alias>/<target> <source>`) — an empty value fails that
      // follow-up's own argv validation (a thrown `GitPublishArgvError`, caught before any spawn)
      // while leaving the push completely unaffected, proving the best-effort contract: only the
      // local convenience config write is lost, never the governed, security-relevant push itself.
      // Before this fix there was no `onUpstreamTrackingFailure` seam at all — the failure was
      // silently discarded with no evidence anywhere (AGENTS.md §7/§8); this proves the seam fires
      // exactly once instead.
      let failureCount = 0;
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      const result = await interactivePublishAdapter(() => {
        failureCount += 1;
      }).publish({
        remoteAlias: "origin",
        sourceBranchName: "",
        remoteBranchName: "feat/x",
        setUpstreamTracking: true,
        verifiedCommitSha,
      });
      expect(result.outcome).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(verifiedCommitSha);
      expect(failureCount).toBe(1);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "reports onUpstreamTrackingFailure when the follow-up command itself exits non-zero (not just when its argv cannot be built)",
    async () => {
      // Unlike the empty-`sourceBranchName` case above, `"no-such-local-branch"` is a perfectly
      // valid ref NAME (passes `buildSetUpstreamToArgv`'s own validation) but does not exist as a
      // local branch in this fixture — `git branch --set-upstream-to=…` spawns for real and exits
      // non-zero. `onTerminated` does NOT fire for this shape (exec.ts's `terminate()` only covers a
      // run the harness itself force-terminated — timeout/abort/output-cap — never an ordinary exit),
      // so `onUpstreamTrackingFailure` is the ONLY seam that can observe this failure.
      let failureCount = 0;
      const verifiedCommitSha = git(work, ["rev-parse", "HEAD"]).trim();
      const result = await interactivePublishAdapter(() => {
        failureCount += 1;
      }).publish({
        remoteAlias: "origin",
        sourceBranchName: "no-such-local-branch",
        remoteBranchName: "feat/x",
        setUpstreamTracking: true,
        verifiedCommitSha,
      });
      expect(result.outcome).toBe("succeeded");
      expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(verifiedCommitSha);
      expect(failureCount).toBe(1);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );
});

function contentFreeSnapshot(): {
  headDetached: boolean;
  currentBranchName: string;
  stagedFileCount: number;
  unstagedFileCount: number;
  untrackedFileCount: number;
} {
  return {
    headDetached: false,
    currentBranchName: "feat/x",
    stagedFileCount: 0,
    unstagedFileCount: 0,
    untrackedFileCount: 0,
  };
}

// #4614: the push's repository-config pins and its environment are pinned on the production adapter
// itself. The historical policy fixture in git-publish-node.test.ts runs a hand-copied argv and never
// reaches `buildRunContext`, so it cannot see what the real push is spawned with.
interface RecordedPush {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

function recordPushes(inner: SpawnFn): {
  readonly spawn: SpawnFn;
  readonly pushes: RecordedPush[];
} {
  const pushes: RecordedPush[] = [];
  return {
    pushes,
    spawn: (command, args, options): ReturnType<SpawnFn> => {
      if (args.includes("push")) pushes.push({ args: [...args], env: { ...options.env } });
      return inner(command, args, options);
    },
  };
}

function accountEnvironment(): NodeJS.ProcessEnv {
  const home = join(work, "..", "account-home");
  mkdirSync(home, { recursive: true });
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    SSH_AUTH_SOCK: join(home, "agent.sock"),
    SSH_AGENT_PID: "4242",
    GH_TOKEN: "ambient-gh-value",
    GITHUB_TOKEN: "ambient-github-value",
    GH_HOST: "github.example.test",
    GH_CONFIG_DIR: join(home, "gh"),
    LC_ALL: "de_DE.UTF-8",
    AWS_SECRET_ACCESS_KEY: "ambient-cloud-value",
  };
}

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

function expectGovernedPush(push: RecordedPush | undefined, environment: NodeJS.ProcessEnv): void {
  expect(push).toBeDefined();
  const args = push?.args ?? [];
  for (const pin of [
    "core.fsmonitor=false",
    `core.hooksPath=${NULL_DEVICE}`,
    "core.pager=cat",
    "pager.push=false",
    "alias.push=",
    "credential.helper=",
    "protocol.ext.allow=never",
    "submodule.recurse=false",
    "http.followRedirects=false",
  ]) {
    expect(args[args.indexOf(pin) - 1], pin).toBe("-c");
  }
  expect(args.indexOf("credential.helper=")).toBeLessThan(args.indexOf("push"));
  const env = push?.env ?? {};
  expect(env.HOME).toBe(environment.HOME);
  expect(env.SSH_AUTH_SOCK).toBe(environment.SSH_AUTH_SOCK);
  expect(env.SSH_AGENT_PID).toBe("4242");
  for (const name of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_HOST",
    "GH_CONFIG_DIR",
    "AWS_SECRET_ACCESS_KEY",
  ])
    expect(env[name], name).toBeUndefined();
  expect(env).toMatchObject({
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: NULL_DEVICE,
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
  });
  expect(env.GIT_SSH_COMMAND).toContain("-oBatchMode=yes");
  expect(env.GIT_SSH_COMMAND).toContain("-oStrictHostKeyChecking=yes");
}

describe("governed remote publish (Node) — production push spawn contract (#4614)", () => {
  it("pushes to a non-GitHub remote with neutralized config and only the account environment", async () => {
    const environment = accountEnvironment();
    const recorder = recordPushes(nodeSpawnFn);
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: environment,
      spawn: recorder.spawn,
    });
    const command = pushCommand();
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(git(remote, ["rev-parse", "refs/heads/feat/x"]).trim()).toBe(command.verifiedCommitSha);
    expect(recorder.pushes).toHaveLength(1);
    expectGovernedPush(recorder.pushes[0], environment);
    expect(recorder.pushes[0]?.args.slice(-2)).toEqual([
      expect.stringMatching(/^keiko-publish-[0-9a-f-]{36}$/u),
      `${command.verifiedCommitSha}:refs/heads/feat/x`,
    ]);
  });

  it("pushes a connected GitHub target without the ambient GitHub tokens", async () => {
    const environment = accountEnvironment();
    const recorder = recordPushes(localTransport());
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: environment,
      spawn: recorder.spawn,
      prepareConnectedPush: () =>
        Promise.resolve({
          kind: "connected",
          remoteUrl: APPROVED_URL,
          credential: { configArgs: [], pinnedEnv: {}, wrapSpawn: (spawn: SpawnFn) => spawn },
          current: () => true,
          trackingRemoteIsCurrent: () => Promise.resolve(true),
        }),
    });
    const command = pushCommand();
    expect((await adapter.publish(command)).outcome).toBe("succeeded");
    expect(recorder.pushes).toHaveLength(1);
    expectGovernedPush(recorder.pushes[0], environment);
    expect(recorder.pushes[0]?.args.slice(-2)).toEqual([
      APPROVED_URL,
      `${command.verifiedCommitSha}:refs/heads/feat/x`,
    ]);
  });

  it("carries the connection's governed transport into the push, never over its private metadata", async () => {
    const environment = accountEnvironment();
    const recorder = recordPushes(localTransport());
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: environment,
      spawn: recorder.spawn,
      prepareConnectedPush: () =>
        Promise.resolve({
          kind: "connected",
          remoteUrl: APPROVED_URL,
          credential: {
            configArgs: ["-c", "http.proxy=http://proxy.example:3128"],
            pinnedEnv: { NO_PROXY: "intranet.example", GIT_DIR: "/elsewhere" },
            wrapSpawn: (spawn: SpawnFn) => spawn,
          },
          current: () => true,
          trackingRemoteIsCurrent: () => Promise.resolve(true),
        }),
    });
    expect((await adapter.publish(pushCommand())).outcome).toBe("succeeded");
    const [push] = recorder.pushes;
    expectGovernedPush(push, environment);
    const args = push?.args ?? [];
    expect(args[args.indexOf("http.proxy=http://proxy.example:3128") - 1]).toBe("-c");
    expect(push?.env.NO_PROXY).toBe("intranet.example");
    expect(push?.env.GIT_DIR).toBeDefined();
    expect(push?.env.GIT_DIR).not.toBe("/elsewhere");
  });
});

// The account's own credential helper may carry its secret in the helper line itself. Keiko reads that
// line to hand it to the push: Git must get it unchanged, and nothing Keiko reports may contain it.
describe("governed remote publish (Node) — a credential helper that holds its secret", () => {
  const destination = "https://git.example.invalid/team/repo.git";
  const secret = `ghp_${"k".repeat(36)}`;
  const helper = `!f() { echo username=x; echo password=${secret}; }; f`;

  type Receiver = "accepts" | "is-gone" | "cannot-start" | "has-too-many-helpers";

  // Everything the adapter hands its owner about a failure, with what a logger would read of it.
  function described(error: unknown): string {
    if (!(error instanceof Error)) return JSON.stringify(error);
    return [error.message, error.stack, described(error.cause), JSON.stringify(error)].join("\n");
  }

  async function publishWithHelper(receiver: Receiver): Promise<{
    readonly pushArguments: readonly string[];
    readonly reported: string;
    readonly outcome: string;
  }> {
    const home = join(work, "..", "home");
    mkdirSync(home);
    const config = join(home, ".gitconfig");
    git(work, ["config", "--file", config, "credential.helper", helper]);
    if (receiver === "has-too-many-helpers") {
      // More entries than Keiko accepts: it refuses the listing, which holds the secret.
      for (let index = 0; index < 130; index += 1)
        git(work, ["config", "--file", config, "--add", "credential.helper", helper]);
    }
    git(work, ["remote", "set-url", "origin", destination]);
    const terminations: CommandTerminationEvidence[] = [];
    const failures: string[] = [];
    let pushArguments: readonly string[] = [];
    const adapter = createNodeGitPublishAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home },
      onTerminated: (evidence) => {
        terminations.push(evidence);
      },
      onPreparationFailure: (error) => {
        failures.push(described(error));
      },
      onUpstreamTrackingFailure: () => {
        failures.push("upstream tracking");
      },
      spawn: (command, args, options) => {
        if (!args.includes("push")) return nodeSpawnFn(command, args, options);
        pushArguments = [...args];
        if (receiver === "cannot-start") throw new Error(`spawn failed: ${args.join(" ")}`);
        const target = receiver === "accepts" ? remote : join(work, "..", "missing.git");
        return nodeSpawnFn(
          command,
          args.map((arg) => arg.replace(destination, target)),
          options,
        );
      },
    });
    const result = await adapter.publish(pushCommand({ setUpstreamTracking: true }));
    return {
      pushArguments,
      reported: JSON.stringify([result, terminations, failures]),
      outcome: result.outcome,
    };
  }

  it(
    "hands Git the helper line unchanged",
    async () => {
      const { pushArguments, outcome } = await publishWithHelper("accepts");
      expect(pushArguments).toContain(`credential.helper=${helper}`);
      expect(outcome).toBe("succeeded");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it.each(["accepts", "is-gone", "cannot-start"] as const)(
    "reports nothing of the secret when the receiver %s",
    async (receiver) => {
      const { pushArguments, reported } = await publishWithHelper(receiver);
      expect(pushArguments.join(" ")).toContain(secret);
      expect(reported).not.toContain(secret);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "reports nothing of the secret when it refuses the helper listing",
    async () => {
      const { pushArguments, reported, outcome } = await publishWithHelper("has-too-many-helpers");
      expect(pushArguments).toEqual([]);
      expect(outcome).toBe("failed");
      expect(reported).toContain("git-publish-credential-config-unavailable");
      expect(reported).not.toContain(secret);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );
});

// A push that runs out of time while Git waits for the account's sign-in (a keychain window nobody
// answers) is not a network fault, and Keiko must not send the person looking at their network.
describe("governed remote publish (Node) — a push that ran out of time", () => {
  async function timedOutPush(asksForSignIn: boolean): Promise<unknown> {
    const server = createServer((_request, response) => {
      // A server that asks for a sign-in, or one that never answers.
      if (!asksForSignIn) return;
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      const home = join(work, "..", "home");
      mkdirSync(home);
      // A helper that waits like a system window nobody answers.
      const helper = "!f() { sleep 60; }; f";
      git(work, ["config", "--file", join(home, ".gitconfig"), "credential.helper", helper]);
      git(work, ["remote", "set-url", "origin", `http://127.0.0.1:${String(address.port)}/r.git`]);
      const adapter = createNodeGitPublishAdapter({
        workspace: info,
        processEnv: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          USERPROFILE: home,
          NO_PROXY: "127.0.0.1",
        },
        timeoutMs: 5_000,
      });
      return await adapter.publish(pushCommand());
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it(
    "names the sign-in when the server asked for one and none was sent",
    async () => {
      expect(await timedOutPush(true)).toMatchObject({
        outcome: "failed",
        errorCode: "timeout",
        rejectionReason: "sign-in-waiting",
      });
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "still names the network when the server never answered",
    async () => {
      expect(await timedOutPush(false)).toMatchObject({
        outcome: "failed",
        errorCode: "timeout",
        rejectionReason: "remote-unavailable",
      });
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );
});

describe("the account's own Git file on a push without a connection (#5062)", () => {
  async function pushWith(
    settings: string,
    stored?: string,
  ): Promise<{ result: unknown; seen: string }> {
    const server = createServer((request, response) => {
      void serveProtectedGit(request, response).catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing port");
    const url = `http://127.0.0.1:${String(address.port)}/remote.git`;
    git(work, ["remote", "set-url", "origin", stored ?? url]);
    const account = join(work, "..", "account");
    mkdirSync(account);
    const seen = join(account, "seen");
    const { username, password } = FIXTURE_ACCOUNT;
    // The leading empty helper keeps every helper of the host out of the test.
    writeFileSync(
      join(account, ".gitconfig"),
      `[probe]\n mark = own-file\n[credential]\n useHttpPath = true\n helper =\n helper = "!f() { { echo $1; cat; git config --get probe.mark; } >> '${seen}'; echo username=${username}; echo password=${password}; }; f"\n${settings.replaceAll("URL", url).replaceAll("BASE", url.replace("remote.git", ""))}`,
    );
    try {
      const result = await createNodeGitPublishAdapter({
        workspace: info,
        processEnv: { PATH: process.env.PATH ?? "", HOME: account },
        transport: { systemFile: join(account, "system") },
      }).publish(pushCommand());
      return { result, seen: existsSync(seen) ? readFileSync(seen, "utf8") : "" };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it("hands the helper the path and lets it read the file", async () => {
    const { result, seen } = await pushWith("");
    expect(result).toMatchObject({ outcome: "succeeded" });
    expect(seen).toContain("path=remote.git");
    expect(seen).toContain("own-file");
  });

  const alias = '[url "BASE"]\n insteadOf = forge:\n';

  it("rewrites the stored address once, as Git does", async () => {
    const other = '[url "http://127.0.0.1:1/"]\n insteadOf = http://127.0.0.1:\n';
    const { result } = await pushWith(alias + other, "forge:remote.git");
    expect(result).toMatchObject({ outcome: "succeeded" });
  });

  it("stops where the file would rewrite the admitted address again", async () => {
    const other = '[url "http://127.0.0.1:1/elsewhere"]\n insteadOf = URL\n';
    const { result, seen } = await pushWith(alias + other, "forge:remote.git");
    expect(result).toMatchObject({ outcome: "failed", rejectionReason: "transport-unavailable" });
    expect(seen).toBe("");
  });

  it("never follows a redirect although the file asks for it", async () => {
    const elsewhere: string[] = [];
    const other = createServer((request, response) => {
      elsewhere.push(request.url ?? "");
      response.writeHead(403).end();
    });
    const redirecting = createServer((request, response) => {
      const address = other.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      response.writeHead(301, { Location: `http://127.0.0.1:${String(port)}${request.url ?? ""}` });
      response.end();
    });
    other.listen(0, "127.0.0.1");
    redirecting.listen(0, "127.0.0.1");
    await Promise.all([once(other, "listening"), once(redirecting, "listening")]);
    const address = redirecting.address();
    if (address === null || typeof address === "string") throw new Error("Missing port");
    const url = `http://127.0.0.1:${String(address.port)}/remote.git`;
    try {
      const { result } = await pushWith(`[http "${url}"]\n followRedirects = true\n`, url);
      expect(result).toMatchObject({ outcome: "failed" });
      expect(elsewhere).toEqual([]);
    } finally {
      other.close();
      redirecting.close();
    }
  });

  it("sends and runs nothing the file's push habits ask for", async () => {
    const { result } = await pushWith(
      "[push]\n pushOption = merge_request.create\n gpgSign = true\n followTags = true\n",
    );
    expect(result).toMatchObject({ outcome: "succeeded" });
  });

  it("runs no hook the file defines", async () => {
    const marker = join(work, "..", "hook-ran");
    const { result } = await pushWith(
      `[hook "probe"]\n event = pre-push\n command = touch '${marker}'\n`,
    );
    expect(result).toMatchObject({ outcome: "succeeded" });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a snapshot read and hooks from Git configuration", () => {
  it("runs none", async () => {
    const marker = join(work, "..", "snapshot-hook-ran");
    git(work, ["config", "hook.probe.event", "post-index-change"]);
    git(work, ["config", "hook.probe.command", `touch '${marker}' #`]);
    utimesSync(join(work, "a.txt"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    await readGitWorktreeSnapshot({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
    });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a new task worktree and hooks of the repository", () => {
  it("runs neither a folder hook nor one from Git configuration", async () => {
    const folder = join(work, "..", "folder-hook-ran");
    const configured = join(work, "..", "config-hook-ran");
    writeFileSync(join(work, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${folder}'\n`, {
      mode: 0o755,
    });
    git(work, ["config", "hook.probe.event", "reference-transaction"]);
    git(work, ["config", "hook.probe.command", `touch '${configured}' #`]);
    const added = await createNodeGitWorktreeAdapter({
      workspace: info,
      processEnv: { PATH: process.env.PATH ?? "" },
    }).addWorktree({
      worktreePath: join(work, "..", "task"),
      taskBranch: "task/one",
      baseRef: "feat/x",
    });
    expect(added.ok).toBe(true);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(configured)).toBe(false);
  });
});
