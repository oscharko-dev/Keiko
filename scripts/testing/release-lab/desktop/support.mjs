import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { URL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  MAX_SUPPORT_REPORT_BYTES,
  isSupportReportDownloadPath,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { expect } from "@playwright/test";
import { arrangeChat, send } from "./chat.mjs";
import { assertDestination, offline, offlineExport, watchDownloads } from "./custody.mjs";
import { installedBin, privateEnv, startInstalledDesktop } from "./installed-desktop.mjs";
import { errorNotice } from "./notice-text.mjs";
import {
  assertAnalyzer,
  assertHistoricalReplay,
  check,
  failureCode,
  mustReject,
  sizedTransport,
  assertBudgetRefusal,
  withCaseCleanup,
} from "./proof.mjs";

export async function readSupportId(container) {
  const alert = container.getByRole("alert").filter({ hasText: "Support ID:" });
  const supportId = /Support ID: ([a-zA-Z0-9_-]+)/u.exec(await alert.innerText())?.[1];
  check(supportId !== undefined, "desktop-missing-support-id");
  return supportId;
}

export async function failChat(frame, prompt = "KEIKO_E2E_SUPPORT_FAILURE") {
  await send(frame, prompt);
  const supportId = await readSupportId(frame);
  const notice = frame.locator(errorNotice).filter({ hasText: supportId });
  return { notice, supportId };
}

async function selectedReport(response, supportId, regenerated) {
  check(response.request().postDataJSON().correlationId === supportId, "desktop-report-selector");
  if (regenerated && response.status() === 503) {
    const body = await response.json();
    check(
      body.error?.code !== "SUPPORT_REPORT_SELECTION_UNAVAILABLE",
      "desktop-restart-report-selector-unavailable",
    );
  }
  check(response.ok(), regenerated ? "desktop-restart-report-request" : "desktop-report-request");
  const report = await response.json();
  check(/^[0-9a-f]{64}$/u.test(report.summary?.reportDigest), "desktop-report-digest");
  if (regenerated) {
    check(report.evidenceScope !== "client-only", "desktop-restart-report-limited");
    check(
      typeof report.downloadPath === "string" && isSupportReportDownloadPath(report.downloadPath),
      "desktop-restart-report-download",
    );
  }
  return report;
}

export async function saveReport(
  page,
  { notice, supportId },
  file,
  action = "Create error report",
) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (result) =>
        result.url().endsWith("/api/diagnostics/report") && result.request().method() === "POST",
    ),
    notice.getByRole("button", { name: action, exact: true }).click(),
  ]);
  const regenerated = action === "Regenerate report";
  const { summary, downloadPath } = await selectedReport(response, supportId, regenerated);
  const download = notice.getByRole("link", { name: "Download report", exact: true });
  if (regenerated) await expect(download).toHaveAttribute("href", downloadPath);
  const [downloaded] = await Promise.all([page.waitForEvent("download"), download.click()]);
  await downloaded.saveAs(file);
  chmodSync(file, 0o600);
  const requestCorrelationId = await response.headerValue("x-keiko-correlation-id");
  return { file, digest: summary.reportDigest, supportId, requestCorrelationId };
}

function invoke(binary, args, cliHome) {
  const env = privateEnv(cliHome);
  const result = spawnSync(process.execPath, [binary, "support", ...args], {
    env,
    cwd: cliHome,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  });
  check(!result.error && result.status !== null, "desktop-cli-execution");
  return result;
}

export function analyze(artifact, report, cliHome) {
  const result = invoke(installedBin(artifact), ["analyze", report.file, "--json"], cliHome);
  const projection = assertAnalyzer(result, artifact.productVersion, report.digest);
  check(!result.stdout.includes(report.supportId), "desktop-local-id-disclosed");
  return projection;
}

async function invalidEntry(artifact, report, cliHome) {
  // A missing distribution entry must fail even when the checkout has a working analyzer.
  const absent = join(artifact.installDir, "absent-cli.js");
  const result = invoke(absent, ["analyze", report.file, "--json"], cliHome);
  check(
    result.status === 1 && result.stderr.includes("MODULE_NOT_FOUND"),
    "desktop-missed-cli-control",
  );
  await mustReject("desktop-analyzer-unavailable", async () =>
    assertAnalyzer(result, artifact.productVersion, report.digest),
  );
}

function exportAt(artifact, cliHome, report, root, limit, destination = "cli-export") {
  return invoke(
    installedBin(artifact),
    [
      "export",
      "--state-dir",
      join(root, "current"),
      "--correlation-id",
      report.supportId,
      "--out",
      join(root, destination),
      "--max-bytes",
      String(limit),
    ],
    cliHome,
  );
}

export function verifyReportName(root) {
  return readPrivateExport(join(root, "cli-export"));
}

function readPrivateExport(directory) {
  const entries = readdirSync(directory);
  const [file] = entries;
  check(
    entries.length === 1 && /^keiko-support-v1-[0-9a-f]{12}-\d{4}-\d{2}-\d{2}\.json$/u.test(file),
    "desktop-cli-filename",
  );
  const path = join(directory, file);
  const stat = statSync(path);
  check(stat.size > 0 && stat.size <= MAX_SUPPORT_REPORT_BYTES, "desktop-cli-export-size");
  const contents = readOwnerPrivateFile(path, { maxBytes: MAX_SUPPORT_REPORT_BYTES });
  check(contents !== undefined, "desktop-cli-owner-private");
  check(
    process.platform === "win32" || ((stat.mode | statSync(directory).mode) & 0o077) === 0,
    "desktop-cli-export-permissions",
  );
  const { integrity } = JSON.parse(contents);
  check(/^[0-9a-f]{64}$/u.test(integrity?.reportDigest), "desktop-report-digest");
  return { path, digest: integrity.reportDigest };
}

export function rejectRawInput(artifact, cliHome, root) {
  const bin = installedBin(artifact);
  const blocked = join(root, "legacy.jsonl");
  const file = invoke(bin, ["export", "--out", blocked], cliHome);
  check(
    file.status === 2 && file.stderr.includes("--out selects a directory") && !existsSync(blocked),
    "desktop-file-target",
  );
  const included = invoke(bin, ["export", "--include-ui-log"], cliHome);
  check(
    included.status === 2 && included.stderr.includes("inclusion flags are no longer supported"),
    "desktop-inclusion",
  );
  const logs = join(root, "current", "logs");
  const segment = readdirSync(logs).find(
    (name) => name.endsWith(".jsonl") && statSync(join(logs, name)).size > 0,
  );
  check(segment, "desktop-no-log-segment");
  const raw = readFileSync(join(logs, segment), "utf8").split("\n")[0];
  for (const entry of [raw, JSON.stringify({ $section: "config-snapshot" })]) {
    writeFileSync(blocked, entry + "\n", { mode: 0o600 });
    const result = invoke(bin, ["analyze", blocked, "--json"], cliHome);
    check(
      result.status === 1 &&
        result.stderr.includes("keiko support: legacy-input") &&
        result.stdout === "",
      "desktop-legacy-input",
    );
  }
}

export function analyzeOrdinal(artifact, report, cliHome) {
  const projection = offlineReport(artifact, report, cliHome);
  const ordinal = projection.incident.correlation.rootCorrelationId;
  const result = offline(artifact, cliHome, [
    "analyze",
    report.file,
    "--json",
    "--correlation-id",
    ordinal,
  ]);
  assertOffline(result, "ordinal-selection");
  const selected = JSON.parse(result.stdout);
  check(
    selected.kind === "keiko.support.report-timeline" &&
      selected.reportDigest === report.digest &&
      selected.sourceArtifactDigest === projection.sourceArtifactDigest &&
      selected.correlationId === ordinal &&
      selected.lines.some((line) => line.op === "server.diagnostic.failure") &&
      !result.stdout.includes(report.supportId),
    "desktop-ordinal-report",
  );
  return projection;
}

export function rejectLocalOrdinal(artifact, report, cliHome) {
  const result = invoke(
    installedBin(artifact),
    ["analyze", report.file, "--json", "--correlation-id", report.supportId],
    cliHome,
  );
  check(
    result.status === 1 &&
      result.stderr.includes("keiko support: selection-unavailable") &&
      result.stdout === "",
    "desktop-local-selector",
  );
}

export function analyzeAtLimit(artifact, report, cliHome, root) {
  const exported = exportAt(artifact, cliHome, report, root, MAX_SUPPORT_REPORT_BYTES);
  check(exported.status === 0, "desktop-cli-export");
  const canonical = gunzipSync(readFileSync(report.file), {
    maxOutputLength: MAX_SUPPORT_REPORT_BYTES,
  });
  const target = join(root, "boundary.json.gz");
  check(MAX_SUPPORT_REPORT_BYTES === 10 * 1024 * 1024, "desktop-report-limit-changed");
  writeFileSync(target, sizedTransport(canonical, MAX_SUPPORT_REPORT_BYTES), { mode: 0o600 });
  const result = analyze(artifact, { ...report, file: target }, cliHome);
  check(result.reportDigest === report.digest, "desktop-limit-digest");
  return { canonical, target, report, root };
}

export function rejectOverLimit(artifact, cliHome, { canonical, target, report, root }) {
  const over = exportAt(artifact, cliHome, report, root, MAX_SUPPORT_REPORT_BYTES + 1);
  check(
    over.status === 2 && over.stderr.includes("--max-bytes must be between 1 and 10485760."),
    "desktop-cli-limit-flag",
  );
  check(readdirSync(join(root, "cli-export")).length === 1, "desktop-cli-over-export");
  const bin = installedBin(artifact);
  const analyzeBoundary = () => invoke(bin, ["analyze", target, "--json"], cliHome);
  writeFileSync(target, sizedTransport(canonical, MAX_SUPPORT_REPORT_BYTES + 1));
  assertBudgetRefusal(analyzeBoundary());
  writeFileSync(target, gzipSync("a".repeat(MAX_SUPPORT_REPORT_BYTES + 1)));
  assertBudgetRefusal(analyzeBoundary());
}

export function rejectBelowReportSize(artifact, report, cliHome, root) {
  const folder = "cli-export-lower-cap";
  const destination = join(root, folder);
  mkdirSync(destination, { mode: 0o700 });
  const result = exportAt(artifact, cliHome, report, root, 1, folder);
  assertBudgetRefusal(result);
  check(readdirSync(destination).length === 0, "desktop-cli-lower-cap-artifact");
  return result;
}

export async function rejectIgnoredLowerCap(result) {
  await mustReject("desktop-report-budget", () => assertBudgetRefusal({ ...result, status: 0 }));
}

export function replayHistorical(artifact, previousArtifact, old, current, cliHome) {
  const oldResult = offlineReport(previousArtifact, old, cliHome);
  const replay = offlineReport(artifact, old, cliHome);
  assertHistoricalReplay(
    oldResult,
    replay,
    current,
    previousArtifact.productVersion,
    artifact.productVersion,
  );
}

export function rejectFutureSchema(artifact, cliHome, { canonical, target }) {
  const newer = JSON.parse(canonical.toString("utf8"));
  newer.schemaVersion += 1;
  writeFileSync(target, gzipSync(JSON.stringify(newer) + "\n"));
  const rejected = invoke(installedBin(artifact), ["analyze", target, "--json"], cliHome);
  check(
    rejected.status === 1 &&
      rejected.stderr.includes("keiko support: unsupported-report") &&
      rejected.stdout === "",
    "desktop-unknown-schema",
  );
}

function assertCustody({ downloads, reports, outside }) {
  check(downloads.length === 1 && reports === 1 && outside === 0, "desktop-unsolicited-export");
}

export async function verifyCustody(options, withDesktop, installation, label) {
  const { root, theme } = options;
  const evidence = await withDesktop(installation, label, async (desktop) => {
    const { page } = desktop;
    const state = await watchDownloads(desktop, join(root, label + "-downloads"));
    const { frame } = await arrangeChat(page, root, label, theme);
    const failure = await failChat(frame);
    check(state.downloads.length === 0 && state.reports === 0, "desktop-automatic-report");
    const report = await saveReport(page, failure, join(root, label + ".json.gz"));
    assertCustody(state);
    await assertDestination(state, report);
    // Simulate an unrequested duplicate from the existing download link in this private profile.
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      failure.notice
        .getByRole("link", { name: "Download report", exact: true })
        .evaluate((link) => link.click()),
    ]);
    check((await download.failure()) === null, "desktop-duplicate-unobserved");
    return { report, state };
  });
  check(evidence.state.outside === 0 && evidence.state.reports === 1, "desktop-export-traffic");
  return evidence;
}

export async function rejectUnrequestedExport({ state }) {
  check(state.downloads.length === 2, "desktop-no-duplicate");
  await mustReject("desktop-unsolicited-export", () => assertCustody(state));
}

function assertOffline(result, surface = "analyze") {
  check(result.output[3] === "offline\n", "desktop-network-attempt");
  const code = [
    "permission-failed",
    "unsafe-target",
    "publish-failed",
    "publish-unsupported",
    "target-mutated",
    "report-budget-exceeded",
  ].find((known) => result.stderr.includes(`keiko support: ${known}`));
  check(result.status === 0, `desktop-offline-${surface}-${code ?? "failed"}`);
}

export function projectPrivateIncident({ artifact, stateDir, cliHome, destination, supportId }) {
  const exported = offline(artifact, cliHome, [
    "export",
    "--state-dir",
    stateDir,
    "--correlation-id",
    supportId,
    "--out",
    destination,
  ]);
  assertOffline(exported, "export");
  const { path, digest } = readPrivateExport(destination);
  const selected = offline(artifact, cliHome, ["analyze", path, "--json"]);
  assertOffline(selected);
  check(!selected.stdout.includes(supportId), "desktop-local-id-disclosed");
  const projection = JSON.parse(selected.stdout);
  check(
    projection.kind === "keiko.support.report-analysis" &&
      projection.analyzerVersion === artifact.productVersion &&
      projection.reportDigest === digest &&
      projection.analysis.evidence.supportedLineCount > 0 &&
      projection.analysis.evidence.unsupportedLineCount === 0,
    "desktop-incident-projection",
  );
  return projection;
}

function offlineAnalysis(artifact, cliHome, path, digest, supportId) {
  const result = offline(artifact, cliHome, ["analyze", path, "--json"]);
  assertOffline(result);
  check(!result.stdout.includes(supportId), "desktop-local-id-disclosed");
  return assertAnalyzer(result, artifact.productVersion, digest);
}

function offlineReport(artifact, report, cliHome) {
  return offlineAnalysis(artifact, cliHome, report.file, report.digest, report.supportId);
}

export function verifyOffline(artifact, report, root, cliHome) {
  const downloaded = offlineReport(artifact, report, cliHome);
  assertOffline(offline(artifact, cliHome, offlineExport(root, report)), "export");
  const { path, digest } = readPrivateExport(join(root, "isolated-export"));
  const replay = offlineAnalysis(artifact, cliHome, path, digest, report.supportId);
  check(
    downloaded.incident.defectFingerprint &&
      replay.incident.defectFingerprint === downloaded.incident.defectFingerprint,
    "desktop-offline-export-identity",
  );
}

export async function rejectNetworkAttempt(artifact, report, cliHome) {
  const denied = offline(artifact, cliHome, ["analyze", report.file, "--json"], true);
  check(
    denied.status === 1 && denied.output[3] === "offline\nattempt\n",
    "desktop-network-control",
  );
  await mustReject("desktop-network-attempt", () => assertOffline(denied));
}

export async function analyzeDownloads(options, withDesktop) {
  const { artifact, previousArtifact, root } = options;
  const prior = await verifyCustody(options, withDesktop, previousArtifact, "previous");
  const latest = await verifyCustody(options, withDesktop, artifact, "current");
  await rejectUnrequestedExport(prior);
  await rejectUnrequestedExport(latest);
  const old = prior.report;
  const current = latest.report;
  const cliHome = join(root, "offline");
  // No running UI, server or fixture provider. Only the installed file consumer is alive.
  const projected = analyzeOrdinal(artifact, current, cliHome);
  replayHistorical(artifact, previousArtifact, old, projected, cliHome);
  rejectLocalOrdinal(artifact, current, cliHome);
  await invalidEntry(artifact, current, cliHome);
  const boundary = analyzeAtLimit(artifact, current, cliHome, root);
  verifyReportName(root);
  await rejectIgnoredLowerCap(rejectBelowReportSize(artifact, current, cliHome, root));
  rejectRawInput(artifact, cliHome, root);
  rejectOverLimit(artifact, cliHome, boundary);
  rejectFutureSchema(artifact, cliHome, boundary);
  verifyOffline(artifact, current, root, cliHome);
  await rejectNetworkAttempt(artifact, current, cliHome);
}

function assertPrivateBrowserReport(report, { reason, supportId }) {
  const { canonical, analyzed } = report;
  check(
    canonical.evidence.recordCount === 0 &&
      analyzed.analysis.evidence.supportedLineCount === 0 &&
      analyzed.incident.frameCount === 0,
    "browser-report-contained-server-evidence",
  );
  const { incident, selection } = analyzed;
  const client = incident.clientReport;
  check(
    incident.correlation.rootCorrelationId === supportId &&
      incident.op === "unattributed" &&
      client?.availabilityReason === reason,
    "browser-report-limited-cause",
  );
  assertLimitedOriginalFailure(client, selection, analyzed, canonical);
}

function assertLimitedOriginalFailure(client, selection, analyzed, canonical) {
  check(
    client.failure?.errorEvidence?.errorClass === "ApiError" &&
      client.failure.context?.includes("kind:sse-error") &&
      selection.status === "insufficient" &&
      analyzed.reportDigest === canonical.integrity.reportDigest,
    "browser-report-original-failure",
  );
}

function analyzePrivateBrowserExport(artifact, report, home) {
  const stat = lstatSync(report);
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size <= MAX_SUPPORT_REPORT_BYTES &&
      (process.platform === "win32" ||
        (stat.uid === process.getuid() && (stat.mode & 0o077) === 0)),
    "browser-report-download-custody",
  );
  const source = readFileSync(report);
  check(
    source.length === stat.size && source[0] === 31 && source[1] === 139,
    "browser-report-download-format",
  );
  const canonical = JSON.parse(gunzipSync(source, { maxOutputLength: MAX_SUPPORT_REPORT_BYTES }));
  const result = invoke(installedBin(artifact), ["analyze", report, "--json"], home);
  check(result.status === 0, "browser-report-invalid-installed-analyzer");
  return { canonical, analyzed: JSON.parse(result.stdout) };
}

async function saveLocalBrowserExport(page, { notice }, file) {
  const outgoing = observeLocalReportRequests(page);
  try {
    await downloadLocalBrowserReport(page, notice, file);
  } catch (error) {
    const witnesses = { ...outgoing.totals };
    const cause = new AggregateError(
      [error, new Error(JSON.stringify(witnesses))],
      "Local error report delivery and closed browser request counts",
    );
    check(
      witnesses.offlineScripts === 0 || witnesses.reportCalls !== 0,
      "browser-report-cold-offline-module-unavailable",
      { cause },
    );
    check(false, "browser-report-local-download-unavailable", { cause });
  } finally {
    outgoing.stop();
  }
}

function observeLocalReportRequests(page) {
  const totals = { offlineScripts: 0, reportCalls: 0 };
  const request = (event) => {
    const url = new URL(event.url());
    if (url.pathname === "/api/diagnostics/report" && event.method() === "POST")
      totals.reportCalls++;
  };
  const failed = (event) => {
    const url = new URL(event.url());
    if (
      event.resourceType() === "script" &&
      url.origin === new URL(page.url()).origin &&
      url.pathname.endsWith(".js") &&
      event.failure()?.errorText === "net::ERR_INTERNET_DISCONNECTED"
    )
      totals.offlineScripts++;
  };
  page.on("request", request);
  page.on("requestfailed", failed);
  return {
    totals,
    stop() {
      page.off("request", request);
      page.off("requestfailed", failed);
    },
  };
}

async function downloadLocalBrowserReport(page, notice, file) {
  await notice.getByRole("button", { name: "Create error report", exact: true }).click();
  const download = notice.getByRole("link", { name: "Download report", exact: true });
  await expect(download).toBeVisible();
  const href = await download.getAttribute("href");
  check(href?.startsWith("blob:"), "browser-report-not-local");
  const [delivery] = await Promise.all([page.waitForEvent("download"), download.click()]);
  check(
    /^keiko-support-v1-.*\.json\.gz$/u.test(delivery.suggestedFilename()),
    "browser-report-name",
  );
  await delivery.saveAs(file);
  chmodSync(file, 0o600);
}

async function startBrowserExport({ artifact, root, theme }, lane) {
  const stateDir = join(root, lane);
  const desktop = await startInstalledDesktop({ artifact, stateDir, theme });
  return { artifact, root, theme, lane, stateDir, desktop };
}

async function prepareBrowserExport({ root, theme, lane, desktop }) {
  const { frame } = await arrangeChat(desktop.page, root, lane, theme);
  const failure = await failChat(frame);
  const file = join(root, lane + ".json.gz");
  return { failure, file };
}

async function observeDisconnectedBrowser({ context, page }, offline) {
  if (offline) await context.setOffline(true);
  else await context.clearCookies();
  const result = await page.evaluate(
    async (path) => {
      try {
        return (await globalThis.fetch(path, { cache: "no-store" })).status;
      } catch {
        return 0;
      }
    },
    offline ? "/api/health" : "/api/chats",
  );
  check(offline ? result === 0 : [401, 403].includes(result), "browser-report-lane-unconfirmed");
}

async function observeLimitedBrowserExport(fixture) {
  const { artifact, lane, stateDir, desktop } = fixture;
  const { failure, file } = await prepareBrowserExport(fixture);
  const offline = lane === "offline";
  await observeDisconnectedBrowser(desktop, offline);
  await saveLocalBrowserExport(desktop.page, failure, file);
  const reason = offline ? "service-unavailable" : "session-unavailable";
  const report = analyzePrivateBrowserExport(artifact, file, stateDir);
  assertPrivateBrowserReport(report, { reason, supportId: failure.supportId });
  return reason;
}

export async function proveLimitedBrowserExport(options, lane) {
  const fixture = await startBrowserExport(options, lane);
  return withCaseCleanup(observeLimitedBrowserExport(fixture), fixture.desktop.stop);
}

async function observeConnectedServerExport(fixture) {
  const { artifact, stateDir, desktop } = fixture;
  const { failure, file } = await prepareBrowserExport(fixture);
  const { digest } = await saveReport(desktop.page, failure, file);
  const report = analyzePrivateBrowserExport(artifact, file, stateDir);
  check(report.analyzed.reportDigest === digest, "browser-report-connected-digest");
  check(
    report.canonical.evidence.recordCount > 0 &&
      report.analyzed.analysis.evidence.supportedLineCount > 0,
    "browser-report-no-server-control-evidence",
  );
  await mustReject("browser-report-contained-server-evidence", () =>
    assertPrivateBrowserReport(report, {
      reason: "session-unavailable",
      supportId: failure.supportId,
    }),
  );
}

export async function rejectConnectedServerExport(options) {
  const fixture = await startBrowserExport(options, "connected");
  return withCaseCleanup(observeConnectedServerExport(fixture), fixture.desktop.stop);
}

export async function installedLimitedBrowserExport(options) {
  const connected = await settleIndependentReport(rejectConnectedServerExport(options));
  const offline = await settleIndependentReport(proveLimitedBrowserExport(options, "offline"));
  const unpaired = await settleIndependentReport(proveLimitedBrowserExport(options, "unpaired"));
  const states = {
    connected: connected.status,
    offline: offline.status,
    unpaired: unpaired.status,
  };
  const errors = [connected, offline, unpaired].filter(({ status }) => status === "rejected");
  if (errors.length > 0) {
    const code =
      errors.length === 1 ? failureCode(errors[0].reason) : "browser-report-multiple-arms-failed";
    const failures = errors.map(({ reason }) => reason);
    check(false, code, {
      cause: new AggregateError(
        [...failures, new Error(JSON.stringify(states))],
        "Independent browser report failures",
      ),
    });
  }
  return {
    status: "passed",
    negativeControl: "passed",
    limitedExport: {
      offline: offline.value,
      unpaired: unpaired.value,
    },
  };
}

async function settleIndependentReport(exercise) {
  const [disposition] = await Promise.allSettled([exercise]);
  return disposition;
}
