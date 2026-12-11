import { expect, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CODING_WORKBENCH_EVIDENCE_MODES,
  applyCodingWorkbenchEvidenceMode,
  artifactDigest,
} from "./coding-issue-commit-evidence.js";
import { evidenceArtifactPath, evidenceScreenshotPath } from "./evidence.js";
import { runAxe, seriousOrCritical, formatViolations } from "./axe.js";
import { CI_WINDOW_ID } from "./coding-issue-ci-journey.js";
import { readActivityLogText } from "../../../scripts/lib/activity-log-files.mjs";

function sourceHashes(): Readonly<Record<string, string>> {
  const paths = [
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchCiReadiness.tsx",
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchCiReadiness.module.css",
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/coding-workbench-i18n.en.ts",
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/coding-workbench-i18n.de.ts",
    "tests/e2e/coding-issue-ci.spec.ts",
    "tests/e2e/servers/coding-issue-ci-fixture.mts",
    "tests/e2e/servers/coding-issue-ci-driver.mts",
    "packages/keiko-server/src/coding-runtime/productionCiObservationRuntime.ts",
    "packages/keiko-server/src/gitDelivery/ciObservationService.ts",
    "packages/keiko-server/src/gitDelivery/ciReadinessSnapshot.ts",
    "packages/keiko-tools/src/git-ci-facts.ts",
  ];
  return Object.fromEntries(paths.map((path) => [path, artifactDigest(path)]));
}
export async function captureCiModes(page: Page): Promise<void> {
  const selector = `section.window[data-window-id="${CI_WINDOW_ID}"]`;
  const captures: unknown[] = [];
  await page.setViewportSize({ width: 1440, height: 2200 });
  for (const mode of CODING_WORKBENCH_EVIDENCE_MODES) {
    await applyCodingWorkbenchEvidenceMode(page, selector, mode);
    await page.getByRole("region", { name: "CI readiness", exact: true }).scrollIntoViewIfNeeded();
    const violations = await runAxe(page, selector);
    expect(seriousOrCritical(violations), formatViolations(violations)).toEqual([]);
    const overflow = await page
      .locator(selector)
      .evaluate((element) => element.scrollWidth > element.clientWidth + 3);
    expect(overflow, `${mode.name} horizontal overflow`).toBe(false);
    const screenshot = `docs/design-system/evidence/3388/${mode.name}.png`;
    await page
      .locator(selector)
      .screenshot({ path: evidenceScreenshotPath(screenshot), animations: "disabled" });
    captures.push({
      ...mode,
      screenshot,
      screenshotSha256: artifactDigest(evidenceScreenshotPath(screenshot)),
      seriousOrCriticalViolations: 0,
      horizontalOverflow: overflow,
      violations: violations.map((item) => ({
        id: item.id,
        impact: item.impact,
        nodeCount: item.nodes.length,
      })),
    });
  }
  writeFileSync(
    evidenceArtifactPath("docs/design-system/evidence/3388/visual-proof.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        issue: 3388,
        checkedAt: new Date().toISOString(),
        evidenceClass: "production-composed-deterministic-browser",
        modelQualification: false,
        sourceHashes: sourceHashes(),
        captures,
      },
      null,
      2,
    ) + "\n",
  );
  await applyCodingWorkbenchEvidenceMode(page, selector, { name: "01-dark", theme: "dark" });
}
/**
 * The "technical-ready" render this receipt looks for: `CodingWorkbenchCiReadiness.tsx` reports the
 * closed `delivery-step-shown` interaction with the readiness snapshot's own `state` (#4271). The
 * `headSha` is the draft delivery's bound head the journey's own `observe(page, "technical-ready")`
 * call already read, so this restates nothing the test does not already know first-hand.
 */
export interface CiReadinessDisplay {
  readonly state: "technical-ready";
  readonly headSha: string;
}

type ActivityLogLine = Readonly<Record<string, unknown>>;
function activityLogText(stateDir: string): string {
  return readActivityLogText(join(stateDir, "bff-state", "state", "logs"));
}
function activityLogLines(log: string): readonly ActivityLogLine[] {
  return log
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as ActivityLogLine);
}
// The component reports the closed `delivery-step-shown` interaction (#4271): the step and the
// readiness state, never the head; the head is proven by the journey's own snapshot reads.
function isCiReadinessShown(line: ActivityLogLine, state: CiReadinessDisplay["state"]): boolean {
  return (
    line.op === "client.coding-workbench.interaction" &&
    line.interaction === "delivery-step-shown" &&
    line.deliveryStep === "ci-readiness" &&
    line.deliveryState === state
  );
}
/**
 * Waits until the browser's `delivery-step-shown` report for `state` is persisted, not merely
 * acknowledged: the ingest route answers 204 for a report it dropped on the shared routine
 * diagnostic budget (60 a minute). While the log records such a routine drop and no matching line,
 * the step is rendered again by a reload, so the component reports its real interaction again once
 * the budget's window admits it. The budget itself stays as production configures it.
 */
export async function awaitPersistedCiReadinessShown(
  page: Page,
  stateDir: string,
  state: CiReadinessDisplay["state"],
): Promise<void> {
  await expect
    .poll(
      async () => {
        const lines = activityLogLines(activityLogText(stateDir));
        if (lines.some((line) => isCiReadinessShown(line, state))) return "persisted";
        const routineDropped = lines.some(
          (line) => line.op === "client.diagnostic.rate-limited" && line.budget === "routine",
        );
        if (routineDropped) await page.reload();
        return routineDropped ? "dropped-rendered-again" : "pending";
      },
      { timeout: 150_000, intervals: [1_000, 2_000, 5_000, 10_000] },
    )
    .toBe("persisted");
}

export function writeCiJourneyReceipt(
  stateDir: string,
  cases: readonly string[],
  display: CiReadinessDisplay,
): void {
  const log = activityLogText(stateDir);
  expect(log).not.toMatch(/required-build|advisory-analysis|REPAIRED_CI_3388/u);
  const lines = activityLogLines(log);
  const observations = lines.filter((line) => line.op === "git.ci-observation");
  const displayed = lines.filter((line) => isCiReadinessShown(line, display.state));
  expect(observations.length).toBeGreaterThan(0);
  expect(displayed.length).toBeGreaterThan(0);
  expect(
    [...observations, ...displayed].every((line) => typeof line.correlationId === "string"),
  ).toBe(true);
  writeFileSync(
    evidenceArtifactPath("docs/design-system/evidence/3388/journey-proof.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        issue: 3388,
        checkedAt: new Date().toISOString(),
        passed: true,
        evidenceClass: "production-composed-deterministic-browser",
        modelQualification: false,
        liveAuthenticationQualification: false,
        cases,
        correlatedObservationCount: observations.length,
        correlatedDisplayCount: displayed.length,
        sourceHashes: sourceHashes(),
        rawContentRecorded: false,
      },
      null,
      2,
    ) + "\n",
  );
}
