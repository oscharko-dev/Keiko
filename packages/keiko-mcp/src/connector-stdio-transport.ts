import type { Readable, Writable } from "node:stream";
import {
  ProtocolErrorCode,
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

  public constructor(
    private readonly protect: (text: string) => void,
    streams?: { readonly input: Readable; readonly output: Writable },
  ) {
    super(streams?.input, streams?.output);
  }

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

  public override async send(message: JSONRPCMessage): Promise<void> {
    const frame = this.#checkedFrame(message);
    if (frame === undefined) return;
    const offer = this.#offered;
    if (offer !== undefined && isJSONRPCResultResponse(frame) && frame.id === offer.id) {
      const { protocolVersion } = frame.result;
      this.#forms =
        offer.form && (protocolVersion === "2025-11-25" || protocolVersion === "2025-06-18");
      this.#offered = undefined;
    }
    return super.send(frame);
  }

  #checkedFrame(message: JSONRPCMessage): JSONRPCMessage | undefined {
    let id: RequestId | undefined;
    try {
      if ("id" in message && message.id !== undefined) {
        this.protect(JSON.stringify(message.id));
        id = message.id;
      }
      this.protect(JSON.stringify(message));
      return message;
    } catch {
      const refusal = new Error("The connector refused private protocol content.");
      this.onerror?.(refusal);
      if (isJSONRPCRequest(message)) throw refusal;
      if ("method" in message || id === undefined) return undefined;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: ProtocolErrorCode.InternalError, message: refusal.message },
      };
    }
  }
}
