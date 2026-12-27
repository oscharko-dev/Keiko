// A repository whose login Keiko cannot use stays on the relay, which answers every request with 401
// and this reason phrase. The build tool prints it, so the person reads why instead of seeing an
// offline build that only says an artifact was never downloaded (#4931).

import type { RepositoryRefusalReason } from "./repositoryRelayTargets.js";

const CAUSE: Readonly<Partial<Record<RepositoryRefusalReason, string>>> = {
  "credential-incomplete": "user name or password is missing",
  "credential-too-short": "it is too short",
  "encrypted-master-missing": "the Maven master password is missing",
  "encrypted-decrypt-failed": "it cannot be decrypted",
  "env-unavailable": "it refers to a variable that is not set",
  "interpolation-unsupported": "it uses a placeholder Keiko does not resolve",
};

/** ASCII only: an HTTP reason phrase. It never carries a value from the person's files. */
export function unusableCredentialPhrase(reason: RepositoryRefusalReason): string {
  const cause = CAUSE[reason] ?? "it cannot be read";
  return `Keiko cannot use your repository password, ${cause}; ask IT for an access token`;
}
