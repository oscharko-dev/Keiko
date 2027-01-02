import type { UpdateSession } from "@oscharko-dev/keiko-contracts";
import { GatewayResponseBodyValidationError } from "@oscharko-dev/keiko-model-gateway/internal/http";
import { packageSourceCauseForError } from "./package-source-failure.js";

export type ReleaseFailure =
  | NonNullable<UpdateSession["releaseFailure"]>
  | {
      readonly packageSourceCause?: never;
      readonly releaseSource?: never;
      readonly packageSourceHttpStatus?: never;
    };

// A refusal can arrive on the final retry. Read only the bounded status and quota signals.
export function releaseResponseFailure(
  response: Response,
  source: "github" | "mirror",
): ReleaseFailure {
  const { status, headers } = response;
  const limited =
    status === 429 ||
    (status === 403 &&
      (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")));
  if (!limited && status !== 403 && status < 500) return {};
  const refusal = status === 403 ? "access-denied" : "unreachable";
  return {
    releaseSource: source,
    packageSourceCause: limited ? "rate-limited" : refusal,
    packageSourceHttpStatus: status,
  };
}

export function releaseRequestFailure(error: unknown, source: "github" | "mirror"): ReleaseFailure {
  if (error instanceof GatewayResponseBodyValidationError || error instanceof SyntaxError)
    return {};
  const cause = packageSourceCauseForError(error);
  return cause === undefined ? {} : { releaseSource: source, packageSourceCause: cause };
}

// An evidence read can fail after the release itself was verified. Preserve only closed fields.
export class ReleaseAssetUnavailable extends Error {
  readonly failure: ReleaseFailure;

  constructor(failure: ReleaseFailure) {
    super("Release asset unavailable");
    this.failure = failure;
  }
}
