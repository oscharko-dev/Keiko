import { existsSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";
import { expect } from "@playwright/test";
import { clickWindowChromeButton } from "../../../../tests/e2e/support/window-chrome.ts";
import { check, failureCode, failureFacts, mustReject } from "../desktop/proof.mjs";
import { edit, openEditor, save } from "../editor/driver.mjs";
import { evidence, installedVerification, one } from "./installed.mjs";
import { clean, manifest, populate, snapshot } from "./proxy-fixture.mjs";

const dependency = "editor.verification.dependencies";
const execution = "editor.verification.execute";

async function command(page, title) {
  await page.keyboard.press("ControlOrMeta+Shift+KeyP");
  const input = page.getByRole("combobox", { name: "Command query" });
  await input.fill(">" + title);
  await page.getByRole("option").filter({ hasText: title }).first().click();
}

async function lint(editor, outcome) {
  const { page, pane } = editor;
  const [response] = await Promise.all([
    page.waitForResponse(
      (reply) =>
        reply.request().method() === "POST" &&
        new URL(reply.url()).pathname === "/api/editor/verification/runs",
    ),
    command(page, "Run Lint"),
  ]);
  check(
    response.status() === 200 && (await response.json()).projectId === editor.root,
    "lint-start",
  );
  await expect(pane.locator('[data-field="run"]')).toHaveText("Verification: " + outcome);
  return { correlation: response.headers()["x-keiko-correlation-id"] };
}

async function correction(desktop, folder) {
  const page = await desktop.context.newPage();
  const editor = await openEditor(page, folder, "light", ["value.js"]);
  const broken = await lint(editor, "failed");
  await command(page, "Open Problems");
  const problem = page.getByTestId("problems-row").filter({ hasText: "lint finding" });
  await expect(problem).toContainText("value.js");
  const problems = page.getByRole("region", { name: /^Problems/u });
  await clickWindowChromeButton(problems, "Close Problems window");
  await expect(problem).toHaveCount(0);
  await edit(editor, "value.js", clean);
  await save(editor, "value.js", clean);
  await editor.pane
    .getByTestId("editor-status-bar")
    .getByRole("button", { name: "Dismiss", exact: true })
    .click();
  const fixed = await lint(editor, "passed");
  await command(page, "Open Problems");
  await expect(page.getByTestId("problems-empty")).toBeVisible();
  return { broken, fixed };
}

async function drive({ desktop, run, project }, trusted, count) {
  const root = await project("cold", manifest, populate);
  const before = count();
  const started = performance.now();
  const cold = await run(root, ["typecheck"]);
  const elapsedMs = Math.ceil(cold.ended - started);
  const gets = count() - before;
  check(trusted ? gets > 0 : gets === 0, "proxy-fetch-count");
  if (!trusted) return { cold, elapsedMs, gets };
  const failed = await run(root, ["test"]);
  const { broken, fixed } = await correction(desktop, root);
  const cancelled = await run(root, ["build"], async (cancel) => {
    await expect.poll(() => existsSync(join(root, "build-started"))).toBe(true);
    await cancel();
  });
  const cleanRun = await run(root, ["test"]);
  return { cold, elapsedMs, gets, failed, broken, fixed, cancelled, cleanRun };
}

function completed(rows, sample) {
  check(sample.correlation && sample.terminal === "run-completed", "egress-run");
  const result = one(evidence(rows, sample, execution).filter((row) => row.state === "completed"));
  check(
    result.completeness === "complete" &&
      result.loss === "none" &&
      result.stepCount === 1 &&
      result.isolationAvailable === true &&
      result.isolationBackend === "seatbelt",
    "egress-result",
  );
  return result;
}

function routeEvidence(rows, cold) {
  const entry = one(evidence(rows, cold, dependency));
  check(
    entry.completeness === "complete" &&
      entry.loss === "none" &&
      entry.lockfile === "present" &&
      entry.registrySource === "default" &&
      entry.registryProxied === true &&
      entry.egressRefused === 0 &&
      Number.isSafeInteger(entry.egressAllowed) &&
      entry.egressAllowed > 0 &&
      Number.isSafeInteger(entry.durationMs) &&
      entry.durationMs >= 0,
    "missing-proxy-route",
  );
  return entry;
}

function refusal({ cold, elapsedMs, gets }, rows) {
  const entry = routeEvidence(rows, cold);
  const result = completed(rows, cold);
  check(
    entry.state === "refused" &&
      entry.refusalReason === "registry-certificate-untrusted" &&
      result.verificationStatus === "failed" &&
      result.skippedCount === 1 &&
      result.typecheckStatus === "skipped" &&
      elapsedMs > 0 &&
      elapsedMs < 10000 &&
      entry.completionRecorded === false &&
      evidence(rows, cold, "editor.verification.script-binding").length === 0,
    "untrusted-registry-accepted-or-late",
  );
  return { durationMs: entry.durationMs, elapsedMs, gets, refusalReason: entry.refusalReason };
}

function assertStep(rows, sample, field, expected) {
  const result = completed(rows, sample);
  check(result.verificationStatus === expected && result[field] === expected, "egress-step");
}

function trustedChecks(samples, rows) {
  const { cold, failed, broken, fixed, cancelled, cleanRun } = samples;
  const ids = [cold, failed, broken, fixed, cancelled, cleanRun].map((run) => run.correlation);
  check(ids.every(Boolean) && new Set(ids).size === 6, "egress-correlations");
  assertStep(rows, cold, "typecheckStatus", "passed");
  assertStep(rows, failed, "testStatus", "failed");
  assertStep(rows, broken, "lintStatus", "failed");
  assertStep(rows, fixed, "lintStatus", "passed");
  check(cancelled.terminal === "run-cancelled", "egress-cancel");
  const stopped = one(
    evidence(rows, cancelled, execution).filter((row) => row.state === "completed"),
  );
  check(
    stopped.cancelledCount === 1 &&
      stopped.verificationStatus === "cancelled" &&
      stopped.buildStatus === "cancelled" &&
      stopped.loss === "none" &&
      stopped.completeness === "complete",
    "egress-orphan",
  );
  assertStep(rows, cleanRun, "testStatus", "passed");
}

async function success(samples, rows) {
  const entry = routeEvidence(rows, samples.cold);
  check(
    entry.state === "installed" &&
      entry.exitCode === 0 &&
      entry.refusalReason === undefined &&
      entry.completionRecorded === true,
    "no-cold-install",
  );
  trustedChecks(samples, rows);
  const direct = { ...entry, registryProxied: false };
  const substituted = rows.map((row) => (row === entry ? direct : row));
  await mustReject("missing-proxy-route", () => routeEvidence(substituted, samples.cold));
  return {
    durationMs: entry.durationMs,
    tunnels: entry.egressAllowed,
    gets: samples.gets,
    checks: 6,
  };
}

async function arm(record, port, counter, trusted) {
  const count = () => snapshot(counter, port);
  count();
  const options = { gatewayProxyPort: port, theme: "light" };
  return installedVerification(
    record,
    options,
    (session) => drive(session, trusted, count),
    trusted ? success : refusal,
  );
}

async function compare(record, trusted, rejected, positive, negative) {
  check(process.platform === "darwin" && process.argv.length === 7, "mac-lab-required");
  const ports = [Number(trusted), Number(rejected)];
  check(
    ports.every((port) => Number.isSafeInteger(port) && port > 1023 && port <= 65535) &&
      ports[0] !== ports[1],
    "distinct-lab-proxies",
  );
  const control = await arm(record, ports[1], negative, false);
  const observed = await arm(record, ports[0], positive, true);
  check(
    typeof control.candidate === "string" && control.candidate === observed.candidate,
    "changed-candidate",
  );
  return { control, observed, status: "passed" };
}

try {
  const report = await compare(...process.argv.slice(2));
  process.stdout.write(JSON.stringify(report) + "\n");
} catch (error) {
  process.stderr.write("FAIL FU-1222-07.1 " + failureCode(error) + failureFacts(error) + "\n");
  process.exitCode = 1;
}
