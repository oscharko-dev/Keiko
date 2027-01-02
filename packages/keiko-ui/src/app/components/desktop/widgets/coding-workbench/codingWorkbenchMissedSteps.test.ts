import { describe, expect, it } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingSafeActivityToolPresentation,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { DraftDeliveryRecord } from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { VerifiedCommitResult } from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import { missedSteps, type MissedStep } from "./codingWorkbenchMissedSteps";

const RUN = "run-turn";
const BEFORE = "2026-12-22T10:00:00.000Z";
const ASKED = "2026-12-22T10:01:00.000Z";
const PROPOSED = "2026-12-22T10:02:00.000Z";
const LATER = "2026-12-22T10:03:00.000Z";
const DIGEST = "a".repeat(64);

function call(
  tool: string,
  presentation: CodingSafeActivityToolPresentation = {},
  facts: Partial<CodingSafeActivityTool> = {},
): CodingSafeActivityTool {
  return {
    callId: `${tool}-${facts.occurredAt ?? PROPOSED}`,
    tool,
    state: "succeeded",
    occurredAt: PROPOSED,
    presentation,
    ...facts,
  };
}

function feed(tools: readonly CodingSafeActivityTool[]): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: RUN,
    updatedAt: LATER,
    truncated: false,
    droppedEventCount: 0,
    turns: [
      {
        turnId: "turn",
        messages: [
          { messageId: "ask", role: "user", occurredAt: ASKED, truncated: false, segments: [] },
        ],
        tools,
        truncated: false,
      },
    ],
  };
}

function snapshot(
  facts: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "succeeded",
    revision: 3,
    updatedAt: LATER,
    runId: RUN,
    ...facts,
  };
}

function commit(facts: Partial<VerifiedCommitResult>): VerifiedCommitResult {
  return {
    schemaVersion: "1",
    status: "blocked",
    reason: "policy-block",
    recordedAt: PROPOSED,
    proposalId: "proposal",
    runId: RUN,
    envelopeDigest: DIGEST,
    runtimeAuthorityDigest: DIGEST,
    workspaceDigest: DIGEST,
    repositoryDigest: DIGEST,
    baseSha: DIGEST,
    parentSha: DIGEST,
    stagedTreeDigest: DIGEST,
    verificationEvidenceId: "evidence",
    messageDigest: DIGEST,
    ...facts,
  };
}

function delivery(facts: Partial<DraftDeliveryRecord>): DraftDeliveryRecord {
  return {
    schemaVersion: "1",
    binding: {
      kind: "branch-push",
      runId: RUN,
      workspaceDigest: DIGEST,
      runtimeAuthorityDigest: DIGEST,
      envelopeDigest: DIGEST,
      remoteDigest: DIGEST,
      remoteAlias: "origin",
      baseRef: "main",
      baseSha: DIGEST,
      headRef: "task",
      headSha: DIGEST,
      verifiedCommitProposalId: "proposal",
      recoveryId: "recovery",
    },
    revision: 1,
    phase: "recovery-required",
    reason: "authority-denied",
    proposalId: "proposal",
    proposalDigest: DIGEST,
    recordedAt: PROPOSED,
    ...facts,
  };
}

function missed(
  tools: readonly CodingSafeActivityTool[],
  facts: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): readonly MissedStep[] {
  return missedSteps(snapshot(facts), feed(tools));
}

const REF = { gitProposalRef: "proposal-1" };
const PUSH = "keiko_git_push";
const COMMIT = "keiko_git_commit";
const PULL_REQUEST = "keiko_pull_request";
const EXECUTE = "keiko_git_execute";

describe("the steps a request tried and that did not happen", () => {
  it("reports nothing without a run, its feed or a tried step", () => {
    expect(missedSteps(null, feed([call(PUSH)]))).toEqual([]);
    expect(missedSteps(snapshot(), null)).toEqual([]);
    expect(missedSteps(snapshot({ runId: "other" }), feed([call(PUSH)]))).toEqual([]);
    expect(missed([call("keiko_git_status")])).toEqual([]);
  });

  // The case of 2026-12-22: the call ended, the server refused, and every line was green.
  it.each([
    [PUSH, "verified-commit-required", "push"],
    [PUSH, "remote-required", "push"],
    [PULL_REQUEST, "github-origin-required", "pullRequest"],
    [PULL_REQUEST, "github-connection-required", "pullRequest"],
  ] as const)("shows %s refused for %s without a delivery record", (tool, gitOutcome, step) => {
    expect(missed([call(tool, { gitOutcome }, { state: "failed" })])).toEqual([
      { step, cause: gitOutcome },
    ]);
  });

  it("reports a refused push whose call itself succeeded", () => {
    expect(missed([call(PUSH, { gitOutcome: "blocked" })])).toEqual([
      { step: "push", cause: "not-allowed" },
    ]);
  });

  it("takes the server's record of this request over the word of the call", () => {
    const tools = [call(PUSH, { gitOutcome: "blocked" })];
    expect(
      missed(tools, { draftDelivery: delivery({ reason: "github-access-required" }) }),
    ).toEqual([{ step: "push", cause: "github-access" }]);
    expect(
      missed(tools, {
        draftDelivery: delivery({ reason: "github-access-required", recordedAt: BEFORE }),
      }),
    ).toEqual([{ step: "push", cause: "not-allowed" }]);
  });

  it.each([
    ["policy-block", "not-allowed"],
    ["buffers-dirty", "unsaved"],
    ["execution-failed", "failed"],
    ["execution-uncertain", "unconfirmed"],
    ["message-policy", "message-rules"],
    ["approval-invalid", "approval-lapsed"],
    ["review-incomplete", "not-reviewable"],
    ["preflight-block", "git-refused"],
    ["checkout-busy", "git-busy"],
    ["verification-unconfirmed", "verification-unconfirmed"],
    ["verification-unreadable", "verification-unreadable"],
    ["verification-running", "verification-running"],
  ] as const)("explains a commit that ended %s", (reason, cause) => {
    expect(missed([call(COMMIT)], { verifiedCommitResult: commit({ reason }) })).toEqual([
      { step: "commit", cause },
    ]);
  });

  it("names a protected branch where that is what blocked the commit", () => {
    const verifiedCommitResult = commit({ blockReason: "protected-branch" });
    expect(missed([call(COMMIT)], { verifiedCommitResult })).toEqual([
      { step: "commit", cause: "protected-branch" },
    ]);
  });

  it("follows a proposal to the call that carried it out", () => {
    const proposal = call(PUSH, { ...REF, gitOutcome: "prepared" });
    const done = call(EXECUTE, { ...REF, gitOutcome: "completed" }, { occurredAt: LATER });
    const foreign = call(EXECUTE, { gitProposalRef: "proposal-2", gitOutcome: "completed" });
    expect(missed([proposal, done])).toEqual([]);
    expect(missed([proposal, foreign])).toEqual([{ step: "push", cause: "prepared" }]);
    const refused = call(EXECUTE, { ...REF, gitOutcome: "changed" }, { occurredAt: LATER });
    expect(missed([proposal, refused])).toEqual([{ step: "push", cause: "changed" }]);
  });

  it("believes a record that says it happened after all", () => {
    const tools = [call(PUSH, { gitOutcome: "prepared" })];
    const draftDelivery = delivery({ phase: "pushed", reason: "completed" });
    expect(missed(tools, { draftDelivery })).toEqual([]);
    // A push from before this try says nothing about it.
    const earlier = { ...draftDelivery, recordedAt: ASKED };
    expect(missed(tools, { draftDelivery: earlier })).toEqual([
      { step: "push", cause: "prepared" },
    ]);
  });

  it("does not take a call for done whose own record says otherwise", () => {
    const tools = [call(PUSH, { gitOutcome: "completed" }, { occurredAt: LATER })];
    const draftDelivery = delivery({ reason: "ambiguous-remote" });
    expect(missed(tools, { draftDelivery })).toEqual([{ step: "push", cause: "unconfirmed" }]);
  });

  // An approval that expires cancels the call, and nothing else in view says that nothing happened.
  it("reports a step whose approval expired", () => {
    const expired = call(COMMIT, { refusalCause: "approval-expired" }, { state: "cancelled" });
    expect(missed([expired])).toEqual([{ step: "commit", cause: "not-approved" }]);
  });

  it("reports a stopped push that may have arrived", () => {
    const tools = [call(PUSH, {}, { state: "cancelled", occurredAt: LATER })];
    expect(missed(tools, { draftDelivery: delivery({ reason: "in-flight" }) })).toEqual([
      { step: "push", cause: "unconfirmed" },
    ]);
    expect(missed(tools, { draftDelivery: delivery({ reason: "remote-drift" }) })).toEqual([]);
  });

  it("finds the proposal of an execute in an earlier request", () => {
    const refused = call(EXECUTE, { ...REF, gitOutcome: "changed" }, { occurredAt: LATER });
    const activity = feed([refused]);
    const earlier = {
      turnId: "earlier",
      messages: [
        {
          messageId: "first",
          role: "user" as const,
          occurredAt: BEFORE,
          truncated: false,
          segments: [],
        },
      ],
      tools: [call(PUSH, { ...REF, gitOutcome: "prepared" }, { occurredAt: BEFORE })],
      truncated: false,
    };
    expect(missedSteps(snapshot(), { ...activity, turns: [earlier, ...activity.turns] })).toEqual([
      { step: "push", cause: "changed" },
    ]);
  });

  // Keiko asks for a missing delivery in a turn of its own.
  it("still reports it after a turn Keiko continued", () => {
    const activity = feed([call(COMMIT, { gitOutcome: "blocked" })]);
    const continued = {
      turnId: "continuation",
      messages: [
        {
          messageId: "keiko",
          role: "user" as const,
          origin: "keiko" as const,
          occurredAt: LATER,
          truncated: false,
          segments: [],
        },
      ],
      tools: [],
      truncated: false,
    };
    expect(missedSteps(snapshot(), { ...activity, turns: [...activity.turns, continued] })).toEqual(
      [{ step: "commit", cause: "not-allowed" }],
    );
  });

  it("tells the person's own refusal from a denied right", () => {
    expect(
      missed([call(COMMIT, { refusalCause: "approval-declined" }, { state: "failed" })]),
    ).toEqual([{ step: "commit", cause: "not-approved" }]);
    expect(missed([call(COMMIT, {}, { state: "denied" })])).toEqual([
      { step: "commit", cause: "not-allowed" },
    ]);
  });

  it("does not report a step the person stopped with the run", () => {
    expect(missed([call(PUSH, {}, { state: "cancelled" })])).toEqual([]);
  });

  it("drops a later step without a reason of its own after an earlier missed one", () => {
    const tools = [
      call(PUSH, { gitOutcome: "blocked" }),
      call(PULL_REQUEST, {}, { state: "failed" }),
    ];
    expect(missed(tools)).toEqual([{ step: "push", cause: "not-allowed" }]);
    expect(missed([tools[1] ?? call(PULL_REQUEST)])).toEqual([
      { step: "pullRequest", cause: "unknown" },
    ]);
  });

  // One record serves both steps, and only the call that wrote it is explained by it.
  it("does not blame the push for what the pull request ended on", () => {
    const push = call(PUSH, { gitOutcome: "completed" });
    const pullRequest = call(PULL_REQUEST, { gitOutcome: "not-done" }, { occurredAt: LATER });
    const draftDelivery = delivery({ reason: "github-connection-required", recordedAt: LATER });
    expect(missed([push, pullRequest], { draftDelivery })).toEqual([
      { step: "pullRequest", cause: "github-connection-required" },
    ]);
  });

  it("keeps a completed push beside a later refusal that wrote no new record", () => {
    const tools = [
      call(PUSH, { gitOutcome: "completed" }),
      call(
        PULL_REQUEST,
        { gitOutcome: "github-origin-required" },
        { occurredAt: LATER, state: "failed" },
      ),
    ];
    expect(
      missed(tools, { draftDelivery: delivery({ phase: "pushed", reason: "completed" }) }),
    ).toEqual([{ step: "pullRequest", cause: "github-origin-required" }]);
  });

  it("does not give the pull request the reason of the push before it", () => {
    const push = call(PUSH, { gitOutcome: "not-done" });
    const pullRequest = call(PULL_REQUEST, { gitOutcome: "not-done" }, { occurredAt: LATER });
    const draftDelivery = delivery({ reason: "remote-drift" });
    expect(missed([push, pullRequest], { draftDelivery })).toEqual([
      { step: "push", cause: "changed" },
    ]);
  });

  it("judges the newest try", () => {
    const tools = [
      call(PUSH, { gitOutcome: "blocked" }),
      call(PUSH, { gitOutcome: "completed" }, { occurredAt: LATER }),
    ];
    expect(missed(tools)).toEqual([]);
  });
});
