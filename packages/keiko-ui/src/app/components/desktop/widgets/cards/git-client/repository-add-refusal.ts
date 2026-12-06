import { ApiError } from "@/lib/api";
import type { ClientGitClientAdditionRefusal } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

/** What the Add-repository flow does: clone an address into a folder, or open a local folder. */
export type RepositoryAddMode = "clone" | "open";

// Each server refusal code maps to the closed class the person reads and the log records (#4616).
// A code outside these tables is "other": the dialog keeps the server's own sentence for it.
const CLONE_REFUSALS: Readonly<Record<string, ClientGitClientAdditionRefusal>> = {
  REPOSITORY_URL_INVALID: "repository-url-invalid",
  REPOSITORY_HOST_UNVERIFIED: "repository-host-unverified",
  GIT_CLONE_AUTH_FAILED: "repository-access-refused",
  GIT_CLONE_PERMISSION_DENIED: "repository-access-refused",
  GIT_CLONE_NOT_FOUND: "repository-access-refused",
  GIT_CLONE_REMOTE_UNAVAILABLE: "repository-unreachable",
  GIT_CLONE_TIMEOUT: "repository-unreachable",
  DESTINATION_EXISTS: "destination-exists",
  DESTINATION_INVALID: "destination-invalid",
  DESTINATION_DENIED: "destination-denied",
};

const OPEN_REFUSALS: Readonly<Record<string, ClientGitClientAdditionRefusal>> = {
  PATH_NOT_FOUND: "folder-not-found",
  PATH_NOT_DIRECTORY: "folder-not-a-directory",
  INVALID_PATH: "folder-invalid",
  DENIED: "folder-denied",
};

export function repositoryAddRefusal(
  error: unknown,
  mode: RepositoryAddMode,
): ClientGitClientAdditionRefusal {
  if (!(error instanceof ApiError)) return "other";
  const table = mode === "clone" ? CLONE_REFUSALS : OPEN_REFUSALS;
  return Object.hasOwn(table, error.code) ? (table[error.code] ?? "other") : "other";
}

type RefusalMessageKey = `gitClientWindow.addRepository.refusal.${Exclude<
  ClientGitClientAdditionRefusal,
  "other"
>}`;

/** The message key of a refusal the person can act on, or undefined for "other". */
export function repositoryAddRefusalKey(
  refusal: ClientGitClientAdditionRefusal,
): RefusalMessageKey | undefined {
  return refusal === "other" ? undefined : `gitClientWindow.addRepository.refusal.${refusal}`;
}
