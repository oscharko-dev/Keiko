// What a person's own push or pull request says and does at the edges: what is counted, which facts
// end a confirmation, what may still change on the way, and what stays true once GitHub has written.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubHttpReadResult } from "@oscharko-dev/keiko-connectors/github-provider";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { basePinnedPrPolicyPacks } from "./basePinnedPrPolicy.js";
import { isChatGitWriteRefusal, planChatGitWrite } from "./chatGitWritePlans.js";
import {
  approveSend,
  BRANCH,
  confirmSend,
  PersonSendFixture,
  previewSend,
  SERVER,
  type Route,
} from "./personSend/_support.js";
import { executeGovernedPullRequest, gitDeliveryPrExecuteResponse } from "./prExecution.js";
import type { GitDeliveryAuthorityContinuityDenialCapture } from "./requestPreparation.js";
import { runSyncExecute } from "./syncExecution.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";

vi.setConfig({ testTimeout: 30_000 });

let browser: ReturnType<typeof createPairedBrowserFixture>;
let fixture: PersonSendFixture;
beforeEach(() => {
  browser = createPairedBrowserFixture();
  fixture = new PersonSendFixture(browser);
});
afterEach(() => {
  fixture.close();
  vi.unstubAllEnvs();
});

function useRealServer(): void {
  fixture.close();
  fixture = new PersonSendFixture(browser, "real");
}

/** The paired browser's session, which a test can end while a request is under way. */
function endableSession(): { readonly end: () => void } {
  const { channel } = browser;
  let live = true;
  fixture.extra = {
    codingAppSessionChannel: {
      ...channel,
      isSessionLive: (id): boolean => live && channel.isSessionLive?.(id) === true,
    },
  };
  return {
    end: (): void => {
      live = false;
    },
  };
}

const refused = (refusal: string): object => ({ schemaVersion: "1", status: "refused", refusal });

async function reviewOf(route: Route, over = {}): ReturnType<typeof previewSend> {
  return await previewSend(fixture, route, over);
}

describe("what the review counts", () => {
  it("does not infer absence from an external fetch that named only one branch", async () => {
    fixture.commit("Ready on a different branch");
    const master = fixture.git(["rev-parse", "refs/remotes/origin/master"]);
    writeFileSync(
      join(fixture.work, ".git", "FETCH_HEAD"),
      `${master}\t\tbranch 'master' of ${SERVER}/acme/app\n`,
    );
    expect((await reviewOf("push")).review).toMatchObject({ targetState: "unknown" });
    expect((await reviewOf("pr")).review).not.toHaveProperty("refusal");
  });

  it.each(["push", "pr"] as const)(
    "logs unreadable fetch evidence during %s review",
    async (route) => {
      const stateDir = join(fixture.root, "state");
      vi.stubEnv("KEIKO_STATE_DIR", stateDir);
      const marker = "synthetic-fetch-head-body";
      writeFileSync(join(fixture.work, ".git", "FETCH_HEAD"), marker.padEnd(300_000, "x"));

      const { review } = await reviewOf(route);
      expect(review).not.toHaveProperty("refusal");
      if (route === "push") expect(review).toMatchObject({ targetState: "unknown" });

      const lines = persistedActivityLogLines(
        readPersistedActivityLog(stateDir),
        "server.diagnostic.failure",
      );
      expect(lines).toHaveLength(1);
      const [line = ""] = lines;
      expect(
        expectActivityLogProof("server.diagnostic.failure.activity-log-line", line),
      ).toMatchObject({
        op: "server.diagnostic.failure",
        correlationId: "person-send-test",
        level: "warn",
        errorKind: "internal",
        diagnosticOperation: "git-delivery.fetch-head-read",
        diagnosticErrorClass: "WorkspaceDescriptorReadError",
        frames: expect.any(Array) as readonly string[],
      });
      expect(line).not.toContain(marker);
      expect(line).not.toContain(fixture.work);
    },
  );

  it("leaves an absent fetch record unobserved without reporting an error", async () => {
    const stateDir = join(fixture.root, "state");
    vi.stubEnv("KEIKO_STATE_DIR", stateDir);
    rmSync(join(fixture.work, ".git", "FETCH_HEAD"));
    expect((await reviewOf("push")).review).toMatchObject({ targetState: "unknown" });
    expect(
      persistedActivityLogLines(readPersistedActivityLog(stateDir), "server.diagnostic.failure"),
    ).toEqual([]);
  });

  it("discards tracking counts when the remote address changes before a fetch", async () => {
    fixture.commit("One change");
    expect((await reviewOf("push")).review.commitCount).toBe(1);
    fixture.git(["remote", "set-url", "origin", "https://next.example.org/team/app.git"]);
    const { review } = await reviewOf("push");
    expect(review.targetState).toBe("unknown");
    expect(review).not.toHaveProperty("commitCount");
  });

  it("drops a deleted branch from tracking after an ordinary Fetch", async () => {
    useRealServer();
    fixture.commit("Publish this branch");
    fixture.git(["push", "-q", "-u", "origin", BRANCH]);
    fixture.git(["fetch", "origin"]);
    expect(fixture.git(["branch", "--remotes", "--list", `origin/${BRANCH}`])).toBe(
      `origin/${BRANCH}`,
    );
    execFileSync("git", ["--git-dir", fixture.bare, "update-ref", "-d", `refs/heads/${BRANCH}`]);
    expect((await runSyncExecute("fetch", fixture.work, "origin")).outcome).toBe("succeeded");
    expect(fixture.git(["branch", "--remotes", "--list", `origin/${BRANCH}`])).toBe("");
    expect(fixture.git(["status", "--short", "--branch"])).toContain("[gone]");
  });

  it("leaves out commits the server already has on another branch", async () => {
    fixture.commit("First");
    fixture.sent();
    fixture.commit("Reviewed elsewhere");
    fixture.sent("other");
    const { review } = await reviewOf("push");
    expect(review).toMatchObject({ targetState: "known", commitCount: 0, commits: [] });
    // The branch itself still has to move there.
    expect(review).not.toHaveProperty("refusal");
  });

  it("still sends a branch without commits of its own when it records what it follows", async () => {
    fixture.commit("First");
    fixture.sent();
    expect((await reviewOf("push")).review.refusal).toBe("nothing-to-send");
    const following = await reviewOf("push", { setUpstreamTracking: true });
    expect(following.review).toMatchObject({ commitCount: 0 });
    expect(following.review).not.toHaveProperty("refusal");
  });

  it("gives no number where a graft changes what Git counts", async () => {
    fixture.commit("First");
    const head = fixture.commit("Second");
    mkdirSync(join(fixture.work, ".git", "info"), { recursive: true });
    writeFileSync(join(fixture.work, ".git", "info", "grafts"), `${head}\n`);
    const { review } = await reviewOf("push");
    expect(review.targetState).toBe("unknown");
    expect(review).not.toHaveProperty("commitCount");
  });

  it("counts the real commits where a replacement ref hides some", async () => {
    fixture.commit("First");
    fixture.commit("Second");
    const base = fixture.git(["rev-parse", "HEAD~2"]);
    const tree = fixture.git(["rev-parse", "HEAD^{tree}"]);
    const short = fixture.git(["commit-tree", tree, "-p", base, "-m", "Second"]);
    fixture.git(["replace", "HEAD", short]);
    expect(fixture.git(["rev-list", "--count", `${base}..HEAD`])).toBe("1");
    expect((await reviewOf("push")).review.commitCount).toBe(2);
  });

  it("gives no number where another remote's branches stand among this one's", async () => {
    fixture.commit("First");
    // Newer Git refuses `remote add` for a name inside another; an older checkout can still hold one.
    fixture.git(["config", "remote.origin/team.url", "https://git.example.org/team/app.git"]);
    fixture.git(["update-ref", "refs/remotes/origin/team/x", "HEAD"]);
    expect((await reviewOf("push")).review).toMatchObject({ targetState: "unknown", commits: [] });
  });

  it("counts nothing for a remote that stands inside another one's place", async () => {
    fixture.commit("First");
    fixture.git(["remote", "add", "team", fixture.git(["remote", "get-url", "origin"])]);
    fixture.git(["remote", "rename", "origin", "team/fork"]);
    const { review } = await reviewOf("push", { remoteAlias: "team/fork" });
    expect(review).toMatchObject({ targetState: "unknown", commits: [] });
  });

  it("shows no commit number in place of an empty subject", async () => {
    fixture.git(["commit", "-q", "--allow-empty", "--allow-empty-message", "-m", ""]);
    expect((await reviewOf("push")).review.commits).toEqual([
      { id: fixture.git(["rev-parse", "HEAD"]).slice(0, 12), subject: "" },
    ]);
  });

  it.each([
    ["an excluded branch", "^refs/heads/hidden"],
    ["no mapping to where Keiko looks", undefined],
  ])("does not call a branch new where the fetch has %s", async (_case, extra) => {
    if (extra === undefined)
      fixture.git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mirror/*"]);
    else fixture.git(["config", "--add", "remote.origin.fetch", extra]);
    fixture.commit("Change");
    expect((await reviewOf("push")).review.targetState).toBe("unknown");
  });

  it("shows a long branch name whole and a long subject cut", async () => {
    const name = `feature/${"n".repeat(230)}`;
    fixture.git(["switch", "-q", "-c", name]);
    fixture.commit("Long");
    // More than the bounded answer of one Git read holds.
    const message = join(fixture.root, "message");
    writeFileSync(message, `Long ${"s".repeat(300_000)}`);
    fixture.git(["commit", "-q", "--amend", "--allow-empty", "-F", message]);
    const { review } = await reviewOf("push", { sourceBranchName: name, remoteBranchName: name });
    expect(review).toMatchObject({ sourceBranch: name, targetBranch: name, commitCount: 1 });
    const [commit] = review.commits as { subject: string }[];
    expect(commit?.subject.length).toBeLessThanOrEqual(201);
    expect(commit?.subject.startsWith("Long sss")).toBe(true);
  });
});

describe("the steps Keiko's push does not run", () => {
  it("counts a hook the person's account or company set", async () => {
    const hooks = join(fixture.root, "company-hooks");
    mkdirSync(hooks);
    fixture.commit("Change");
    expect((await reviewOf("push")).review.localPushStepsSkipped).toBe(false);
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\n");
    appendFileSync(join(fixture.root, ".gitconfig"), `[core]\n\thooksPath = ${hooks}\n`);
    expect((await reviewOf("push")).review.localPushStepsSkipped).toBe(true);
  });

  it("counts Git LFS data in the checkout", async () => {
    mkdirSync(join(fixture.work, ".git", "lfs"));
    fixture.commit("Change");
    expect((await reviewOf("push")).review.localPushStepsSkipped).toBe(true);
  });
});

describe("a push the review stops", () => {
  it("is refused when GitHub's fetch and push addresses name two repositories", async () => {
    fixture.git(["remote", "set-url", "--push", "origin", `${SERVER}/acme/app.git`]);
    fixture.git(["remote", "set-url", "origin", `${SERVER}/someone/fork.git`]);
    fixture.commit("Change");
    expect((await reviewOf("push")).review.refusal).toBe("fetch-elsewhere");
  });

  it("asks for the full address where only this account can resolve the fetch address", async () => {
    appendFileSync(
      join(fixture.root, ".gitconfig"),
      `[url "${SERVER}/"]\n\tinsteadOf = "company:"\n`,
    );
    fixture.git(["remote", "set-url", "origin", "company:acme/app.git"]);
    fixture.commit("Change");
    expect((await reviewOf("push")).review.refusal).toBe("address-unclear");
  });

  it("is refused for a branch name a push cannot take", async () => {
    const name = "änderung";
    fixture.git(["switch", "-q", "-c", name]);
    fixture.commit("Change");
    const { review } = await reviewOf("push", { sourceBranchName: name, remoteBranchName: name });
    expect(review).toMatchObject({ refusal: "branch-name", sourceBranch: name });
  });

  it("is refused without a commit on a branch", async () => {
    fixture.git(["switch", "-q", "--detach"]);
    expect((await reviewOf("push")).review.refusal).toBe("no-branch");
  });
});

describe.each(["push", "pr"] as const)("between the confirmation and the server: %s", (route) => {
  async function approved(): ReturnType<typeof approveSend> {
    fixture.commit("Share text equality checks");
    if (route === "pr") fixture.sent();
    return await approveSend(fixture, route);
  }

  it("ends a confirmation the approval was not given for", async () => {
    const { approval } = await approved();
    fixture.commit("Another change");
    if (route === "pr") fixture.sent();
    const request = { ...(await confirmSend(fixture, route)), approval };
    expect((await fixture.call(route, "execute", request)).body).toEqual(
      refused("confirmation-required"),
    );
  });

  it("ends a confirmation given for a connection that was replaced", async () => {
    const { approval } = await approved();
    fixture.pods.generation = 2;
    const request = { ...(await confirmSend(fixture, route)), approval };
    expect((await fixture.call(route, "execute", request)).body).toEqual(
      refused("confirmation-required"),
    );
  });

  it("still sends when only a file changed since the confirmation", async () => {
    const request = await approved();
    writeFileSync(join(fixture.work, "note.txt"), "later");
    expect((await fixture.call(route, "execute", request)).body).not.toHaveProperty("refusal");
  });

  it("writes one failure line when the checkout cannot be read", async () => {
    const request = await approved();
    fixture.events.length = 0;
    fixture.git(["config", "core.repositoryformatversion", "99"]);
    expect((await fixture.call(route, "execute", request)).status).toBeGreaterThanOrEqual(400);
    const failures = fixture.events.filter(({ op }) => op === "git.delivery.mutation.failed");
    expect(failures.map(({ extra }) => extra?.actionKind)).toEqual([
      route === "push" ? "push" : "pr-create",
    ]);
    expect(fixture.held.size).toBe(0);
  });
});

describe("while a push is on its way", () => {
  it("keeps the folder held until the push has settled", async () => {
    fixture.commit("Change");
    const request = await approveSend(fixture, "push");
    let heldThen: readonly string[] = [];
    fixture.duringDispatch = (): void => {
      heldThen = [...fixture.held];
    };
    await fixture.call("push", "execute", request);
    expect(heldThen).toEqual([fixture.work]);
    expect(fixture.held.size).toBe(0);
  });

  it.each([
    [
      "the browser session ended",
      refused("session-ended"),
      [["push", "dispatch", "session-ended"]],
    ],
    // The switch is a rule of the one policy evaluation every push passes, so that one answers.
    [
      "the administrator switched sending off",
      { status: "blocked", blockReason: "policy-pack-blocked" },
      [],
    ],
  ] as const)("sends nothing when %s after the last check", async (what, answer, refusals) => {
    useRealServer();
    fixture.commit("First");
    const session = endableSession();
    const request = await approveSend(fixture, "push");
    fixture.afterLastCheck(() => {
      if (what === "the browser session ended") session.end();
      else fixture.env.KEIKO_GIT_PUSH = "off";
    });
    expect((await fixture.call("push", "execute", request)).body).toMatchObject(answer);
    expect(fixture.refusals()).toEqual(refusals);
    expect(
      execFileSync("git", ["-C", fixture.bare, "for-each-ref", `refs/heads/${BRANCH}`], {
        encoding: "utf8",
      }),
    ).toBe("");
  });
});

describe("Chat while the administrator switched sending off", () => {
  const plan = (): ReturnType<typeof planChatGitWrite> =>
    planChatGitWrite(
      {
        deps: fixture.deps(),
        workspace: contentFreeWorkspaceFor(fixture.work),
        fs: nodeWorkspaceFs,
        signal: new AbortController().signal,
        correlationId: "chat-switched-off",
        current: () => true,
        run: { runId: "run", envelopeDigest: "digest" },
      },
      "git.push",
      {},
    );

  it("reports a withdrawn Chat approval at push dispatch and leaves the remote alone", async () => {
    useRealServer();
    fixture.commit("Change");
    const planned = await plan();
    if (isChatGitWriteRefusal(planned)) throw new Error(planned.reason);
    const current = vi.fn(() => false);
    const result = await planned.run({ approvals: [{ required: false }], current });
    expect(current).toHaveBeenCalled();
    expect(result).toEqual({ outcome: "blocked", reason: "authority-denied" });
    expect(fixture.git(["-C", fixture.bare, "for-each-ref", `refs/heads/${BRANCH}`])).toBe("");
  });

  it("names the switch before anyone is asked", async () => {
    fixture.commit("Change");
    expect(isChatGitWriteRefusal(await plan())).toBe(false);
    fixture.env.KEIKO_GIT_PUSH = "off";
    expect(await plan()).toEqual({ refused: "blocked", reason: "sending-switched-off" });
  });
});

describe("a new pull request GitHub answers", () => {
  const created = (headSha: string): object => ({
    number: 23,
    node_id: "PR_number23",
    html_url: `${SERVER}/Acme/App/pull/23`,
    state: "open",
    draft: false,
    base: { repo: { full_name: "Acme/App" }, ref: "master", sha: "2".repeat(40) },
    head: { repo: { full_name: "Acme/App" }, ref: BRANCH, sha: headSha },
  });
  const answer = (status: number, body: unknown): Promise<GitHubHttpReadResult> =>
    Promise.resolve({ kind: "response", status, headers: new Headers(), body });

  it("keeps its number and its evidence when the session ends right after the write", async () => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    const session = endableSession();
    const write = vi.fn(() => {
      session.end();
      return answer(201, created(head));
    });
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> =>
        answer(200, { ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: head } }),
      write,
    };
    const request = await approveSend(fixture, "pr");
    const result = await fixture.call("pr", "execute", request);
    expect(write).toHaveBeenCalledTimes(1);
    expect(result.body).toMatchObject({ status: "succeeded", createdPrExternalId: "23" });
    expect(fixture.refusals()).toEqual([]);
    expect(fixture.evidenceText()).toContain('"authoritySource":"local-user"');
  });

  it.each([
    ["replaced after the last look", 2, "look"],
    ["removed after the last look", 0, "look"],
    ["replaced once the branch was read", 2, "read"],
    ["removed once the branch was read", 0, "read"],
    ["replaced while GitHub answered", 2, "answer"],
    ["removed while GitHub answered", 0, "answer"],
  ] as const)("creates none through a connection %s", async (_case, generation, moment) => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    const write = vi.fn(() => answer(201, created(head)));
    const change = (at: typeof moment): void => {
      if (at === moment) fixture.pods.generation = generation;
    };
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> => {
        // As the connection runtime answers when the connection it asked with is gone.
        if (moment === "answer") {
          change("answer");
          return Promise.resolve({ kind: "stale-connection" });
        }
        change("read");
        return answer(200, { ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: head } });
      },
      write,
    };
    const request = await approveSend(fixture, "pr");
    fixture.afterLastCheck(() => {
      change("look");
    });
    const result = await fixture.call("pr", "execute", request);
    expect(write).not.toHaveBeenCalled();
    expect(result.body).toEqual(refused("changed"));
    expect(fixture.refusals()).toEqual([["pull-request", "dispatch", "changed"]]);
  });

  it("creates none when the connection ends just before the request leaves", async () => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> =>
        answer(200, { ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: head } }),
      write: (): Promise<GitHubHttpReadResult> => {
        fixture.pods.generation = 2;
        return Promise.resolve({ kind: "stale-connection", notDispatched: true });
      },
    };
    const request = await approveSend(fixture, "pr");
    const result = await fixture.call("pr", "execute", request);
    expect(result.body).toEqual(refused("changed"));
    expect(fixture.refusals()).toEqual([["pull-request", "dispatch", "changed"]]);
  });

  it("reports a refused dispatch when the request never leaves the computer", async () => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    const write = vi.fn((): Promise<GitHubHttpReadResult> =>
      Promise.resolve({
        kind: "transport-failure",
        reason: "target-refused",
        notDispatched: true,
      }),
    );
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> =>
        answer(200, { ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: head } }),
      write,
    };
    const request = await approveSend(fixture, "pr");
    const result = await fixture.call("pr", "execute", request);
    expect(write).toHaveBeenCalledTimes(1);
    expect(result.body).toEqual(refused("send-unavailable"));
    expect(fixture.refusals()).toEqual([["pull-request", "dispatch", "send-unavailable"]]);
  });

  it("keeps the number when the connection ends right after the write", async () => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> =>
        answer(200, { ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: head } }),
      write: (): Promise<GitHubHttpReadResult> => {
        fixture.pods.generation = 0;
        return answer(201, created(head));
      },
    };
    const request = await approveSend(fixture, "pr");
    const result = await fixture.call("pr", "execute", request);
    expect(result.body).toMatchObject({ createdPrExternalId: "23" });
    expect(fixture.refusals()).toEqual([]);
  });

  it("leaves the branch to the live check where another remote's stand in its place", async () => {
    fixture.commit("Share text equality checks");
    expect((await reviewOf("pr")).review.refusal).toBe("branch-not-sent");
    // Newer Git refuses `remote add` for a name inside another; an older checkout can still hold one.
    fixture.git(["config", "remote.origin/team.url", "https://git.example.org/team/app.git"]);
    expect((await reviewOf("pr")).review).not.toHaveProperty("refusal");
  });

  it("asks before every write of an update and still tells that the first one went", async () => {
    const head = fixture.commit("Share text equality checks");
    let allowed = true;
    const write = vi.fn(() => {
      allowed = false;
      return answer(200, created(head));
    });
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> =>
        answer(200, {
          ...created(head),
          ref: `refs/heads/${BRANCH}`,
          object: { type: "commit", sha: head },
        }),
      write,
    };
    const denial: GitDeliveryAuthorityContinuityDenialCapture = {};
    const result = await executeGovernedPullRequest(
      {
        kind: "pr-update",
        ownerAndRepo: "Acme/App",
        prExternalId: "23",
        headBranchName: BRANCH,
        baseBranchName: "master",
        title: "Changed",
        body: "",
        convertToDraft: true,
        convertFromDraft: false,
        verifiedCommitSha: head,
      },
      { required: false },
      contentFreeWorkspaceFor(fixture.work),
      fixture.deps(),
      {
        policyPacks: basePinnedPrPolicyPacks("pr-update", "master"),
        authorityDenialCapture: denial,
        beforeRemoteDispatch: (): boolean => {
          if (!allowed) denial.result = { status: 403, body: {} };
          return allowed;
        },
      },
      "update-authority-ends",
    );
    expect(write).toHaveBeenCalledTimes(1);
    expect(denial).not.toHaveProperty("result");
    const answered = gitDeliveryPrExecuteResponse(result);
    expect(answered.status).not.toBe("succeeded");
    expect(answered.createdPrExternalId).toBe("23");
  });

  it.each([
    [200, {}, "branch-unreadable"],
    [404, { message: "Not Found" }, "not-found"],
  ] as const)(
    "keeps unread branch evidence from HTTP %i distinct from drift",
    async (status, body, reason) => {
      const head = fixture.commit("Share text equality checks");
      fixture.sent();
      const write = vi.fn(() => answer(201, created(head)));
      fixture.github = {
        request: (): Promise<GitHubHttpReadResult> => answer(status, body),
        write,
      };
      const request = await approveSend(fixture, "pr");
      expect((await fixture.call("pr", "execute", request)).body).toMatchObject({
        executionErrorCode: "precondition-failed",
        prRejectionReason: reason,
      });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it("names an unreachable server instead of a missing branch", async () => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    const write = vi.fn(() => answer(201, created(head)));
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> => answer(503, {}),
      write,
    };
    const request = await approveSend(fixture, "pr");
    expect((await fixture.call("pr", "execute", request)).body).toMatchObject({
      executionErrorCode: "precondition-failed",
      prRejectionReason: "provider-unavailable",
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("creates none when the session ended before the write", async () => {
    const head = fixture.commit("Share text equality checks");
    fixture.sent();
    const session = endableSession();
    const write = vi.fn(() => answer(201, created(head)));
    fixture.github = {
      request: (): Promise<GitHubHttpReadResult> => {
        session.end();
        return answer(200, { ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: head } });
      },
      write,
    };
    const request = await approveSend(fixture, "pr");
    const result = await fixture.call("pr", "execute", request);
    expect(write).not.toHaveBeenCalled();
    expect(result.body).toEqual(refused("session-ended"));
  });
});
