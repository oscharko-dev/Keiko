import { expect, it } from "vitest";
import { alternateModelCatalog, readinessFor } from "./settings-model-responses.js";

it("keeps a measurable difference until the exact verified field is accepted", () => {
  const [chat] = alternateModelCatalog().models;
  const report = readinessFor(chat.id);
  const verified = report.verifiedCapabilities.testedContextTokens;
  if (verified === undefined) throw new Error("Missing verified window");
  expect(report.probes).toContainEqual(
    expect.objectContaining({
      name: "long_context",
      status: "passed",
      evidence: expect.stringContaining(String(verified)) as unknown,
    }),
  );
  const fields = { contextWindow: verified };
  expect(chat.contextWindow).toBe(4_096);
  expect(fields.contextWindow).toBeGreaterThan(chat.contextWindow);
  expect(alternateModelCatalog(fields).models[0].contextWindow).toBe(32_000);
  expect(alternateModelCatalog().models[0].contextWindow).toBe(4_096);
});

it("supplies audio that needs a voice for the setup action", () => {
  const [, voice] = alternateModelCatalog().models;
  expect(voice).toMatchObject({
    kind: "voice",
    supportsSpeechOutput: true,
    supportedVoicePersonas: [],
  });
});
