import type { GitDeliveryObservationFailure } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import type { GitCiProviderFacts } from "./git-ci-facts.js";
import type { GitProviderReadRunner } from "./git-provider-observation.js";

export interface GitCiFailureContextInput {
  readonly facts: GitCiProviderFacts;
  readonly run: GitProviderReadRunner;
  readonly stillAuthorized: () => boolean;
  readonly signal?: AbortSignal;
  /** Optional existing credential-aware redactor; the shared baseline redactor always also runs. */
  readonly redactText?: (text: string) => string;
}
export type {
  BoundedGitCiFailureContext,
  GitCiFailureContextEntry,
  GitCiFailureContextResult,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
export interface GitCiFailureSource {
  readonly kind: "check-run" | "workflow-run";
  readonly id: number;
  readonly attempt: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}
export type { GitCiFailureCollection } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
export {
  GIT_CI_FAILURE_MAX_BYTES,
  GIT_CI_FAILURE_MAX_ENTRIES,
  GIT_CI_FAILURE_MAX_INPUT_BYTES,
  GIT_CI_FAILURE_MAX_SOURCES,
  isGitCiFailedCompletion as ciFailureCompleted,
  isGitCiPositive as ciFailurePositive,
  isGitCiRecord as ciFailureObject,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
export class GitCiFailureContextError extends Error {
  public constructor(public readonly failure: GitDeliveryObservationFailure) {
    super("CI failure context unavailable");
    this.name = "GitCiFailureContextError";
  }
}
