import { createHash } from "node:crypto";
import { URL } from "node:url";
import { requireLab } from "./lab-session.mjs";

const LABEL = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u;
const OPERATIONS = new Set([
  "github-lab-seed",
  "github-lab-preflight",
  "github-lab-sample",
  "github-lab-read-qualification",
  "github-pod-browser",
  "github-settings-browser",
  "github-reads-browser",
  "github-everyday-browser",
  "github-release3-browser",
]);
const LABEL_FIELDS = new Set([
  "reason",
  "sourceFile",
  "code",
  "fixture",
  "state",
  "deployment",
  "tool",
  "revision",
]);
const NUMERIC_FIELDS = new Set([
  "fixtureCount",
  "accountCount",
  "fileCount",
  "sourceLine",
  "bindings",
  "toolCount",
  "toolCatalogBytes",
  "itemCount",
  "nativeStatus",
  "filePageCounts",
  "hiddenCount",
  "outsideRequests",
  "decisionCount",
  "successfulReads",
  "drilldowns",
  "reviewQueueCount",
  "fixturePullRequests",
  "fixtureReadChecks",
  "failureEntryCount",
  "logExcerptBytes",
  "auditPullCount",
  "auditFollowCount",
  "auditLackCount",
  "auditNoneCount",
  "runAttemptBefore",
  "runAttemptAfter",
  "assetCount",
  "notesByteCount",
  "windowPullCount",
  "windowMergedCount",
  "windowReviewerCount",
]);
const FLAG_FIELDS = new Set([
  "passed",
  "complete",
  "preflightComplete",
  "persisted",
  "modelNotice",
  "openAndReviewQueue",
  "labGenerationComplete",
  "remoteStateUnchanged",
  "nativeLargeDiffRefused",
  "hostileReadsBounded",
  "refusedBeforeScopeAddition",
  "cardsPersisted",
  "baseAdvancedBeforeApproval",
  "staleBaseRefused",
  "notesDigestEqual",
]);
const ROW_ARRAYS = new Set(["cases", "hiddenContent"]);
const DIGEST_FIELDS = new Set(["headDigest", "fixtureDigest", "modelDigest"]);

const VERIFIED_LAB_MODELS = new Set(["keiko-gemma4-31b-8bit", "keiko-qwen36-35b-8bit"]);
const EVIDENCE_MODELS = new Set([...VERIFIED_LAB_MODELS, "scripted", "verified-local"]);

export function labModelEvidence(model, scriptedModelId) {
  requireLab(typeof model === "string" && model.length > 0, "missing-lab-model");
  return checkedLabEvidence({
    model:
      model === scriptedModelId
        ? "scripted"
        : VERIFIED_LAB_MODELS.has(model)
          ? model
          : "verified-local",
    modelDigest: createHash("sha256").update(model).digest("hex"),
  });
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeScalar(field, value) {
  if (FLAG_FIELDS.has(field)) return typeof value === "boolean";
  if (NUMERIC_FIELDS.has(field)) return isCount(value);
  if (typeof value !== "string") return false;
  if (field === "operation") return OPERATIONS.has(value);
  if (field === "model") return EVIDENCE_MODELS.has(value);
  if (DIGEST_FIELDS.has(field)) return /^[a-f0-9]{64}$/u.test(value);
  return LABEL_FIELDS.has(field) && value.length <= 100 && LABEL.test(value);
}

function safeField(field, value, depth) {
  if (field === "large") return safeRecord(value, depth + 1);
  if (field === "filePageCounts")
    return Array.isArray(value) && value.length <= 64 && value.every(isCount);
  if (ROW_ARRAYS.has(field))
    return (
      Array.isArray(value) && value.length <= 64 && value.every((row) => safeRecord(row, depth + 1))
    );
  return safeScalar(field, value);
}

function safeRecord(value, depth) {
  if (depth > 2 || value === null || typeof value !== "object") return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(([field, item]) => safeField(field, item, depth));
}

/** Project only body-free receipt fields and reject known session data before writing. */
export function checkedLabEvidence(value, privateValues = []) {
  requireLab(safeRecord(value, 0), "unsafe-lab-evidence");
  const serialized = JSON.stringify(value);
  const markers = privateValues.filter((entry) => typeof entry === "string" && entry.length >= 5);
  requireLab(
    markers.every((marker) => !serialized.includes(marker)),
    "unsafe-lab-evidence",
  );
  return value;
}

// GitHub's web and API hosts as a host, not as part of a longer name such as "notgithub.com".
const GITHUB_HOST = /(?<![a-z0-9.-])(?:api\.)?github\.com(?![a-z0-9-])/iu;

function* loggedTexts(value) {
  if (typeof value === "string") yield value;
  if (value === null || typeof value !== "object") return;
  for (const [field, item] of Object.entries(value)) {
    yield field;
    yield* loggedTexts(item);
  }
}

function loggedEvent(line) {
  try {
    return JSON.parse(line);
  } catch {
    // A line that is no event is still read: as the text it is.
    return line;
  }
}

/**
 * Whether a persisted Activity Log names GitHub's web or API host: in any field name or value of
 * any event, or in a line that is no event. This reads what was written to check that the
 * destination of a connection was not disclosed. It validates and admits no URL.
 */
export function activityLogNamesGitHubHost(lines) {
  for (const line of lines.split("\n")) {
    if (line.trim() === "") continue;
    for (const text of loggedTexts(loggedEvent(line))) {
      if (GITHUB_HOST.test(text)) return true;
    }
  }
  return false;
}

const CREDENTIAL = /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/u;
const ABSOLUTE_PATH =
  /(?:^|[\s"'\x60(=])(?:\/(?:Users|home|tmp|private|var|etc|opt|mnt)\/|[A-Za-z]:[\\/])/mu;
const REPOSITORY =
  /(?<![\w/.-])[A-Za-z0-9][A-Za-z0-9-]{0,38}\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?![\w/.-])/gu;
const REMOTE_URL = /\bhttps?:\/\/[^\s"'\x60<>()]+/giu;

function containsLabRepository(text) {
  for (const [, name] of text.matchAll(REPOSITORY)) {
    if (name.toLowerCase().split("-").includes("lab")) return true;
  }
  return false;
}

function privateAddress(host) {
  return /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[)/iu.test(
    host,
  );
}

function isPrivateEndpoint(match) {
  const [text] = match;
  if (!URL.canParse(text)) return true;
  const url = new URL(text);
  return (
    privateAddress(url.hostname) ||
    /\.(?:local|test|invalid|internal)$/iu.test(url.hostname) ||
    containsLabRepository(
      url.pathname
        .replace(/^\/(?:repos\/)?/u, "")
        .split("/")
        .slice(0, 2)
        .join("/"),
    )
  );
}

/** The tracked operator guide uses variables for actual repositories, endpoints and paths. */
export function checkedLabGuide(text) {
  requireLab(
    !CREDENTIAL.test(text) &&
      !ABSOLUTE_PATH.test(text) &&
      !containsLabRepository(text) &&
      !Array.from(text.matchAll(REMOTE_URL)).some(isPrivateEndpoint),
    "unsafe-lab-guide",
  );
}
