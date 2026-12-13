import type {
  HelpAnswerRequestWire,
  HelpAnswerResponseWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { CLIENT_WINDOW_HELP_TOPICS } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { GatewayError, TimeoutError } from "@oscharko-dev/keiko-model-gateway";
import { activityLogErrorKind } from "@oscharko-dev/keiko-model-gateway/internal/observability";
import { RequestBodyCancelledError } from "./bounded-request-body.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { currentContentRedactor, withChatContentPolicy } from "./content-redactor.js";
import {
  captureConversationReadinessAdmission,
  conversationModelNotReadyResult,
  mappedConversationReadinessError,
  withConversationReadinessAdmission,
} from "./conversation-readiness-admission.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { currentConversationReady, currentGatewayConfig, type UiHandlerDeps } from "./deps.js";
import { emitGatewayErrorDiagnostic } from "./gateway-error-diagnostic.js";
import { inUseConversationModelId } from "./gateway-readiness.js";
import { gatewayRouteDeadlineMs } from "./gateway-route-deadline.js";
import { gatewayErrorStatus } from "./grounded-gateway-error-status.js";
import { helpAnswerModelRequest, readHelpAnswer } from "./help-answer-prompt.js";
import { readHelpAnswerRequest } from "./help-answer-request.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";

/**
 * Answers a question about one help guide from that guide alone (#4654). The person's chat model gets
 * the guide, the question and the last questions of this orb session, and no tools: the route reaches
 * no workspace, file, memory, connector or chat record, so a question phrased as an instruction stays
 * a question (ADR-0108). Spend counts against the Model Gateway's ceiling like any other call.
 */

const OUTCOMES = [
  "answered",
  "not-covered",
  "invalid-request",
  "model-unavailable",
  "model-failed",
  "unusable-answer",
  "cancelled",
] as const;
type HelpAnswerOutcome = (typeof OUTCOMES)[number];

const HELP_ANSWER_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "help.answer.completed",
  category: "process",
  owner: "keiko-server",
  emitter: "help-answer-routes.recordHelpAnswer",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: OUTCOMES,
    },
    helpTopic: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: CLIENT_WINDOW_HELP_TOPICS,
    },
    sourceKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["step", "note", "guide", "none"],
    },
    sourceStep: { type: "integer", dataClass: "count", required: false },
    helpStepCount: { type: "integer", dataClass: "count", required: false },
    historyTurnCount: { type: "integer", dataClass: "count", required: false },
    durationMs: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["help-answer"],
  proofIds: ["help.answer.completed.emitted-line"],
  releaseImpact: "minor",
});

/** What one question's line says: the guide's topic and size, the answer's source, never any text. */
interface HelpAnswerLog {
  readonly outcome: HelpAnswerOutcome;
  readonly errorKind?: ActivityLogErrorKind | undefined;
  readonly response?: HelpAnswerResponseWire | undefined;
}

interface HelpQuestion {
  readonly deps: UiHandlerDeps;
  readonly correlationId: string;
  readonly startedAt: number;
}

function requestFields(request: HelpAnswerRequestWire): Readonly<Record<string, string | number>> {
  return {
    helpTopic: request.topic,
    helpStepCount: request.guide.steps.length,
    historyTurnCount: request.history.length,
  };
}

function sourceFields({
  source,
}: HelpAnswerResponseWire): Readonly<Record<string, string | number>> {
  return source.kind === "step"
    ? { sourceKind: source.kind, sourceStep: source.step }
    : { sourceKind: source.kind };
}

function recordHelpAnswer(
  { deps, correlationId, startedAt }: HelpQuestion,
  request: HelpAnswerRequestWire | undefined,
  { outcome, errorKind, response }: HelpAnswerLog,
): void {
  deps.activityLog?.write(
    activityLogEvent(
      HELP_ANSWER_OPERATION,
      {
        correlationId,
        // A person who closed the orb or asked anew cancelled the question; that is no failure.
        level: errorKind === undefined || outcome === "cancelled" ? "info" : "warn",
        ...(errorKind === undefined ? {} : { errorKind }),
      },
      {
        outcome,
        ...(request === undefined ? {} : requestFields(request)),
        ...(response === undefined ? {} : sourceFields(response)),
        durationMs: Math.max(0, Date.now() - startedAt),
      },
    ),
  );
}

/** Aborts once the browser left before the answer was written: the orb closed or asked anew. */
function browserGone(ctx: RouteContext): AbortSignal {
  const controller = new AbortController();
  ctx.res.once("close", () => {
    if (!ctx.res.writableEnded) controller.abort();
  });
  return controller.signal;
}

function cancelledResult(
  question: HelpQuestion,
  request: HelpAnswerRequestWire | undefined,
): RouteResult {
  recordHelpAnswer(question, request, { outcome: "cancelled", errorKind: "cancelled" });
  return {
    status: 499,
    body: errorBody("REQUEST_CANCELLED", "The question was cancelled.", question.correlationId),
  };
}

/** The model selected in Chat while it is active, otherwise the active model Chat would take. */
function activeChatModelId(deps: UiHandlerDeps, chosen: string | undefined): string | undefined {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return undefined;
  if (chosen !== undefined && currentConversationReady(deps, chosen)) return chosen;
  const elected = inUseConversationModelId(deps, config);
  return elected !== undefined && currentConversationReady(deps, elected) ? elected : undefined;
}

interface HelpModel {
  readonly modelId: string;
  readonly call: NonNullable<ReturnType<UiHandlerDeps["modelPortFactory"]>>["call"];
  readonly deadlineMs: number;
}

function helpModel(deps: UiHandlerDeps, chosen: string | undefined): HelpModel | undefined {
  const modelId = activeChatModelId(deps, chosen);
  const config = currentGatewayConfig(deps);
  if (modelId === undefined || config === undefined) return undefined;
  const model = deps.modelPortFactory(modelId);
  const admission = captureConversationReadinessAdmission(deps, modelId);
  if (model === undefined || "status" in admission) return undefined;
  const admitted = withConversationReadinessAdmission(
    withChatContentPolicy(deps, model),
    modelId,
    admission,
    deps,
  );
  return {
    modelId,
    call: admitted.call,
    deadlineMs: gatewayRouteDeadlineMs(config, modelId, ["buffered"]),
  };
}

function modelUnavailable(question: HelpQuestion, request: HelpAnswerRequestWire): RouteResult {
  recordHelpAnswer(question, request, { outcome: "model-unavailable", errorKind: "unavailable" });
  return conversationModelNotReadyResult();
}

function modelFailure(
  question: HelpQuestion,
  request: HelpAnswerRequestWire,
  error: unknown,
): RouteResult {
  const { correlationId } = question;
  const notReady = mappedConversationReadinessError(error);
  if (notReady !== undefined) return modelUnavailable(question, request);
  recordHelpAnswer(question, request, {
    outcome: "model-failed",
    errorKind: activityLogErrorKind(error),
  });
  const message = "The model could not answer the question.";
  return error instanceof GatewayError
    ? { status: gatewayErrorStatus(error), body: errorBody(error.code, message, correlationId) }
    : { status: 502, body: errorBody("GATEWAY_ERROR", message, correlationId) };
}

function unusableAnswer(question: HelpQuestion, request: HelpAnswerRequestWire): RouteResult {
  recordHelpAnswer(question, request, {
    outcome: "unusable-answer",
    errorKind: "validation-failed",
  });
  return {
    status: 502,
    body: errorBody(
      "HELP_ANSWER_UNUSABLE",
      "The model's reply did not name its source in the guide.",
      question.correlationId,
    ),
  };
}

/** The answer under the deployment's content projection, like every model text a person reads. */
function projectedAnswer(
  deps: UiHandlerDeps,
  response: HelpAnswerResponseWire,
): HelpAnswerResponseWire {
  const answer = currentContentRedactor(deps)(response.answer);
  return { source: response.source, answer: typeof answer === "string" ? answer : "" };
}

async function answerQuestion(
  question: HelpQuestion,
  request: HelpAnswerRequestWire,
  gone: AbortSignal,
): Promise<RouteResult> {
  const { deps, correlationId } = question;
  const model = helpModel(deps, request.modelId);
  if (model === undefined) return modelUnavailable(question, request);
  const deadline = AbortSignal.timeout(model.deadlineMs);
  let response: HelpAnswerResponseWire | undefined;
  try {
    const reply = await model.call(
      helpAnswerModelRequest(request, model.modelId, correlationId),
      AbortSignal.any([gone, deadline]),
    );
    response = readHelpAnswer(reply, request.guide.steps.length);
  } catch (error) {
    if (gone.aborted) return cancelledResult(question, request);
    // The backstop behind the gateway's own budget surfaces as a cancellation nobody asked for.
    const failure = deadline.aborted ? new TimeoutError("The help answer timed out.") : error;
    emitGatewayErrorDiagnostic(deps, failure, correlationId, "help.answer", "help-answer.model");
    return modelFailure(question, request, failure);
  }
  if (response === undefined) return unusableAnswer(question, request);
  recordHelpAnswer(question, request, {
    outcome: response.source.kind === "none" ? "not-covered" : "answered",
    response,
  });
  return { status: 200, body: projectedAnswer(deps, response) };
}

export async function handleHelpAnswer(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return {
      status: 404,
      body: errorBody("NOT_FOUND", "Help answers are unavailable.", ctx.correlationId),
    };
  const question: HelpQuestion = {
    deps,
    correlationId: correlationIdOrUnknown(ctx.correlationId),
    startedAt: Date.now(),
  };
  const gone = browserGone(ctx);
  let request: HelpAnswerRequestWire | undefined;
  try {
    request = await readHelpAnswerRequest(ctx.req, gone);
  } catch (error) {
    if (error instanceof RequestBodyCancelledError) return cancelledResult(question, undefined);
    throw error;
  }
  if (request !== undefined) return await answerQuestion(question, request, gone);
  recordHelpAnswer(question, undefined, {
    outcome: "invalid-request",
    errorKind: "invalid-request",
  });
  return {
    status: 400,
    body: errorBody("INVALID_REQUEST", "The help question is invalid.", question.correlationId),
  };
}
