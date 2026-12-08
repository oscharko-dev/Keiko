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
  // Each server refusal code maps to the closed class the log records; a code outside the
  // contract's tables is "other". The person reads `repositoryAddFailureKey`'s localized sentence,
  // never the server's own message.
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

type CodeMessageKey =
  | `gitClientWindow.addRepository.code.${
      | "authFailed"
      | "needsPod"
      | "connectionUnavailable"
      | "registrationFailed"
      | "timeout"
      | "unsafeRepository"
      | "cancelled"
      | "badRequest"
      | "tooLarge"
      | "alreadyAdded"
      | "identityChanged"
      | "generic"}`
  | RefusalMessageKey;

// A server code the contract's closed classes do not (or not precisely) name still gets its own
// localized sentence here: the person never reads a raw code or the server's English message. The
// recorded class stays the contract's; only the sentence is finer.
const CODE_MESSAGE_KEYS: Readonly<Record<string, CodeMessageKey>> = {
  GIT_CLONE_AUTH_FAILED: "gitClientWindow.addRepository.code.authFailed",
  GIT_CLONE_PRIVATE_NEEDS_POD: "gitClientWindow.addRepository.code.needsPod",
  GIT_CLONE_CONNECTION_UNAVAILABLE: "gitClientWindow.addRepository.code.connectionUnavailable",
  GIT_CLONE_REGISTRATION_FAILED: "gitClientWindow.addRepository.code.registrationFailed",
  GIT_CLONE_TIMEOUT: "gitClientWindow.addRepository.code.timeout",
  GIT_CLONE_UNSAFE_REPOSITORY: "gitClientWindow.addRepository.code.unsafeRepository",
  GIT_CLONE_CANCELLED: "gitClientWindow.addRepository.code.cancelled",
  BAD_REQUEST: "gitClientWindow.addRepository.code.badRequest",
  PAYLOAD_TOO_LARGE: "gitClientWindow.addRepository.code.tooLarge",
  PROJECT_EXISTS: "gitClientWindow.addRepository.code.alreadyAdded",
  PROJECT_IDENTITY_CHANGED: "gitClientWindow.addRepository.code.identityChanged",
  INVALID_PATH: "gitClientWindow.addRepository.refusal.folder-invalid",
  PATH_NOT_FOUND: "gitClientWindow.addRepository.refusal.folder-not-found",
  PATH_NOT_DIRECTORY: "gitClientWindow.addRepository.refusal.folder-not-a-directory",
};

/**
 * The sentence for a failed addition: the code's own sentence, else its closed class's, else a
 * generic one. Never the server's message or a raw code.
 */
export function repositoryAddFailureKey(error: unknown, mode: RepositoryAddMode): CodeMessageKey {
  if (error instanceof ApiError && Object.hasOwn(CODE_MESSAGE_KEYS, error.code)) {
    const key = CODE_MESSAGE_KEYS[error.code];
    if (key !== undefined) return key;
  }
  return (
    repositoryAddRefusalKey(repositoryAddRefusal(error, mode)) ??
    "gitClientWindow.addRepository.code.generic"
  );
}
