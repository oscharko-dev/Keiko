import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  gitDeliveryObservationFailure,
  type GitDeliveryObservationFailure,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import {
  classifyGitProviderLocalFailure,
  classifyGitProviderReadFailure,
  type GitProviderReadRunner,
} from "./git-provider-observation.js";

export type GitProviderValueResult =
  | { readonly status: "observed"; readonly value: unknown }
  | { readonly status: "unavailable"; readonly failure: GitDeliveryObservationFailure };
interface Input {
  readonly run: GitProviderReadRunner;
  readonly operation: GitDeliveryObservationRead;
  readonly signal?: AbortSignal;
}
function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Bounded transient JSON projection over the bounded connector result. */
export async function readGitProviderValue(request: Input): Promise<GitProviderValueResult> {
  const input = Object.freeze({ ...request });
  if (cancelled(input.signal))
    return { status: "unavailable", failure: gitDeliveryObservationFailure("cancelled") };
  let result;
  try {
    result = await input.run(Object.freeze({ ...input.operation }));
  } catch (error) {
    result = error instanceof Error ? error : new Error("Provider read failed");
  }
  if (cancelled(input.signal))
    return { status: "unavailable", failure: gitDeliveryObservationFailure("cancelled") };
  // Classify the `Error` case first (owner audit finding b2-17): it is total, so it both decides
  // that case and narrows `result` to `CommandResult` below. Classifying first and re-testing
  // `instanceof Error` afterwards leaves a branch that can never run.
  if (result instanceof Error)
    return { status: "unavailable", failure: classifyGitProviderLocalFailure(result) };
  const failure = classifyGitProviderReadFailure(result);
  if (failure !== undefined) return { status: "unavailable", failure };
  if (Buffer.byteLength(result.stdout, "utf8") + Buffer.byteLength(result.stderr, "utf8") > 262_144)
    return { status: "unavailable", failure: gitDeliveryObservationFailure("output-truncated") };
  try {
    return { status: "observed", value: JSON.parse(result.stdout) as unknown };
  } catch {
    return { status: "unavailable", failure: gitDeliveryObservationFailure("malformed-response") };
  }
}
