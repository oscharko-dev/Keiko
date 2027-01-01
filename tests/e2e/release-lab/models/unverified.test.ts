import { expect, it } from "vitest";
import {
  continueSetup,
  assertNamedSetupProbes,
  assertPassive,
  assertPassiveWorkbenchProfile,
  assertRefusal,
  assertSetupCompletionTimeout,
  rejectAdmission,
  rejectNamedSetupProbes,
  rejectSetupCompletionTimeout,
  verifiedSetup,
} from "../../../../scripts/testing/release-lab/models/unverified.mjs";

it("waits for the first setup reload before reading the installed workspace", async () => {
  const calls: string[] = [];
  const next = {
    click(): Promise<void> {
      calls.push("click");
      return Promise.resolve();
    },
  };
  const page = {
    waitForEvent(event: string): Promise<void> {
      calls.push(event);
      return Promise.reject(new Error("missing reload"));
    },
    getByRole: (): { getByRole: () => typeof next } => ({ getByRole: (): typeof next => next }),
  };
  await expect(continueSetup(page)).rejects.toThrow("missing reload");
  expect(calls).toEqual(["load", "click"]);
});

it("keeps a cold gateway profile distinct from an unactivated coding-ready fixture", () => {
  const profile = { status: "unavailable", reason: "no-tool-calling" };
  assertPassiveWorkbenchProfile(profile, "no-tool-calling");
  expect(() => {
    assertPassiveWorkbenchProfile(profile, "conversation-not-ready");
  }).toThrow("passive-workbench-refusal-reason");
  expect(() => {
    assertPassiveWorkbenchProfile({ ...profile, reason: "missing-config" }, "no-tool-calling");
  }).toThrow("passive-workbench-refusal-reason");
  expect(() => {
    assertPassiveWorkbenchProfile({ ...profile, status: "available" }, "no-tool-calling");
  }).toThrow("passive-model-admitted");
});

it("LAB-0303 rejects incomplete named probe rounds and a probe to a listing-only model", async () => {
  const probes = ["lab-setup-default", "lab-setup-peer"].flatMap((model) =>
    ["basic", "format", "tool"].map((probe) => ({
      kind: "probe",
      model,
      probe,
      path: "/v1/chat/completions",
    })),
  );
  const calls = [
    ...probes,
    {
      kind: "embedding",
      model: "lab-setup-embedding",
      probe: "setup-embedding",
      path: "/v1/embeddings",
    },
  ];
  assertNamedSetupProbes(calls);
  await expect(rejectNamedSetupProbes(calls)).resolves.toBeUndefined();
  const duplicate = {
    kind: "probe",
    model: "lab-setup-peer",
    probe: "basic",
    path: "/v1/chat/completions",
  };
  expect(() => {
    assertNamedSetupProbes([...calls, duplicate]);
  }).toThrow("setup-named-probe-round");
});

it("LAB-0303 permits the omitted empty report after verifying every named deployment", () => {
  const named = ["lab-setup-default", "lab-setup-peer"];
  const reply = {
    status: 200,
    id: "named-setup-correlation",
    body: { ok: true, testedModelIds: named },
  };
  verifiedSetup(reply, named, []);
  expect(() => {
    verifiedSetup(reply, named, ["missing-listing"]);
  }).toThrow("setup-wrong-unverified-models");
  for (const unverifiedChatModelIds of [["listing-only"], null]) {
    expect(() => {
      verifiedSetup({ ...reply, body: { ...reply.body, unverifiedChatModelIds } }, named, []);
    }).toThrow("setup-wrong-unverified-models");
  }
});

it("LAB-0303 binds the provider deadline to one failed call and its exact timeout classification", async () => {
  const observation = { configPresent: false, closedWithoutReply: true, durationMs: 120_020 };
  const id = "setup-deadline-observation";
  const call = { correlationId: id, modelId: "lab-setup-default", requestId: "completion-attempt" };
  const started = { ...call, op: "gateway.chat.started" };
  const failed = {
    ...call,
    op: "gateway.chat.failed",
    errorKind: "cancelled",
    streaming: false,
    outputExhausted: false,
    durationMs: 120_040,
  };
  const diagnostic = {
    correlationId: id,
    op: "server.diagnostic.failure",
    source: "gateway.setup.chat-smoke-probe",
    code: "GATEWAY_CANCELLED",
    gatewayRequestId: call.requestId,
  };
  const rows = [started, failed, diagnostic];
  assertSetupCompletionTimeout(observation, rows, id);
  await expect(rejectSetupCompletionTimeout(observation, rows, id)).resolves.toBeUndefined();
  expect(() => {
    assertSetupCompletionTimeout(
      observation,
      [started, { ...failed, durationMs: 80_000 }, diagnostic],
      id,
    );
  }).toThrow("setup-timeout-terminal-window");
  expect(() => {
    assertSetupCompletionTimeout(
      observation,
      [started, failed, { ...diagnostic, code: "NETWORK" }],
      id,
    );
  }).toThrow("setup-timeout-classification");
});

it("LAB-0112 checks the refusal class rather than accepting a generic 400", async () => {
  const response = {
    status: (): number => 400,
    json: (): Promise<{ error: { code: string } }> =>
      Promise.resolve({ error: { code: "CONVERSATION_MODEL_NOT_READY" } }),
  };
  await assertRefusal(response);
  await rejectAdmission({ ...response, status: () => 200 });
  await expect(
    assertRefusal({ ...response, json: () => Promise.resolve({ error: { code: "BAD_REQUEST" } }) }),
  ).rejects.toThrow("unverified-dispatch");
  await expect(rejectAdmission(response)).rejects.toThrow("control-undetected");
});

it("LAB-0112 a later successful activation does not excuse a passive probe", () => {
  const events = [
    { op: "chat.creation.opened", readinessObservation: "unobserved" },
    { op: "chat.send.rejected", errorKind: "unavailable" },
    { op: "gateway.readiness.started", trigger: "settings" },
    { op: "gateway.stream.started" },
    { op: "chat.regeneration.rejected", errorKind: "unavailable" },
  ].map((event, index) => ({
    ...event,
    correlationId: String(index),
    loss: "none",
    completeness: "complete",
  }));
  assertPassive(events, "3");
  expect(() => {
    assertPassive([{ op: "gateway.readiness.started", trigger: "startup" }, ...events], "3");
  }).toThrow("unexpected-verification");
  expect(() => {
    assertPassive(events, "unrelated");
  }).toThrow("unexpected-stream-correlation");
  expect(() => {
    assertPassive([...events, { op: "gateway.chat.started", correlationId: "unrelated" }], "3");
  }).toThrow("unexpected-verification");
  for (const mutation of [
    { trigger: "selection" },
    { loss: "unknown" },
    { completeness: "partial" },
    { correlationId: "" },
  ]) {
    expect(() => {
      assertPassive(
        events.map((row, index) => (index === 2 ? { ...row, ...mutation } : row)),
        "3",
      );
    }).toThrow();
  }
});
