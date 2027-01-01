import type { Chat, ChatMessage, ModelCapability, ProjectWithAvailability } from "@/lib/types";

export function model(patch: Partial<ModelCapability> = {}): ModelCapability {
  return {
    id: "chat-a",
    kind: "chat",
    conversationReady: true,
    contextWindow: 16_000,
    maxOutputTokens: 2_000,
    toolCalling: false,
    structuredOutput: false,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "test",
    preferredUseCases: [],
    knownLimitations: [],
    ...patch,
  };
}

export function project(
  path = "/repo",
  patch: Partial<ProjectWithAvailability> = {},
): ProjectWithAvailability {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 2,
    available: true,
    ...patch,
  };
}

export function chat(patch: Partial<Chat> = {}): Chat {
  return {
    id: "chat-1",
    projectPath: "/repo",
    title: "Release chat",
    selectedModel: "chat-a",
    createdAt: 1,
    updatedAt: 1,
    connectedScopes: [],
    localKnowledgeScopes: [],
    groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
    ...patch,
  } as Chat;
}

export function message(patch: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "msg-1",
    chatId: "chat-1",
    role: "user",
    content: "Check grounding sources.",
    createdAt: 1,
    ...patch,
  } as ChatMessage;
}
