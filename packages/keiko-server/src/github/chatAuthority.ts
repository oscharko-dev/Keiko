import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { GitHubChatToolAuthoritySubject } from "@oscharko-dev/keiko-contracts";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { Chat } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  defaultServerDiagnosticSink,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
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

export function recordGitHubChatSourceError(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
  stage: "prepare" | "authority" | "write",
  error: unknown,
): void {
  emitServerDiagnostic(
    diagnostics ?? defaultServerDiagnosticSink,
    serverDiagnosticFromError({
      correlationId,
      operation: `github.chat.${stage}`,
      source: "github-chat-turn",
      error,
      redact: () => "server-operation-failed",
    }),
  );
}

type GitHubAuthority = ReturnType<
  typeof createLocalChatSourceAuthority<GitHubChatToolAuthoritySubject, "source-control.read">
>;

/** A turn can check authority several times; report its first storage failure at that turn's id. */
export function createGitHubChatAuthority(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
): GitHubAuthority {
  let reported = false;
  return createLocalChatSourceAuthority<GitHubChatToolAuthoritySubject, "source-control.read">({
    kind: "github-pod",
    scope: "source-control.read",
    configurationDigest: (chat, deps, actor) => {
      const id = chat.githubPodBinding?.podId;
      if (id === undefined) return undefined;
      try {
        return githubChatSubjectDigest(chat, deps.githubPods?.get(actor, id));
      } catch (error) {
        if (!reported) {
          reported = true;
          recordGitHubChatSourceError(diagnostics, correlationId, "authority", error);
        }
        return undefined;
      }
    },
    subject: (facts) => ({ kind: "github-pod", ...facts }),
  });
}
