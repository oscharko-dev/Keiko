import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

serveStdio(() => {
  const server = new McpServer({ name: "synthetic-stdio-probe", version: "1" });
  server.registerTool(
    "small",
    {
      description: "Return an isolated protocol marker.",
      inputSchema: fromJsonSchema({ type: "object", properties: {}, additionalProperties: false }),
    },
    () => ({ content: [{ type: "text", text: "SYNTHETIC_PROBE_OK" }] }),
  );
  return server;
});
