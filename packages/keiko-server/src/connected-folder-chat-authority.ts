import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { ConnectedFolderChatToolAuthoritySubject } from "@oscharko-dev/keiko-contracts";
import type { ConnectedRepositoryChatToolAuthoritySubject } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import type { Chat, ChatConnectedScope } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { AcceptedJiraChatTurn } from "./atlassian/jiraChatAuthority.js";
import {
  createLocalChatSourceAuthority,
  type CurrentLocalChatSourceAuthority,
  type LocalChatSourceAuthorityDeps,
  type MintedLocalChatSourceAuthority,
} from "./local-chat-source-authority.js";
import { chatKnowledgeScopes } from "./requirement-inventory.js";
import { deriveChatGroundingScopeIdentity } from "./store/chat-grounding-scope-identity.js";

export type CurrentConnectedFolderChatAuthority = CurrentLocalChatSourceAuthority<
  ConnectedFolderChatToolAuthoritySubject,
  "folder.read"
>;
export type MintedConnectedFolderChatAuthority = MintedLocalChatSourceAuthority<
  ConnectedFolderChatToolAuthoritySubject,
  "folder.read"
>;

type FolderOnlyChat = Pick<
  Chat,
  | "connectedScope"
  | "connectedScopes"
  | "localKnowledgeScope"
  | "localKnowledgeScopes"
  | "gitChangeScopes"
  | "jiraPodBinding"
>;

/**
 * The one folder scope of a Chat that is connected to exactly one folder and to nothing else: no
 * Jira Pod, no Knowledge scope, no Git change. Every other composition has no folder tool.
 */
export function soleConnectedFolderScope(
  chat: FolderOnlyChat | undefined,
): ChatConnectedScope | undefined {
  if (chat === undefined || chat.jiraPodBinding !== undefined) return undefined;
  if (chatKnowledgeScopes(chat).length > 0 || (chat.gitChangeScopes ?? []).length > 0)
    return undefined;
  const scopes =
    chat.connectedScopes ?? (chat.connectedScope === undefined ? [] : [chat.connectedScope]);
  return scopes.length === 1 ? scopes[0] : undefined;
}

/**
 * Digest of the Chat's current server-issued grounding scope identity, which covers the folder root,
 * its selected paths and every other source of the Chat; undefined when the Chat has no sole folder.
 */
export function connectedFolderConfigurationDigest(chat: Chat | undefined): string | undefined {
  return chat === undefined || soleConnectedFolderScope(chat) === undefined
    ? undefined
    : sha256Hex(canonicalise({ groundingScopeIdentity: deriveChatGroundingScopeIdentity(chat) }));
}

/** Bound to the Chat's grounding scope identity: any change of it ends the authority. */
export const connectedFolderChatAuthority = createLocalChatSourceAuthority<
  ConnectedFolderChatToolAuthoritySubject,
  "folder.read"
>({
  kind: "connected-folder",
  scope: "folder.read",
  configurationDigest: connectedFolderConfigurationDigest,
  subject: (facts) => ({ kind: "connected-folder", ...facts }),
});

export const prepareAcceptedConnectedFolderChatAuthority = connectedFolderChatAuthority.prepare;

export function mintAcceptedConnectedFolderChatAuthority(
  deps: LocalChatSourceAuthorityDeps,
  turn: AcceptedJiraChatTurn,
): MintedConnectedFolderChatAuthority {
  return connectedFolderChatAuthority.mint(deps, turn);
}

/** The shared local-source checks, bound to the connected folder: the parameters are theirs. */
export const resolveCurrentConnectedFolderChatAuthority = connectedFolderChatAuthority.resolve;
export const reserveCurrentConnectedFolderChatAuthority = connectedFolderChatAuthority.reserve;

/** A file selection is read-only. Only a sole whole-folder attachment can authorize Git writes. */
export function connectedRepositoryConfigurationDigest(
  chat: Chat,
  deps: LocalChatSourceAuthorityDeps,
): string | undefined {
  const scope = soleConnectedFolderScope(chat);
  if (scope === undefined || scope.relativePaths.length > 0) return undefined;
  const root = scope.root ?? chat.projectPath;
  return deps.store.listProjects().some((project) => project.path === root)
    ? connectedFolderConfigurationDigest(chat)
    : undefined;
}

export const connectedRepositoryChatAuthority = createLocalChatSourceAuthority<
  ConnectedRepositoryChatToolAuthoritySubject,
  "folder.read"
>({
  kind: "connected-repository",
  scope: "folder.read",
  configurationDigest: connectedRepositoryConfigurationDigest,
  subject: (facts) => ({ kind: "connected-repository", ...facts }),
});
