import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import {
  catalogVerdicts,
  chatModelBlocker,
  CHOSEN_MODEL_REMOVED_BLOCKER,
  classifySetup,
  modelSetupStep,
  NO_READY_MODEL_BLOCKER,
  type CatalogVerdicts,
  type SetupFacts,
} from "./setup-condition";

function capability(id: string, overrides: Partial<ModelCapability> = {}): ModelCapability {
  return {
    id,
    kind: "chat",
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "test fixture",
    preferredUseCases: ["Chat"],
    knownLimitations: ["test fixture"],
    ...overrides,
  };
}

// A first start: models are configured and none has a verdict yet.
const FRESH: CatalogVerdicts = { configured: 2, activated: 0, awaiting: 2 };
const ACTIVATED: CatalogVerdicts = { configured: 2, activated: 1, awaiting: 1 };
const ONE_FAILED: CatalogVerdicts = { configured: 2, activated: 0, awaiting: 1 };
const ALL_FAILED: CatalogVerdicts = { configured: 1, activated: 0, awaiting: 0 };

function facts(overrides: Partial<SetupFacts>): SetupFacts {
  return { modelBlocker: null, modelReadiness: null, catalog: FRESH, ...overrides };
}

describe("classifySetup (#4848)", () => {
  it.each(["missing-config", "missing-provider", "missing-credentials", "non-chat"])(
    "asks to choose a model for %s, whatever the catalog says",
    (blocker) => {
      for (const catalog of [null, FRESH, ACTIVATED, ALL_FAILED]) {
        expect(classifySetup(facts({ modelBlocker: blocker, catalog }))).toEqual({
          kind: "setup-needed",
          steps: ["choose-model"],
        });
      }
    },
  );

  it.each([
    "conversation-not-ready",
    "no-tool-calling",
    "non-coding-capable",
    "tool-calling-unverified",
    NO_READY_MODEL_BLOCKER,
  ])("asks to activate a model for %s while nothing was checked yet", (blocker) => {
    expect(classifySetup(facts({ modelBlocker: blocker }))).toEqual({
      kind: "setup-needed",
      steps: ["activate-model"],
    });
  });

  it.each([
    ["an activated model exists", ACTIVATED],
    ["every model failed its check", ALL_FAILED],
    ["one model failed its check and another was not checked", ONE_FAILED],
    ["no model is configured", { configured: 0, activated: 0, awaiting: 0 }],
    ["the catalog was not read", null],
  ])("keeps no-tool-calling a failure when %s", (_label, catalog) => {
    expect(classifySetup(facts({ modelBlocker: "no-tool-calling", catalog }))).toEqual({
      kind: "failure",
    });
  });

  it.each([
    "deployment-policy-disabled",
    "subscription-source",
    "non-workflow-eligible",
    "a-reason-this-rule-does-not-know",
  ])("keeps %s a failure", (blocker) => {
    expect(classifySetup(facts({ modelBlocker: blocker }))).toEqual({ kind: "failure" });
  });

  it("offers a different model when the selected model's context is too small", () => {
    expect(
      classifySetup(
        facts({ modelBlocker: "model-context-window-insufficient", catalog: ACTIVATED }),
      ),
    ).toEqual({ kind: "setup-needed", steps: ["choose-model"] });
  });

  it("treats a check the server is running as no condition", () => {
    expect(classifySetup(facts({ modelBlocker: "model-verification-pending" }))).toEqual({
      kind: "none",
    });
  });

  it("follows the model's own readiness fact before the source's reason", () => {
    const blocker = "conversation-not-ready";
    expect(
      classifySetup(
        facts({ modelBlocker: blocker, modelReadiness: "not-activated", catalog: ACTIVATED }),
      ),
    ).toEqual({ kind: "setup-needed", steps: ["activate-model"] });
    expect(classifySetup(facts({ modelBlocker: blocker, modelReadiness: "check-failed" }))).toEqual(
      {
        kind: "failure",
      },
    );
    expect(
      classifySetup(facts({ modelBlocker: blocker, modelReadiness: "request-failed" })),
    ).toEqual({ kind: "failure" });
  });

  it("adds the repository step after the model step, and alone when the model is ready", () => {
    expect(
      classifySetup(facts({ modelBlocker: "missing-config", repositoryBound: false })),
    ).toEqual({ kind: "setup-needed", steps: ["choose-model", "choose-repository"] });
    expect(classifySetup(facts({ repositoryBound: false }))).toEqual({
      kind: "setup-needed",
      steps: ["choose-repository"],
    });
    expect(classifySetup(facts({ repositoryBound: true }))).toEqual({ kind: "none" });
  });

  it("lets a real failure outrank a missing repository", () => {
    expect(
      classifySetup(facts({ modelBlocker: "deployment-policy-disabled", repositoryBound: false })),
    ).toEqual({ kind: "failure" });
  });

  it("asks for another model when the chosen one is gone, whatever the source says of another", () => {
    const condition = classifySetup({
      modelBlocker: CHOSEN_MODEL_REMOVED_BLOCKER,
      modelReadiness: "check-failed",
      catalog: null,
      repositoryBound: false,
    });
    expect(condition).toEqual({
      kind: "setup-needed",
      steps: ["choose-another-model", "choose-repository"],
    });
    expect(modelSetupStep(condition)).toBe("choose-another-model");
  });
});

describe("modelSetupStep", () => {
  it("names the model step only", () => {
    expect(modelSetupStep(null)).toBeNull();
    expect(modelSetupStep({ kind: "none" })).toBeNull();
    expect(modelSetupStep({ kind: "failure" })).toBeNull();
    expect(modelSetupStep({ kind: "setup-needed", steps: ["choose-repository"] })).toBeNull();
    expect(
      modelSetupStep({ kind: "setup-needed", steps: ["activate-model", "choose-repository"] }),
    ).toBe("activate-model");
  });
});

describe("catalogVerdicts", () => {
  it("is null for an unread catalog and counts eligible models by verdict", () => {
    expect(catalogVerdicts(undefined)).toBeNull();
    expect(
      catalogVerdicts([
        capability("a"),
        capability("b", { conversationReady: true }),
        capability("c", { conversationReady: false }),
        capability("embed", { kind: "embedding" }),
      ]),
    ).toEqual({ configured: 3, activated: 1, awaiting: 1 });
  });
});

describe("chatModelBlocker", () => {
  it("names what is missing from the catalog", () => {
    expect(chatModelBlocker([])).toBe("missing-provider");
    expect(chatModelBlocker([capability("embed", { kind: "embedding" })])).toBe("non-chat");
    expect(chatModelBlocker([capability("a")])).toBe(NO_READY_MODEL_BLOCKER);
    expect(chatModelBlocker(undefined)).toBe(NO_READY_MODEL_BLOCKER);
  });
});
