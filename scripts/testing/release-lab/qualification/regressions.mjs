import { join } from "node:path";
import { check, mustReject } from "../desktop/proof.mjs";
import { header, readJson, repo } from "./installed.mjs";
import { inventory, reconcile } from "./selection.mjs";
import { namesConcreteTitle } from "../journey-match.mjs";
import { product } from "./desktop-pair.mjs";
import { playwright } from "./playwright.mjs";

function obligations(catalogue) {
  const links = new Map();
  for (const entry of catalogue.journeys) {
    for (const issue of entry.userFindings) {
      check(Number.isSafeInteger(issue) && issue > 0, "invalid-finding");
      const goals = links.get(issue) ?? [];
      goals.push(entry);
      links.set(issue, goals);
    }
  }
  check(links.size > 0, "no-findings");
  return links;
}

function calibrated(receipt, issue, version) {
  check(
    receipt?.kind === "pdf-regression" &&
      receipt.schemaVersion === 1 &&
      receipt.issue === issue &&
      issue === 4757,
    "unknown-calibration",
  );
  check(
    receipt.labVersion === version && receipt.platform === process.platform,
    "stale-calibration",
  );
  check(
    receipt.status === "passed" && receipt.passed === true && receipt.negativeControl === "passed",
    "unproved-regression",
  );
  checkPair(receipt);
}

function checkPair(receipt) {
  product(receipt.affected);
  product(receipt.fixed);
  check(
    receipt.browser === "chromium" &&
      receipt.model === "mock-loopback" &&
      receipt.arch === process.arch,
    "wrong-probe",
  );
  check(
    receipt.affected.version === "1.5.15" && receipt.fixed.version === "1.5.18",
    "release-pair",
  );
  check(receipt.affected.from === "npm" && receipt.fixed.from === "npm", "unpublished-pair");
  check(
    receipt.affected.sha256 !== receipt.fixed.sha256 &&
      receipt.affected.integrity !== receipt.fixed.integrity &&
      receipt.affected.payloadSha256 !== receipt.fixed.payloadSha256,
    "same-package",
  );
}

function linked(goals, variant) {
  return goals.every((goal) =>
    goal.cases.some(
      (reference) =>
        reference.spec === variant.file && namesConcreteTitle(reference.title, variant.title),
    ),
  );
}

export function findingReport(catalogue, all, receipts, version, candidate) {
  const required = obligations(catalogue);
  const discovered = [...inventory(all).values()];
  const byIssue = new Map(receipts.map((receipt) => [receipt.issue, receipt]));
  check(
    byIssue.size === receipts.length && [...byIssue.keys()].every((id) => required.has(id)),
    "extraneous-control",
  );
  return [...required].map(([issue, goals]) => {
    const candidates = discovered.filter(
      (row) =>
        row.title.startsWith("uf-" + String(issue) + " ") && row.test.expectedStatus === "passed",
    );
    const named = candidates.length === 1 && linked(goals, candidates[0]);
    const receipt = byIssue.get(issue);
    if (receipt) calibrated(receipt, issue, version);
    const bound = named && receipt?.id === candidates[0].id;
    const candidatePassed =
      named && candidate?.id === candidates[0].id && candidate.passed === true;
    return { issue, named, calibrated: bound, candidatePassed, proved: bound && candidatePassed };
  });
}

export function candidateProof(all, selected, result) {
  const cases = inventory(selected);
  check(cases.size === 1, "ambiguous-regression");
  const [target] = cases.values();
  check(
    target.file === "user-findings.spec.ts" && target.title.startsWith("uf-4757 "),
    "wrong-regression",
  );
  return { id: target.id, passed: reconcile({ all, selected, ...result }).success };
}

async function currentPdf(artifact, all) {
  const options = { spec: "user-findings.spec.ts", grep: "uf-4757" };
  const selected = (await playwright(artifact, { ...options, list: true })).report;
  return candidateProof(all, selected, await playwright(artifact, options));
}

// Without a calibration receipt nothing is proved, and there is nothing to alter either.
export async function rejectStaleCalibration(receipts, report) {
  if (receipts.length === 0) return "none";
  const stale = receipts.map((receipt) => ({
    ...receipt,
    labVersion: receipt.labVersion + "-old",
  }));
  await mustReject("stale-calibration", () => report(stale));
  return "passed";
}

export async function customerFindings(subject, paths) {
  const version = header("customer-regressions");
  const catalogue = readJson(join(repo, "tests/e2e/journeys/catalogue.json"));
  const all = (await playwright(subject.artifact, { list: true })).report;
  const receipts = paths.map((path) => readJson(path));
  const candidate = await currentPdf(subject.artifact, all);
  const rows = findingReport(catalogue, all, receipts, version.labVersion, candidate);
  const report = (changed) => findingReport(catalogue, all, changed, version.labVersion, candidate);
  const negativeControl = await rejectStaleCalibration(receipts, report);
  return {
    ...version,
    subject: subject.subject,
    rows,
    passed: rows.every((item) => item.proved),
    negativeControl,
  };
}
