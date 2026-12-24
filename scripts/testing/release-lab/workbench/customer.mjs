import { activity, control, history, json, requireProof, single } from "./evidence.mjs";

const VALIDATED = "coding-sidecar.gateway.request-validated";
const SETTLED = "coding-sidecar.gateway.usage-settled";
const OUTCOME = "coding-sidecar.gateway.outcome";
const SOURCES = ["provider-reported", "streamed-byte-estimate", "output-byte-estimate"];

function measurements(usage) {
  requireProof(usage.promptSettlementStatus === "settled", "prompt settlement");
  requireProof(
    ["provider-reported", "reserved-estimate"].includes(usage.promptSource),
    "prompt source",
  );
  requireProof(
    [usage.outputBytes, usage.promptTokens, usage.completionTokens].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ),
    "usage count",
  );
  requireProof(SOURCES.includes(usage.source), "usage source");
}

function paired(lines, request) {
  const usage = single(
    lines.filter((line) => line.op === SETTLED),
    "settlement",
  );
  const end = single(
    lines.filter((line) => line.op === OUTCOME),
    "gateway outcome",
  );
  requireProof(usage.correlationId === request.correlationId, "settlement");
  requireProof(
    end.correlationId === request.correlationId && end.outcome === "accepted",
    "acceptance",
  );
  measurements(usage);
  requireProof(
    end.completionTokens === usage.completionTokens && end.outputBytes === usage.outputBytes,
    "usage mismatch",
  );
  return usage;
}

// Independent request boundaries prevent swapping even two equal-sized receipts.
export function receipts(runId, lines) {
  const events = lines.filter(
    (line) => line.parentCorrelationId === runId && [VALIDATED, SETTLED, OUTCOME].includes(line.op),
  );
  const requests = events.filter((line) => line.op === VALIDATED);
  requireProof(
    events.every((line) => line.runId === runId),
    "gateway run",
  );
  requireProof(
    events.every((line) => line.completeness === "complete" && line.loss === "none"),
    "incomplete request",
  );
  requireProof(requests.length === 2 && requests[0] === events[0], "two requests");
  const [tool, answer] = requests;
  requireProof(
    Boolean(tool.correlationId && answer.correlationId) &&
      tool.correlationId !== answer.correlationId,
    "request identity",
  );
  const split = events.indexOf(answer);
  return [paired(events.slice(0, split), tool), paired(events.slice(split), answer)];
}

function challenge(runId, lines) {
  const [first, last] = receipts(runId, lines);
  control("settlement", () =>
    receipts(
      runId,
      lines.filter((line) => line !== last),
    ),
  );
  for (const [field, value, reason] of [
    ["promptSettlementStatus", "unverified", "prompt settlement"],
    ["outputBytes", undefined, "usage count"],
  ]) {
    control(reason, () =>
      receipts(
        runId,
        lines.map((line) => (line === first ? { ...line, [field]: value } : line)),
      ),
    );
  }
  const swapped = lines.map((line) => {
    if (line === first) return { ...first, correlationId: last.correlationId };
    if (line === last) return { ...last, correlationId: first.correlationId };
    return line;
  });
  control("settlement", () => receipts(runId, swapped));
}

function isolatedTurn(lines, runId) {
  const starts = lines.filter(
    (line) => line.op === "coding-runtime.run.started" && line.runId === runId,
  );
  const ends = lines.filter(
    (line) =>
      line.op === "coding-runtime.run.settled" && line.runId === runId && line.terminal === true,
  );
  const start = single(starts, "tool start");
  const end = single(ends, "tool end");
  requireProof(end.state === "succeeded", "tool completion");
  const requests = lines.filter(
    (line) =>
      line.op === VALIDATED &&
      Date.parse(line.ts) >= Date.parse(start.ts) &&
      Date.parse(line.ts) <= Date.parse(end.ts),
  );
  requireProof(
    requests.length === 2 && requests.every((line) => line.runId === runId),
    "isolated turn",
  );
  requireProof(
    requests[0].offeredToolCount > 0 &&
      requests[1].inputMessageCount > requests[0].inputMessageCount,
    "discovery response",
  );
}

export async function customer(root) {
  const { completedToolRoundTripEvidence, completedTurnEvidence, customerShapeRequestEvidence } =
    await import("../../../lib/customer-shape-evidence.mjs");
  const { CUSTOMER_SHAPE_REPLY } = await import("../../../lib/customer-shape-litellm-twin.mjs");
  const lines = activity(root);
  const requests = json(root, "requests.json");
  const { runId, state } = json(root, "run.json");
  isolatedTurn(lines, runId);
  requireProof(/^run-\d+$/u.test(runId) && state === "succeeded", "customer run");
  requireProof(history(root, runId).answer === CUSTOMER_SHAPE_REPLY, "customer answer");
  const evidence = customerShapeRequestEvidence(requests, 0);
  requireProof(evidence.rejectedOptionalField && evidence.compatibleRetry, "compatibility retry");
  const streamed = requests.filter((request) => request.stream && !request.hasStreamOptions);
  requireProof(
    streamed.length === 2 && streamed.every((request) => request.truncated === false),
    "stream pair",
  );
  requireProof(
    completedToolRoundTripEvidence(streamed, 0) && !streamed[1].deliveredToolCall,
    "discovery",
  );
  requireProof(completedTurnEvidence(lines, runId), "production usage");
  challenge(runId, lines);
}
