// Accessibility lab (#4958): turns raw observations into findings. One defect is one finding: the
// key is the measurement, the criterion, the axe rule and a stable element signature, so the same
// defect in many windows, languages or conditions becomes one finding with a list of places. An
// observation the bench is not sure of is a review item, never a finding.
import { createHash } from "node:crypto";
import { CRITERIA, MEASUREMENTS, enClause } from "./criteria.mjs";

const OUTCOMES = Object.freeze(["finding", "review"]);

const MAX_LABEL_CHARS = 80;
const PATH_TAIL = String.raw`(?:[^"'<>|()[\]{}—]*[^\s"'<>|()[\]{}—])?`;
const DRIVE_PATH = new RegExp(String.raw`[A-Za-z]:(?:\\|\/(?!\/))${PATH_TAIL}`, "gu");
const POSIX_PATH = new RegExp(
  String.raw`(?<![\w.-])\/(?:Users|home|tmp|var|private)\/${PATH_TAIL}`,
  "gu",
);

/** Text from the page that goes into a report: one line, bounded, never a local path. */
export function safeText(value, paths = [], max = MAX_LABEL_CHARS) {
  if (typeof value !== "string") return "";
  let text = value.replaceAll(/\s+/gu, " ").trim();
  for (const path of paths) {
    if (typeof path === "string" && path.length > 0) {
      text = text.replaceAll(path, "<fixture>");
      text = text.replaceAll(path.replaceAll("\\", "/"), "<fixture>");
    }
  }
  // Any other absolute path a name might carry (a Windows drive or a POSIX home) is cut as well,
  // spaces included, up to a quote, a bracket, a dash separator or the end; a URL scheme stays.
  text = text.replaceAll(DRIVE_PATH, "<path>");
  text = text.replaceAll(POSIX_PATH, "<path>");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The language-neutral part of an element description: role, tag and stable classes. */
export function signatureText(signature) {
  if (signature === null || typeof signature !== "object") {
    throw new TypeError("An observation needs an element signature.");
  }
  const parts = [
    String(signature.role ?? ""),
    String(signature.tag ?? ""),
    [...(signature.classes ?? [])].sort().join("."),
    [...(signature.parentClasses ?? [])].sort().join("."),
    String(signature.anchor ?? ""),
  ];
  return parts.join("|");
}

/** The stable key of one defect. */
export function findingKey(observation) {
  const material = [
    observation.measurement,
    observation.criterion,
    observation.rule ?? "",
    signatureText(observation.signature),
  ].join("\u0000");
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function validate(observation) {
  const measurement = MEASUREMENTS[observation.measurement];
  if (measurement === undefined) {
    throw new Error(`Unknown measurement: ${String(observation.measurement)}`);
  }
  if (CRITERIA[observation.criterion] === undefined) {
    throw new Error(`Unknown criterion: ${String(observation.criterion)}`);
  }
  if (measurement.criterion !== undefined && measurement.criterion !== observation.criterion) {
    throw new Error(
      `${observation.measurement} reports ${measurement.criterion}, not ${observation.criterion}`,
    );
  }
  if (!OUTCOMES.includes(observation.outcome)) {
    throw new Error(`Unknown outcome: ${String(observation.outcome)}`);
  }
  if (typeof observation.surface !== "string" || observation.surface.length === 0) {
    throw new Error("An observation needs its surface.");
  }
}

export function conditionId(condition) {
  return [
    condition.theme,
    condition.contrast,
    condition.lang,
    `${String(condition.zoom)}%`,
    condition.motion,
  ]
    .filter((part) => part !== undefined && part !== "")
    .join("/");
}

function addPlace(entry, observation) {
  const condition = conditionId(observation.condition);
  let place = entry.places.find((item) => item.surface === observation.surface);
  if (place === undefined) {
    place = { surface: observation.surface, conditions: [] };
    entry.places.push(place);
  }
  if (!place.conditions.includes(condition)) place.conditions.push(condition);
}

function newEntry(key, observation) {
  const criterion = CRITERIA[observation.criterion];
  return {
    key,
    outcome: observation.outcome,
    measurement: observation.measurement,
    rule: observation.rule ?? null,
    criterion: criterion.id,
    criterionTitle: criterion.title,
    level: criterion.level,
    en301549: enClause(criterion.id),
    label: observation.label ?? "",
    role: observation.signature.role ?? "",
    detail: observation.detail ?? "",
    impact: observation.impact ?? null,
    screenshot: null,
    screenshotError: null,
    places: [],
  };
}

/**
 * Adds one more sighting: a finding promotes a review item, the first screenshot is kept. A finding
 * lists only the places where it was a finding: a sighting that was only a review item there (2-D
 * content, forced colours, a control off screen) never counts as a place of the finding.
 */
function absorb(entry, observation) {
  if (observation.outcome === "review" && entry.outcome === "finding") return;
  if (observation.outcome === "finding" && entry.outcome === "review") {
    entry.outcome = "finding";
    entry.detail = observation.detail ?? entry.detail;
    entry.screenshot = null;
    entry.screenshotError = null;
    entry.places = [];
  }
  keepScreenshot(entry, observation);
  addPlace(entry, observation);
}

/** The first screenshot of an entry, or the reason the first attempt had none. */
function keepScreenshot(entry, observation) {
  if (entry.screenshot !== null) return;
  if (observation.screenshot !== undefined) {
    entry.screenshot = observation.screenshot;
    entry.screenshotError = null;
  } else if (observation.screenshotError !== undefined) {
    entry.screenshotError ??= observation.screenshotError;
  }
}

function byCriterionThenKey(a, b) {
  return (
    a.criterion.localeCompare(b.criterion, "en", { numeric: true }) ||
    a.measurement.localeCompare(b.measurement) ||
    a.key.localeCompare(b.key)
  );
}

/**
 * Merges observations into findings and review items, deterministically ordered. A key seen once as
 * a finding is a finding; a key only ever uncertain stays a review item.
 * @param {readonly object[]} observations
 */
export function mergeObservations(observations) {
  const byKey = new Map();
  for (const observation of observations) {
    validate(observation);
    const key = findingKey(observation);
    if (!byKey.has(key)) byKey.set(key, newEntry(key, observation));
    absorb(byKey.get(key), observation);
  }
  for (const entry of byKey.values()) {
    entry.places.sort((a, b) => a.surface.localeCompare(b.surface));
    for (const place of entry.places) place.conditions.sort();
  }
  const ordered = [...byKey.values()].sort(byCriterionThenKey);
  return {
    findings: ordered.filter((entry) => entry.outcome === "finding"),
    review: ordered.filter((entry) => entry.outcome === "review"),
  };
}

/** Findings by surface and criterion, for the table at the top of the report. */
export function tableBySurface(findings) {
  /** @type {Map<string, Map<string, number>>} */
  const table = new Map();
  for (const finding of findings) {
    for (const place of finding.places) {
      const row = table.get(place.surface) ?? new Map();
      row.set(finding.criterion, (row.get(finding.criterion) ?? 0) + 1);
      table.set(place.surface, row);
    }
  }
  return table;
}

/**
 * Compares the findings of two runs by key. Review items and places are not compared: a finding that
 * appears in one more condition is still the same finding.
 */
export function compareFindings(current, previous) {
  const keys = (result) => new Set((result.findings ?? []).map((entry) => entry.key));
  const now = keys(current);
  const before = keys(previous);
  const added = [...now].filter((key) => !before.has(key)).sort();
  const removed = [...before].filter((key) => !now.has(key)).sort();
  return { same: added.length === 0 && removed.length === 0, added, removed };
}
