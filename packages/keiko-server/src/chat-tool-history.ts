import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { JIRA_CATALOG_DISCOVERY_TOOLS } from "@oscharko-dev/keiko-connectors/jira-discovery";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { JIRA_MANAGED_READ_TOOLS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  CONNECTED_FOLDER_FILES_TOOL,
  CONNECTED_FOLDER_GIT_READ_TOOL,
} from "./connectedFolderToolName.js";
import {
  KNOWLEDGE_DOCUMENTS_TOOL,
  KNOWLEDGE_REQUIREMENTS_TOOL,
  KNOWLEDGE_REVIEW_TOOL,
} from "./requirementsToolName.js";

const READ_ONLY_CHAT_TOOLS: ReadonlySet<string> = new Set(
  [
    ...JIRA_MANAGED_READ_TOOLS.filter((name) => !name.startsWith("jira.draft")),
    ...JIRA_CATALOG_DISCOVERY_TOOLS,
    CONNECTED_FOLDER_FILES_TOOL,
    CONNECTED_FOLDER_GIT_READ_TOOL,
    KNOWLEDGE_DOCUMENTS_TOOL,
    KNOWLEDGE_REQUIREMENTS_TOOL,
    KNOWLEDGE_REVIEW_TOOL,
    "github.describe",
    "github.discover",
    "github.pull-request",
    "github.pull-requests",
    "github.read",
    "github.review-queue",
  ].map(foldToolOperationName),
);

export function isReadOnlyChatTool(name: string): boolean {
  return READ_ONLY_CHAT_TOOLS.has(foldToolOperationName(name));
}

function priorSourceRead(name: string): boolean {
  // Draft batch composition consults a Pod. Its local result includes document titles.
  return isReadOnlyChatTool(name) || foldToolOperationName(name) === "jira_draft_batch";
}

function externalRead(exchange: ChatToolExchange, ref: string | undefined): boolean {
  if (exchange.mutationOutcome !== undefined || exchange.approval?.kind === "mcp-chat-write")
    return false;
  return exchange.call.name.startsWith("mcp_") || ref?.startsWith("keiko.mcp.") === true;
}

/** A stored source read has no proof of the current attachment or grant. Its arguments can
 * carry excerpts too. Keep the durable conversation and write receipts, and fetch fresh reads
 * through the new turn's authorized tools. The live continuation owns its own observations. */
function historicalRead(exchange: ChatToolExchange): boolean {
  if (!hasReadPayload(exchange)) return false;
  const ref = exchange.result?.toolRef?.canonicalId;
  return (
    priorSourceRead(exchange.call.name) ||
    priorSourceRead(ref?.replace(/^keiko\./u, "") ?? "") ||
    externalRead(exchange, ref)
  );
}

// Preserve an empty refusal or missing observation. Even an interrupted or denied call can
// quote earlier observations in its arguments.
function hasReadPayload(exchange: ChatToolExchange): boolean {
  if (exchange.result?.status === "completed") return true;
  return exchange.result?.data != null || Object.keys(exchange.call.arguments).length > 0;
}

export function priorTurnExchanges(
  exchanges: readonly ChatToolExchange[] = [],
): readonly ChatToolExchange[] {
  return exchanges.filter((exchange) => !historicalRead(exchange));
}
