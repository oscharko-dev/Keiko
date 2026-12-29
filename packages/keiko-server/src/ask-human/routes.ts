import type { IncomingMessage } from "node:http";
import {
  ASK_HUMAN_LIMITS,
  ASK_HUMAN_PRODUCT_ENABLED,
  isAskHumanProductSurface,
  type AskHumanProductSurface,
  type AskHumanRespondOutcome,
  type AskHumanResponse,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { OPERATOR_CAPABILITY_HEADER } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { isCodingSafeActivityIdentifier } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { BFF_INTERNAL_DISPATCH_HEADER } from "../bff-internal-dispatch.js";
import { readJsonRequestBodyOutcome } from "../bounded-request-body.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { requestOrigin } from "../coding-app-session/sessionCookie.js";
import type { AppSession } from "../coding-app-session/sessionRegistry.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { MCP_RELAY_CAPABILITY_HEADER } from "../mcp/mcpCredentialRelay.js";
import { errorBody } from "../route-error.js";
import type { RouteContext, RouteDefinition, RouteHandler, RouteResult } from "../routes.js";
import { productAskHuman } from "./product.js";

const REQUESTS = "/api/mcp/ask-human/requests";
const SETTINGS = "/api/mcp/ask-human/settings";
const NO_CACHE = { "cache-control": "no-store" };
// JSON can spell a single byte of text as a six-byte escape.
const BODY_MAX_BYTES = ASK_HUMAN_LIMITS.materialMaxBytes * 6 + 64;

const OTHER_AUTHORITIES = [
  "authorization",
  BFF_INTERNAL_DISPATCH_HEADER,
  MCP_RELAY_CAPABILITY_HEADER,
  OPERATOR_CAPABILITY_HEADER,
] as const;

function isAppBrowser(req: IncomingMessage, mutation: boolean): boolean {
  if (OTHER_AUTHORITIES.some((name) => req.headers[name] !== undefined)) return false;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  return (!mutation && req.headers.origin === undefined) || requestOrigin(req) !== undefined;
}

function denied(): RouteResult {
  return { status: 403, body: errorBody("DENIED", "An active app browser session is required.") };
}

function missing(): RouteResult {
  return { status: 404, body: errorBody("NOT_FOUND", "Ask Human request not found.") };
}

function session(
  deps: UiHandlerDeps,
  req: IncomingMessage,
  mutation: boolean,
): AppSession | undefined {
  if (!isAppBrowser(req, mutation)) return undefined;
  return resolveAppSessionReadAuthority(deps, req, { refreshInactivity: false });
}

function stillSignedIn(current: AppSession | undefined, admitted: AppSession): boolean {
  return (
    current?.sessionId === admitted.sessionId && current.rotationCount === admitted.rotationCount
  );
}

type BrowserHandler = (
  ctx: RouteContext,
  deps: UiHandlerDeps,
  isCurrent: () => boolean,
) => Promise<RouteResult>;

function pairedBrowser(mutation: boolean, handle: BrowserHandler): RouteHandler {
  return async (ctx, deps): Promise<RouteResult> => {
    const principal = session(deps, ctx.req, mutation);
    if (principal === undefined) return denied();
    const isCurrent = (): boolean => stillSignedIn(session(deps, ctx.req, mutation), principal);
    try {
      return await handle(ctx, deps, isCurrent);
    } catch (error: unknown) {
      if (isCurrent()) throw error;
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId: correlationIdOrUnknown(ctx.correlationId),
          operation: "ask-human.browser",
          source: "ask-human.routes",
          error,
          redact: () => "ask-human-operation-failed",
        }),
      );
      return denied();
    }
  };
}

function address(
  surface: unknown,
  key: string | undefined,
): { readonly surface: AskHumanProductSurface; readonly key: string } | undefined {
  if (
    !isAskHumanProductSurface(surface) ||
    key === undefined ||
    !isCodingSafeActivityIdentifier(key)
  )
    return undefined;
  return { surface, key };
}

const list = pairedBrowser(false, async (ctx, deps, isCurrent) => {
  const product = productAskHuman(deps);
  const target = address(ctx.params.surface, ctx.params.scopeId);
  if (product === undefined || target === undefined) return missing();
  await product.closeInterrupted();
  const records = await product.store.cards({ surface: target.surface, scopeId: target.key });
  if (!isCurrent()) return denied();
  const cards = records.map(({ information: _privateText, ...summary }) => summary);
  return { status: 200, body: { cards }, headers: NO_CACHE };
});

function decisionScope(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("scopeId" in value)) return undefined;
  const { scopeId } = value;
  return typeof scopeId === "string" && isCodingSafeActivityIdentifier(scopeId)
    ? scopeId
    : undefined;
}

function reply(action: AskHumanResponse["action"], value: unknown): AskHumanResponse | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (action !== "answer") return Object.keys(value).length === 1 ? { action } : undefined;
  if (Object.keys(value).length !== 2 || !("text" in value) || typeof value.text !== "string")
    return undefined;
  return { action, text: value.text };
}

function replyResult(result: AskHumanRespondOutcome): RouteResult {
  if (result.accepted) return { status: 200, body: result, headers: NO_CACHE };
  if (result.reason === "authority_lost") return denied();
  if (result.reason === "unknown_request") return missing();
  return {
    status: result.reason === "already_settled" ? 409 : 422,
    body: result,
    headers: NO_CACHE,
  };
}

function change(action: AskHumanResponse["action"]): RouteHandler {
  return pairedBrowser(true, async (ctx, deps, isCurrent) => {
    const product = productAskHuman(deps);
    const target = address(ctx.params.surface, ctx.params.requestId);
    if (product === undefined || target === undefined) return missing();

    const body = await readJsonRequestBodyOutcome(ctx.req, BODY_MAX_BYTES, ctx.correlationId);
    if (!isCurrent()) return denied();
    if (body.kind === "rejected") return body.response;
    const scope = decisionScope(body.value);
    const response = reply(action, body.value);
    if (scope === undefined || response === undefined) {
      return { status: 400, body: errorBody("BAD_REQUEST", "Enter plain text information.") };
    }

    const result = await product.respond(
      {
        surface: target.surface,
        requestId: target.key,
        scopeId: scope,
        correlationId: correlationIdOrUnknown(ctx.correlationId),
      },
      response,
      isCurrent,
    );
    if (!result.accepted && !isCurrent()) return denied();
    return replyResult(result);
  });
}

// These receipts change only what the paired window can offer. They do not submit a turn.
const markDraft = pairedBrowser(true, async (ctx, deps, isCurrent) => {
  const product = productAskHuman(deps);
  const target = address(ctx.params.surface, ctx.params.requestId);
  if (product === undefined || target === undefined) return missing();
  const body = await readJsonRequestBodyOutcome(ctx.req, 512, ctx.correlationId);
  if (body.kind === "rejected") return body.response;
  if (!isCurrent()) return denied();
  const receipt = draftReceipt(body.value);
  if (receipt === undefined) return missing();
  await product.closeInterrupted();
  if (receipt.step === "read") return readSavedCard(product, target, receipt.scopeId, isCurrent);
  const changed = product.store.recordDraft(
    {
      surface: target.surface,
      requestId: target.key,
      scopeId: receipt.scopeId,
      edition: receipt.edition,
    },
    receipt.step,
    isCurrent,
  );
  if (!isCurrent()) return denied();
  return changed ? { status: 200, body: { accepted: true }, headers: NO_CACHE } : missing();
});

async function readSavedCard(
  product: NonNullable<ReturnType<typeof productAskHuman>>,
  target: { readonly surface: AskHumanProductSurface; readonly key: string },
  scopeId: string,
  isCurrent: () => boolean,
): Promise<RouteResult> {
  const cards = await product.store.cards({ surface: target.surface, scopeId: scopeId });
  if (!isCurrent()) return denied();
  const information = cards.find(({ requestId }) => requestId === target.key)?.information;
  if (information === undefined) return missing();
  return { status: 200, body: { information }, headers: NO_CACHE };
}

type Receipt = { readonly scopeId: string } & (
  | { readonly step: "read" }
  | { readonly step: "sent" | "draft" | "release"; readonly edition: string }
);
function draftReceipt(value: unknown): Receipt | undefined {
  const scopeId = decisionScope(value);
  if (scopeId === undefined || typeof value !== "object" || value === null || !("step" in value))
    return undefined;
  const { step } = value;
  if (step === "read") return Object.keys(value).length === 2 ? { step, scopeId } : undefined;
  if (step !== "draft" && step !== "release" && step !== "sent") return undefined;
  return admissionReceipt(value, { step, scopeId });
}
function admissionReceipt(
  record: object,
  intent: { readonly step: "draft" | "release" | "sent"; readonly scopeId: string },
): Receipt | undefined {
  if (!("edition" in record) || Object.keys(record).length !== 3) return undefined;
  const { edition } = record;
  if (
    typeof edition !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(edition)
  )
    return undefined;
  return { ...intent, edition };
}

function settingsValue(value: unknown): boolean | undefined {
  return typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 1 &&
    "enabled" in value &&
    typeof value.enabled === "boolean"
    ? value.enabled
    : undefined;
}

const readSettings = pairedBrowser(false, (_ctx, deps, isCurrent) => {
  const product = productAskHuman(deps);
  if (product === undefined) return Promise.resolve(missing());
  const enabled = product.isEnabled();
  if (!isCurrent()) return Promise.resolve(denied());
  return Promise.resolve({ status: 200, body: { enabled }, headers: NO_CACHE });
});

const writeSettings = pairedBrowser(true, async (ctx, deps, isCurrent) => {
  const product = productAskHuman(deps);
  if (product === undefined) return missing();
  const body = await readJsonRequestBodyOutcome(ctx.req, 64, ctx.correlationId);
  if (!isCurrent()) return denied();
  if (body.kind === "rejected") return body.response;
  const enabled = settingsValue(body.value);
  if (enabled === undefined)
    return { status: 400, body: errorBody("BAD_REQUEST", "Set whether Ask Human is enabled.") };
  if (!product.setEnabled(enabled, correlationIdOrUnknown(ctx.correlationId), isCurrent))
    return denied();
  return { status: 200, body: { enabled }, headers: NO_CACHE };
});

export const ASK_HUMAN_ROUTES: readonly RouteDefinition[] = ASK_HUMAN_PRODUCT_ENABLED
  ? [
      { authority: "human", method: "GET", pattern: SETTINGS, handler: readSettings },
      { authority: "human", method: "PUT", pattern: SETTINGS, handler: writeSettings },
      {
        authority: "human",
        method: "GET",
        pattern: `${REQUESTS}/:surface/:scopeId`,
        handler: list,
      },
      {
        authority: "human",
        method: "POST",
        pattern: `${REQUESTS}/:surface/:requestId/draft`,
        handler: markDraft,
      },
      {
        authority: "human",
        method: "POST",
        pattern: `${REQUESTS}/:surface/:requestId/send`,
        handler: change("answer"),
      },
      {
        authority: "human",
        method: "POST",
        pattern: `${REQUESTS}/:surface/:requestId/refuse`,
        handler: change("decline"),
      },
      {
        authority: "human",
        method: "POST",
        pattern: `${REQUESTS}/:surface/:requestId/dismiss`,
        handler: change("dismiss"),
      },
      {
        authority: "human",
        method: "POST",
        pattern: `${REQUESTS}/:surface/:requestId/stop-asking`,
        handler: change("stop_asking"),
      },
    ]
  : [];
