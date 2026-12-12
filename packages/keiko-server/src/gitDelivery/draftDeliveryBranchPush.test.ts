import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CodingRuntimeDeliveryResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import { isDraftDeliveryBranchBinding } from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import { assertDraftLocalCandidate } from "./draftDeliveryFacts.js";
import { DraftDeliveryFixture } from "./draftDeliveryServiceTestSupport.js";
import { DraftDeliveryController } from "./draftDeliveryService.js";
import type { DraftDeliveryRunContext } from "./draftDeliveryTypes.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

// ADR-0085 D1b: a run with no accepted issue delivers by pushing its verified commit to its own task
// branch on `origin`, which may be any Git remote. These tests drive the real controller, the real
// governed publish lifecycle and the real Node publish adapter against a real local bare repository:
// the pinned `git push origin <sha>:refs/heads/<branch>` is the only effect, and it is never forced.
const GIT_FIXTURE_TIMEOUT_MS = 30_000;

let fixture: DraftDeliveryFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});
async function branchFixture(
  options: ConstructorParameters<typeof DraftDeliveryFixture>[0] = {},
  commit = true,
): Promise<DraftDeliveryFixture> {
  const created = new DraftDeliveryFixture({ issueFree: true, realPublish: true, ...options });
  fixture = created;
  if (commit) await created.recordVerifiedCommit();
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
  service = subject.service,
): Promise<CodingRuntimeDeliveryResult> {
  const proposalId = recordedId(subject, value);
  expect(service.issueApproval(proposalId)).toBeDefined();
  const lease = service.consumeApproval(proposalId);
  if (lease === undefined) throw new Error("missing lease");
  return service.executeApproved(proposalId, lease, { check: () => true });
}
function refusalLines(subject: DraftDeliveryFixture): readonly Record<string, unknown>[] {
  return subject.events
    .filter((event) => event.op === "git.draft-delivery" && event.extra?.phase === "refused")
    .map((event) => ({ ...event.extra, errorKind: event.errorKind, level: event.level }));
}

describe("issue-free branch push to a local bare origin", () => {
  it(
    "proposes, is approved and pushes the verified commit to the task branch",
    async () => {
      const subject = await branchFixture();
      const head = subject.git(["rev-parse", "HEAD"]);
      const proposal = await subject.service.proposePush();
      expect(proposal).toMatchObject({
        status: "recorded",
        record: { phase: "push-proposed", reason: "approval-required" },
      });
      if (proposal.status !== "recorded") throw new Error("missing record");
      const binding = proposal.record.binding;
      expect(isDraftDeliveryBranchBinding(binding)).toBe(true);
      expect(binding).toMatchObject({
        kind: "branch-push",
        remoteAlias: "origin",
        headRef: subject.branch,
        headSha: head,
      });
      expect(Object.keys(binding)).not.toContain("issueNumber");
      expect(Object.keys(binding)).not.toContain("repository");
      // Intent is durable before the effect and the remote has seen nothing yet.
      expect(subject.remoteHead(subject.branch)).toBeUndefined();
      const command = subject.service.review(proposal.record.proposalId)?.command;
      expect(command).toMatchObject({
        kind: "push",
        verifiedCommitSha: head,
        sourceBranchName: subject.branch,
        remoteAlias: "origin",
        remoteBranchName: subject.branch,
        forcePush: false,
      });

      const result = await approveAndExecute(subject, proposal);
      expect(result, JSON.stringify(subject.events)).toMatchObject({
        status: "recorded",
        record: { phase: "pushed", reason: "completed" },
      });
      expect(subject.remoteHead(subject.branch)).toBe(head);
      expect(subject.changes.map((record) => record.phase)).toEqual([
        "push-proposed",
        "pushing",
        "pushed",
      ]);
      // `origin` is re-verified before the proposal and again before the effect.
      expect(subject.branchTargetCalls).toBeGreaterThanOrEqual(2);
      // No GitHub read exists for a branch push, and no issue fact reaches the Activity Log.
      expect(subject.events.some((event) => event.op === "git.draft-remote.observed")).toBe(false);
      const delivery = subject.events.filter((event) => event.op === "git.draft-delivery");
      expect(delivery.length).toBeGreaterThan(0);
      for (const event of delivery) expect(event.extra).not.toHaveProperty("issueNumber");
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "pushes the verified fix to an existing review branch after approval",
    async () => {
      const subject = await branchFixture();
      const context = { ...subject.context, baseRef: subject.branch };
      const service = new DraftDeliveryController({
        ...subject.options,
        context: (): DraftDeliveryRunContext => context,
      });
      const initial = subject.git(["rev-parse", "HEAD^"]);
      subject.git(["push", "origin", `${initial}:refs/heads/${subject.branch}`]);
      const proposal = await service.proposePush();
      expect(proposal).toMatchObject({ status: "recorded", record: { phase: "push-proposed" } });
      if (proposal.status !== "recorded") throw new Error("Missing push proposal");
      const binding = proposal.record.binding;
      expect(binding.baseSha).toBe(initial);
      expect(subject.remoteHead(subject.branch)).toBe(initial);
      const unrelated = subject.git(["rev-parse", "HEAD^{tree}"]);
      await expect(
        assertDraftLocalCandidate(subject.options, context, { ...binding, baseSha: unrelated }),
      ).rejects.toMatchObject({ reason: "remote-drift" });
      await expect(approveAndExecute(subject, proposal, service)).resolves.toMatchObject({
        record: { phase: "pushed" },
      });
      expect(subject.remoteHead(subject.branch)).toBe(subject.git(["rev-parse", "HEAD"]));
      const pushed = subject.events.find(
        (event) => event.op === "git.draft-delivery" && event.extra?.phase === "pushed",
      );
      expect(pushed?.extra).toMatchObject({
        sameBranch: true,
        baseSha: initial,
        headSha: binding.headSha,
      });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it.each(["wrong-head", "merge-commit", "different-base-branch"] as const)(
    "keeps %s as remote drift when verifying a push candidate",
    async (variant) => {
      const subject = await branchFixture();
      const initial = subject.git(["rev-parse", "HEAD^"]);
      const head = subject.git(["rev-parse", "HEAD"]);
      const context = { ...subject.context, baseRef: subject.branch };
      subject.git(["push", "origin", `${initial}:refs/heads/${subject.branch}`]);
      const service = new DraftDeliveryController({
        ...subject.options,
        context: (): DraftDeliveryRunContext => context,
      });
      const proposed = await service.proposePush();
      if (proposed.status !== "recorded") throw new Error("Missing push proposal");
      const base = proposed.record.binding;
      let candidate = base;
      let liveContext = context;
      if (variant === "wrong-head") candidate = { ...base, headSha: initial };
      if (variant === "merge-commit") {
        const tree = subject.git(["rev-parse", "HEAD^{tree}"]);
        const merge = subject.git([
          "commit-tree",
          tree,
          "-p",
          initial,
          "-p",
          head,
          "-m",
          "Two parents",
        ]);
        subject.git(["reset", "--keep", merge]);
        candidate = { ...base, headSha: merge };
      }
      if (variant === "different-base-branch") {
        const baseRef = "other-branch-with-candidate";
        subject.git(["branch", baseRef, head]);
        liveContext = { ...context, baseRef };
        candidate = { ...base, baseRef };
      }
      await expect(
        assertDraftLocalCandidate(subject.options, liveContext, candidate),
      ).rejects.toMatchObject({ reason: "remote-drift" });
      expect(subject.remoteHead(subject.branch)).toBe(initial);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  // 2026-11-29 (UI walk on #4581): the agent pushed its task branch, yet the Git window still offered
  // "Publish upstream" for it, because the push left the local branch without upstream tracking. A
  // delivered task branch tracks the remote branch it was pushed to, as `git push -u` would.
  it(
    "leaves the pushed task branch tracking its remote branch",
    async () => {
      const subject = await branchFixture();
      const proposal = await subject.service.proposePush();
      await approveAndExecute(subject, proposal);

      expect(subject.remoteHead(subject.branch)).toBe(subject.git(["rev-parse", "HEAD"]));
      expect(subject.git(["rev-parse", "--abbrev-ref", `${subject.branch}@{upstream}`])).toBe(
        `origin/${subject.branch}`,
      );
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  // AC3 lab T17 (round I, #3907): Full access committed the staged candidate beside the untracked
  // package-lock.json its own `npm install` had left, and then every push was refused as
  // remote-drift because the push re-read demanded a tree with no untracked file at all. The push
  // sends the verified commit only, so Full access admits the same untracked files the commit did;
  // every other mode still refuses.
  it(
    "pushes a Full-access commit while an untracked file lies beside it, and refuses in other modes",
    async () => {
      const subject = await branchFixture();
      const head = subject.git(["rev-parse", "HEAD"]);
      writeFileSync(join(subject.root, "package-lock.json"), "{}\n");
      await expect(subject.service.proposePush()).resolves.toMatchObject({
        status: "unavailable",
      });
      expect(subject.remoteHead(subject.branch)).toBeUndefined();

      const fullAccess = new DraftDeliveryController({
        ...subject.options,
        policyAllowsWithoutApproval: (): boolean => true,
      });
      const proposal = await fullAccess.proposePush();
      const id = recordedId(subject, proposal);
      const result = await fullAccess.executeApproved(id, undefined, { check: () => true });
      expect(result, JSON.stringify(subject.events)).toMatchObject({
        status: "recorded",
        record: { phase: "pushed", reason: "completed" },
      });
      expect(subject.remoteHead(subject.branch)).toBe(head);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "never substitutes a later local commit for the approved one",
    async () => {
      const subject = await branchFixture();
      const proposal = await subject.service.proposePush();
      const id = recordedId(subject, proposal);
      writeFileSync(join(subject.root, "code.js"), "export const value = 3;\n");
      subject.git(["add", "code.js"]);
      subject.git(["commit", "-qm", "fix: unapproved later change"]);
      subject.git(["update-index", "--refresh", "-q"]);
      expect(subject.service.issueApproval(id)).toBeDefined();
      const lease = subject.service.consumeApproval(id);
      const result = await subject.service.executeApproved(id, lease, { check: () => true });
      expect(result).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      expect(subject.remoteHead(subject.branch)).toBeUndefined();
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "refuses a non-fast-forward push when the remote branch has diverged and leaves it untouched",
    async () => {
      const subject = await branchFixture();
      const diverged = subject.git(["commit-tree", "HEAD^{tree}", "-m", "diverged remote history"]);
      subject.git(["push", "-q", subject.remote, `${diverged}:refs/heads/${subject.branch}`]);
      const result = await approveAndExecute(subject, await subject.service.proposePush());
      expect(result).toMatchObject({
        status: "recorded",
        record: { phase: "recovery-required", reason: "provider-failed" },
      });
      expect(subject.remoteHead(subject.branch)).toBe(diverged);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it.each(["dev", "main", "release/1.0"])(
    "blocks a push whose target is the protected branch %s and never creates it",
    async (branch) => {
      const subject = await branchFixture({ branch });
      const result = await approveAndExecute(subject, await subject.service.proposePush());
      expect(result).toMatchObject({
        status: "recorded",
        record: { phase: "recovery-required", reason: "preflight-failed" },
      });
      expect(subject.remoteHead(branch)).toBeUndefined();
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "stops before the effect when origin is no longer the remote the run was admitted with",
    async () => {
      const subject = await branchFixture();
      const proposal = await subject.service.proposePush();
      subject.branchTarget = { ok: false, reason: "remote-drift" };
      const result = await approveAndExecute(subject, proposal);
      expect(result).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      expect(subject.remoteHead(subject.branch)).toBeUndefined();
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "settles an interrupted attempt as recovery and proposes the same commit again",
    async () => {
      const subject = await branchFixture();
      const first = recordedId(subject, await subject.service.proposePush());
      const restarted = new DraftDeliveryController(subject.options);
      expect(await restarted.reconcile()).toMatchObject({
        record: { phase: "recovery-required", reason: "restart-reconciliation" },
      });
      const second = await restarted.proposePush();
      expect(recordedId(subject, second)).not.toBe(first);
      expect(second).toMatchObject({ record: { phase: "push-proposed" } });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});

// The pull request refusals of an issue-free run - a foreign origin (`github-origin-required`) and a
// repository with no origin (`remote-required`) - live with the github.com origin journey in
// draftDeliveryGitHubOrigin.test.ts. This file's former `issue-binding-required` refusal encoded the
// retired rule that a pull request needs an issue (ADR-0086 D13).
describe("issue-free delivery refusals name their true cause", () => {
  it(
    "refuses a repository with no origin as remote-required without any effect",
    async () => {
      const subject = await branchFixture();
      const local = new DraftDeliveryController({
        ...subject.options,
        context: (): DraftDeliveryRunContext => ({ ...subject.context, repositoryKind: "local" }),
      });
      expect(await local.proposePush()).toEqual({
        status: "unavailable",
        reason: "remote-required",
      });
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({ reason: "remote-required", errorKind: "unavailable" }),
      ]);
      expect(subject.changes).toEqual([]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "refuses a run with no verified context as repository-required, under the run's correlation",
    async () => {
      const subject = await branchFixture();
      const runId = "run-0001-abcdef";
      const without = new DraftDeliveryController({
        ...subject.options,
        runId,
        context: (): undefined => undefined,
      });
      expect(await without.proposePush()).toEqual({
        status: "unavailable",
        reason: "repository-required",
      });
      const line = subject.events.find((event) => event.op === "git.draft-delivery");
      expect(line).toMatchObject({
        correlationId: runId,
        level: "warn",
        errorKind: "unavailable",
        extra: { runId, phase: "refused", reason: "repository-required" },
      });
      expectActivityLogProof(
        "git.draft-delivery.emitted-line",
        formatActivityLogProofLine(line ?? {}),
      );
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "tells a failed caller guard from a missing context",
    async () => {
      const subject = await branchFixture();
      const proposalId = recordedId(subject, await subject.service.proposePush());
      subject.events.length = 0;
      expect(
        await subject.service.executeApproved(proposalId, undefined, { check: () => false }),
      ).toEqual({ status: "unavailable", reason: "authority-denied" });
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({ reason: "authority-denied", errorKind: "authority-denied" }),
      ]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "logs a push proposed before any verified commit exists",
    async () => {
      const subject = await branchFixture({}, false);
      expect(await subject.service.proposePush()).toEqual({
        status: "unavailable",
        reason: "verified-commit-required",
      });
      expect(refusalLines(subject)).toEqual([
        expect.objectContaining({ reason: "verified-commit-required", errorKind: "unavailable" }),
      ]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});
