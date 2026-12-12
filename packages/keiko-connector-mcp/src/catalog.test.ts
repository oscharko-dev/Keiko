import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { jiraDraftStageDeclaration } from "@oscharko-dev/keiko-connectors/jira-provider";
import { MANAGED_MCP_PROTOCOL_VERSION } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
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

it("advertises the real delegated deadline to the stdio shutdown drain", () => {
  const stage = jiraDraftStageDeclaration();
  const provider = standaloneCatalog(
    {
      id: "jira",
      tools: () => [{ ...stage, execute: vi.fn() }],
    },
    [],
    false,
  );
  expect(provider.tools().find(({ name }) => name === "connector_execute_read")).toMatchObject({
    delegatedDurationMs: stage.descriptor.bounds.maxDurationMs,
  });
});

it.each([false, true])(
  "preserves Jira's staging deadline and argument budget (at cap: %s)",
  async (atCap) => {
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
    const write = vi.fn();
    const server = serveConnectorStdio({
      server: { name: "jira-fixture", version: "1" },
      instructions: "Stage a synthetic Jira draft.",
      writesEnabled: false,
      provider,
      log: { write },
      onProtocolError: vi.fn(),
      streams: { input, output },
    });
    try {
      input.write(`${JSON.stringify(stageRequest(stage.descriptor, atCap))}\n`);
      const response = responses.next();
      const signal = await Promise.race([entered.promise, response]);
      expect(signal).toBeInstanceOf(AbortSignal);
      if (!(signal instanceof AbortSignal))
        throw new Error("The executor did not reach the handler");
      await vi.advanceTimersByTimeAsync(120_001);
      expect(signal.aborted).toBe(false);
      staged.resolve({ data: { outcome: "succeeded", itemCount: 1 } });
      const frame = await response;
      expect(JSON.parse(frame.value ?? "") as unknown).toMatchObject({
        result: { isError: false, structuredContent: { outcome: "succeeded", itemCount: 1 } },
      });
      expect(write.mock.lastCall?.[0] as unknown).toMatchObject({
        extra: { phase: "completed", toolDigest: sha256Hex(stage.descriptor.toolRef.canonicalId) },
      });
    } finally {
      await server.close();
      lines.close();
      timeout.mockRestore();
      vi.useRealTimers();
    }
  },
);

function stageRequest(
  descriptor: ReturnType<typeof jiraDraftStageDeclaration>["descriptor"],
  atCap: boolean,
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
        arguments: draftPage(atCap ? descriptor.bounds.maxArgumentBytes : undefined),
      },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MANAGED_MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "synthetic-client", version: "1" },
      },
    },
  };
}

function draftPage(limit: number | undefined): object {
  const items = Array.from({ length: 10 }, (_, index) => ({
    ref: `SYN-${String(index)}`,
    projectId: "10000",
    issueTypeId: "3",
    fields: { summary: "Draft" },
  }));
  const page = { items };
  if (limit === undefined) return page;
  const extra = limit - Buffer.byteLength(JSON.stringify(page));
  for (const [index, item] of items.entries())
    item.fields.summary += "x".repeat(
      Math.floor(extra / items.length) + (index < extra % items.length ? 1 : 0),
    );
  expect(Buffer.byteLength(JSON.stringify(page))).toBe(limit);
  return page;
}
