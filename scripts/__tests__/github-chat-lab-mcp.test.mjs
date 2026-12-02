import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  GITHUB_LAB_MCP_REVISIONS,
  runGitHubLabMcpProbe,
} from "../testing/github-chat-lab/mcp-client.mjs";

const server = fileURLToPath(
  new URL(
    "../../packages/keiko-mcp/src/__tests__/protocol-probe-server.fixture.ts",
    import.meta.url,
  ),
);

describe("GitHub lab stdio qualification client", () => {
  it.each(GITHUB_LAB_MCP_REVISIONS)(
    "discovers, lists and calls a real stdio server on %s",
    async (revision) => {
      const receipt = await runGitHubLabMcpProbe({
        command: process.execPath,
        args: [server],
        revision,
        tool: "small",
        arguments: {},
      });
      expect(receipt).toMatchObject({
        revision,
        toolCount: 1,
        result: { content: [{ type: "text", text: "SYNTHETIC_PROBE_OK" }] },
      });
    },
  );

  it("refuses an unavailable operation without calling another tool", async () => {
    await expect(
      runGitHubLabMcpProbe({
        command: process.execPath,
        args: [server],
        revision: GITHUB_LAB_MCP_REVISIONS[0],
        tool: "not-listed",
        arguments: {},
      }),
    ).rejects.toMatchObject({ code: "tool-not-listed" });
  });
});
