import { mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { expect } from "@playwright/test";
import { simultaneousExport } from "./publication.mjs";
import { PRESSURE, fillQuota, holdAll, incidentStore } from "./retention.mjs";
import { arrangeChat } from "./chat.mjs";
import { analyze, failChat, readSupportId, saveReport } from "./support.mjs";
import {
  assertHeldReportWorker,
  assertOwners,
  assertTransientExport,
  check,
  failureCode,
  mustReject,
} from "./proof.mjs";

function reportGateDirectory(root) {
  return join(root, "report-worker");
}

export function reportWorkerOptions(artifact, root) {
  const directory = reportGateDirectory(root);
  mkdirSync(directory, { mode: 0o700 });
  const worker = join(
    artifact.installDir,
    "node_modules",
    "@oscharko-dev",
    "keiko",
    "node_modules",
    "@oscharko-dev",
    "keiko-server",
    "dist",
    "support-report-worker.js",
  );
  return {
    preload: new URL("./pause-report-worker.mjs", import.meta.url).href,
    env: {
      ...PRESSURE,
      KEIKO_RELEASE_LAB_REPORT_GATE: directory,
      KEIKO_RELEASE_LAB_REPORT_WORKER: pathToFileURL(worker).href,
    },
  };
}

// Use direct, supported lines from the installed reader. Expanded parent
// timelines can contain events from several different request correlations.
function reportEvents(logs, classifyLine) {
  const events = [];
  for (const file of readdirSync(logs).filter((name) => name.endsWith(".jsonl"))) {
    let source;
    try {
      source = readFileSync(join(logs, file), "utf8");
    } catch (error) {
      // A sealed segment may have changed names since enumeration.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const raw of source.split("\n")) {
      if (!raw.includes("support.report.") && !raw.includes("client.diagnostic")) continue;
      const line = classifyLine(raw, 0, false, {});
      if (line.kind !== "line" || line.evidence !== "supported" || !line.parsed.hasFullIdentity)
        continue;
      const { view, correlationId } = line.parsed;
      events.push({ ...view, correlationId });
    }
  }
  return events;
}

// The lab's continuing observation spans the restart. Normal bounded retention
// can retire completed segments before the exporting process exits.
function observeReportEvents(logs, classifyLine) {
  const observed = new Map();
  let fault;
  const collect = () => {
    try {
      for (const line of reportEvents(logs, classifyLine)) {
        const key = JSON.stringify([line.pid, line.instanceId, line.seq]);
        const previous = observed.get(key);
        check(
          !previous || JSON.stringify(previous) === JSON.stringify(line),
          "desktop-log-rewritten",
        );
        observed.set(key, line);
      }
    } catch (error) {
      fault = error;
    }
  };
  const watcher = watch(logs, { persistent: false }, collect);
  watcher.on("error", (error) => {
    fault = error;
  });
  return {
    read() {
      collect();
      if (fault) throw fault;
      return [...observed.values()];
    },
    close() {
      watcher.close();
    },
  };
}

function uiAttempt(events, supportId, previous = []) {
  const starts = events().filter(
    (line) =>
      line.op === "support.report.ui.started" &&
      line.extra?.selectedCorrelationId === supportId &&
      line.correlationId &&
      !previous.includes(line.correlationId),
  );
  check(starts.length <= 1, "desktop-duplicate-ui-attempt");
  return starts[0];
}

function assertBrowserReport(events, report, previous = []) {
  const start = uiAttempt(events, report.supportId, previous);
  check(
    start &&
      start.correlationId === report.requestCorrelationId &&
      start.correlationId !== report.supportId,
    "desktop-browser-report-correlation",
  );
  assertTransientExport(
    events(),
    { scope: "support.report.ui", correlationId: start.correlationId },
    report,
  );
  return { start, report };
}

async function beginBrowserExport(page, supportId) {
  await page.evaluate((id) => {
    const controller = new globalThis.AbortController();
    globalThis.addEventListener("lab-abort", () => controller.abort(), { once: true });
    void globalThis
      .fetch("/api/diagnostics/report", {
        method: "POST",
        headers: { "X-Keiko-CSRF": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ correlationId: id }),
        signal: controller.signal,
      })
      .then((response) => {
        globalThis.document.documentElement.dataset.reportStatus = String(response.status);
      })
      .catch((failure) => {
        globalThis.document.documentElement.dataset.reportAbort = failure.name;
      });
  }, supportId);
}

function workerThread(directory, marker) {
  let recorded;
  try {
    recorded = readFileSync(join(directory, marker), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  check(
    /^[1-9]\d*$/u.test(recorded) && Number.isSafeInteger(Number(recorded)),
    "desktop-report-worker-identity",
  );
  return Number(recorded);
}

async function heldAttempt(page, supportId, events, directory, previous) {
  let attempt;
  let thread;
  await expect
    .poll(async () => {
      const body = page.locator("html");
      const [response, error] = await Promise.all([
        body.getAttribute("data-report-status"),
        body.getAttribute("data-report-abort"),
      ]);
      check(!response && !error, "desktop-report-settled-before-cancel");
      attempt = uiAttempt(events, supportId, previous)?.correlationId;
      thread = workerThread(directory, "held");
      return Boolean(attempt && thread);
    })
    .toBe(true);
  assertHeldReportWorker(thread, workerThread(directory, "exited"));
  return { attempt, thread };
}

async function awaitCancelledReport(events, attempt) {
  await expect
    .poll(() => {
      const owned = events().filter((line) => line.correlationId === attempt);
      check(
        !owned.some((line) => line.op === "support.report.ui.completed"),
        "desktop-cancel-completed",
      );
      const failures = owned.filter((line) => line.op === "support.report.ui.failed");
      check(failures.length <= 1, "desktop-cancel-duplicate-terminal");
      return failures[0]?.extra?.reason === "cancelled";
    })
    .toBe(true);
}

async function cancelJob(page, supportId, events, directory, previous) {
  writeFileSync(join(directory, "armed"), supportId, { flag: "wx", mode: 0o600 });
  await beginBrowserExport(page, supportId);
  const { attempt, thread } = await heldAttempt(page, supportId, events, directory, previous);
  await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event("lab-abort")));
  await expect(page.locator("html")).toHaveAttribute("data-report-abort", "AbortError");
  await expect.poll(() => workerThread(directory, "exited")).toBe(thread);
  await awaitCancelledReport(events, attempt);
  await mustReject("desktop-report-worker-not-held", () =>
    assertHeldReportWorker(thread, workerThread(directory, "exited")),
  );
  return attempt;
}

function assertFreshReport(before, after) {
  check(
    before.start.instanceId !== after.start.instanceId &&
      before.start.correlationId !== after.start.correlationId &&
      before.report.digest !== after.report.digest,
    "desktop-restart-report-reused",
  );
}

async function regenerateReport(desktop, options, failure, events, before, cancelled) {
  const { root, assertReservations } = options;
  await desktop.restart();
  assertReservations();
  const { page } = desktop;
  const supportId = await readSupportId(failure.notice);
  check(supportId === failure.supportId, "desktop-restart-report-selector");
  const latest = await saveReport(
    page,
    { notice: failure.notice, supportId },
    join(root, "quota-restarted.json.gz"),
    "Regenerate report",
  );
  const after = assertBrowserReport(events, latest, [before.start.correlationId, cancelled]);
  assertFreshReport(before, after);
  await mustReject("desktop-restart-report-reused", () => assertFreshReport(before, before));
  await page.reload();
  await page.locator("main.workspace").waitFor();
  return after.report;
}

async function pairedExports(desktop, options, failure, events, assertReservations) {
  const { page } = desktop;
  const { root } = options;
  const { report, value } = await simultaneousExport(
    options,
    failure.supportId,
    "cli-first",
    events,
    async () => {
      const saved = await saveReport(page, failure, join(root, "quota.json.gz"));
      const observed = assertBrowserReport(events, saved);
      assertReservations();
      return observed;
    },
  );
  assertReservations();
  const second = await simultaneousExport(
    options,
    failure.supportId,
    "cli-restart",
    events,
    async () => {
      const cancelled = await cancelJob(
        page,
        failure.supportId,
        events,
        reportGateDirectory(root),
        [value.start.correlationId],
      );
      assertReservations();
      const regenerated = await regenerateReport(
        desktop,
        { root, assertReservations },
        failure,
        events,
        value,
        cancelled,
      );
      assertReservations();
      return regenerated;
    },
  );
  verifyTransientReports(options.artifact, join(root, "offline"), assertReservations, [
    { source: "ui", report: value.report },
    { source: "cli", report },
    { source: "restart", report: second.report },
    { source: "restarted-ui", report: second.value },
  ]);
}

function verifyTransientReports(artifact, cliHome, assertReservations, exports) {
  const projections = exports.map(({ source, report }) => {
    // Each analysis blocks this process. Renew the claims before every one of them.
    assertReservations();
    try {
      return analyze(artifact, report, cliHome);
    } catch (error) {
      const code = failureCode(error);
      if (code === "case-exception") throw error;
      check(false, code + "-" + source);
    }
  });
  const fingerprint = projections[0].incident.defectFingerprint;
  check(
    fingerprint &&
      projections.every(
        ({ incident }) =>
          incident.pin.status === "rejected" && incident.defectFingerprint === fingerprint,
      ),
    "desktop-transient-identity",
  );
}

export async function concurrentExport(desktop, options) {
  const { page } = desktop;
  const { artifact, root, theme } = options;
  const stateDir = join(root, "quota");
  const { frame } = await arrangeChat(page, root, "pressure", theme);
  const store = await incidentStore(artifact, stateDir);
  let observer;
  try {
    const pending = fillQuota(store);
    const { owners, read, renew } = holdAll(store, pending);
    observer = observeReportEvents(join(stateDir, "logs"), store.classifyLine);
    const failure = await failChat(frame);
    const events = observer.read;
    await expect
      .poll(() =>
        events().some(
          (line) =>
            line.op === "client.diagnostic" &&
            line.correlationId === failure.supportId &&
            line.extra?.clientKind === "sse-error",
        ),
      )
      .toBe(true);
    const assertReservations = () => {
      assertOwners(owners, read());
      renew();
    };
    assertReservations();
    await pairedExports(desktop, options, failure, events, assertReservations);
    assertReservations();
    check(store.records().length === 0, "desktop-transient-retained");
    // Simulate a stolen live reservation by retiring only the lab's own claim.
    store.release(pending.slot, owners[pending.slot]);
    await mustReject("desktop-reservation-lost", () => assertOwners(owners, read()));
  } finally {
    observer?.close();
    store.close();
  }
}
