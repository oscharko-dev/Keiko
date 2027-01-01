import type { CodingSafeActivityTool } from "@oscharko-dev/keiko-contracts";
import { codingSafeActivityStateFailureOrigin } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { JIRA_MANAGED_READ_TOOLS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";

const JIRA_READ_ACTIONS: ReadonlySet<string> = new Set(
  JIRA_MANAGED_READ_TOOLS.filter((name) => !name.startsWith("jira.draft")).map((name) =>
    mcpToolAction("jira", name),
  ),
);

/** Both presentations use the closed connector result. Jira's own words never choose the remedy. */
export function unverifiedJiraRead(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "outcome" in value &&
    value.outcome === "failed" &&
    "reason" in value &&
    value.reason === "auth-unverified"
  );
}

// The server projects policy action names for direct calls and Code Mode. A
// list of several distinct actions cannot attribute the refusal to one read.
function namedJiraRead(tool: CodingSafeActivityTool): boolean {
  const name = tool.presentation?.mcpTool;
  if (name === undefined || name.truncated || !JIRA_READ_ACTIONS.has(name.text)) return false;
  return (
    tool.tool === name.text ||
    (tool.tool === "execute" && tool.presentation?.programKind === "tool")
  );
}

// Native MCP errors carry the result as one JSON line, then the runtime's stack.
// Never classify a sentence in a provider message or a nested result.
export function jiraSignInCheck(tool: CodingSafeActivityTool): boolean {
  if (tool.state !== "failed" || !namedJiraRead(tool)) return false;
  const origin =
    tool.presentation?.failureOrigin ??
    codingSafeActivityStateFailureOrigin(tool.state, tool.presentation?.exitCode);
  if (origin !== "tool-error") return false;
  const error = tool.presentation?.errorText;
  if (error === undefined || error.truncated) return false;
  return isUnverifiedReadError(error.text);
}

function isUnverifiedReadError(text: string): boolean {
  const line = text.split("\n", 1)[0] ?? "";
  try {
    const data: unknown = JSON.parse(line.replace(/^Error: /u, ""));
    return unverifiedJiraRead(data);
  } catch (error) {
    // Text that is not JSON is an ordinary tool error and keeps the ordinary diagnostics.
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
}
