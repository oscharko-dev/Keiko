// Document corpus lab (#4836): turns the product's indexing event stream into a body-free outcome
// per document, and judges an outcome against the expectation the corpus list fixed beforehand.
//
// A document's cause is the closed `IndexingJobError.code` the product reports for it. The message
// is kept only as a SHA-256, never as text, a path or document content.
import { createHash } from "node:crypto";

// The product's closed failure codes a document or a job may carry. A code outside this list is a
// finding of its own: the product named no real cause. Sources: `DiscoveryErrorCode`
// (discovery/types.ts, reported as `DISCOVERY_FAILED:<code>`), `IndexingErrorCode`
// (indexing/types.ts), `RESOURCE_POLICY_EXCEEDED` (indexing/bounded-indexing.ts),
// `INDEXING_INTERNAL_ERROR_CODE` (indexing/orchestrator.ts) and the contracts'
// `INDEXING_EMBEDDING_STOPPED_ERROR_CODES`. document-corpus-lab-outcome.test.mjs pins this list
// against those sources, so a code the product adds cannot be misnamed here.
const DISCOVERY_CODES = Object.freeze([
  "PATH_ESCAPE",
  "READ_FAILED",
  "OVERSIZED_FILE",
  "UNSUPPORTED_FORMAT",
  "CANCELLED",
  "MALFORMED_INPUT",
  "PARSER_TIMEOUT",
  "PARSER_FAILED",
  "PERSISTENCE_FAILED",
  "ENCRYPTED_DOCUMENT",
  "POLICY_DENIED",
  "STAT_FAILED",
  "LIMIT_REACHED",
  "INVALID_SCOPE",
  "INTERNAL_ERROR",
]);
const INDEXING_CODES = Object.freeze([
  "INCOMPATIBLE_EMBEDDING_IDENTITY",
  "EMBEDDING_ADAPTER_FAILED",
  "EMBEDDING_GATEWAY_UNAVAILABLE",
  "MAJORITY_DOCUMENTS_FAILED",
  "DISCOVERY_FAILED",
  "CHUNKING_FAILED",
  "CONTEXTUAL_RETRIEVAL_FAILED",
  "POLICY_DENIED",
  "CANCELLED",
  "CAPSULE_NOT_FOUND",
  "INVALID_OPTIONS",
  "PERSISTENCE_FAILED",
  "RESOURCE_POLICY_EXCEEDED",
  "INDEXING_INTERNAL_ERROR",
]);
// Written only by store recovery for a job a process left `running`; never a real in-process cause.
export const INTERRUPTED_CODE = "INDEXING_INTERRUPTED";

const CLOSED_CODES = new Set([
  ...INDEXING_CODES,
  ...DISCOVERY_CODES.map((code) => `DISCOVERY_FAILED:${code}`),
]);

/** Every closed cause, sorted; a test pins it to the product's own sources in both directions. */
export function closedCauses() {
  return [...CLOSED_CODES].sort();
}

/** Whether a reported cause code belongs to the product's closed sets. */
export function isClosedCause(code) {
  return typeof code === "string" && CLOSED_CODES.has(code);
}

const shortDigest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * A failure code as the result may hold it. Product output is untrusted: a code outside the closed
 * sets could carry a path or document text, so only a closed code (or the recovery code, its own
 * finding) is kept as it is, and any other value becomes `open:<digest>`, still a finding.
 */
export function safeCause(code) {
  if (isClosedCause(code) || code === INTERRUPTED_CODE) return code;
  return `open:${shortDigest(String(code))}`;
}

const ERROR_NAME = /^[A-Za-z_$][\w$]{0,63}$/u;

/** An error's name as the result may hold it: a bounded identifier, otherwise only its digest. */
export function safeErrorName(name) {
  return typeof name === "string" && ERROR_NAME.test(name)
    ? name
    : `unnamed-error:${shortDigest(String(name))}`;
}

export function messageDigest(message) {
  return createHash("sha256")
    .update(typeof message === "string" ? message : "")
    .digest("hex");
}

function baseName(relativePath) {
  return String(relativePath).split(/[\\/]/).pop();
}

const isObject = (value) => typeof value === "object" && value !== null;
const isCount = (value) => Number.isInteger(value) && value >= 0;

const isError = (value) => isObject(value) && typeof value.code === "string";
const isText = (value) => typeof value === "string";
const optionalText = (value) => value === undefined || typeof value === "string";
const RESULT_COUNTERS = [
  "totalDocuments",
  "processedDocuments",
  "failedDocuments",
  "skippedDocuments",
];
// IndexingResult as the lab reads it: whole-number counters and a failure with a code.
const isResult = (value) =>
  isObject(value) &&
  RESULT_COUNTERS.every((key) => isCount(value[key])) &&
  (value.lastError === undefined || isError(value.lastError));
// Each terminal kind carries a result with its own status (the orchestrator's terminal step).
const endsWith = (status) => (event) => isResult(event.result) && event.result.status === status;
const SKIP_REASONS = new Set(["unchanged", "already-embedded", "unsupported"]);

/** The kinds that end a job; each carries the job's result. */
export const TERMINAL_KINDS = new Set(["job-completed", "job-cancelled", "job-failed"]);

// Every kind of the product's closed IndexingEvent union, with the fields the lab reads and their
// closed values. Product output is untrusted: an event of another kind, without those fields or with
// a value outside its union is the job's finding, never a fault of the lab's tracking.
// The tracker names every document event by its `relativePath` or `documentId`, whichever it carries,
// so each document kind checks both wherever they appear, also where the union does not declare them.
const documentShape = (check) => (event) =>
  optionalText(event.relativePath) && optionalText(event.documentId) && check(event);

const EVENT_SHAPES = {
  "job-started": () => true,
  "document-discovered": documentShape((event) => isText(event.relativePath)),
  "document-extracted": documentShape(
    (event) => isText(event.documentId) && isText(event.relativePath),
  ),
  "document-chunked": documentShape(
    (event) => isText(event.documentId) && isCount(event.chunkCount),
  ),
  "document-embedded": documentShape(
    (event) => isText(event.documentId) && isCount(event.vectorCount),
  ),
  "document-skipped": documentShape(
    (event) => isText(event.documentId) && SKIP_REASONS.has(event.reason),
  ),
  "document-failed": documentShape((event) => isError(event.error)),
  "job-completed": endsWith("succeeded"),
  "job-cancelled": endsWith("cancelled"),
  "job-failed": endsWith("failed"),
};

/** The problem with an event the product yielded, or null when the lab can read it. */
export function eventFlaw(event) {
  if (!isObject(event) || typeof event.kind !== "string") return "malformed-event:no-kind";
  if (!Object.hasOwn(EVENT_SHAPES, event.kind)) return "malformed-event:unknown-kind";
  return EVENT_SHAPES[event.kind](event) ? null : `malformed-event:${event.kind}`;
}

function trackerHandlers({ pathById, stateOf, settle }) {
  return {
    "document-extracted": (event, name) => {
      pathById.set(String(event.documentId), name);
      stateOf(name);
    },
    "document-chunked": (event, name) => {
      stateOf(name).chunks = event.chunkCount;
    },
    "document-embedded": (event, name) => {
      stateOf(name).vectors += event.vectorCount;
      settle(name);
    },
    "document-failed": (event, name) => {
      stateOf(name).terminal = {
        outcome: "failed",
        cause: safeCause(event.error.code),
        messageSha256: messageDigest(event.error.message),
      };
      settle(name);
    },
    "document-skipped": (event, name) => {
      const state = stateOf(name);
      if (event.reason === "unsupported") state.terminal = { outcome: "skipped-unsupported" };
      else state.terminal ??= { outcome: "unchanged" };
      settle(name);
    },
  };
}

// The job's source is flat, so a document the lab placed is reported by its bare file name; any
// other path (another folder, an absolute path, a name the lab did not place) is unattributed.
// Without `placed` (a test that places nothing) the file name alone is used.
function attributedName(relativePath, placed) {
  if (placed === undefined) return baseName(relativePath);
  return placed.has(String(relativePath)) ? String(relativePath) : UNATTRIBUTED;
}

/** Where an event goes that names no document the lab placed or learned. */
export const UNATTRIBUTED = "(unattributed)";

/**
 * Collects one job's events per document file. Only counts, closed codes and digests are kept.
 * `settled` counts documents that reached a final event, which the cancel step waits for, each
 * unattributed one on its own. `names` seeds document id to file name pairs an earlier run on the
 * same store learned (see `names()`).
 * `placed` holds the file names the lab put into the job's folder: an event naming any other file
 * is kept under `(unattributed)`, a finding, so a name the product made up never enters the result.
 */
export function createDocumentTracker({ names = [], placed } = {}) {
  const pathById = new Map(names);
  const states = new Map();
  const settled = new Set();
  const stateOf = (name) => {
    if (!states.has(name)) states.set(name, { chunks: 0, vectors: 0, terminal: undefined });
    return states.get(name);
  };
  const nameFor = (event) =>
    event.relativePath === undefined
      ? pathById.get(String(event.documentId))
      : attributedName(event.relativePath, placed);
  // Unattributed events share one key, so each one that settles a document is counted on its own:
  // the product counts every such document, and the counter check must not blame it for that.
  let unattributedSettled = 0;
  const settle = (name) => {
    if (name === UNATTRIBUTED) unattributedSettled += 1;
    else settled.add(name);
  };
  const handlers = trackerHandlers({ pathById, stateOf, settle });
  // Documents with any event so far, a discovery included; one first seen after the cancel is work
  // the job started late.
  const seen = new Set();
  // A discovery of a path the lab did not place leaves its trace under `(unattributed)`, a finding.
  const observeDiscovery = (name) => {
    seen.add(name);
    if (name === UNATTRIBUTED) stateOf(name);
  };
  return {
    observe(event) {
      if (event.kind === "document-discovered") observeDiscovery(nameFor(event));
      const handler = handlers[event.kind];
      if (handler === undefined) return;
      const name = nameFor(event) ?? UNATTRIBUTED;
      seen.add(name);
      handler(event, name);
    },
    settledCount: () => settled.size + unattributedSettled,
    seenCount: () => seen.size,
    names: () => [...pathById],
    snapshot: () => snapshotStates(states),
  };
}

function finalOutcome(state) {
  if (state.terminal !== undefined) return state.terminal;
  if (state.chunks === 0) return { outcome: "empty" };
  // Indexed means searchable: chunks alone, with no vector and no failure, is an outcome of its own.
  return { outcome: state.vectors > 0 ? "indexed" : "not-embedded" };
}

function snapshotStates(states) {
  const out = {};
  for (const name of [...states.keys()].sort()) {
    const state = states.get(name);
    out[name] = { ...finalOutcome(state), chunks: state.chunks, vectors: state.vectors };
  }
  return out;
}

/**
 * Merges a cancelled run and its resumed run into the state the store ends in. A document the
 * resumed run only reports as unchanged keeps what the first run gave it.
 */
export function mergeResumed(first, resumed) {
  const merged = {};
  for (const name of [...new Set([...Object.keys(first), ...Object.keys(resumed)])].sort()) {
    const before = first[name];
    const after = resumed[name];
    if (after === undefined || (after.outcome === "unchanged" && before !== undefined)) {
      merged[name] = before;
    } else {
      merged[name] = after;
    }
  }
  return merged;
}

/** Projection of a document state used for equality: outcome, cause and its digest. */
export function outcomeKey(state) {
  if (state === undefined) return "missing";
  return [state.outcome, state.cause ?? "", state.messageSha256 ?? ""].join("|");
}

/** Judges an observed outcome against the fixed expectation of its entry. */
export function judge(expected, observed) {
  if (expected.outcome === "undecided") return "undecided";
  if (observed.outcome !== expected.outcome) return "finding";
  if (expected.outcome === "failed" && observed.cause !== expected.cause) return "finding";
  return "as-expected";
}

/** Problems with how a failure is named: an open code, or the recovery code for an in-process run. */
export function causeProblems(observed) {
  if (observed.outcome !== "failed") return [];
  if (observed.cause === INTERRUPTED_CODE) return ["interrupted-code-for-in-process-failure"];
  return isClosedCause(observed.cause) ? [] : ["cause-outside-closed-set"];
}
