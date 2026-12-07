import { ApiError } from "@/lib/api";
import {
  GIT_CLIENT_CLONE_REFUSAL_BY_CODE,
  GIT_CLIENT_OPEN_REFUSAL_BY_CODE,
  type ClientGitClientAdditionRefusal,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

/** What the Add-repository flow does: clone an address into a folder, or open a local folder. */
export type RepositoryAddMode = "clone" | "open";

export function repositoryAddRefusal(
  error: unknown,
  mode: RepositoryAddMode,
): ClientGitClientAdditionRefusal {
  if (!(error instanceof ApiError)) return "other";
  // Each server refusal code maps to the closed class the person reads and the log records; a code
  // outside the contract's tables is "other", and the dialog keeps the server's own sentence for it.
  const table =
    mode === "clone" ? GIT_CLIENT_CLONE_REFUSAL_BY_CODE : GIT_CLIENT_OPEN_REFUSAL_BY_CODE;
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
