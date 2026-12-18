import type { IncomingMessage } from "node:http";
import {
  HELP_ANSWER_HISTORY_TURNS,
  HELP_QUESTION_MAX_CHARS,
  type HelpAnswerRequestWire,
  type HelpAnswerSourceWire,
  type HelpGuideWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  CLIENT_WINDOW_HELP_STEPS_MAX,
  CLIENT_WINDOW_HELP_TOPICS,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { readBoundedRequestBody, RequestBodyTooLargeError } from "./bounded-request-body.js";

// A shipped guide is a few thousand characters; a body far above that is no help question.
const MAX_BODY_BYTES = 256 * 1024;
const MODEL_ID_MAX_CHARS = 512;

type HelpHistoryTurn = HelpAnswerRequestWire["history"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isQuestion(value: unknown): value is string {
  return isText(value) && value.length <= HELP_QUESTION_MAX_CHARS;
}

function helpTopic(value: unknown): HelpAnswerRequestWire["topic"] | undefined {
  return CLIENT_WINDOW_HELP_TOPICS.find((topic) => topic === value);
}

function guideStep(value: unknown): HelpGuideWire["steps"][number] | undefined {
  if (!isRecord(value) || !isText(value.title) || !isText(value.body)) return undefined;
  return { title: value.title, body: value.body };
}

function allOf<T>(value: unknown, read: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(read);
  return items.every((item) => item !== undefined) ? items : undefined;
}

function helpGuide(value: unknown): HelpGuideWire | undefined {
  if (!isRecord(value)) return undefined;
  const { title, lead, note } = value;
  const steps = allOf(value.steps, guideStep);
  if (steps === undefined || steps.length === 0 || steps.length > CLIENT_WINDOW_HELP_STEPS_MAX)
    return undefined;
  if (!isText(title) || !isText(lead) || !isText(note)) return undefined;
  return { title, lead, steps, note };
}

function answerSource(value: unknown, stepCount: number): HelpAnswerSourceWire | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, step } = value;
  if (kind === "note" || kind === "guide" || kind === "none") return { kind };
  return kind === "step" && isStepNumber(step, stepCount) ? { kind, step } : undefined;
}

/** Whether `value` names one of a guide's `stepCount` steps, counted from 1. */
export function isStepNumber(value: unknown, stepCount: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= stepCount;
}

function historyTurn(value: unknown, stepCount: number): HelpHistoryTurn | undefined {
  if (!isRecord(value) || !isQuestion(value.question)) return undefined;
  const source = answerSource(value.source, stepCount);
  if (source === undefined || typeof value.answer !== "string") return undefined;
  return { question: value.question, source, answer: value.answer };
}

function helpHistory(value: unknown, stepCount: number): readonly HelpHistoryTurn[] | undefined {
  const turns = allOf(value, (turn) => historyTurn(turn, stepCount));
  return turns === undefined || turns.length > HELP_ANSWER_HISTORY_TURNS ? undefined : turns;
}

function chosenModel(value: unknown): Pick<HelpAnswerRequestWire, "modelId"> | undefined {
  if (value === undefined) return {};
  return isText(value) && value.length <= MODEL_ID_MAX_CHARS ? { modelId: value } : undefined;
}

function parsedRequest(body: unknown): HelpAnswerRequestWire | undefined {
  if (!isRecord(body)) return undefined;
  const { uiLanguage, question } = body;
  const topic = helpTopic(body.topic);
  const guide = helpGuide(body.guide);
  const model = chosenModel(body.modelId);
  if (topic === undefined || guide === undefined || model === undefined) return undefined;
  const history = helpHistory(body.history, guide.steps.length);
  if (history === undefined || !isQuestion(question)) return undefined;
  if (uiLanguage !== "en" && uiLanguage !== "de") return undefined;
  return { topic, uiLanguage, guide, question, history, ...model };
}

/** The help question a browser sent, or `undefined` when the body is not one. */
export async function readHelpAnswerRequest(
  req: IncomingMessage,
  signal: AbortSignal,
): Promise<HelpAnswerRequestWire | undefined> {
  try {
    return parsedRequest(JSON.parse(await readBoundedRequestBody(req, MAX_BODY_BYTES, signal)));
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
