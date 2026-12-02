import { isGitHubPodId } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { IncomingMessage } from "node:http";
import type { Chat, UpdateChatPatch } from "@oscharko-dev/keiko-contracts/bff-wire";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { correlationIdOrUnknown } from "../correlation.js";
import {
  defaultServerDiagnosticSink,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "../diagnostics-log.js";
import type { UiHandlerDeps } from "../deps.js";
import { invalidRequest, type UpdateChatOptions } from "../store/index.js";
import { recordGitHubPodBinding, type GitHubPodFailure } from "./podActivity.js";

type BindingDeps = Pick<
  UiHandlerDeps,
  "codingAppSessionChannel" | "serverPrincipal" | "githubPods" | "githubConnections" | "diagnostics"
>;

export function githubChatPatchFields(
  body: Readonly<Record<string, unknown>>,
  expectedIdentity: string | undefined,
): Pick<UpdateChatPatch, "githubPodId"> {
  if (Object.hasOwn(body, "githubBindingGeneration") || Object.hasOwn(body, "githubPodBinding"))
    throw invalidRequest("GitHub binding generations are server-owned.");
  const value = body.githubPodId;
  if (value === undefined) return {};
  if (expectedIdentity === undefined)
    throw invalidRequest("A current chat scope identity is required.");
  if (value !== null && !isGitHubPodId(value))
    throw invalidRequest("The GitHub Pod identifier is invalid.");
  return { githubPodId: value };
}

function logBinding(
  deps: BindingDeps,
  correlationId: string | undefined,
  podId: string | null,
  outcome: "completed" | "refused",
  reason?: GitHubPodFailure,
): void {
  const sink = deps.githubConnections?.activityLog;
  if (sink !== undefined)
    recordGitHubPodBinding(
      sink,
      correlationIdOrUnknown(correlationId),
      podId === null ? "unbind" : "bind",
      outcome,
      reason,
    );
}

export function githubChatUpdateOptions(
  deps: BindingDeps,
  req: IncomingMessage,
  patch: UpdateChatPatch,
  correlationId: string | undefined,
): Pick<UpdateChatOptions, "verifiedGitHubPodId"> {
  const { githubPodId } = patch;
  if (githubPodId === undefined) return {};
  if (resolveAppSessionReadAuthority(deps, req) === undefined) {
    logBinding(deps, correlationId, githubPodId, "refused", "authorization-changed");
    throw invalidRequest("An active app session is required to change the GitHub Pod.");
  }
  if (githubPodId === null) return {};
  const owner = localConnectorPodOwnerDigest(deps);
  try {
    if (owner !== undefined && deps.githubPods?.get(owner, githubPodId)?.connectionCurrent === true)
      return { verifiedGitHubPodId: githubPodId };
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics ?? defaultServerDiagnosticSink,
      serverDiagnosticFromError({
        correlationId: correlationIdOrUnknown(correlationId),
        operation: "github.chat.binding",
        source: "github-chat-binding",
        error,
        redact: () => "server-operation-failed",
      }),
    );
  }
  logBinding(deps, correlationId, githubPodId, "refused", "pod-unavailable");
  throw invalidRequest("The GitHub Pod or its verified connection is unavailable.");
}

export function recordChangedGitHubChatBinding(
  deps: BindingDeps,
  previous: Chat,
  current: Chat,
  correlationId: string | undefined,
): void {
  if (previous.githubBindingGeneration === current.githubBindingGeneration) return;
  logBinding(deps, correlationId, current.githubPodBinding?.podId ?? null, "completed");
}
