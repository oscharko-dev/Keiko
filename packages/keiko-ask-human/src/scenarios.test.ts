import { describe, expect, it } from "vitest";
import { createAskHumanOwner, type AskHumanOwner } from "./owner.js";
import {
  ASK_HUMAN_SCENARIOS,
  runAskHumanScenario,
  type AskHumanScenarioComposition,
} from "./scenarios.js";
import { createInMemoryAskHumanStore } from "./testing.js";

/** The in-memory composition: a restart keeps only the store's JSON snapshot. */
function inMemoryComposition(): AskHumanScenarioComposition {
  let store = createInMemoryAskHumanStore();
  return {
    createOwner: (ports): Promise<AskHumanOwner> =>
      Promise.resolve(createAskHumanOwner({ store, ...ports })),
    restart: (): Promise<void> => {
      store = createInMemoryAskHumanStore(store.snapshot());
      return Promise.resolve();
    },
  };
}

describe("the shared Ask Human scenario table", () => {
  it("has unique scenario names", () => {
    const names = ASK_HUMAN_SCENARIOS.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
  });

  for (const scenario of ASK_HUMAN_SCENARIOS) {
    it(`runs green against the in-memory composition: ${scenario.name}`, async () => {
      await runAskHumanScenario(inMemoryComposition(), scenario);
    });
  }

  it("reports the first difference with the scenario name and step", async () => {
    const [first] = ASK_HUMAN_SCENARIOS;
    if (first === undefined) throw new Error("The table is empty.");
    const broken = {
      ...first,
      steps: [{ ...first.steps[0], result: { status: "answered" } }] as typeof first.steps,
    };
    await expect(runAskHumanScenario(inMemoryComposition(), broken)).rejects.toThrow(
      `Ask Human scenario "${first.name}", step 1: result`,
    );
  });
});
