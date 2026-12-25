import { describe, expect, it } from "vitest";

import { gatewayAgentModel, openCodeAgentModelBinding } from "./opencodeNativeAgentModels.js";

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
      new Set(["reviewer"]),
    );
    expect(binding).toEqual({
      models: CATALOG.models,
      agents: {
        explore: { model: "keiko-runtime/coding" },
        reviewer: { model: "keiko-runtime/gemma-small" },
      },
      admittedCount: 3,
      refusedCount: 2,
    });
  });

  // An override alone defines a bare agent, so a refused agent would come back without its rules.
  it("gives a model to no project agent the run does not have", () => {
    const binding = openCodeAgentModelBinding(
      [{ agent: { guarded: { model: "gemma-small" }, general: { model: "gemma-small" } } }],
      CATALOG,
      new Set(),
    );
    expect(binding.agents).toEqual({ general: { model: "keiko-runtime/gemma-small" } });
    expect(binding.refusedCount).toBe(1);
  });
});

it("gives no model to a built-in agent whose name a definition withholds", () => {
  const size = { contextWindowTokens: 1000, maxInputTokens: 900, maxOutputTokens: 100 };
  const binding = openCodeAgentModelBinding(
    [{ agent: { general: { model: "small" } } }],
    { runModelId: "main", models: { small: size } },
    new Set(),
    new Set(["general"]),
  );
  expect(binding.agents).toEqual({});
});
