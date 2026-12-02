import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { GitHubChatToolAuthoritySubject } from "@oscharko-dev/keiko-contracts";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { Chat } from "@oscharko-dev/keiko-contracts/bff-wire";
import { createLocalChatSourceAuthority } from "../local-chat-source-authority.js";

export function githubChatSubjectDigest(
  chat: Chat | undefined,
  pod: GitHubPodView | undefined,
): string | undefined {
  const binding = chat?.githubPodBinding;
  if (binding === undefined || pod?.id !== binding.podId || !pod.connectionCurrent)
    return undefined;
  return sha256Hex(
    canonicalise({
      bindingGeneration: binding.bindingGeneration,
      podId: pod.id,
      scopeGeneration: pod.generation,
      connection: pod.connection,
    }),
  );
}

export const githubChatAuthority = createLocalChatSourceAuthority<
  GitHubChatToolAuthoritySubject,
  "source-control.read"
>({
  kind: "github-pod",
  scope: "source-control.read",
  configurationDigest: (chat, deps, actor) => {
    const id = chat.githubPodBinding?.podId;
    if (id === undefined) return undefined;
    try {
      return githubChatSubjectDigest(chat, deps.githubPods?.get(actor, id));
    } catch {
      // A damaged Pod store cannot redeem the previously granted authority.
      return undefined;
    }
  },
  subject: (facts) => ({ kind: "github-pod", ...facts }),
});
