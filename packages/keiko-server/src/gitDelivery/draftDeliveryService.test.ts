import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { writeFileSync } from "node:fs";
import type { GitPublishExecResult, GitRemotePublishAdapter } from "@oscharko-dev/keiko-tools";
import { join } from "node:path";
import { createVerifiedCommitService } from "./verifiedCommitService.js";
import { commitFacadeFixture } from "./verifiedCommitFacadeTestSupport.js";
import { publishDraftDeliveryRecord } from "../coding-runtime/productionDraftDeliveryRuntime.js";
import { defaultServerDiagnosticSink } from "../diagnostics-log.js";
import { redactLogFields } from "@oscharko-dev/keiko-activity-log";
import { validateCodingWorkbenchRuntimeApprovalReviewChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { bindApprovalRequest } from "../coding-runtime/approvalRequest.js";
import { parseCodingToolRequest } from "../coding-runtime/codingToolIpc.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isCodingRuntimeDeliveryResult,
  type CodingRuntimeDeliveryResult,
} from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import { DraftDeliveryFixture } from "./draftDeliveryServiceTestSupport.js";
import { DraftDeliveryController } from "./draftDeliveryService.js";
import { DraftDeliveryFailure, type DraftDeliveryServiceOptions } from "./draftDeliveryTypes.js";
import {
  resolveDraftDeliveryTemplate,
  DRAFT_DELIVERY_RELATED_ISSUES_MAX,
} from "./draftDeliveryTemplate.js";
import {
  readDraftDeliveryChecks,
  CHECKS_SECTION_END,
  CHECKS_SECTION_START,
} from "./draftDeliveryChecks.js";
import type { DraftDeliveryRecord } from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import { PR_DESCRIPTION_REGION_START } from "@oscharko-dev/keiko-contracts/runtime/pr-description-region";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { observedFailureQuery } from "../../../../tests/support/observed-failure-query.js";

const GIT_FIXTURE_TIMEOUT_MS = 15_000;

let fixture: DraftDeliveryFixture;
beforeEach(async () => {
  fixture = new DraftDeliveryFixture();
  await fixture.recordVerifiedCommit();
});
afterEach(() => {
  fixture.close();
});
function id(value: CodingRuntimeDeliveryResult): string {
  expect(value.status, JSON.stringify(fixture.events)).toBe("recorded");
  if (value.status !== "recorded") throw new Error("missing record");
  return value.record.proposalId;
}
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
async function execute(
  value: CodingRuntimeDeliveryResult,
  service = fixture.service,
): Promise<CodingRuntimeDeliveryResult> {
  const proposalId = id(value);
  expect(service.issueApproval(proposalId)).toBeDefined();
  const lease = service.consumeApproval(proposalId);
  expect(lease).toBeDefined();
  if (lease === undefined) throw new Error("missing lease");
  return service.executeApproved(proposalId, lease, { check: () => true });
}
async function pushed(): Promise<CodingRuntimeDeliveryResult> {
  const value = await execute(await fixture.service.proposePush());
  expect(value, JSON.stringify(fixture.events)).toMatchObject({
    status: "recorded",
    record: { phase: "pushed" },
  });
  return value;
}

describe("issue-bound draft delivery controller", () => {
  it.each(["repositoryDigest", "headRef", "baseRef"] as const)(
    "retires a push approval when %s changes with identical bytes",
    async (field) => {
      let active = fixture.context;
      const service = new DraftDeliveryController({
        ...fixture.options,
        context: (): typeof active => active,
      });
      const proposalId = id(await service.proposePush());
      expect(service.issueApproval(proposalId)).toBeDefined();
      active = {
        ...active,
        [field]: field === "repositoryDigest" ? "f".repeat(64) : "other-branch",
      };
      expect(service.consumeApproval(proposalId)).toBeUndefined();
      expect(fixture.pushCount).toBe(0);
    },
  );

  it("proposes nothing while the administrator switched sending off", async () => {
    const { mutationDeps } = fixture.options;
    let env: Readonly<Record<string, string>> = {};
    const service = new DraftDeliveryController({
      ...fixture.options,
      mutationDeps: {
        ...mutationDeps,
        get env(): typeof env {
          return env;
        },
      },
    });
    env = { KEIKO_GIT_PUSH: "off" };
    const refused = { status: "unavailable", reason: "sending-switched-off" };
    expect(await service.proposePush()).toEqual(refused);
    env = {};
    await execute(await service.proposePush(), service);
    env = { KEIKO_GIT_PUSH: "off" };
    expect(await service.proposePullRequest("Change")).toEqual(refused);
    expect(fixture.pushCount).toBe(1);
  });

  it("refuses a push whose approval expires inside the adapter before dispatch", async () => {
    const options = fixture.options;
    const dispatch = vi.fn();
    const publishSeams: DraftDeliveryServiceOptions["publishSeams"] = (context) => {
      const seams = options.publishSeams(context);
      return {
        ...seams,
        publishAdapterFactory: (workspace): GitRemotePublishAdapter => {
          const adapter = seams.publishAdapterFactory?.(workspace);
          if (!adapter) throw new Error("Missing publish adapter");
          return {
            publish: async (request): Promise<GitPublishExecResult> => {
              fixture.now += GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS;
              if (!context.stillAuthorized()) throw new DraftDeliveryFailure("approval-invalid");
              dispatch();
              return adapter.publish(request);
            },
          };
        },
      };
    };
    const service = new DraftDeliveryController({ ...options, publishSeams });
    const before = fixture.now;
    await execute(await service.proposePush(), service);
    expect(fixture.now).toBe(before + GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS);
    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.pushCount).toBe(0);
  });

  it("allows another proposal after the draft revision read fails", async () => {
    const read = vi.spyOn(fixture.options.snapshots, "get").mockImplementationOnce(() => {
      throw new Error("temporary snapshot read failure");
    });
    try {
      await expect(fixture.service.proposePush()).rejects.toThrow(
        "temporary snapshot read failure",
      );
      expect(await fixture.service.proposePush()).toMatchObject({
        status: "recorded",
        record: { phase: "push-proposed" },
      });
    } finally {
      read.mockRestore();
    }
  });

  it("keeps an approved proposal when a repeated preparation is cancelled", async () => {
    const service = fixture.service;
    const proposalId = id(await service.proposePush());
    expect(service.issueApproval(proposalId)).toBeDefined();
    const repeated = new AbortController();
    fixture.asyncBeforeTarget = (): Promise<void> => {
      repeated.abort();
      return Promise.resolve();
    };
    expect(await service.proposePush(repeated.signal)).toMatchObject({ status: "unavailable" });
    const refused: unknown = expect.objectContaining({
      phase: "refused",
      reason: "authority-denied",
    });
    expect(fixture.events).toContainEqual(
      expect.objectContaining({ op: "git.draft-delivery", extra: refused }),
    );
    expect(service.matchesApproval(proposalId)).toBe(true);
    const lease = service.consumeApproval(proposalId);
    expect(lease).toBeDefined();
    expect(service.consumeApproval(proposalId)).toBeUndefined();
    fixture.asyncBeforeTarget = undefined;
    expect(await service.executeApproved(proposalId, lease, { check: () => true })).toMatchObject({
      record: { phase: "pushed" },
    });
    expect(fixture.pushCount).toBe(1);
  });

  it("persists intent before each separately approved effect and creates a draft on the real default base", async () => {
    const proposal = await fixture.service.proposePush();
    expect(proposal).toMatchObject({
      record: { phase: "push-proposed", binding: { baseRef: "master" } },
    });
    expect(fixture.pushCount).toBe(0);
    await execute(proposal);
    const pr = await fixture.service.proposePullRequest("feat: bounded change");
    expect(pr).toMatchObject({ record: { phase: "pr-proposed" } });
    expect(fixture.createCount).toBe(0);
    expect(await execute(pr), JSON.stringify(fixture.events)).toMatchObject({
      record: {
        phase: "draft-created",
        pullRequest: { number: 17, isDraft: true, baseRef: "master" },
      },
    });
    expect(fixture.changes.map((value) => value.phase)).toEqual([
      "push-proposed",
      "pushing",
      "pushed",
      "pr-proposed",
      "creating-pr",
      "draft-created",
    ]);
    expect(fixture.createBody.match(/Closes #1/gu)).toHaveLength(1);
    expect(JSON.stringify(fixture.snapshots.get("run-1"))).not.toContain("feat: bounded change");
  });
  it("retains uncertain push outcome until an explicit read-only reconciliation", async () => {
    fixture.failAfterPush = true;
    const result = await execute(await fixture.service.proposePush());
    expect(result).toMatchObject({
      record: { phase: "recovery-required", reason: "provider-failed" },
    });
    const restarted = new DraftDeliveryController(fixture.options);
    expect(await restarted.reconcile()).toMatchObject({ record: { phase: "pushed" } });
    expect(fixture.pushCount).toBe(1);
    expect(fixture.createCount).toBe(0);
  });
  it("retains the known created PR identity when the final remote list becomes unavailable", async () => {
    await pushed();
    fixture.failListAfterCreate = true;
    expect(
      await execute(await fixture.service.proposePullRequest("feat: bounded change")),
    ).toMatchObject({
      record: {
        phase: "recovery-required",
        pullRequest: { number: 17, externalId: "PR_kw_fixture" },
      },
    });
    fixture.failListAfterCreate = false;
    const restarted = new DraftDeliveryController(fixture.options);
    expect(await restarted.reconcile()).toMatchObject({
      record: { phase: "draft-created", pullRequest: { number: 17 } },
    });
    expect(fixture.createCount).toBe(1);
  });
  it("uses Full access policy authorization for push without a local-operator approval", async () => {
    const service = new DraftDeliveryController({
      ...fixture.options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    const proposal = await service.proposePush();
    const proposalId = id(proposal);
    expect(service.matchesApproval(proposalId)).toBe(false);

    expect(
      await service.executeApproved(proposalId, undefined, { check: () => true, intent: "push" }),
    ).toMatchObject({ record: { phase: "pushed" } });
    expect(fixture.pushCount).toBe(1);
    expect(
      fixture.events.some(
        (event) =>
          event.op === "git.draft-delivery" &&
          event.extra?.phase === "approval" &&
          event.extra.reason === "policy-authorized",
      ),
    ).toBe(true);
  });
  it("fails closed when Full access policy authorization is withdrawn before push execute", async () => {
    let policyAllowsWithoutApproval = true;
    const service = new DraftDeliveryController({
      ...fixture.options,
      policyAllowsWithoutApproval: (): boolean => policyAllowsWithoutApproval,
    });
    const proposal = await service.proposePush();
    policyAllowsWithoutApproval = false;

    expect(
      await service.executeApproved(id(proposal), undefined, { check: () => true, intent: "push" }),
    ).toMatchObject({ record: { phase: "recovery-required", reason: "approval-invalid" } });
    expect(fixture.pushCount).toBe(0);
  });
});

describe("draft delivery runtime admission", () => {
  it.each(["push", "pull-request"])("accepts closed %s semantic proposals", (intent) => {
    const request = {
      action: "delivery",
      actionId: "action-1",
      idempotencyKey: "action-1",
      intent,
      phase: "propose",
      ...(intent === "pull-request" ? { title: "feat: bounded change" } : {}),
    };
    expect(parseCodingToolRequest(JSON.stringify(request), 65536)).toEqual(request);
  });
  it("carries a complete authenticated delivery review with honest zero workspace edit counts", async () => {
    const value = await fixture.service.proposePush();
    const review = fixture.service.review(id(value));
    const pending = {
      requestId: id(value),
      paths: [],
      pathsTruncated: false,
      fileCount: 0,
      addedLines: 0,
      deletedLines: 0,
      draftDelivery: review?.review,
    };
    expect(
      validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({ session: "active", pending }).ok,
    ).toBe(true);
  });
});

describe("draft delivery hard boundaries", () => {
  it("records the observed and expected remote base commit before refusing drift", async () => {
    const proposal = await fixture.service.proposePush();
    if (proposal.status !== "recorded") throw new Error("missing draft binding");
    const expectedBaseSha = proposal.record.binding.baseSha;
    const observedBaseSha = "e".repeat(40);
    vi.spyOn(fixture.adapter, "readBranchHead").mockResolvedValue({
      ok: true,
      value: observedBaseSha,
    });
    fixture.events.length = 0;
    expect(await execute(proposal)).toMatchObject({
      record: { phase: "recovery-required", reason: "remote-drift" },
    });
    const event = fixture.events.find(
      (candidate) =>
        candidate.op === "git.draft-remote.observed" && candidate.extra?.phase === "base-read",
    );
    expect(event).toMatchObject({
      correlationId: fixture.context.correlationId,
      extra: { observedBaseSha, expectedBaseSha, baseMatchesExpected: false },
    });
    expect(redactLogFields(event?.extra ?? {})).toEqual(event?.extra);
    expect(fixture.pushCount).toBe(0);
    const persisted = expectActivityLogProof(
      "git.draft-remote.observed.emitted-line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(persisted).toMatchObject({ phase: "base-read", state: "observed" });
  });

  it("records the observed and expected remote commit when the published head drifts", async () => {
    const expectedHeadSha = fixture.git(["rev-parse", "HEAD"]);
    const observedHeadSha = "f".repeat(40);
    const readBranchHead = fixture.adapter.readBranchHead.bind(fixture.adapter);
    vi.spyOn(fixture.adapter, "readBranchHead").mockImplementation((request) =>
      request.headBranchName === fixture.context.headRef
        ? Promise.resolve({ ok: true, value: observedHeadSha })
        : readBranchHead(request),
    );
    await fixture.service.proposePush();
    const event = fixture.events.find(
      (candidate) =>
        candidate.op === "git.draft-remote.observed" && candidate.extra?.phase === "head-read",
    );
    expect(event).toMatchObject({
      correlationId: fixture.context.correlationId,
      extra: { observedHeadSha, expectedHeadSha, headMatchesExpected: false },
    });
    expect(redactLogFields(event?.extra ?? {})).toEqual(event?.extra);
    expect(fixture.pushCount).toBe(0);
  });

  it("records GitHub connection remediation when push preparation refuses without writing", async () => {
    fixture.refuseMissingGitHubConnection = true;
    const result = await execute(await fixture.service.proposePush());
    expect(result).toMatchObject({
      status: "recorded",
      record: { phase: "recovery-required", reason: "github-connection-required" },
    });
    expect(fixture.pushCount).toBe(0);
    expect(
      fixture.events.find(
        ({ op, extra }) =>
          op === "git.draft-delivery" && extra?.reason === "github-connection-required",
      ),
    ).toBeDefined();
  });

  // No record exists yet that could carry the reason, so the answer itself must.
  it.each([
    ["github-connection-required", "github-connection-required"],
    ["remote-drift", "provider-unavailable"],
  ] as const)("answers a first push refused for %s with %s", async (reason, answered) => {
    const first = new DraftDeliveryFixture({ issueFree: true, githubOrigin: true });
    await first.recordVerifiedCommit();
    try {
      first.branchTarget = { ok: false, reason };
      const result = await first.service.proposePush();
      expect(result).toEqual({ status: "unavailable", reason: answered });
      expect(isCodingRuntimeDeliveryResult(result)).toBe(true);
      expect(first.pushCount).toBe(0);
    } finally {
      first.close();
    }
  });

  it("distinguishes unavailable provider facts from an observed base drift without publishing", async () => {
    vi.spyOn(fixture.adapter, "readBranchHead").mockResolvedValue({
      ok: false,
      reason: "invalid-response",
    });
    expect(await fixture.service.proposePush()).toMatchObject({
      record: { phase: "recovery-required", reason: "provider-failed" },
    });
    expect(fixture.pushCount).toBe(0);
    expect(fixture.events.find((event) => event.op === "git.draft-remote.observed")).toMatchObject({
      op: "git.draft-remote.observed",
      correlationId: fixture.context.correlationId,
      extra: {
        state: "unavailable",
        reason: "invalid-response",
        baseMatchesExpected: false,
      },
    });
  });

  it("refuses a concurrent operation instead of reporting the in-flight record as completed", async () => {
    const entered = deferred();
    const release = deferred();
    fixture.asyncBeforeTarget = async (): Promise<void> => {
      entered.resolve();
      await release.promise;
    };

    const first = fixture.service.proposePush();
    await entered.promise;
    await expect(fixture.service.reconcile()).resolves.toEqual({
      status: "unavailable",
      reason: "operation-in-flight",
    });
    expect(fixture.events).toContainEqual(
      expect.objectContaining({
        op: "git.draft-delivery",
        correlationId: "draft-delivery-test",
        extra: {
          completeness: "complete",
          loss: "none",
          runId: "run-1",
          phase: "refused",
          reason: "operation-in-flight",
        },
      }),
    );
    const draftDeliveryLine = fixture.events.find((event) => event.op === "git.draft-delivery");
    const persisted = expectActivityLogProof(
      "git.draft-delivery.emitted-line",
      formatActivityLogProofLine(draftDeliveryLine ?? {}),
    );
    expect(persisted).toMatchObject({ phase: "refused", reason: "operation-in-flight" });
    release.resolve();
    await expect(first).resolves.toMatchObject({ record: { phase: "push-proposed" } });
  });
  it.each(["authority-denied", "issue-drift", "remote-drift", "provider-failed"] as const)(
    "refuses %s before any effect",
    async (reason) => {
      if (reason === "authority-denied") fixture.live = false;
      else fixture.targetReason = reason;
      expect((await fixture.service.proposePush()).status).toBe("unavailable");
      expect(fixture.pushCount + fixture.createCount).toBe(0);
    },
  );
  it("denies a forged lease and never reuses the actual one", async () => {
    const proposal = await fixture.service.proposePush();
    expect(
      await fixture.service.executeApproved(id(proposal), {}, { check: () => true }),
    ).toMatchObject({ record: { reason: "approval-invalid" } });
    const next = await fixture.service.proposePush();
    fixture.service.issueApproval(id(next));
    const lease = fixture.service.consumeApproval(id(next));
    if (lease === undefined) throw new Error("missing lease");
    expect(
      await fixture.service.executeApproved(id(next), lease, { check: () => true }),
    ).toMatchObject({ record: { phase: "pushed" } });
    expect(
      await fixture.service.executeApproved(id(next), lease, { check: () => true }),
    ).toMatchObject({ status: "unavailable" });
    expect(fixture.pushCount).toBe(1);
  });
  it("rejects expired approval and approval from a replaced process instance", async () => {
    const proposal = await fixture.service.proposePush();
    fixture.service.issueApproval(id(proposal));
    fixture.now += GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS + 1;
    expect(fixture.service.consumeApproval(id(proposal))).toBeUndefined();
    const restarted = new DraftDeliveryController(fixture.options);
    expect(restarted.issueApproval(id(proposal))).toBeUndefined();
    expect(await restarted.reconcile()).toMatchObject({ record: { phase: "recovery-required" } });
    expect(fixture.pushCount).toBe(0);
  });
  it("does not mint a PR approval until the exact commit was pushed", async () => {
    await fixture.service.proposePush();
    expect(await fixture.service.proposePullRequest("feat: bounded change")).toMatchObject({
      record: { phase: "recovery-required" },
    });
    expect(fixture.createCount).toBe(0);
  });
  it("never adopts an unknown PR after a create timeout", async () => {
    await pushed();
    fixture.failAfterCreate = true;
    expect(
      await execute(await fixture.service.proposePullRequest("feat: bounded change")),
    ).toMatchObject({ record: { phase: "recovery-required", reason: "ambiguous-remote" } });
    const restarted = new DraftDeliveryController(fixture.options);
    expect(await restarted.reconcile()).toMatchObject({
      record: { phase: "recovery-required", reason: "ambiguous-remote" },
    });
    expect(await restarted.proposePullRequest("feat: retry")).toMatchObject({
      record: { phase: "recovery-required" },
    });
    expect(fixture.createCount).toBe(1);
  });
  it("retains post-create recovery through the mandatory mutation diagnostic", async () => {
    await pushed();
    fixture.failReadAfterCreate = true;
    const proposal = await fixture.service.proposePullRequest("feat: bounded change");
    fixture.events.length = 0;
    expect(await execute(proposal)).toMatchObject({
      record: { phase: "recovery-required", reason: "ambiguous-remote" },
    });
    const mutation = fixture.events.find((event) => event.op === "git.delivery.mutation.completed");
    expect(JSON.parse(formatActivityLogProofLine(mutation ?? {}))).toMatchObject({
      category: "diagnostic",
      correlationId: "draft-delivery-test",
    });
    const retained = observedFailureQuery(fixture.events);
    expect(
      retained.events.some(
        ({ parsed }) =>
          parsed.view.op === "git.draft-delivery" &&
          parsed.view.extra?.phase === "recovery-required",
      ),
    ).toBe(true);
  });
  it.each(["duplicate", "closed", "foreign", "base-drift"])(
    "refuses %s remote PR identity",
    async (variant) => {
      await pushed();
      const known = fixture.identity();
      fixture.prs =
        variant === "duplicate"
          ? [known, { ...known, number: 18 }]
          : [
              {
                ...known,
                ...(variant === "closed" ? { state: "closed" as const } : {}),
                ...(variant === "foreign" ? { headRepository: "other/repository" } : {}),
                ...(variant === "base-drift" ? { baseRef: "main" } : {}),
              },
            ];
      expect(await fixture.service.proposePullRequest("feat: bounded change")).toMatchObject({
        record: { phase: "recovery-required" },
      });
      expect(fixture.createCount).toBe(0);
    },
  );
  it("rejects dirty buffers and authority revocation during the final target await", async () => {
    const proposal = await fixture.service.proposePush();
    fixture.clean = false;
    expect(await execute(proposal)).toMatchObject({ record: { phase: "recovery-required" } });
    fixture.clean = true;
    const next = await fixture.service.proposePush();
    fixture.asyncBeforeTarget = (): Promise<void> => {
      fixture.service.invalidate();
      return Promise.resolve();
    };
    expect(await execute(next)).toMatchObject({
      record: { phase: "recovery-required", reason: "authority-denied" },
    });
    expect(fixture.pushCount).toBe(0);
  });
  it("rejects an extra closing directive from the model title", async () => {
    await pushed();
    expect(await fixture.service.proposePullRequest("Closes #999")).toMatchObject({
      record: { phase: "recovery-required", reason: "payload-changed" },
    });
    expect(fixture.createCount).toBe(0);
  });
  it("copies and freezes the proposal binding before exposing its result to a caller", async () => {
    const proposal = await fixture.service.proposePush();
    if (proposal.status !== "recorded") throw new Error("missing record");
    expect(() => Object.assign(proposal.record.binding, { headSha: "f".repeat(40) })).toThrow(
      TypeError,
    );
    expect(await execute(proposal)).toMatchObject({ record: { phase: "pushed" } });
  });
});

it.each(["before display", "after display"] as const)(
  "cannot push a withdrawn proposal through its separate Git call %s",
  async (when) => {
    const controller = new AbortController();
    const proposal = { id: "" };
    const draft = new DraftDeliveryController({
      ...fixture.options,
      onChanged: (record): void => {
        fixture.options.onChanged(record);
        if (when === "before display" && record.phase === "push-proposed") {
          proposal.id = record.proposalId;
          controller.abort();
        }
      },
    });
    const service = createVerifiedCommitService({
      ...fixture.options,
      snapshots: fixture.snapshots,
      context: () => fixture.context,
      messageAllowed: () => Promise.resolve(true),
    });
    let offer = (_id: string): void => {
      throw new Error("Missing push review listener");
    };
    const offered = new Promise<string>((resolve) => {
      offer = resolve;
    });
    const { bridge, facade } = commitFacadeFixture({
      service,
      draftDeliveryService: draft,
      root: fixture.root,
      mode: "supervised-coding",
      live: () => fixture.live,
      report: () => {
        throw new Error("Unexpected verification");
      },
      onRuntimeEvent: (event) => {
        if (event.permissionRequest) offer(event.permissionRequest.requestId);
      },
    });
    const action = { action: "delivery", intent: "push" };
    const pending = facade.execute({
      capability: "runtime-capability",
      signal: controller.signal,
      body: JSON.stringify({
        ...action,
        phase: "propose",
        actionId: "push-ask",
        idempotencyKey: "push-ask",
      }),
    });
    if (when === "after display") {
      proposal.id = await Promise.race([
        offered,
        pending.then((): never => {
          throw new Error("Missing push review");
        }),
      ]);
      controller.abort();
    }
    expect((await pending).status).toBe("cancelled");
    const proposalId = proposal.id;
    expect(proposalId).not.toBe("");
    const issued = bridge.issueDelivery?.("run-1", proposalId);
    const late = await facade.execute({
      capability: "runtime-capability",
      body: JSON.stringify({
        ...action,
        phase: "execute",
        actionId: "late-push",
        idempotencyKey: "late-push",
        proposalId,
      }),
    });
    expect(fixture.pushCount).toBe(0);
    expect(late.status).toBe("denied");
    expect(issued).toBeUndefined();
  },
);

describe.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
  "productive draft facade in %s",
  (mode) => {
    // eslint-disable-next-line complexity -- this is the exhaustive three-mode behavior matrix
    it("requires different exact push and PR approvals and rejects cross-operation grants, revoked runs and replay", async () => {
      const draftService = new DraftDeliveryController({
        ...fixture.options,
        policyAllowsWithoutApproval: (): boolean => mode === "autonomous-delivery",
      });
      const commitService = createVerifiedCommitService({
        ...fixture.options,
        snapshots: fixture.snapshots,
        context: () => fixture.context,
        messageAllowed: () => Promise.resolve(true),
      });
      const runtime = commitFacadeFixture({
        service: commitService,
        draftDeliveryService: draftService,
        root: fixture.root,
        mode,
        live: () => fixture.live,
        report: () => {
          throw new Error("unexpected verification");
        },
      });
      let action = 0;
      const call = (
        intent: string,
        phase: string,
        extra = {},
      ): ReturnType<typeof runtime.facade.execute> => {
        action += 1;
        return runtime.facade.execute({
          capability: "runtime-capability",
          body: JSON.stringify({
            action: "delivery",
            actionId: `action-${String(action)}`,
            idempotencyKey: `action-${String(action)}`,
            intent,
            phase,
            ...extra,
          }),
        });
      };
      const pendingPush = call("push", "propose");
      if (mode !== "autonomous-delivery") {
        await vi.waitFor(() => {
          expect(runtime.events.at(-1)?.permissionRequest?.actionKind).toBe("push");
        });
        const pendingId = runtime.events.at(-1)?.permissionRequest?.requestId;
        if (pendingId === undefined) throw new Error("push permission missing");
        expect(runtime.bridge.issueDelivery?.("run-1", pendingId)).toBeDefined();
        expect(runtime.bridge.issueDelivery?.("run-1", pendingId)).toBeUndefined();
      }
      const proposal = await pendingPush;
      expect(proposal, JSON.stringify(fixture.events)).toMatchObject({
        status: "completed",
        draftDelivery: { record: { phase: "push-proposed" } },
      });
      if (!("draftDelivery" in proposal)) throw new Error("missing delivery result");
      const proposalId = id(proposal.draftDelivery);
      const asks = runtime.events.filter((event) => event.kind === "permission-requested").length;
      expect(await call("push", "propose")).toMatchObject({
        status: "completed",
        draftDelivery: { record: { proposalId } },
      });
      expect(runtime.events.filter((event) => event.kind === "permission-requested")).toHaveLength(
        asks,
      );
      expect(runtime.bridge.issueDelivery?.("other-run", proposalId)).toBeUndefined();
      if (mode !== "autonomous-delivery")
        expect(await call("pull-request", "execute", { proposalId })).toMatchObject({
          status: "denied",
        });
      else expect(draftService.matchesApproval(proposalId)).toBe(false);
      expect(await call("push", "execute", { proposalId })).toMatchObject({
        draftDelivery: { record: { phase: "pushed" } },
      });
      const pendingPr = call("pull-request", "propose", { title: "feat: bounded change" });
      if (mode !== "autonomous-delivery") {
        await vi.waitFor(() => {
          expect(runtime.events.at(-1)?.permissionRequest?.actionKind).toBe("pull-request");
        });
        const pendingId = runtime.events.at(-1)?.permissionRequest?.requestId;
        if (pendingId === undefined) throw new Error("PR permission missing");
        expect(runtime.bridge.issueDelivery?.("run-1", pendingId)).toBeDefined();
        expect(runtime.bridge.issueDelivery?.("run-1", pendingId)).toBeUndefined();
      }
      const pr = await pendingPr;
      if (!("draftDelivery" in pr)) throw new Error("missing PR result");
      const prId = id(pr.draftDelivery);
      expect(await call("pull-request", "execute", { proposalId: prId })).toMatchObject({
        draftDelivery: { record: { phase: "draft-created" } },
      });
      expect(await call("pull-request", "execute", { proposalId: prId })).toMatchObject({
        status: mode === "autonomous-delivery" ? "failed" : "denied",
      });
      fixture.live = false;
      expect(await call("push", "reconcile")).toMatchObject({ status: "denied" });
      expect(
        runtime.events
          .filter((event) => event.kind === "permission-requested")
          .map((event) => event.permissionRequest?.actionKind),
      ).toEqual(mode === "autonomous-delivery" ? [] : ["push", "pull-request"]);
      expect(fixture.pushCount).toBe(1);
      expect(fixture.createCount).toBe(1);
    });
  },
);
describe("draft record notification evidence", () => {
  it("publishes each durable revision through the existing body-free runtime event", async () => {
    await pushed();
    const events: unknown[] = [];
    for (const record of fixture.changes)
      publishDraftDeliveryRecord(record, (event) => {
        events.push(event);
      });
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain("owner/repository");
    const logs = fixture.events
      .filter((event) => event.op === "git.draft-delivery")
      .map((event) => redactLogFields(event));
    expect(logs.at(-1)).toMatchObject({
      correlationId: "draft-delivery-test",
      extra: {
        runId: "run-1",
        phase: "pushed",
        reason: "completed",
        headSha: fixture.git(["rev-parse", "HEAD"]),
        remoteDigest: fixture.issue.remoteDigest,
        issueBindingDigest: fixture.issue.bindingDigest,
        verifiedCommitProposalId: "commit-1",
      },
    });
  });
});

describe("durable delivery continuation", () => {
  it("reconciles an acknowledged predecessor without reminting its approval or requiring a new commit", async () => {
    fixture.failAfterPush = true;
    await execute(await fixture.service.proposePush());
    const options = fixture.successorOptions();
    const source = fixture.snapshots.get("run-1");
    const fresh = new DraftDeliveryController(options);
    expect(await fresh.reconcile()).toMatchObject({
      record: {
        phase: "pushed",
        binding: { runId: "run-2", verifiedCommitProposalId: "commit-1" },
      },
    });
    expect(fixture.snapshots.get("run-2")?.verifiedCommitResult).toBeUndefined();
    const proposal = await fresh.proposePullRequest("feat: bounded change");
    expect(fresh.consumeApproval(id(proposal))).toBeUndefined();
    expect(await execute(proposal, fresh)).toMatchObject({
      record: { phase: "draft-created", binding: { runId: "run-2" } },
    });
    expect(fixture.snapshots.get("run-1")).toEqual(source);
    expect(fixture.pushCount).toBe(1);
    expect(fixture.createCount).toBe(1);
  });
  it(
    "retains the known draft after publishing a newly verified commit to its existing head branch",
    async () => {
      await pushed();
      await execute(await fixture.service.proposePullRequest("feat: bounded change"));
      writeFileSync(join(fixture.root, "code.js"), "export const value = 3;\n");
      fixture.git(["add", "code.js"]);
      fixture.git(["commit", "-qm", "feat: followup"]);
      await fixture.recordVerifiedCommit("commit-2");
      await execute(await fixture.service.proposePush());
      expect(await fixture.service.proposePullRequest("feat: followup")).toMatchObject({
        record: {
          phase: "draft-created",
          pullRequest: { number: 17 },
          binding: { verifiedCommitProposalId: "commit-2" },
        },
      });
      expect(fixture.createCount).toBe(1);
      expect(fixture.pushCount).toBe(2);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});

type DraftRuntime = ReturnType<typeof commitFacadeFixture>;
type DraftCall = ReturnType<DraftRuntime["facade"]["execute"]>;
interface DeliveryCard {
  readonly result: DraftCall;
  readonly proposalId: string;
}

function draftRuntime(intent: "push" | "pull-request", onCard: (id: string) => void): DraftRuntime {
  return commitFacadeFixture({
    service: createVerifiedCommitService({
      ...fixture.options,
      snapshots: fixture.snapshots,
      context: () => fixture.context,
      messageAllowed: () => Promise.resolve(true),
    }),
    draftDeliveryService: fixture.service,
    root: fixture.root,
    mode: "supervised-coding",
    live: () => fixture.live,
    report: () => {
      throw new Error("Unexpected verification");
    },
    onRuntimeEvent: ({ permissionRequest }): void => {
      if (permissionRequest?.actionKind !== intent) return;
      onCard(permissionRequest.requestId);
    },
  });
}

function draftCards(intent: "push" | "pull-request"): {
  readonly bridge: DraftRuntime["bridge"];
  readonly execute: (proposalId: string) => DraftCall;
  readonly propose: (signal?: AbortSignal) => Promise<DeliveryCard>;
} {
  let index = 0;
  let shown = deferred();
  const ids: string[] = [];
  const runtime = draftRuntime(intent, (id): void => {
    ids.push(id);
    shown.resolve();
  });
  const call = (fields: object, signal?: AbortSignal): DraftCall => {
    const key = `delivery-${String(++index)}`;
    return runtime.facade.execute({
      capability: "runtime-capability",
      signal,
      body: JSON.stringify({
        action: "delivery",
        actionId: key,
        idempotencyKey: key,
        intent,
        ...fields,
      }),
    });
  };
  return {
    bridge: runtime.bridge,
    execute: (proposalId: string): DraftCall => call({ phase: "execute", proposalId }),
    async propose(signal?: AbortSignal): Promise<DeliveryCard> {
      shown = deferred();
      const count = ids.length;
      const title = intent === "pull-request" ? { title: "feat: bounded change" } : {};
      const result = call({ phase: "propose", ...title }, signal);
      await Promise.race([shown.promise, result]);
      expect(ids).toHaveLength(count + 1);
      const proposalId = ids[count];
      if (!proposalId) throw new Error("Missing fresh delivery card");
      return { result, proposalId };
    },
  };
}

describe("pending delivery retry semantics", () => {
  it.each([
    ["push", "denied"],
    ["push", "cancelled"],
    ["pull-request", "denied"],
    ["pull-request", "cancelled"],
  ] as const)(
    "asks again immediately for an unchanged %s after the previous card was %s",
    async (intent, outcome) => {
      if (intent === "pull-request") await pushed();
      const cards = draftCards(intent);
      const request = new AbortController();
      const first = await cards.propose(request.signal);
      const prior = fixture.changes.at(-1);
      if (!prior) throw new Error("Missing delivery proposal");
      if (outcome === "denied") cards.bridge.declineProposal?.("run-1", first.proposalId);
      else request.abort();
      expect((await first.result).status).toBe(outcome);
      const retry = await cards.propose();
      expect(retry.proposalId).not.toBe(first.proposalId);
      expect(fixture.snapshots.get("run-1")?.draftDelivery).toEqual({
        ...prior,
        revision: prior.revision + 1,
        proposalId: retry.proposalId,
      });
      expect(cards.bridge.issueDelivery?.("run-1", first.proposalId)).toBeUndefined();
      expect((await cards.execute(first.proposalId)).status).toBe("denied");
      expect((await cards.execute(retry.proposalId)).status).toBe("denied");
      expect(fixture.pushCount).toBe(intent === "push" ? 0 : 1);
      expect(fixture.createCount).toBe(0);
      expect(cards.bridge.issueDelivery?.("run-1", retry.proposalId)).toBeDefined();
      expect((await retry.result).status).toBe("completed");
      expect((await cards.execute(retry.proposalId)).status).toBe("completed");
      expect((await cards.execute(retry.proposalId)).status).toBe("denied");
      expect(fixture.pushCount).toBe(1);
      expect(fixture.createCount).toBe(intent === "push" ? 0 : 1);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "refuses a remote head change after a renewed pull request card is approved",
    async () => {
      await pushed();
      const cards = draftCards("pull-request");
      const first = await cards.propose();
      cards.bridge.declineProposal?.("run-1", first.proposalId);
      expect((await first.result).status).toBe("denied");
      const next = await cards.propose();
      expect(cards.bridge.issueDelivery?.("run-1", next.proposalId)).toBeDefined();
      expect((await next.result).status).toBe("completed");

      const readBranchHead = fixture.adapter.readBranchHead.bind(fixture.adapter);
      vi.spyOn(fixture.adapter, "readBranchHead").mockImplementation((request) =>
        request.headBranchName === fixture.context.headRef
          ? Promise.resolve({ ok: true, value: "f".repeat(40) })
          : readBranchHead(request),
      );
      await cards.execute(next.proposalId);
      expect(fixture.snapshots.get("run-1")?.draftDelivery).toMatchObject({
        phase: "recovery-required",
        reason: "remote-drift",
      });
      expect(fixture.createCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it("does not renew a live, then consumed push by replacing the stored proposal", async () => {
    const service = fixture.service;
    const proposalId = id(await service.proposePush());
    const proposal = service.review(proposalId);
    if (!proposal) throw new Error("Missing proposal");
    const controller = new AbortController();
    bindApprovalRequest(proposal.approvalBinding, controller.signal);
    expect(id(await service.proposePush())).toBe(proposalId);
    const record = proposal.record;
    expect(() =>
      fixture.snapshots.recordDraftDelivery(
        { ...record, revision: record.revision + 1, proposalId: "delivery-other" },
        record.revision,
      ),
    ).toThrow("invalid draft delivery phase transition");
    expect(service.issueApproval(proposalId)).toBeDefined();
    const lease = service.consumeApproval(proposalId);
    expect(lease).toBeDefined();
    controller.abort();
    await service.proposePush();
    expect(fixture.changes.filter(({ phase }) => phase === "push-proposed")).toHaveLength(1);
    expect(await service.executeApproved(proposalId, lease, { check: () => true })).toMatchObject({
      status: "unavailable",
    });
    expect(fixture.pushCount).toBe(0);
  });

  it("returns the same reviewed PR proposal for an identical retry", async () => {
    await pushed();
    const first = await fixture.service.proposePullRequest("feat: bounded change");
    const second = await fixture.service.proposePullRequest("feat: bounded change");
    expect(second).toEqual(first);
    expect(fixture.service.review(id(second))).toBeDefined();
    expect(fixture.createCount).toBe(0);
  });
});

describe("draft delivery related issues (#3452)", () => {
  const relatedTitle = "feat: bounded change";
  function currentRecord(): DraftDeliveryRecord {
    const record = fixture.snapshots.get(fixture.context.runId)?.draftDelivery;
    if (record === undefined) throw new Error("fixture has no draft delivery record");
    return record;
  }
  function expectedTemplateBody(relatedIssueNumbers: readonly number[]): string {
    // The checks section comes from the production reader over the fixture's own receipt and
    // evidence store; it is never restated here.
    const verificationChecks = readDraftDeliveryChecks({
      snapshots: fixture.snapshots,
      evidenceStore: fixture.options.mutationDeps.evidenceStore,
      record: currentRecord(),
      correlationId: fixture.context.correlationId,
      activityLog: { write: (): void => undefined },
    });
    const result = resolveDraftDeliveryTemplate({
      workspace: fixture.context.workspace,
      issueBinding: fixture.issue,
      relatedIssueNumbers,
      verificationChecks,
      title: relatedTitle,
      correlationId: fixture.context.correlationId,
    });
    if (result.status !== "ready") throw new Error("fixture template must resolve");
    return result.body;
  }
  it("renders resolved related issue numbers into the created pull request body", async () => {
    const service = new DraftDeliveryController({
      ...fixture.options,
      resolveRelatedIssues: (): Promise<readonly number[]> => Promise.resolve([7, 9]),
    });
    await execute(await service.proposePush(), service);
    await execute(await service.proposePullRequest(relatedTitle), service);
    expect(fixture.createBody).toBe(expectedTemplateBody([7, 9]));
    expect(fixture.events.find((event) => event.op === "git.draft-template")).toMatchObject({
      extra: { relatedIssueCount: 2 },
    });
  });
  it("names the run's Jira issues, and delivers without the line when the history read fails", async () => {
    let fails = false;
    const service = new DraftDeliveryController({
      ...fixture.options,
      resolveJiraIssueKeys: (): readonly string[] => {
        if (fails) throw new Error("history unavailable");
        return ["SHOP-12"];
      },
    });
    const diagnosed = vi.spyOn(defaultServerDiagnosticSink, "record");
    await execute(await service.proposePush(), service);
    fails = true;
    await execute(await service.proposePullRequest(relatedTitle), service);
    expect(diagnosed).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "git.draft-jira-issues",
        correlationId: "draft-delivery-test",
      }),
    );
    diagnosed.mockRestore();
    expect(fixture.createBody).not.toContain("Jira:");
    fails = false;
    expect(
      fixture.events.filter((event) => event.op === "git.draft-template").at(-1),
    ).toMatchObject({ extra: { jiraIssueCount: 0 } });
  });
  it("puts the Jira line into the created pull request body", async () => {
    const service = new DraftDeliveryController({
      ...fixture.options,
      resolveJiraIssueKeys: (): readonly string[] => ["SHOP-12"],
    });
    await execute(await service.proposePush(), service);
    await execute(await service.proposePullRequest(relatedTitle), service);
    expect(fixture.createBody).toContain("Jira: SHOP-12\n\n");
  });
  // CodeRabbit review on PR #3452: a rejecting resolver escaped composeTemplate and moved the
  // delivery to recovery-required, against the port's best-effort contract.
  it("omits the related issues line and keeps delivering when the resolver rejects", async () => {
    const service = new DraftDeliveryController({
      ...fixture.options,
      resolveRelatedIssues: (): Promise<readonly number[]> =>
        Promise.reject(new Error("/private/issue/reader token=sk-private-secret")),
    });
    await execute(await service.proposePush(), service);
    await execute(await service.proposePullRequest(relatedTitle), service);
    expect(fixture.createBody).toBe(expectedTemplateBody([]));
    expect(fixture.createBody).not.toContain("Related issues");
    expect(fixture.events.find((event) => event.op === "git.draft-related-issues")).toMatchObject({
      level: "warn",
      errorKind: "internal",
      extra: { state: "unavailable", count: 0, errorClass: "Error" },
    });
    expect(JSON.stringify(fixture.events)).not.toContain("sk-private-secret");
    expect(JSON.stringify(fixture.events)).not.toContain("/private/issue");
  });
  it("omits the related issues line and reports zero count without a resolver", async () => {
    await execute(await fixture.service.proposePush());
    await execute(await fixture.service.proposePullRequest(relatedTitle));
    expect(fixture.createBody).toBe(expectedTemplateBody([]));
    expect(fixture.createBody).not.toContain("Related issues");
    expect(fixture.events.find((event) => event.op === "git.draft-template")).toMatchObject({
      extra: { relatedIssueCount: 0 },
    });
  });
  it.each([
    [[7, 7]],
    [[1]],
    [Array.from({ length: DRAFT_DELIVERY_RELATED_ISSUES_MAX + 1 }, (_, i) => i + 100)],
  ])(
    "refuses a resolver payload the template's related-issue guard rejects: %j",
    async (related) => {
      const service = new DraftDeliveryController({
        ...fixture.options,
        resolveRelatedIssues: (): Promise<readonly number[]> => Promise.resolve(related),
      });
      await execute(await service.proposePush(), service);
      expect(await service.proposePullRequest(relatedTitle)).toMatchObject({
        record: { phase: "recovery-required", reason: "payload-changed" },
      });
      expect(fixture.createCount).toBe(0);
    },
  );
});

// F57 (runs 19–28): the created pull request lists the checks the commit proof's evidence records.
describe("draft delivery checks (F57)", () => {
  const checksTitle = "feat: bounded change";
  it("lists the committed change's checks from the commit proof's evidence in the created body", async () => {
    await execute(await fixture.service.proposePush());
    const commit = fixture.snapshots.get(fixture.context.runId)?.verifiedCommitResult;
    const committed = commit?.committedTreeDigest;
    const head = commit?.headSha;
    if (committed === undefined || head === undefined)
      throw new Error("fixture receipt must carry the committed tree and head");
    fixture.evidence.set(
      "verification-1",
      JSON.stringify({
        checks: {
          records: [
            {
              startedAtMs: 1,
              stagedTreeDigest: committed,
              steps: [{ kind: "build", status: "passed", exitCode: 0, durationMs: 867 }],
            },
          ],
          omitted: 0,
        },
      }),
    );
    await execute(await fixture.service.proposePullRequest(checksTitle));
    expect(fixture.createBody).toContain("| build | passed | 0 | 867 ms | committed change |");
    expect(fixture.createBody).toContain(
      `Evidence for commit ${head.slice(0, 12)}: verification-1`,
    );
    expect(fixture.createBody.indexOf("## Checks")).toBeLessThan(
      fixture.createBody.indexOf(PR_DESCRIPTION_REGION_START),
    );
    expect(fixture.events.find((event) => event.op === "git.draft-checks")).toMatchObject({
      extra: { state: "listed", recordCount: 1, verificationEvidenceId: "verification-1" },
    });
    expect(fixture.events.find((event) => event.op === "git.draft-template")).toMatchObject({
      extra: { checksState: "listed", checkRowCount: 1 },
    });
  });
  it("says the checks could not be read when the proof's evidence is missing", async () => {
    await execute(await fixture.service.proposePush());
    await execute(await fixture.service.proposePullRequest(checksTitle));
    expect(fixture.createBody).toContain(
      "Keiko could not read its verification evidence for this commit",
    );
    expect(fixture.events.find((event) => event.op === "git.draft-checks")).toMatchObject({
      level: "warn",
      extra: { state: "unavailable", reason: "evidence-missing" },
    });
  });
});

// Owner review on PR #3452: the Checks section is composed when the pull request is created, and a
// later verified commit pushed to the same pull request (a CI repair) must not leave it describing
// the earlier commit.
describe("draft delivery checks after a later push (#3452)", () => {
  const title = "feat: bounded change";
  function authorized(): DraftDeliveryController {
    return new DraftDeliveryController({
      ...fixture.options,
      policyAllowsWithoutApproval: () => true,
    });
  }
  function evidenceFor(evidenceId: string): void {
    const committed = fixture.snapshots.get(fixture.context.runId)?.verifiedCommitResult
      ?.committedTreeDigest;
    if (committed === undefined) throw new Error("fixture receipt must carry the committed tree");
    fixture.evidence.set(
      evidenceId,
      JSON.stringify({
        checks: {
          records: [
            {
              startedAtMs: 1,
              stagedTreeDigest: committed,
              steps: [{ kind: "build", status: "passed", exitCode: 0, durationMs: 5 }],
            },
          ],
          omitted: 0,
        },
      }),
    );
  }
  async function created(service: DraftDeliveryController): Promise<void> {
    await execute(await service.proposePush(), service);
    await execute(await service.proposePullRequest(title), service);
  }
  function refreshLine(): (typeof fixture.events)[number] | undefined {
    return fixture.events.find(
      (event) => event.op === "git.draft-checks" && event.extra?.phase === "refresh",
    );
  }
  function outsideSection(body: string): string {
    const start = body.indexOf(CHECKS_SECTION_START);
    return `${body.slice(0, start)}${body.slice(body.indexOf(CHECKS_SECTION_END))}`;
  }

  it(
    "recomposes the section for the later commit and keeps every other byte",
    async () => {
      const service = authorized();
      evidenceFor("verification-1");
      await created(service);
      const before = fixture.prBody;
      const first = fixture.git(["rev-parse", "HEAD"]);
      const head = await fixture.recordLaterCommit();
      evidenceFor("verification-2");

      await execute(await service.proposePush(), service);

      expect(fixture.bodyUpdates).toHaveLength(1);
      expect(fixture.prBody).toContain(`Evidence for commit ${head.slice(0, 12)}: verification-2`);
      expect(fixture.prBody).not.toContain(`Evidence for commit ${first.slice(0, 12)}`);
      expect(outsideSection(fixture.prBody)).toBe(outsideSection(before));
      expect(refreshLine()).toMatchObject({
        extra: {
          state: "refreshed",
          prNumber: 17,
          headSha: head,
          checkRowCount: 1,
          authority: "policy-authorized",
        },
      });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it("does nothing for the first push, before a pull request exists", async () => {
    const service = authorized();
    await execute(await service.proposePush(), service);
    expect(refreshLine()).toBeUndefined();
    expect(fixture.bodyReads).toBe(0);
  });

  it("leaves the section as it was while delivery needs an operator's approval", async () => {
    await created(fixture.service);
    const before = fixture.prBody;
    await fixture.recordLaterCommit();

    await execute(await fixture.service.proposePush());

    expect(fixture.bodyUpdates).toEqual([]);
    expect(fixture.prBody).toBe(before);
    expect(refreshLine()).toMatchObject({
      extra: { state: "skipped", reason: "approval-required" },
    });
  });

  it("never overwrites a body that changed after it was read", async () => {
    const service = authorized();
    await created(service);
    await fixture.recordLaterCommit();
    evidenceFor("verification-2");
    fixture.beforeBodyRead = (read): void => {
      if (read === 2) fixture.prBody = `${fixture.prBody}\n\nA reviewer's note.`;
    };

    await execute(await service.proposePush(), service);

    expect(fixture.bodyUpdates).toEqual([]);
    expect(fixture.prBody).toContain("A reviewer's note.");
    expect(refreshLine()).toMatchObject({
      level: "warn",
      errorKind: "conflict",
      extra: { state: "failed", reason: "body-changed" },
    });
  });

  it("leaves a body without the section's frame alone", async () => {
    const service = authorized();
    await created(service);
    fixture.prBody = "Closes #1\n\n## Checks\n\nWritten by hand.";
    await fixture.recordLaterCommit();

    await execute(await service.proposePush(), service);

    expect(fixture.bodyUpdates).toEqual([]);
    expect(refreshLine()).toMatchObject({ extra: { state: "skipped", reason: "section-absent" } });
  });

  it.each<[string, (pr: GitPullRequestIdentity) => GitPullRequestIdentity]>([
    ["a closed pull request", (pr): GitPullRequestIdentity => ({ ...pr, state: "closed" })],
    [
      "another pull request number",
      (pr): GitPullRequestIdentity => ({ ...pr, number: pr.number + 1 }),
    ],
    [
      "another pull request node",
      (pr): GitPullRequestIdentity => ({ ...pr, externalId: `${pr.externalId}_other` }),
    ],
    ["another repository", (pr): GitPullRequestIdentity => ({ ...pr, repository: "someone/else" })],
    [
      "another head branch",
      (pr): GitPullRequestIdentity => ({ ...pr, headRef: `${pr.headRef}-other` }),
    ],
    [
      "another base branch",
      (pr): GitPullRequestIdentity => ({ ...pr, baseRef: `${pr.baseRef}-other` }),
    ],
    [
      "an earlier head commit",
      (pr): GitPullRequestIdentity => ({ ...pr, headSha: "0".repeat(40) }),
    ],
  ])("never writes the section into %s", async (_case, divergent) => {
    const service = authorized();
    await created(service);
    const before = fixture.prBody;
    await fixture.recordLaterCommit();
    evidenceFor("verification-2");
    fixture.liveIdentity = divergent;

    await execute(await service.proposePush(), service);

    expect(fixture.bodyUpdates).toEqual([]);
    expect(fixture.prBody).toBe(before);
    expect(refreshLine()).toMatchObject({
      extra: { state: "skipped", reason: "identity-mismatch" },
    });
  });

  it("never writes into a pull request that stopped being the delivery's own after the read", async () => {
    const service = authorized();
    await created(service);
    const before = fixture.prBody;
    await fixture.recordLaterCommit();
    evidenceFor("verification-2");
    fixture.beforeBodyRead = (read): void => {
      if (read === 2)
        fixture.liveIdentity = (pr): GitPullRequestIdentity => ({ ...pr, state: "closed" });
    };

    await execute(await service.proposePush(), service);

    expect(fixture.bodyReads).toBe(2);
    expect(fixture.bodyUpdates).toEqual([]);
    expect(fixture.prBody).toBe(before);
    expect(refreshLine()).toMatchObject({
      level: "warn",
      errorKind: "conflict",
      extra: { state: "failed", reason: "identity-changed" },
    });
  });

  it("matches the repository name without regard to case", async () => {
    const service = authorized();
    await created(service);
    await fixture.recordLaterCommit();
    evidenceFor("verification-2");
    fixture.liveIdentity = (pr): GitPullRequestIdentity => ({
      ...pr,
      repository: pr.repository.toUpperCase(),
    });

    await execute(await service.proposePush(), service);

    expect(fixture.bodyUpdates).toHaveLength(1);
    expect(refreshLine()).toMatchObject({ extra: { state: "refreshed" } });
  });

  it("keeps the push when the body cannot be read, and logs why", async () => {
    const service = authorized();
    await created(service);
    await fixture.recordLaterCommit();
    fixture.failBodyRead = true;

    const result = await execute(await service.proposePush(), service);

    expect(result).toMatchObject({ status: "recorded", record: { phase: "pushed" } });
    expect(fixture.bodyUpdates).toEqual([]);
    expect(refreshLine()).toMatchObject({
      level: "warn",
      errorKind: "internal",
      extra: { state: "failed", reason: "read-failed" },
    });
  });
});
