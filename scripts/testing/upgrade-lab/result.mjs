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

/**
 * The negative control proves the bench: a case that did not see its damage, or saw it elsewhere,
 * makes the run not count, and so does a start version without one case red at the right place. A
 * run without the negative control proves nothing and never counts.
 */
export function negativeControlFailure(sections, required) {
  if (!required) {
    return new BenchError("negative-control-skipped", "the negative control was skipped");
  }
  const cases = sections.flatMap((section) =>
    section.negativeControl.map((entry) => ({ from: section.from, ...entry })),
  );
  const wrong = cases.filter((entry) => entry.outcome === "wrong");
  if (wrong.length > 0) {
    const names = wrong.map((entry) => `${entry.from}/${entry.kind}`).join(", ");
    return new BenchError("negative-control", `the negative control missed its damage: ${names}`);
  }
  const unproven = sections.filter(
    (section) =>
      !section.negativeControl.some((entry) => entry.outcome === "red-at-the-right-place"),
  );
  if (unproven.length > 0) {
    const names = unproven.map((section) => section.from).join(", ");
    return new BenchError("negative-control", `no damage was seen at its place for: ${names}`);
  }
  return undefined;
}

/** A check the bench could not read proves no loss: the run does not count. */
export function unreadableFailure(sections) {
  const inScenarios = flatChecks(sections);
  const inCases = sections.flatMap((section) =>
    section.negativeControl.flatMap((entry) =>
      entry.checks.map((check) => ({
        ...check,
        id: `${section.from}/damage-${entry.kind}/${check.id}`,
      })),
    ),
  );
  const unreadable = [...inScenarios, ...inCases].filter((check) => check.part === "unreadable");
  if (unreadable.length === 0) return undefined;
  return new BenchError(
    "unreadable",
    `the bench could not read: ${unreadable.map((check) => check.id).join(", ")}`,
  );
}

/**
 * The losses a person must look at: version, scenario, check and the part that failed. A check the
 * lab could not read proves no loss and is left out; it voids the run instead (exit 2).
 */
export function realLosses(sections) {
  return flatChecks(sections)
    .filter((check) => check.status === "lost" && check.part !== "unreadable")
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
      const cells = checks.map((check) => {
        if (check.part === "unreadable") return "unreadable";
        return check.status === "lost" ? `lost (${check.part})` : check.status;
      });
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

/** The check ids of the first scenario any start version verified: a failed run may have fewer. */
function checkIds(sections) {
  for (const section of sections) {
    const first = Object.values(section.scenarios)[0];
    if (first !== undefined) return first.map((check) => check.id);
  }
  return [];
}

function lossLine(loss) {
  return `- ${loss.check}: ${loss.part}${loss.reason === undefined ? "" : ` (${loss.reason})`}`;
}

/** `summary.md`: the verdict, the table of checks and the negative control, for a person. */
export function renderSummary(document) {
  const sections = document.startVersions;
  const ids = checkIds(sections);
  const lines = [
    document.to === null
      ? "# Upgrade lab"
      : `# Upgrade lab — ${document.to.label} (${document.to.productVersion})`,
    "",
    `Exit code: ${String(document.exitCode)}${document.benchFailure === null ? "" : ` (bench failure: ${document.benchFailure.reason})`}`,
    `Verdict digest: \`${document.verdictDigest}\``,
    "",
  ];
  if (ids.length > 0) {
    lines.push(
      `| From | Scenario | ${ids.join(" | ")} |`,
      `| --- | --- | ${ids.map(() => "---").join(" | ")} |`,
      ...tableRows(sections),
      "",
    );
  }
  const controls = controlRows(sections);
  if (controls.length > 0) {
    lines.push(
      "## Negative control",
      "",
      "| From | Planted damage | Outcome |",
      "| --- | --- | --- |",
      ...controls,
      "",
    );
  }
  const losses = document.losses.map(lossLine);
  if (losses.length === 0)
    losses.push(document.benchFailure === null ? "None." : "Losses were not determined.");
  lines.push("## Losses", "", ...losses, "");
  return lines.join("\n");
}
