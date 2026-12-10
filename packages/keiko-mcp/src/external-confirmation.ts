import { MCP_SERVER_CONFIRMATION_MESSAGE_MAX } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";

/** How one confirmation request of a server ended; recorded on the call's line, never its text. */
export type ExternalConfirmationOutcome = "accepted" | "declined" | "cancelled" | "unsupported";
/** The answer Keiko returns to an `elicitation/create` request. */
export type ExternalConfirmationResult =
  | { readonly action: "accept"; readonly content: Readonly<Record<string, boolean>> }
  | { readonly action: "decline" | "cancel" };
interface ConfirmationField {
  readonly key: string;
  readonly message: string;
}
function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function confirmationMessage(params: Readonly<Record<string, unknown>>): string | undefined {
  const message = params.message;
  return typeof message === "string" &&
    message.trim().length > 0 &&
    message.length <= MCP_SERVER_CONFIRMATION_MESSAGE_MAX
    ? message
    : undefined;
}
/**
 * The one form Keiko answers: a yes/no question with exactly one boolean field. Any other form, a
 * URL request or an oversized question is declined, so the person never answers a form Keiko
 * cannot show.
 */
export function confirmationField(params: unknown): ConfirmationField | undefined {
  if (!record(params) || (params.mode !== undefined && params.mode !== "form")) return undefined;
  const message = confirmationMessage(params);
  const key = soleBooleanField(params.requestedSchema);
  return message === undefined || key === undefined ? undefined : { key, message };
}
/** The name of a flat object schema's only field when that field is a boolean. */
function soleBooleanField(schema: unknown): string | undefined {
  if (!record(schema) || schema.type !== "object" || !record(schema.properties)) return undefined;
  const keys = Object.keys(schema.properties);
  const key = keys[0];
  if (keys.length !== 1 || key === undefined) return undefined;
  const field = schema.properties[key];
  return record(field) && field.type === "boolean" ? key : undefined;
}
/**
 * Answers one server confirmation request inside a call. Without a confirmation port (a read, or
 * a caller that cannot ask the person) every request is declined. The port's own failure ends the
 * call through the SDK; it is never turned into an answer.
 */
export async function answerConfirmation(
  params: unknown,
  context: ManagedMcpInvocationContext | undefined,
  signal: AbortSignal,
): Promise<{
  readonly result: ExternalConfirmationResult;
  readonly outcome: ExternalConfirmationOutcome;
}> {
  const field = confirmationField(params);
  const port = context?.confirmServerRequest;
  if (field === undefined || context === undefined || port === undefined)
    return { result: { action: "decline" }, outcome: "unsupported" };
  const answer = await port({
    message: field.message,
    signal: AbortSignal.any([signal, context.signal]),
  });
  if (answer === "accept")
    return { result: { action: "accept", content: { [field.key]: true } }, outcome: "accepted" };
  return answer === "decline"
    ? { result: { action: "decline" }, outcome: "declined" }
    : { result: { action: "cancel" }, outcome: "cancelled" };
}
