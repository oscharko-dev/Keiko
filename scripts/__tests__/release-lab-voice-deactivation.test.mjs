import { expect, it } from "vitest";
import { assertVoiceDeactivation } from "../testing/release-lab/chat/grounded-evidence.mjs";

it("accepts a completed deactivation of the selected model", () => {
  const body = { modelId: "selected", outcome: "deactivated" };
  expect(() => assertVoiceDeactivation(200, body, "selected")).not.toThrow();
});

it.each([
  [202, "selected", "deactivated"],
  [200, "another", "deactivated"],
  [200, "selected", "failed"],
])("rejects a mismatched readiness reply (%i, %s, %s)", (status, modelId, outcome) => {
  expect(() => assertVoiceDeactivation(status, { modelId, outcome }, "selected")).toThrow(
    "voice-readiness-deactivation",
  );
});
