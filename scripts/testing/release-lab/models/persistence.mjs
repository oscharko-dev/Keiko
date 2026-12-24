import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { reportsProcessEvidenceLoss } from "@oscharko-dev/keiko-activity-log/reader";
import { ACTIVITY_LOG_LOSS_REASONS } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { check } from "../desktop/proof.mjs";

export function assertActive(expected, observed) {
  check(observed === expected, "model-activation-state");
}

export function assertRestoredModelAnswer(content, expected) {
  const actual = typeof content === "string" ? content.trim() : "";
  if (actual === expected) return;
  const shape = {
    answerBytes: Buffer.byteLength(actual),
    expectedBytes: Buffer.byteLength(expected),
    markerOccurrences: actual.split(expected).length - 1,
    fenced: actual.startsWith("```") && actual.endsWith("```"),
    multiline: actual.includes("\n"),
  };
  check(false, "restored-model-answer", { cause: new Error(JSON.stringify(shape)) });
}

function evidenceForSession(rows, version) {
  check(
    rows.length > 0 && rows.every((item) => item.productVersion === version),
    "activation-version",
  );
  check(
    rows.every((item) => item.loss === "none" && item.completeness === "complete"),
    "activation-log-loss",
  );
  return rows;
}

function isEmbeddingOnlyProbe(start, rows) {
  const { correlationId, embeddingProbeTimeoutMs, chatProbeTimeoutMs } = start;
  if (
    !correlationId ||
    !Number.isFinite(embeddingProbeTimeoutMs) ||
    embeddingProbeTimeoutMs <= 0 ||
    chatProbeTimeoutMs !== undefined
  )
    return false;
  const scopes = rows.filter(
    (row) => row.op === "gateway.readiness.scope" && row.correlationId === correlationId,
  );
  return (
    scopes.length === 1 &&
    scopes[0].modelKind === "embedding" &&
    Number.isSafeInteger(scopes[0].checkedModelCount) &&
    scopes[0].checkedModelCount > 0
  );
}

function isConversationProbe(item, rows) {
  return (
    item.op === "gateway.readiness.started" ||
    item.op === "gateway.chat.started" ||
    (item.op === "gateway.readiness.automatic.started" && !isEmbeddingOnlyProbe(item, rows)) ||
    (item.op === "gateway.readiness.scope" &&
      ["chat", "tool-calling"].includes(item.modelKind) &&
      item.checkedModelCount > 0)
  );
}

function hasUnexpectedModelProbe(rows, permitted = new Set()) {
  return rows.some((item) => !permitted.has(item.correlationId) && isConversationProbe(item, rows));
}

function hasUnexpectedModelPost(rows, permitted = []) {
  const allowed = new Set(permitted);
  for (const row of rows)
    if (row.op === "gateway.readiness.automatic.started" && isEmbeddingOnlyProbe(row, rows))
      allowed.add(row.correlationId);
  return rows.some(
    (row) =>
      row.op === "http.gateway.fetch.started" &&
      !["GET", "HEAD"].includes(row.method) &&
      !(row.method === "POST" && allowed.has(row.correlationId)),
  );
}

function requireObservedModelPosts(rows, expected) {
  const observed = new Set(
    rows
      .filter(({ op, method }) => op === "http.gateway.fetch.started" && method === "POST")
      .map(({ correlationId }) => correlationId),
  );
  check(
    [...expected].every((id) => observed.has(id)),
    "missing-provider-post-witness",
  );
}

const activationLossCounters = ACTIVITY_LOG_LOSS_REASONS.map((reason) => ({
  field: reason.replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase()),
  browser: reason.startsWith("client-"),
}));

const numericLogEnvelope = new Set([
  "schemaVersion",
  "registryVersion",
  "instanceId",
  "pid",
  "seq",
  "durationMs",
  "status",
]);

function assertNoActivationSummaryLoss(row) {
  // Both installed versions flatten loss counters. The current reader need not recognize their
  // registry digests to apply its process-loss predicate to those counters.
  const fields = Object.fromEntries(
    Object.entries({ ...row.extra, ...row }).filter(([field]) => !numericLogEnvelope.has(field)),
  );
  let browserLoss = 0;
  let processLoss = 0;
  for (const { field, browser: browserSource } of activationLossCounters) {
    const count = fields[field] ?? 0;
    check(Number.isSafeInteger(count) && count >= 0, "activation-log-loss");
    if (browserSource) browserLoss += count;
    else processLoss += count;
  }
  const total = Number.isSafeInteger(fields.totalLost) ? fields.totalLost : null;
  // The installed Support analyzer separates refusals of browser reports from missing process
  // evidence. Every specific activation witness still has to be present and complete.
  check(
    processLoss === 0 &&
      total === browserLoss &&
      !reportsProcessEvidenceLoss({ op: row.op, fields }),
    "activation-log-loss",
    { cause: new Error(JSON.stringify({ total, browserLoss, processLoss })) },
  );
}

function assertNoObservedActivationLoss(rows, instances) {
  for (const row of rows) {
    if (!instances.has(row.instanceId)) continue;
    if (row.op === "activity-log.loss") {
      assertNoActivationSummaryLoss(row);
      continue;
    }
    const droppedEventCount = row.droppedEventCount ?? row.extra?.droppedEventCount;
    const fields = { ...row.extra, loss: row.loss ?? row.extra?.loss, droppedEventCount };
    check(!reportsProcessEvidenceLoss({ op: row.op, fields }), "activation-log-loss");
    if (row.op === "activity-log.segment.sealed")
      check(droppedEventCount === 0, "activation-log-loss");
  }
}

function requireActivationSaves(rows, settings) {
  const checks = rows.filter((item) => item.op === "gateway.readiness.started");
  const correlations = new Set(checks.map((item) => item.correlationId));
  const expected = new Map(
    settings.map(({ correlationId, modelId }) => [
      correlationId,
      createHash("sha256").update(modelId, "utf8").digest("hex").slice(0, 16),
    ]),
  );
  check(
    expected.size === 2 &&
      checks.length === 2 &&
      checks.every(
        (item) =>
          item.trigger === "settings" &&
          item.surface === "settings" &&
          expected.has(item.correlationId) &&
          expected.get(item.correlationId) === item.modelIdDigest,
      ) &&
      correlations.size === 2,
    "missing-explicit-activation",
  );
  const saved = rows.filter(
    (item) => item.op === "gateway.activation.persistence" && item.change === "saved",
  );
  check(
    saved.length === 2 &&
      saved.every((item) => item.count === 1 && correlations.has(item.correlationId)) &&
      new Set(saved.map((item) => item.correlationId)).size === 2,
    "missing-activation-save",
  );
  return correlations;
}

function restored(rows, count) {
  return rows.some(
    (item) =>
      item.op === "gateway.activation.persistence" &&
      item.change === "restored" &&
      item.count === count,
  );
}

function requireRestoredDispatch(rows, sent) {
  const expected = new Map(sent.map(({ correlationId, modelId }) => [correlationId, modelId]));
  const streams = rows.filter((item) => item.op === "gateway.stream.started");
  const observed = new Set(streams.map((item) => item.correlationId));
  check(
    expected.size === 2 &&
      streams.length === expected.size &&
      observed.size === streams.length &&
      [...observed].every((id) => expected.has(id)),
    "missing-restored-dispatch",
  );
  check(
    new Set(expected.values()).size === 2 &&
      streams.every(({ correlationId, modelId }) => expected.get(correlationId) === modelId),
    "restored-provider-mismatch",
  );
}

function assertInitialActivation(rows, settings) {
  const explicitChecks = requireActivationSaves(rows, settings);
  requireObservedModelPosts(rows, explicitChecks);
  check(
    !hasUnexpectedModelProbe(rows, explicitChecks) && !hasUnexpectedModelPost(rows, explicitChecks),
    "unexpected-first-boot-model-check",
  );
}

function assertRestoreDoesNotProbe(restarted, updated, cleared, sent) {
  const allowedPosts = sent.map(({ correlationId }) => correlationId);
  requireObservedModelPosts(updated, allowedPosts);
  check(
    ![restarted, updated, cleared].some((session) => hasUnexpectedModelProbe(session)) &&
      ![restarted, cleared].some((session) => hasUnexpectedModelPost(session)) &&
      !hasUnexpectedModelPost(updated, allowedPosts) &&
      ![restarted, cleared].some((session) =>
        session.some((item) => item.op === "gateway.stream.started"),
      ),
    "unexpected-model-check",
  );
}

export function activationEvidence(rows, oldVersion, newVersion, sent, settings) {
  const relevant = rows
    .filter((item) =>
      [
        "gateway.activation.persistence",
        "gateway.readiness.started",
        "gateway.readiness.automatic.started",
        "gateway.readiness.scope",
        "gateway.readiness.deactivation",
        "gateway.chat.started",
        "gateway.stream.started",
        "http.gateway.fetch.started",
      ].includes(item.op),
    )
    .map((item) => ({ ...item.extra, ...item }));
  const instances = Map.groupBy(relevant, (row) => row.instanceId);
  check(instances.size === 4 && !instances.has(undefined), "activation-instances");
  assertNoObservedActivationLoss(rows, instances);
  const [activated, restarted, updated, cleared] = [...instances.values()];
  evidenceForSession(activated, oldVersion);
  evidenceForSession(restarted, oldVersion);
  evidenceForSession(updated, newVersion);
  evidenceForSession(cleared, newVersion);
  assertInitialActivation(activated, settings);
  requireRestoredDispatch(updated, sent);
  assertRestoreDoesNotProbe(restarted, updated, cleared, sent);
  check(
    restored(restarted, 2) && restored(updated, 2) && restored(cleared, 1),
    "activation-not-restored",
  );
  check(
    updated.some(
      (item) => item.op === "gateway.readiness.deactivation" && item.outcome === "deactivated",
    ),
    "deactivation-not-recorded",
  );
}
