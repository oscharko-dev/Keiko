import {
  awaitPersistedCiReadinessShown,
  captureCiModes,
  ciActivityLogCursor,
  expectCiCardShows,
  writeCiJourneyReceipt,
  type CiReadinessDisplay,
} from "./support/coding-issue-ci-evidence.js";
import { createCiFixtureReader } from "./servers/coding-issue-ci-fixture.mjs";
import { expect, test, type Page } from "@playwright/test";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import {
  ciStateDir,
  ciModePath,
  ciProviderPath,
  writeCiMode,
  type CiFixtureMode,
  type CiProviderState,
} from "./support/coding-issue-ci.js";
import {
  startCiDraft,
  ciControl,
  ciSnapshot,
  commitCiCandidate,
  pushCiCandidate,
  stopCiRun,
} from "./support/coding-issue-ci-journey.js";
import { deliveryProviderState } from "./support/coding-issue-delivery.js";

test.describe.configure({ mode: "serial" });
const stateDir = ciStateDir();
const completedCases: string[] = [];
// Set once the journey observes its own "technical-ready" readiness (below) -- the exact state and
// head `CodingWorkbenchCiReadiness.tsx` renders and reports at that moment, so the receipt asserts
// against a value the journey itself already established rather than a guess.
let technicalReadyDisplay: CiReadinessDisplay | undefined;
test.afterEach(() => {
  if (test.info().status === "passed") completedCases.push(test.info().title);
});
test.afterAll(async () => {
  if (completedCases.length === 2 && technicalReadyDisplay !== undefined) {
    await writeCiJourneyReceipt(stateDir, completedCases, technicalReadyDisplay);
  }
});
function provider(dir = stateDir): CiProviderState {
  return JSON.parse(readFileSync(ciProviderPath(dir), "utf8")) as CiProviderState;
}
// The direct negative reads run against a private copy of the fixture state, so the live counter
// file keeps the e2e server as its only writer.
function privateFixtureCopy(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-ci-fixture-"));
  for (const path of [ciProviderPath, ciModePath, deliveryProviderState])
    copyFileSync(path(stateDir), path(dir));
  return dir;
}
function mode(value: CiFixtureMode): void {
  writeCiMode(stateDir, value);
}
async function observe(
  page: Page,
  expected: ReadinessSnapshot["state"],
): Promise<ReadinessSnapshot> {
  const prior = (await ciSnapshot(page)).ciReadiness;
  if (prior !== undefined)
    await expect.poll(() => Date.now() >= Date.parse(prior.observedAt) + 5_001).toBe(true);
  const result = await ciControl("observe-ci");
  expect(result).toHaveProperty("ci.status", "observed");
  if (result === undefined || !("ci" in result) || result.ci.status !== "observed")
    throw new Error("Expected actual CI observation");
  expect(result.ci.snapshot.state).toBe(expected);
  const current = await ciSnapshot(page);
  expect(current.ciReadiness).toEqual(result.ci.snapshot);
  expect(current.ciReadiness?.headSha).toBe(current.draftDelivery?.binding.headSha);
  expect(JSON.stringify(current)).not.toMatch(/required-build|advisory-analysis|rawLogs/u);
  return result.ci.snapshot;
}

test("#3388 @coding-issue-ci pending failure approved repair new head and technical readiness", async ({
  page,
}) => {
  await page.clock.install();
  mode("pending");
  await startCiDraft(page, 42);
  const initial = await observe(page, "pending");
  // #3388: keiko_ci_status's bounded optional forceFresh bypasses the normal poll-backoff window
  // (the `observe` helper above waits out that 5s window before its next call) -- this proves the
  // model-visible tool's one argument actually reaches CiObservationController.observe(forceFresh)
  // and takes effect, not merely that the wire request is well-formed.
  const forced = await ciControl("ci-force-fresh");
  expect(forced).toHaveProperty("ci.status", "observed");
  if (forced === undefined || !("ci" in forced) || forced.ci.status !== "observed")
    throw new Error("Expected a forced fresh CI observation");
  expect(forced.ci.snapshot.state).toBe("pending");
  await expect(page.getByText("CI checks pending", { exact: true })).toBeVisible();
  mode("failed");
  const failed = await observe(page, "failed");
  expect(failed.requiredChecks.failed).toBe(1);
  expect(failed).toHaveProperty("failureSignatureDigest");
  await expect(page.getByText("CI checks failed", { exact: true })).toBeVisible();
  expect(await ciControl("ci-repair")).toHaveProperty("status", "completed");
  await commitCiCandidate(page);
  await pushCiCandidate(page);
  expect(await ciControl("reconcile")).toHaveProperty(
    "draftDelivery.record.phase",
    "draft-created",
  );
  expect((await ciSnapshot(page)).draftDelivery?.binding.headSha).not.toBe(initial.headSha);
  mode("ready");
  const logCursor = ciActivityLogCursor(stateDir);
  const ready = await observe(page, "technical-ready");
  expect(ready.requiredChecks).toMatchObject({ total: 1, passed: 1, failed: 0 });
  expect(ready.advisoryChecks.failed).toBe(1);
  expect(ready.humanReview).toMatchObject({ requiredCount: 1, approvedCount: 0 });
  await expect(page.getByText("Technical checks ready", { exact: true })).toBeVisible();
  const { runId } = await ciSnapshot(page);
  if (runId === undefined) throw new Error("Expected the subject run in the runtime snapshot");
  const display: CiReadinessDisplay = {
    state: "technical-ready",
    runId,
    headSha: ready.headSha,
    logCursor,
  };
  await expectCiCardShows(page, display);
  await awaitPersistedCiReadinessShown(page, stateDir, display);
  // A reload can also bring back the journey outcome card, which names the same state.
  await expectCiCardShows(page, display);
  const ci = page.getByRole("region", { name: "CI readiness", exact: true });
  technicalReadyDisplay = display;
  await expect(ci).toContainText("Draft pull request");
  await expect(ci.getByRole("button")).toHaveCount(0);
  await captureCiModes(page);
  await page.clock.fastForward(60_001);
  await expect(ci.getByText("CI observation is stale", { exact: true })).toBeVisible();
  await stopCiRun(page);
  await page.reload();
  await expect(ci.getByText("CI observation is stale", { exact: true })).toBeVisible();
});

test("#3388 @coding-issue-ci incomplete visibility and wrong PR or head never become ready", async ({
  page,
}) => {
  mode("visibility-unknown");
  await startCiDraft(page, 43);
  const unknown = await observe(page, "unknown");
  expect(unknown.complete).toBe(false);
  const unknownStatus = page.getByText("CI readiness unknown", { exact: true });
  await expect(page.getByTestId("cwb-ci-state").and(unknownStatus)).toBeVisible();
  await expect(page.getByTestId("cwb-journey-ci").and(unknownStatus)).toBeVisible();
  for (const rejected of ["wrong-pr", "wrong-head"] as const) {
    mode(rejected);
    const changed = await observe(page, "pending");
    expect(changed.reason).toBe("revision-changed");
    await expect(page.getByText("Technical checks ready", { exact: true })).toHaveCount(0);
  }
  const before = provider().reads;
  const snapshot = await ciSnapshot(page);
  const pr = snapshot.draftDelivery?.pullRequest;
  if (pr === undefined) throw new Error("Expected confirmed fixture PR");
  const target = {
    ownerAndRepo: pr.repository,
    prExternalId: String(pr.number),
    baseBranchName: pr.baseRef,
    headSha: pr.headSha,
  };
  const privateDir = privateFixtureCopy();
  try {
    const copied = provider(privateDir);
    for (const mismatch of [
      { ownerAndRepo: "fixture/foreign" },
      { prExternalId: "999" },
      { headSha: "f".repeat(40) },
    ])
      await expect(
        createCiFixtureReader(privateDir).readFacts({ ...target, ...mismatch }),
      ).rejects.toThrow("ci-fixture-target-denied");
    expect(provider(privateDir)).toEqual({
      reads: copied.reads,
      rejectedTargets: copied.rejectedTargets + 3,
    });
  } finally {
    rmSync(privateDir, { recursive: true, force: true });
  }
  // #3388: forceFresh is now a recognized (not rejected) field -- only the two genuinely
  // malformed target overrides stay in this negative list; see the "pending failure approved
  // repair" case above for the positive forceFresh proof.
  for (const operation of ["ci-invalid-pr", "ci-invalid-head"] as const)
    expect(await ciControl(operation)).toHaveProperty("status", "invalid");
  expect(provider().reads).toBe(before);
  await stopCiRun(page);
});
