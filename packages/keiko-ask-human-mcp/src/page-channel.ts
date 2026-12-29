import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { AskHumanAnswerDraft, AskHumanRequestRecord } from "@oscharko-dev/keiko-ask-human";
import {
  askHumanLanguage,
  type AskHumanLanguage,
  type AskHumanRespondOutcome,
  type AskHumanResponse,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { EdgeReason } from "./activity.js";
import { browserRequestId, exchangePageLink, isLocalProof } from "./capabilities.js";
import { pageResponse, readAnswerForm } from "./page-answer.js";
import { renderPageForm, renderPageNotice } from "./page-markup.js";
import { readPageStyle } from "./page-style.js";

const COOKIE = "keiko_ask_human";

interface Options {
  readonly db: DatabaseSync;
  readonly instance: string;
  readonly readOpen: (requestId: string) => Promise<AskHumanRequestRecord | undefined>;
  readonly respond: (requestId: string, value: AskHumanResponse) => Promise<AskHumanRespondOutcome>;
  readonly retryDraft: (value: AskHumanResponse) => AskHumanAnswerDraft;
  readonly refuse: (reason: EdgeReason) => void;
  readonly onFailure: (error: unknown) => void;
  readonly clock: () => number;
}

interface PageContext {
  readonly options: Options;
  readonly css: string;
  readonly policy: string;
  readonly key: Buffer;
}

function formPolicy(css: string): string {
  const hash = createHash("sha256").update(css).digest("base64");
  return `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
}

function pageHeaders(context: PageContext, response: ServerResponse, redirect = false): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Content-Security-Policy", context.policy);
  response.setHeader("Referrer-Policy", redirect ? "no-referrer" : "same-origin");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
}

function finish(
  context: PageContext,
  response: ServerResponse,
  status: number,
  html: string,
): void {
  pageHeaders(context, response);
  response.statusCode = status;
  response.end(html);
}

function cookies(request: IncomingMessage): string | undefined {
  const values = request.headersDistinct.cookie?.flatMap((header) => header.split(";")) ?? [];
  const matches = values
    .map((value) => value.trim())
    .filter((value) => value.startsWith(`${COOKIE}=`));
  if (matches.length !== 1) return undefined;
  const value = matches[0]?.slice(COOKIE.length + 1);
  return value !== undefined && isLocalProof(value) ? value : undefined;
}

function formToken(key: Buffer, route: string, cookie: string): string {
  return `ah1_${createHmac("sha256", key).update(route).update("\0").update(cookie).digest("base64url")}`;
}

function sameToken(expected: string, actual: string | null): boolean {
  if (actual === null || !isLocalProof(actual)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function showLink(
  context: PageContext,
  token: string,
  response: ServerResponse,
  language: AskHumanLanguage,
): void {
  const { options, css } = context;
  const grant = exchangePageLink(options.db, options.instance, token, options.clock());
  if ("refusal" in grant) {
    options.refuse(grant.refusal);
    finish(context, response, 404, renderPageNotice(language, css, "usedLink"));
    return;
  }
  const path = `/answer/${grant.route}`;
  pageHeaders(context, response, true);
  response.statusCode = 303;
  response.setHeader("Location", path);
  response.setHeader(
    "Set-Cookie",
    `${COOKIE}=${grant.cookie}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=1800`,
  );
  response.end();
}

interface AuthenticatedPage {
  readonly language: AskHumanLanguage;
  readonly request: AskHumanRequestRecord;
  readonly token: string;
  readonly stillOpen: () => boolean;
}

function malformedSubmission(
  context: PageContext,
  response: ServerResponse,
  language: AskHumanLanguage,
  reason: "body-too-large" | "invalid-form",
): void {
  if (reason === "body-too-large") {
    response.setHeader("Connection", "close");
    finish(context, response, 413, renderPageNotice(language, context.css, "oversized"));
    return;
  }
  finish(context, response, 400, renderPageNotice(language, context.css, "invalid"));
}

function acceptedNotice(action: AskHumanResponse["action"]): "sent" | "refused" | "stopped" {
  if (action === "stop_asking") return "stopped";
  return action === "answer" ? "sent" : "refused";
}

async function settlePage(
  context: PageContext,
  page: AuthenticatedPage,
  input: URLSearchParams,
  response: ServerResponse,
): Promise<void> {
  const { options, css } = context;
  const { language, token } = page;
  const answer = pageResponse(input);
  if (answer === undefined) {
    options.refuse("invalid-form");
    finish(
      context,
      response,
      422,
      renderPageForm({ language, css, request: page.request, formToken: token, notice: "invalid" }),
    );
    return;
  }
  const completed = await options.respond(page.request.requestId, answer);
  if (completed.accepted) {
    finish(context, response, 200, renderPageNotice(language, css, acceptedNotice(answer.action)));
    return;
  }
  if (completed.reason === "already_settled" || completed.reason === "unknown_request") {
    finish(context, response, 409, renderPageNotice(language, css, "closed"));
    return;
  }
  const notice = completed.reason === "material_rejected" ? "invalidMaterial" : "invalid";
  finish(
    context,
    response,
    422,
    renderPageForm({
      language,
      css,
      request: page.request,
      formToken: token,
      notice,
      draft: options.retryDraft(answer),
    }),
  );
}

async function submitPage(
  context: PageContext,
  page: AuthenticatedPage,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const input = await readAnswerForm(request, context.options.refuse);
  if (!input.ok) {
    malformedSubmission(context, response, page.language, input.reason);
    return;
  }
  if (!sameToken(page.token, input.value.get("proof")) || !page.stillOpen()) {
    context.options.refuse("invalid-form");
    response.statusCode = 403;
    response.end();
    return;
  }
  await settlePage(context, page, input.value, response);
}

async function showOrSubmit(
  context: PageContext,
  route: string,
  request: IncomingMessage,
  response: ServerResponse,
  language: AskHumanLanguage,
): Promise<void> {
  const { options, css, key } = context;
  const cookie = cookies(request);
  if (cookie === undefined) {
    options.refuse("invalid-form");
    response.statusCode = 404;
    response.end();
    return;
  }
  const id = browserRequestId(options.db, options.instance, route, cookie, options.clock());
  if (id === undefined) {
    options.refuse("invalid-form");
    response.statusCode = 404;
    response.end();
    return;
  }
  const open = await options.readOpen(id);
  if (open === undefined) {
    finish(context, response, 200, renderPageNotice(language, css, "closed"));
    return;
  }
  const token = formToken(key, route, cookie);
  if (request.method === "POST") {
    const stillOpen = (): boolean =>
      browserRequestId(options.db, options.instance, route, cookie, options.clock()) === id;
    await submitPage(context, { language, request: open, token, stillOpen }, request, response);
    return;
  }
  finish(
    context,
    response,
    200,
    renderPageForm({ language, css, request: open, formToken: token }),
  );
}

function pageAddress(
  url: string | undefined,
): { readonly action: string; readonly proof: string } | undefined {
  const match = /^\/(link|answer)\/([^/]+)$/u.exec(url ?? "");
  const action = match?.[1];
  const proof = match?.[2];
  return action !== undefined && proof !== undefined && isLocalProof(proof)
    ? { action, proof }
    : undefined;
}

async function respondToAnswerPage(
  context: PageContext,
  proof: string,
  request: IncomingMessage,
  response: ServerResponse,
  language: AskHumanLanguage,
): Promise<void> {
  try {
    await showOrSubmit(context, proof, request, response, language);
  } catch (error) {
    if (response.destroyed || response.headersSent) throw error;
    context.options.onFailure(error);
    finish(context, response, 500, renderPageNotice(language, context.css, "failed"));
  }
}

export function createPageChannel(
  options: Options,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const css = readPageStyle();
  const context = { options, css, policy: formPolicy(css), key: randomBytes(32) };
  return async (request, response): Promise<void> => {
    const address = pageAddress(request.url);
    const language = askHumanLanguage(request.headers["accept-language"]);
    if (address?.action === "link" && request.method === "GET") {
      showLink(context, address.proof, response, language);
      return;
    }
    if (address?.action === "answer" && (request.method === "GET" || request.method === "POST")) {
      return respondToAnswerPage(context, address.proof, request, response, language);
    }
    response.statusCode = 404;
    response.end();
  };
}
