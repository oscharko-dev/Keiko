import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import {
  answerUnguardedChoice,
  UNGUARDED_DECISIONS,
  unguardedCheckBegun,
  type UnguardedAnswer,
  type UnguardedDecision,
} from "./coding-runtime/unguardedRunChoice.js";
import type { UiHandlerDeps } from "./deps.js";
import { readJsonObject } from "./files.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

/**
 * Takes the person's answer to working without the Windows sandbox (ADR-0043 D21). Only a paired
 * browser session may answer: no run, model or tool can allow this for itself.
 */

const MAX_BODY_BYTES = 512;
const MAX_RUN_ID_CHARS = 128;

type ChoiceDeps = Pick<UiHandlerDeps, "activityLog" | "codingAppSessionChannel">;

const TOO_LARGE: RouteResult = {
  status: 413,
  body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
};

function isDecision(value: unknown): value is UnguardedDecision {
  return (UNGUARDED_DECISIONS as readonly unknown[]).includes(value);
}

function isRunId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_RUN_ID_CHARS;
}

/** Exactly `{subject: "run", decision}` or `{subject: "check", decision, runId}`. */
function parsedAnswer(body: Readonly<Record<string, unknown>>): UnguardedAnswer | undefined {
  const { subject, decision, runId } = body;
  const keys = Object.keys(body).length;
  if (!isDecision(decision)) return undefined;
  if (subject === "run") return keys === 2 ? { subject, decision } : undefined;
  return subject === "check" && keys === 3 && isRunId(runId)
    ? { subject, decision, runId }
    : undefined;
}

function refused(status: number, code: string, message: string, ctx: RouteContext): RouteResult {
  return { status, body: errorBody(code, message, ctx.correlationId) };
}

/** A no that came after a check had started without the sandbox: it holds for the checks to come. */
function lateNo(answer: UnguardedAnswer): { readonly checkBegun?: true } {
  const late =
    answer.subject === "check" &&
    answer.decision === "decline" &&
    unguardedCheckBegun(answer.runId);
  return late ? { checkBegun: true } : {};
}

export async function handlePutUnprotectedChoice(
  ctx: RouteContext,
  deps: ChoiceDeps,
): Promise<RouteResult> {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return refused(403, "FORBIDDEN", "Only a paired browser window can answer.", ctx);
  const body = await readJsonObject(ctx.req, MAX_BODY_BYTES);
  if ("status" in body && body.status === TOO_LARGE.status) return TOO_LARGE;
  const answer = parsedAnswer({ ...body });
  if (answer === undefined)
    return refused(400, "BAD_REQUEST", "The answer must allow or decline one question.", ctx);
  if (!answerUnguardedChoice(answer, deps.activityLog, ctx.correlationId))
    return refused(409, "UNPROTECTED_CHOICE_NOT_ASKED", "Keiko is not asking this.", ctx);
  return {
    status: 200,
    body: { answered: true, ...lateNo(answer) },
    headers: { "Cache-Control": "no-store" },
  };
}
