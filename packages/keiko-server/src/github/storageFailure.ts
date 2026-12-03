import { GitHubConnectionStorageError } from "@oscharko-dev/keiko-connectors";
import { GitHubPodStorageError } from "./podStore.js";

/**
 * A Pod request can reach the connection store (the last Pod retires its token) and a connection
 * request the Pod store (a connection in use is kept). Either route therefore classifies both
 * stores: an identified storage failure is unavailable storage with its own diagnostic, never an
 * unexplained internal error.
 */
export function gitHubStorageFailure(
  error: unknown,
): { readonly operation: string; readonly store: "pod" | "connection" } | undefined {
  if (error instanceof GitHubPodStorageError)
    return { operation: `github.pod.store-${error.phase}`, store: "pod" };
  if (error instanceof GitHubConnectionStorageError)
    return { operation: `github.connection.store-${error.phase}`, store: "connection" };
  return undefined;
}
