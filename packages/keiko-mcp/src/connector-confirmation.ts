import { randomBytes, randomUUID } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  fromJsonSchema,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

export interface ConnectorConfirmationRequest {
  readonly digest: string;
  readonly message: string;
}

export type ConnectorConfirmation =
  | { readonly decision: "unsupported" | "declined" | "invalid" }
  | {
      readonly decision: "accepted";
      readonly current: () => boolean;
      readonly consume: () => boolean;
    };

export interface ConnectorMcpInvocation extends ManagedMcpInvocationContext {
  readonly supportsConfirmation?: boolean;
  /** Lets the stdio host wait for a discovered provider's actual work during shutdown. */
  readonly trackProviderWork?: (work: Promise<unknown>, deadline: AbortSignal) => void;
  readonly confirm: (request: ConnectorConfirmationRequest) => Promise<ConnectorConfirmation>;
  readonly selectOperation?: (canonicalId: string) => void;
}

interface ConfirmationState {
  readonly nonce: string;
  readonly binding: string;
  readonly correlationId: string;
}

const CONFIRMATION = "confirm";
const LIFETIME_MS = 600_000;
const MAX_PENDING = 256;
const CONFIRMATION_FORM = fromJsonSchema<CatalogJsonObject>({
  type: "object",
  properties: { approve: { type: "boolean", title: "Approve this write" } },
  required: ["approve"],
});

export class ConfirmationRequested extends Error {
  public constructor(public readonly result: InputRequiredResult) {
    super("Connector write confirmation requested");
  }
}

export function modernConfirmationSupport(context: ServerContext): boolean {
  const envelope: Record<string, unknown> | undefined = context.mcpReq.envelope;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (typeof capabilities !== "object" || capabilities === null || !("elicitation" in capabilities))
    return false;
  const elicitation = capabilities.elicitation;
  return typeof elicitation === "object" && elicitation !== null && "form" in elicitation;
}

function accepted(
  confirmations: Map<string, number>,
  nonce: string,
  signal: AbortSignal,
): ConnectorConfirmation {
  let consumed = false;
  const available = (): boolean => (confirmations.get(nonce) ?? 0) > Date.now();
  return {
    decision: "accepted",
    current: () => !signal.aborted && (consumed || available()),
    consume: (): boolean => {
      if (signal.aborted || consumed || !available()) return false;
      consumed = confirmations.delete(nonce);
      return consumed;
    },
  };
}

interface ConfirmationCall {
  readonly tool: string;
  readonly args: CatalogJsonObject;
  readonly sdk: ServerContext;
  readonly supportsConfirmation: boolean | undefined;
  readonly invocation: Pick<ManagedMcpInvocationContext, "signal" | "correlationId">;
}

function settledConfirmation(
  pending: Map<string, number>,
  state: ConfirmationState,
  binding: string,
  call: ConfirmationCall,
): ConnectorConfirmation {
  if (state.binding !== binding || (pending.get(state.nonce) ?? 0) <= Date.now())
    return { decision: "invalid" };
  const reply = inputResponse(call.sdk.mcpReq.inputResponses, CONFIRMATION);
  if (reply.kind !== "elicit") return { decision: "invalid" };
  if (reply.action !== "accept" || reply.content?.approve !== true) {
    pending.delete(state.nonce);
    return { decision: "declined" };
  }
  if (Object.keys(reply.content).length !== 1) return { decision: "invalid" };
  return accepted(pending, state.nonce, call.invocation.signal);
}

async function requestConfirmation(
  codec: RequestStateCodec<ConfirmationState>,
  pending: Map<string, number>,
  correlationId: string,
  binding: string,
  message: string,
): Promise<ConnectorConfirmation> {
  const now = Date.now();
  for (const [nonce, expiry] of pending) if (expiry <= now) pending.delete(nonce);
  if (pending.size >= MAX_PENDING) return { decision: "invalid" };
  const nonce = randomUUID();
  pending.set(nonce, now + LIFETIME_MS);
  const requestState = await codec.mint({ nonce, binding, correlationId });
  throw new ConfirmationRequested(
    inputRequired({
      requestState,
      inputRequests: {
        [CONFIRMATION]: inputRequired.elicit({ message, requestedSchema: CONFIRMATION_FORM }),
      },
    }),
  );
}

export function createConnectorConfirmations(): {
  readonly verify: ReturnType<typeof createRequestStateCodec<ConfirmationState>>["verify"];
  readonly confirm: (
    call: ConfirmationCall,
    request: ConnectorConfirmationRequest,
  ) => Promise<ConnectorConfirmation>;
} {
  const codec = createRequestStateCodec<ConfirmationState>({ key: randomBytes(32) });
  const pending = new Map<string, number>();
  return {
    verify: (state, context) => codec.verify(state, context),
    confirm: async (call, request): Promise<ConnectorConfirmation> => {
      if (call.invocation.signal.aborted) return { decision: "invalid" };
      const state = call.sdk.mcpReq.requestState<ConfirmationState>();
      if (call.supportsConfirmation === undefined) return { decision: "invalid" };
      if (!call.supportsConfirmation)
        return {
          decision:
            state === undefined && call.sdk.mcpReq.inputResponses === undefined
              ? "unsupported"
              : "invalid",
        };
      const binding = sha256Hex(
        canonicalise([call.tool, call.args, request.digest, request.message]),
      );
      if (state !== undefined) return settledConfirmation(pending, state, binding, call);
      if (call.sdk.mcpReq.inputResponses !== undefined) return { decision: "invalid" };
      return requestConfirmation(
        codec,
        pending,
        call.invocation.correlationId,
        binding,
        request.message,
      );
    },
  };
}

export function confirmationCorrelation(sdk: ServerContext): string | undefined {
  return sdk.mcpReq.requestState<ConfirmationState>()?.correlationId;
}
