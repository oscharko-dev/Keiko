import {
  ASK_HUMAN_KINDS,
  type AskHumanProductSurface,
  type AskHumanWindowCard,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffFetchJson, bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import type { CardDecision, DecisionReceipt } from "./AskHumanCard";

const ROOT = "/api/mcp/ask-human";
const STATES = [
  "open",
  "sent",
  "refused",
  "dismissed",
  "stopped",
  "ended",
] as const satisfies readonly AskHumanWindowCard["state"][];

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function readCard(value: unknown): AskHumanWindowCard | undefined {
  const given = record(value);
  if (given === undefined) return undefined;
  const { requestId, runId, question, why, reference } = given;
  const restart = ["closed", "manual", "saved", "draft", "sent"] as const;
  const recovered = restart.find((key) => key === given.restart);
  const state = STATES.find((item) => item === given.state);
  const kind = ASK_HUMAN_KINDS.find((item) => item === given.kind);
  if (
    typeof requestId !== "string" ||
    typeof runId !== "string" ||
    typeof question !== "string" ||
    typeof why !== "string" ||
    state === undefined ||
    kind === undefined
  )
    return undefined;
  return {
    requestId,
    runId,
    question,
    why,
    state,
    kind,
    ...(recovered === undefined ? {} : { restart: recovered }),
    ...(typeof reference === "string" ? { reference } : {}),
  };
}

export async function windowCard(
  surface: AskHumanProductSurface,
  scopeId: string,
  signal: AbortSignal,
  runId?: string,
): Promise<AskHumanWindowCard | undefined> {
  const response = await bffFetchJson<unknown>(
    `${ROOT}/requests/${surface}/${encodeURIComponent(scopeId)}`,
    { signal },
  );
  const cards = record(response)?.cards;
  if (!Array.isArray(cards)) throw unreadableResponse();
  const raw: readonly unknown[] = cards;
  const decoded = raw.map(readCard);
  if (decoded.includes(undefined)) throw unreadableResponse();
  const scoped = runId === undefined ? decoded : decoded.filter((entry) => entry?.runId === runId);
  const current = scoped.findLast((entry) => entry?.state === "open") ?? scoped.at(-1);
  if (current !== undefined || surface !== "workbench") return current;
  // A fresh run follows a manual send. Only its final receipt survives in the
  // same conversation until that run creates a card of its own.
  return finalReceipt(decoded.at(-1));
}

function finalReceipt(prior: AskHumanWindowCard | undefined): AskHumanWindowCard | undefined {
  return prior?.state === "sent" && prior.restart === "sent" ? prior : undefined;
}

export async function sendDecision(
  surface: AskHumanProductSurface,
  scopeId: string,
  requestId: string,
  decision: CardDecision,
  text: string,
): Promise<DecisionReceipt> {
  const path = `${ROOT}/requests/${surface}/${encodeURIComponent(requestId)}/${decision}`;
  const correlationId = newClientCorrelationId();
  try {
    const reply = await bffFetchJson<unknown>(
      path,
      {
        method: "POST",
        body: JSON.stringify(decision === "send" ? { scopeId, text } : { scopeId }),
      },
      { correlationId },
    );
    if (record(reply)?.accepted !== true) throw unreadableResponse();
    return "accepted";
  } catch (error) {
    reportClientDiagnostic("Ask Human decision could not be completed.", {
      kind: "other",
      errorKind: bffRequestErrorKind(error),
      correlationId: (error instanceof ApiError && error.correlationId) || correlationId,
    });
    return error instanceof ApiError && error.status === 422 ? "rejected" : "unavailable";
  }
}

export async function askHumanSetting(signal?: AbortSignal): Promise<boolean> {
  const response = await bffFetchJson<unknown>(
    `${ROOT}/settings`,
    signal === undefined ? undefined : { signal },
  );
  const enabled = record(response)?.enabled;
  if (typeof enabled !== "boolean") throw unreadableResponse();
  return enabled;
}

export async function updateAskHumanSetting(enabled: boolean): Promise<boolean> {
  const response = await bffFetchJson<unknown>(`${ROOT}/settings`, {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });
  return record(response)?.enabled === enabled;
}

function unreadableResponse(): ApiError {
  return new ApiError("CONTRACT_VALIDATION_FAILED", "Invalid Ask Human response.", 0);
}

export interface SourceCard {
  readonly surface: AskHumanProductSurface;
  readonly scopeId: string;
  readonly requestId: string;
}

/** Browser-only detail and receipts. Neither the answer nor the draft is part of the request. */
export async function savedCardAction(
  { surface, scopeId, requestId }: SourceCard,
  step: "read" | "draft" | "sent" | "release",
  edition?: string,
): Promise<string> {
  const path = `${ROOT}/requests/${surface}/${encodeURIComponent(requestId)}/draft`;
  const result = record(
    await bffFetchJson<unknown>(
      path,
      { method: "POST", body: JSON.stringify({ scopeId, step, edition }) },
      { correlationId: newClientCorrelationId() },
    ),
  );
  if (step === "read" && typeof result?.information === "string") return result.information;
  if (step !== "read" && result?.accepted === true) return "";
  throw unreadableResponse();
}
