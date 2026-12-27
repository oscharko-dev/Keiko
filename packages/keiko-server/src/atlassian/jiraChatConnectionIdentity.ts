import { connectionFingerprint } from "@oscharko-dev/keiko-connectors";
import { currentJiraChatCredential, type JiraChatAuthorityDeps } from "./jiraChatAuthority.js";
import type { JiraLivePodCredential } from "./jiraPodAccess.js";

/**
 * The identity of the credential a tool runs on: the connection and the token's generation, never
 * the credential itself. A running report is bound to it.
 */
export function jiraConnectionIdentity(
  credential: Pick<JiraLivePodCredential, "authRef" | "generation">,
): string {
  return `${credential.authRef}:${String(credential.generation)}`;
}

/**
 * The fingerprint a draft is stored under and must be resolved under: the instance and the
 * connection, not the token's generation, so a renewed token keeps the draft. A write of it still
 * needs an approval bound to the current generation.
 */
export function jiraChatConnectionFingerprint(
  credential: Pick<JiraLivePodCredential, "baseUrl" | "authRef">,
): string {
  return connectionFingerprint({ baseUrl: credential.baseUrl, identity: credential.authRef });
}

/** The Chat's connection now, by its Pod binding; undefined when it has no ready Jira Pod. */
export function currentJiraChatConnectionFingerprint(
  deps: JiraChatAuthorityDeps,
  chatId: string,
): string | undefined {
  const credential = currentJiraChatCredential(deps, chatId);
  return credential === undefined ? undefined : jiraChatConnectionFingerprint(credential);
}
