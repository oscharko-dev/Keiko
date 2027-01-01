import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "@oscharko-dev/keiko-contracts/runtime/observability";

class LabCheckError extends Error {
  constructor(code, options) {
    super(code, options);
    this.facts = options?.facts;
  }
}

class LabCleanupError extends AggregateError {
  constructor(failure, cleanup) {
    super([cleanup], "Release-lab case and cleanup failed", { cause: failure });
  }
}

export function check(condition, code, options) {
  if (!condition) throw new LabCheckError(code, options);
}

export function parsePrivateLabConfig(text, code) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    check(false, code);
  }
  check(value && typeof value === "object" && !Array.isArray(value), code);
  return value;
}

export function primaryCaseError(error) {
  while (error instanceof LabCleanupError) error = error.cause;
  return error;
}

export function failureCode(failure) {
  const error = primaryCaseError(failure);
  return error instanceof LabCheckError && /^[a-z][a-z0-9-]{1,63}$/u.test(error.message)
    ? error.message
    : "case-exception";
}

const FACT = /^[A-Za-z0-9_.-]{1,64}$/u;

/** What a failed check measured, for its report line: ` name=value` for each fact, or nothing. */
export function failureFacts(failure) {
  const error = primaryCaseError(failure);
  if (!(error instanceof LabCheckError) || error.facts === undefined) return "";
  return Object.entries(error.facts)
    .map(([name, value]) => " " + name + "=" + (FACT.test(String(value)) ? value : "unreadable"))
    .join("");
}

export async function mustReject(code, operation) {
  try {
    await operation();
  } catch (error) {
    if (error instanceof Error && error.message === code) return;
    throw error;
  }
  check(false, "desktop-control-undetected");
}

export async function withCaseCleanup(operation, cleanup) {
  let result;
  try {
    result = await operation;
  } catch (failure) {
    try {
      await cleanup();
    } catch (error) {
      throw new LabCleanupError(failure, error);
    }
    throw failure;
  }
  await cleanup();
  return result;
}

export async function settleCaseCleanup(cleanups, code, message) {
  const settled = await Promise.allSettled(
    cleanups.map((cleanup) => Promise.resolve().then(cleanup)),
  );
  const failures = settled.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  check(failures.length === 0, code, { cause: new AggregateError(failures, message) });
}

export function assertRestored({ workspace, alert, theme, expectedTheme }) {
  check(theme === expectedTheme, "desktop-theme");
  check(workspace && !alert, "desktop-boot-not-restored");
}

export function assertShell(current, actual) {
  check(actual.controlled && actual.html === current.html, "desktop-stale-html");
  check(
    current.chunks.length > 0 && isDeepStrictEqual(current.chunks, actual.chunks),
    "desktop-stale-chunk",
  );
}

function layoutGeometry({ id, type, x, y, w, h, max, cfg }) {
  return {
    id,
    type,
    x,
    y,
    w,
    h,
    max,
    chatId: cfg.chatId,
    root: cfg.root,
    projectPath: cfg.projectPath,
  };
}

export function assertScopedLayout(expected, windows) {
  check(
    expected.length > 0 &&
      isDeepStrictEqual(windows.map(layoutGeometry), expected.map(layoutGeometry)),
    "desktop-layout-changed",
  );
}

export function assertOwners(expected, actual) {
  check(
    expected.length > 0 &&
      expected.every(Boolean) &&
      new Set(expected).size === expected.length &&
      isDeepStrictEqual(expected, actual),
    "desktop-reservation-lost",
  );
}

function terminalEvents(lines, { scope, correlationId }) {
  const owned = lines.filter((line) => line.correlationId === correlationId);
  const starts = owned.filter((line) => line.op === scope + ".started");
  check(
    correlationId &&
      correlationId !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      starts.length === 1 &&
      (scope === "support.report.ui" || starts[0].extra?.surface === "export"),
    "desktop-export-start",
  );
  return owned.filter((line) => line.op === scope + ".completed" || line.op === scope + ".failed");
}

export function assertHeldReportWorker(thread, exited) {
  check(
    Number.isSafeInteger(thread) && thread > 0 && exited === undefined,
    "desktop-report-worker-not-held",
  );
}

export function assertPendingExport(lines, attempt) {
  check(terminalEvents(lines, attempt).length === 0, "desktop-serial-exports");
}

export function assertTransientExport(lines, attempt, report) {
  const terminals = terminalEvents(lines, attempt);
  const [terminal] = terminals;
  check(terminals.length === 1, "desktop-export-terminal-count");
  check(terminal.op === attempt.scope + ".completed", "desktop-export-terminal-failed");
  const { extra } = terminal;
  check(extra, "desktop-export-terminal-fields");
  check(
    (attempt.scope === "support.report.ui" || extra.surface === "export") &&
      extra.reportDigest === report.digest &&
      extra.selectedCorrelationId === report.supportId,
    "desktop-export-terminal-identity",
  );
  check(extra.retentionDisposition === "transient", "desktop-export-terminal-retention");
}

export function assertHistory(expected, actual) {
  check(
    expected.messages.length > 1 &&
      expected.pending.length === 1 &&
      expected.checkpoint.record.conversationCoverage.historyRevision === expected.revision &&
      isDeepStrictEqual(expected, actual),
    "desktop-history-changed",
  );
}

function causalLines({ rootCorrelationId, childCorrelationIds }, timelines) {
  const ids = [rootCorrelationId, ...childCorrelationIds];
  const ordinal = (id) => /^id\d{6}$/u.test(id);
  check(
    rootCorrelationId === "id000001" &&
      ids.every(ordinal) &&
      ids.every((id) => timelines.some((entry) => entry.correlationId === id)) &&
      timelines.every(
        ({ correlationId }) =>
          ordinal(correlationId) || correlationId === ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
      ),
    "desktop-report-ordinal",
  );
  return timelines
    .filter(({ correlationId }) => ids.includes(correlationId))
    .flatMap((timeline) => timeline.lines);
}

export function assertAnalyzer({ status, stdout }, version, digest) {
  check(status === 0, "desktop-analyzer-unavailable");
  const artifact = JSON.parse(stdout);
  check(
    artifact.analyzerVersion === version && artifact.reportDigest === digest,
    "desktop-wrong-analyzer",
  );
  const { incident, analysis } = artifact;
  check(
    artifact.kind === "keiko.support.report-analysis" &&
      incident?.op === "server.diagnostic.failure" &&
      incident.frameCount > 0 &&
      analysis.evidence.supportedLineCount > 0 &&
      analysis.evidence.unsupportedLineCount === 0,
    "desktop-report-evidence",
  );
  const lines = causalLines(incident.correlation, analysis.timelines);
  check(
    lines.some(
      (line) =>
        line.op === "server.diagnostic.failure" && line.extra?.code === "GATEWAY_PROVIDER_ERROR",
    ),
    "desktop-missing-server-failure",
  );
  check(
    lines.some((line) => line.op === "client.diagnostic" && line.extra?.clientKind === "sse-error"),
    "desktop-missing-browser-failure",
  );
  return artifact;
}

function registryIdentity({ registryVersion, schemaDigest, catalogDigest }) {
  return [registryVersion, schemaDigest, catalogDigest];
}

export function assertHistoricalReplay(old, replay, current, previousVersion, currentVersion) {
  const previous = old.incident.build;
  const present = current.incident.build;
  check(
    previous.productVersion === previousVersion && present.productVersion === currentVersion,
    "desktop-historical-producer",
  );
  check(
    !isDeepStrictEqual(registryIdentity(previous), registryIdentity(present)),
    "desktop-historical-registry",
  );
  check(
    /^[0-9a-f]{64}$/u.test(old.sourceArtifactDigest) &&
      old.sourceArtifactDigest === replay.sourceArtifactDigest &&
      isDeepStrictEqual(previous, replay.incident.build) &&
      old.incident.defectFingerprint &&
      replay.incident.defectFingerprint === old.incident.defectFingerprint,
    "desktop-historical-digest",
  );
}

// A legal gzip comment fills the transport without changing any canonical report bytes.
export function sizedTransport(canonical, length) {
  const gzip = gzipSync(canonical);
  check(length > gzip.length, "desktop-transport-too-small");
  const bytes = Buffer.alloc(length - gzip.length, 0x61);
  bytes[bytes.length - 1] = 0;
  gzip[3] |= 0x10;
  return Buffer.concat([gzip.subarray(0, 10), bytes, gzip.subarray(10)]);
}

export function assertBudgetRefusal(result) {
  check(
    result.status === 1 &&
      result.stderr.includes("keiko support: report-budget-exceeded") &&
      result.stdout === "",
    "desktop-report-budget",
  );
}
