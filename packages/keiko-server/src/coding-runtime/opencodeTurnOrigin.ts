import { AUTOMATION_ID_PATTERN } from "./opencodeAutomationRows.js";

// The origin Keiko stamps on a runtime user message it dispatched itself (#4491). The prompt body
// stores it as message metadata, so every later reader (the undo boundary, the transcript
// projection) reads the same closed word from the message and never infers it from the text.

/** The prompt metadata key that marks a turn Keiko started to continue the human's request. */
export const OPENCODE_TURN_ORIGIN_METADATA = "keikoTurnOriginV1";

/** The continuations Keiko dispatches on its own; each continues the person's accepted request. */
export const KEIKO_CONTINUATION_ORIGINS = [
  "verification-continuation",
  "delivery-continuation",
  "ask-human-continuation",
] as const;

export type KeikoContinuationOrigin = (typeof KEIKO_CONTINUATION_ORIGINS)[number];

/** The closed origin a runtime message's metadata names; anything else is the person's own message. */
export function keikoContinuationOrigin(metadata: unknown): KeikoContinuationOrigin | undefined {
  if (!isMetadata(metadata)) return undefined;
  const value = metadata[OPENCODE_TURN_ORIGIN_METADATA];
  return KEIKO_CONTINUATION_ORIGINS.find((origin) => origin === value);
}

// OpenCode 2.6.7 delivers a scheduled prompt as a synthetic message in the same session.
// Shell and subagent reports resume an existing prompt. Only an automation starts a new one.
// This is history linkage only, never evidence of consent or authority to run an automation.
export function openCodePromptKind(
  message: Readonly<Record<string, unknown>>,
): "user" | "automation" | "invalid" | undefined {
  if (message.type === "user") return typeof message.text === "string" ? "user" : "invalid";
  if (message.type !== "synthetic") return undefined;
  const metadata = message.metadata;
  if (!isMetadata(metadata) || metadata.source !== "automation") return undefined;
  const row = metadata.automation;
  if (typeof message.text !== "string" || !isMetadata(row)) return "invalid";
  return typeof row.id === "string" && AUTOMATION_ID_PATTERN.test(row.id)
    ? "automation"
    : "invalid";
}

function isMetadata(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keep even a malformed boundary in the window. The projection must reject it before any
// subsequent assistant could be attributed to an earlier turn.
export function isOpenCodePrompt(message: Readonly<Record<string, unknown>>): boolean {
  return openCodePromptKind(message) !== undefined;
}
