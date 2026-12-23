import { describe, expect, it } from "vitest";
import { createAskHumanOwner, type AskHumanOwner } from "./owner.js";
import {
  ASK_HUMAN_SCENARIOS,
  runAskHumanScenario,
  type AskHumanScenario,
  type AskHumanScenarioComposition,
  type AskHumanScenarioStep,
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

  it("fails a step whose log lines differ from the expected ones", async () => {
    const [first] = ASK_HUMAN_SCENARIOS;
    const [step] = first?.steps ?? [];
    if (first === undefined || step?.step !== "ask")
      throw new Error("The table starts with an ask.");
    const [line] = step.lines;
    const broken: AskHumanScenario = {
      ...first,
      steps: [{ ...step, lines: [{ ...line, questionChars: 1 }] }],
    };
    await expect(runAskHumanScenario(inMemoryComposition(), broken)).rejects.toThrow(
      `Ask Human scenario "${first.name}", step 1: log lines`,
    );
  });

  const ASK_CARD = {
    requestId: "request:1",
    surface: "chat",
    kind: "missing_knowledge",
    question: "Who owns billing?",
    why: "No owner is named.",
    createdAt: "<createdAt>",
  } as const;
  const ASK: AskHumanScenarioStep = {
    step: "ask",
    run: "run-a",
    input: { kind: "missing_knowledge", question: "Who owns billing?", why: "No owner is named." },
    result: { status: "pending", requestId: "request:1" },
    shown: [ASK_CARD],
    lines: [
      {
        op: "ask-human.request",
        phase: "requested",
        kind: "missing_knowledge",
        surface: "chat",
        requestId: "request:1",
        openCount: 1,
        requestCount: 1,
        optionCount: 0,
        questionChars: 17,
      },
    ],
  };
  const RUN_ENDED_LINE = {
    op: "ask-human.request",
    phase: "run-ended",
    kind: "missing_knowledge",
    surface: "chat",
    requestId: "request:1",
    openCount: 0,
    waitMs: 0,
  } as const;

  it("fails a step that shows a card it does not name, or shows other text", async () => {
    const { shown: _shown, ...unnamed } = ASK;
    await expect(
      runAskHumanScenario(inMemoryComposition(), { name: "unnamed card", steps: [unnamed] }),
    ).rejects.toThrow('Ask Human scenario "unnamed card", step 1: shown');
    const changed = { ...ASK, shown: [{ ...ASK_CARD, why: "Another why." }] };
    await expect(
      runAskHumanScenario(inMemoryComposition(), { name: "changed card", steps: [changed] }),
    ).rejects.toThrow('Ask Human scenario "changed card", step 1: shown');
  });

  it("fails a step that withdraws a card it does not name", async () => {
    const scenario: AskHumanScenario = {
      name: "unnamed withdrawal",
      steps: [ASK, { step: "end_run", run: "run-a", lines: [RUN_ENDED_LINE] }],
    };
    await expect(runAskHumanScenario(inMemoryComposition(), scenario)).rejects.toThrow(
      'Ask Human scenario "unnamed withdrawal", step 2: withdrawn',
    );
  });

  it("fails a step whose card goes away for another reason than it names", async () => {
    const scenario: AskHumanScenario = {
      name: "wrong reason",
      steps: [
        ASK,
        {
          step: "end_run",
          run: "run-a",
          lines: [RUN_ENDED_LINE],
          withdrawn: ["request:1 settled"],
        },
      ],
    };
    await expect(runAskHumanScenario(inMemoryComposition(), scenario)).rejects.toThrow(
      'Ask Human scenario "wrong reason", step 2: withdrawn',
    );
  });

  it("never lets an earlier step's withdrawal satisfy a later step", async () => {
    const scenario: AskHumanScenario = {
      name: "borrowed withdrawal",
      steps: [
        ASK,
        {
          step: "end_run",
          run: "run-a",
          lines: [RUN_ENDED_LINE],
          withdrawn: ["request:1 run_ended"],
        },
        {
          step: "end_run",
          run: "run-b",
          lines: [{ op: "ask-human.request", phase: "run-ended", surface: "chat", openCount: 0 }],
          withdrawn: ["request:1 run_ended"],
        },
      ],
    };
    await expect(runAskHumanScenario(inMemoryComposition(), scenario)).rejects.toThrow(
      'Ask Human scenario "borrowed withdrawal", step 3: withdrawn',
    );
  });
});
