import { TREE_PROVEN_RELEASE_JOBS } from "./release-qualification-jobs.mjs";
import { STAGED_ROOT_NAME } from "./staged-npm-root.mjs";
export { stagedNpmRootArtifact } from "./staged-npm-root.mjs";
import { SIGNED_ADMISSION_JOB } from "./mac-evidence.mjs";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { EXPECTED_EXACT_TOOLCHAINS } from "../check-runtime-toolchain.mjs";
import { sha256FileChunked } from "./digest.mjs";
import {
  ACTIVITY_LOG_DIRECTORY_NAME,
  orderActivityLogFileNames,
  readableActivityLogFileNames,
} from "../../packages/keiko-contracts/dist/activity-log-files.js";
import {
  ACTIVITY_LOG_ERROR_KINDS,
  ACTIVITY_LOG_OPERATION_REGISTRY,
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  DIAGNOSTIC_SUFFICIENCY_REASONS,
  diagnosticSufficiencyStatus,
  isActivityLogCorrelationId,
} from "../../packages/keiko-contracts/dist/observability.js";
import {
  CODING_WORKBENCH_RUNTIME_FAILURE_CODES,
  CODING_WORKBENCH_RUNTIME_STATE_NAMES,
} from "../../packages/keiko-contracts/dist/coding-workbench-runtime-constants.js";
import { validateCodingWorkbenchRuntimeSnapshot } from "../../packages/keiko-contracts/dist/coding-workbench-runtime-api.js";
import { reviewedRelease } from "./coding-runtime-releases.mjs";
import {
  platformRuntimePackageName,
  platformRuntimePackages,
  requiredPlatformRuntimePackageNames,
} from "../release-workspace-policy.mjs";

// The release failure report is printed to public CI logs. Only reviewed closed values may cross
// that boundary; a future producer that changes its vocabulary is redacted until reviewed here.
const FAILURE_CODES = new Set([
  "runtime-unavailable",
  "active-run-conflict",
  "invalid-intent",
  "approval-activation-failed",
  "authority-resolution-failed",
  "authority-expired",
  "authority-replayed",
  "task-drift",
  "workspace-drift",
  "project-drift",
  "branch-drift",
  "scope-drift",
  "budget-drift",
  "authority-budget-exceeded",
  "source-drift",
  "runtime-failed",
  "revoked",
  "recovery-required",
  "replay-cap-exhausted",
  "issue-context-unavailable",
  "question-answer-rejected",
  "delivery-not-evidenced",
  "model-unavailable",
  "workspace-unqualified",
  "prompt-allowance-exhausted",
  "envelope-duration-exhausted",
  "output-exhausted-repeated",
  "output-limit-reached",
  "provider-unavailable",
  "model-turn-failed",
  "edits-blocked",
  "edit-retries-exhausted",
  "runtime-supervisor-grants-acl",
  "runtime-supervisor-grants-directory",
  "runtime-supervisor-grants-capability",
  "runtime-supervisor-gateway-connect",
  "runtime-supervisor-gateway-admit",
  "runtime-supervisor-no-desktop",
  "runtime-supervisor-image-path",
  "runtime-supervisor-refused",
  "runtime-path-lookup-denied",
  "provider-failed",
  "stream-incomplete",
  "turn-rejected",
]);
const ERROR_KINDS = new Set(ACTIVITY_LOG_ERROR_KINDS);
const REGISTERED_OPERATIONS = new Map(
  ACTIVITY_LOG_OPERATION_REGISTRY.map((operation) => [operation.op, operation]),
);
const SUFFICIENCY_REASONS = new Set(DIAGNOSTIC_SUFFICIENCY_REASONS);
const OUTCOMES = new Set(["accepted", "cancelled", "failed", "output-limit"]);
const PUBLICATION_REASONS = new Set([
  "published",
  "event-hub-unavailable",
  "terminal-run",
  "invalid-event",
  "sequence-exhausted",
  "capacity-pressure",
]);
const START_DIAGNOSTIC_CODES = [
  "adapter-profile-mismatch",
  "archive-digest-mismatch",
  "egress-unqualified",
  "env-secret-denied",
  "executable-tree-digest-mismatch",
  "gateway-non-loopback",
  "history-initialization",
  "host-unavailable",
  "initial-turn-dispatch",
  "initial-turn-recovery",
  "launch-resolution",
  // #4068: a Windows start the broker cannot confine, refused before anything spawns.
  "launch-resolution:workspace-location-unsupported:local-checkout",
  "launch-resolution:workspace-volume-unsupported:non-system-volume",
  "manager-exception",
  "model-unavailable",
  "payload-missing",
  "platform-unsupported",
  "protocol-schema-mismatch",
  "qualification-missing",
  "redistribution-unapproved",
  "repository-unavailable",
  "run-mismatch",
  "runtime-already-running",
  "runtime-crashed",
  "runtime-profile-open",
  "runtime-reap-unproven",
  "runtime-run-mismatch",
  "spawn-failed",
  "start-aborted",
  "start-timeout",
  "sidecar-missing",
  "sidecar-unmanaged",
  "runtime-state-unavailable",
  "runtime-unqualified",
  "runtime-version-mismatch",
  "signature-unverified",
  "workspace-contains-runtime",
  "workspace-root-denied",
  "workspace-unqualified",
].map((reason) => `stage=start:reason=${reason}`);
const HANDSHAKE_DIAGNOSTIC_CODES = [
  "target-attestation",
  "config-materialization",
  "endpoint",
  "authenticated-health",
  "authenticated-health-version",
  "unauthenticated-health",
  "openapi-digest",
  "gateway-challenge",
  "tool-facade-challenge",
  "sse-history-reconciliation",
  "session-echo",
  "endpoint-invalid",
  "preparation-missing",
  "readiness-failed",
  "handshake-rejected",
  "timeout",
  "unclassified",
];
const DIAGNOSTIC_CODES = new Set([...START_DIAGNOSTIC_CODES, ...HANDSHAKE_DIAGNOSTIC_CODES]);
const DIAGNOSTIC_SOURCES = new Set([
  "coding-runtime.start",
  "coding-runtime.history",
  "coding-runtime.handshake",
  "coding-runtime.exit",
  "coding-runtime.stderr",
]);
const TASK_OUTCOME_STATUSES = new Set(["cancelled", "failed", "signalled", "succeeded"]);
const DROPPED_EVENT_REASONS = new Set(["no-live-run", "run-mismatch"]);
const LAUNCH_PHASES = new Set([
  "gateway-policy",
  "platform-identity",
  "runtime-path",
  "workspace-path",
  "git-attestation",
  "sandbox-plan",
  "process-spawn",
  "launcher-diagnostics",
  "tree-ownership",
]);
const DIAGNOSTIC_OPERATIONS = new Set([
  "runtime.confinement.failed",
  "runtime.confinement.unavailable",
  "coding-runtime.run.started",
  "coding-runtime.dev-lane.activated",
  "coding-runtime.readiness.phase",
  "coding-runtime.readiness.failed",
  "coding-runtime.initial-turn.dispatch-failed",
  "coding-runtime.run.settled",
  "coding-runtime.run.shutdown",
  "coding-runtime.safe-activity",
  "coding-runtime.event.dropped",
  "coding-runtime.operation.refused",
  "coding-sidecar.gateway.request-validated",
  "coding-sidecar.gateway.tool-availability",
  "coding-sidecar.gateway.rejected",
  "coding-sidecar.gateway.turn-failed",
  "coding-sidecar.gateway.outcome",
  "coding-sidecar.gateway.usage-settled",
  "server.diagnostic.failure",
  "chat.request.compatibility-retry",
]);

function closedField(line, name, values) {
  const value = line[name];
  if (typeof value !== "string") return {};
  return { [name]: values.has(value) ? value : "[redacted]" };
}

function relevantFailureLine(line) {
  return line !== null && typeof line === "object" && DIAGNOSTIC_OPERATIONS.has(line.op);
}

export function customerShapeFailureSummary(lines, requests, firstRequest) {
  const timeline = lines
    .filter(relevantFailureLine)
    .slice(-24)
    .map((line) => ({
      op: line.op,
      ...closedField(line, "failureCode", FAILURE_CODES),
      ...closedField(line, "errorKind", ERROR_KINDS),
      ...closedField(line, "outcome", OUTCOMES),
      ...closedField(line, "publicationReason", PUBLICATION_REASONS),
      ...closedField(line, "diagnosticOperation", DIAGNOSTIC_SOURCES),
      ...closedField(line, "code", DIAGNOSTIC_CODES),
      ...closedField(line, "taskOutcomeStatus", TASK_OUTCOME_STATUSES),
      ...closedField(line, "reason", DROPPED_EVENT_REASONS),
      ...closedField(line, "launchPhase", LAUNCH_PHASES),
      ...(typeof line.terminal === "boolean" ? { terminal: line.terminal } : {}),
      ...(Number.isInteger(line.exitCode) ? { exitCode: line.exitCode } : {}),
      ...(Number.isInteger(line.diagnosticLineCount)
        ? { diagnosticLineCount: line.diagnosticLineCount }
        : {}),
    }));
  return {
    activityLineCount: lines.length,
    timeline,
    requestCount: requests.length - firstRequest,
    requests: requests.slice(firstRequest, firstRequest + 12).map((request) => {
      const fields = request !== null && typeof request === "object" ? request : {};
      return {
        stream: fields.stream === true,
        hasStreamOptions: fields.hasStreamOptions === true,
        delayed: fields.delayed === true,
        truncated: fields.truncated === true,
        deliveredToolCall: fields.deliveredToolCall === true,
      };
    }),
  };
}

/**
 * The folder the qualification's Workbench window holds, as a closed class: the run's preflight
 * refuses the Yarn project itself (`workspace-contains-runtime`), because the installed runtime
 * lives in its `node_modules`, so a window on the project instead of the provisioned repository
 * fails the turn. Paths never cross into the public CI log, only these classes.
 */
export function customerShapeFolderClass(value, repository, project) {
  if (typeof value !== "string" || value.trim() === "") return "absent";
  if (value === repository) return "provisioned";
  if (value === project) return "project-root";
  return "other";
}

/** The same class for the repository chooser, which shows the folder's name, not its path. */
export function customerShapeChooserClass(label, repository, project) {
  const text = typeof label === "string" ? label.trim() : "";
  if (text === "") return "absent";
  if (text.includes(basename(repository))) return "provisioned";
  if (text.includes(basename(project))) return "project-root";
  return "other";
}

const FOLDER_CLASSES = new Set(["absent", "provisioned", "project-root", "other"]);

function folderClassOf(value) {
  return FOLDER_CLASSES.has(value) ? value : "other";
}

/**
 * Where the Workbench window's folder came from, for a failure report: the stored layout the
 * qualification seeded (scope key present, window found, its `repositoryPath`), how many layout
 * scopes the browser holds, and what the repository chooser shows. Counts and closed classes only.
 */
export function customerShapeWorkbenchFolderFacts(observed) {
  const facts = observed !== null && typeof observed === "object" ? observed : {};
  const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
  return {
    layoutStored: facts.layoutStored === true,
    layoutScopeCount: count(facts.layoutScopeCount),
    windowCount: count(facts.windowCount),
    windowFound: facts.windowFound === true,
    cfgFolder: folderClassOf(facts.cfgFolder),
    chooserFolder: folderClassOf(facts.chooserFolder),
  };
}

export function customerShapeRequestEvidence(requests, firstRequest) {
  const current = requests.slice(firstRequest);
  return {
    rejectedOptionalField: current.some((request) => request.stream && request.hasStreamOptions),
    compatibleRetry: current.some((request) => request.stream && !request.hasStreamOptions),
    delayedAcceptedStream: current.some(
      (request) => request.stream && !request.hasStreamOptions && request.delayed === true,
    ),
  };
}

export function completedToolRoundTripEvidence(requests, firstRequest) {
  const current = requests.slice(firstRequest);
  const emitted = current.findIndex((request) => request.deliveredToolCall === true);
  return (
    emitted >= 0 && current.slice(emitted + 1).some((request) => request.completedDiscoveryResult)
  );
}

export function completedTurnEvidence(lines, runId) {
  const usage = lines.find(
    (line) =>
      line.op === "coding-sidecar.gateway.usage-settled" &&
      line.parentCorrelationId === runId &&
      Number.isInteger(line.completionTokens) &&
      line.completionTokens > 0,
  );
  return (
    usage !== undefined &&
    typeof usage.correlationId === "string" &&
    usage.correlationId.length > 0 &&
    lines.some(
      (line) =>
        line.op === "coding-sidecar.gateway.outcome" &&
        line.outcome === "accepted" &&
        line.parentCorrelationId === runId &&
        line.correlationId === usage.correlationId,
    )
  );
}

export function linkedFailureEvidence(lines, runId) {
  const turnFailure = lines.find(
    (line) =>
      line.op === "coding-sidecar.gateway.turn-failed" &&
      line.runId === runId &&
      line.parentCorrelationId === runId &&
      typeof line.correlationId === "string" &&
      line.correlationId.length > 0 &&
      (line.published === true ||
        (line.published === false && line.publicationReason === "terminal-run")),
  );
  if (turnFailure === undefined) return undefined;
  const diagnostic = lines.find(
    (line) =>
      line.op === "server.diagnostic.failure" &&
      line.correlationId === turnFailure.correlationId &&
      line.parentCorrelationId === runId &&
      Array.isArray(line.frames) &&
      line.frames.some((frame) => typeof frame === "string" && frame.includes("/dist/")),
  );
  return diagnostic === undefined ? undefined : { turnFailure, diagnostic };
}

function reportSufficiency(value) {
  if (
    !Array.isArray(value?.reasons) ||
    !value.reasons.every((reason) => SUFFICIENCY_REASONS.has(reason)) ||
    value.status !== diagnosticSufficiencyStatus(value.reasons)
  )
    throw new TypeError("support report has contradictory sufficiency");
  return { status: value.status, reasons: value.reasons };
}

function sameOccurrence(line, original) {
  return (
    typeof original.ts === "string" &&
    Number.isSafeInteger(original.seq) &&
    original.seq > 0 &&
    line.ts === original.ts &&
    line.seq === original.seq &&
    line.pid === original.pid
  );
}

function reconstructedLine(report, correlationId, original) {
  return report.analysis.timelines
    .find((timeline) => timeline.correlationId === correlationId)
    ?.lines.find((line) => line.op === original.op && sameOccurrence(line, original));
}

/** Resolve private IDs through the incident anchor and retained source occurrences, not labels. */
export function customerShapeSupportReportCorrelations(report, evidence, runId) {
  const root = report.incident?.correlation.rootCorrelationId;
  if (
    typeof root !== "string" ||
    root.length === 0 ||
    evidence.diagnostic.parentCorrelationId !== runId ||
    evidence.turnFailure.parentCorrelationId !== runId ||
    evidence.turnFailure.correlationId !== evidence.diagnostic.correlationId
  )
    throw new Error("support report lacks the selected run's causal incident anchor");
  const candidates = report.analysis.timelines.filter(
    (timeline) =>
      timeline.correlationId !== root &&
      timeline.lines.some(
        (line) => line.op === evidence.diagnostic.op && sameOccurrence(line, evidence.diagnostic),
      ) &&
      timeline.lines.some(
        (line) => line.op === evidence.turnFailure.op && sameOccurrence(line, evidence.turnFailure),
      ),
  );
  if (candidates.length !== 1)
    throw new Error("support report lost the linked diagnostic occurrence");
  return { runId: root, diagnosticId: candidates[0].correlationId };
}

function reconstructedDiagnostic(report, evidence, correlations) {
  const diagnostic = reconstructedLine(report, correlations.diagnosticId, evidence.diagnostic);
  if (
    diagnostic?.parentCorrelationId !== correlations.runId ||
    diagnostic.errorKind !== evidence.diagnostic.errorKind ||
    !ERROR_KINDS.has(diagnostic.errorKind) ||
    !diagnostic.frames?.some((frame) => frame.includes("/dist/"))
  )
    throw new Error("support report lost the linked typed diagnostic or installed failure site");
  if (
    JSON.stringify(diagnostic.frames) !== JSON.stringify(evidence.diagnostic.frames) ||
    JSON.stringify(diagnostic.causeChain) !== JSON.stringify(evidence.diagnostic.causeChain)
  )
    throw new Error("support report changed the safe failure frame or cause chain");
  return diagnostic;
}

function reconstructedFailure(report, evidence, correlations) {
  const failure = reconstructedLine(report, correlations.runId, evidence.turnFailure);
  const child = reconstructedLine(report, correlations.diagnosticId, evidence.turnFailure);
  if (
    failure?.extra?.failureCode !== evidence.turnFailure.failureCode ||
    !FAILURE_CODES.has(failure.extra.failureCode) ||
    failure.extra.runId !== correlations.runId ||
    child?.parentCorrelationId !== correlations.runId ||
    JSON.stringify(child) !== JSON.stringify(failure)
  )
    throw new Error("support report lost the typed run failure");
  return failure;
}

function reconstructedSeed(report, runId) {
  const seed = report.seed;
  if (
    seed?.correlationId !== runId ||
    seed.sourceArtifact.sha256 !== report.sourceArtifactDigest ||
    seed.sourceArtifact.lineCount !== report.analysis.evidence.supportedLineCount ||
    !seed.timeline.some((line) => line.op === "coding-sidecar.gateway.turn-failed") ||
    !seed.stackFrames?.some((frame) => frame.includes("/dist/")) ||
    !seed.warnings?.some((warning) => warning.includes("no prompt/response body"))
  )
    throw new Error("support report lacks bound deterministic reproduction preparation");
  reportSufficiency(seed.sufficiency);
  return seed;
}

function assertReportEnvelope(report) {
  if (
    report.kind !== "keiko.support.report-analysis" ||
    report.schemaVersion !== 1 ||
    report.authenticity !== "unknown" ||
    !/^[a-f0-9]{64}$/u.test(report.reportDigest) ||
    !/^[a-f0-9]{64}$/u.test(report.sourceArtifactDigest)
  )
    throw new TypeError("support report lacks the validated versioned machine envelope");
}

function partialReportOperations(report) {
  const partial = report.analysis.timelines.flatMap((timeline) =>
    timeline.lines.filter(
      (line) => line.extra?.completeness === "partial" || line.extra?.completeness === "unknown",
    ),
  );
  return [...new Set(partial.map(({ op }) => (REGISTERED_OPERATIONS.has(op) ? op : "[redacted]")))];
}

function timelineOfReport(timeline, report, correlationId) {
  return (
    timeline?.kind === "keiko.support.report-timeline" &&
    timeline.schemaVersion === 1 &&
    timeline.authenticity === "unknown" &&
    timeline.reportDigest === report.reportDigest &&
    timeline.sourceArtifactDigest === report.sourceArtifactDigest &&
    timeline.correlationId === correlationId
  );
}

/**
 * Called on the installed CLI's `--correlation-id --json` view: the validated timeline of one
 * correlation of the same report, the input `keiko investigate --from-timeline` reads.
 */
export function customerShapeSupportTimelineEvidence(timeline, report, correlationId, op) {
  if (
    !timelineOfReport(timeline, report, correlationId) ||
    !Array.isArray(timeline.lines) ||
    !timeline.lines.some((line) => line.op === op)
  )
    throw new TypeError("support report timeline is not the validated view of its correlation");
  return { lineCount: timeline.lines.length, sufficiency: reportSufficiency(timeline.sufficiency) };
}

/** Called on the installed CLI's validated machine view; emits only closed values and counts. */
export function customerShapeSupportReportEvidence(report, evidence, runId, bytes, forbidden) {
  assertReportEnvelope(report);
  const serialized = JSON.stringify(report);
  if (forbidden.some((value) => value.length > 0 && serialized.includes(value)))
    throw new Error("support report analysis retained prohibited synthetic content");
  const selection = reportSufficiency(report.selection);
  const sufficiency = reportSufficiency(report.analysis.sufficiency);
  const correlations = customerShapeSupportReportCorrelations(report, evidence, runId);
  const diagnostic = reconstructedDiagnostic(report, evidence, correlations);
  const failure = reconstructedFailure(report, evidence, correlations);
  const seed = reconstructedSeed(report, correlations.runId);
  return {
    selection,
    sufficiency,
    partialOperations: partialReportOperations(report),
    reportBytes: bytes,
    recordCount: report.analysis.evidence.supportedLineCount,
    errorKind: diagnostic.errorKind,
    failureCode: failure.extra.failureCode,
    frameCount: diagnostic.frames.length,
    causeCount: diagnostic.causeChain?.length ?? 0,
    seedLineCount: seed.timeline.length,
    gatewayAttemptCount: seed.gatewayScript?.attempts.length ?? 0,
    seedWarningCount: seed.warnings.length,
  };
}

const ACTIVE_SEGMENT_SUFFIX = /\.active\.jsonl$/u;

function readIfPresent(path, readText) {
  try {
    return readText(path);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

// The writer seals a full active segment by linking it under the name without `.active` and then
// unlinking the active name, so a segment listed as active can be sealed before it is read. Its
// sealed twin is probed before and after the active read: once it exists the segment is sealed,
// whichever names remain, and its last line is no longer in flight. Retention may delete a listed sealed segment; it is then
// absent from the live log as well (#4673).
function readListedSegment(logs, file, readText) {
  if (file.kind !== "active") {
    const text = readIfPresent(join(logs, file.name), readText);
    return text === undefined ? undefined : { kind: file.kind, text };
  }
  const sealedPath = join(logs, file.name.replace(ACTIVE_SEGMENT_SUFFIX, ".jsonl"));
  const sealed = readIfPresent(sealedPath, readText);
  if (sealed !== undefined) return { kind: "sealed", text: sealed };
  const active = readIfPresent(join(logs, file.name), readText);
  // The sealed name is probed again after the active read: a segment sealed between the two
  // probes still reads under its active name (the link comes before the unlink), and its last
  // line is then no longer in flight.
  const sealedSince = readIfPresent(sealedPath, readText);
  if (sealedSince !== undefined) return { kind: "sealed", text: sealedSince };
  return active === undefined ? undefined : { kind: "active", text: active };
}

// The writer appends a record's newline only before the next record, and an active segment's
// last line may still be in flight. Only that one line may be skipped; any other malformed line
// fails the read.
function parseSegmentLines({ kind, text }) {
  const raw = text.split("\n").filter(Boolean);
  return raw.flatMap((line, index) => {
    try {
      return [JSON.parse(line)];
    } catch (error) {
      if (kind === "active" && index === raw.length - 1) return [];
      throw error;
    }
  });
}

/** Every Activity Log line of a running product's state directory, parsed, in logical order. */
export function activityLogLines(
  stateDir,
  { listNames = readdirSync, readText = (path) => readFileSync(path, "utf8") } = {},
) {
  const logs = join(stateDir, ACTIVITY_LOG_DIRECTORY_NAME);
  return readableActivityLogFileNames(orderActivityLogFileNames(listNames(logs)))
    .filter((file) => file.kind === "active" || file.kind === "sealed")
    .flatMap((file) => {
      const segment = readListedSegment(logs, file, readText);
      return segment === undefined ? [] : parseSegmentLines(segment);
    });
}

const NPM_FAILURE_TARGETS = new Set(Object.keys(platformRuntimePackages));
const NPM_CLEANUP_STAGES = new Set([
  "server-stop",
  "twin-close",
  "artifact-cleanup",
  "scratch-cleanup",
]);
const NPM_FAILURE_STAGES = new Set([
  ...NPM_CLEANUP_STAGES,
  "package-install",
  "server-start",
  "app-session",
  "runtime-readiness",
  "model-activation",
  "workspace-selection",
  "run-start",
  "run-observation",
  "admission-evidence",
]);
const NPM_FAILURE_WORKER_OUTCOMES = new Set(["worker-failed", "worker-deadline", "journey-failed"]);
const NPM_FAILURE_RUN_STATES = new Set(CODING_WORKBENCH_RUNTIME_STATE_NAMES);
const NPM_FAILURE_CODES = new Set(CODING_WORKBENCH_RUNTIME_FAILURE_CODES);
const NPM_RUN_START_ERROR_CODES = new Set([
  // The runtime start route maps these same closed refusal reasons to its API error codes,
  // including start-only reasons that never appear on a run snapshot.
  ...(
    REGISTERED_OPERATIONS.get("coding-runtime.operation.refused")?.fields.reason?.values ?? []
  ).map((failure) => "CODING_RUNTIME_" + failure.replaceAll("-", "_").toUpperCase()),
  "CODING_RUNTIME_UNAVAILABLE",
  // The BFF can refuse session and slot authority before reaching the runtime start route.
  "BROWSER_SESSION_REQUIRED",
  "WORKBENCH_SLOT_UNAVAILABLE",
  "FORBIDDEN_CSRF",
  "FORBIDDEN_HOST",
  "PAYLOAD_TOO_LARGE",
]);
/** The closed refusal codes of the task-workspace routes and of the authority checks before them. */
export const NPM_WORKSPACE_SELECTION_ERROR_CODES = new Set([
  "INVALID_REQUEST",
  "FOLDER_IS_REPOSITORY",
  "PLACE_CHOICE_REQUIRED",
  "MISSING_REPOSITORY",
  "INVALID_BASE_BRANCH",
  "UNSAFE_PATH",
  "BRANCH_CONFLICT",
  "EXISTING_UNMANAGED_PATH",
  "LOCK_CONTENTION",
  "RUN_ACTIVE",
  "ACTIVE_SCHEDULES",
  "PLACE_CHOICE_REQUIRED",
  "FOLDER_IS_REPOSITORY",
  "FOLDER_SELECTION_ATTEMPT_UNAVAILABLE",
  "BROWSER_SESSION_REQUIRED",
  "POINTER_DRIFT",
  "PROVISIONING_FAILED",
  "WORKSPACE_NOT_FOUND",
  "ILLEGAL_TRANSITION",
  "OPERATOR_APPROVAL_REQUIRED",
  "REPAIR_NOT_APPLICABLE",
  "REPAIR_FAILED",
  "CLEANUP_NOT_ELIGIBLE",
  "CLEANUP_FAILED",
  "IDENTITY_PROOF_FAILED",
  "REPOSITORY_UNREACHABLE",
  "WORKSPACE_PROVISIONING_UNAVAILABLE",
  "FORBIDDEN_CSRF",
  "FORBIDDEN_HOST",
  "PAYLOAD_TOO_LARGE",
]);
const NPM_WORKSPACE_SELECTION_OPERATIONS = new Map([
  ["/api/projects", "project-registration"],
  ["/api/task-workspaces/folder/attempt", "folder-reservation"],
  ["/api/task-workspaces/folder", "folder-selection"],
  ["/api/task-workspaces/local", "local-selection"],
]);
const WORKSPACE_LIFECYCLE_OPERATION = "task-workspace.lifecycle";
const WINDOWS_TREE_REAPED_OPERATION = "runtime.confinement.tree-reaped";
const MAX_WINDOWS_EXIT_CODE = 2 ** 32 - 1;
const NPM_FAILURE_OPERATIONS = new Set([
  ...DIAGNOSTIC_OPERATIONS,
  "cli.gateway-service.failed",
  "coding-runtime.dev-lane.refused",
  "coding-runtime.host-memory-admission",
  "coding-runtime.signed-runtime-admission",
  "coding-runtime.workbench-activation",
  "coding-runtime.workbench-checkout.refused",
  "coding-runtime.workbench-slot.refused",
  WORKSPACE_LIFECYCLE_OPERATION,
  WINDOWS_TREE_REAPED_OPERATION,
  "security.windows-local-volume.refused",
  "security.windows-owner-private.refused",
]);
const NPM_DIAGNOSTIC_FIELDS = [
  "state",
  "stage",
  "phase",
  "launchPhase",
  "reason",
  "failureCode",
  "outcome",
  "errorClass",
  "errorKind",
  "diagnosticKind",
  "diagnosticOperation",
  "transportCode",
  "code",
];
const NPM_DIAGNOSTIC_FALLBACKS = {
  errorClass: ERROR_KINDS,
  errorKind: ERROR_KINDS,
  diagnosticOperation: DIAGNOSTIC_SOURCES,
  code: DIAGNOSTIC_CODES,
};

function npmDiagnosticField(line, schema, name) {
  const value = line[name];
  if (typeof value !== "string") return [];
  const definition = schema?.fields[name];
  const known =
    definition?.dataClass === "closed-enum" && Array.isArray(definition.values)
      ? definition.values.includes(value)
      : NPM_DIAGNOSTIC_FALLBACKS[name]?.has(value);
  return [[name, known ? value : "[redacted]"]];
}

function isWindowsExitCode(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_WINDOWS_EXIT_CODE;
}

// The Windows supervisor emits this unsigned DWORD in its typed reap proof. Free-form diagnostic
// codes and process output use the existing redaction.
function npmRuntimeReapFields(line, schema) {
  const definition = schema?.fields.rootExitCode;
  const backends = schema?.fields.backend?.values;
  const { rootExitCode } = line;
  return definition?.type === "integer" &&
    definition.dataClass === "count" &&
    Array.isArray(backends) &&
    backends.includes(line.backend) &&
    isWindowsExitCode(rootExitCode)
    ? { rootExitCode }
    : {};
}

function npmRuntimeStartupFields(line, schema, runRelated) {
  if (
    runRelated !== true ||
    line.op !== "server.diagnostic.failure" ||
    line.diagnosticOperation !== "coding-runtime.exit" ||
    line.source !== "coding-runtime-manager.exit"
  )
    return {};
  const failure = npmDiagnosticField(line, schema, "runtimeStartupFailure");
  const reportedFailure = failure[0]?.[1];
  if (reportedFailure === undefined || reportedFailure === "[redacted]") {
    return Object.fromEntries(failure);
  }
  const startup = [...failure, ...npmDiagnosticField(line, schema, "runtimeStartupPhase")];
  if (["filesystem-access-denied", "filesystem-path-missing"].includes(reportedFailure))
    startup.push(...npmDiagnosticField(line, schema, "runtimeStartupErrno"));
  if (reportedFailure === "filesystem-access-denied")
    startup.push(...npmStartupFilesystemFields(line, schema));
  return Object.fromEntries(startup);
}

function npmStartupFilesystemFields(line, schema) {
  const operation = npmDiagnosticField(line, schema, "runtimeStartupFsOperation");
  const reportedOperation = operation[0]?.[1];
  if (reportedOperation === undefined || reportedOperation === "[redacted]") return operation;
  const role = npmDiagnosticField(line, schema, "runtimeStartupPathRole");
  if (role.length !== 0) return [...operation, ...role];
  const disposition = npmDiagnosticField(line, schema, "runtimeStartupPathDisposition");
  return disposition[0]?.[1] === "[redacted]" ? operation : [...operation, ...disposition];
}

function npmWorkspaceLifecycleFields(line, schema) {
  if (line.op !== WORKSPACE_LIFECYCLE_OPERATION) return {};
  return {
    ...Object.fromEntries(npmDiagnosticField(line, schema, "operation")),
    ...closedField(line, "failureKind", NPM_WORKSPACE_SELECTION_ERROR_CODES),
  };
}

function npmRuntimeFailureTimeline(lines, runId) {
  return lines
    .filter((line) => NPM_FAILURE_OPERATIONS.has(line?.op))
    .slice(-24)
    .map((line) => {
      const schema = REGISTERED_OPERATIONS.get(line.op);
      const runRelated = runId === undefined ? undefined : line.correlationId === runId;
      return {
        op: line.op,
        ...(runRelated === undefined ? {} : { runRelated }),
        ...Object.fromEntries(
          NPM_DIAGNOSTIC_FIELDS.flatMap((name) => npmDiagnosticField(line, schema, name)),
        ),
        ...npmWorkspaceLifecycleFields(line, schema),
        ...npmRuntimeStartupFields(line, schema, runRelated),
        ...(runRelated === true && line.op === WINDOWS_TREE_REAPED_OPERATION
          ? npmRuntimeReapFields(line, schema)
          : {}),
      };
    });
}

function readNpmRuntimeFailureActivity(stateDir, runId, request) {
  try {
    const lines = activityLogLines(stateDir);
    const related =
      request === undefined
        ? lines
        : lines.filter(
            (line) => request.requestId !== undefined && line?.correlationId === request.requestId,
          );
    return {
      activityLog: "read",
      timeline: npmRuntimeFailureTimeline(related, runId),
    };
  } catch {
    return { activityLog: "unavailable", timeline: [] };
  }
}

function isHttpStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599;
}

function npmRunStartFailure(value) {
  const { kind, status } = value ?? {};
  if (kind === "no-response") return { kind };
  if (kind === "invalid-snapshot" && status === 200) return { kind, status };
  if (kind !== "http-rejection" || !isHttpStatus(status) || status === 200) return undefined;
  return { kind, status, ...closedField(value, "code", NPM_RUN_START_ERROR_CODES) };
}

function observedRequestId(value) {
  return isActivityLogCorrelationId(value) && value !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID
    ? value
    : undefined;
}

async function readQualificationJson(readBody) {
  try {
    return await readBody();
  } catch {
    // A JSON reader may include a body fragment in its exception.
    return undefined;
  }
}

/** A successful HTTP exchange may still report that the selected model could not chat. */
export async function assertCustomerShapeModelActivation(status, modelId, readBody) {
  if (status !== 200) throw new Error("the synthetic model did not activate");
  const report = await readQualificationJson(readBody);
  const { modelId: reportedModel, overallStatus, probes } = report ?? {};
  const chat = Array.isArray(probes) ? probes.filter((probe) => probe?.name === "chat") : [];
  if (
    reportedModel !== modelId ||
    (overallStatus !== "ready" && overallStatus !== "partial") ||
    chat.length !== 1 ||
    chat[0].status !== "passed"
  ) {
    throw new Error("the synthetic model did not activate");
  }
}

/** Admit an actual run snapshot and capture closed evidence for any failure before it. */
export async function assertNpmRuntimeRunStart(dispatch, recordFailure) {
  let response;
  try {
    response = await dispatch();
  } catch {
    recordFailure({ kind: "no-response" }, undefined);
    throw new Error("the installed runtime start returned no response");
  }
  const { status, readBody, requestId } = response;
  const body = await readQualificationJson(readBody);
  if (status !== 200) {
    const refusal = npmRunStartFailure({ kind: "http-rejection", status, code: body?.error?.code });
    if (refusal !== undefined) recordFailure(refusal, observedRequestId(requestId));
    throw new Error("the installed runtime start was refused");
  }
  const snapshot = validateCodingWorkbenchRuntimeSnapshot(body);
  if (!snapshot.ok || snapshot.value.runId === undefined) {
    recordFailure({ kind: "invalid-snapshot", status: 200 }, observedRequestId(requestId));
    throw new Error("the installed runtime start returned no valid run snapshot");
  }
  return snapshot.value;
}

/**
 * Sends the requests of the workspace selection and keeps the closed outcome of the last one. The
 * selection stops at the first refusal, so in a failed selection this is the request that failed.
 */
export function npmWorkspaceSelectionPost(progress, dispatch) {
  return async (path, body) => {
    const operation = NPM_WORKSPACE_SELECTION_OPERATIONS.get(path) ?? "[redacted]";
    progress.workspaceSelection = { operation };
    const { status, readBody, requestId } = await dispatch(path, body);
    const json = await readQualificationJson(readBody);
    progress.workspaceSelection = { operation, status, code: json?.error?.code, requestId };
    return { status, json };
  };
}

function npmWorkspaceSelectionEvidence({ stage, workspaceSelection }) {
  if (stage !== "workspace-selection" || workspaceSelection === undefined) return undefined;
  const { operation, status, requestId } = workspaceSelection;
  const failure = isHttpStatus(status)
    ? {
        operation,
        kind: status < 300 ? "unexpected-answer" : "http-rejection",
        status,
        ...closedField(workspaceSelection, "code", NPM_WORKSPACE_SELECTION_ERROR_CODES),
      }
    : { operation, kind: "no-response" };
  return { failure, requestId: observedRequestId(requestId) };
}

/** The request a failed stage stopped at, with the closed receipt field that describes it. */
function npmFailedRequest(progress) {
  const start = npmRunStartEvidence(progress);
  if (start !== undefined) {
    const { failure, requestId } = start;
    return { fields: failure === undefined ? {} : { runStartFailure: failure }, requestId };
  }
  const selection = npmWorkspaceSelectionEvidence(progress);
  if (selection === undefined) return undefined;
  return {
    fields: { workspaceSelectionFailure: selection.failure },
    requestId: selection.requestId,
  };
}

function npmRunStartEvidence(progress) {
  if (progress.stage !== "run-start" || progress.runId !== undefined) return undefined;
  const failure = npmRunStartFailure(progress.runStartFailure);
  const requestId =
    failure === undefined || failure.kind === "no-response"
      ? undefined
      : observedRequestId(progress.startRequestId);
  return { failure, requestId };
}

const START_OUTPUT_LINES = 12;
const START_OUTPUT_LINE_CHARS = 200;
const START_LOG_LINES = 20;

// A path may hold spaces and a credential may follow its name in any shape, so both take the rest of
// the line with them: too little is said rather than too much.
const START_OUTPUT_REDACTIONS = Object.freeze([
  [/\p{Cc}/gu, " "],
  [/\b(?:bearer|basic)\b.*$/iu, "<credential>"],
  [
    /\b[\w-]*(?:password|passwd|secret|token|api[-_]?key|authorization)[\w-]*\s*[=:].*$/iu,
    "<credential>",
  ],
  [/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, "<url>"],
  [/(?<![^\s@])[^\s@]+@\S+/gu, "<address>"],
  [/(?:[A-Za-z]:\\|\\\\|(?<![\w<])~?\/).*/u, "<path>"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/gu, "<host>"],
  [/\[?\b(?:[0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}\b\]?(?::\d+)?/giu, "<host>"],
  [/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\b/giu, "<host>"],
  [/\blocalhost(?::\d+)?\b/giu, "<host>"],
  [/[A-Za-z0-9+_=-]{24,}/gu, "<token>"],
]);

function redactStartOutputLine(line, secrets) {
  const known = secrets.reduce((text, secret) => text.replaceAll(secret, "<secret>"), line);
  return START_OUTPUT_REDACTIONS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    known,
  ).slice(0, START_OUTPUT_LINE_CHARS);
}

function startOutputTail(output, secrets) {
  if (typeof output !== "string") return [];
  return output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-START_OUTPUT_LINES)
    .map((line) => redactStartOutputLine(line, secrets));
}

/** Why the installed `keiko start` ended, without paths, addresses or credentials. */
export function closedNpmStartFailure(error, durationMs, secrets) {
  return {
    timedOut: error?.code === "ETIMEDOUT",
    ...(Number.isSafeInteger(error?.status) ? { exitCode: error.status } : {}),
    ...(typeof error?.signal === "string" && /^SIG[A-Z0-9]+$/u.test(error.signal)
      ? { signal: error.signal }
      : {}),
    durationMs: Math.max(0, Math.round(durationMs)),
    stdoutTail: startOutputTail(error?.stdout, secrets),
    stderrTail: startOutputTail(error?.stderr, secrets),
  };
}

function npmStartEvidence({ stage, startFailure }, stateDir) {
  if (stage !== "server-start") return {};
  let lines = [];
  try {
    lines = activityLogLines(stateDir);
  } catch {
    // `activityLog` already says that the log could not be read.
  }
  return {
    ...(startFailure === undefined ? {} : { start: startFailure }),
    logTail: lines.slice(-START_LOG_LINES).map((line) => ({
      op: REGISTERED_OPERATIONS.has(line?.op) ? line.op : "[redacted]",
      ...closedField(line ?? {}, "errorKind", ERROR_KINDS),
    })),
  };
}

function reportNpmRuntimeFailure({ stateDir, target, receiptPath, report }, progress) {
  const { stage, runId, snapshot } = progress;
  const request = npmFailedRequest(progress);
  const evidence = {
    schemaVersion: 1,
    kind: "keiko-npm-runtime-failure",
    target: NPM_FAILURE_TARGETS.has(target) ? target : "[redacted]",
    status: "failed",
    stage: NPM_FAILURE_STAGES.has(stage) ? stage : "[redacted]",
    ...closedField(progress, "workerOutcome", NPM_FAILURE_WORKER_OUTCOMES),
    ...(Number.isSafeInteger(progress.failedAtLine) && progress.failedAtLine > 0
      ? { failedAtLine: progress.failedAtLine }
      : {}),
    ...request?.fields,
    ...npmStartEvidence(progress, stateDir),
    runState: NPM_FAILURE_RUN_STATES.has(snapshot?.state) ? snapshot.state : "unobserved",
    ...closedField(snapshot ?? {}, "failureCode", NPM_FAILURE_CODES),
    ...readNpmRuntimeFailureActivity(stateDir, runId, request),
  };
  report(`npm runtime qualification failure: ${JSON.stringify(evidence)}`);
  try {
    writeFileSync(
      join(dirname(receiptPath), "npm-runtime-failure.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
      {
        flag: "wx",
      },
    );
  } catch {
    report("npm runtime qualification failure artifact unavailable");
  }
}

async function finishNpmRuntimeQualification(context, progress, cleanups, failure) {
  // Later cleanups may remove the state needed by an earlier teardown or its diagnostic.
  const primary = await cleanups.reduce(async (previous, { stage, cleanup }) => {
    const priorFailure = await previous;
    try {
      await cleanup();
      return priorFailure;
    } catch {
      const closedStage = NPM_CLEANUP_STAGES.has(stage) ? stage : "[redacted]";
      if (priorFailure === undefined) {
        reportNpmRuntimeFailure(context, { ...progress, stage: closedStage });
        return new Error("the installed npm runtime cleanup failed");
      }
      context.report(`npm runtime qualification cleanup failed: ${closedStage}`);
      return priorFailure;
    }
  }, Promise.resolve(failure));
  if (primary !== undefined) throw primary;
}

/** Preserves the first closed failure and cleans up in reverse acquisition order. */
export async function withNpmRuntimeFailureEvidence(
  { report = (line) => process.stderr.write(`${line}\n`), ...context },
  operation,
) {
  const progress = { stage: "server-start" };
  const cleanups = [];
  const deferCleanup = (stage, cleanup) => {
    cleanups.unshift({ stage, cleanup });
  };
  const evidenceContext = { ...context, report };
  let failure;
  let result;
  try {
    result = await operation(progress, deferCleanup);
  } catch {
    // The failed transport or bundled CLI may include a body in its exception.
    failure = new Error("the installed npm runtime did not qualify");
    reportNpmRuntimeFailure(evidenceContext, progress);
  } finally {
    await finishNpmRuntimeQualification(evidenceContext, progress, cleanups, failure);
  }
  return result;
}

const NPM_REGISTRY = "https://registry.npmjs.org";

function assertRuntimeLockEntry(record, runtime) {
  const filename = `${runtime.name.split("/").at(-1)}-${runtime.version}.tgz`;
  if (
    record?.version !== runtime.version ||
    record?.integrity !== runtime.integrity ||
    record?.resolved !== `${NPM_REGISTRY}/${runtime.name}/-/${filename}`
  ) {
    throw new Error("npm runtime lock entry does not match the reviewed registry artifact");
  }
}

/** Match the candidate's declared and locked runtime to the exact reviewed registry artifact. */
export function npmRuntimeCandidateIdentity({ target, manifest, lockfile, register }) {
  const name = platformRuntimePackageName(target);
  const version = manifest.optionalDependencies?.[name];
  if (
    typeof version !== "string" ||
    lockfile.packages?.[""]?.optionalDependencies?.[name] !== version
  ) {
    throw new Error("the candidate manifest and lockfile do not select the same npm runtime");
  }
  const approved = reviewedRelease(register, version).find((entry) => entry.target === target);
  if (approved?.name !== name || approved.provenance !== "compiled") {
    throw new Error("the candidate does not select a reviewed compiled npm target");
  }
  const runtime = {
    name,
    version,
    integrity: approved.integrity,
    opencodeVersion: approved.opencodeVersion,
  };
  assertRuntimeLockEntry(lockfile.packages[`node_modules/${name}`], runtime);
  return runtime;
}

/** Bind a regular tarball's content to the digest from the credential-free stage. */
export function assertNpmReleaseTarball(tarballPath, expectedSha256) {
  if (
    typeof expectedSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(expectedSha256) ||
    !lstatSync(tarballPath).isFile() ||
    sha256FileChunked(tarballPath) !== expectedSha256
  ) {
    throw new Error("the root npm tarball does not match the staged release digest");
  }
}

function receiptRuntimeMatches(receipt, expected, target, platform) {
  return (
    receipt?.target === target &&
    receipt.platform === platform.os &&
    receipt.architecture === platform.cpu &&
    EXPECTED_EXACT_TOOLCHAINS.some(({ node }) => node === receipt.nodeVersion) &&
    receipt.admission === "succeeded" &&
    isDeepStrictEqual(receipt.runtime, expected)
  );
}

function qualifiedSourceCommit(target, release) {
  return target === "macos-arm64" && release.signedAdmission ? release.guestCommit : release.commit;
}

function assertReleaseReceiptBinding(receipt, release) {
  if (
    receipt?.schemaVersion !== 1 ||
    receipt.kind !== "keiko-npm-runtime-qualification" ||
    receipt.productOrigin !== "staged-release" ||
    receipt.commit !== qualifiedSourceCommit(receipt.target, release) ||
    receipt.productSha256 !== release.productSha256 ||
    receipt.manifestSha256 !== release.manifestSha256 ||
    receipt.lockfileSha256 !== release.lockfileSha256
  ) {
    throw new Error("an npm runtime receipt does not match the exact staged release");
  }
}

const shippingRuntimePackages = new Set(requiredPlatformRuntimePackageNames);
const NPM_RELEASE_RUNTIME_TARGETS = Object.freeze(
  Object.keys(platformRuntimePackages).filter((target) =>
    shippingRuntimePackages.has(platformRuntimePackageName(target)),
  ),
);

/** Every shipping target must attest the same release bytes and its exact locked npm runtime. */
export function assertNpmReleaseReceipts(release) {
  const targets = new Set(
    release.signedAdmission ? ["windows-x64", "macos-arm64"] : NPM_RELEASE_RUNTIME_TARGETS,
  );
  const qualified = new Set();
  for (const receipt of release.receipts) {
    assertReleaseReceiptBinding(receipt, release);
    const target = receipt.target;
    if (!targets.has(target)) throw new Error("an npm runtime receipt names an unqualified target");
    const runtime = npmRuntimeCandidateIdentity({ ...release, target });
    if (!receiptRuntimeMatches(receipt, runtime, target, platformRuntimePackages[target])) {
      throw new Error(`the npm runtime receipt does not attest the reviewed ${target} runtime`);
    }
    qualified.add(target);
  }
  if (qualified.size !== targets.size) {
    throw new Error("the staged release does not have admission receipts for every npm target");
  }
}

const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
// #4931: the stable tag build stages and qualifies the npm root in parallel with the portable
// assets, so the publish starts with the product already proven. The tag build is the one run the
// release's authorize job names (release-authorize.mjs), the same run whose portable assets ship.
const QUALIFICATION_WORKFLOW_PATH = ".github/workflows/npm-qualification.yml";
const TAG_AUTHORIZATION_JOB = "Authorize the publish of this tag";
const STAGE_AUTHORIZATION_JOB = "Validate the release inputs once";
const ROOT_STAGING_JOB = "Stage the single root npm tarball";
const NATIVE_ADMISSION_JOB = "Qualify the selected npm runtimes on their native targets";
const OTHER_PRODUCT_QUALIFICATION_JOBS = TREE_PROVEN_RELEASE_JOBS.map(
  ({ releaseJob }) => releaseJob,
);

function positiveReleaseId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function sameRepositoryTagRun(record, expected) {
  return [
    [record.head_branch, expected.tag],
    [record.head_sha, expected.commit],
    [record.repository?.full_name, expected.repository],
    [record.head_repository?.full_name, expected.repository],
    [positiveReleaseId(record.repository?.id), true],
    [positiveReleaseId(record.run_attempt), true],
  ];
}

/**
 * Authenticate the stable tag build that staged and qualified the npm root, independently of
 * artifact metadata and local environment. Only a completed, successful build of the exact tag
 * and commit qualifies: release-advance starts the publish only after that build succeeded.
 */
export function assertNpmQualificationRun(run, expected) {
  const record = run ?? {};
  const checks = [
    [record.id, expected.runId],
    [String(record.path ?? "").split("@")[0], QUALIFICATION_WORKFLOW_PATH],
    [record.event, "push"],
    [record.status, "completed"],
    [record.conclusion, "success"],
    ...sameRepositoryTagRun(record, expected),
  ];
  if (checks.some(([actual, expectedValue]) => actual !== expectedValue)) {
    throw new Error(
      "the npm qualification run does not match the successful stable build of the tag and commit",
    );
  }
}

/** Authenticate the owner-authorized release dispatch that publishes the qualified npm root. */
export function assertNpmReleaseRun(run, expected) {
  const record = run ?? {};
  const checks = [
    [record.id, expected.releaseRunId],
    [String(record.path ?? "").split("@")[0], RELEASE_WORKFLOW_PATH],
    [record.event, "workflow_dispatch"],
    ...sameRepositoryTagRun(record, expected),
  ];
  if (checks.some(([actual, expectedValue]) => actual !== expectedValue)) {
    throw new Error(
      "the npm release run does not match the authorized release workflow, tag, or commit",
    );
  }
}

function npmArtifactBelongsToRun(artifact, run) {
  return (
    artifact.workflow_run?.id === run.id &&
    artifact.workflow_run.head_sha === run.head_sha &&
    artifact.workflow_run.head_branch === run.head_branch &&
    artifact.workflow_run.repository_id === run.repository.id &&
    artifact.workflow_run.head_repository_id === run.repository.id
  );
}

function assertNpmQualificationArtifact(artifact, run, maximumSize) {
  if (
    !positiveReleaseId(artifact?.id) ||
    !positiveReleaseId(artifact.size_in_bytes) ||
    artifact.size_in_bytes > maximumSize ||
    artifact.expired !== false ||
    !/^sha256:[a-f0-9]{64}$/u.test(artifact.digest ?? "") ||
    !npmArtifactBelongsToRun(artifact, run)
  ) {
    throw new Error("an npm qualification artifact has no verified identity in the tagged run");
  }
}

function latestQualificationJob(jobs, run, name, maximumAttempt = run.run_attempt) {
  const matching = jobs.filter(
    (job) =>
      job.name === name &&
      job.run_id === run.id &&
      job.head_sha === run.head_sha &&
      positiveReleaseId(job.run_attempt) &&
      job.run_attempt <= maximumAttempt,
  );
  const latest = Math.max(...matching.map((job) => job.run_attempt));
  const effective = matching.filter((job) => job.run_attempt === latest);
  return effective.length === 1 ? effective[0] : undefined;
}

/** The only job allowed to act before the tagged workflow completes. */
export function activeNpmPublishJob(jobs, run) {
  const job = latestQualificationJob(jobs, run, "Publish to npm");
  return job?.status === "in_progress" &&
    job.run_attempt === run.run_attempt &&
    positiveReleaseId(job.id)
    ? job
    : undefined;
}

function successfulQualificationJob(job) {
  return job?.status === "completed" && job.conclusion === "success";
}

function sameSuccessfulExecution(candidate, job, run) {
  return (
    candidate.name === job.name &&
    candidate.run_id === run.id &&
    candidate.head_sha === run.head_sha &&
    positiveReleaseId(candidate.run_attempt) &&
    candidate.run_attempt < job.run_attempt &&
    successfulQualificationJob(candidate) &&
    candidate.started_at === job.started_at &&
    candidate.completed_at === job.completed_at
  );
}

/**
 * The attempt in which `job` actually executed. A partial re-run ("Re-run failed jobs") copies every
 * job that already succeeded into the new attempt as a new job with the original start and
 * completion times, while the artifacts that execution uploaded keep the earlier attempt in their
 * names. An artifact is therefore bound to its producing execution, never to the attempt that only
 * carried a copy of it (#4804). A job without recorded times is its own execution.
 */
function executedQualificationAttempt(jobs, run, job) {
  if (typeof job?.started_at !== "string" || typeof job.completed_at !== "string") {
    return job?.run_attempt;
  }
  return jobs
    .filter((candidate) => sameSuccessfulExecution(candidate, job, run))
    .reduce((attempt, candidate) => Math.min(attempt, candidate.run_attempt), job.run_attempt);
}

function assertNpmStageAuthorization({ stage, artifactId, run, jobs, archiveLimit }) {
  assertNpmQualificationArtifact(stage, run, archiveLimit);
  const stageAttempt = Number(STAGED_ROOT_NAME.exec(stage.name)?.[1]);
  if (
    stage.id !== artifactId ||
    !positiveReleaseId(stageAttempt) ||
    stageAttempt > run.run_attempt
  ) {
    throw new Error("the staged npm root artifact does not name this release attempt");
  }
  const stageAuthorization = latestQualificationJob(
    jobs,
    run,
    STAGE_AUTHORIZATION_JOB,
    stageAttempt,
  );
  const currentAuthorization = latestQualificationJob(jobs, run, STAGE_AUTHORIZATION_JOB);
  const stageJob = latestQualificationJob(jobs, run, ROOT_STAGING_JOB);
  if (
    !successfulQualificationJob(stageAuthorization) ||
    !successfulQualificationJob(currentAuthorization) ||
    !successfulQualificationJob(stageJob) ||
    executedQualificationAttempt(jobs, run, stageJob) !== stageAttempt
  ) {
    throw new Error("the stable tag build did not validate and stage its npm root");
  }
  return stageAttempt;
}

function qualifyingNpmReceiptArtifact({
  artifacts,
  jobs,
  run,
  stage,
  stageAttempt,
  target,
  receiptLimit,
}) {
  const jobName = `${NATIVE_ADMISSION_JOB} / Qualify fresh npm runtime admission on ${target}`;
  const job = latestQualificationJob(jobs, run, jobName);
  const executedAttempt = executedQualificationAttempt(jobs, run, job);
  if (!successfulQualificationJob(job) || executedAttempt < stageAttempt) {
    const hint = target.startsWith("macos-")
      ? "; on the hosted route the tag build must run with KEIKO_RELEASE_MAC_EVIDENCE=hosted"
      : "";
    throw new Error(
      `the tagged release has no unique successful native receipt for ${target}${hint}`,
    );
  }
  const artifactName = `npm-runtime-release-${String(stage.id)}-${String(executedAttempt)}-${target}`;
  const matches = artifacts.filter(
    (artifact) => artifact.name === artifactName && artifact.expired === false,
  );
  if (matches.length !== 1)
    throw new Error(`the tagged release has no unique successful native receipt for ${target}`);
  const [artifact] = matches;
  assertNpmQualificationArtifact(artifact, run, receiptLimit);
  return { target, artifact };
}

/**
 * #4804: a qualification the release skipped because the nightly run proved it on the publication commit.
 * `treeProvenJobs` is the publisher's own fresh derivation (scripts/lib/release-tree-proof.mjs),
 * never the release workflow's output. GitHub lists a skipped reusable-workflow call under the
 * caller's name alone, so a missing job counts as skipped.
 */
function skippedJob(job) {
  return job?.status === "completed" && job.conclusion === "skipped";
}

/**
 * A release qualification the nightly run proved on the publication commit may be skipped, never failed.
 * A job that calls a reusable workflow lists its skip under the caller's name only, so an absent
 * inner job is accepted only when its caller is itself listed as skipped.
 */
function treeProvenSkip(input, name, proof) {
  if (!(proof instanceof Set) || !proof.has(name)) {
    return false;
  }
  const job = latestQualificationJob(input.releaseJobs, input.releaseRun, name);
  if (job !== undefined) {
    return skippedJob(job);
  }
  const separator = name.indexOf(" / ");
  return (
    separator > 0 &&
    skippedJob(
      latestQualificationJob(input.releaseJobs, input.releaseRun, name.slice(0, separator)),
    )
  );
}

// The other route's job must not have run: one release carries one kind of Mac evidence.
function assertRouteUnused(input, name) {
  const job = latestQualificationJob(input.releaseJobs, input.releaseRun, name);
  if (job !== undefined && !skippedJob(job)) {
    throw new Error(`the release run mixes both routes of Mac evidence: ${name}`);
  }
}

function assertSignedRoute(input) {
  const job = latestQualificationJob(input.releaseJobs, input.releaseRun, SIGNED_ADMISSION_JOB);
  if (!successfulQualificationJob(job)) {
    throw new Error("the tagged release qualification did not succeed for " + SIGNED_ADMISSION_JOB);
  }
  for (const name of OTHER_PRODUCT_QUALIFICATION_JOBS) assertRouteUnused(input, name);
}

/**
 * The release dispatch's own part: its current attempt was authorized for this tag, and the
 * customer-shape journey and the macOS native boundary passed there or were proven on this commit.
 */
function assertReleaseRunQualifications(input) {
  const { releaseRun, releaseJobs } = input;
  if (!Array.isArray(releaseJobs) || !positiveReleaseId(releaseRun?.run_attempt)) {
    throw new Error("the npm release run has no verified jobs");
  }
  if (
    !successfulQualificationJob(
      latestQualificationJob(releaseJobs, releaseRun, TAG_AUTHORIZATION_JOB),
    )
  ) {
    throw new Error("the release run did not authorize the publish of this tag");
  }
  if (input.signedAdmission) {
    assertSignedRoute(input);
    return;
  }
  assertRouteUnused(input, SIGNED_ADMISSION_JOB);
  assertHostedQualifications(input);
}

function assertHostedQualifications(input) {
  let proof;
  for (const name of OTHER_PRODUCT_QUALIFICATION_JOBS) {
    const job = latestQualificationJob(input.releaseJobs, input.releaseRun, name);
    if (successfulQualificationJob(job)) continue;
    proof ??=
      typeof input.treeProvenJobs === "function" ? input.treeProvenJobs() : input.treeProvenJobs;
    if (!treeProvenSkip(input, name, proof)) {
      throw new Error(`the tagged release qualification did not succeed for ${name}`);
    }
  }
}

/** Match each immutable artifact to the successful job in the attempt that produced it. */
export function qualifiedNpmArtifactSet(input) {
  if (
    input.jobs.some((job) => job.run_id === input.run.id && job.run_attempt > input.run.run_attempt)
  ) {
    throw new Error("the npm qualification run changed attempt while resolving its jobs");
  }
  if (
    input.releaseJobs?.some(
      (job) =>
        job.run_id === input.releaseRun?.id && job.run_attempt > input.releaseRun.run_attempt,
    )
  ) {
    throw new Error("the npm release run changed attempt while resolving its jobs");
  }
  const stageAttempt = assertNpmStageAuthorization(input);
  assertReleaseRunQualifications(input);
  const hosted = input.signedAdmission ? ["windows-x64"] : NPM_RELEASE_RUNTIME_TARGETS;
  const receipts = hosted.map((target) =>
    qualifyingNpmReceiptArtifact({
      ...input,
      stageAttempt,
      target,
    }),
  );
  return { stage: input.stage, receipts };
}

/** Find the one npm-resolved runtime in the fresh consumer of the exact staged root tarball. */
export function npmRuntimeInstalledPath({ lockfile, product, productIntegrity, runtime }) {
  const productPath = `node_modules/${product.name}`;
  const installedProduct = lockfile.packages?.[productPath];
  if (
    installedProduct?.version !== product.version ||
    installedProduct?.integrity !== productIntegrity ||
    installedProduct?.optionalDependencies?.[runtime.name] !== runtime.version
  ) {
    throw new Error("npm did not install the staged Keiko tarball with its runtime selection");
  }
  const runtimePath = `node_modules/${runtime.name}`;
  const candidates = [runtimePath, `${productPath}/${runtimePath}`].filter(
    (path) => lockfile.packages[path] !== undefined,
  );
  if (candidates.length !== 1) throw new Error("expected exactly one installed npm runtime");
  const [path] = candidates;
  assertRuntimeLockEntry(lockfile.packages[path], runtime);
  return path;
}

/** Bind the installed runtime to this run, even when an older release used the same state directory. */
export function assertNpmRuntimeAdmission(lines, target, runId) {
  const settlements = lines.filter(
    (line) => line.op === "coding-runtime.run.settled" && line.correlationId === runId,
  );
  const [run] = settlements;
  // The old release can have started the same lane for the same target. Only the server
  // that settled this run can prove which runtime it activated.
  const activated = lines.some(
    (line) =>
      line.op === "coding-runtime.dev-lane.activated" &&
      line.instanceId === run?.instanceId &&
      line.lane === "npm-runtime-package" &&
      line.target === target &&
      line.evidenceClass === "functional-not-platform-qualified",
  );
  if (
    settlements.length !== 1 ||
    typeof run.instanceId !== "string" ||
    run.instanceId.length === 0 ||
    run.runtimeSource !== "keiko-sidecar" ||
    run.modelSource !== "keiko-model-gateway" ||
    run.state !== "succeeded" ||
    run.terminal !== true ||
    !activated
  ) {
    throw new Error("the installed npm runtime did not produce native activation and run evidence");
  }
}

/** The installed server must name the verified runtime and its pinned OpenCode version. */
export function assertNpmRuntimeReadiness(response, opencodeVersion) {
  const { runtimeVersion, runtimeAvailable, runtimeEvidenceClass } = response.json;
  if (
    response.status !== 200 ||
    runtimeAvailable !== true ||
    runtimeEvidenceClass !== "functional-not-platform-qualified" ||
    runtimeVersion?.origin !== "npm-runtime-package" ||
    runtimeVersion?.opencode !== opencodeVersion ||
    runtimeVersion?.pinned !== opencodeVersion
  ) {
    throw new Error("the installed runtime was not ready under the reviewed OpenCode version");
  }
}
