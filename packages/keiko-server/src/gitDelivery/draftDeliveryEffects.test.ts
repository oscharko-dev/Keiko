import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingRuntimeDeliveryResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import { DraftDeliveryController } from "./draftDeliveryService.js";
import { DraftDeliveryFixture } from "./draftDeliveryServiceTestSupport.js";
import type { DraftDeliveryRunContext } from "./draftDeliveryTypes.js";

const GIT_FIXTURE_TIMEOUT_MS = 30_000;

let fixture: DraftDeliveryFixture;
beforeEach(async () => {
  // Real GitHub Actions context must not be scrubbed out of Git's tracking headers.
  vi.stubEnv("GITHUB_REF_TYPE", "branch");
  fixture = new DraftDeliveryFixture();
  await fixture.recordVerifiedCommit();
});
afterEach(() => {
  fixture.close();
  vi.unstubAllEnvs();
});
function proposalId(value: CodingRuntimeDeliveryResult): string {
  expect(value.status, JSON.stringify(fixture.events)).toBe("recorded");
  if (value.status !== "recorded") throw new Error("missing record");
  return value.record.proposalId;
}
async function execute(
  value: CodingRuntimeDeliveryResult,
  service = fixture.service,
): Promise<CodingRuntimeDeliveryResult> {
  const id = proposalId(value);
  expect(service.issueApproval(id)).toBeDefined();
  const lease = service.consumeApproval(id);
  expect(lease).toBeDefined();
  if (lease === undefined) throw new Error("missing lease");
  return service.executeApproved(id, lease, { check: () => true });
}
// Configures the pushed-to branch's upstream tracking ref one commit AHEAD of local HEAD, purely
// through local git plumbing (no network) — the same local state `git status --porcelain=v2
// --branch` reports for a real behind-upstream branch.
function makeLocalBranchBehindUpstream(): void {
  const headRef = fixture.context.headRef;
  const localHead = fixture.git(["rev-parse", "HEAD"]);
  fixture.git(["checkout", "-qb", "advance-scratch"]);
  fixture.git(["commit", "-q", "--allow-empty", "-m", "advance-remote"]);
  const advanced = fixture.git(["rev-parse", "HEAD"]);
  fixture.git(["checkout", "-q", headRef]);
  fixture.git(["branch", "-qD", "advance-scratch"]);
  fixture.git(["update-ref", `refs/remotes/origin/${headRef}`, advanced]);
  fixture.git(["branch", `--set-upstream-to=origin/${headRef}`, headRef]);
  expect(fixture.git(["rev-parse", "HEAD"])).toBe(localHead);
  expect(fixture.git(["rev-parse", "@{upstream}"])).toBe(advanced);
}

describe("push effect preflight snapshot", () => {
  it("refuses a behind-upstream push with a non-fast-forward preflight finding instead of publishing", async () => {
    makeLocalBranchBehindUpstream();
    const proposal = await fixture.service.proposePush();
    const result = await execute(proposal);
    expect(result, JSON.stringify(fixture.events)).toMatchObject({
      status: "recorded",
      record: { phase: "recovery-required", reason: "preflight-failed" },
    });
    // The push adapter must never be reached once preflight blocks the attempt.
    expect(fixture.pushCount).toBe(0);
    const diagnostic = fixture.events.find(
      (event) => event.op === "git.delivery.mutation.completed",
    );
    expect(diagnostic?.correlationId).toBe("draft-delivery-test");
    expect(diagnostic?.extra).toMatchObject({
      actionKind: "push",
      status: "blocked",
      preflightBlockingCount: 1,
    });
  });
  it("still allows a clean push once the local branch is not behind its upstream", async () => {
    const proposal = await fixture.service.proposePush();
    const result = await execute(proposal);
    expect(result, JSON.stringify(fixture.events)).toMatchObject({
      status: "recorded",
      record: { phase: "pushed" },
    });
    expect(fixture.pushCount).toBe(1);
  });
});

// Runs `change` while the effect re-reads its target for the `read`-th time after the approval.
function duringExecutionRead(read: number, change: () => void): void {
  let reads = 0;
  fixture.asyncBeforeTarget = (): Promise<void> => {
    reads += 1;
    if (reads === read) change();
    return Promise.resolve();
  };
}

describe("a change between the approval and the remote effect", () => {
  it.each([
    ["the checkout", "remote-drift"],
    ["the approval's lifetime", "approval-invalid"],
    ["the authority", "authority-denied"],
  ] as const)(
    "names %s as the cause: %s",
    async (changed, reason) => {
      let context = fixture.context;
      const service = new DraftDeliveryController({
        ...fixture.options,
        context: (): DraftDeliveryRunContext => context,
      });
      const proposal = await service.proposePush();
      duringExecutionRead(1, () => {
        if (changed === "the checkout") context = { ...context, headRef: "feature/other" };
        else if (changed === "the authority") fixture.live = false;
        else fixture.now += 24 * 60 * 60 * 1000;
      });
      expect(await execute(proposal, service), JSON.stringify(fixture.events)).toMatchObject({
        record: { reason },
      });
      expect(fixture.pushCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it.each([
    ["the checkout", "remote-drift"],
    ["the approval's lifetime", "approval-invalid"],
    ["the authority", undefined],
  ] as const)(
    "tells the target check that %s holds it back: %s",
    async (changed, heldBack) => {
      let context = fixture.context;
      const seen: (string | undefined)[] = [];
      const { resolveTarget } = fixture.options;
      const service = new DraftDeliveryController({
        ...fixture.options,
        context: (): DraftDeliveryRunContext => context,
        resolveTarget: async (target): ReturnType<typeof resolveTarget> => {
          const resolved = await resolveTarget(target);
          if (target.heldBackBy !== undefined) seen.push(target.heldBackBy());
          return resolved;
        },
      });
      const proposal = await service.proposePush();
      duringExecutionRead(1, () => {
        if (changed === "the checkout") context = { ...context, headRef: "feature/other" };
        else if (changed === "the authority") fixture.live = false;
        else fixture.now += 24 * 60 * 60 * 1000;
      });
      await execute(proposal, service);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.at(-1)).toBe(heldBack);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "never pushes when the target drifts at the check inside the push",
    async () => {
      const proposal = await fixture.service.proposePush();
      const drifted = vi.fn(() => {
        fixture.targetReason = "remote-drift";
      });
      duringExecutionRead(2, drifted);
      expect(await execute(proposal)).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      expect(drifted).toHaveBeenCalledOnce();
      expect(fixture.pushCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "never creates a pull request when the target drifts at the check inside the create",
    async () => {
      await execute(await fixture.service.proposePush());
      const proposal = await fixture.service.proposePullRequest("feat: bounded change");
      const drifted = vi.fn(() => {
        fixture.targetReason = "remote-drift";
      });
      duringExecutionRead(2, drifted);
      expect(await execute(proposal)).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      expect(drifted).toHaveBeenCalledOnce();
      expect(fixture.createCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it.each(["approval-invalid", "authority-denied"] as const)(
    "keeps the first error as evidence alongside %s",
    async (reason) => {
      const proposal = await fixture.service.proposePush();
      duringExecutionRead(1, () => {
        if (reason === "authority-denied") fixture.live = false;
        else fixture.now += 24 * 60 * 60 * 1000;
        throw new TypeError("target read failed");
      });
      expect(await execute(proposal)).toMatchObject({ record: { reason } });
      const chains = fixture.events.map((event) => JSON.stringify(event.extra?.causeChain ?? ""));
      expect(chains.some((chain) => chain.includes("TypeError"))).toBe(true);
      expect(fixture.pushCount).toBe(0);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});
