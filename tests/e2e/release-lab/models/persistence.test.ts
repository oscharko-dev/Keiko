import { it, expect } from "vitest";
import {
  activationEvidence as readActivationEvidence,
  assertActive,
  assertRestoredModelAnswer,
} from "../../../../scripts/testing/release-lab/models/persistence.mjs";

it("LAB-0009 keeps the exact response witness and retains only failure shape", () => {
  const marker = "OKA1B2C3";
  assertRestoredModelAnswer(" " + marker + "\n", marker);
  const unexpected = `\`\`\`\n${marker}\n\`\`\``;
  const error = ((): unknown => {
    try {
      assertRestoredModelAnswer(unexpected, marker);
    } catch (failure) {
      return failure;
    }
    return undefined;
  })();
  if (!(error instanceof Error) || !(error.cause instanceof Error))
    throw new Error("Missing cause");
  expect(error.message).toBe("restored-model-answer");
  expect(error.cause.message).toBe(
    '{"answerBytes":16,"expectedBytes":8,"markerOccurrences":1,"fenced":true,"multiline":true}',
  );
});

function record(
  instanceId: number,
  change: string,
  count: number,
): Record<string, string | number> {
  return {
    instanceId: instanceId.toString(16).padStart(8, "0"),
    productVersion: instanceId < 3 ? "previous" : "current",
    completeness: "complete",
    loss: "none",
    op: "gateway.activation.persistence",
    change,
    count,
  };
}
const restart = record(2, "restored", 2);
const sent = [
  { correlationId: "first", modelId: "chosen-one" },
  { correlationId: "second", modelId: "chosen-two" },
] as const;
const settings = [
  { correlationId: "check-one", modelId: "chosen-one" },
  { correlationId: "check-two", modelId: "chosen-two" },
] as const;

function activationEvidence(
  entries: unknown[],
  previous: string,
  current: string,
  dispatches: readonly { readonly correlationId: string; readonly modelId: string }[],
): void {
  readActivationEvidence(entries, previous, current, dispatches, settings);
}

function physicalPost(
  instanceId: number,
  correlationId: string,
): Record<string, string | number | { method: string }> {
  return {
    ...record(instanceId, "saved", 2),
    op: "http.gateway.fetch.started",
    correlationId,
    extra: { method: "POST" },
  };
}

const rows = [
  {
    ...record(1, "restored", 0),
    op: "gateway.readiness.started",
    trigger: "settings",
    surface: "settings",
    correlationId: settings[0].correlationId,
    modelIdDigest: "6f3d1c2dfaa97e21",
  },
  { ...record(1, "saved", 1), correlationId: "check-one" },
  physicalPost(1, settings[0].correlationId),
  {
    ...record(1, "restored", 1),
    op: "gateway.readiness.started",
    trigger: "settings",
    surface: "settings",
    correlationId: settings[1].correlationId,
    modelIdDigest: "b6b6f755f8de95e2",
  },
  { ...record(1, "saved", 1), correlationId: "check-two" },
  physicalPost(1, settings[1].correlationId),
  restart,
  record(3, "restored", 2),
  { ...record(3, "saved", 2), op: "gateway.stream.started", ...sent[0] },
  physicalPost(3, sent[0].correlationId),
  { ...record(3, "saved", 2), op: "gateway.stream.started", ...sent[1] },
  physicalPost(3, sent[1].correlationId),
  { ...record(3, "saved", 1), op: "gateway.readiness.deactivation", outcome: "deactivated" },
  record(4, "restored", 1),
];
it("LAB-0009 requires distinct activation, restart, upgrade and post-deactivation processes", () => {
  expect(() => {
    activationEvidence(rows, "previous", "current", sent);
  }).not.toThrow();
  for (const dropped of rows)
    expect(() => {
      activationEvidence(
        rows.filter((row) => row !== dropped),
        "previous",
        "current",
        sent,
      );
    }).toThrow();
  expect(() => {
    activationEvidence(rows, "previous", "other", sent);
  }).toThrow(/version/u);
  expect(() => {
    assertActive(true, false);
  }).toThrow(/activation-state/u);
});
it("refuses a second probe even with a restored picker", () => {
  for (const op of ["gateway.readiness.started", "gateway.chat.started"]) {
    expect(() => {
      activationEvidence([...rows, { ...restart, op }], "previous", "current", sent);
    }).toThrow(/unexpected-model-check/u);
  }
});

it("LAB-0009 distinguishes metadata and embedding readiness from automatic conversation probes", () => {
  const started = {
    ...restart,
    correlationId: "automatic-ready",
    op: "gateway.readiness.automatic.started",
  };
  const scope = {
    ...started,
    op: "gateway.readiness.scope",
    checkedModelCount: 1,
  };
  const embedding = { ...started, embeddingProbeTimeoutMs: 2000 };
  const embeddingScope = { ...scope, modelKind: "embedding" };
  const catalog = { ...restart, op: "gateway.catalog.automatic.completed" };
  const get = { ...restart, op: "http.gateway.fetch.started", extra: { method: "GET" } };
  const post = { ...get, correlationId: started.correlationId, extra: { method: "POST" } };
  activationEvidence(
    [...rows, embedding, embeddingScope, catalog, get, post],
    "previous",
    "current",
    sent,
  );
  for (const probes of [
    [started],
    [embedding],
    [embedding, { ...embeddingScope, correlationId: "different" }],
    [{ ...started, chatProbeTimeoutMs: 5000 }],
    [{ ...scope, modelKind: "tool-calling" }],
    [post],
  ]) {
    expect(() => {
      activationEvidence([...rows, ...probes], "previous", "current", sent);
    }).toThrow(/unexpected-model-check/u);
  }
});

it("LAB-0009 permits only the explicitly selected Settings checks on first boot", () => {
  const entry = {
    ...record(1, "restored", 0),
    op: "http.gateway.fetch.started",
    extra: { method: "POST" },
  };
  activationEvidence(
    [...rows, { ...entry, correlationId: "check-one" }],
    "previous",
    "current",
    sent,
  );
  expect(() => {
    activationEvidence(
      [...rows, { ...entry, correlationId: "background" }],
      "previous",
      "current",
      sent,
    );
  }).toThrow(/unexpected-first-boot-model-check/u);
});

it("LAB-0009 rejects evidence loss and a substituted first-boot Settings request", () => {
  const browserLoss = {
    instanceId: restart.instanceId,
    schemaVersion: 2,
    pid: 321,
    seq: 100,
    durationMs: 2,
    ts: "2026-12-20T12:00:00.000Z",
    category: "diagnostic",
    op: "activity-log.loss",
    trigger: "exit",
    completeness: "partial",
    loss: "event-dropped",
    totalLost: 1,
    clientRejected: 1,
  };
  expect(() => {
    activationEvidence([...rows, browserLoss], "previous", "current", sent);
  }).not.toThrow();
  for (const dropped of [
    { ...browserLoss, clientRejected: 0 },
    { ...browserLoss, totalLost: 2, schemaRejected: 1 },
    { ...browserLoss, totalLost: 0, clientRejected: -1 },
    { ...browserLoss, unknownCount: 1 },
    { ...restart, op: "activity-log.pressure", extra: { droppedEventCount: 1 } },
    {
      ...restart,
      op: "server-log.line-dropped",
      loss: "event-dropped",
      extra: { failedOp: "gateway.chat.failed" },
    },
    { ...restart, op: "activity-log.segment.sealed", droppedEventCount: 1 },
  ]) {
    expect(() => {
      activationEvidence([...rows, dropped], "previous", "current", sent);
    }).toThrow("activation-log-loss");
  }
  expect(() => {
    readActivationEvidence(rows, "previous", "current", sent, [
      settings[0],
      { ...settings[1], modelId: "wrong-model" },
    ]);
  }).toThrow("missing-explicit-activation");
  expect(() => {
    activationEvidence(
      rows.map((line) =>
        line.op === "gateway.readiness.started" ? { ...line, surface: "chat" } : line,
      ),
      "previous",
      "current",
      sent,
    );
  }).toThrow("missing-explicit-activation");
});

it("joins only the two actual restored Chat sends across the upgrade", () => {
  expect(() => {
    activationEvidence(rows, "previous", "current", [
      sent[0],
      { ...sent[1], correlationId: "unrelated" },
    ]);
  }).toThrow(/missing-restored-dispatch/u);
  expect(() => {
    activationEvidence(
      rows.map((line) =>
        line.op === "gateway.stream.started" ? { ...line, modelId: "chosen-one" } : line,
      ),
      "previous",
      "current",
      sent,
    );
  }).toThrow(/restored-provider-mismatch/u);
  const buffered = { ...record(3, "saved", 2), op: "gateway.chat.started" };
  const passiveCheck = {
    ...record(3, "saved", 2),
    op: "gateway.readiness.scope",
    modelKind: "chat",
    checkedModelCount: 1,
  };
  expect(() => {
    activationEvidence([...rows, buffered], "previous", "current", sent);
  }).toThrow(/unexpected-model-check/u);
  expect(() => {
    activationEvidence([...rows, passiveCheck], "previous", "current", sent);
  }).toThrow(/unexpected-model-check/u);
});
