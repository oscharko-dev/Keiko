import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GIT_PERSON_SEND_MAX_COMMITS,
  GIT_PERSON_SEND_REFUSALS,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { logPersonSendRefused } from "./personSend.js";
import {
  approveSend,
  BRANCH,
  confirmSend,
  PersonSendFixture,
  previewSend,
  REPOSITORY,
  REQUEST,
  SERVER,
  type Json,
  type Route,
} from "./personSend/_support.js";

const GIT_FIXTURE_TIMEOUT_MS = 30_000;
vi.setConfig({ testTimeout: GIT_FIXTURE_TIMEOUT_MS });

let fixture: PersonSendFixture;
beforeEach(() => {
  fixture = new PersonSendFixture(createPairedBrowserFixture());
});
afterEach(() => {
  fixture.close();
  vi.unstubAllEnvs();
});

function use(replacement: PersonSendFixture): void {
  fixture.close();
  fixture = replacement;
}

const preview = (route: Route, over?: Json): ReturnType<typeof previewSend> =>
  previewSend(fixture, route, over);
const confirmed = (route: Route, over?: Json): Promise<Json> => confirmSend(fixture, route, over);
const approved = (route: Route, over?: Json): Promise<Json> => approveSend(fixture, route, over);

function ready(route: Route): void {
  fixture.commit("Share text equality checks");
  if (route === "pr") fixture.sent();
}

function dispatched(): number {
  return fixture.pushes.length + fixture.pullRequests.length;
}

const refusedBody = (refusal: string): Json => ({
  schemaVersion: "1",
  status: "refused",
  refusal,
});

describe("what a person confirms before a push", () => {
  it("names repository, server, branch and commits from the checkout itself", async () => {
    fixture.commit("Share text equality checks");
    fixture.commit("Keep focus on the split diff");
    fixture.write("open.txt");
    const { review, headCommitSha } = await preview("push");
    expect(review).toEqual({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
      destination: "git.example.com/acme/app.git",
      repository: `${REPOSITORY.owner}/${REPOSITORY.name}`,
      server: "git.example.com",
      sourceBranch: BRANCH,
      targetBranch: BRANCH,
      targetState: "new",
      commitCount: 2,
      commits: [
        { id: headCommitSha.slice(0, 12), subject: "Keep focus on the split diff" },
        { id: expect.any(String) as string, subject: "Share text equality checks" },
      ],
      uncommittedCount: 1,
      localPushStepsSkipped: false,
    });
    expect(fixture.held.size).toBe(0);
  });

  it("counts only what the server does not have yet", async () => {
    fixture.commit("Already there");
    fixture.sent();
    fixture.commit("Not there yet");
    expect((await preview("push")).review).toMatchObject({
      targetState: "known",
      commitCount: 1,
      commits: [{ subject: "Not there yet" }],
    });
  });

  it("lists a bounded number of subjects and still counts all commits", async () => {
    const tree = fixture.git(["rev-parse", "HEAD^{tree}"]);
    let head = fixture.git(["rev-parse", "HEAD"]);
    for (let index = 0; index <= GIT_PERSON_SEND_MAX_COMMITS; index += 1)
      head = fixture.git(["commit-tree", tree, "-p", head, "-m", `Change ${String(index)}`]);
    fixture.git(["reset", "-q", "--soft", head]);
    const { review } = await preview("push");
    expect(review.commitCount).toBe(GIT_PERSON_SEND_MAX_COMMITS + 1);
    expect(review.commits).toHaveLength(GIT_PERSON_SEND_MAX_COMMITS);
  });

  it("shows hidden characters in a subject as marks and takes credentials out", async () => {
    fixture.commit(`Safe\u202Etxt ghp_${"a1B2".repeat(9)}`);
    const [commit] = (await preview("push")).review.commits as { subject: string }[];
    expect(commit?.subject).not.toContain("\u202E");
    expect(commit?.subject).toContain("U+202E");
    expect(commit?.subject).not.toContain("ghp_a1B2");
  });

  it("gives no number when another address than the followed one is pushed to", async () => {
    fixture.git(["remote", "set-url", "origin", "https://mirror.example.org/app.git"]);
    fixture.git(["remote", "set-url", "--push", "origin", "https://other.example.org/app.git"]);
    fixture.commit("Change");
    const { review } = await preview("push");
    expect(review).toMatchObject({
      destination: "other.example.org/app.git",
      targetState: "unknown",
      commits: [],
    });
    expect(review).not.toHaveProperty("commitCount");
    expect(review).not.toHaveProperty("repository");
    expect(review).not.toHaveProperty("refusal");
  });

  it("does not call a branch new in a clone that follows only one branch", async () => {
    fixture.git(["config", "remote.origin.fetch", "+refs/heads/master:refs/remotes/origin/master"]);
    fixture.commit("Change");
    expect((await preview("push")).review.targetState).toBe("unknown");
  });

  it("says so when a pre-push hook or Git LFS of this repository will not run", async () => {
    fixture.commit("Change");
    mkdirSync(join(fixture.work, ".git", "hooks"), { recursive: true });
    writeFileSync(join(fixture.work, ".git", "hooks", "pre-push"), "#!/bin/sh\n");
    expect((await preview("push")).review.localPushStepsSkipped).toBe(true);
  });

  it("starts no signature program a repository configured", async () => {
    const marker = join(fixture.root, "started");
    const program = join(fixture.root, "gpg");
    const shellPath = marker.replaceAll("\\", "/").replaceAll("'", "'\\''");
    writeFileSync(program, `#!/bin/sh\ntouch '${shellPath}'\n`, { mode: 0o755 });
    fixture.git(["config", "log.showSignature", "true"]);
    fixture.git(["config", "gpg.program", program]);
    const tree = fixture.git(["rev-parse", "HEAD^{tree}"]);
    const parent = fixture.git(["rev-parse", "HEAD"]);
    const signed = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: fixture.work,
      encoding: "utf8",
      input: `tree ${tree}\nparent ${parent}\nauthor A <a@example.invalid> 1 +0000\ncommitter A <a@example.invalid> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQ==\n -----END PGP SIGNATURE-----\n\nSigned\n`,
    }).trim();
    fixture.git(["reset", "-q", "--soft", signed]);
    // The trap works: showing the signature starts the program.
    fixture.git(["-c", `gpg.program=${program}`, "log", "--show-signature", "-1"]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    expect((await preview("push")).review.commits).toMatchObject([{ subject: "Signed" }]);
    expect(existsSync(marker)).toBe(false);
  });
});

it.each([false, true])(
  "directs a pull request to Fetch when the local branch is behind (diverged: %s)",
  async (diverged) => {
    fixture.commit("Already on the server");
    fixture.sent();
    fixture.git(["reset", "-q", "--hard", "HEAD~1"]);
    if (diverged) fixture.commit("Only here");
    expect((await preview("pr")).review.refusal).toBe("server-ahead");
  },
);

describe("a person's confirmed push", () => {
  it("goes once, for exactly what was confirmed, and says who stood behind it", async () => {
    const head = fixture.commit("Share text equality checks");
    const request = await approved("push");
    const result = await fixture.call("push", "execute", request);
    expect(result.body).toMatchObject({ status: "succeeded" });
    expect(fixture.pushes).toEqual([
      expect.objectContaining({
        remoteAlias: "origin",
        remoteBranchName: BRANCH,
        verifiedCommitSha: head,
      }),
    ]);
    expect(fixture.evidenceText()).toContain('"authoritySource":"local-user"');
    const minted = fixture.events.find(({ op }) => op === "git.delivery.push.approval.minted");
    expect(minted?.extra).toMatchObject({ source: "local-user" });
    expect(minted?.extra).not.toHaveProperty("runId");
    expect(fixture.held.size).toBe(0);

    // The same confirmation is spent.
    const again = await fixture.call("push", "execute", request);
    expect(again.body).toEqual(refusedBody("confirmation-required"));
    expect(fixture.pushes).toHaveLength(1);
  });

  it("needs no GitHub connection for another Git server, and names no repository", async () => {
    fixture.git(["remote", "set-url", "origin", "https://code.example.org/team/app.git"]);
    fixture.commit("Change");
    expect((await preview("push")).review).toMatchObject({
      destination: "code.example.org/team/app.git",
      targetState: "unknown",
    });
    await fixture.call("push", "execute", await approved("push"));
    expect(fixture.pushes).toHaveLength(1);
  });

  it("really arrives, and the next review knows what the server has", async () => {
    use(new PersonSendFixture(createPairedBrowserFixture(), "real"));
    const head = fixture.commit("First");
    const result = await fixture.call("push", "execute", await approved("push"));
    expect(result.body, JSON.stringify(fixture.events)).toMatchObject({ status: "succeeded" });
    expect(
      execFileSync("git", ["-C", fixture.bare, "rev-parse", BRANCH], { encoding: "utf8" }).trim(),
    ).toBe(head);
    expect((await preview("push")).review).toMatchObject({
      targetState: "known",
      commitCount: 0,
      refusal: "nothing-to-send",
    });
  });

  it("sends nothing to an address the remote was pointed to after the last check", async () => {
    use(new PersonSendFixture(createPairedBrowserFixture(), "real"));
    fixture.commit("First");
    const other = join(fixture.root, "other.git");
    execFileSync("git", ["init", "-q", "--bare", other]);
    const request = await approved("push");
    fixture.afterLastCheck(() => {
      fixture.git(["remote", "set-url", "origin", other]);
    });
    const result = await fixture.call("push", "execute", request);
    expect(result.body).not.toMatchObject({ status: "succeeded" });
    expect(execFileSync("git", ["-C", other, "for-each-ref"], { encoding: "utf8" })).toBe("");
  });

  it("stops before the dispatch when the project is removed after the last check", async () => {
    use(new PersonSendFixture(createPairedBrowserFixture(), "real"));
    fixture.commit("First");
    const request = await approved("push");
    fixture.afterLastCheck(() => {
      fixture.store.deleteProject(fixture.work);
    });
    const result = await fixture.call("push", "execute", request);
    expect(result.body).toEqual(refusedBody("changed"));
    expect(
      execFileSync("git", ["-C", fixture.bare, "for-each-ref", "refs/heads/feature-x"], {
        encoding: "utf8",
      }),
    ).toBe("");
  });
});

describe("a person's confirmed pull request", () => {
  it("is created in the repository of the connected server, into its own default branch", async () => {
    ready("pr");
    expect((await preview("pr")).review).toEqual({
      digest: expect.any(String) as string,
      repository: `${REPOSITORY.owner}/${REPOSITORY.name}`,
      server: new URL(SERVER).host,
      title: "Share text equality checks",
      headBranch: BRANCH,
      baseBranch: "master",
      defaultBranch: "master",
    });
    const request = await approved("pr");
    const result = await fixture.call("pr", "execute", request);
    expect(result.body).toMatchObject({ status: "succeeded", createdPrExternalId: "17" });
    expect(fixture.pullRequests).toEqual([
      expect.objectContaining({ baseBranchName: "master", headBranchName: BRANCH }),
    ]);
    expect(fixture.evidenceText()).toContain('"authoritySource":"local-user"');
    expect((await fixture.call("pr", "execute", request)).body).toEqual(
      refusedBody("confirmation-required"),
    );
    expect(fixture.pullRequests).toHaveLength(1);
  });

  it("takes any base the person picks when the default branch is not recorded", async () => {
    ready("pr");
    fixture.git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    const { review } = await preview("pr", { baseBranchName: "integration" });
    expect(review).not.toHaveProperty("defaultBranch");
    expect(review).not.toHaveProperty("refusal");
  });

  it("changes no existing pull request", async () => {
    ready("pr");
    const update = {
      ...REQUEST.pr,
      kind: "pr-update",
      prExternalId: "17",
      verifiedCommitSha: fixture.git(["rev-parse", "HEAD"]),
      reviewDigest: "a".repeat(64),
    };
    for (const step of ["approve", "execute"] as const)
      expect((await fixture.call("pr", step, update)).status).toBe(400);
  });

  it.each([
    [
      "not-github",
      (): void =>
        void fixture.git(["remote", "set-url", "origin", "https://code.example.org/a/b.git"]),
    ],
    [
      "github-not-in-pod",
      (): void => void fixture.git(["remote", "set-url", "origin", `${SERVER}/acme/other.git`]),
    ],
    [
      "github-not-connected",
      (): void =>
        void fixture.git(["remote", "set-url", "origin", "https://github.com/acme/app.git"]),
    ],
    ["no-remote", (): void => void fixture.git(["remote", "remove", "origin"])],
    ["branch-not-sent", (): void => void fixture.commit("Only here")],
  ])("is refused as %s", async (refusal, change) => {
    ready("pr");
    change();
    expect((await preview("pr")).review.refusal).toBe(refusal);
  });

  it("is refused for a base outside the rules when the default branch is known", async () => {
    ready("pr");
    expect((await preview("pr", { baseBranchName: "someones-branch" })).review.refusal).toBe(
      "base-not-allowed",
    );
    expect((await preview("pr", { baseBranchName: BRANCH })).review.refusal).toBe(
      "base-not-allowed",
    );
  });

  it("asks the server when this clone does not follow the branch", async () => {
    fixture.commit("Change");
    fixture.git(["config", "remote.origin.fetch", "+refs/heads/master:refs/remotes/origin/master"]);
    expect((await preview("pr")).review).not.toHaveProperty("refusal");
  });
});

describe("why a push does not go out", () => {
  it.each([
    ["protected-branch", { remoteBranchName: "main" }, undefined],
    ["protected-branch", { remoteBranchName: "release/2.0" }, undefined],
    ["not-allowed", { forcePush: true }, undefined],
    ["no-remote", { remoteAlias: "upstream" }, undefined],
    [
      "default-branch",
      { remoteBranchName: "Trunk-Line" },
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk-line"],
    ],
    [
      "several-addresses",
      {},
      ["remote", "set-url", "--add", "--push", "origin", "https://second.example.org/app.git"],
    ],
    ["github-not-in-pod", {}, ["remote", "set-url", "origin", `${SERVER}/acme/other.git`]],
    [
      "github-not-connected",
      {},
      ["remote", "set-url", "origin", "https://github.com/acme/app.git"],
    ],
    ["changed", { sourceBranchName: "master" }, undefined],
  ] as const)("is %s for %j", async (refusal, over, command) => {
    fixture.commit("Change");
    if (refusal === "several-addresses")
      fixture.git(["remote", "set-url", "--add", "--push", "origin", `${SERVER}/acme/app.git`]);
    if (refusal === "default-branch")
      fixture.git(["update-ref", "refs/remotes/origin/trunk-line", "HEAD"]);
    if (command !== undefined) fixture.git(command);
    expect((await preview("push", over)).review.refusal).toBe(refusal);
    const approve = await fixture.call("push", "approve", await confirmed("push", over));
    expect(approve.body).toEqual(refusedBody(refusal));
  });

  it("is server-ahead when the server has commits this branch lacks", async () => {
    fixture.commit("Theirs");
    fixture.sent();
    fixture.git(["reset", "-q", "--hard", "HEAD~1"]);
    fixture.commit("Mine");
    expect((await preview("push")).review.refusal).toBe("server-ahead");
  });
});

describe.each(["push", "pr"] as const)("a person's %s is refused", (route) => {
  async function expectRefusedAtSend(change: () => void, refusal: string): Promise<void> {
    ready(route);
    const request = await approved(route);
    change();
    expect((await fixture.call(route, "execute", request)).body).toEqual(refusedBody(refusal));
    expect(dispatched()).toBe(0);
  }

  it("without a confirmation, at approval and at sending", async () => {
    ready(route);
    const { reviewDigest: _dropped, ...unconfirmed } = await confirmed(route);
    for (const step of ["approve", "execute"] as const)
      expect((await fixture.call(route, step, unconfirmed)).body).toEqual(
        refusedBody("confirmation-required"),
      );
    // Confirmed, but the approval was never asked for.
    expect((await fixture.call(route, "execute", await confirmed(route))).body).toEqual(
      refusedBody("confirmation-required"),
    );
    expect(dispatched()).toBe(0);
  });

  it("after the confirmation expired", () =>
    expectRefusedAtSend(() => {
      fixture.now += 24 * 60 * 60_000;
    }, "confirmation-required"));

  it("when another commit is on the branch", () =>
    expectRefusedAtSend(() => void fixture.commit("Slipped in"), "changed"));

  it("when the remote was pointed elsewhere, even to the same repository written differently", () =>
    expectRefusedAtSend(() => {
      fixture.git(["remote", "set-url", "origin", `${SERVER}/acme/other.git`]);
    }, "changed"));

  it("when the connection behind it was replaced", () =>
    expectRefusedAtSend(() => {
      fixture.pods.generation = 2;
    }, "changed"));

  it("while a run works in the same folder, and the approval survives", async () => {
    ready(route);
    const request = await approved(route);
    fixture.held.add(fixture.work);
    expect((await fixture.call(route, "execute", request)).body).toEqual(
      refusedBody("checkout-busy"),
    );
    expect((await preview(route)).review.refusal).toBe("checkout-busy");
    fixture.held.clear();
    expect((await fixture.call(route, "execute", request)).body).toMatchObject({
      status: "succeeded",
    });
  });

  it("but not while a finished run in the same folder only offers its Undo", async () => {
    ready(route);
    fixture.undoOffered = true;
    expect((await preview(route)).review.refusal).toBeUndefined();
    expect((await fixture.call(route, "execute", await approved(route))).body).toMatchObject({
      status: "succeeded",
    });
  });

  it("when the browser session is another or none", () =>
    expectRefusedAtSend(() => {
      fixture.cookie = "";
    }, "session-ended"));

  it.each(["off", "nein"])("while the administrator's setting is %s", async (value) => {
    ready(route);
    const request = await approved(route);
    fixture.env.KEIKO_GIT_PUSH = value;
    expect((await preview(route)).review.refusal).toBe("switched-off");
    for (const step of ["approve", "execute"] as const)
      expect((await fixture.call(route, step, request)).body).toEqual(refusedBody("switched-off"));
    expect(dispatched()).toBe(0);
  });

  it("with an approval given for the other kind of sending", async () => {
    ready(route);
    const other = route === "push" ? "pr" : "push";
    fixture.sent();
    if (other === "push") fixture.git(["update-ref", "-d", `refs/remotes/origin/${BRANCH}`]);
    const { approval } = await approved(other);
    if (other === "push") fixture.sent();
    else fixture.git(["update-ref", "-d", `refs/remotes/origin/${BRANCH}`]);
    const request = { ...(await confirmed(route)), approval };
    expect((await fixture.call(route, "execute", request)).body).toEqual(
      refusedBody("confirmation-required"),
    );
    expect(dispatched()).toBe(0);
  });

  it.each([
    { reviewDigest: "short" },
    { userInitiated: "yes" },
    { userInitiated: undefined, reviewDigest: "a".repeat(64) },
  ])("as malformed for %j", async (over) => {
    ready(route);
    const request = { ...(await confirmed(route)), ...over };
    expect((await fixture.call(route, "execute", request)).status).toBe(400);
  });

  it("without the person's mark: a missing run is never read as a person", async () => {
    ready(route);
    const { userInitiated: _mark, reviewDigest: _digest, ...unmarked } = await confirmed(route);
    const result = await fixture.call(route, "execute", unmarked);
    expect(result.status).toBe(403);
    expect(dispatched()).toBe(0);
  });

  it("with its closed reason on the Activity Log and nothing of the repository", async () => {
    await expectRefusedAtSend(() => void fixture.commit("Slipped in"), "changed");
    const operation = route === "push" ? "push" : "pull-request";
    expect(fixture.refusals()).toEqual([[operation, "send", "changed"]]);
    const lines = JSON.stringify(fixture.events);
    for (const secret of ["git.example.com", "Slipped in", fixture.work, "Acme"])
      expect(lines).not.toContain(secret);
  });
});

describe("the refusal line", () => {
  it.each(GIT_PERSON_SEND_REFUSALS)("carries %s", (refusal) => {
    const activity = captureActivityLog();
    logPersonSendRefused(activity.sink, "corr-1", { operation: "push", phase: "send", refusal });
    const line = expectActivityLogProof(
      "git.delivery.person-send.refused.emitted-line",
      formatActivityLogProofLine(activity.events[0] ?? {}),
    );
    expect(line).toMatchObject({ operation: "push", phase: "send", refusal });
  });
});

// a repository Git cannot read for a moment is not "not a Git repository".
describe("a repository that cannot be read just now", () => {
  it.each(["preview", "approve", "execute"] as const)(
    "is said so by push %s, with its cause on the Activity Log",
    async (step) => {
      fixture.commit("Change");
      const body = step === "preview" ? REQUEST.push : await confirmed("push");
      writeFileSync(join(fixture.work, ".git", "index"), "not an index");
      const result = await fixture.call("push", step, body);
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        error: { code: "GIT_DELIVERY_PUSH_REPOSITORY_READ_FAILED" },
      });
      expect(dispatched()).toBe(0);
      const line = fixture.events.find((event) => event.op === "git.delivery.mutation.failed");
      expect(line?.correlationId).toBe("person-send-test");
      expect(line?.extra?.frames).toBeDefined();
    },
  );

  it("is said so when a later read of the review fails", async () => {
    fixture.commit("Change");
    // The snapshot reads fine; counting the new commits does not.
    fixture.git(["update-ref", "refs/remotes/origin/master", "HEAD~1"]);
    rmSync(join(fixture.work, ".git", "objects", "info"), { recursive: true, force: true });
    const parent = fixture.git(["rev-parse", "HEAD~1"]);
    rmSync(join(fixture.work, ".git", "objects", parent.slice(0, 2), parent.slice(2)));
    const result = await fixture.call("push", "preview", REQUEST.push);
    expect(result.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PUSH_REPOSITORY_READ_FAILED" },
    });
  });

  it("is said so when the read fails after the last check, before anything is sent", async () => {
    fixture.commit("Change");
    const body = await approved("push");
    fixture.afterLastCheck(() => {
      writeFileSync(join(fixture.work, ".git", "index"), "not an index");
    });
    const result = await fixture.call("push", "execute", body);
    expect(result.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PUSH_REPOSITORY_READ_FAILED" },
    });
    expect(dispatched()).toBe(0);
    const lines = fixture.events.filter((event) => event.op === "git.delivery.mutation.failed");
    expect(lines).toHaveLength(1);
  });
});
