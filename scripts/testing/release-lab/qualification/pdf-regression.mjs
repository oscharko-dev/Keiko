import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { check } from "../desktop/proof.mjs";
import { header, repo } from "./installed.mjs";
import { inventory, reconcile } from "./selection.mjs";
import { playwright } from "./playwright.mjs";

const spec = "user-findings.spec.ts";
const grep = "uf-4757";
const witness = "The handbook PDF was read: it carries the PDF witness.";
const source = join(repo, "tests", "e2e", spec);

function failsAtWitness(error) {
  const location = error?.location;
  if (!location?.file || resolve(location.file) !== resolve(source)) return false;
  const lines = readFileSync(source, "utf8").split(/\r?\n/u);
  const message = stripVTControlCharacters(error.message);
  return (
    lines[location.line - 2]?.includes(witness) &&
    lines[location.line - 1]?.includes("toBeVisible()") &&
    message.includes("expect(locator).toBeVisible() failed") &&
    message.includes(witness)
  );
}

function detectsPdfLoss({ report, exitCode }, expected) {
  const cases = inventory(report);
  const entry = cases.get(expected);
  if (
    exitCode !== 1 ||
    cases.size !== 1 ||
    entry?.file !== spec ||
    !entry.title.startsWith("uf-4757 ")
  )
    return false;
  const { test } = entry;
  if (test.status !== "unexpected" || test.expectedStatus !== "passed" || test.results.length !== 1)
    return false;
  return witnessFailure(test.results[0]);
}

function witnessFailure(result) {
  return (
    result.status === "failed" &&
    result.retry === 0 &&
    result.errors.length === 1 &&
    failsAtWitness(result.error)
  );
}

export function evaluatePdf(selected, bad, good) {
  const plan = inventory(selected);
  check(plan.size === 1, "pdf-ambiguous");
  const [id] = plan.keys();
  check(detectsPdfLoss(bad, id), "pdf-wrong-failure");
  check(reconcile({ all: selected, selected, ...good }).success, "pdf-good-build-failed");
  return id;
}

export async function calibratePdf(affected, fixed) {
  const version = header("pdf-regression");
  check(
    affected.subject.version === "1.5.15" && fixed.subject.version === "1.5.18",
    "pdf-wrong-build",
  );
  check(affected.subject.from === "npm" && fixed.subject.from === "npm", "pdf-not-published");
  const options = { spec, grep };
  const selected = (await playwright(fixed.artifact, { ...options, list: true })).report;
  const bad = await playwright(affected.artifact, options);
  const good = await playwright(fixed.artifact, options);
  const id = evaluatePdf(selected, bad, good);
  return {
    ...version,
    issue: 4757,
    id,
    affected: affected.subject,
    fixed: fixed.subject,
    browser: "chromium",
    model: "mock-loopback",
    status: "passed",
    negativeControl: "passed",
  };
}
