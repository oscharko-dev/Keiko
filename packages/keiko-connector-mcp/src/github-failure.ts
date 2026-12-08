import type { GitHubConnectionFailure } from "@oscharko-dev/keiko-connectors";
import type { TargetFailure } from "./activity.js";

/** A refusal GitHub gave, or an identity that was read but is not the one configured. */
export type GitHubRefusal =
  GitHubConnectionFailure | { readonly status: "failed"; readonly reason: "invalid-identity" };

function utcTime(epochSeconds: number): string | undefined {
  const date = new Date(epochSeconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : `${date.toISOString().slice(0, 19)}Z`;
}

/** When a rate-limited call may be repeated, from the headers GitHub sent; never a guess. */
function retryAdvice(failure: GitHubRefusal): string {
  if (failure.reason !== "primary-rate-limit" && failure.reason !== "secondary-rate-limit")
    return "";
  if (failure.reason === "primary-rate-limit" && failure.resetAt !== undefined) {
    const time = utcTime(failure.resetAt);
    if (time !== undefined) return ` Try again after ${time} (UTC).`;
  }
  return failure.retryAfterSeconds === undefined
    ? " Try again later."
    : ` Try again in ${String(failure.retryAfterSeconds)} seconds.`;
}

const ADVICE: Readonly<Record<TargetFailureReason, string>> = {
  "access-forbidden": "GitHub forbade the request. Check what the token may access.",
  "credential-reflected": "GitHub echoed the credential, so the connection was refused.",
  "github-unavailable": "GitHub answered with a server error. Try again later.",
  "invalid-identity": "The repository GitHub returned is not the one configured. Check its name.",
  "invalid-or-expired-token": "GitHub refused the token. Create a new token and try again.",
  "ip-allow-list-blocked":
    "The organization's IP allow list blocks this machine. Ask its owner to allow it.",
  "missing-permission": "The token lacks a permission the connector needs.",
  "not-github-api":
    "The address did not answer like GitHub's API. Check the configured GitHub URL.",
  "primary-rate-limit": "GitHub's request limit is used up.",
  "redirect-refused": "GitHub answered with a redirect, which the connector does not follow.",
  "repository-unavailable": "Check its name and that the token can read it.",
  "secondary-rate-limit": "GitHub asked the connector to slow down.",
  "sso-authorization-required":
    "The token needs SSO authorization for the organization. Authorize it in GitHub and try again.",
  "target-refused": "The configured GitHub URL was refused. Use the canonical GitHub address.",
  "tls-untrusted": "The server's certificate is not trusted. Set caBundle to its authority.",
  unreachable: "GitHub could not be reached. Check the configured GitHub URL and the network.",
  "unsupported-enterprise-server": "This GitHub Enterprise Server release is not supported.",
};

type TargetFailureReason = Extract<TargetFailure, GitHubRefusal["reason"]>;

function permissions(failure: GitHubRefusal): string {
  return failure.reason === "missing-permission" && failure.permissions.length > 0
    ? ` Grant read access to: ${failure.permissions.join(", ")}.`
    : "";
}

/** One closed sentence for the person; it carries no upstream text, URL or token. */
export function gitHubRefusalAdvice(failure: GitHubRefusal): string {
  return `${ADVICE[failure.reason]}${permissions(failure)}${retryAdvice(failure)}`;
}
