import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isCodingRuntimeDeliveryReview,
  type CodingRuntimeDeliveryResult,
} from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import {
  isDraftDeliveryRepositoryBinding,
  isDraftDeliveryRecord,
  isIssueBoundDraftDeliveryRecord,
  isPullRequestDraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import { PR_DESCRIPTION_REGION_START } from "@oscharko-dev/keiko-contracts/runtime/pr-description-region";
import { DraftDeliveryFixture } from "./draftDeliveryServiceTestSupport.js";
import { DraftDeliveryController } from "./draftDeliveryService.js";
import type { DraftDeliveryRunContext } from "./draftDeliveryTypes.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

// ADR-0086 D13 (owner decision, 2026-10-30): a Workbench pull request never depends on an issue. A run
// on a verified github.com origin opens a draft pull request from its own task branch whether or not
// an issue is bound; an accepted issue only links it. These tests drive the real controller and the
// real governed publish lifecycle against a local bare repository that stands in for GitHub.
const GIT_FIXTURE_TIMEOUT_MS = 30_000;
const TITLE = "feat: bounded change";

let fixture: DraftDeliveryFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});
async function githubFixture(
  options: ConstructorParameters<typeof DraftDeliveryFixture>[0] = {},
): Promise<DraftDeliveryFixture> {
  const created = new DraftDeliveryFixture({ issueFree: true, githubOrigin: true, ...options });
  fixture = created;
  await created.recordVerifiedCommit();
  return created;
}
function recordedId(subject: DraftDeliveryFixture, value: CodingRuntimeDeliveryResult): string {
  expect(value.status, JSON.stringify(subject.events)).toBe("recorded");
  if (value.status !== "recorded") throw new Error("missing record");
  return value.record.proposalId;
}
async function approveAndExecute(
  subject: DraftDeliveryFixture,
  value: CodingRuntimeDeliveryResult,
): Promise<CodingRuntimeDeliveryResult> {
  const proposalId = recordedId(subject, value);
  expect(subject.service.issueApproval(proposalId)).toBeDefined();
  const lease = subject.service.consumeApproval(proposalId);
  if (lease === undefined) throw new Error("missing lease");
  return subject.service.executeApproved(proposalId, lease, { check: () => true });
}
async function pushed(subject: DraftDeliveryFixture): Promise<void> {
  expect(await approveAndExecute(subject, await subject.service.proposePush())).toMatchObject({
    record: { phase: "pushed" },
  });
}
function refusalLines(subject: DraftDeliveryFixture): readonly Record<string, unknown>[] {
  return subject.events
    .filter((event) => event.op === "git.draft-delivery" && event.extra?.phase === "refused")
    .map((event) => ({ ...event.extra, errorKind: event.errorKind, level: event.level }));
}

describe("an issue-free run on a verified github.com origin opens a draft pull request", () => {
  it(
    "binds its push to the repository and opens exactly one draft pull request with no closing line",
    async () => {
      const subject = await githubFixture();
      const head = subject.git(["rev-parse", "HEAD"]);
      const proposal = await subject.service.proposePush();
      if (proposal.status !== "recorded") throw new Error("missing record");
      const binding = proposal.record.binding;
      expect(isDraftDeliveryRepositoryBinding(binding)).toBe(true);
      expect(binding).toMatchObject({
        kind: "github-repository",
        repository: "owner/repository",
        headRef: subject.branch,
        baseRef: "master",
        headSha: head,
      });
      expect(Object.keys(binding)).not.toContain("issueNumber");
      expect(await approveAndExecute(subject, proposal)).toMatchObject({
        record: { phase: "pushed", reason: "completed" },
      });
      // A push reads nothing from the provider: the pinned non-force push is its only evidence.
      expect(subject.events.some((event) => event.op === "git.draft-remote.observed")).toBe(false);

      const prProposal = await subject.service.proposePullRequest(TITLE);
      expect(prProposal).toMatchObject({ record: { phase: "pr-proposed" } });
      expect(subject.createCount).toBe(0);
      const proposalId = recordedId(subject, prProposal);
      const reviewed = subject.service.review(proposalId);
      const command = reviewed?.command;
      expect(command).toEqual({
        kind: "pr-create",
        ownerAndRepo: "owner/repository",
        headBranchName: subject.branch,
        baseBranchName: "master",
        title: TITLE,
        body: expect.any(String) as string,
        isDraft: true,
        canonicalGitHubIdentity: true,
        verifiedCommitSha: head,
      });
      if (command?.kind !== "pr-create") throw new Error("missing pull request command");
      expect(reviewed?.review).toMatchObject({ title: TITLE, body: command.body });

      const created = await approveAndExecute(subject, prProposal);
      expect(created, JSON.stringify(subject.events)).toMatchObject({
        record: {
          phase: "draft-created",
          reason: "completed",
          pullRequest: { number: 17, isDraft: true, baseRef: "master", headRef: subject.branch },
        },
      });
      expect(subject.createCount).toBe(1);
      expect(subject.changes.map((record) => record.phase)).toEqual([
        "push-proposed",
        "pushing",
        "pushed",
        "pr-proposed",
        "creating-pr",
        "draft-created",
      ]);
      // No issue exists, so the server-composed body links none; the checks section and the framed
      // description region remain.
      expect(subject.createBody).not.toMatch(/Closes #|Related issues/u);
      expect(subject.createBody).toContain(PR_DESCRIPTION_REGION_START);
      if (created.status !== "recorded") throw new Error("missing record");
      expect(isDraftDeliveryRecord(created.record)).toBe(true);
      expect(isPullRequestDraftDeliveryRecord(created.record)).toBe(true);
      expect(isIssueBoundDraftDeliveryRecord(created.record)).toBe(false);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "can review and deliver a later commit on a retained legacy branch-only binding",
    async () => {
      const subject = await githubFixture();
      const { repositoryKind, ...legacyContext } = subject.context;
      expect(repositoryKind).toBe("github-origin");
      const legacy = new DraftDeliveryController({
        ...subject.options,
        context: (): DraftDeliveryRunContext => legacyContext,
      });
      const first = await legacy.proposePush();
      expect(first).toMatchObject({ record: { binding: { kind: "branch-push" } } });
      const firstId = recordedId(subject, first);
      expect(legacy.issueApproval(firstId)).toBeDefined();
      const lease = legacy.consumeApproval(firstId);
      if (lease === undefined) throw new Error("missing legacy approval");
      expect(await legacy.executeApproved(firstId, lease, { check: () => true })).toMatchObject({
        record: { phase: "pushed" },
      });

      const head = await subject.recordLaterCommit();
      const next = await subject.service.proposePush();
      const review = subject.service.review(recordedId(subject, next))?.review;
      expect(isCodingRuntimeDeliveryReview(review)).toBe(true);
      expect(review).not.toHaveProperty("server");
      expect(await approveAndExecute(subject, next)).toMatchObject({
        record: { phase: "pushed", binding: { kind: "branch-push", headSha: head } },
      });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "logs the pull request journey on the Activity Log without any issue fact",
    async () => {
      const subject = await githubFixture();
      await pushed(subject);
      subject.events.length = 0;
      await approveAndExecute(subject, await subject.service.proposePullRequest(TITLE));
      const delivery = subject.events.filter((event) => event.op === "git.draft-delivery");
      expect(delivery.map((event) => event.extra?.phase)).toEqual(
        expect.arrayContaining(["pr-proposed", "creating-pr", "draft-created"]),
      );
      for (const event of delivery) {
        expect(event.correlationId).toBe("draft-delivery-test");
        expect(event.extra).not.toHaveProperty("issueNumber");
        expect(event.extra).not.toHaveProperty("issueBindingDigest");
      }
      const created = delivery.find((event) => event.extra?.phase === "draft-created");
      expect(
        expectActivityLogProof(
          "git.draft-delivery.emitted-line",
          formatActivityLogProofLine(created ?? {}),
        ),
      ).toMatchObject({ phase: "draft-created", reason: "completed" });
      expect(subject.events.find((event) => event.op === "git.draft-template")).toMatchObject({
        extra: { state: "ready", relatedIssueCount: 0 },
      });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "keeps the record and the pull request identity across a later push, without a second create",
    async () => {
      const subject = await githubFixture();
      await pushed(subject);
      await approveAndExecute(subject, await subject.service.proposePullRequest(TITLE));
      const later = await subject.recordLaterCommit();
      const second = await approveAndExecute(subject, await subject.service.proposePush());
      expect(second).toMatchObject({
        record: {
          phase: "pushed",
          binding: { kind: "github-repository", headSha: later },
          pullRequest: { number: 17 },
        },
      });
      const settled = await subject.service.proposePullRequest(TITLE);
      expect(settled).toMatchObject({
        record: { phase: "draft-created", pullRequest: { number: 17, headSha: later } },
      });
      expect(subject.createCount).toBe(1);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "stops before the create when the repository is no longer the one the run was admitted with",
    async () => {
      const subject = await githubFixture();
      await pushed(subject);
      const proposal = await subject.service.proposePullRequest(TITLE);
      subject.targetReason = "remote-drift";
      expect(await approveAndExecute(subject, proposal)).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      expect(subject.createCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  // Lab walk, 2026-12-07: a Local run that never left its base branch pushed to it, and its pull
  // request was then refused as remote-drift, which turned the delivered push into "needs
  // reconciliation". It is refused before the record is touched, with its own reason.
  it(
    "refuses a pull request from the base branch itself as task-branch-required and keeps the push",
    async () => {
      const subject = await githubFixture();
      await pushed(subject);
      const recordedBefore = subject.changes.length;
      subject.events.length = 0;
      const sameBranch = new DraftDeliveryController({
        ...subject.options,
        context: (): DraftDeliveryRunContext => ({
          ...subject.context,
          headRef: subject.context.baseRef,
        }),
      });
      expect(await sameBranch.proposePullRequest(TITLE)).toEqual({
        status: "unavailable",
        reason: "task-branch-required",
      });
      expect(subject.createCount).toBe(0);
      expect(subject.changes).toHaveLength(recordedBefore);
      expect(subject.changes.at(-1)).toMatchObject({ phase: "pushed", reason: "completed" });
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({
          reason: "task-branch-required",
          errorKind: "unavailable",
          level: "warn",
        }),
      ]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  // Lab walk, 2026-12-09: the Local run's push went to its base branch, then the model created a new
  // branch and proposed the pull request from it. The recorded push cannot become a pull request
  // from another branch; it was failed as remote-drift and the delivered push turned into "needs
  // reconciliation". It is refused before the record is touched, like the base branch itself.
  it(
    "refuses a pull request after a push to the base branch as task-branch-required and keeps the push",
    async () => {
      const subject = await githubFixture();
      // A Local run stands on its base branch: its push goes to that branch itself.
      const onBase = (headRef: string): DraftDeliveryController =>
        new DraftDeliveryController({
          ...subject.options,
          context: (): DraftDeliveryRunContext => ({
            ...subject.context,
            baseRef: subject.context.headRef,
            headRef,
          }),
        });
      const local = onBase(subject.context.headRef);
      const proposal = await local.proposePush();
      const proposalId = recordedId(subject, proposal);
      expect(local.issueApproval(proposalId)).toBeDefined();
      const lease = local.consumeApproval(proposalId);
      if (lease === undefined) throw new Error("missing lease");
      expect(await local.executeApproved(proposalId, lease, { check: () => true })).toMatchObject({
        record: { phase: "pushed" },
      });
      const recordedBefore = subject.changes.length;
      subject.events.length = 0;
      expect(await onBase("delivery/new").proposePullRequest(TITLE)).toEqual({
        status: "unavailable",
        reason: "task-branch-required",
      });
      expect(subject.createCount).toBe(0);
      expect(subject.changes).toHaveLength(recordedBefore);
      expect(subject.options.snapshots.get(subject.context.runId)?.draftDelivery).toMatchObject({
        phase: "pushed",
        reason: "completed",
      });
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({ reason: "task-branch-required", errorKind: "unavailable" }),
      ]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  // Lab walk, 2026-12-09: "remote-drift" from the local candidate did not say which local fact
  // failed, so the cause could only be read from the kept repository. The failure line names it.
  it(
    "names the local fact a pull request's candidate failed on, on the failure line",
    async () => {
      const subject = await githubFixture();
      await pushed(subject);
      writeFileSync(join(subject.root, "stray.txt"), "left behind\n");
      subject.events.length = 0;
      expect(await subject.service.proposePullRequest(TITLE)).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      const failed = subject.events.filter(
        (event) => event.op === "git.draft-delivery" && event.extra?.phase === "failed",
      );
      expect(failed.map((event) => event.extra?.code)).toEqual(["local-worktree-not-clean"]);
      expect(subject.createCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "refuses a pull request before any push as verified-commit-required",
    async () => {
      const subject = await githubFixture();
      expect(await subject.service.proposePullRequest(TITLE)).toEqual({
        status: "unavailable",
        reason: "verified-commit-required",
      });
      expect(subject.createCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "leaves CI observation to issue-bound runs and says so",
    async () => {
      const subject = await githubFixture();
      await pushed(subject);
      expect(await new DraftDeliveryController(subject.options).reconcileForObservation()).toEqual({
        status: "unavailable",
        reason: "issue-binding-required",
      });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});

describe("a run without a GitHub origin names the true reason for a refused pull request", () => {
  it(
    "refuses a foreign origin with github-origin-required, zero create calls and the refusal line",
    async () => {
      const subject = new DraftDeliveryFixture({ issueFree: true, realPublish: true });
      fixture = subject;
      await subject.recordVerifiedCommit();
      await pushed(subject);
      subject.events.length = 0;
      expect(await subject.service.proposePullRequest(TITLE)).toEqual({
        status: "unavailable",
        reason: "github-origin-required",
      });
      expect(subject.createCount).toBe(0);
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({
          runId: "run-1",
          reason: "github-origin-required",
          errorKind: "unavailable",
          level: "warn",
        }),
      ]);
      const line = subject.events.find((event) => event.op === "git.draft-delivery");
      expect(line?.correlationId).toBe("draft-delivery-test");
      expect(
        expectActivityLogProof(
          "git.draft-delivery.emitted-line",
          formatActivityLogProofLine(line ?? {}),
        ),
      ).toMatchObject({
        phase: "refused",
        reason: "github-origin-required",
        errorKind: "unavailable",
        correlationId: "draft-delivery-test",
      });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "refuses a repository with no origin with remote-required, without any effect",
    async () => {
      const subject = await githubFixture();
      const local = new DraftDeliveryController({
        ...subject.options,
        context: (): DraftDeliveryRunContext => ({ ...subject.context, repositoryKind: "local" }),
      });
      expect(await local.proposePullRequest(TITLE)).toEqual({
        status: "unavailable",
        reason: "remote-required",
      });
      expect(subject.createCount).toBe(0);
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({ reason: "remote-required", errorKind: "unavailable" }),
      ]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});
