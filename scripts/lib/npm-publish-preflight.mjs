/**
 * ONE owner for the release-publish preflight decisions. `scripts/release-publish.mjs` only ever
 * runs as a spawned CLI, so every branch that lives there is untested by construction — the
 * decisions themselves belong here, where in-process tests can prove both sides of every guard
 * (the 0.3.1 outages: a hardcoded `--provenance` outside OIDC and an allowlist only CI carried
 * each aborted a documented operator publish).
 */

import { Buffer } from "node:buffer";
import { createPublicKey, verify } from "node:crypto";
import { URL } from "node:url";
import { resolveReleaseOwnerAllowlist } from "./release-owner-allowlist.mjs";

const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

/**
 * npm can attest provenance only where an OIDC provider exists — GitHub Actions announces its
 * id-token endpoint through these environment values. Everywhere else the flag makes
 * `npm publish` fail outright. A token publish simply carries no provenance attestation,
 * exactly like every release before attestation existed. The identity exchange needs BOTH
 * values GitHub Actions issues under `id-token: write`; the request URL alone cannot mint a
 * token (CodeRabbit finding on #3055).
 */
export function oidcTrustedPublishingAvailable(env) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  return typeof url === "string" && url.length > 0 && typeof token === "string" && token.length > 0;
}

/** Request the job proof only from a GitHub Actions HTTPS endpoint and never follow a redirect. */
export function npmPublishOidcRequest(env, audience) {
  if (!oidcTrustedPublishingAvailable(env) || !URL.canParse(env.ACTIONS_ID_TOKEN_REQUEST_URL))
    return undefined;
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".actions.githubusercontent.com") ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    !/^[A-Za-z0-9._~+/=-]+$/u.test(token)
  )
    return undefined;
  url.searchParams.set("audience", audience);
  return { url: url.href, token };
}

function decodeJwtJson(value) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

function githubOidcSigningKey(header, jwks) {
  if (header?.alg !== "RS256" || typeof header.kid !== "string" || header.crit !== undefined)
    return undefined;
  const keys = jwks?.keys;
  if (!Array.isArray(keys)) return undefined;
  const matches = keys.filter((key) => key?.kid === header.kid);
  const [key] = matches;
  const required = { kty: "RSA", alg: "RS256", use: "sig" };
  if (
    matches.length !== 1 ||
    !Object.entries(required).every(([field, value]) => key[field] === value)
  ) {
    return undefined;
  }
  return createPublicKey({ format: "jwk", key });
}

function signedGithubClaims(token, jwks) {
  if (typeof token !== "string" || token.length > 16_384) return undefined;
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)) return undefined;
  const [encodedHeader, encodedClaims, signature] = token.split(".");
  const key = githubOidcSigningKey(decodeJwtJson(encodedHeader), jwks);
  if (key === undefined) return undefined;
  const authentic = verify(
    "RSA-SHA256",
    Buffer.from(`${encodedHeader}.${encodedClaims}`),
    key,
    Buffer.from(signature, "base64url"),
  );
  return authentic ? decodeJwtJson(encodedClaims) : undefined;
}

function matchesNpmPublisher(claims, expected) {
  const ref = `refs/tags/${expected.tag}`;
  const required = {
    iss: GITHUB_OIDC_ISSUER,
    aud: expected.audience,
    repository: expected.repository,
    repository_id: String(expected.repositoryId),
    ref,
    ref_type: "tag",
    sha: expected.commit,
    workflow_ref: `${expected.repository}/.github/workflows/release.yml@${ref}`,
    workflow_sha: expected.commit,
    event_name: "workflow_dispatch",
    run_id: String(expected.runId),
    run_attempt: String(expected.runAttempt),
    environment: "npm-publish",
    runner_environment: "github-hosted",
  };
  const checkRunId = String(claims.check_run_id);
  return (
    /^[1-9]\d*$/u.test(checkRunId) &&
    expected.checkRunUrl ===
      `https://api.github.com/repos/${expected.repository}/check-runs/${checkRunId}` &&
    Object.entries(required).every(([claim, value]) => claims[claim] === value)
  );
}

/** A valid GitHub JWT must prove the live protected publish job for this exact release attempt. */
export function verifiesNpmPublisherOidc(
  token,
  jwks,
  expected,
  now = Math.floor(Date.now() / 1000),
) {
  try {
    const claims = signedGithubClaims(token, jwks);
    return (
      claims !== undefined &&
      Number.isSafeInteger(claims.nbf) &&
      claims.nbf <= now &&
      Number.isSafeInteger(claims.exp) &&
      claims.exp > now &&
      matchesNpmPublisher(claims, expected)
    );
  } catch {
    // JWT decoding and key import can throw for invalid data. No claim may authorize on failure.
    return false;
  }
}

export function provenancePublishArgs(env) {
  return oidcTrustedPublishingAvailable(env) ? ["--provenance"] : [];
}

/**
 * A live publish that would only discover a missing npm auth path AFTER the twenty-minute gate
 * chain wastes the whole run — this answers the auth question at preflight time. The dot-env
 * fallback is a thunk so a dry run never touches the operator's `.env` file at all.
 *
 * @returns the refusal message, or undefined when an auth path exists
 */
export function npmAuthPreflightFailure({ dryRun, env, dotEnvToken }) {
  if (dryRun || oidcTrustedPublishingAvailable(env)) return undefined;
  // Falsy precedence, not nullish: a CI job exporting an unset secret yields an empty string,
  // which must fall through to the next auth source instead of stopping the chain as a false
  // refusal (CodeRabbit finding on #3063).
  if (env.NODE_AUTH_TOKEN || env.NPM_TOKEN || dotEnvToken()) return undefined;
  return (
    "no npm auth path is available: set NODE_AUTH_TOKEN or NPM_TOKEN (or a local .env), " +
    "or run in CI where OIDC trusted publishing authenticates."
  );
}

/**
 * The publish-time approval verifier refuses every approval over an empty allowlist; the child
 * environment must carry the resolved value and a repository identity before it runs, so a local
 * operator publish does not abort on an environment value only CI used to carry (the 0.3.1
 * outage).
 *
 * @returns `{ env }` ready for the release-impact child, or `{ failure }` when unresolved
 */
export function releaseOwnerPublishEnv({ baseEnv, allowlist, repository }) {
  if (allowlist === undefined) {
    return {
      failure:
        "the release-owner allowlist did not resolve: set KEIKO_RELEASE_OWNER_GITHUB_LOGINS " +
        "or grant this checkout a gh login that can read the repository variable.",
    };
  }
  const env = { ...baseEnv, KEIKO_RELEASE_OWNER_GITHUB_LOGINS: allowlist };
  env.GITHUB_REPOSITORY = env.GITHUB_REPOSITORY ?? repository;
  return { env };
}

/**
 * The complete preflight for the release-impact child: a plan-only run carries the environment
 * unchanged, everything else resolves the owner allowlist (environment first, then the same
 * repository variable the workflow reads, through the caller's gh seam) and answers the auth
 * question before any gate runs.
 *
 * @param tools `{ gh, githubRepository, loadDotEnvToken }` — the caller's process seams
 * @returns `{ env }` ready for the child, or `{ failure }` with the refusal message
 */
export function releaseImpactChildEnv(options, baseEnv, tools) {
  if (options.planOnly) return { env: { ...baseEnv } };
  const repository = tools.githubRepository();
  const resolved = releaseOwnerPublishEnv({
    baseEnv,
    allowlist: resolveReleaseOwnerAllowlist({
      configured: baseEnv.KEIKO_RELEASE_OWNER_GITHUB_LOGINS,
      repository,
      runGh: tools.gh,
    }),
    repository,
  });
  if (resolved.env === undefined) return resolved;
  const failure = npmAuthPreflightFailure({
    dryRun: options.dryRun,
    env: baseEnv,
    dotEnvToken: tools.loadDotEnvToken,
  });
  return failure === undefined ? resolved : { failure };
}

/**
 * The verdict over a streamed artifact download: the transfer must have exited cleanly AND the
 * landed bytes must respect the same archive ceiling every portable input honors — a stalled or
 * oversized transfer refuses instead of handing corrupt or unbounded bytes to extraction.
 */
export function artifactDownloadOutcome({ spawnError, exitStatus, landedBytes, maxBytes }) {
  if (spawnError !== undefined || exitStatus !== 0) return { status: 1 };
  if (landedBytes > maxBytes) return { status: 1 };
  return { status: 0 };
}
