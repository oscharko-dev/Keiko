import { describe, expect, it } from "vitest";

import {
  gatewayAgentModel,
  openCodeAgentModelBinding,
  type OpenCodeAdmittedAgents,
} from "./opencodeNativeAgentModels.js";

const SMALL = { contextWindowTokens: 16_000, maxInputTokens: 12_000, maxOutputTokens: 2_000 };
const CATALOG = { runModelId: "gemma-4-31b-it", models: { "gemma-small": SMALL } } as const;

// #3903 AC1: an agent's own model is honoured only as a model the gateway serves.
describe("per-agent gateway models", () => {
  it("routes the run's model to its alias and a further gateway model to itself", () => {
    expect(gatewayAgentModel("keiko-runtime/coding", CATALOG)).toBe("keiko-runtime/coding");
    expect(gatewayAgentModel("gemma-4-31b-it", CATALOG)).toBe("keiko-runtime/coding");
    expect(gatewayAgentModel("keiko-runtime/gemma-small", CATALOG)).toBe(
      "keiko-runtime/gemma-small",
    );
    // A standalone spelling names the gateway's model of that id.
    expect(gatewayAgentModel("ollama/gemma-small", CATALOG)).toBe("keiko-runtime/gemma-small");
    expect(gatewayAgentModel("gemma-small", CATALOG)).toBe("keiko-runtime/gemma-small");
  });

  it("refuses every model the gateway does not serve, so no traffic leaves the gateway", () => {
    for (const value of ["anthropic/claude-haiku", "keiko-runtime/unknown", "", "openai/"])
      expect(gatewayAgentModel(value, CATALOG), value).toBeUndefined();
  });

  it("binds the configured overrides in merge order and counts the refused ones", () => {
    const binding = openCodeAgentModelBinding(
      [
        { agent: { explore: { model: "gemma-small" }, general: { model: "openai/gpt-x" } } },
        {
          agents: {
            explore: { model: "keiko-runtime/coding" },
            reviewer: { model: "gemma-small", system: "ignored" },
            "bad name": { model: "gemma-small" },
            noModel: { description: "x" },
          },
        },
      ],
      CATALOG,
      { agents: new Set(["reviewer"]) },
    );
    expect(binding).toEqual({
      models: CATALOG.models,
      agents: {
        explore: { model: "keiko-runtime/coding" },
        reviewer: { model: "keiko-runtime/gemma-small" },
      },
      admittedCount: 3,
      refusedCount: 2,
      refused: {
        replaced: [{ agent: "general", wanted: "openai/gpt-x", used: "gemma-4-31b-it" }],
        unusedCount: 1,
      },
    });
  });

  // An override alone defines a bare agent, so a refused agent would come back without its rules.
  it("gives a model to no project agent the run does not have", () => {
    const binding = openCodeAgentModelBinding(
      [{ agent: { guarded: { model: "gemma-small" }, general: { model: "gemma-small" } } }],
      CATALOG,
      { refusedAgents: [{ name: "guarded", reason: "restriction-unrepresentable" }] },
    );
    expect(binding.agents).toEqual({ general: { model: "keiko-runtime/gemma-small" } });
    expect(binding.refusedCount).toBe(1);
    // Another notice names the refused agent, so its model is not told a second time.
    expect(binding.refused).toEqual({ replaced: [], unusedCount: 0 });
  });

  // The rule of Chat and Workbench: a chosen model is never replaced silently.
  describe("an agent that asks for a model nobody serves", () => {
    const replaced = (
      documents: readonly Readonly<Record<string, unknown>>[],
      items: OpenCodeAdmittedAgents = {},
    ): unknown => openCodeAgentModelBinding(documents, CATALOG, items).refused.replaced;
    const run = CATALOG.runModelId;

    it("is named with its wish and the model it runs on, from a document or its own file", () => {
      const agents = new Set(["bench", "reviewer"]);
      const agentModels = new Map([
        ["bench", { wanted: "lab/gone" }],
        ["reviewer", { wanted: "lab/away" }],
      ]);
      const document = { agent: { bench: { model: "lab/gone" } } };
      expect(replaced([document], { agents, agentModels })).toEqual([
        { agent: "bench", wanted: "lab/gone", used: run },
        { agent: "reviewer", wanted: "lab/away", used: run },
      ]);
    });

    it("names the model another setting gives it instead of the run's", () => {
      const documents = [
        { agent: { explore: { model: "gemma-small" } } },
        { agent: { explore: { model: "lab/gone" } } },
      ];
      expect(replaced(documents)).toEqual([
        { agent: "explore", wanted: "lab/gone", used: "gemma-small" },
      ]);
      expect(replaced([...documents].reverse())).toEqual([]);
    });

    it("is not named when a setting or its file gives it the model it asks for", () => {
      const agents = new Set(["reviewer"]);
      const document = { agents: { reviewer: { model: "gemma-small" } } };
      const wish = new Map([["reviewer", { wanted: "lab/gone" }]]);
      expect(replaced([document], { agents, agentModels: wish })).toEqual([]);
      const served = new Map([["reviewer", { routed: "keiko-runtime/gemma-small" }]]);
      expect(replaced([], { agents, agentModels: served })).toEqual([]);
    });

    it.each([
      ["a text that is no model name", "a model\nwith lines"],
      ["a credential", `sk-${"a1B2".repeat(12)}`],
      ["a value that is no text", { id: "gone" }],
    ])("is named without its wish when that is %s", (_case, model) => {
      expect(replaced([{ agent: { general: { model } } }])).toEqual([
        { agent: "general", used: run },
      ]);
    });
  });
});

it("gives no model to a built-in agent whose name a definition withholds", () => {
  const size = { contextWindowTokens: 1000, maxInputTokens: 900, maxOutputTokens: 100 };
  const binding = openCodeAgentModelBinding(
    [{ agent: { general: { model: "small" } } }],
    { runModelId: "main", models: { small: size } },
    { withheldAgents: new Set(["general"]) },
  );
  expect(binding.agents).toEqual({});
});

describe("a model setting for an agent the run does not have", () => {
  const catalog = { runModelId: "main", models: {} };
  const setting = (name: string): Readonly<Record<string, unknown>> => ({
    agent: { [name]: { model: "lab/gone" } },
  });
  const unused = (name: string, items: OpenCodeAdmittedAgents): number =>
    openCodeAgentModelBinding([setting(name)], catalog, items).refused.unusedCount;

  it("is left to the project agents notice when that one names the agent, or it is switched off", () => {
    const refusedAgents = [{ name: "guarded", reason: "restriction-unrepresentable" }] as const;
    expect(unused("guarded", { refusedAgents, withheldAgents: new Set(["guarded"]) })).toBe(0);
    expect(unused("off", { withheldAgents: new Set(["off"]) })).toBe(0);
  });

  it("is counted when no notice can name the agent", () => {
    expect(unused("My Agent", { withheldAgents: new Set(["My Agent"]) })).toBe(1);
    const refusedAgents = Array.from({ length: 33 }, (_, index) => ({
      name: `agent-${String(index)}`,
      reason: "limit-exceeded" as const,
    }));
    expect(unused("agent-31", { refusedAgents })).toBe(0);
    expect(unused("agent-32", { refusedAgents })).toBe(1);
  });

  it("is no setting when its model is empty", () => {
    const binding = openCodeAgentModelBinding([{ agent: { general: { model: "" } } }], catalog);
    expect(binding.refusedCount).toBe(0);
    expect(binding.refused.replaced).toEqual([]);
  });
});
