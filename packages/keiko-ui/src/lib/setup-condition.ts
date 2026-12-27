import type { ModelCapability } from "@oscharko-dev/keiko-contracts";

import { isConversationEligibleModel } from "./types";

// Issue #4848: on a first start nothing is broken; the person has not set Keiko up yet. Chat and
// the Coding Workbench ask this one rule whether a missing model (or repository) is a setup step,
// shown as a calm hint, or a real failure (a check that ran and failed), shown as today's alert.

/** The next thing a person does to set Keiko up. */
export type SetupStep =
  "choose-model" | "activate-model" | "choose-another-model" | "choose-repository";

/** The setup steps that concern the model. */
export type ModelSetupStep = Exclude<SetupStep, "choose-repository">;

export type SetupCondition =
  | { readonly kind: "none" }
  | { readonly kind: "setup-needed"; readonly steps: readonly [SetupStep, ...SetupStep[]] }
  | { readonly kind: "failure" };

/** What the catalog says about its conversation-eligible models. */
export interface CatalogVerdicts {
  readonly configured: number;
  /** Models that passed their readiness check in this server process (`conversationReady: true`). */
  readonly activated: number;
  /** Models nobody activated yet (`conversationReady` absent): no verdict exists for them. */
  readonly awaiting: number;
}

/** The catalog's fact about the one model a surface would use. */
export type ModelReadinessFact = "not-activated" | "check-failed" | "request-failed";

export interface SetupFacts {
  /** The closed reason the surface has no usable model, or null when it has one. */
  readonly modelBlocker: string | null;
  readonly modelReadiness: ModelReadinessFact | null;
  /** Null when the catalog was not read: then nothing is known and nothing is softened. */
  readonly catalog: CatalogVerdicts | null;
  /** The Workbench only: whether a repository is bound. Chat leaves it out. */
  readonly repositoryBound?: boolean | undefined;
}

/** Chat's blocker: it knows only that no activated conversation model exists. */
export const NO_READY_MODEL_BLOCKER = "no-ready-model";

/** The Workbench's blocker: the model the person chose is gone from the gateway's list. */
export const CHOSEN_MODEL_REMOVED_BLOCKER = "chosen-model-removed";

// Nothing is configured that could answer: the person sets up a gateway or a model.
const CHOOSE_MODEL_BLOCKERS: ReadonlySet<string> = new Set([
  "missing-config",
  "missing-provider",
  "missing-credentials",
  "non-chat",
  "model-context-window-insufficient",
]);

// Reasons that are a verdict only once a model was checked. Before any model is activated nothing
// has been probed, so they mean "activate a model", not "this model failed".
const UNPROBED_BLOCKERS: ReadonlySet<string> = new Set([
  "conversation-not-ready",
  "no-tool-calling",
  "non-coding-capable",
  "tool-calling-unverified",
  NO_READY_MODEL_BLOCKER,
]);

// A check the server is running is neither a setup step nor a failure (#3907 AC3).
const PENDING_BLOCKERS: ReadonlySet<string> = new Set(["model-verification-pending"]);

const NONE: SetupCondition = { kind: "none" };
const FAILURE: SetupCondition = { kind: "failure" };

/** Counts the verdicts of the catalog's conversation-eligible models; null for an unread catalog. */
export function catalogVerdicts(
  capabilities: readonly ModelCapability[] | undefined,
): CatalogVerdicts | null {
  if (capabilities === undefined) return null;
  const eligible = capabilities.filter(isConversationEligibleModel);
  return {
    configured: eligible.length,
    activated: eligible.filter((model) => model.conversationReady === true).length,
    awaiting: eligible.filter((model) => model.conversationReady === undefined).length,
  };
}

/** Chat's blocker for a session with no activated model, from what its catalog lists. */
export function chatModelBlocker(capabilities: readonly ModelCapability[] | undefined): string {
  if (capabilities?.length === 0) return "missing-provider";
  if (capabilities?.some(isConversationEligibleModel) === false) return "non-chat";
  return NO_READY_MODEL_BLOCKER;
}

// Activating is the step only while no model has a verdict and one is waiting for it. One failed
// check is a verdict: it stays visible beside the models nobody activated yet. Where a surface knows
// the readiness of the one model it would use, `modelReadiness` decides before this is asked.
function unprobedStep(catalog: CatalogVerdicts | null): ModelSetupStep | "failure" {
  if (catalog === null || catalog.awaiting === 0) return "failure";
  return catalog.awaiting === catalog.configured ? "activate-model" : "failure";
}

function modelOutcome(facts: SetupFacts): ModelSetupStep | "failure" | null {
  // First of all: what the source says is about another model than the one the person chose.
  if (facts.modelBlocker === CHOSEN_MODEL_REMOVED_BLOCKER) return "choose-another-model";
  if (facts.modelReadiness === "not-activated") return "activate-model";
  if (facts.modelReadiness !== null) return "failure";
  const blocker = facts.modelBlocker;
  if (blocker === null || PENDING_BLOCKERS.has(blocker)) return null;
  if (CHOOSE_MODEL_BLOCKERS.has(blocker)) return "choose-model";
  return UNPROBED_BLOCKERS.has(blocker) ? unprobedStep(facts.catalog) : "failure";
}

/**
 * The one rule (#4848): a missing model or repository is a setup step while nothing was checked
 * and failed; a check that ran and failed, or any reason this rule does not know, is a failure.
 */
export function classifySetup(facts: SetupFacts): SetupCondition {
  const model = modelOutcome(facts);
  if (model === "failure") return FAILURE;
  const steps: SetupStep[] = model === null ? [] : [model];
  if (facts.repositoryBound === false) steps.push("choose-repository");
  const [first, ...rest] = steps;
  return first === undefined ? NONE : { kind: "setup-needed", steps: [first, ...rest] };
}

/** The model step of a setup condition, or null when the model needs no setup. */
export function modelSetupStep(condition: SetupCondition | null): ModelSetupStep | null {
  if (condition?.kind !== "setup-needed") return null;
  const step = condition.steps[0];
  return step === "choose-repository" ? null : step;
}
