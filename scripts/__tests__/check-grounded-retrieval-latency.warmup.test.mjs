import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it, vi } from "vitest";
import { runGroundedRetrievalLatencyEval } from "@oscharko-dev/keiko-server";
import { runGroundedRetrievalLatencyGate } from "../check-grounded-retrieval-latency.mjs";

vi.mock("@oscharko-dev/keiko-server", () => ({
  runGroundedRetrievalLatencyEval: vi.fn(),
}));

it("excludes the cold prefix separately from both measured distributions", async () => {
  const path = new URL("../check-grounded-retrieval-latency.budget.json", import.meta.url);
  const budget = JSON.parse(readFileSync(path, "utf8"));
  const expectedCalls = [];
  for (const [scenario, limits] of [
    [undefined, budget],
    ["bounded-follow-up", budget.boundedFollowUp],
  ]) {
    const count = limits.warmupIterations + limits.iterations;
    for (let index = 0; index <= count; index += 1) {
      expectedCalls.push(scenario);
      const totalMs = index < limits.warmupIterations || index === count ? 100_000 : 1;
      runGroundedRetrievalLatencyEval.mockResolvedValueOnce({
        totalMs,
        retrievalPhases: {
          storeOpenMs: 0,
          fixtureSetupMs: 0,
          requestRetrievalMs: 0,
          finalizationMs: 0,
        },
        entailmentMs: 0,
      });
    }
  }

  const result = await runGroundedRetrievalLatencyGate({
    log: () => undefined,
    fail: (message) => {
      throw new Error(message);
    },
  });
  expect(result.p95).toBe(1);
  expect(result.boundedFollowUp.p95).toBe(1);
  expect(runGroundedRetrievalLatencyEval.mock.calls.map(([options]) => options?.scenario)).toEqual(
    expectedCalls,
  );
});
