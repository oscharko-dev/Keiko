import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  isInputRequiredResult,
  McpServer,
  type CallToolRequest,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import {
  ASK_HUMAN_STATUS_INPUT_SCHEMA,
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanAsker,
  type AskHumanCallResult,
  type AskHumanPending,
  type AskHumanResponse,
  type AskHumanResumption,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  acceptsAskHumanForm,
  askHumanLegacyForm,
  claimAskHumanForm,
  createAskHumanFormCodec,
  offerAskHumanForm,
  type AskHumanFormPort,
  type AskHumanFormTicket,
} from "./ask-human-forms.js";
import { ASK_HUMAN_MCP_TOOLS, askHumanResultRecord } from "./ask-human-wire.js";
import { CONNECTOR_MCP_PROTOCOL_VERSIONS } from "./connector-stdio.js";
import { validatorFor } from "./tool-validation.js";

export interface AskHumanMcpOptions {
  readonly version: string;
  readonly ask: (input: unknown, asker?: AskHumanAsker) => Promise<AskHumanCallResult>;
  readonly status: (requestId: string) => Promise<AskHumanResumption>;
  readonly form?: AskHumanFormPort;
  readonly onProtocolError: (cause?: unknown) => void;
}

type FormMode = "modern" | "legacy" | "unavailable";
type ToolResult = CallToolResult | InputRequiredResult;
type ProtocolServer = McpServer["server"];

export interface LegacyAskHumanClient {
  readonly form: boolean;
  readonly asker?: AskHumanAsker;
}

const STATUS_INPUT = validatorFor(ASK_HUMAN_STATUS_INPUT_SCHEMA);

function toolList(): Tool[] {
  return ASK_HUMAN_MCP_TOOLS.map(({ inputSchema, ...tool }) => ({
    ...tool,
    inputSchema: { ...inputSchema, required: [...inputSchema.required] },
  }));
}

function asResult(result: AskHumanCallResult | AskHumanResumption): CallToolResult {
  const status = "status" in result ? result.status : result.result.status;
  const notice =
    status === "pending"
      ? "Ask the person to run keiko-mcp-ask-human list or answer in a separate terminal.\n"
      : "";
  return {
    content: [{ type: "text", text: notice + JSON.stringify(result) }],
    structuredContent: askHumanResultRecord(result),
  };
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function noForm(): CallToolResult {
  return errorResult("This call has no usable Ask Human form.");
}

async function settle(
  options: AskHumanMcpOptions,
  form: AskHumanFormPort,
  requestId: string,
  response: AskHumanResponse,
): Promise<CallToolResult> {
  const outcome = await form.respond(requestId, response);
  if (outcome.accepted || outcome.reason === "already_settled")
    return asResult(await options.status(requestId));
  return asResult({ status: "pending", requestId });
}

function clientEnvelope(sdk: ServerContext): Readonly<Record<string, unknown>> {
  return sdk.mcpReq.envelope ?? {};
}

function clientFormMode(
  sdk: ServerContext,
  transport: FormMode,
  legacy: LegacyAskHumanClient | undefined,
): FormMode {
  if (transport === "unavailable") return transport;
  if (transport === "legacy") return legacy?.form === true ? "legacy" : "unavailable";
  const capabilities = clientEnvelope(sdk)[CLIENT_CAPABILITIES_META_KEY];
  const supported =
    typeof capabilities === "object" &&
    capabilities !== null &&
    "elicitation" in capabilities &&
    acceptsAskHumanForm(capabilities.elicitation);
  return supported ? "modern" : "unavailable";
}

function clientLabel(sdk: ServerContext): AskHumanAsker | undefined {
  const client = clientEnvelope(sdk)[CLIENT_INFO_META_KEY];
  if (
    typeof client !== "object" ||
    client === null ||
    !("name" in client) ||
    !("version" in client)
  )
    return undefined;
  if (typeof client.name !== "string" || typeof client.version !== "string") return undefined;
  return { clientLabel: `${client.name} ${client.version}` };
}

interface ToolCall {
  readonly server: ProtocolServer;
  readonly asker: AskHumanAsker | undefined;
  readonly sdk: ServerContext;
  readonly options: AskHumanMcpOptions;
  readonly args: Record<string, unknown>;
  readonly codec: RequestStateCodec<AskHumanFormTicket> | undefined;
  readonly formMode: FormMode;
}

async function handleLateAnswer(
  call: ToolCall,
  ticket: AskHumanFormTicket,
): Promise<CallToolResult> {
  const { options, formMode, args, sdk } = call;
  if (formMode !== "modern" || options.form === undefined) return noForm();
  const response = claimAskHumanForm(options.form, ticket, args, sdk);
  if (response === undefined) return noForm();
  return settle(options, options.form, ticket.requestId, response);
}

async function showForm(call: ToolCall, pending: AskHumanPending): Promise<ToolResult> {
  const { options, sdk, formMode, codec, args } = call;
  if (options.form === undefined || formMode === "unavailable" || sdk.mcpReq.signal.aborted)
    return asResult(pending);
  const request = await options.form.readOpen(pending.requestId);
  if (request === undefined) return asResult(await options.status(pending.requestId));
  if (formMode === "modern" && codec !== undefined) {
    return (await offerAskHumanForm(codec, options.form, request, args, sdk)) ?? asResult(pending);
  }
  const response = await askHumanLegacyForm(sdk, request, options.onProtocolError);
  if (response === undefined) return asResult(pending);
  return settle(options, options.form, pending.requestId, response);
}

async function collectStatus(call: ToolCall): Promise<CallToolResult> {
  const validation = await STATUS_INPUT["~standard"].validate(call.args);
  if (validation.issues !== undefined || typeof validation.value.requestId !== "string")
    return errorResult("Provide only the Ask Human request id.");
  return asResult(await call.options.status(validation.value.requestId));
}

async function dispatch(call: ToolCall, name: string): Promise<ToolResult> {
  const { sdk, options } = call;
  const ticket = sdk.mcpReq.requestState<AskHumanFormTicket>();
  if (ticket !== undefined)
    return name === ASK_HUMAN_TOOL_NAME ? handleLateAnswer(call, ticket) : noForm();
  if (sdk.mcpReq.inputResponses !== undefined) return noForm();
  if (name === ASK_HUMAN_STATUS_TOOL_NAME) return collectStatus(call);
  if (name !== ASK_HUMAN_TOOL_NAME) return errorResult("Unknown Ask Human tool.");
  const answer = await options.ask(call.args, call.asker);
  return answer.status === "pending" ? showForm(call, answer) : asResult(answer);
}

async function toolCall(call: ToolCall, request: CallToolRequest): Promise<ToolResult> {
  const { onProtocolError: reportProtocolError } = call.options;
  try {
    const result = await dispatch(call, request.params.name);
    if (isInputRequiredResult(result)) return result;
    if (result.isError === true) reportProtocolError();
    return call.server.projectCallToolResult(result, undefined);
  } catch (error) {
    reportProtocolError(error);
    return errorResult("Ask Human could not complete the call. Check the local Activity Log.");
  }
}

export function createAskHumanServer(
  options: AskHumanMcpOptions,
  transport: FormMode,
  legacyClient?: () => LegacyAskHumanClient,
): McpServer {
  const codec = options.form === undefined ? undefined : createAskHumanFormCodec(options.form);
  const mcp = new McpServer(
    { name: "keiko-mcp-ask-human", version: options.version },
    {
      capabilities: { tools: {} },
      supportedProtocolVersions: [...CONNECTOR_MCP_PROTOCOL_VERSIONS],
      ...(codec === undefined ? {} : { requestState: { verify: codec.verify.bind(codec) } }),
    },
  );
  const { server } = mcp;
  server.setRequestHandler("tools/list", () => ({ tools: toolList() }));
  server.setRequestHandler("tools/call", (request, sdk) => {
    const legacy = legacyClient?.();
    return toolCall(
      {
        server,
        sdk,
        options,
        codec,
        args: request.params.arguments ?? {},
        asker: clientLabel(sdk) ?? legacy?.asker,
        formMode: clientFormMode(sdk, transport, legacy),
      },
      request,
    );
  });
  return mcp;
}
