import type { Readable, Writable } from "node:stream";
import { isInitializeRequest, isJSONRPCRequest } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { AskHumanAsker } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  createAskHumanServer,
  type AskHumanMcpOptions,
  type LegacyAskHumanClient,
} from "./ask-human-tools.js";
import { ConnectorStdioTransport } from "./connector-stdio-transport.js";

export {
  redactAskHumanFormState,
  type AskHumanFormPort,
  type AskHumanFormTicket,
} from "./ask-human-forms.js";
export type { AskHumanMcpOptions } from "./ask-human-tools.js";
export {
  checkAskHumanBearer,
  checkAskHumanLoopback,
  createAskHumanHttpHandler,
  type AskHumanLoopbackRefusal,
} from "./ask-human-http.js";

export function serveAskHumanStdio(
  options: AskHumanMcpOptions,
  streams?: { readonly input: Readable; readonly output: Writable },
  onClosed?: () => void,
): { readonly close: () => Promise<void> } {
  const transport = new ConnectorStdioTransport(() => undefined, streams);
  let legacyAsker: AskHumanAsker | undefined;
  const handler = serveStdio(
    ({ era }) =>
      createAskHumanServer(
        options,
        era,
        era === "legacy"
          ? (): LegacyAskHumanClient => ({
              form: transport.legacyForms === true,
              ...(legacyAsker === undefined ? {} : { asker: legacyAsker }),
            })
          : undefined,
      ),
    { legacy: "serve", transport, onerror: options.onProtocolError },
  );
  const deliver = transport.onmessage;
  transport.onmessage = (message): void => {
    if (legacyAsker === undefined && isJSONRPCRequest(message) && isInitializeRequest(message)) {
      const { name, version } = message.params.clientInfo;
      legacyAsker = { clientLabel: `${name} ${version}` };
    }
    deliver?.(message);
  };
  const closed = transport.onclose;
  transport.onclose = (): void => {
    closed?.();
    onClosed?.();
  };
  return { close: () => handler.close() };
}
