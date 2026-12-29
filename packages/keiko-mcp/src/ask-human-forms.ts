import { randomUUID } from "node:crypto";
import {
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type ElicitRequestFormParams,
  type InputRequiredResult,
  type InputResponseView,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import {
  ASK_HUMAN_LIMITS,
  askHumanLanguage,
  type AskHumanPresentedRequest,
  type AskHumanRespondOutcome,
  type AskHumanResponse,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

import { formCopy } from "./ask-human-form-i18n.js";

const FORM = "answer";
const FORM_LANGUAGE = "io.modelcontextprotocol/acceptLanguage";
const FORM_STATE_PREFIX = "ahform1:";
const FORM_STATE_MAX_LENGTH = 1024;
const FORM_STATE_TOKEN = new RegExp(
  `${FORM_STATE_PREFIX}[A-Za-z0-9._-]{64,${String(FORM_STATE_MAX_LENGTH - FORM_STATE_PREFIX.length)}}`,
  "gu",
);

const FORM_LIFETIME_SECONDS = 600;

export interface AskHumanFormTicket {
  readonly requestId: string;
  readonly nonce: string;
  readonly argumentsDigest: string;
}

export interface AskHumanFormPort {
  readonly signingKey: Uint8Array;
  readonly readOpen: (requestId: string) => Promise<AskHumanPresentedRequest | undefined>;
  readonly issue: (ticket: AskHumanFormTicket, expiresAt: number) => boolean;
  readonly claim: (ticket: AskHumanFormTicket) => boolean;
  readonly respond: (
    requestId: string,
    response: AskHumanResponse,
  ) => Promise<AskHumanRespondOutcome>;
}

export function acceptsAskHumanForm(capability: unknown): boolean {
  return (
    typeof capability === "object" &&
    capability !== null &&
    !Array.isArray(capability) &&
    ("form" in capability || Object.keys(capability).length === 0)
  );
}

function acceptedResponse(content: Record<string, unknown>): AskHumanResponse | undefined {
  if (Object.keys(content).some((key) => key !== "text")) return undefined;
  const { text } = content;
  return typeof text === "string" && text !== "" ? { action: "answer", text } : undefined;
}

function responseFrom(reply: InputResponseView): AskHumanResponse | undefined {
  if (reply.kind !== "elicit") return undefined;
  if (reply.action === "decline") return { action: "decline" };
  if (reply.action === "cancel") return { action: "dismiss" };
  if (reply.content === undefined) return undefined;
  return acceptedResponse(reply.content);
}

function messageFor(request: AskHumanPresentedRequest, copy: (typeof formCopy)["en"]): string {
  return [
    copy.heading,
    `${copy.kind}: ${copy.kinds[request.kind]}`,
    `${copy.question}: ${request.question}`,
    `${copy.why}: ${request.why}`,
    ...(request.reference === undefined ? [] : [`${copy.reference}: ${request.reference}`]),
  ].join("\n\n");
}

function formFor(request: AskHumanPresentedRequest, sdk: ServerContext): ElicitRequestFormParams {
  const copy = formCopy[askHumanLanguage(sdk.mcpReq._meta?.[FORM_LANGUAGE])];
  return {
    mode: "form",
    message: messageFor(request, copy),
    requestedSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          title: copy.answer,
          maxLength: ASK_HUMAN_LIMITS.materialMaxBytes,
        },
      },
      required: ["text"],
    },
  };
}

export function createAskHumanFormCodec(
  port: AskHumanFormPort,
): RequestStateCodec<AskHumanFormTicket> {
  const codec = createRequestStateCodec<AskHumanFormTicket>({
    key: port.signingKey,
    ttlSeconds: FORM_LIFETIME_SECONDS,
    bind: (sdk) =>
      `ask-human-form\0${sdk.mcpReq.method}\0${sdk.http?.authInfo?.clientId ?? "stdio"}`,
  });
  return {
    mint: async (ticket, sdk): Promise<string> =>
      FORM_STATE_PREFIX + (await codec.mint(ticket, sdk)),
    verify: async (encoded, sdk): Promise<AskHumanFormTicket> => {
      if (!encoded.startsWith(FORM_STATE_PREFIX) || encoded.length > FORM_STATE_MAX_LENGTH)
        throw new Error("malformed");
      return codec.verify(encoded.slice(FORM_STATE_PREFIX.length), sdk);
    },
  };
}

export function redactAskHumanFormState(text: string): string {
  return text.replace(FORM_STATE_TOKEN, "[redacted]");
}

function argumentsDigest(args: Record<string, unknown>): string {
  return sha256Hex(canonicalise(args));
}

export async function offerAskHumanForm(
  codec: RequestStateCodec<AskHumanFormTicket>,
  port: AskHumanFormPort,
  request: AskHumanPresentedRequest,
  args: Record<string, unknown>,
  sdk: ServerContext,
): Promise<InputRequiredResult | undefined> {
  const ticket = {
    requestId: request.requestId,
    nonce: randomUUID(),
    argumentsDigest: argumentsDigest(args),
  };
  const requestState = await codec.mint(ticket, sdk);
  if (!port.issue(ticket, Date.now() + FORM_LIFETIME_SECONDS * 1000)) return undefined;
  return inputRequired({
    requestState,
    inputRequests: { [FORM]: inputRequired.elicit(formFor(request, sdk)) },
  });
}

export function claimAskHumanForm(
  port: AskHumanFormPort,
  ticket: AskHumanFormTicket,
  args: Record<string, unknown>,
  sdk: ServerContext,
): AskHumanResponse | undefined {
  const responses = sdk.mcpReq.inputResponses;
  if (responses === undefined || Object.keys(responses).length !== 1) return undefined;
  if (ticket.argumentsDigest !== argumentsDigest(args) || sdk.mcpReq.signal.aborted)
    return undefined;
  const response = responseFrom(inputResponse(responses, FORM));
  return response !== undefined && port.claim(ticket) ? response : undefined;
}

export async function askHumanLegacyForm(
  sdk: ServerContext,
  request: AskHumanPresentedRequest,
  reportProtocolError: (cause?: unknown) => void,
): Promise<AskHumanResponse | undefined> {
  try {
    const reply = await sdk.mcpReq.send(
      { method: "elicitation/create", params: formFor(request, sdk) },
      { signal: sdk.mcpReq.signal },
    );
    if (sdk.mcpReq.signal.aborted) return undefined;
    return responseFrom(inputResponse({ [FORM]: reply }, FORM));
  } catch (error) {
    // Older clients can fail or time out while displaying the form. The local request stays open.
    reportProtocolError(error);
    return undefined;
  }
}
