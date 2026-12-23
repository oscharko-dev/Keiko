// Upgrade lab (#4956): turns the sections of every start version into the flat check list the exit
// code counts, the negative-control verdict and a short summary a person reads first. Nothing here
// carries content: ids, statuses, parts, digests and counts.
import { BenchError } from "./session/bench-error.mjs";

export const BENCH = "upgrade-lab";
export const LAB_VERSION = 1;

/** The checks that decide exit 0 or 1: every scenario of every start version, ids made unique. */
export function flatChecks(sections) {
  return sections.flatMap((section) =>
    Object.entries(section.scenarios).flatMap(([scenario, checks]) =>
      checks.map((check) => ({ ...check, id: `${section.from}/${scenario}/${check.id}` })),
    ),
  );
}

/** A negative control that did not see its damage, or saw it elsewhere, makes the run not count. */
export function negativeControlFailure(sections, required) {
  const cases = sections.flatMap((section) =>
    section.negativeControl.map((entry) => ({ from: section.from, ...entry })),
  );
  const wrong = cases.filter((entry) => entry.outcome === "wrong");
  if (wrong.length > 0) {
    const names = wrong.map((entry) => `${entry.from}/${entry.kind}`).join(", ");
    return new BenchError("negative-control", `the negative control missed its damage: ${names}`);
  }
  if (required && cases.length === 0)
    return new BenchError("negative-control", "the negative control did not run");
  return undefined;
}

/** The losses a person must look at: version, scenario, check and the part that failed. */
export function realLosses(sections) {
  return flatChecks(sections)
    .filter((check) => check.status === "lost")
    .map((check) => ({
      check: check.id,
      part: check.part,
      ...(check.reason === undefined ? {} : { reason: check.reason }),
    }));
}

function tableRows(sections) {
  const rows = [];
  for (const section of sections) {
    for (const [scenario, checks] of Object.entries(section.scenarios)) {
      const cells = checks.map((check) =>
        check.status === "lost" ? `lost (${check.part})` : check.status,
      );
      rows.push(`| ${section.from} | ${scenario} | ${cells.join(" | ")} |`);
    }
  }
  return rows;
}

function controlRows(sections) {
  return sections.flatMap((section) =>
    section.negativeControl.map(
      (entry) => `| ${section.from} | ${entry.kind} | ${entry.outcome} |`,
    ),
  );
}

/** `summary.md`: the verdict, the table of checks and the negative control, for a person. */
export function renderSummary(document) {
  const sections = document.startVersions;
  const ids = sections[0]?.scenarios.clean.map((check) => check.id) ?? [];
  const lines = [
    document.to === null
      ? "# Upgrade lab"
      : `# Upgrade lab — ${document.to.label} (${document.to.productVersion})`,
    "",
    `Exit code: ${String(document.exitCode)}${document.benchFailure === null ? "" : ` (bench failure: ${document.benchFailure.reason})`}`,
    `Verdict digest: \`${document.verdictDigest}\``,
    "",
    `| From | Scenario | ${ids.join(" | ")} |`,
    `| --- | --- | ${ids.map(() => "---").join(" | ")} |`,
    ...tableRows(sections),
    "",
    "## Negative control",
    "",
    "| From | Planted damage | Outcome |",
    "| --- | --- | --- |",
    ...controlRows(sections),
    "",
    "## Losses",
    "",
    ...(document.losses.length === 0
      ? ["None."]
      : document.losses.map((loss) => `- ${loss.check}: ${loss.part}`)),
    "",
  ];
  return lines.join("\n");
}
