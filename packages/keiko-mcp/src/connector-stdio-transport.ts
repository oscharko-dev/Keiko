import {
  isInitializeRequest,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type RequestId,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

/** Observe the SDK's legacy handshake so confirmation uses the negotiated capability. */
export class ConnectorStdioTransport extends StdioServerTransport {
  #offered: { readonly id: RequestId; readonly form: boolean } | undefined;
  #forms: boolean | undefined;

  public get legacyForms(): boolean | undefined {
    return this.#forms;
  }

  public override start(): Promise<void> {
    const deliver = this.onmessage;
    this.onmessage = (message): void => {
      if ("method" in message && message.method === "initialize") this.#observeOffer(message);
      deliver?.(message);
    };
    return super.start();
  }

  #observeOffer(message: JSONRPCMessage): void {
    if (this.#offered !== undefined || this.#forms !== undefined) return;
    if (!isJSONRPCRequest(message) || !isInitializeRequest(message)) return;
    const { elicitation } = message.params.capabilities;
    const form =
      elicitation !== undefined && ("form" in elicitation || Object.keys(elicitation).length === 0);
    this.#offered = { id: message.id, form };
  }

  public override send(message: JSONRPCMessage): Promise<void> {
    const offer = this.#offered;
    if (offer !== undefined && isJSONRPCResultResponse(message) && message.id === offer.id) {
      const { protocolVersion } = message.result;
      this.#forms =
        offer.form && (protocolVersion === "2025-11-25" || protocolVersion === "2025-06-18");
      this.#offered = undefined;
    }
    return super.send(message);
  }
}
