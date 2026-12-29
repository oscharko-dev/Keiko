import { fixtureManifest } from "./fixture.mjs";
import { createHash } from "node:crypto";
import { OPENCODE_PINNED_VERSION } from "../../../packages/keiko-contracts/dist/opencode-runtime-pins.js";
import { assertNpmRuntimeAdmission } from "../../lib/customer-shape-evidence.mjs";
import { product, notice } from "./browser.mjs";
import { journey, task } from "./journey.mjs";

export function assertIdentity(identity) {
  if (
    identity.packed !== true ||
    ![identity.digest, identity.backend, identity.runtime.sha256].every((digest) =>
      /^[a-f0-9]{64}$/u.test(digest),
    )
  )
    throw new Error("packed");
  if (
    identity.pin !== "1.1.12" ||
    identity.runtime.version !== identity.pin ||
    identity.runtime.opencodeVersion !== OPENCODE_PINNED_VERSION
  )
    throw new Error("runtime");
}

// Pairing denial counters are coalesced. Read the closed window after clean shutdown.
function verifyBrowser(observed, lines, check) {
  const refused = lines.some(
    (entry) => entry.op === "coding-app-session.pairing.denied" && entry.unconfinedRunCount > 0,
  );
  const [during, verdict, live] = observed;
  check("browser", [during, verdict === "declined" && refused ? "unconfined-run" : verdict, live]);
}

// One wait of the first run, and one grant for exactly the manifest the fixture wrote.
function trustedFixtureOnce(waits, grants, runId) {
  const basis = createHash("sha256").update(fixtureManifest).digest("hex");
  return (
    waits.length === 1 &&
    waits[0].runId === runId &&
    grants.length === 1 &&
    grants[0].manifestDigest === basis
  );
}
export function verifyPrompts(turns, lines, check, mode) {
  const [first, held, later, probe] = turns;
  const assigned = new Set(turns.map((turn) => turn.id));
  const entries = lines.filter(
    (line) => line.op === "coding-runtime.run.operator-decision" && assigned.has(line.runId),
  );
  if (entries.some((entry) => entry.decision === "run-without-sandbox"))
    throw new Error("packagePrompt");
  const waits = entries.filter(
    (line) => line.decision === "workspace-script-trust" && line.state === "waiting",
  );
  const grants = lines.filter((line) => line.op === "workspace-script-trust.granted");
  if (mode.id !== "supervised-coding") {
    check("trust", [
      first.prompts,
      held.prompts + later.prompts + (probe?.prompts ?? 0),
      waits.length + grants.length,
    ]);
    return;
  }
  const expected = trustedFixtureOnce(waits, grants, first.id);
  check("trust", [
    first.prompts,
    held.prompts + later.prompts + (probe?.prompts ?? 0),
    expected ? first.trustBefore : 0,
  ]);
}

function verifyRuntime(id, lines, check, target = "windows-x64") {
  let admitted = false;
  try {
    assertNpmRuntimeAdmission(lines, target, id);
    admitted = true;
  } finally {
    check("installed", admitted);
  }
}

function verifyScope(run, ctx, mode, report) {
  report.check("policy", run.turn.completed === 1 && run.turn.finished);
  report.shellEvidence = run.turn.calls[0].marker;
  report.probe = { count: run.decided.size, prompts: run.prompts, mode: [...run.authorities] };
  report.check(
    "policyMode",
    run.authorities.size === 1 &&
      run.authorities.has(mode.id) &&
      ctx.helperQuestions === 0 &&
      run.prompts === 0 &&
      run.decided.size === Number(mode.id !== "autonomous-delivery"),
  );
}

export async function execute(input, report) {
  if (!input.baseline) report.stage = input.initial ? "notice" : "restart";
  delete report.probeState;
  const { observed, lines } = await product(input, async (ctx) => {
    ctx.record = report;
    if (!input.baseline)
      await report.measure(input.initial ? "notice" : "restart", () =>
        notice(ctx, input.initial, report),
      );
    if (input.resume) return input.resume(ctx);
    report.stage = "workbench";
    const result = await journey(ctx, report);
    if (process.platform === "win32") {
      report.stage = "policy";
      const probe = await report.measure("policy", () => task(ctx, "policy"));
      verifyScope(probe, ctx, input.mode, report);
      result.trust.push({ id: probe.id, prompts: probe.prompts, trustBefore: probe.trustBefore });
    }
    return result;
  });
  if (!input.resume) {
    verifyRuntime(observed.firstId, lines, report.check, input.target);
    if (process.platform === "win32") verifyBrowser(observed.browser, lines, report.check);
    if (process.platform === "win32")
      verifyPrompts(observed.trust, lines, report.check, input.mode);
  }
  return observed;
}
