import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { ConnectorStdioTransport } from "./connector-stdio-transport.js";

it("drops refused outbound requests and notifications and preserves client response IDs", async () => {
  const marker = "synthetic-credential-marker";
  const wire: string[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding("utf8").on("data", (chunk: string) => {
    wire.push(chunk);
  });
  const transport = new ConnectorStdioTransport(
    (text) => {
      if (text.includes(marker)) throw new Error("Synthetic credential refusal");
    },
    { input, output },
  );
  transport.onerror = vi.fn();
  try {
    await transport.start();
    await expect(
      transport.send({
        jsonrpc: "2.0",
        id: 7,
        method: "elicitation/create",
        params: { message: marker },
      }),
    ).rejects.toThrow();
    await transport.send({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { data: marker },
    });
    expect(wire).toEqual([]);
    await transport.send({ jsonrpc: "2.0", id: 7, result: { synthetic: marker } });
    await transport.send({ jsonrpc: "2.0", id: 8, result: {} });
    expect(wire.map((frame) => JSON.parse(frame) as unknown)).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        error: {
          code: -32603,
          message: "The connector refused private protocol content.",
        },
      },
      { jsonrpc: "2.0", id: 8, result: {} },
    ]);
    expect(transport.onerror).toHaveBeenCalledTimes(3);
  } finally {
    await transport.close();
    input.destroy();
    output.destroy();
  }
});
