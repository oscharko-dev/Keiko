// Accessibility lab (#4958): the result file and the report. `result.json` carries no content: ids,
// roles, accessible names of controls, statuses, counts, durations and screenshot digests. Exit codes:
// 0 complete and no findings, 1 complete with findings, 2 the bench itself failed (server,
// discovery, replay, coverage minimum, a failed negative control or two runs that differ).
import { MEASUREMENTS, MEASUREMENT_IDS, STANDARDS } from "./criteria.mjs";
import { mergeObservations, safeText, tableBySurface } from "./findings.mjs";

const BENCH = "accessibility-lab";
const LAB_VERSION = 1;
export const EXIT = Object.freeze({ clean: 0, findings: 1, benchFailed: 2 });

/** Why the run does not count, or undefined. Pure; every reason is named. */
function controlFailures(control, raw) {
  if (raw.control === undefined) return ["the negative control produced no result"];
  if (control.passed === true) return [];
  const reasons = [];
  if (control.missed?.length > 0)
    reasons.push(`the negative control missed: ${control.missed.join(", ")}`);
  if (control.falseFindings?.length > 0)
    reasons.push(`the clean control page has findings: ${control.falseFindings.join(", ")}`);
  if (control.unexpectedReviews?.length > 0)
    reasons.push(
      `unexpected reviews on the clean control page: ${control.unexpectedReviews.join(", ")}`,
    );
  return reasons.length > 0 ? reasons : ["the negative control did not pass"];
}

const KEIKO_LISTS = ["surfaces", "oneLanguage", "skipped", "observations", "errors"];

/** The parts the Keiko raw file must hold; a damaged file never reads as an empty, clean run. */
function missingParts(keiko) {
  const lists = KEIKO_LISTS.filter((name) => !Array.isArray(keiko[name]));
  const coverage = keiko.coverage;
  if (!Array.isArray(coverage?.rows) || !Array.isArray(coverage.missing)) lists.push("coverage");
  if (!Array.isArray(keiko.blocked?.destructive)) lists.push("blocked");
  return lists;
}

function keikoFailures(keiko) {
  if (keiko === undefined) return ["the Keiko measurement produced no result"];
  const missing = missingParts(keiko ?? {});
  return missing.length === 0 ? [] : [`the Keiko result is incomplete: ${missing.join(", ")}`];
}

/** A request the guard stopped that only a pressed delete or a native picker sends. */
function guardFailures(blocked) {
  const stopped = (blocked?.destructive ?? []).reduce((sum, entry) => sum + entry.count, 0);
  return stopped > 0
    ? [`the bench stopped ${String(stopped)} delete or native-picker requests a control sent`]
    : [];
}

export function benchFailures({ control, coverage, errors, raw, playwrightExit, blocked }) {
  const reasons = [
    ...controlFailures(control, raw),
    ...guardFailures(blocked),
    ...keikoFailures(raw.keiko),
  ];
  if (coverage?.missing?.length > 0) {
    reasons.push(`discovery missed contract surfaces: ${coverage.missing.join(", ")}`);
  }
  if (errors.length > 0) reasons.push(`${String(errors.length)} measurement or replay errors`);
  // Playwright failing for a reason none of the above names (a crash, a spec error) still counts.
  if (reasons.length === 0 && playwrightExit !== undefined && playwrightExit !== 0) {
    reasons.push(`Playwright exited with code ${String(playwrightExit)}`);
  }
  return reasons;
}

export function exitCodeOf(failures, findings) {
  if (failures.length > 0) return EXIT.benchFailed;
  return findings.length > 0 ? EXIT.findings : EXIT.clean;
}

function publicStep(step, paths) {
  return { action: step.action, role: step.role, name: safeText(step.name, paths) };
}

function publicSurface(surface, paths) {
  return {
    key: surface.key,
    name: safeText(surface.name, paths),
    kind: surface.kind,
    windowType: surface.windowType ?? null,
    languages: surface.languages ?? [],
    emptyState: Boolean(surface.emptyState),
    special: surface.special ?? null,
    path: (surface.path ?? []).map((step) => publicStep(step, paths)),
  };
}

const NO_CONTROL = Object.freeze({
  passed: false,
  cases: [],
  missed: [],
  falseFindings: [],
  unexpectedReviews: [],
});
const NO_COVERAGE = Object.freeze({ rows: [], missing: [] });

const listOf = (value) => (Array.isArray(value) ? value : []);

/**
 * The Keiko raw file with every part present, so the report of a missing or damaged file can still be
 * written; `keikoFailures` makes such a run count as failed.
 */
function keikoParts(raw) {
  const keiko = raw.keiko ?? {};
  const { coverage, blocked } = keiko;
  const covered = Array.isArray(coverage?.rows) && Array.isArray(coverage.missing);
  return {
    coverage: covered ? coverage : undefined,
    surfaces: listOf(keiko.surfaces),
    oneLanguage: listOf(keiko.oneLanguage),
    skipped: listOf(keiko.skipped),
    observations: listOf(keiko.observations),
    errors: listOf(keiko.errors),
    blocked: { external: blocked?.external ?? 0, destructive: listOf(blocked?.destructive) },
  };
}

/** Builds the result object from the raw files the two specs wrote. */
export function buildResult({ raw, meta, plan, conditions, paths }) {
  const keiko = keikoParts(raw);
  const control = { ...NO_CONTROL, ...raw.control?.verdict };
  const errors = [...(raw.control?.errors ?? []), ...keiko.errors];
  const merged = mergeObservations(keiko.observations);
  const failures = benchFailures({
    control,
    coverage: keiko.coverage,
    errors,
    raw,
    playwrightExit: meta.playwrightExit,
    blocked: keiko.blocked,
  });
  return {
    bench: BENCH,
    labVersion: LAB_VERSION,
    ...meta,
    complete: plan.complete && failures.length === 0,
    standards: STANDARDS,
    conditions,
    control,
    coverage: keiko.coverage ?? NO_COVERAGE,
    surfaces: keiko.surfaces.map((surface) => publicSurface(surface, paths)),
    oneLanguage: keiko.oneLanguage,
    skipped: keiko.skipped.map((entry) => ({
      ...entry,
      control: safeText(entry.control, paths),
      reason: safeText(entry.reason, paths),
    })),
    errors: errors.map((entry) => ({ ...entry, message: safeText(entry.message, paths) })),
    failures,
    blocked: keiko.blocked,
    counts: {
      surfaces: keiko.surfaces.length,
      findings: merged.findings.length,
      review: merged.review.length,
    },
    findings: merged.findings,
    review: merged.review,
    exitCode: exitCodeOf(failures, merged.findings),
  };
}

function escapeCell(text) {
  return String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
}

function surfaceName(result, key) {
  return result.surfaces.find((surface) => surface.key === key)?.name ?? key;
}

/** One status line; a partial run (`--quick`) says so instead of claiming completeness. */
export function statusLine(result) {
  if (result.exitCode === EXIT.benchFailed) {
    return "**The run does not count**: the bench itself failed.";
  }
  const found = result.exitCode === EXIT.findings ? "with findings" : "no findings";
  return result.complete
    ? `Complete, ${found}.`
    : `**Partial run** (mode \`${result.mode}\` measures a subset of the conditions), ${found} in what it measured.`;
}

function header(result) {
  return [
    "# Accessibility lab report",
    "",
    statusLine(result),
    "",
    `Keiko ${result.keikoVersion} at ${result.commit}, lab version ${String(result.labVersion)}, mode \`${result.mode}\`, run \`${result.runId}\`, ${String(Math.round(result.durationMs / 60_000))} min.`,
    "",
    "The bench measures what a machine can decide and lists the rest for a person. It never claims conformity with WCAG 2.2 or EN 301 549.",
    "",
    `Criteria: ${STANDARDS.wcag.name} (${STANDARDS.wcag.edition}). Clauses: ${STANDARDS.en301549.name}, ${STANDARDS.en301549.edition}. ${STANDARDS.en301549.note}`,
    "",
    ...(result.failures.length > 0
      ? ["## Why the run does not count", "", ...result.failures.map((reason) => `- ${reason}`), ""]
      : []),
  ];
}

function controlSection(result) {
  return [
    "## Negative control",
    "",
    `${result.control.passed ? "Passed" : "**Failed**"}: every planted defect must be found and the clean page must stay clean.`,
    "",
    "| Planted defect | Measurement | Found |",
    "| --- | --- | --- |",
    ...result.control.cases.map(
      (entry) => `| ${entry.id} | ${entry.measurement} | ${entry.found ? "yes" : "**no**"} |`,
    ),
    "",
    `Findings on the clean page: ${result.control.falseFindings.length === 0 ? "none" : result.control.falseFindings.join(", ")}.`,
    `Unexpected reviews on the clean page: ${result.control.unexpectedReviews.length === 0 ? "none" : result.control.unexpectedReviews.join(", ")}.`,
    "",
  ];
}

function coverageSection(result) {
  const lines = [
    "## Coverage",
    "",
    `${String(result.counts.surfaces)} surfaces reached through the interface. Conditions: ${result.conditions.join(", ")}.`,
    "",
    "| Contract surface (axe smoke) | Found as |",
    "| --- | --- |",
    ...result.coverage.rows.map(
      (row) =>
        `| ${escapeCell(row.label)} | ${row.surface === null ? "**missing**" : escapeCell(surfaceName(result, row.surface))} |`,
    ),
    "",
    "| Surface | Kind | Languages | Empty state |",
    "| --- | --- | --- | --- |",
    ...result.surfaces.map(
      (surface) =>
        `| ${escapeCell(surface.name)} | ${surface.kind}${surface.special === null ? "" : " (simulated preflight answer)"} | ${surface.languages.join(", ")} | ${surface.emptyState ? "yes" : "no"} |`,
    ),
    "",
  ];
  if (result.skipped.length > 0) {
    lines.push(
      "Controls discovery did not press:",
      "",
      ...result.skipped.map(
        (entry) =>
          `- ${escapeCell(entry.control)} in ${escapeCell(surfaceName(result, entry.parent))}: ${entry.reason}`,
      ),
      "",
    );
  }
  return lines;
}

function tableSection(result) {
  const table = tableBySurface(result.findings);
  const criteria = [...new Set(result.findings.map((finding) => finding.criterion))].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  if (criteria.length === 0) return ["## Findings by window and criterion", "", "No findings.", ""];
  return [
    "## Findings by window and criterion",
    "",
    `| Window | ${criteria.join(" | ")} |`,
    `| --- | ${criteria.map(() => "---").join(" | ")} |`,
    ...[...table.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([surface, row]) =>
          `| ${escapeCell(surfaceName(result, surface))} | ${criteria.map((criterion) => String(row.get(criterion) ?? "")).join(" | ")} |`,
      ),
    "",
  ];
}

function screenshotLine(finding) {
  if (finding.screenshot !== null && finding.screenshot !== undefined) {
    return [`- Screenshot: \`${finding.screenshot.file}\``];
  }
  if (typeof finding.screenshotError === "string") {
    return [`- No screenshot: ${escapeCell(finding.screenshotError)}`];
  }
  return [];
}

function placesText(result, entry) {
  return entry.places.map(
    (place) => `${surfaceName(result, place.surface)} (${place.conditions.join(", ")})`,
  );
}

function findingSection(result) {
  const lines = ["## Findings", ""];
  result.findings.forEach((finding, index) => {
    lines.push(
      `### F${String(index + 1)} · ${finding.criterion} ${finding.criterionTitle} (${finding.level}) · ${MEASUREMENTS[finding.measurement].title}`,
      "",
      `- EN 301 549: ${finding.en301549 === null ? "no clause (level AAA)" : finding.en301549}`,
      `- Element: ${finding.role} ${finding.label === "" ? "(no name)" : `"${escapeCell(finding.label)}"`}`,
      `- ${escapeCell(finding.detail)}`,
      ...screenshotLine(finding),
      `- Key \`${finding.key}\`, ${String(finding.places.length)} places:`,
      ...placesText(result, finding).map((place) => `  - ${escapeCell(place)}`),
      "",
    );
  });
  return lines;
}

/** Surfaces discovery reached in one language only: a translation can change what it presses. */
function oneLanguageLines(result) {
  if (result.oneLanguage.length === 0) return [];
  return [
    "Surfaces reached in one language only (does the other language offer them too?):",
    "",
    ...result.oneLanguage.map(
      (entry) =>
        `- ${escapeCell(surfaceName(result, entry.key))}: ${entry.languages.join(", ")} only`,
    ),
    "",
  ];
}

function reviewSection(result) {
  if (result.review.length === 0 && result.oneLanguage.length === 0) {
    return ["## For human review", "", "Nothing.", ""];
  }
  return [
    "## For human review",
    "",
    "The bench is not sure about these; they are not findings.",
    "",
    ...oneLanguageLines(result),
    "| Criterion | Measurement | Element | Note | Places |",
    "| --- | --- | --- | --- | --- |",
    ...result.review.map(
      (entry) =>
        `| ${entry.criterion} | ${entry.measurement} | ${escapeCell(`${entry.role} ${entry.label}`)} | ${escapeCell(entry.detail)} | ${String(entry.places.length)} |`,
    ),
    "",
  ];
}

function limitsSection() {
  return [
    "## What a machine cannot judge",
    "",
    "- Every criterion the bench has no measurement for, among them meaningful sequence, sensory characteristics, captions, consistent navigation and identification, error suggestions and accessible authentication.",
    "- Whether names, labels, headings and instructions are meaningful, and whether the order of focus matches the meaning of the layout.",
    "- Screen reader output: the bench reads the DOM and pixels, not what an assistive technology announces.",
    "- Surfaces discovery cannot reach: what only appears after a confirm, a send, a model answer or a real update.",
    ...MEASUREMENT_IDS.map(
      (id) =>
        `- ${MEASUREMENTS[id].title} (${MEASUREMENTS[id].criterion ?? "per rule"}): ${MEASUREMENTS[id].limits}`,
    ),
    "",
  ];
}

/** Requests the bench stopped: none should reach beyond loopback, none may delete. */
function blockedSection(result) {
  const { external, destructive } = result.blocked;
  if (external === 0 && destructive.length === 0) return [];
  return [
    "## Requests the bench stopped",
    "",
    `- ${String(external)} requests beyond loopback`,
    ...destructive.map(
      (entry) => `- ${entry.method} ${escapeCell(entry.path)}: ${String(entry.count)} times`,
    ),
    "",
  ];
}

function errorSection(result) {
  if (result.errors.length === 0) return [];
  return [
    "## Bench errors",
    "",
    ...result.errors.map(
      (entry) =>
        `- ${escapeCell(surfaceName(result, entry.surface))} · ${entry.measurement}: ${escapeCell(entry.message)}`,
    ),
    "",
  ];
}

/** The report a person reads. */
export function renderReport(result) {
  return [
    ...header(result),
    ...controlSection(result),
    ...coverageSection(result),
    ...tableSection(result),
    ...findingSection(result),
    ...reviewSection(result),
    ...limitsSection(),
    ...blockedSection(result),
    ...errorSection(result),
  ].join("\n");
}
