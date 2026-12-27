import { join } from "node:path";
import { execution } from "./selection.mjs";
import { header, readJson, repo } from "./installed.mjs";
import { playwright } from "./playwright.mjs";

export async function tierOne({ artifact, subject }, grep) {
  const version = header("installed-scripted-tier", "release-lab-tier1");
  const catalogue = readJson(join(repo, "tests/e2e/journeys/catalogue.json"));
  const all = (await playwright(artifact, { list: true })).report;
  const selected = grep ? (await playwright(artifact, { list: true, grep })).report : all;
  const run = await playwright(artifact, { grep });
  const result = execution(catalogue, { all, selected, ...run });
  return {
    ...version,
    subject,
    model: "mock-loopback",
    browser: "chromium",
    operations: "unverified",
    ...(grep ? { grep } : {}),
    negativeControl: "none",
    selectedPassed: result.success,
    catalogueExecuted: result.complete,
    journeys: result.journeys,
    results: result.results,
  };
}
