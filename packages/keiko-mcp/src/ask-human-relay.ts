import {
  ASK_HUMAN_STATUS_INPUT_SCHEMA,
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanCallResult,
  type AskHumanResumption,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { ASK_HUMAN_MCP_TOOLS, askHumanResultRecord } from "./ask-human-wire.js";
import { ManagedMcpError, noEffectError } from "./definitions.js";
import { validatorFor } from "./tool-validation.js";

export interface RelayedAskHumanOptions {
  readonly signal: AbortSignal;
  readonly admitsCall: (context: ManagedMcpInvocationContext) => boolean;
  readonly ask: (
    input: unknown,
    context: ManagedMcpInvocationContext,
  ) => Promise<AskHumanCallResult>;
  readonly status: (
    requestId: string,
    context: ManagedMcpInvocationContext,
  ) => Promise<AskHumanResumption>;
}

const connections = new WeakSet<ExternalMcpConnection>();
const statusInput = validatorFor(ASK_HUMAN_STATUS_INPUT_SCHEMA);

export function isRelayedAskHuman(connection: ExternalMcpConnection): boolean {
  return connections.has(connection);
}

function admitted(
  signal: AbortSignal,
  context: ManagedMcpInvocationContext,
  options: RelayedAskHumanOptions,
): boolean {
  return !signal.aborted && context.beforeEffect() && options.admitsCall(context);
}

async function call(
  options: RelayedAskHumanOptions,
  name: string,
  args: CatalogJsonObject,
  context: ManagedMcpInvocationContext,
): Promise<AskHumanCallResult | AskHumanResumption> {
  if (name === ASK_HUMAN_TOOL_NAME) return options.ask(args, context);
  if (name === ASK_HUMAN_STATUS_TOOL_NAME) {
    const validated = await statusInput["~standard"].validate(args);
    if (validated.issues === undefined && typeof validated.value.requestId === "string") {
      if (!context.beforeEffect()) throw noEffectError("not-admitted");
      return options.status(validated.value.requestId, context);
    }
  }
  throw noEffectError("invalid-arguments");
}

/** An in-process Ask Human connection for the authenticated run relay. It opens no listener. */
export function createRelayedAskHumanConnection(
  options: RelayedAskHumanOptions,
): ExternalMcpConnection {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const connection: ExternalMcpConnection = {
    tools: ASK_HUMAN_MCP_TOOLS,
    signal,
    call: async (name, args, context): Promise<CatalogJsonObject> => {
      const beforeSend = (): boolean => admitted(signal, context, options);
      const beforeEffect = (): boolean => !context.signal.aborted && beforeSend();
      if (!beforeEffect()) throw noEffectError("not-admitted");
      const result = await call(options, name, args, { ...context, beforeEffect });
      if (!beforeEffect()) throw new ManagedMcpError("not-admitted");
      // The SDK's invocation signal ends when it finishes producing the result. The outer
      // relay still needs the run and request authority while it flushes those bytes.
      context.onBeforeSend?.(beforeSend);
      const data = askHumanResultRecord(result);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    },
    close: (): Promise<void> => {
      lifetime.abort();
      return Promise.resolve();
    },
  };
  connections.add(connection);
  return connection;
}
