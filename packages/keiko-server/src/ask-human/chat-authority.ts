import {
  ASK_HUMAN_PRODUCT_ENABLED,
  ASK_HUMAN_TOOL_NAME,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanChatToolAuthoritySubject } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { createLocalChatSourceAuthority } from "../local-chat-source-authority.js";
import type { LocalChatSourceOwner } from "../local-chat-source-consumer.js";

const CONFIGURATION = sha256Hex("ask-human-chat-v1");
const ASK_HUMAN_CHAT_AUTHORITY = createLocalChatSourceAuthority<
  AskHumanChatToolAuthoritySubject,
  "human-information.request"
>({
  kind: "ask-human",
  scope: "human-information.request",
  configurationDigest: () => (ASK_HUMAN_PRODUCT_ENABLED ? CONFIGURATION : undefined),
  subject: (facts) => ({ kind: "ask-human", ...facts }),
});

export const mintAskHumanChatAuthority = ASK_HUMAN_CHAT_AUTHORITY.mint;

export const ASK_HUMAN_CHAT_OWNER: LocalChatSourceOwner = {
  tools: new Set<string>([ASK_HUMAN_TOOL_NAME]),
  resolve: ASK_HUMAN_CHAT_AUTHORITY.resolve,
  reserve: ASK_HUMAN_CHAT_AUTHORITY.reserve,
};
