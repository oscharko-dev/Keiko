import { publicContentFailures } from "./public-content.mjs";
import { parseStableVersion } from "./stable-version.mjs";

export const SEARCH_QUALITY_EVIDENCE_DIRECTORY = "docs/release/search-quality";
const SEARCH_QUALITY_SCHEMA_VERSION = 1;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const COMMIT_HEX = /^[a-f0-9]{40}$/u;

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;
const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
// Only an issue comment: GitHub shows whether it was edited, a review body shows nothing.
const approval = /^github-issue-comment:oscharko-dev\/keiko#[1-9]\d*#[1-9]\d*$/iu;
const fields = ["schemaVersion", "kind", "candidateVersion", "candidateDigest"];
const trackRules = new Map([
  ["identifier-alone", ["hitsAt10", 40]],
  ["identifier-in-question", ["hitsAt10", 40]],
  ["whole-questions", ["ndcgAt10", 300]],
  ["multi-hop", ["ndcgAt10", 180]],
  ["multi-hop-inference", ["hitsAt10", 40]],
  ["long-files", ["ndcgAt10", 60]],
]);
const indexingTrack = "indexing-time";
const tracks = [...trackRules.keys(), indexingTrack];

function refuse(message) {
  throw new Error(message);
}

export function evidencePath(digest) {
  return `${SEARCH_QUALITY_EVIDENCE_DIRECTORY}/${digest}.json`;
}

export function releaseVersion(value) {
  if (typeof value !== "string" || value.startsWith("v")) return undefined;
  const separator = value.indexOf("-");
  const stable = separator === -1 ? value : value.slice(0, separator);
  const number = parseStableVersion(stable);
  if (!number?.every(Number.isSafeInteger)) return undefined;
  const prerelease = separator !== -1;
  if (
    prerelease &&
    !value
      .slice(separator + 1)
      .split(".")
      .every(prereleaseIdentifier)
  )
    return undefined;
  return { number, prerelease };
}

function prereleaseIdentifier(value) {
  return /^[\dA-Za-z-]+$/u.test(value) && !/^0\d+$/u.test(value);
}

function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
  if (
    !object(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    refuse(`${label} has missing or unknown fields`);
  }
}

function publicEvidenceContent(value) {
  const values = [["the document", value]];
  while (values.length > 0) {
    const [name, field] = values.pop();
    if (typeof field === "string") {
      if (publicContentFailures(field, { forbidNetworkLocations: true }).length !== 0) {
        refuse(`search evidence has a local path, network location or credential in ${name}`);
      }
    } else if (object(field)) {
      for (const [key, member] of Object.entries(field))
        values.push([`a key of ${name}`, key], [safeName(key), member]);
    } else if (Array.isArray(field)) {
      for (const member of field) values.push([name, member]);
    }
  }
}

// A key is only repeated in a message when it is a plain identifier itself.
function safeName(key) {
  return identifier.test(key) ? key : "a field";
}

function validString(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function validDate(value) {
  if (!validString(value, stamp)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value.replace("Z", ".000Z");
}

function identifierList(items, validator, key) {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.every((item) => validator(item)) &&
    new Set(items.map((entry) => entry[key])).size === items.length
  );
}

function model(entry) {
  exactKeys(entry, ["role", "id"], "a model");
  const { role, id } = entry;
  return validString(role, identifier) && validString(id, identifier);
}

function dataset(entry) {
  exactKeys(entry, ["name", "sha256"], "a dataset");
  return validString(entry.name, identifier) && validString(entry.sha256, SHA256_HEX);
}

function checkProvenance(record) {
  const {
    baselineVersion,
    baselineDigest,
    baselineCommit,
    candidateCommit,
    measuredAt,
    toolCommit,
  } = record;
  const baseline = releaseVersion(baselineVersion);
  if (
    baseline === undefined ||
    baseline.prerelease ||
    !validString(baselineDigest, SHA256_HEX) ||
    ![baselineCommit, candidateCommit, toolCommit].every((sha) => validString(sha, COMMIT_HEX))
  ) {
    refuse("the result has invalid release provenance");
  }
  if (
    !validDate(measuredAt) ||
    !identifierList(record.models, model, "role") ||
    !identifierList(record.datasets, dataset, "name")
  ) {
    refuse("the result has invalid or duplicate measurement provenance");
  }
}

function checkRecordIdentity(record) {
  if (
    record.schemaVersion !== SEARCH_QUALITY_SCHEMA_VERSION ||
    releaseVersion(record.candidateVersion) === undefined ||
    !validString(record.candidateDigest, SHA256_HEX)
  ) {
    refuse("search evidence has an invalid schema version or candidate identity");
  }
}

function normalizedDifference(value) {
  return Number.isFinite(value) && value >= -1 && value <= 1;
}

function validInterval(interval) {
  return (
    Array.isArray(interval) &&
    interval.length === 2 &&
    interval.every(normalizedDifference) &&
    interval[0] <= interval[1]
  );
}

// Summing in another order may leave the mean a rounding step outside a degenerate interval.
function containsMean([low, high], mean) {
  return mean >= low - 1e-9 && mean <= high + 1e-9;
}

function metricIsWorse(metric, minimum, track) {
  exactKeys(metric, ["questions", "meanPairedDifference", "interval95"], `a metric in ${track}`);
  const { questions, meanPairedDifference, interval95 } = metric;
  if (!Number.isSafeInteger(questions) || questions < minimum) {
    refuse(`${track} requires at least ${String(minimum)} paired questions per metric`);
  }
  if (
    !normalizedDifference(meanPairedDifference) ||
    !validInterval(interval95) ||
    !containsMean(interval95, meanPairedDifference)
  ) {
    refuse(`${track} has an invalid mean difference or 95% interval`);
  }
  return interval95[1] < 0;
}

function qualityIsWorse(metrics, [required, minimum], track) {
  if (!object(metrics) || !Object.hasOwn(metrics, required)) {
    refuse(`${track} must contain ${required}`);
  }
  const worse = Object.entries(metrics).map(([name, metric]) => {
    if (!validString(name, identifier)) refuse(`${track} has an invalid metric name`);
    return metricIsWorse(metric, minimum, track);
  });
  return worse.includes(true);
}

function indexingSide(side) {
  exactKeys(side, ["buildMs", "meanEmbeddingRequests"], "an indexing-time side");
  const { buildMs, meanEmbeddingRequests } = side;
  if (
    !Array.isArray(buildMs) ||
    buildMs.length !== 3 ||
    !buildMs.every((value) => Number.isFinite(value) && value > 0) ||
    !Number.isFinite(meanEmbeddingRequests) ||
    meanEmbeddingRequests < 0
  ) {
    refuse(
      "indexing-time requires three positive build times and a nonnegative mean request count per side",
    );
  }
  return { median: buildMs.toSorted((a, b) => a - b)[1], meanEmbeddingRequests };
}

function grewOverTwentyPercent(baseline, candidate) {
  if (baseline === 0) return candidate > 0;
  // A measured mean can be rounded to a JSON double. Ignore one unit of roundoff at 1.2.
  return candidate / baseline > 1.2 + Number.EPSILON;
}

function indexingIsWorse(input) {
  exactKeys(input, ["baseline", "candidate"], indexingTrack);
  const baseline = indexingSide(input.baseline);
  const candidate = indexingSide(input.candidate);
  return (
    grewOverTwentyPercent(baseline.median, candidate.median) &&
    grewOverTwentyPercent(baseline.meanEmbeddingRequests, candidate.meanEmbeddingRequests)
  );
}

function worseTracks(results, measured = tracks) {
  exactKeys(results, measured, "search tracks");
  const worse = [...trackRules].filter(
    ([track, rule]) => measured.includes(track) && qualityIsWorse(results[track], rule, track),
  );
  const names = worse.map(([track]) => track);
  return measured.includes(indexingTrack) && indexingIsWorse(results[indexingTrack])
    ? [...names, indexingTrack]
    : names;
}

// A control breaks one search function, so it carries only the tracks measured on the broken build:
// at least one quality track, each with the candidate's metrics and questions.
function controlTracks(results) {
  const measured = object(results) ? Object.keys(results) : [];
  if (
    !measured.every((track) => tracks.includes(track)) ||
    !measured.some((track) => trackRules.has(track))
  ) {
    refuse("the negative control needs known tracks and at least one quality track");
  }
  return measured;
}

function compareControlInputs(candidate, control) {
  for (const track of Object.keys(control).filter((name) => trackRules.has(name))) {
    const names = Object.keys(candidate[track]);
    if (
      names.length !== Object.keys(control[track]).length ||
      !names.every((name) => candidate[track][name].questions === control[track][name]?.questions)
    ) {
      refuse(`the negative control used different metrics or questions in ${track}`);
    }
  }
  if (control[indexingTrack] === undefined) return;
  const { buildMs, meanEmbeddingRequests } = candidate[indexingTrack].baseline;
  const baseline = control[indexingTrack].baseline;
  if (
    meanEmbeddingRequests !== baseline.meanEmbeddingRequests ||
    !buildMs.every((time, index) => time === baseline.buildMs[index])
  ) {
    refuse("the negative control used different indexing baseline runs");
  }
}

function checkNegativeControl(record) {
  const { negativeControl: control } = record;
  exactKeys(control, ["commit", "digest", "tracks"], "the negative control");
  const { commit, digest } = control;
  if (
    !validString(commit, COMMIT_HEX) ||
    !validString(digest, SHA256_HEX) ||
    [record.baselineCommit, record.candidateCommit].includes(commit) ||
    [record.baselineDigest, record.candidateDigest].includes(digest)
  ) {
    refuse("the negative control needs a distinct measured commit and digest");
  }
  const worse = worseTracks(control.tracks, controlTracks(control.tracks));
  compareControlInputs(record.tracks, control.tracks);
  if (!worse.some((track) => trackRules.has(track)))
    refuse("the negative control did not measure worse on any quality track");
}

function checkResult(record) {
  exactKeys(
    record,
    [
      ...fields,
      "candidateCommit",
      "baselineVersion",
      "baselineCommit",
      "baselineDigest",
      "measuredAt",
      "models",
      "datasets",
      "toolCommit",
      "tracks",
      "negativeControl",
    ],
    "the measurement result",
  );
  checkProvenance(record);
  const worse = worseTracks(record.tracks);
  if (
    record.tracks["multi-hop-inference"].hitsAt10.questions >
    record.tracks["multi-hop"].ndcgAt10.questions
  ) {
    refuse("the inference subgroup exceeds the multi-hop question count");
  }
  checkNegativeControl(record);
  if (worse.length > 0) refuse(`search measured worse in ${worse.join(", ")}`);
}

function checkWaiver(record) {
  exactKeys(
    record,
    [...fields, "reason", "approvalReference", "lastMeasuredVersion"],
    "the waiver",
  );
  const baseline = releaseVersion(record.lastMeasuredVersion);
  if (
    baseline === undefined ||
    baseline.prerelease ||
    typeof record.reason !== "string" ||
    record.reason.trim() === "" ||
    !validString(record.approvalReference, approval)
  ) {
    refuse(
      "the waiver needs a reason, a last measured stable version and a release catalog approval reference",
    );
  }
}

// JSON.parse already checked the grammar. Walk its string and structure tokens to detect
// duplicate keys that JSON.parse would otherwise discard before the public-content check.
function rejectDuplicateKeys(text) {
  const containers = [];
  let previous;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/gsu)) {
    switch (token) {
      case "{":
        containers.push(new Set());
        break;
      case "[":
        containers.push(undefined);
        break;
      case "}":
      case "]":
        containers.pop();
        break;
      case ":":
        recordKey(containers.at(-1), JSON.parse(previous));
        break;
    }
    previous = token;
  }
}

function recordKey(keys, key) {
  if (keys.has(key)) refuse("search evidence contains duplicate object keys");
  keys.add(key);
}

function parseRecord(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    refuse("search evidence is not valid JSON");
  }
  if (!object(record)) refuse("search evidence must be an object");
  rejectDuplicateKeys(text);
  if (record.kind !== "measurement" && record.kind !== "waiver")
    refuse("search evidence has an unknown kind");
  return record;
}

// A record that already cleared an earlier release is read for what it names. Judging it again by
// today's rules would let a later tightening of the schema refuse every release from then on.
export function readSearchQualityIdentity(text) {
  const record = parseRecord(text);
  if (
    releaseVersion(record.candidateVersion) === undefined ||
    !validString(record.candidateDigest, SHA256_HEX)
  ) {
    refuse("search evidence has an invalid candidate identity");
  }
  return record;
}

export function readSearchQualityEvidence(text) {
  const record = parseRecord(text);
  publicEvidenceContent(record);
  checkRecordIdentity(record);
  if (record.kind === "measurement") checkResult(record);
  else checkWaiver(record);
  return record;
}
