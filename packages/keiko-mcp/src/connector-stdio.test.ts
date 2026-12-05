import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, it, vi, type Mock } from "vitest";
import type {
  CanonicalToolId,
  CatalogDigest,
  ToolDescriptor,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { serveConnectorStdio } from "./index.js";

const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const identity = { name: "scripted-client", version: "1" };
const description = "Read a synthetic issue.";
const descriptor: ToolDescriptor = {
  toolRef: { canonicalId: "fixture.read" as CanonicalToolId, contractVersion: 1 },
  descriptorDigest: "a".repeat(64) as CatalogDigest,
  description,
  inputSchema: {
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
  resultSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  effects: ["workspace-read"],
  actionMapping: [{ action: "fixture.read", effects: ["workspace-read"] }],
  policyReferences: ["fixture"],
  handlerRequirement: { id: "fixture", contractVersion: 1 },
  bounds: { maxArgumentBytes: 120, maxResultBytes: 100, maxResultCount: 1, maxDurationMs: 1000 },
  idempotency: "read-only",
  cancellation: "before-effect",
};

type ToolHandler = ManagedMcpTool<ManagedMcpInvocationContext>["execute"];
interface Fixture {
  readonly execute: Mock<ToolHandler>;
  readonly write: Mock<ToolHandler>;
  readonly log: { readonly write: Mock };
  request(method: string, params: object, version?: string): Promise<unknown>;
  initialized(): void;
  close(): Promise<void>;
}

function fixture(writesEnabled = false): Fixture {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const responses = lines[Symbol.asyncIterator]();
  const execute = vi.fn<ToolHandler>((args) => Promise.resolve({ data: { key: args.key ?? "" } }));
  const write = vi.fn<ToolHandler>((args, context) => {
    expect(context.beforeEffect()).toBe(true);
    return Promise.resolve({ data: { key: args.key ?? "" } });
  });
  const log = { write: vi.fn() };
  const server = serveConnectorStdio({
    server: { name: "fixture", version: "1" },
    instructions: "Only operate on the configured instance.",
    writesEnabled,
    provider: {
      id: "fixture",
      tools: () => [
        { name: "fixture_read", risk: "read", descriptor, execute },
        {
          name: "fixture_write",
          risk: "write",
          descriptor: {
            ...descriptor,
            idempotency: "not-idempotent",
          },
          execute: write,
        },
      ],
    },
    log,
    onProtocolError: vi.fn(),
    streams: { input, output },
  });
  let id = 0;
  return {
    execute,
    write,
    log,
    async request(method: string, params: object, version?: string): Promise<unknown> {
      const envelope =
        version === undefined
          ? {}
          : {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": version,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": identity,
              },
            };
      input.write(
        JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, ...envelope } }) +
          "\n",
      );
      const response = await responses.next();
      expect(response.done).toBe(false);
      const value: unknown = JSON.parse(response.value ?? "");
      expect(value).toMatchObject({ jsonrpc: "2.0", id });
      return value;
    },
    initialized(): void {
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    async close(): Promise<void> {
      await server.close();
      lines.close();
      input.destroy();
      output.destroy();
    },
  };
}

async function negotiate(f: ReturnType<typeof fixture>, version: string): Promise<void> {
  if (version === modern) {
    expect(await f.request("server/discover", {}, modern)).toMatchObject({
      result: {
        supportedVersions: [modern],
        instructions: "Only operate on the configured instance.",
      },
    });
    return;
  }
  expect(
    await f.request("initialize", {
      protocolVersion: version,
      capabilities: {},
      clientInfo: identity,
    }),
  ).toMatchObject({
    result: { protocolVersion: version, instructions: "Only operate on the configured instance." },
  });
  f.initialized();
}

it.each([modern, ...legacy])(
  "lists and reads on MCP %s with writes refused by the server",
  async (version) => {
    const f = fixture();
    try {
      await negotiate(f, version);
      const protocol = version === modern ? modern : undefined;
      expect(await f.request("tools/list", {}, protocol)).toMatchObject({
        result: {
          tools: [
            {
              name: "fixture_read",
              description,
              annotations: { readOnlyHint: true },
              outputSchema: descriptor.resultSchema,
            },
            { name: "fixture_write", annotations: { readOnlyHint: false } },
          ],
        },
      });
      const argumentsValue = { key: "SYN-1" };
      expect(
        await f.request(
          "tools/call",
          { name: "fixture_read", arguments: argumentsValue },
          protocol,
        ),
      ).toMatchObject({
        result: { structuredContent: argumentsValue, content: [{ type: "text" }] },
      });
      expect(
        await f.request(
          "tools/call",
          { name: "fixture_write", arguments: argumentsValue },
          protocol,
        ),
      ).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              text: "Writes are disabled. Enable the connector write profile to allow this operation.",
            },
          ],
        },
      });
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.write).not.toHaveBeenCalled();
      expect(JSON.stringify(f.log.write.mock.calls)).not.toContain("SYN-1");
      const events = f.log.write.mock.calls.map(([event]: unknown[]) => event);
      expect(events).toEqual([
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
      ]);
    } finally {
      await f.close();
    }
  },
);

it("refuses unsupported modern and handshake revisions before serving a supported request", async () => {
  const f = fixture();
  try {
    const unsupported = "2099-01-01";
    expect(await f.request("server/discover", {}, unsupported)).toMatchObject({
      error: { code: -32022, data: { requested: unsupported } },
    });
    expect(
      await f.request("initialize", {
        protocolVersion: unsupported,
        clientInfo: identity,
        capabilities: {},
      }),
    ).toMatchObject({
      error: { code: -32022, data: { requested: unsupported, supported: [modern, ...legacy] } },
    });
    await negotiate(f, modern);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
