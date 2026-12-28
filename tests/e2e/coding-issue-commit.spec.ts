import {
  expectUnpairedApprovalReview,
  openCodingIssueWorkbench,
  selectCodingIssueMode,
} from "./support/coding-issue-browser.js";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readActivityLogText } from "../../scripts/lib/activity-log-files.mjs";
import {
  captureCommitModes,
  writeCommitJourneyReceipt,
} from "./support/coding-issue-commit-evidence.js";
import { execFileSync } from "node:child_process";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeSnapshot,
  VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts";
import {
  COMMIT_LAUNCHER_SECRET,
  COMMIT_MESSAGE,
  COMMIT_TARGET,
  commitControlPath,
  commitObservationPath,
  commitRepository,
  commitStateDir,
  type CommitFixtureOperation,
} from "./support/coding-issue-commit.js";
import type { CommitCheckOperation } from "./support/coding-issue-commit-checks.js";
// ADR-0124 D6: a declined step answers with this exact result; imported from the server source
// rather than restated (AGENTS.md #7).
import { humanDecisionToolResult } from "../../packages/keiko-server/src/coding-runtime/codingToolFacade.js";
import { gitFixtureEnv } from "../support/git-fixture-env.js";

const stateDir = commitStateDir();
const repository = commitRepository(stateDir);
const WINDOW_ID = "verified-commit-proof";
const SURFACE = 'section[aria-label="Coding Workbench"][data-state]';
const CSRF = { "X-Keiko-CSRF": "1" };
// These journeys deliberately share one real server and its single active runtime.
// Stop on a failure so its still-active run cannot contaminate later scenarios.
test.describe.configure({ mode: "serial" });
const completedCases: string[] = [];
test.afterAll(() => {
  if (completedCases.length === 6) writeCommitJourneyReceipt(stateDir, completedCases);
});
interface Observation {
  readonly phase: string;
  readonly runId?: string;
  readonly lastControl: number;
  readonly completedControls: readonly number[];
  readonly failedControls: readonly number[];
  readonly controlResults: Readonly<Record<string, Observation["result"]>>;
  readonly result?: { readonly status: string; readonly verifiedCommit?: VerifiedCommitResult };
  readonly rawContentRecorded: boolean;
}
function observe(): Observation {
  return JSON.parse(readFileSync(commitObservationPath(stateDir), "utf8")) as Observation;
}
async function control(
  operation: CommitFixtureOperation | CommitCheckOperation,
  proposalId?: string,
): Promise<Observation> {
  return waitControl(await startControl(operation, proposalId));
}
async function startControl(
  operation: CommitFixtureOperation | CommitCheckOperation,
  proposalId?: string,
): Promise<number> {
  const id = observe().lastControl + 1;
  const path = commitControlPath(stateDir);
  writeFileSync(
    `${path}.next`,
    JSON.stringify({ id, operation, ...(proposalId === undefined ? {} : { proposalId }) }),
  );
  renameSync(`${path}.next`, path);
  await expect.poll(() => observe().lastControl).toBe(id);
  return id;
}
async function waitControl(id: number): Promise<Observation> {
  await expect
    .poll(() => {
      const current = observe();
      if (current.failedControls.includes(id)) return "failed";
      return current.completedControls.includes(id) ? "completed" : "pending";
    })
    .toBe("completed");
  const current = observe();
  const result = current.controlResults[String(id)];
  return { ...current, ...(result === undefined ? {} : { result }) };
}
async function snapshot(page: Page): Promise<CodingWorkbenchRuntimeSnapshot> {
  const response = await page.request.get("/api/coding-workbench/runtime/status", {
    // An idle keep-alive socket can close (Node keepAliveTimeout) as it is reused; the read is
    // idempotent, so retry the reset instead of failing the journey on a transport race.
    maxRetries: 2,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
}
async function startPendingCommit(page: Page): Promise<{
  readonly controlId: number;
  readonly proposalId: string;
}> {
  const controlId = await startControl("propose");
  await expect
    .poll(async () => (await snapshot(page)).pendingPermission?.actionKind)
    .toBe("commit");
  const proposalId = (await snapshot(page)).pendingPermission?.requestId;
  if (proposalId === undefined) throw new Error("Expected canonical pending commit proposal");
  return { controlId, proposalId };
}
async function readyCommitProposal(
  page: Page,
  mode: CodingWorkbenchMode,
  beforeApproval?: () => Promise<void>,
): Promise<{ readonly proposed: Observation; readonly proposalId: string }> {
  if (mode === "autonomous-delivery") {
    const proposed = await control("propose");
    const proposalId = proposed.result?.verifiedCommit?.proposalId;
    if (proposalId === undefined) throw new Error("Expected ready commit proposal");
    expect(proposed.result).toHaveProperty("approvalDisposition", "ready");
    expect((await snapshot(page)).pendingPermission).toBeUndefined();
    await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
    return { proposed, proposalId };
  }
  const pending = await startPendingCommit(page);
  expect((await control("execute", pending.proposalId)).result?.status).toBe("denied");
  const message = page.getByRole("region", { name: "Reviewed commit message" });
  await expect(message.locator("pre")).toHaveText(COMMIT_MESSAGE, { useInnerText: false });
  await expect(message.locator("script")).toHaveCount(0);
  await beforeApproval?.();
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
  const proposed = await waitControl(pending.controlId);
  expect(proposed.result).toHaveProperty("approvalDisposition", "ready");
  return { proposed, proposalId: pending.proposalId };
}
function git(root: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    env: gitFixtureEnv(),
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
}

function activityLogLines(): readonly Record<string, unknown>[] {
  return readActivityLogText(join(stateDir, "bff-state", "state", "logs"))
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * ADR-0124 D6 (owner decision, 2026-09-26): a file edit raises no governed ask in ANY mode any
 * more, so `approvedKinds` below can never observe `"file-edit"` -- the edit's one human approval
 * is now the change review the mode policy requires before anything is written
 * (governed-assist/supervised-coding review every edit; autonomous-delivery applies without one),
 * never the retired pre-write ask. "Closing the review card is routine and reports nothing from the
 * browser; the server line above is the review's evidence" (ADR-0124 D6): this reads that server
 * line -- `coding-runtime.editor-mutation.settled` (codingToolReadEditPorts.ts's `completedEdit`) --
 * to relocate what the retired ask used to prove: an edit was actually gated through the mutation
 * lease and applied, under this run's own correlation, never silently bypassed.
 */
function editorMutationsSettledFor(runId: string): readonly Record<string, unknown>[] {
  return activityLogLines().filter(
    (line) => line.op === "coding-runtime.editor-mutation.settled" && line.correlationId === runId,
  );
}

/**
 * ADR-0124 D6 (owner decision, 2026-09-26): "a human's 'no' rejects one step, not the run" -- a
 * denial no longer settles the run `failed`/`revoked` (codingRuntimeOrchestrator.ts's
 * `decideApproval` transitions unconditionally to `running` once a decision settles, whichever way
 * it went). The decision itself is what the activity log records instead
 * (`coding-runtime.approval.decided`, `recordRuntimeApprovalDecided`), keyed by the exact approval
 * `requestId` (the same value the pending permission's own `requestId` carries) so this is tied to
 * the specific denied proposal, never any other decision on the run.
 */
function approvalDecisionsFor(
  requestId: string,
  decision: "approved" | "denied",
): readonly Record<string, unknown>[] {
  return activityLogLines().filter(
    (line) =>
      line.op === "coding-runtime.approval.decided" &&
      line.requestId === requestId &&
      line.decision === decision,
  );
}
async function openWorkbench(page: Page): Promise<void> {
  await openCodingIssueWorkbench(page, {
    repository,
    windowId: WINDOW_ID,
    launcherSecret: COMMIT_LAUNCHER_SECRET,
  });
}

async function provision(page: Page, taskId: string): Promise<string> {
  const response = await page.request.post("/api/task-workspaces", {
    headers: CSRF,
    data: {
      root: repository,
      taskId,
      baseBranch: "main",
      requestedBy: "commit-browser-fixture",
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { instance } = (await response.json()) as {
    readonly instance: { readonly workspaceId: string; readonly managedWorktreePath: string };
  };
  const repaired = await page.request.post("/api/task-workspaces/reconciliation", {
    headers: CSRF,
    data: { requestedBy: "commit-browser-fixture" },
  });
  expect(repaired.ok()).toBe(true);
  const activated = await page.request.post("/api/task-workspaces/active", {
    headers: CSRF,
    data: {
      workspaceId: instance.workspaceId,
      requestedBy: "commit-browser-fixture",
      acquireLock: false,
    },
  });
  expect(activated.ok(), await activated.text()).toBe(true);
  await page.reload();
  return instance.managedWorktreePath;
}

async function startVerified(
  page: Page,
  mode: CodingWorkbenchMode,
  scenario: string,
): Promise<string> {
  const approvedKinds = new Set<string>();
  const root = await provision(page, `commit-${mode}-${scenario}`);
  await selectCodingIssueMode(page, mode);
  await page
    .getByLabel("Task instructions")
    .fill("Update the source constant, verify it and review its commit.");
  await expect(page.getByRole("button", { name: "Start coding run", exact: true })).toBeEnabled();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/coding-workbench/runtime/runs"),
  );
  await page.getByRole("button", { name: "Start coding run", exact: true }).click();
  const startResponse = await started;
  expect(startResponse.ok(), await startResponse.text()).toBe(true);
  await expect
    .poll(
      async () => {
        const current = await snapshot(page);
        if (
          current.pendingPermission !== undefined &&
          current.pendingPermission.actionKind !== "commit"
        ) {
          const approve = page.getByRole("button", { name: "Allow once", exact: true });
          await expect(approve).toBeEnabled();
          await approve.click();
          approvedKinds.add(current.pendingPermission.actionKind ?? "missing");
        }
        return observe().phase;
      },
      { timeout: 90_000 },
    )
    .toBe("verified-turn-ready");
  const current = await snapshot(page);
  expect(current.effectiveMode).toBe(mode);
  expect([...approvedKinds].sort()).toEqual(
    mode === "governed-assist" ? ["git-stage", "verification-command"] : [],
  );
  if (current.runId === undefined) throw new Error("Expected an active run id");
  const settled = editorMutationsSettledFor(current.runId);
  expect(settled.length).toBeGreaterThan(0);
  expect(settled.every((line) => line.state === "succeeded" && line.actionKind === "edit")).toBe(
    true,
  );
  expect(git(root, ["diff", "--cached", "--name-only"])).toBe(COMMIT_TARGET);
  return root;
}

async function stopRun(page: Page, runId: string | undefined): Promise<void> {
  const stopped = await page.request.post(
    `/api/coding-workbench/runtime/runs/${runId ?? ""}/stop`,
    { headers: CSRF, data: { requestId: runId } },
  );
  expect(stopped.ok(), await stopped.text()).toBe(true);
}

async function runSnapshot(page: Page, runId: string): Promise<CodingWorkbenchRuntimeSnapshot> {
  const response = await page.request.get(`/api/coding-workbench/runtime/runs/${runId}`, {
    // An idle keep-alive socket can close (Node keepAliveTimeout) as it is reused; the read is
    // idempotent, so retry the reset instead of failing the journey on a transport race.
    maxRetries: 2,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
}

// A Full access run whose commit the journey refused must settle by itself, without an operator
// stop, as `failed` with `delivery-not-evidenced` (ADR-0137): it never reports a success it did not
// deliver. Only when that assertion did not hold does teardown cancel a run that is still live, so
// the cleanup can never satisfy the behaviour the journey proves nor replace its failure.
async function finishUndelivered(page: Page): Promise<void> {
  const { runId } = await snapshot(page);
  if (runId === undefined) throw new Error("Expected the journey's run id");
  await control("finish");
  try {
    await expect
      .poll(async () => {
        const current = await runSnapshot(page, runId);
        return `${current.state}:${current.failureCode ?? "none"}`;
      })
      .toBe("failed:delivery-not-evidenced");
  } catch (primary) {
    await stopIfLive(page, runId).catch((cleanup: unknown) => {
      // The settlement failure stays the reported cause; the cleanup failure is added context.
      throw new AggregateError(
        [primary, cleanup],
        `${errorMessage(primary)} (cleanup also failed: ${errorMessage(cleanup)})`,
        { cause: primary },
      );
    });
    throw primary;
  }
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
async function stopIfLive(page: Page, runId: string): Promise<void> {
  const current = await runSnapshot(page, runId);
  if (!/^(?:succeeded|failed|cancelled)$/u.test(current.state)) await stopRun(page, runId);
}

async function finish(page: Page, expected: "succeeded" | "revoked" = "succeeded"): Promise<void> {
  await control("finish");
  const current = await snapshot(page);
  if (expected === "revoked") {
    expect(current).toMatchObject({ state: "failed", failureCode: "revoked" });
    return;
  }
  // Same terminal cleanup as the existing functional harness: a scripted child can settle its
  // stop before the operator request lands. Neither outcome establishes live-model qualification.
  if (current.state !== "succeeded") await stopRun(page, current.runId);
  await expect.poll(async () => (await snapshot(page)).state).toMatch(/^(?:succeeded|cancelled)$/u);
}

for (const mode of ["autonomous-delivery", "supervised-coding", "governed-assist"] as const) {
  test(`#3386 @coding-issue-commit actual reviewed commit in ${mode}`, async ({
    page,
    request,
  }) => {
    await openWorkbench(page);
    const root = await startVerified(page, mode, "success");
    const before = git(root, ["rev-parse", "HEAD"]);
    const { proposed, proposalId } = await readyCommitProposal(
      page,
      mode,
      mode === "supervised-coding"
        ? async (): Promise<void> => {
            await captureCommitModes(page, WINDOW_ID, SURFACE);
          }
        : undefined,
    );
    expect(proposed.result?.verifiedCommit?.status).toBe("approval-required");
    await expectUnpairedApprovalReview(request, proposed.runId);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(before);
    const executed = await control("execute", proposalId);
    expect(executed.result?.verifiedCommit?.status).toBe("succeeded");
    expect(git(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("1");
    expect(git(root, ["show", "-s", "--format=%B", "HEAD"])).toBe(COMMIT_MESSAGE);
    await page.reload();
    await expect(page.getByRole("region", { name: "Commit result" })).toContainText(
      "Commit created",
    );
    await expect(page.getByRole("region", { name: "Reviewed commit message" })).toHaveCount(0);
    expect((await snapshot(page)).verifiedCommitResult).toEqual(executed.result?.verifiedCommit);
    const replay = await control("execute", proposalId);
    expect(replay.result?.status).toBe(mode === "autonomous-delivery" ? "failed" : "denied");
    expect(git(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("1");
    await finish(page);
    completedCases.push(`approved-exactly-once-and-reloaded-${mode}`);
  });
}

test("#3386 @coding-issue-commit dirty worktree cannot become an approvable proposal", async ({
  page,
}) => {
  await openWorkbench(page);
  const root = await startVerified(page, "autonomous-delivery", "dirty");
  const before = git(root, ["rev-parse", "HEAD"]);
  // Full access may leave untracked files outside the verified staged candidate (#3907).
  // Change that candidate's working copy instead, so this is real verification drift in Full.
  writeFileSync(join(root, COMMIT_TARGET), "export const value = 'UNVERIFIED_COMMIT_3386';\n");
  expect(git(root, ["diff", "--name-only"])).toBe(COMMIT_TARGET);
  const proposed = await control("propose");
  // #4573 split the proof-drift reason: a candidate that moved after its verification is
  // "candidate-drift"; "verification-stale" is kept for a moved run context or an expired proof.
  expect(proposed.result?.verifiedCommit).toMatchObject({
    status: "drift",
    reason: "candidate-drift",
  });
  await page.reload();
  await expect(page.getByRole("region", { name: "Commit result" })).toContainText(
    "Commit proposal changed",
  );
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
  expect(git(root, ["rev-parse", "HEAD"])).toBe(before);
  await finishUndelivered(page);
  completedCases.push("dirty-worktree-refused");
});

test("#3386 @coding-issue-commit staged drift after review cannot execute", async ({ page }) => {
  await openWorkbench(page);
  const root = await startVerified(page, "autonomous-delivery", "drift");
  const before = git(root, ["rev-parse", "HEAD"]);
  const proposed = await control("propose");
  expect(proposed.result?.verifiedCommit?.status).toBe("approval-required");
  expect(proposed.result).toHaveProperty("approvalDisposition", "ready");
  const proposalId = proposed.result?.verifiedCommit?.proposalId;
  if (proposalId === undefined) throw new Error("Expected ready commit proposal");
  expect((await snapshot(page)).pendingPermission).toBeUndefined();
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
  writeFileSync(join(root, COMMIT_TARGET), "export const value = 'DRIFTED_COMMIT_3386';\n");
  git(root, ["add", "--", COMMIT_TARGET]);
  const executed = await control("execute", proposalId);
  expect(executed.result?.verifiedCommit).toMatchObject({
    status: "drift",
    reason: "candidate-drift",
  });
  expect(git(root, ["rev-parse", "HEAD"])).toBe(before);
  await page.reload();
  await expect(page.getByRole("region", { name: "Commit result" })).toContainText(
    "Commit proposal changed",
  );
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
  await finishUndelivered(page);
  completedCases.push("staged-drift-refused");
});

test("#3386 @coding-issue-commit actual UI denial rejects only that step", async ({ page }) => {
  await openWorkbench(page);
  const root = await startVerified(page, "governed-assist", "denied");
  const before = git(root, ["rev-parse", "HEAD"]);
  const pending = await startPendingCommit(page);
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  // ADR-0124 D6 (owner decision, 2026-09-26): "a human's 'no' rejects one step, not the run" -- the
  // run returns to `running`, never `failed`/`revoked`.
  await expect(page.locator(SURFACE)).toHaveAttribute("data-state", "running");
  // The waiting call ends with the human's verdict, not the `cancelled` of an expired ask.
  expect((await waitControl(pending.controlId)).result).toEqual(humanDecisionToolResult("denied"));
  expect((await control("execute", pending.proposalId)).result?.status).toBe("denied");
  expect(git(root, ["rev-parse", "HEAD"])).toBe(before);
  await expect(page.getByRole("region", { name: "Reviewed commit message" })).toHaveCount(0);
  expect(approvalDecisionsFor(pending.proposalId, "denied").length).toBeGreaterThan(0);
  await finish(page);
  completedCases.push("explicit-ui-denial-rejects-step-only");
});

// The tests were red before the change and nobody fixed them. Another check passing afterwards is
// no proof of the change: the window names the red check, and the same check turning green lifts it.
test("#3386 @coding-issue-commit a red check holds the commit until it passes", async ({
  page,
}) => {
  await openWorkbench(page);
  const root = await startVerified(page, "supervised-coding", "red-tests");
  const before = git(root, ["rev-parse", "HEAD"]);
  expect((await control("verify-tests")).result?.status).toBe("failed");
  await control("verify-typecheck");
  const refused = await control("propose");
  expect(refused.result?.verifiedCommit).toMatchObject({
    status: "verification-failed",
    reason: "earlier-check-failed",
    failedChecks: ["test"],
  });
  await page.reload();
  const card = page.getByRole("region", { name: "Commit result" });
  await expect(card.getByTestId("cwb-commit-red-check")).toContainText("Tests");
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await card.screenshot({ path: join(stateDir, `red-check-refusal-${theme}.png`) });
  }
  expect(git(root, ["rev-parse", "HEAD"])).toBe(before);
  expect((await control("verify-tests")).result?.status).toBe("completed");
  const { proposalId } = await readyCommitProposal(page, "supervised-coding");
  const executed = await control("execute", proposalId);
  expect(executed.result?.verifiedCommit?.status).toBe("succeeded");
  expect(git(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("1");
  await finish(page);
});
