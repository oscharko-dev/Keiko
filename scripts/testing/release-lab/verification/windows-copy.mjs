import { Buffer } from "node:buffer";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { check, failureCode, failureFacts, mustReject } from "../desktop/proof.mjs";
import { evidence, installedVerification, one } from "./installed.mjs";

const kinds = ["typecheck", "lint", "test"];
const copyOp = "editor.verification.windows-step-copy";
const bindingOp = "editor.verification.script-binding";
const manifest = {
  name: "private-copy-proof",
  private: true,
  scripts: { typecheck: "node mark.js", lint: "node lint.js", test: "node --test check.test.js" },
};

// The later scripts can succeed in their expected roles only in the first script's private tree.
function populate(root, folders) {
  writeFileSync(
    join(root, "mark.js"),
    'require("node:fs").writeFileSync("prepared", "yes", { flag: "wx" });',
  );
  const read = (file) =>
    'require("node:assert").equal(require("node:fs").readFileSync("' + file + '", "utf8"), "yes");';
  const marker = 'require("node:fs").writeFileSync("linted", "yes", { flag: "wx" });';
  writeFileSync(join(root, "lint.js"), read("prepared") + marker + "process.exitCode = 1;");
  writeFileSync(join(root, "check.test.js"), read("prepared") + read("linted"));
  const bytes = Buffer.alloc(1024, 97);
  for (let folder = 0; folder < folders; folder += 1) {
    const dir = join(root, "tree", String(folder));
    mkdirSync(dir, { recursive: true });
    for (let index = 0; index < 100; index += 1) writeFileSync(join(dir, String(index)), bytes);
  }
}

function copies(stateDir) {
  // The separately attested keiko-step-node-* runtime has a different lifetime.
  return readdirSync(stateDir).filter((name) => /^keiko-step-[a-zA-Z0-9]{6}$/u.test(name));
}

function partial(stateDir) {
  return copies(stateDir).some((name) => {
    const tree = join(stateDir, name, "tree");
    let folders;
    try {
      folders = readdirSync(tree);
    } catch (error) {
      // The tree is created and removed concurrently with the independent status probe.
      if (error.code === "ENOENT") return false;
      throw error;
    }
    return (
      folders.some((folder) => existsSync(join(tree, folder, "0"))) &&
      (folders.length < 500 || folders.some((folder) => !existsSync(join(tree, folder, "99"))))
    );
  });
}

async function cancelDuringCopy(stateDir, cancel) {
  const started = performance.now();
  while (!partial(stateDir)) {
    check(performance.now() - started < 25000, "partial-copy-unobserved");
    await delay(25);
  }
  const sent = performance.now();
  await cancel();
  return sent;
}

async function watch(peer, active, replies) {
  while (active.running) {
    const started = performance.now();
    const response = await peer.request.get("/api/workspace/state", { timeout: 2000 });
    check(response.ok(), "peer-status-unavailable");
    const elapsed = Math.ceil(performance.now() - started);
    replies.push({ elapsed, duringCopy: active.running && partial(active.stateDir) });
    await delay(Math.max(0, 250 - elapsed));
  }
}

async function measure(session, peer, root, stop) {
  const { run, stateDir } = session;
  const active = { running: true, stateDir };
  const replies = [];
  let fault;
  const monitor = watch(peer, active, replies).catch((error) => {
    fault = error;
  });
  let sample;
  try {
    const interrupt = stop ? (cancel) => cancelDuringCopy(stateDir, cancel) : undefined;
    sample = await run(root, kinds, interrupt);
    check(
      copies(stateDir).length === 0 &&
        !existsSync(join(root, "prepared")) &&
        !existsSync(join(root, "linted")),
      "private-cleanup",
    );
  } finally {
    active.running = false;
    await monitor;
  }
  if (fault) throw fault;
  return { ...sample, replies };
}

async function drive(session) {
  const { desktop, project } = session;
  const peer = await desktop.context.newPage();
  await peer.goto("/");
  const small = await project("small", manifest, (root) => populate(root, 0));
  const baseline = await measure(session, peer, small, false);
  const large = await project("large", manifest, (root) => populate(root, 500));
  const full = await measure(session, peer, large, false);
  const cancelled = await measure(session, peer, large, true);
  const repeat = await measure(session, peer, large, false);
  return { baseline, full, cancelled, repeat };
}

function responsiveness({ replies }) {
  const ordered = replies.map(({ elapsed }) => elapsed).toSorted((a, b) => a - b);
  const maxMs = ordered.at(-1);
  check(ordered.length > 0 && maxMs < 2000, "peer-stalled");
  const duringCopy = replies.filter((reply) => reply.duringCopy).length;
  return {
    probes: ordered.length,
    duringCopy,
    p50Ms: ordered[Math.floor(ordered.length / 2)],
    maxMs,
  };
}

function verifySteps(result) {
  check(
    result.state === "completed" &&
      result.isolationBackend === "windows-appcontainer" &&
      result.isolationAvailable === true &&
      result.completeness === "complete" &&
      result.loss === "none",
    "step-isolation",
  );
  check(
    result.stepCount === 3 && result.passedCount === 2 && result.failedCount === 1,
    "step-counts",
  );
  check(
    result.typecheckStatus === "passed" &&
      result.testStatus === "passed" &&
      result.lintStatus === "failed" &&
      result.verificationStatus === "failed",
    "step-verdicts",
  );
}

function timings(result) {
  const fields = [
    "probeDurationMs",
    "supervisorAttestationMs",
    "stepNodeAttestationMs",
    "outsideStepsMs",
    "stepCopyCleanupMs",
  ];
  for (const field of fields) {
    check(Number.isSafeInteger(result[field]) && result[field] >= 0, "missing-step-timing");
  }
  return Object.fromEntries(fields.map((field) => [field, result[field]]));
}

function completed(rows, sample, minimum) {
  check(sample.terminal === "run-completed", "incomplete-check");
  const result = one(
    evidence(rows, sample, "editor.verification.execute").filter(
      (row) => row.state === "completed",
    ),
  );
  verifySteps(result);
  const copy = one(evidence(rows, sample, copyOp));
  check(
    copy.outcome === "copied" &&
      copy.copiedEntryCount >= minimum &&
      copy.completeness === "complete" &&
      copy.loss === "none" &&
      copy.vanishedEntryCount === 0 &&
      Number.isSafeInteger(copy.durationMs) &&
      copy.durationMs >= 0,
    "incomplete-copy",
  );
  return {
    ...responsiveness(sample),
    ...timings(result),
    copies: 1,
    entries: copy.copiedEntryCount,
    copyMs: copy.durationMs,
  };
}

function interrupted(rows, sample) {
  const cancelMs = Math.ceil(sample.ended - sample.observations);
  check(
    sample.terminal === "run-cancelled" && cancelMs >= 0 && cancelMs < 2000,
    "late-cancellation",
  );
  const result = one(
    evidence(rows, sample, "editor.verification.execute").filter(
      (row) => row.state === "completed",
    ),
  );
  check(
    result.verificationStatus === "cancelled" &&
      result.cancelledCount > 0 &&
      result.passedCount === 0 &&
      result.failedCount === 0 &&
      result.completeness === "complete" &&
      result.loss === "none",
    "incomplete-stop",
  );
  check(evidence(rows, sample, copyOp).length === 0, "copy-finished-after-stop");
  check(evidence(rows, sample, bindingOp).length === 0, "script-after-stop");
  return { ...responsiveness(sample), cancelMs, copies: 0 };
}

async function assess({ baseline, full, cancelled, repeat }, rows) {
  check(
    new Set([baseline, full, cancelled, repeat].map((run) => run.correlation)).size === 4,
    "reused-correlation",
  );
  const control = completed(rows, baseline, 4);
  const first = completed(rows, full, 50000);
  const stopped = interrupted(rows, cancelled);
  const again = completed(rows, repeat, 50000);
  check(first.duringCopy > 0 && again.duringCopy > 0, "peer-during-copy");
  check(first.entries === again.entries && first.entries > control.entries, "tree-size");
  const duplicate = one(evidence(rows, full, copyOp));
  await mustReject("missing-or-duplicate-operation", () =>
    completed([...rows, duplicate], full, 50000),
  );
  const late = { op: bindingOp, correlationId: cancelled.correlation, outcome: "bound" };
  await mustReject("script-after-stop", () => interrupted([...rows, late], cancelled));
  await mustReject("peer-stalled", () => responsiveness({ replies: [{ elapsed: 2000 }] }));
  return { control, first, stopped, again, negativeControl: "passed" };
}

try {
  check(process.platform === "win32" && process.argv.length === 3, "windows-install-required");
  const report = await installedVerification(process.argv[2], {}, drive, assess);
  process.stdout.write(JSON.stringify({ ...report, status: "passed" }) + "\n");
} catch (error) {
  process.stderr.write("FAIL FU-1218-04.1 " + failureCode(error) + failureFacts(error) + "\n");
  process.exitCode = 1;
}
