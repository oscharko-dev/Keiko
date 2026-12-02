import type {
  Chat,
  ChatGitHubPodBinding,
  UpdateChatPatch,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { isGitHubPodId } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { invalidRequest } from "./errors.js";
import type { UpdateChatOptions } from "./types.js";

export interface GitHubChatBindingState {
  readonly generation: number;
  readonly binding?: ChatGitHubPodBinding | undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validBinding(value: unknown, generation: number): value is ChatGitHubPodBinding {
  return (
    record(value) &&
    Object.keys(value).length === 3 &&
    isGitHubPodId(value.podId) &&
    value.bindingGeneration === generation &&
    typeof value.connectedAtMs === "number" &&
    Number.isSafeInteger(value.connectedAtMs) &&
    value.connectedAtMs >= 0
  );
}

export function validGitHubChatBindingState(value: unknown): value is GitHubChatBindingState {
  if (!record(value) || typeof value.generation !== "number") return false;
  return (
    Object.keys(value).every((key) => key === "generation" || key === "binding") &&
    Number.isSafeInteger(value.generation) &&
    value.generation > 0 &&
    (value.binding === undefined || validBinding(value.binding, value.generation))
  );
}

export function decodeGitHubChatState(json: string | null): GitHubChatBindingState | undefined {
  if (json === null) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new TypeError("Stored GitHub Chat binding is invalid.");
  }
  if (!validGitHubChatBindingState(value))
    throw new TypeError("Stored GitHub Chat binding is invalid.");
  return value;
}

export function githubChatFields(
  state: GitHubChatBindingState | undefined,
): Pick<Chat, "githubPodBinding" | "githubBindingGeneration"> {
  if (state === undefined) return {};
  return { githubPodBinding: state.binding, githubBindingGeneration: state.generation };
}

export function githubChatState(chat: Chat): GitHubChatBindingState | undefined {
  const generation = chat.githubBindingGeneration ?? 0;
  if (generation === 0) return undefined;
  return {
    generation,
    ...(chat.githubPodBinding === undefined ? {} : { binding: chat.githubPodBinding }),
  };
}

function requireVerifiedTarget(
  requested: string | null,
  options: UpdateChatOptions | undefined,
): void {
  if (
    requested !== null &&
    (!isGitHubPodId(requested) || options?.verifiedGitHubPodId !== requested)
  )
    throw invalidRequest("A current verified GitHub Pod is required.");
}
function nextBindingGeneration(previous: GitHubChatBindingState | undefined): number {
  const generation = (previous?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation))
    throw invalidRequest("Chat GitHub binding generation is exhausted.");
  return generation;
}

export function nextGitHubChatState(
  chat: Chat,
  patch: UpdateChatPatch,
  options: UpdateChatOptions | undefined,
  now: number,
): GitHubChatBindingState | undefined {
  const requested = patch.githubPodId;
  const previous = githubChatState(chat);
  if (requested === undefined) return previous;
  requireVerifiedTarget(requested, options);
  if ((previous?.binding?.podId ?? null) === requested) return previous;
  const generation = nextBindingGeneration(previous);
  return {
    generation,
    ...(requested === null
      ? {}
      : { binding: { podId: requested, bindingGeneration: generation, connectedAtMs: now } }),
  };
}

export function invalidatedGitHubChatState(
  existing: Chat,
  podId: string,
): GitHubChatBindingState | undefined {
  if (existing.githubPodBinding?.podId !== podId) return undefined;
  return { generation: nextBindingGeneration(githubChatState(existing)) };
}
