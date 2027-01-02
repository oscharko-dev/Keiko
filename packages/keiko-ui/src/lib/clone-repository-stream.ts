// The streamed repository clone: git's progress frames, the result and a failure. It is loaded
// only when a clone streams, through `cloneRepository` in ./api, never with the first-load shell
// (the initial-page ceiling in scripts/editor-bundle-size.budget.json, #4681). Its runtime imports
// from ./api are no load-order-sensitive cycle: ./api reaches this module only inside a call.
import { isGitCloneKept } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ApiError,
  bffFailure,
  type CloneRepositoryInput,
  type CloneRepositoryOptions,
  type CloneRepositoryProgress,
} from "./api";
import { serverApiError } from "./api-shared-primitives";
import { buildBffHeaders, newClientCorrelationId } from "./bff-correlation";
import type { ProjectResponse } from "./types";

const CLONE_PHASES: ReadonlySet<string> = new Set([
  "preparing",
  "receiving",
  "resolving",
  "checkout",
]);

function cloneProgressOf(value: unknown): CloneRepositoryProgress | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { phase, percent } = value as { phase?: unknown; percent?: unknown };
  if (typeof phase !== "string" || !CLONE_PHASES.has(phase)) return undefined;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined;
  return { phase: phase as CloneRepositoryProgress["phase"], percent };
}

const CLONE_EVENTS: ReadonlySet<string> = new Set(["progress", "redirect", "result", "failure"]);

function cloneStreamEnded(): ApiError {
  return new ApiError("GIT_CLONE_STREAM_ENDED", "The clone answer ended early.", 502);
}

interface CloneFailureBody {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly correlationId?: unknown;
  readonly keptClone?: unknown;
}

function cloneFailureOf(data: { status?: unknown; body?: unknown }): ApiError {
  const { error = {} } = (data.body ?? {}) as { error?: CloneFailureBody };
  const failure = serverApiError(
    typeof error.code === "string" ? error.code : "INTERNAL",
    typeof error.message === "string" ? error.message : "The clone failed.",
    typeof data.status === "number" ? data.status : 500,
  );
  return withFailureFacts(failure, error);
}

/** The failure's correlation id and, for a kept clone, its typed folder, when the body has them. */
function withFailureFacts(failure: ApiError, error: CloneFailureBody): ApiError {
  if (typeof error.correlationId === "string") failure.correlationId = error.correlationId;
  if (isGitCloneKept(error.keptClone)) failure.keptClone = error.keptClone;
  return failure;
}

type CloneListeners = Pick<CloneRepositoryOptions, "onProgress" | "onRedirect">;

function reportRedirect(data: unknown, onRedirect: CloneListeners["onRedirect"]): undefined {
  const { address } = (data ?? {}) as { address?: unknown };
  if (typeof address === "string" && address !== "") onRedirect?.(address);
}

// One stream frame: progress is reported, the result is returned, a failure is thrown.
function readCloneFrame(
  frame: string,
  { onProgress, onRedirect }: CloneListeners,
): ProjectResponse | undefined {
  const lines = frame.split("\n");
  const event = lines
    .find((line) => line.startsWith("event:"))
    ?.slice(6)
    .trim();
  if (!CLONE_EVENTS.has(event ?? "")) return undefined;
  const text = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw cloneStreamEnded();
  }
  if (event === "redirect") return reportRedirect(data, onRedirect);
  if (event === "progress") {
    const progress = cloneProgressOf(data);
    if (progress !== undefined) onProgress?.(progress);
    return undefined;
  }
  const answer = data as { status?: unknown; body?: unknown };
  if (event === "failure") throw cloneFailureOf(answer);
  return answer.body as ProjectResponse;
}

async function readCloneStream(
  body: ReadableStream<Uint8Array>,
  listeners: CloneListeners,
): Promise<ProjectResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done }).replaceAll("\r\n", "\n");
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const result = readCloneFrame(frame, listeners);
        if (result !== undefined) return result;
      }
      if (chunk.done) throw cloneStreamEnded();
    }
  } finally {
    reader.releaseLock();
  }
}

export async function cloneRepositoryStreaming(
  input: CloneRepositoryInput,
  correlationId: string | undefined,
  options: CloneRepositoryOptions,
): Promise<ProjectResponse> {
  // A clone stopped while this module loaded never starts.
  options.signal?.throwIfAborted();
  const path = "/api/repositories/clone";
  const body = JSON.stringify(input);
  const response = await fetch(path, {
    method: "POST",
    body,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    headers: buildBffHeaders(
      { method: "POST", body, headers: { Accept: "text/event-stream" } },
      correlationId ?? newClientCorrelationId(),
    ),
  });
  if (!response.ok) throw await bffFailure(response, "POST", path);
  if (response.body === null) throw cloneStreamEnded();
  return readCloneStream(response.body, options);
}
