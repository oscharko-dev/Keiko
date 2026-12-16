import { isChatJiraPodId } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  isCodingWorkbenchMode,
  type CodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { isMcpServerName, MCP_SERVER_MAX } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  invalidRequest,
  jiraPodRefusal,
  type UiStoreError,
  type UpdateChatOptions,
  type UpdateChatPatch,
  type Chat,
} from "../store/index.js";
import { findOwnedJiraPod, isReadyJiraPod, type JiraPodAccessDeps } from "./jiraPodAccess.js";
import { logChatScopeUpdate } from "../chat-scope-update-log.js";

function requestedPod(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (!isChatJiraPodId(value)) throw invalidRequest("The Jira Pod identifier is invalid.");
  return value;
}

function requestedMode(value: unknown): CodingWorkbenchMode | undefined {
  if (value === undefined) return undefined;
  if (!isCodingWorkbenchMode(value)) throw invalidRequest("The chat tool mode is invalid.");
  return value;
}

function requestedAdministration(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean")
    throw invalidRequest("The Jira administration selection is invalid.");
  return value;
}

function requestedMcpServers(value: unknown): readonly string[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (
    !Array.isArray(value) ||
    value.length > MCP_SERVER_MAX ||
    !value.every(isMcpServerName) ||
    new Set(value).size !== value.length
  )
    throw invalidRequest("The MCP server selection is invalid.");
  return value;
}
function hasChatPatchSelection(
  podId: string | null | undefined,
  mode: CodingWorkbenchMode | undefined,
  mcpServers: readonly string[] | null | undefined,
  administration: boolean | undefined,
): boolean {
  return (
    podId !== undefined ||
    mode !== undefined ||
    mcpServers !== undefined ||
    administration !== undefined
  );
}

function parseJiraChatPatchFields(
  body: Record<string, unknown>,
  expectedIdentity: string | undefined,
): Partial<UpdateChatPatch> {
  if (Object.hasOwn(body, "jiraPodBinding") || Object.hasOwn(body, "jiraBindingGeneration"))
    throw invalidRequest("Jira binding generations are server-owned.");
  const podId = requestedPod(body.jiraPodId);
  const mode = requestedMode(body.toolMode);
  const mcpServers = requestedMcpServers(body.mcpServers);
  const jiraAdministrationEnabled = requestedAdministration(body.jiraAdministrationEnabled);
  if (!hasChatPatchSelection(podId, mode, mcpServers, jiraAdministrationEnabled)) return {};
  if (expectedIdentity === undefined)
    throw invalidRequest("A current chat scope identity is required.");
  return {
    ...(podId === undefined ? {} : { jiraPodId: podId }),
    ...(mode === undefined ? {} : { toolMode: mode }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(jiraAdministrationEnabled === undefined ? {} : { jiraAdministrationEnabled }),
  };
}

export function jiraChatPatchFields(
  body: Record<string, unknown>,
  expectedIdentity: string | undefined,
  onDenied: () => void,
): Partial<UpdateChatPatch> {
  try {
    return parseJiraChatPatchFields(body, expectedIdentity);
  } catch (error) {
    onDenied();
    throw error;
  }
}

/**
 * Refuses an unready Pod with a closed code the Chat words in the person's language and that names
 * the remedy where the person can act on it; the English message is only the fallback.
 */
function unavailablePodRefusal(credential: ReturnType<typeof findOwnedJiraPod>): UiStoreError {
  switch (credential?.livePod.verificationStatus) {
    case "unsupported-version":
      return jiraPodRefusal(
        "JIRA_POD_UNSUPPORTED_VERSION",
        "This Jira Pod's release is not supported. Keiko requires Jira Data Center 10.3.0 or later: upgrade Jira or select another Pod.",
      );
    case "auth-failed":
      return jiraPodRefusal(
        "JIRA_AUTHENTICATION_FAILED",
        "Jira rejected this Pod's token. It may have expired or been revoked: replace the token in the Knowledge Pods hub and verify the connection.",
      );
    default:
      return jiraPodRefusal(
        credential === undefined ? "JIRA_POD_UNAVAILABLE" : "JIRA_POD_VERIFICATION_REQUIRED",
        "The Jira Pod is unavailable or requires verification.",
      );
  }
}

export function jiraChatUpdateOptions(
  deps: JiraPodAccessDeps,
  patch: UpdateChatPatch,
  chat: Chat,
  correlationId: string | undefined,
): Pick<UpdateChatOptions, "verifiedJiraPod"> {
  const podId =
    patch.jiraPodId ??
    (patch.jiraAdministrationEnabled === true ? chat.jiraPodBinding?.podId : undefined);
  if (podId === undefined) {
    if (patch.jiraAdministrationEnabled === true) {
      logChatScopeUpdate("denied", chat, chat, patch, correlationId);
      throw jiraPodRefusal(
        "JIRA_POD_UNAVAILABLE",
        "Select a ready Jira Pod before enabling administration.",
      );
    }
    return {};
  }
  const credential = findOwnedJiraPod(deps, podId);
  if (credential === undefined || !isReadyJiraPod(credential)) {
    logChatScopeUpdate("denied", chat, chat, patch, correlationId);
    throw unavailablePodRefusal(credential);
  }
  return {
    verifiedJiraPod: { podId, authenticationGeneration: credential.generation },
  };
}
