import { createHash } from "node:crypto";
import { namesConcreteTitle } from "../journey-match.mjs";

function variants(suite, parents = []) {
  const ancestry = [...parents, suite.title];
  const direct = (suite.specs ?? []).flatMap((spec) => {
    if (!spec.tests?.length || !spec.id || !spec.file || !spec.title)
      throw new Error("empty specification");
    return spec.tests.map((test) => {
      if (!test.projectName || !Number.isInteger(spec.line) || !Number.isInteger(spec.column))
        throw new Error("incomplete test identity");
      const key = [
        spec.id,
        spec.file,
        spec.line,
        spec.column,
        ancestry,
        spec.title,
        test.projectId,
        test.projectName,
      ];
      const id = createHash("sha256").update(JSON.stringify(key)).digest("hex");
      return { id, file: spec.file, title: spec.title, test, ok: spec.ok };
    });
  });
  return [...direct, ...(suite.suites ?? []).flatMap((child) => variants(child, ancestry))];
}

export function inventory(report) {
  if (!Array.isArray(report.errors) || report.errors.length !== 0)
    throw new Error("global Playwright failure");
  const cases = report.suites.flatMap((suite) => variants(suite));
  const map = new Map(cases.map((item) => [item.id, item]));
  if (!cases.length || map.size !== cases.length) throw new Error("empty or duplicate inventory");
  return map;
}

function cleanResult(result) {
  return (
    result.status === "passed" &&
    result.retry === 0 &&
    result.errors?.length === 0 &&
    !result.error &&
    result.workerIndex >= 0
  );
}

function passed({ test, ok }) {
  return (
    ok === true &&
    test.expectedStatus === "passed" &&
    test.status === "expected" &&
    test.results?.length === 1 &&
    cleanResult(test.results[0])
  );
}

function cleanStats({ stats }, count) {
  return (
    stats?.expected === count && stats.unexpected === 0 && stats.flaky === 0 && stats.skipped === 0
  );
}

// Only the unfiltered discovery can expand a parameterised title. Re-expanding from the
// observed results silently drops a missing platform, project or parameter value.
export function reconcile({ all, selected, report, exitCode }) {
  const required = inventory(all);
  const planned = inventory(selected);
  const actual = inventory(report);
  const results = [...planned.values()].map(({ id, test }) => ({
    id,
    passed:
      required.has(id) &&
      test.expectedStatus === "passed" &&
      required.get(id).test.expectedStatus === "passed" &&
      actual.has(id) &&
      passed(actual.get(id)),
  }));
  const success =
    exitCode === 0 &&
    cleanStats(report, planned.size) &&
    actual.size === planned.size &&
    results.every((row) => row.passed);
  return { success, results };
}

function requiredFor(reference, required) {
  return required.filter(
    ({ file, title }) => file === reference.spec && namesConcreteTitle(reference.title, title),
  );
}

function covers(journey, required, seen) {
  return (
    journey.status === "covered" &&
    journey.cases.length > 0 &&
    journey.cases.every((reference) => {
      const matches = requiredFor(reference, required);
      return matches.length > 0 && matches.every(({ id }) => seen.has(id));
    })
  );
}

// Catalogue execution is deliberately separate from real-operation evidence.
export function execution(catalogue, run) {
  const selection = reconcile(run);
  const required = [...inventory(run.all).values()];
  const seen = new Set(selection.results.filter((row) => row.passed).map((row) => row.id));
  const journeys = catalogue.journeys.map((journey) => ({
    id: journey.id,
    complete: selection.success && covers(journey, required, seen),
  }));
  const complete = journeys.length > 0 && journeys.every((journey) => journey.complete);
  return { ...selection, journeys, complete };
}
