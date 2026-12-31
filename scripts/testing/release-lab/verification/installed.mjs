import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { logRows } from "../chat/draft-evidence.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check } from "../desktop/proof.mjs";
import { installed, requireUnchangedInstallations, scratch } from "../qualification/installed.mjs";

const route = "/api/editor/verification";
const headers = { "X-Keiko-CSRF": "1" };

// Only register a newly created disposable project. Never grant a caller-provided path.
async function register(page, projectId) {
  const project = await page.request.post("/api/projects", {
    headers,
    data: { path: projectId, name: "Verification proof" },
  });
  check(project.ok(), "register-fixture");
  const trust = await page.request.post(route + "/trust", { headers, data: { projectId } });
  check(trust.status() === 200, "select-fixture");
}

async function observe(page) {
  await page.goto("/");
  await page.evaluate((path) => {
    const source = new globalThis.EventSource(path);
    const events = [];
    globalThis.verificationProof = { events, lost: false };
    source.onerror = () => {
      globalThis.verificationProof.lost = true;
      source.close();
    };
    for (const kind of ["run-started", "run-completed", "run-cancelled", "run-failed"]) {
      source.addEventListener("verification:" + kind, ({ data }) => {
        const { runId, kind: observed } = JSON.parse(data);
        events.push({ runId, kind: observed, at: Date.now() });
      });
    }
    return new Promise((resolve, reject) => {
      source.addEventListener("ready", () => resolve(true), { once: true });
      source.addEventListener("error", () => reject(new Error("stream-lost")));
    });
  }, route + "/events");
}

async function terminal(page, id) {
  await page.waitForFunction((runId) => {
    const { events, lost } = globalThis.verificationProof;
    return lost || events.some((row) => row.runId === runId && row.kind !== "run-started");
  }, id);
  const { events, lost } = await page.evaluate(() => globalThis.verificationProof);
  const matching = events.filter((row) => row.runId === id);
  check(!lost && matching.length === 2 && matching[0].kind === "run-started", "run-stream");
  return matching[1].kind;
}

async function refusal(reply) {
  try {
    return (await reply.json()).error?.code ?? "none";
  } catch {
    return "no-json";
  }
}

/**
 * Asks Keiko to stop a run. A refusal names its HTTP status, its error code, the run's age when the
 * request left, how long the answer took, and the run's end with its age as the page saw it, or
 * `unseen`. An end before the request left means that this program asked too late. All ages use
 * this computer's clock.
 */
export async function cancelRun(page, runId, startedAt, now = Date.now) {
  const sent = now();
  const reply = await page.request.delete(route + "/runs/" + encodeURIComponent(runId), {
    headers,
  });
  const answered = now();
  if (reply.status() === 200 && (await reply.json()).ok === true) return;
  const code = reply.status() === 200 ? "not-ok" : await refusal(reply);
  const ended = await page.evaluate(
    (id) =>
      globalThis.verificationProof.events.find(
        (row) => row.runId === id && row.kind !== "run-started",
      ),
    runId,
  );
  check(false, "cancel-refused", {
    facts: {
      status: reply.status(),
      code,
      sentMs: sent - startedAt,
      answerMs: answered - sent,
      ended: ended?.kind ?? "unseen",
      endedMs: ended === undefined ? "unseen" : ended.at - startedAt,
    },
  });
}

async function verify(page, projectId, kinds, during) {
  const response = await page.request.post(route + "/runs", {
    headers,
    data: { projectId, kinds, requestId: randomUUID() },
  });
  const correlation = response.headers()["x-keiko-correlation-id"];
  check(response.status() === 200 && correlation, "start-verification");
  const { runId } = await response.json();
  check(typeof runId === "string" && runId.length > 0, "missing-run");
  const startedAt = Date.now();
  const cancel = () => cancelRun(page, runId, startedAt);
  const observations = await during?.(cancel);
  const outcome = await terminal(page, runId);
  return { correlation, observations, terminal: outcome, ended: performance.now() };
}

async function exercise(root, artifact, options, drive) {
  const stateDir = join(root, "state");
  const desktop = await startInstalledDesktop({ ...options, artifact, stateDir });
  try {
    await observe(desktop.page);
    const run = (projectId, kinds, during) => verify(desktop.page, projectId, kinds, during);
    const project = async (name, manifest, populate) => {
      const folder = realpathSync(mkdirSync(join(root, name), { recursive: true }));
      writeFileSync(join(folder, "package.json"), JSON.stringify(manifest), { flag: "wx" });
      await populate(folder);
      await register(desktop.page, folder);
      return folder;
    };
    const samples = await drive({ desktop, stateDir, run, project });
    return { samples, stateDir };
  } finally {
    await desktop.stop();
  }
}

export async function installedVerification(record, options, drive, assess) {
  const candidate = installed(record);
  check(candidate.subject.from === "npm", "installed-npm-required");
  const report = await scratch(async (root) => {
    const { samples, stateDir } = await exercise(root, candidate.artifact, options, drive);
    const rows = logRows(stateDir);
    return assess(samples, rows);
  });
  requireUnchangedInstallations(candidate);
  return { candidate: candidate.subject.payloadSha256, ...report };
}

export function evidence(rows, sample, op) {
  return rows.filter((row) => row.correlationId === sample.correlation && row.op === op);
}

export function one(rows) {
  check(rows.length === 1, "missing-or-duplicate-operation");
  return rows[0];
}
