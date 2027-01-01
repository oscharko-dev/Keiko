// Exercise the installed server's commit review, failure ledger and draft delivery locally.
// Run with the candidate's bundled Node. Inputs are synthetic completed verification reports.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const runId = "installed-checks";
const tree = "7".repeat(64);
const web = "packages/web";
const api = "packages/api";

function installedServer(root, version) {
  const payload = realpathSync(root);
  ok(!process.env.NODE_PATH && !process.env.NODE_OPTIONS && !process.env.NODE_COMPILE_CACHE);
  const node = process.platform === "win32" ? "node.exe" : "bin/node";
  equal(realpathSync(process.execPath), realpathSync(join(payload, "runtime", "node", node)));
  const server = join(payload, "app", "node_modules", "@oscharko-dev", "keiko-server");
  equal(realpathSync(server), server);
  equal(realpathSync(join(server, "package.json")), join(server, "package.json"));
  const manifest = JSON.parse(readFileSync(join(server, "package.json"), "utf8"));
  equal(manifest.name, "@oscharko-dev/keiko-server");
  equal(manifest.version, version);
  return (name) => {
    const file = join(server, "dist", "gitDelivery", name + ".js");
    equal(realpathSync(file), file);
    return import(pathToFileURL(file).href);
  };
}

function report(status, startedAtMs) {
  const exitCode = status === "passed" ? 0 : 1;
  return {
    startedAtMs,
    overallStatus: status,
    results: [{ kind: "test", status, exitCode, durationMs: 1 }],
  };
}

function checkRefusal({ OpenFailedChecks }) {
  const ledger = new OpenFailedChecks();
  const state = { candidate: undefined, checkout: "fixture", runId, editRevision: 1 };
  function scope(packageDir) {
    return { packageDir, targetOf: () => packageDir };
  }
  equal(ledger.recordRed(report("failed", 1), scope(web), state, 2), true);
  ledger.recordPassed(report("passed", 3), scope(api), state);
  deepStrictEqual(ledger.openPackages(state), [{ kind: "test", packageDir: web }]);
  ledger.recordPassed(report("passed", 5), scope(web), state);
  deepStrictEqual(ledger.open(state), []);
}

function checkReview(checks) {
  const covered = new checks.CoveredChecks();
  for (const dir of [web, api, api]) covered.pass(runId, tree, report("passed", 3), dir);
  deepStrictEqual(covered.list(runId, tree), [
    { kind: "test", packageDir: web },
    { kind: "test", packageDir: api },
  ]);
  deepStrictEqual(covered.list(runId, "9".repeat(64)), []);
  covered.fail(report("failed", 5));
  deepStrictEqual(covered.list(runId, tree), []);
}

// The candidate resolves the committed receipt and calls the evidence store itself.
function successfulReceipt() {
  return {
    schemaVersion: "1",
    runId,
    proposalId: "commit-7f3a",
    envelopeDigest: "1".repeat(64),
    runtimeAuthorityDigest: "2".repeat(64),
    workspaceDigest: "3".repeat(64),
    repositoryDigest: "4".repeat(64),
    baseSha: "5".repeat(40),
    parentSha: "5".repeat(40),
    stagedTreeDigest: tree,
    verificationEvidenceId: "verification-" + "a".repeat(40),
    messageDigest: "7".repeat(64),
    recordedAt: "2026-09-11T08:26:35.000Z",
    status: "succeeded",
    reason: "completed",
    headSha: "b".repeat(40),
    committedTreeDigest: tree,
  };
}

// Only the two local reads are supplied by the fixture. A different HEAD must lose both rows.
function loadReceipt(delivery, history, headSha) {
  const receipt = successfulReceipt();
  const binding = {
    runId,
    workspaceDigest: receipt.workspaceDigest,
    runtimeAuthorityDigest: receipt.runtimeAuthorityDigest,
    envelopeDigest: receipt.envelopeDigest,
    remoteDigest: receipt.repositoryDigest,
    verifiedCommitProposalId: receipt.proposalId,
    baseSha: receipt.baseSha,
    headSha,
  };
  const snapshot = {
    runId,
    authorityDigest: receipt.runtimeAuthorityDigest,
    verifiedCommitResult: receipt,
  };
  const events = [];
  const evidence = JSON.stringify({ schemaVersion: "1", checks: history });
  const result = delivery.readDraftDeliveryChecks({
    snapshots: { get: (id) => (id === runId ? snapshot : undefined) },
    evidenceStore: { get: (id) => (id === receipt.verificationEvidenceId ? evidence : undefined) },
    record: { binding },
    correlationId: "installed-checks",
    activityLog: { write: (event) => events.push(event) },
  });
  equal(events.length, 1);
  equal(events[0].op, "git.draft-checks");
  equal(events[0].correlationId, "installed-checks");
  equal(events[0].extra.state, result.status);
  if (result.status === "listed") {
    equal(result.committedTreeDigest, tree);
    equal(result.evidenceId, receipt.verificationEvidenceId);
    equal(result.headSha, receipt.headSha);
  } else {
    equal(result.reason, "receipt-missing");
  }
  return delivery.renderDraftDeliveryChecks(result);
}

function checkDelivery(checks, delivery) {
  let history = checks.EMPTY_VERIFICATION_CHECK_HISTORY;
  for (const [index, dir] of [web, api].entries()) {
    const record = checks.verificationCheckRecord(report("passed", index + 1), tree, dir);
    history = checks.appendVerificationCheck(history, record);
  }
  const read = (records) =>
    checks.verificationCheckHistoryFromEvidence(
      JSON.stringify({ schemaVersion: "1", checks: { ...history, records } }),
    );
  const recovered = read(history.records);
  deepStrictEqual(
    recovered.records.map((record) => record.packageDir),
    [web, api],
  );
  const unsafe = [{ ...history.records[0], packageDir: "../outside" }];
  equal(read(unsafe), undefined);
  const result = loadReceipt(delivery, history, "b".repeat(40));
  equal(loadReceipt(delivery, history, "c".repeat(40)).rowCount, 0);
  equal(result.rowCount, 2);
  for (const dir of [web, api]) {
    const row = ["tests", "`" + dir + "`", "passed", "0", "1 ms", "committed change"];
    ok(result.markdown.split("\n").includes("| " + row.join(" | ") + " |"));
  }
}

let phase = "installed-server";
try {
  const [, , root, version] = process.argv;
  ok(["win32", "darwin"].includes(process.platform) && root && version);
  const load = installedServer(root, version);
  const checks = await load("verificationChecks");
  const failures = await load("openFailedChecks");
  const delivery = await load("draftDeliveryChecks");
  phase = "failed-package";
  checkRefusal(failures);
  phase = "proposal";
  checkReview(checks);
  phase = "draft";
  checkDelivery(checks, delivery);
  process.stdout.write(
    "PASS checks=2 unrelatedPassHeld=true changedTreeEmpty=true invalidEvidenceRefused=true\n",
  );
} catch {
  process.stderr.write("FAIL phase=" + phase + "\n");
  process.exitCode = 1;
}
