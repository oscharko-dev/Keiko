import { expect, type Page } from "@playwright/test";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import type { CodingToolResult } from "../../../packages/keiko-server/src/coding-runtime/codingToolIpc.js";
import { openCodingIssueWorkbench, selectCodingIssueMode } from "./coding-issue-browser.js";
import {
  issueResolutionTaskInstructions,
  startStructuredDeliveryRun,
} from "./coding-issue-journey-live.js";
import {
  DELIVERY_LAUNCHER_SECRET,
  deliveryRepository,
  type DeliveryFixtureOperation,
} from "./coding-issue-delivery.js";
import {
  commitControlPath,
  commitObservationPath,
  type CommitFixtureOperation,
} from "./coding-issue-commit.js";
import { ciStateDir, type CiFixtureOperation } from "./coding-issue-ci.js";
import {
  commitDeliveryCandidate,
  createDeliveryPullRequest,
  pushDeliveryCandidate,
  type DeliveryStepPort,
} from "./coding-issue-delivery-steps.js";

export const CI_WINDOW_ID = "ci-readiness-proof";
const stateDir = ciStateDir();
const repository = deliveryRepository(stateDir);
export interface CiJourneyObservation {
  readonly phase: string;
  readonly lastControl: number;
  readonly completedControls: readonly number[];
  readonly failedControls: readonly number[];
  readonly controlResults: Readonly<Record<string, CodingToolResult | undefined>>;
  readonly result?: CodingToolResult;
}
export function ciObservation(): CiJourneyObservation {
  return JSON.parse(readFileSync(commitObservationPath(stateDir), "utf8")) as CiJourneyObservation;
}
export async function ciControl(
  operation: CommitFixtureOperation | DeliveryFixtureOperation | CiFixtureOperation,
  proposalId?: string,
): Promise<CodingToolResult | undefined> {
  const id = ciObservation().lastControl + 1;
  const path = commitControlPath(stateDir);
  writeFileSync(
    `${path}.next`,
    JSON.stringify({ id, operation, ...(proposalId === undefined ? {} : { proposalId }) }),
  );
  renameSync(`${path}.next`, path);
  await expect
    .poll(
      () => {
        const current = ciObservation();
        if (current.failedControls.includes(id)) return "failed";
        return current.completedControls.includes(id) ? "completed" : "pending";
      },
      { timeout: 60_000 },
    )
    .toBe("completed");
  return ciObservation().controlResults[String(id)];
}
export async function ciSnapshot(page: Page): Promise<CodingWorkbenchRuntimeSnapshot> {
  const response = await page.request.get("/api/coding-workbench/runtime/status", {
    // An idle keep-alive socket can close (Node keepAliveTimeout) as it is reused; the read is
    // idempotent, so retry the reset instead of failing the journey on a transport race.
    maxRetries: 2,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
}
/**
 * PR #3625 retired the setup card's own "Issue URL or #number" field and its "Preview issue" /
 * "Use this issue" / "Bind workspace" controls: binding a workspace is now unrelated to resolving
 * any issue (coding-issue-journey-live.ts's `previewAndBindIssue` comment). This provisions the
 * plain repository/branch task workspace directly through the same real API
 * `coding-issue-commit.spec.ts`'s own `provision` and `coding-issue-delivery.spec.ts`'s
 * `provisionDeliveryWorkspace` already rely on for a fresh workspace per draft, rather than
 * reimplementing the "Code setup" combobox flow a third time. The GitHub issue-reader grant this
 * fixture's repository needs is settled directly too (`startStructuredDeliveryRun`,
 * coding-issue-journey-live.ts, #3625 review) -- this lane starts its run through the structured
 * runtime start API rather than the Workbench prompt, so there is no "Enable GitHub issue access"
 * refusal-triggered retry control to settle it through.
 */
async function provisionCiWorkspace(page: Page, taskId: string): Promise<void> {
  const clear = await page.request.delete("/api/task-workspaces/active", {
    headers: { "X-Keiko-CSRF": "1" },
    data: {},
  });
  expect(clear.ok()).toBe(true);
  const response = await page.request.post("/api/task-workspaces", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { root: repository, taskId, baseBranch: "main", requestedBy: "ci-browser-fixture" },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { instance } = (await response.json()) as {
    readonly instance: { readonly workspaceId: string };
  };
  const repaired = await page.request.post("/api/task-workspaces/reconciliation", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { requestedBy: "ci-browser-fixture" },
  });
  expect(repaired.ok()).toBe(true);
  const activated = await page.request.post("/api/task-workspaces/active", {
    headers: { "X-Keiko-CSRF": "1" },
    data: {
      workspaceId: instance.workspaceId,
      requestedBy: "ci-browser-fixture",
      acquireLock: false,
    },
  });
  expect(activated.ok(), await activated.text()).toBe(true);
  await page.reload();
}
const ciSteps: DeliveryStepPort = { lane: "CI", control: ciControl, snapshot: ciSnapshot };
export async function commitCiCandidate(page: Page): Promise<void> {
  await commitDeliveryCandidate(page, ciSteps);
}
export async function pushCiCandidate(page: Page): Promise<void> {
  await pushDeliveryCandidate(page, ciSteps);
  expect(await ciSnapshot(page)).not.toHaveProperty("ciReadiness");
}
export async function startCiDraft(page: Page, issue: number): Promise<void> {
  await openCodingIssueWorkbench(page, {
    repository,
    windowId: CI_WINDOW_ID,
    launcherSecret: DELIVERY_LAUNCHER_SECRET,
  });
  await provisionCiWorkspace(page, `ci-${String(issue)}`);
  await selectCodingIssueMode(page, "autonomous-delivery");
  // ADR-0137 D3 / #3625 review: a Workbench prompt's issue link is task CONTEXT ONLY -- the prompt
  // path always sends `issuePurpose: "context"` by design, so a run started that way never gets the
  // delivery binding this lane's real push/PR draft delivery requires. Start through the structured
  // runtime start API with `issuePurpose: "delivery"` instead (also settles the per-repository
  // GitHub issue-reader grant this freshly-provisioned repository needs).
  await startStructuredDeliveryRun(page, {
    repositoryPath: repository,
    requestedMode: "autonomous-delivery",
    issueRef: `#${String(issue)}`,
    taskIntent: issueResolutionTaskInstructions(`#${String(issue)}`),
  });
  await expect.poll(() => ciObservation().phase, { timeout: 120_000 }).toBe("verified-turn-ready");
  await commitCiCandidate(page);
  await pushCiCandidate(page);
  await createDeliveryPullRequest(page, ciSteps);
  await expect(page.getByRole("region", { name: "CI readiness", exact: true })).toBeVisible();
}
export async function stopCiRun(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Stop run", exact: true }).click();
  await ciControl("finish");
  await expect
    .poll(async () => (await ciSnapshot(page)).state)
    .toMatch(/^(?:succeeded|cancelled)$/u);
}
