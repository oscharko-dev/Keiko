import {
  UnsupportedProtocolVersionError,
  isInitializeRequest,
  type JSONRPCMessage,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { MANAGED_MCP_PROTOCOL_VERSION } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";

const LEGACY_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
] as const;

export const CONNECTOR_MCP_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  MANAGED_MCP_PROTOCOL_VERSION,
  ...LEGACY_VERSIONS,
]);

function unsupportedVersion(message: JSONRPCMessage): string | undefined {
  if (!isInitializeRequest(message)) return undefined;
  const requested = message.params.protocolVersion;
  if (CONNECTOR_MCP_PROTOCOL_VERSIONS.includes(requested)) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : "invalid";
}

/** Leave legacy negotiation to the SDK after rejecting revisions outside the shipped list. */
export class ConnectorStdioTransport extends StdioServerTransport {
  public override start(): Promise<void> {
    const receive = this.onmessage;
    this.onmessage = (message): void => {
      const requested = unsupportedVersion(message);
      if (requested === undefined || !("id" in message)) {
        receive?.(message);
        return;
      }
      const error = new UnsupportedProtocolVersionError({
        requested,
        supported: [...CONNECTOR_MCP_PROTOCOL_VERSIONS],
      });
      void this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: error.code, message: error.message, data: error.data },
      }).catch(() => this.onerror?.(new Error("MCP protocol response unavailable")));
    };
    return super.start();
  }
}
