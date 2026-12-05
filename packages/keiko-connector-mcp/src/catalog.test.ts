import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { jiraDraftStageDeclaration } from "@oscharko-dev/keiko-connectors/jira-provider";
import { MANAGED_MCP_PROTOCOL_VERSION } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { serveConnectorStdio, type ManagedMcpToolResult } from "@oscharko-dev/keiko-mcp";
import { standaloneCatalog } from "./catalog.js";

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve = (_value: T): void => {
    throw new Error("Missing deferred resolver");
  };
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it("lets deferred Jira draft staging use the discovered operation's deadline over stdio", async () => {
  const entered = deferred<AbortSignal>();
  const staged = deferred<ManagedMcpToolResult>();
  const stage = jiraDraftStageDeclaration();
  const provider = standaloneCatalog(
    {
      id: "jira",
      tools: () => [
        {
          ...stage,
          execute: (_args, { signal }): Promise<ManagedMcpToolResult> => {
            entered.resolve(signal);
            return staged.promise;
          },
        },
      ],
    },
    [],
    false,
  );
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const responses = lines[Symbol.asyncIterator]();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((duration) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, duration);
    return controller.signal;
  });
  const server = serveConnectorStdio({
    server: { name: "jira-fixture", version: "1" },
    instructions: "Stage a synthetic Jira draft.",
    writesEnabled: false,
    provider,
    log: { write: vi.fn() },
    onProtocolError: vi.fn(),
    streams: { input, output },
  });
  try {
    input.write(`${JSON.stringify(stageRequest(stage.descriptor))}\n`);
    const signal = await entered.promise;
    await vi.advanceTimersByTimeAsync(120_001);
    expect(signal.aborted).toBe(false);
    staged.resolve({ data: { outcome: "succeeded", itemCount: 1 } });
    const frame = await responses.next();
    expect(JSON.parse(frame.value ?? "") as unknown).toMatchObject({
      result: { isError: false, structuredContent: { outcome: "succeeded", itemCount: 1 } },
    });
  } finally {
    await server.close();
    lines.close();
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

function stageRequest(
  descriptor: ReturnType<typeof jiraDraftStageDeclaration>["descriptor"],
): object {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "connector_execute_read",
      arguments: {
        operation: descriptor.toolRef.canonicalId,
        contractDigest: descriptor.descriptorDigest,
        arguments: {
          items: [
            { ref: "SYN-1", projectId: "10000", issueTypeId: "3", fields: { summary: "Draft" } },
          ],
        },
      },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MANAGED_MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "synthetic-client", version: "1" },
      },
    },
  };
}
