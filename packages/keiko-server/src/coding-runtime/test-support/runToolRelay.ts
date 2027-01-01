// Calls one Keiko-owned run MCP server through its managed relay entry, as OpenCode's MCP client
// would: one JSON-RPC request, read from a JSON or an SSE frame.
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { CodingJiraConnections } from "../codingJiraPodMcp.js";

export interface RpcResult {
  readonly tools?: readonly { readonly name: string }[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

interface RpcEnvelope {
  readonly result?: RpcResult;
  readonly error?: { readonly code: number };
}

// `responseSent` stands for a transport that tells whether the response finished sending;
// `sendChecks` collects what the transport would ask again right before each byte it sends.
function invocationContext(
  correlationId: string,
  responseSent: boolean | undefined,
  sendChecks: (() => boolean)[] | undefined,
): ManagedMcpInvocationContext {
  return {
    correlationId,
    invocationId: "native-run-tool-call",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    ...(responseSent === undefined
      ? {}
      : {
          onResponseSettled: (listener: (sent: boolean) => void): void => {
            listener(responseSent);
          },
        }),
    ...(sendChecks === undefined
      ? {}
      : {
          onBeforeSend: (check: () => boolean): void => {
            sendChecks.push(check);
          },
        }),
  };
}

export async function invokeRunToolEnvelope(
  native: CodingJiraConnections,
  serverName: string,
  method: string,
  params: unknown,
  correlationId: string,
  responseSent?: boolean,
  sendChecks?: (() => boolean)[],
): Promise<RpcEnvelope> {
  const context = invocationContext(correlationId, responseSent, sendChecks);
  const response = await native.serve(
    serverName,
    new Request("https://relay.example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-03-26",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    context,
  );
  const text = await response.text();
  const encoded = text.trim().startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
  if (encoded === undefined) throw new Error("Expected an MCP response frame.");
  return JSON.parse(encoded) as RpcEnvelope;
}

export async function invokeRunTool(
  ...args: Parameters<typeof invokeRunToolEnvelope>
): Promise<RpcResult> {
  const { result } = await invokeRunToolEnvelope(...args);
  return result ?? { isError: true };
}
