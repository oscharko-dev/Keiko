// Upgrade lab (#4956): the scenarios of one start version. Every start uses the sandbox's one port
// and one browser profile, for the old and for the new version alike, so browser-stored settings
// can survive at all (oscharko's approval, change 1).
//
//   clean         old: seed, clean stop -> snapshot -> new: verify, clean stop
//   second-start  new again on the same data: verify what the first new start left
//   damage/<kind> restore the snapshot, plant one damage, new: verify (the negative control)
//   unclean       a second sandbox: old: seed, killed -> new: verify, clean stop
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  DAMAGE_KINDS,
  evaluateCase,
  plantDamage,
  restoreSnapshot,
  takeSnapshot,
} from "./damage.mjs";
import { readExpected, seedThroughUi, seededNames, writeFixtures } from "./seed.mjs";
import { openPairedBrowser } from "./session/browser.mjs";
import { startKeiko } from "./session/keiko-process.mjs";
import { BenchError } from "./session/bench-error.mjs";
import { createSandbox } from "./session/sandbox.mjs";
import { verifyThroughUi } from "./verify.mjs";

/**
 * Appends to a sandbox log for a person. A log that cannot be written never costs the run its
 * result or its cleanup: the line then goes to the console.
 */
function appendLog(sandbox, name, line) {
  try {
    appendFileSync(join(sandbox.logDir, name), line);
  } catch {
    process.stderr.write(`[upgrade-lab] ${line}`);
  }
}

/**
 * After a failed step: the page as it was, for a person, then the browser and the server stopped.
 * Every cleanup step that fails is written to the sandbox's `logs/failure.log`, never dropped: a
 * process or port left behind must be visible there.
 */
function failureNote(sandbox, step) {
  return (error) => appendLog(sandbox, "failure.log", `${step}: ${inspect(error, { depth: 4 })}\n`);
}

async function cleanUpAfterFailure({ browser, server, sandbox }) {
  const note = (step) => failureNote(sandbox, step);
  await browser?.page
    .screenshot({ path: join(sandbox.logDir, "failure.png"), fullPage: true })
    .catch(note("screenshot"));
  await browser?.close().catch(note("browser close"));
  await server.stopUnclean().catch(note("unclean stop"));
}

/** One start of `side` (`{ artifact, adapter }`): start, pair, `action(page)`, close, stop. */
async function withKeiko({ side, sandbox, port, fixtures, stop }, action) {
  const server = await startKeiko({
    artifact: side.artifact,
    sandbox,
    port,
    secretChannel: side.adapter.secretChannel,
  });
  let browser;
  let run;
  try {
    browser = await openPairedBrowser({
      origin: server.origin,
      launcherSecret: sandbox.launcherSecret,
      profileDir: sandbox.profileDir,
      pairingRequired: side.adapter.pairingRequired,
      proxyUrl: sandbox.env.HTTPS_PROXY,
      beforeFirstNavigation: (_page, context) =>
        side.adapter.ui.installNativeDialog(context, () => fixtures.podFiles),
    });
    const value = await action(browser.page);
    run = { value, pairedVia: browser.pairedVia, blocked: browser.blockedRequests() };
  } catch (error) {
    await cleanUpAfterFailure({ browser, server, sandbox });
    throw error;
  }
  // The profile is closed before the server stops, so the next start finds it unlocked. A close
  // that fails still stops the server, so no Keiko outlives the lab.
  try {
    await browser.close();
  } catch (error) {
    await server.stopUnclean().catch(failureNote(sandbox, "unclean stop"));
    throw error;
  }
  const exited = stop === "clean" ? await server.stopClean() : await server.stopUnclean();
  return { ...run, exited: { stop, code: exited.code } };
}

function startRecord(label, run) {
  return {
    start: label,
    pairedVia: run.pairedVia,
    stop: run.exited,
    volatile: { blockedBrowserRequests: run.blocked },
  };
}

async function seedAndRead({ from, mock }, page, fixtures) {
  try {
    await seedThroughUi({
      page,
      adapter: from.adapter,
      mockBaseUrl: mock.baseUrl,
      fixtures,
      markedRequests: mock.markedRequests,
    });
    return await readExpected({ page, adapter: from.adapter });
  } catch (error) {
    throw new BenchError("seed", `seeding ${from.label} through its interface failed`, {
      cause: error,
    });
  }
}

/**
 * A model mock that stopped makes every model use fail: that would read as a seed failure or a
 * loss, but proves nothing about Keiko.
 */
function mockLost(mock, during, cause) {
  if (mock.alive?.() !== false) return undefined;
  return new BenchError("service-lost", `the model mock stopped during ${during}`, { cause });
}

async function seedOld(context, sandbox, port, stop) {
  const { from, mock } = context;
  context.progress(`${from.label}: seed (${stop} stop)`);
  const fixtures = writeFixtures(sandbox);
  let run;
  try {
    run = await withKeiko({ side: from, sandbox, port, fixtures, stop }, (page) =>
      seedAndRead(context, page, fixtures),
    );
  } catch (error) {
    throw mockLost(mock, `the ${stop} seed of ${from.label}`, error) ?? error;
  }
  return { fixtures, expected: run.value, record: startRecord(`${from.label}:seed`, run) };
}

// A new version that cannot start, answer or pair on the old data, or that crashes on its way down,
// may show the upgrade defect itself: these get reasons of their own.
const TARGET_REASONS = Object.freeze({
  start: "target-start",
  readiness: "target-start",
  pairing: "target-start",
  "stop-clean": "target-stop",
});

/** The error to report for a failed start of the new version. */
function targetFailure({ to, from }, label, error) {
  const reason = error instanceof BenchError ? TARGET_REASONS[error.reason] : undefined;
  if (reason === undefined) return error;
  const what = reason === "target-start" ? "did not start" : "did not stop cleanly";
  return new BenchError(
    reason,
    `${to.label} ${what} in the ${label} start after ${from.label}: ${error.message}`,
    { cause: error },
  );
}

/**
 * One start of the new version. `job.publish(checks)` hears its checks as soon as they are computed,
 * before the browser closes and the server stops: a version that loses data and then crashes on its
 * way down keeps the loss in the result.
 */
async function verifyNew(context, job) {
  const { to, from, mock } = context;
  context.progress(`${from.label} -> ${to.label}: ${job.label}`);
  const counted = { readinessAtStart: mock.readinessRequests(), chatAtStart: mock.chatRequests() };
  let run;
  try {
    run = await verifyStart(context, { ...job, ...counted });
  } catch (error) {
    throw mockLost(mock, job.label, error) ?? targetFailure(context, job.label, error);
  }
  const lost = mockLost(mock, job.label);
  if (lost !== undefined) throw lost;
  return { ...run.value, record: startRecord(`${to.label}:${job.label}`, run) };
}

function verifyStart(context, job) {
  const { sandbox, port, fixtures, expected, label, readinessAtStart, chatAtStart } = job;
  const { to, from, mock } = context;
  return withKeiko({ side: to, sandbox, port, fixtures, stop: "clean" }, async (page) => {
    const verified = await verifyThroughUi({
      page,
      adapter: to.adapter,
      expected,
      missing: from.adapter.missing,
      readinessRequests: mock.readinessRequests,
      chatRequests: mock.chatRequests,
      markedRequests: mock.markedRequests,
      readinessAtStart,
      chatAtStart,
      mockBaseUrl: mock.baseUrl,
      report: async (check, phase, detail) => {
        const log = (line) => appendLog(sandbox, `verify-${label}.log`, `${line}\n`);
        log(`${check} ${phase}: ${inspect(detail, { depth: 4 })}`);
        if (phase !== "lost" && phase !== "before-recovery") return;
        const name = phase === "lost" ? check : `${check}-before-recovery`;
        await page
          .screenshot({ path: join(sandbox.logDir, `verify-${label}-${name}.png`) })
          .catch((error) => log(`screenshot: ${String(error)}`));
      },
    });
    // Checks made while the model mock was gone prove nothing: `verifyNew` ends as `service-lost`.
    // A mock that stops only after them leaves them valid.
    if (mockLost(mock, label) === undefined) job.publish(verified.checks);
    return verified;
  });
}

/** Runs the negative control into `cases`, one planted damage after the other. */
async function damageCases(context, clean, cases) {
  for (const kind of Object.keys(DAMAGE_KINDS)) {
    if (context.from.adapter.missing[kind] !== undefined) {
      // The start version never had this item: nothing to damage, nothing to prove.
      cases.push({ kind, outcome: "not-applicable", removedRecords: 0, checks: [] });
      continue;
    }
    restoreSnapshot(clean.sandbox, clean.snapshotDir);
    const removed = plantDamage({
      kind,
      adapter: context.from.adapter,
      sandbox: clean.sandbox,
      seeded: clean.seeded,
    });
    const publish = (checks) => {
      const outcome = evaluateCase({ kind, clean: clean.checks, damaged: checks });
      cases.push({ kind, outcome, removedRecords: removed, checks });
    };
    await verifyNew(context, { ...clean, label: `damage-${kind}`, publish }); // NOSONAR typescript:S9382 -- one sandbox, cases run in order
  }
}

/** The clean sandbox: seed, clean stop, snapshot, then the new version twice and the damages. */
async function cleanScenarios(context, section) {
  const { from, root } = context;
  const port = await context.reservePort();
  const sandbox = createSandbox({ root, label: `${from.label}-clean`, proxyUrl: context.proxyUrl });
  const seeded = await seedOld(context, sandbox, port, "clean");
  section.starts.push(seeded.record);
  const snapshotDir = join(root, `${from.label}-snapshot`);
  takeSnapshot(sandbox, snapshotDir);
  const base = { sandbox, port, fixtures: seeded.fixtures };
  const publish = (label) => (checks) => {
    section.scenarios[label] = checks;
  };
  const clean = await verifyNew(context, {
    ...base,
    expected: seeded.expected,
    label: "clean",
    publish: publish("clean"),
  });
  section.starts.push(clean.record);
  const second = await verifyNew(context, {
    ...base,
    expected: clean.nextExpected,
    label: "second-start",
    publish: publish("second-start"),
  });
  section.starts.push(second.record);
  if (!context.negativeControl) return;
  const damage = { ...base, snapshotDir, checks: clean.checks, expected: seeded.expected };
  await damageCases(
    context,
    { ...damage, seeded: seededNames(seeded.fixtures) },
    section.negativeControl,
  );
}

/** A second sandbox: the old version is killed after its seed, then the new version starts once. */
async function uncleanScenario(context, section) {
  const { from, root } = context;
  const sandbox = createSandbox({
    root,
    label: `${from.label}-unclean`,
    proxyUrl: context.proxyUrl,
  });
  const port = await context.reservePort();
  const killed = await seedOld(context, sandbox, port, "unclean");
  section.starts.push(killed.record);
  const unclean = await verifyNew(context, {
    sandbox,
    port,
    fixtures: killed.fixtures,
    expected: killed.expected,
    label: "unclean",
    publish: (checks) => {
      section.scenarios.unclean = checks;
    },
  });
  section.starts.push(unclean.record);
}

/**
 * Runs every scenario of one start version and returns its section of the result. The section is
 * handed to `publish(section)` before the first step and filled as soon as a start's checks are
 * computed, so a later failure, that start's own stop included, keeps every scenario and damage case
 * that was already verified, its losses included.
 */
export async function runStartVersion(context) {
  const { from } = context;
  const section = {
    from: from.label,
    productVersion: from.artifact.productVersion,
    adapter: from.adapter.id,
    build: from.artifact.build,
    scenarios: {},
    negativeControl: [],
    starts: [],
  };
  context.publish?.(section);
  await cleanScenarios(context, section);
  await uncleanScenario(context, section);
  return section;
}
