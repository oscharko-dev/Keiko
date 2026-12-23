import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { MalformedToolCallError } from "@oscharko-dev/keiko-security/errors/gateway";
import { ToolCatalogError } from "@oscharko-dev/keiko-tool-catalog";
import { redactContent } from "@oscharko-dev/keiko-security";
import { parsesAsJson } from "./normalize.js";
import { logCorrelationId, type ModelGatewayLogSink } from "./observability.js";
import type { NormalizedResponse, NormalizedToolCall } from "./types.js";

/**
 * A model that names a tool it was not offered, or sends arguments the tool does not take, made a
 * mistake it can correct. The gateway asks again on its own while nothing was delivered. Where it
 * cannot, because answer text already went out or its attempts are used up, the answer goes to the
 * coding runtime with the mistaken call in it, as in standalone OpenCode: the runtime answers the
 * model with a refused tool result and the turn goes on (ADR-0003). Nothing is executed for it: an
 * unoffered name has no tool behind it, and every Keiko tool validates its arguments again on the
 * host. Only an advertisement whose runtime answers such calls offers this (`handBackCalls`).
 */
const HANDED_BACK_ANSWERS = new WeakMap<Error, () => NormalizedResponse | undefined>();

/** Keeps the answer a rejected call can be handed back with, built only when it is needed. */
export function retainHandBack(error: unknown, answer: () => NormalizedResponse | undefined): void {
  if (error instanceof MalformedToolCallError) HANDED_BACK_ANSWERS.set(error, answer);
}

/** The answer to hand to the runtime in place of this terminal rejection, when there is one. */
export function handedBackAnswer(error: unknown): NormalizedResponse | undefined {
  return error instanceof Error ? HANDED_BACK_ANSWERS.get(error)?.() : undefined;
}

const TOOL_CATALOG_HANDED_BACK_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.tool-catalog.handed-back",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "toolCallHandBack.handBackCalls",
  fields: {
    projectionDigest: { type: "string", dataClass: "digest", required: true, maxLength: 128 },
    // Every call of the answer, then the mistaken ones by what was wrong. Counts only: the names and
    // arguments are model text and stay out of the log.
    toolCount: { type: "integer", dataClass: "count", required: true },
    unofferedCount: { type: "integer", dataClass: "count", required: true },
    invalidArgumentsCount: { type: "integer", dataClass: "count", required: true },
    unparsedArgumentsCount: { type: "integer", dataClass: "count", required: true },
    oversizedArgumentsCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-tool-catalog"],
  proofIds: ["gateway.tool-catalog.handed-back.emitted-line"],
  releaseImpact: "patch",
});

type ToolCallMistake = "unoffered" | "invalid-arguments" | "unparsed-arguments" | "oversized";

const RUNTIME_TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
/** Stands in for a name no runtime can carry; no advertisement ever offers it. */
const UNREADABLE_TOOL_NAME = "unreadable_tool_name";
const OVERSIZED_ARGUMENTS =
  "The arguments of this tool call are larger than one call may carry. Split the work into smaller calls.";
/** The longest unreadable argument text worth sending on; the runtime quotes only its start. */
const UNPARSED_ARGUMENT_CHARS_MAX = 4096;

/** What the model got wrong, or undefined for a rejection that is no mistake of the model. */
function mistakeOf(error: unknown): ToolCallMistake | undefined {
  const cause = error instanceof MalformedToolCallError ? error.cause : undefined;
  if (!(cause instanceof ToolCatalogError)) return undefined;
  if (cause.reason === "invalid-identity") return "unoffered";
  if (cause.reason === "invalid-shape") return "invalid-arguments";
  return cause.reason === "input-bound" ? "oversized" : undefined;
}

function runtimeName(name: string): string {
  return RUNTIME_TOOL_NAME.test(name) ? name : UNREADABLE_TOOL_NAME;
}

// The text stays unreadable as JSON whatever was cut or redacted, so it can never become arguments.
function unparsedText(text: string, secrets: readonly string[]): string {
  const shown = redactContent(text, "redact", secrets).slice(0, UNPARSED_ARGUMENT_CHARS_MAX);
  return parsesAsJson(shown) ? `invalid arguments: ${shown}` : shown;
}

interface HandedBackCall {
  readonly call: NormalizedToolCall;
  readonly mistake: ToolCallMistake | undefined;
}

function handBackCall(
  call: NormalizedToolCall,
  bind: (call: NormalizedToolCall) => NormalizedToolCall,
  secrets: readonly string[],
): HandedBackCall {
  const { id, unparsedArguments } = call;
  const name = runtimeName(call.name);
  if (unparsedArguments !== undefined) {
    const text = unparsedText(unparsedArguments, secrets);
    return {
      call: Object.freeze({ id, name, arguments: {}, unparsedArguments: text }),
      mistake: "unparsed-arguments",
    };
  }
  try {
    return { call: bind(call), mistake: undefined };
  } catch (error) {
    const mistake = mistakeOf(error);
    if (mistake === undefined) throw error;
    const oversized = mistake === "oversized" ? { unparsedArguments: OVERSIZED_ARGUMENTS } : {};
    return {
      call: Object.freeze({
        id,
        name,
        arguments: mistake === "oversized" ? {} : call.arguments,
        ...oversized,
      }),
      mistake,
    };
  }
}

/**
 * The calls as the runtime gets them: a valid one bound as ever, a mistaken one by name with the
 * arguments the model sent. `bind` must write no log line of its own, because the first pass already
 * wrote each rejection. Undefined when a call was refused for anything but the model's mistake.
 */
export function handBackCalls(
  calls: readonly NormalizedToolCall[],
  options: {
    readonly bind: (call: NormalizedToolCall) => NormalizedToolCall;
    readonly secrets: readonly string[];
    readonly projectionDigest: string;
    readonly log: ModelGatewayLogSink;
  },
): readonly NormalizedToolCall[] | undefined {
  let handed: readonly HandedBackCall[];
  try {
    handed = calls.map((call) => handBackCall(call, options.bind, options.secrets));
  } catch (error) {
    // An expired offer or a changed projection stays the terminal rejection it was; the caller
    // surfaces the original failure, whose rejection line is already written.
    if (error instanceof MalformedToolCallError) return undefined;
    throw error;
  }
  const count = (mistake: ToolCallMistake): number =>
    handed.filter((entry) => entry.mistake === mistake).length;
  const correlationId = logCorrelationId(options.log);
  options.log.write(
    activityLogEvent(
      TOOL_CATALOG_HANDED_BACK_OPERATION,
      { level: "warn", ...(correlationId === undefined ? {} : { correlationId }) },
      {
        projectionDigest: options.projectionDigest,
        toolCount: handed.length,
        unofferedCount: count("unoffered"),
        invalidArgumentsCount: count("invalid-arguments"),
        unparsedArgumentsCount: count("unparsed-arguments"),
        oversizedArgumentsCount: count("oversized"),
      },
    ),
  );
  return Object.freeze(handed.map((entry) => entry.call));
}
