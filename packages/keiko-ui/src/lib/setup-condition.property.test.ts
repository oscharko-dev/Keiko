import { expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../../tests/support/property-testing";
import {
  classifySetup,
  NO_READY_MODEL_BLOCKER,
  type CatalogVerdicts,
  type SetupCondition,
  type SetupFacts,
} from "./setup-condition";

const BLOCKERS = [
  null,
  "missing-config",
  "missing-provider",
  "missing-credentials",
  "non-chat",
  "conversation-not-ready",
  "no-tool-calling",
  "non-coding-capable",
  "tool-calling-unverified",
  NO_READY_MODEL_BLOCKER,
  "model-verification-pending",
  "deployment-policy-disabled",
  "model-context-window-insufficient",
  "subscription-source",
  "non-workflow-eligible",
  "unknown-reason",
] as const;
const READINESS = [null, "not-activated", "check-failed", "request-failed"] as const;
const REPOSITORY = [undefined, true, false] as const;

// A model that works or that failed its check is a verdict, and so is a catalog with nothing left
// to activate; an unread catalog proves nothing. In each of these a reason must stay a failure.
function verdictKnown(catalog: CatalogVerdicts | null): boolean {
  return catalog === null || catalog.awaiting === 0 || catalog.awaiting < catalog.configured;
}

function expectFailedFactKept(facts: SetupFacts, condition: SetupCondition): void {
  if (facts.modelReadiness === "check-failed" || facts.modelReadiness === "request-failed") {
    expect(condition).toEqual({ kind: "failure" });
  }
}

// True for a capability reason softened into "activate a model"; asserts it was allowed to be.
function softenedUnprobed(facts: SetupFacts, condition: SetupCondition): boolean {
  const softened =
    condition.kind === "setup-needed" &&
    condition.steps[0] === "activate-model" &&
    facts.modelReadiness === null;
  if (softened) expect(verdictKnown(facts.catalog)).toBe(false);
  return softened;
}

function expectRepositoryStep(facts: SetupFacts, condition: SetupCondition): void {
  if (condition.kind !== "setup-needed") return;
  expect(condition.steps.filter((step) => step === "choose-repository")).toHaveLength(
    facts.repositoryBound === false ? 1 : 0,
  );
}

// The invariant that makes the rule safe: a setup hint never hides a check that ran and failed.
// Whenever a model has a verdict, none is left to activate or the catalog is unknown, a capability
// reason is never softened into a setup step, and a failed readiness fact is always a failure.
it("never softens a verdict into a setup step", async () => {
  const name = "setup steps only while no model was checked";
  const { runs } = propertySettings({ name });
  let softened = 0;
  let kept = 0;
  await checkProperty({
    name,
    generate: (random): SetupFacts => {
      const configured = random.integer(0, 4);
      // Half of the catalogs are a first start: nothing activated yet.
      const activated = random.chance(0.5) ? 0 : random.integer(0, configured);
      const awaiting = random.integer(0, configured - activated);
      return {
        modelBlocker: random.pick(BLOCKERS),
        modelReadiness: random.chance(0.6) ? null : random.pick(READINESS),
        catalog: random.chance(0.2) ? null : { configured, activated, awaiting },
        repositoryBound: random.pick(REPOSITORY),
      };
    },
    property: (facts) => {
      const condition = classifySetup(facts);
      if (softenedUnprobed(facts, condition)) softened += 1;
      if (condition.kind === "failure") kept += 1;
      expectFailedFactKept(facts, condition);
      expectRepositoryStep(facts, condition);
    },
  });
  assertFrequencyFloor({
    what: "an unprobed reason softened",
    count: softened,
    runs,
    share: 0.02,
    validatedRuns: 200,
  });
  assertFrequencyFloor({
    what: "a failure kept",
    count: kept,
    runs,
    share: 0.2,
    validatedRuns: 200,
  });
});
