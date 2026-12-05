import type {
  Chat,
  ChatMessage,
  ConversationMemoryCaptureSurfaceWire,
  GroundedAnswer,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryProvenance } from "@oscharko-dev/keiko-contracts/memory";

import type { UiStore } from "./store/index.js";
import type { ConversationMemoryRuntimeContext } from "./memory-conversation-context.js";

type SourceSurface = NonNullable<MemoryProvenance["sourceSurface"]>;

function scopeCount(scopes: readonly unknown[] | undefined, legacyScope: unknown): number {
  return scopes?.length ?? Number(legacyScope !== undefined);
}

// Snapshot the binding at admission. A later pass must read the source turn, since a Chat can be rebound.
export function boundChatMemorySurface(chat: Chat): SourceSurface {
  const folders = scopeCount(chat.connectedScopes, chat.connectedScope);
  const pods = scopeCount(chat.localKnowledgeScopes, chat.localKnowledgeScope);
  if (pods > 1 || (folders > 0 && pods > 0)) return "hybrid";
  if (folders > 0) return "connected-folder";
  if (pods > 0) return "knowledge-pod";
  return chat.gitChangeScopes?.at(-1) === undefined ? "plain" : "git-description";
}

interface CaptureRequest {
  readonly memory?:
    { readonly surface?: ConversationMemoryCaptureSurfaceWire | undefined } | undefined;
  readonly attachments?: readonly unknown[];
  readonly documentContext?: readonly unknown[];
  readonly groundingKind?: GroundedAnswer["groundingKind"] | undefined;
}

export function requestMemorySurface(
  request: CaptureRequest,
  bound?: SourceSurface,
): SourceSurface {
  if (request.memory?.surface === "voice") return "voice";
  if ((request.attachments?.length ?? 0) > 0 || (request.documentContext?.length ?? 0) > 0)
    return "attachment";
  return groundedMemorySurface(request.groundingKind) ?? bound ?? "plain";
}

function groundedMemorySurface(
  grounding: GroundedAnswer["groundingKind"] | undefined,
): SourceSurface | undefined {
  if (grounding === "connected-context") return "connected-folder";
  if (grounding === "local-knowledge") return "knowledge-pod";
  return grounding;
}

function messageSurface(message: ChatMessage | undefined): SourceSurface | undefined {
  if ((message?.documentContext?.length ?? 0) > 0) return "attachment";
  if ((message?.toolTranscript?.exchanges.length ?? 0) > 0) return "tool";
  return undefined;
}

export function contextWithMessageSurface(
  context: ConversationMemoryRuntimeContext,
  store: UiStore,
  userMessageId: string | undefined,
): ConversationMemoryRuntimeContext {
  if (userMessageId === undefined) return context;
  const surface = messageSurface(store.findMessageById(userMessageId));
  return surface === undefined ? context : { ...context, sourceSurface: surface };
}

export function storedMemorySurface(
  store: UiStore,
  surface: ConversationMemoryCaptureSurfaceWire,
  turn: { readonly user: { readonly id: string }; readonly correlationId: string },
): SourceSurface | undefined {
  if (surface === "voice") return "voice";
  const user = messageSurface(store.findMessageById(turn.user.id));
  if (user !== undefined) return user;
  // An older desktop mark can also be an image or a Git comparison. Its type is unknown.
  return groundedMemorySurface(
    store.findMessageById(turn.correlationId)?.groundedAnswer?.groundingKind,
  );
}
