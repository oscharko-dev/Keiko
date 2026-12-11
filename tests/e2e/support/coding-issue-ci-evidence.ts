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
import { CI_WINDOW_ID, ciControl, ciSnapshot } from "./coding-issue-ci-journey.js";
import {
  ciReadinessProof,
  completeSegmentRecords,
  terminatedSegmentRecords,
  type CiReadinessDisplay,
} from "./coding-issue-ci-proof.js";
import {
  activityLogRecordSnapshot,
  activityLogSegmentTextsSince,
  readActivityLogSegments,
  readActivityLogSegmentsSince,
  type ActivityLogSegmentBytes,
} from "../../../scripts/lib/activity-log-files.mjs";

function sourceHashes(): Readonly<Record<string, string>> {
  const paths = [
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchCiReadiness.tsx",
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchCiReadiness.module.css",
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/coding-workbench-i18n.en.ts",
    "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/coding-workbench-i18n.de.ts",
    "tests/e2e/coding-issue-ci.spec.ts",
    "tests/e2e/support/coding-issue-ci-evidence.ts",
    "tests/e2e/support/coding-issue-ci-proof.ts",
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
export type { CiReadinessDisplay } from "./coding-issue-ci-proof.js";

function logsDir(stateDir: string): string {
  return join(stateDir, "bff-state", "state", "logs");
}
/** Taken before the journey observes the head it will prove, so older renders never count. */
export function ciActivityLogCursor(stateDir: string): ReadonlyMap<string, number> {
  return activityLogRecordSnapshot(logsDir(stateDir));
}
// Long enough for a just-rendered report to reach the log, short enough that several fresh
// renders fit inside one 60-second diagnostic window.
const RENDER_AGAIN_AFTER_MS = 15_000;
/**
 * Renders the CI readiness step afresh: a forced observation (so the snapshot is never past its
 * 60-second expiry) and a reload (so the component reports again and the page's own diagnostic
 * limiter starts over).
 */
/** The CI card itself shows the subject's readiness and the exact revision it observed. */
export async function expectCiCardShows(page: Page, display: CiReadinessDisplay): Promise<void> {
  const card = page.getByRole("region", { name: "CI readiness", exact: true });
  await expect(card.getByText("Technical checks ready", { exact: true })).toBeVisible();
  await expect(card.getByText(display.headSha, { exact: true })).toBeVisible();
}
async function renderFreshReadiness(page: Page, display: CiReadinessDisplay): Promise<void> {
  expect((await ciSnapshot(page)).runId).toBe(display.runId);
  const forced = await ciControl("ci-force-fresh");
  expect(forced).toHaveProperty("ci.status", "observed");
  expect(forced).toHaveProperty("ci.snapshot.state", display.state);
  expect(forced).toHaveProperty("ci.snapshot.headSha", display.headSha);
  await page.reload();
  await expectCiCardShows(page, display);
}
/**
 * Waits until the browser's `delivery-step-shown` report for the subject run is persisted, not
 * merely sent: the browser and the server each drop routine diagnostics past 60 a minute, the
 * browser before any request and the server behind a 204. While the line is missing, the step is
 * rendered afresh every {@link RENDER_AGAIN_AFTER_MS}, so a later render reports the real
 * interaction once a window admits it. Both production budgets stay unchanged.
 */
export async function awaitPersistedCiReadinessShown(
  page: Page,
  stateDir: string,
  display: CiReadinessDisplay,
): Promise<void> {
  let renderedAt = Date.now();
  await expect
    .poll(
      async () => {
        const lines = completeSegmentRecords(
          readActivityLogSegmentsSince(logsDir(stateDir), display.logCursor),
        );
        if (ciReadinessProof(lines, display).displayed > 0) return "persisted";
        if (Date.now() - renderedAt >= RENDER_AGAIN_AFTER_MS) {
          await renderFreshReadiness(page, display);
          renderedAt = Date.now();
        }
        return "pending";
      },
      { timeout: 150_000, intervals: [1_000, 2_000, 5_000] },
    )
    .toBe("persisted");
}

type ActivityLogSegments = readonly ActivityLogSegmentBytes[];

// The server is still running, so a read can land between a record's bytes and its terminator.
// Re-read (bounded) until every segment ends on a record boundary; the proof stays strict.
async function settledActivityLogSegments(stateDir: string): Promise<ActivityLogSegments> {
  let settled: ActivityLogSegments = [];
  await expect
    .poll(
      () => {
        const segments = readActivityLogSegments(logsDir(stateDir));
        const open = activityLogSegmentTextsSince(segments, new Map()).some(
          (text) => text !== "" && !text.endsWith("\n"),
        );
        if (!open) settled = segments;
        return open ? "record-in-flight" : "settled";
      },
      { timeout: 10_000, intervals: [50, 100, 250] },
    )
    .toBe("settled");
  return settled;
}

export async function writeCiJourneyReceipt(
  stateDir: string,
  cases: readonly string[],
  display: CiReadinessDisplay,
): Promise<void> {
  // One read: the content check and the counted window come from the same bytes.
  const segments = await settledActivityLogSegments(stateDir);
  const log = activityLogSegmentTextsSince(segments, new Map()).join("");
  expect(log).not.toMatch(/required-build|advisory-analysis|REPAIRED_CI_3388/u);
  const { observations, displayed } = ciReadinessProof(
    terminatedSegmentRecords(activityLogSegmentTextsSince(segments, display.logCursor)),
    display,
  );
  expect(observations).toBeGreaterThan(0);
  expect(displayed).toBeGreaterThan(0);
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
        correlatedObservationCount: observations,
        correlatedDisplayCount: displayed,
        sourceHashes: sourceHashes(),
        rawContentRecorded: false,
      },
      null,
      2,
    ) + "\n",
  );
}
