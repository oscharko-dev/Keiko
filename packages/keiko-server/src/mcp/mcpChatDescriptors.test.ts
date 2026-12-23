import { describe, expect, it } from "vitest";
import { ATLASSIAN_ACTION_APPROVAL_TTL_MS } from "../atlassian/actionApprovalLimits.js";
import {
  MCP_EXTERNAL_CALL_MAX_MS,
  MCP_EXTERNAL_DECLARATION_QUEUE_MAX_MS,
  MCP_EXTERNAL_LIST_TIMEOUT_MS,
} from "@oscharko-dev/keiko-mcp";
import { GOVERNED_TOOL_SETTLEMENT_GRACE_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { redact } from "@oscharko-dev/keiko-security";
import { mcpChatDeclaration } from "./mcpChatDescriptors.js";

type Server = Parameters<typeof mcpChatDeclaration>[0];

function declaration(risk: "read" | "write"): ReturnType<typeof mcpChatDeclaration> {
  const server = { name: "lab", tools: { tool: risk } } as unknown as Server;
  return mcpChatDeclaration(server, {
    name: "tool",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  });
}

describe("the time an MCP Chat tool may take", () => {
  it("adds the human's decision to a write, which waits in place for it", () => {
    expect(declaration("write").descriptor.bounds.maxDurationMs).toBe(
      MCP_EXTERNAL_DECLARATION_QUEUE_MAX_MS +
        MCP_EXTERNAL_LIST_TIMEOUT_MS +
        MCP_EXTERNAL_CALL_MAX_MS +
        GOVERNED_TOOL_SETTLEMENT_GRACE_MS +
        ATLASSIAN_ACTION_APPROVAL_TTL_MS,
    );
  });
  it("keeps a read to its own work and lets the client's own ceiling answer first", () => {
    // Owner decision 2026-12-12: thirty minutes, the external client's own call ceiling (was
    // 300 s, and 60 s before that): a slow customer MCP server is not a broken one.
    // The client's bounded wait behind other calls' declaration checks (5 min) and its own
    // re-check (its 60 s listing deadline) run before the call cap starts, so the catalog's
    // deadline covers all three before its settlement grace: a second concurrent call still gets
    // its full thirty minutes of execution (Codex review 2026-12-12).
    expect(MCP_EXTERNAL_CALL_MAX_MS).toBe(1_800_000);
    expect(MCP_EXTERNAL_LIST_TIMEOUT_MS).toBe(60_000);
    expect(MCP_EXTERNAL_DECLARATION_QUEUE_MAX_MS).toBe(300_000);
    expect(declaration("read").descriptor.bounds.maxDurationMs).toBe(
      300_000 + 60_000 + 1_800_000 + GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
    );
    expect(declaration("read").descriptor.bounds.maxDurationMs).toBeGreaterThan(
      MCP_EXTERNAL_DECLARATION_QUEUE_MAX_MS +
        MCP_EXTERNAL_LIST_TIMEOUT_MS +
        MCP_EXTERNAL_CALL_MAX_MS,
    );
  });
});

// The gateway cleans the tool name of a model's answer, so a name the redactor changes can never be
// matched with the offered tool again.
describe("the name an MCP Chat tool is offered under", () => {
  it.each([
    ["npm", "getPackageVulnerabilities"],
    ["npm", "listRecentlyPublishedVersions"],
    ["github-pat", "getPullRequestComments"],
    ["github_pat", "searchRepositoriesByName"],
  ])("survives the redactor for the server %s and its tool %s", (serverName, tool) => {
    const { name } = mcpChatDeclaration({ name: serverName, tools: {} } as unknown as Server, {
      name: tool,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    });
    expect(name.startsWith(`mcp_${serverName.replace("-", "_")}_`)).toBe(true);
    expect(redact(name)).toBe(name);
  });
});
