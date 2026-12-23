import {
  GATEWAY_NATIVE_ADVERTISEMENT_CAPTURE_BYTES,
  GATEWAY_NATIVE_EXACT_CONTENT_TOOLS,
  isGatewayNativeToolAdvertisement,
  isGatewayMappedMcpToolName,
  isGatewayMappedWindowsShell,
  toolArgumentLimitsByToolName,
  type GatewayNativeToolAdvertisement,
  type GatewayToolAdvertisement,
  type GatewayToolCatalogAdvertisement,
  type ToolInvocationBinding,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { providerToolSchema } from "./provider-tool-schema.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GENERIC_TOOL_ARGUMENT_LIMITS,
  TOOL_CATALOG_LIMITS,
  toolArgumentLimits,
  type ToolArgumentLimits,
  type ToolResultReason,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  captureCatalogJson,
  captureCatalogBinding,
  captureCatalogEnvelope,
  createToolInvocationNormalizer,
  OPENCODE_NATIVE_EXTENSION_DEFINITIONS,
  ToolCatalogError,
  type CatalogFailureReason,
  type ToolInvocationNormalizer,
  type ToolNameResolution,
  type CatalogSchemaMismatch,
} from "@oscharko-dev/keiko-tool-catalog";
import {
  MalformedToolCallError,
  type PartialStreamUsage,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  statedExpectations,
  toolSchemaCorrectionMessage,
  type GatewayToolCallRepair,
} from "./toolSchemaCorrection.js";
import { markdownCodeRanges } from "@oscharko-dev/keiko-contracts/runtime/citation-markers";
import { isDeepFrozen } from "@oscharko-dev/keiko-contracts/runtime/deep-freeze";
import type {
  GatewayRequest,
  NormalizedResponse,
  NormalizedToolCall,
  ToolDefinition,
} from "./types.js";
import { isUsableToolCallId } from "./normalize.js";
import { logCorrelationId, resolveLogSink, type ModelGatewayLogSink } from "./observability.js";
import { handBackCalls } from "./toolCallHandBack.js";

const TOOL_CATALOG_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.tool-catalog.rejected",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "toolCatalogBridge.recordAndReject",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["projection", "response"],
    },
    transport: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["assistant-text"],
    },
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["invalid"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "unknown-tool",
        "unoffered-tool",
        "ambiguous-alias",
        "invalid-arguments",
        "version-mismatch",
        "projection-mismatch",
        "unsupported-capability",
        "cursor-invalid",
        "cursor-expired",
        "cursor-replayed",
        "workspace-stale",
        "consumer-stale",
        "replay-conflict",
        "recovery-required",
      ],
    },
    canonicalToolId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 256,
    },
    contractVersion: { type: "integer", dataClass: "count", required: false },
    catalogReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "invalid-shape",
        "input-bound",
        "invalid-identity",
        "duplicate-identity",
        "invalid-schema",
        "unsupported-schema",
        "ambiguous-effects",
        "missing-bounds",
        "unsupported-dialect",
        "unrepresentable-projection",
        "incompatible-version",
        "invalid-compatibility",
        "expired-compatibility",
        "result-contract-failed",
      ],
    },
    missingRequired: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 64,
    },
    missingRequiredCount: { type: "integer", dataClass: "count", required: false },
    invalidPaths: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 64,
    },
    invalidPathCount: { type: "integer", dataClass: "count", required: false },
    unexpectedPropertyCount: { type: "integer", dataClass: "count", required: false },
    droppedPathCount: { type: "integer", dataClass: "count", required: false },
    // What the correction told the model (#4357): how many properties' rules it stated, and whether
    // the list was cut at a cap. Counts only, never a rule, a path or a value.
    statedExpectationCount: { type: "integer", dataClass: "count", required: false },
    expectationsTruncated: { type: "boolean", dataClass: "closed-enum", required: false },
    // A call to a name the round did not offer (#4357): what the name was, never its text. The class
    // is closed; length and a short digest let a log be matched against a known name afterwards.
    unofferedNameClass: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["folds-to-several", "known-not-offered", "unknown"],
    },
    calledNameLength: { type: "integer", dataClass: "count", required: false },
    calledNameDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["gateway-tool-catalog"],
  proofIds: ["gateway.tool-catalog.rejected.emitted-line"],
  releaseImpact: "patch",
});

const TOOL_CATALOG_NATIVE_PASSTHROUGH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.tool-catalog.native-passthrough",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "toolCatalogBridge.bindCall",
  fields: {
    projectionDigest: { type: "string", dataClass: "digest", required: true, maxLength: 128 },
    toolCount: { type: "integer", dataClass: "count", required: true },
    // A native call naming a tool the request did not offer (#3897): the producer answers it.
    unofferedCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-tool-catalog"],
  proofIds: ["gateway.tool-catalog.native-passthrough.emitted-line"],
  releaseImpact: "patch",
});

const TOOL_CATALOG_CALL_BOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.tool-catalog.call-bound",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "toolCatalogBridge.bindCall",
  fields: {
    projectionDigest: { type: "string", dataClass: "digest", required: true, maxLength: 128 },
    toolCount: { type: "integer", dataClass: "count", required: true },
    // Present only when the called name was not an offered alias but equalled exactly one after the
    // single spelling fold (dots and hyphens to underscores) and was bound to it (#4357).
    nameResolution: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["folded"],
    },
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-tool-catalog"],
  proofIds: ["gateway.tool-catalog.call-bound.emitted-line"],
  releaseImpact: "patch",
});

const TOOL_CATALOG_PROJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.tool-catalog.projected",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "toolCatalogBridge.prepare",
  fields: {
    projectionDigest: { type: "string", dataClass: "digest", required: true, maxLength: 128 },
    toolCount: { type: "integer", dataClass: "count", required: true },
    compatibility: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["bound", "native"],
    },
    offerRemainingMs: { type: "number", dataClass: "duration", required: true },
  },
  causal: "none",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-tool-catalog"],
  proofIds: ["gateway.tool-catalog.projected.emitted-line"],
  releaseImpact: "patch",
});

function toolCatalogEnvelope(
  log: ModelGatewayLogSink,
  level: "info" | "warn",
  errorKind?: "validation-failed",
): {
  readonly level: "info" | "warn";
  readonly correlationId?: string;
  readonly errorKind?: "validation-failed";
} {
  const correlationId = logCorrelationId(log);
  return {
    level,
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(errorKind === undefined ? {} : { errorKind }),
  };
}

export class GatewayToolCatalogError extends MalformedToolCallError {
  readonly #aliasCorrection: string | undefined;
  readonly status = "invalid";
  override readonly retryable: boolean;
  constructor(
    readonly reason: ToolResultReason<"invalid">,
    cause?: unknown,
    retryable = false,
    readonly repair?: GatewayToolCallRepair | undefined,
    aliasCorrection?: string,
    /** Set when the call named a tool this round did not offer: the turn can say so to a person. */
    readonly unofferedName?: UnofferedNameClass,
  ) {
    super(`catalog tool request ${reason}`);
    this.#aliasCorrection = aliasCorrection;
    this.retryable = retryable;
    if (cause !== undefined) this.cause = cause;
  }
  hasCorrection(): boolean {
    return this.#aliasCorrection !== undefined || this.repair !== undefined;
  }

  /** The body-free correction the model receives for this rejection; undefined when none applies. */
  correction(): string | undefined {
    return this.#aliasCorrection ?? toolSchemaCorrectionMessage(this.repair);
  }
}

export type { GatewayToolCallRepair } from "./toolSchemaCorrection.js";
export interface GatewayToolCatalogBridge {
  readonly assertNativeTransport: (response: NormalizedResponse) => void;
  readonly bindCalls: (calls: readonly NormalizedToolCall[]) => readonly NormalizedToolCall[];
  readonly tools: readonly ToolDefinition[];
  readonly bind: (call: NormalizedToolCall) => NormalizedToolCall;
  /**
   * True when `alias` is offered as the governed changeset edit (#4009). Its arguments are matched
   * against and written to workspace files byte for byte, so the adapter scrubs only the configured
   * provider literals from them. Resolved through the catalog identity, never the alias spelling.
   */
  readonly isExactContentTool: (alias: string) => boolean;
  /**
   * The calls for a runtime that answers the model's mistaken calls itself (`toolCallHandBack.ts`).
   * Undefined when this advertisement has no such runtime, or when a call was refused for anything
   * but a mistake of the model.
   */
  readonly handBackCalls: (
    calls: readonly NormalizedToolCall[],
    secrets: readonly string[],
  ) => readonly NormalizedToolCall[] | undefined;
}

/** A bridge before the hand-back is added: what one transport binds. */
type TransportBridge = Omit<GatewayToolCatalogBridge, "handBackCalls">;

/** The one governed tool whose arguments are workspace file content, consumed byte for byte. */
const EXACT_CONTENT_TOOL_ID = "keiko.changeset.edit";

function isExactContentTool(
  normalizer: ToolInvocationNormalizer | undefined,
  alias: string,
): boolean {
  return (
    normalizer?.binding.projection.tools.some(
      (tool) => tool.alias === alias && tool.toolRef.canonicalId === EXACT_CONTENT_TOOL_ID,
    ) === true
  );
}

/** Retains counts the provider reported before its semantically invalid tool call was rejected. */
export function retainMeasuredCatalogFailureUsage(error: unknown, usage: PartialStreamUsage): void {
  if (!(error instanceof GatewayToolCatalogError) || error.partialUsage !== undefined) return;
  error.partialUsage = usage;
}
function requireBridge(value: boolean, reason: ToolResultReason<"invalid">): asserts value {
  if (!value) throw new GatewayToolCatalogError(reason);
}
function dataField(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) return undefined;
  requireBridge("value" in descriptor && descriptor.enumerable === true, "projection-mismatch");
  return descriptor.value as unknown;
}
const BOUND_ADVERTISEMENT_KEYS = ["kind", "catalog", "projection", "offered"];
function frozenObject(value: unknown): object | undefined {
  return typeof value === "object" && value !== null && isDeepFrozen(value) ? value : undefined;
}
/**
 * A bound advertisement whose catalog and projection are deeply frozen cannot change while the
 * provider works, so only its small offer is captured anew; the catalog keeps its identity and the
 * invocation binding reuses its earlier verification. Copying the whole catalog on every round made
 * a long Chat tool turn copy and re-verify every descriptor dozens of times (#4173).
 */
function frozenBoundAdvertisement(input: unknown): GatewayToolCatalogAdvertisement | undefined {
  if (typeof input !== "object" || input === null || dataField(input, "kind") !== "bound")
    return undefined;
  if (
    Reflect.ownKeys(input).length !== BOUND_ADVERTISEMENT_KEYS.length ||
    !BOUND_ADVERTISEMENT_KEYS.every((key) => Object.hasOwn(input, key))
  )
    return undefined;
  const catalog = frozenObject(dataField(input, "catalog"));
  const projection = frozenObject(dataField(input, "projection"));
  if (catalog === undefined || projection === undefined) return undefined;
  const offered = captureCatalogEnvelope(dataField(input, "offered"));
  return Object.freeze({
    kind: "bound",
    catalog,
    projection,
    offered,
  }) as unknown as GatewayToolCatalogAdvertisement;
}

/**
 * A native advertisement carries the runtime's whole tool set under its own byte contract; a bound
 * catalog is captured with the one binding capture the tool selection is admitted with, each part
 * under its own per-call budget (#3897 review).
 */
function captureAdvertisementValue(input: unknown): unknown {
  const kind = typeof input === "object" && input !== null ? dataField(input, "kind") : undefined;
  if (kind === "native")
    return captureCatalogJson(input, GATEWAY_NATIVE_ADVERTISEMENT_CAPTURE_BYTES);
  return kind === "bound" ? captureCatalogBinding(input) : captureCatalogEnvelope(input);
}

function capturedRuntimeAdvertisement(input: object): GatewayToolCatalogAdvertisement | undefined {
  const hasMcp = Object.hasOwn(input, "runtimeMcpTools");
  const hasShell = Object.hasOwn(input, "runtimeWindowsShell");
  if (!hasMcp && !hasShell) return undefined;
  requireBridge(
    Reflect.ownKeys(input).length ===
      BOUND_ADVERTISEMENT_KEYS.length + Number(hasMcp) + Number(hasShell) &&
      BOUND_ADVERTISEMENT_KEYS.every((key) => Object.hasOwn(input, key)),
    "projection-mismatch",
  );
  const mapped = capturedAdvertisement(
    Object.fromEntries(BOUND_ADVERTISEMENT_KEYS.map((key) => [key, dataField(input, key)])),
  );
  requireBridge(mapped.kind === "bound", "projection-mismatch");
  const capture = (key: string): GatewayNativeToolAdvertisement => {
    const value = captureAdvertisementValue(dataField(input, key));
    requireBridge(isGatewayNativeToolAdvertisement(value), "projection-mismatch");
    return value;
  };
  return Object.freeze({
    ...mapped,
    ...(hasMcp ? { runtimeMcpTools: capture("runtimeMcpTools") } : {}),
    ...(hasShell ? { runtimeWindowsShell: capture("runtimeWindowsShell") } : {}),
  });
}

function capturedAdvertisement(input: unknown): GatewayToolAdvertisement {
  if (typeof input === "object" && input !== null) {
    const extended = capturedRuntimeAdvertisement(input);
    if (extended !== undefined) return extended;
  }
  const frozen = frozenBoundAdvertisement(input);
  if (frozen !== undefined) return frozen;
  const value = captureAdvertisementValue(input);
  requireBridge(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "projection-mismatch",
  );
  const object = value as Readonly<Record<string, unknown>>;
  if (object.kind === "native") {
    requireBridge(isGatewayNativeToolAdvertisement(object), "projection-mismatch");
    return object;
  }
  requireBridge(
    object.kind === "bound" &&
      Object.keys(object).length === BOUND_ADVERTISEMENT_KEYS.length &&
      BOUND_ADVERTISEMENT_KEYS.every((key) => Object.hasOwn(object, key)),
    "projection-mismatch",
  );
  return object as unknown as GatewayToolCatalogAdvertisement;
}

/**
 * The native OpenCode advertisement (#3897) is transport data end to end: its definitions go to
 * the provider verbatim and every returned call is handed back by name, bounded and unexpired,
 * never bound to a Keiko handler. OpenCode executes it under the server-owned permission policy.
 */
function nativeBridge(
  advertisement: GatewayNativeToolAdvertisement,
  now: () => number,
  log: ModelGatewayLogSink,
): TransportBridge {
  const tools: readonly ToolDefinition[] = Object.freeze(
    advertisement.tools.map((tool) =>
      Object.freeze({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }),
    ),
  );
  const exactContent = new Set(GATEWAY_NATIVE_EXACT_CONTENT_TOOLS);
  return Object.freeze({
    tools,
    assertNativeTransport: (response: NormalizedResponse): void => {
      assertNativeTransport(response, tools, log);
    },
    bind: (call: NormalizedToolCall): NormalizedToolCall =>
      bindCall(undefined, call, now, log, advertisement),
    bindCalls: (calls: readonly NormalizedToolCall[]): readonly NormalizedToolCall[] =>
      bindCalls(undefined, calls, now, log, advertisement),
    isExactContentTool: (alias: string): boolean => exactContent.has(alias),
  });
}

/** Native extensions retain their exact pinned schemas and never become managed handlers. */
function nativeExtensionTools(normalizer: ToolInvocationNormalizer): readonly ToolDefinition[] {
  return normalizer.binding.projection.nativeExtensions.map((extension) => {
    const definition = OPENCODE_NATIVE_EXTENSION_DEFINITIONS.find(
      (entry) =>
        `${entry.alias}@${String(entry.contractVersion)}` ===
        `${extension.alias}@${String(extension.contractVersion)}`,
    );
    if (definition === undefined) throw new TypeError("Missing native extension definition");
    return Object.freeze({
      name: definition.alias,
      description: definition.description,
      parameters: definition.inputSchema,
    });
  });
}
function isCodeModeProjection(normalizer: ToolInvocationNormalizer): boolean {
  return isNativeExtensionAlias(normalizer, "execute");
}
function definitions(normalizer: ToolInvocationNormalizer, now: number): readonly ToolDefinition[] {
  const tools = normalizer.tools(now);
  requireBridge(
    tools.every((tool) => tool.inputSchema.type === "object"),
    "unsupported-capability",
  );
  return Object.freeze([
    ...(isCodeModeProjection(normalizer) ? [] : tools).map((tool) => {
      const advertised = providerToolSchema(tool.inputSchema, tool.description);
      return Object.freeze({
        name: tool.alias,
        description: advertised.description,
        parameters: advertised.parameters,
      });
    }),
    ...nativeExtensionTools(normalizer),
  ]);
}
/** A native extension is transport data (ADR-0175 D2): no binder invocation, no handler call. */
function isNativeExtensionAlias(normalizer: ToolInvocationNormalizer, alias: string): boolean {
  return normalizer.binding.projection.nativeExtensions.some(
    (extension) => extension.alias === alias,
  );
}

function normalizerFor(
  advertisement: GatewayToolCatalogAdvertisement,
  wallNow: (() => number) | undefined,
): ToolInvocationNormalizer {
  const binding: ToolInvocationBinding = {
    catalog: advertisement.catalog,
    projection: advertisement.projection,
    offered: advertisement.offered,
  };
  return createToolInvocationNormalizer(binding, wallNow);
}
/**
 * The argument ceilings the call is captured under: the changeset ceilings for the governed
 * changeset edit and for the native file-content tools, the generic ones for everything else. The
 * name is read without running an accessor; anything unreadable is captured (and rejected) under the
 * generic ceilings.
 */
function callArgumentLimits(
  input: NormalizedToolCall,
  normalizer: ToolInvocationNormalizer | undefined,
  native: GatewayNativeToolAdvertisement | undefined,
): ToolArgumentLimits {
  const descriptor =
    typeof input === "object" ? Object.getOwnPropertyDescriptor(input, "name") : undefined;
  const name: unknown = descriptor !== undefined && "value" in descriptor ? descriptor.value : null;
  if (typeof name !== "string") return GENERIC_TOOL_ARGUMENT_LIMITS;
  if (native !== undefined) return toolArgumentLimitsByToolName(name);
  const tool = normalizer?.binding.projection.tools.find((entry) => entry.alias === name);
  return tool === undefined
    ? GENERIC_TOOL_ARGUMENT_LIMITS
    : toolArgumentLimits(tool.toolRef.canonicalId);
}
function captureCall(
  input: NormalizedToolCall,
  normalizer: ToolInvocationNormalizer | undefined,
  native: GatewayNativeToolAdvertisement | undefined,
): NormalizedToolCall {
  const object = captureCatalogJson(
    input,
    undefined,
    callArgumentLimits(input, normalizer, native),
  ) as Readonly<Record<string, unknown>>;
  requireBridge(
    Object.keys(object).length === 3 &&
      ["id", "name", "arguments"].every((key) => Object.hasOwn(object, key)),
    "invalid-arguments",
  );
  requireBridge(
    isUsableToolCallId(object.id) && typeof object.name === "string",
    "invalid-arguments",
  );
  return object as unknown as NormalizedToolCall;
}
interface CatalogRejectionDetails {
  readonly transport?: "assistant-text";
  readonly canonicalToolId?: string;
  readonly contractVersion?: number;
  readonly catalogReason?: CatalogFailureReason;
  readonly missingRequired?: readonly string[];
  readonly missingRequiredCount?: number;
  readonly invalidPaths?: readonly string[];
  readonly invalidPathCount?: number;
  readonly unexpectedPropertyCount?: number;
  readonly droppedPathCount?: number;
  readonly statedExpectationCount?: number;
  readonly expectationsTruncated?: boolean;
  readonly unofferedNameClass?: UnofferedNameClass;
  readonly calledNameLength?: number;
  readonly calledNameDigest?: string;
}
/** What a name the round did not offer was (a name folding to one offered alias is bound instead). */
export type UnofferedNameClass = "folds-to-several" | "known-not-offered" | "unknown";

// The schema's account of an `invalid-shape` rejection, in the schema's vocabulary only: declared
// property paths and counts. Run 7 (2026-09-10): three identical rejections of one call exhausted
// the retry budget while the line said `invalid-shape` and nothing else.
function shapeDetails(shape: CatalogSchemaMismatch | undefined): CatalogRejectionDetails {
  if (shape === undefined) return {};
  const stated = statedExpectations(shape);
  return {
    statedExpectationCount: stated.statedCount,
    expectationsTruncated: stated.omittedCount > 0,
    missingRequired: shape.missingRequired,
    missingRequiredCount: shape.missingRequired.length,
    invalidPaths: shape.invalidPaths,
    invalidPathCount: shape.invalidPaths.length,
    unexpectedPropertyCount: shape.unexpectedPropertyCount,
    droppedPathCount: shape.droppedPathCount,
  };
}

function retryableResponseRejection(
  phase: "projection" | "response",
  cause: unknown,
  repair: GatewayToolCallRepair | undefined,
): boolean {
  return (
    phase === "response" &&
    cause instanceof ToolCatalogError &&
    cause.reason === "invalid-shape" &&
    repair !== undefined
  );
}

function recordAndReject(
  log: ModelGatewayLogSink,
  phase: "projection" | "response",
  cause: unknown,
  details: CatalogRejectionDetails = {},
  repair?: GatewayToolCallRepair,
  aliasCorrection?: AliasCorrection,
  unofferedName?: UnofferedNameClass,
): never {
  const reason = phase === "projection" ? "projection-mismatch" : "invalid-arguments";
  const error =
    cause instanceof GatewayToolCatalogError
      ? cause
      : new GatewayToolCatalogError(
          reason,
          cause,
          retryableResponseRejection(phase, cause, repair) ||
            (phase === "response" && aliasCorrection?.retriedByGateway === true),
          repair,
          aliasCorrection?.message,
          unofferedName,
        );
  log.write(
    activityLogEvent(
      TOOL_CATALOG_REJECTED_OPERATION,
      toolCatalogEnvelope(log, "warn", "validation-failed"),
      { phase, status: error.status, reason: error.reason, ...details },
    ),
  );
  throw error;
}

function schemaRepair(
  normalizer: ToolInvocationNormalizer | undefined,
  call: NormalizedToolCall,
  cause: unknown,
): GatewayToolCallRepair | undefined {
  if (!(cause instanceof ToolCatalogError) || cause.reason !== "invalid-shape") return undefined;
  const projected = normalizer?.binding.projection.tools.find((tool) => tool.alias === call.name);
  if (projected === undefined) return undefined;
  return Object.freeze({
    toolCallId: call.id,
    offeredAlias: projected.alias,
    ...(cause.shape === undefined ? {} : { shape: cause.shape }),
  });
}

// Two consumers answer an unoffered name in different places (#4357, #4931). OpenCode has no round of
// its own for it, so the gateway asks the model once more, with the whole fixed tool set. A chat turn
// holds the next round itself and can open further tools with its selection tool, so the gateway only
// words the correction: its own retry would run beside the turn's and end as "try again later".
interface AliasCorrection {
  readonly message: string;
  readonly retriedByGateway: boolean;
}
const ALIAS_CORRECTION_PREFIXES = {
  turn: "The previous call named a tool that is not offered, so nothing ran. Call one of the offered tools exactly as named; if the action you need is not offered, select it first. Examples of valid names: ",
  gateway:
    "The previous call named a tool that is not offered, so nothing ran. Use an offered tool by its exact name or continue without that action. Offered tools: ",
} as const;
const ALIAS_CORRECTION_BYTES_MAX = 8192;
const ALIAS_CORRECTION_NAMES_MAX = 128;
const CORRECTION_UTF8 = new TextEncoder();

function unofferedAliasCorrection(
  normalizer: ToolInvocationNormalizer | undefined,
  call: NormalizedToolCall | undefined,
  cause: unknown,
  now: () => number,
  log: ModelGatewayLogSink,
  runtimeNames: readonly string[],
): AliasCorrection | undefined {
  if (
    normalizer === undefined ||
    call === undefined ||
    isCodeModeProjection(normalizer) ||
    !(cause instanceof ToolCatalogError) ||
    cause.reason !== "invalid-identity"
  )
    return undefined;
  try {
    // Everything the request offered: the catalog's tools, its native extensions and the run's own.
    const names = [...definitions(normalizer, now()).map((tool) => tool.name), ...runtimeNames];
    if (names.includes(call.name)) return undefined;
    const retriedByGateway = normalizer.binding.projection.profile.id === "opencode";
    const prefix = ALIAS_CORRECTION_PREFIXES[retriedByGateway ? "gateway" : "turn"];
    const message = offeredAliasExamples(prefix, names);
    return message === undefined ? undefined : { message, retriedByGateway };
  } catch (error_) {
    // A binding that expired between the rejected call and correction is still a hard refusal.
    return recordAndReject(log, "response", error_, rejectionDetails(normalizer, call, error_));
  }
}

function offeredAliasExamples(prefix: string, aliases: readonly string[]): string | undefined {
  const names: string[] = [];
  let bytes = CORRECTION_UTF8.encode(prefix).byteLength;
  for (const alias of aliases) {
    const added = CORRECTION_UTF8.encode(alias).byteLength + (names.length === 0 ? 0 : 2);
    if (names.length >= ALIAS_CORRECTION_NAMES_MAX || bytes + added > ALIAS_CORRECTION_BYTES_MAX)
      break;
    names.push(alias);
    bytes += added;
  }
  return names.length === 0 ? undefined : prefix + names.join(", ");
}

function rejectionDetails(
  normalizer: ToolInvocationNormalizer | undefined,
  call: NormalizedToolCall,
  cause: unknown,
): CatalogRejectionDetails {
  const projected = normalizer?.binding.projection.tools.find((tool) => tool.alias === call.name);
  return {
    ...(projected === undefined
      ? {}
      : {
          canonicalToolId: projected.toolRef.canonicalId,
          contractVersion: projected.toolRef.contractVersion,
        }),
    ...(cause instanceof ToolCatalogError
      ? { catalogReason: cause.reason, ...shapeDetails(cause.shape) }
      : {}),
  };
}
/**
 * A native advertisement's call (#3897) is handed back by name only: captured, unexpired and one
 * of the advertised tools. OpenCode executes it; no Keiko handler is bound.
 */
function bindNativeCall(
  advertisement: GatewayNativeToolAdvertisement,
  call: NormalizedToolCall,
  now: () => number,
  log: ModelGatewayLogSink,
): NormalizedToolCall {
  if (Date.parse(advertisement.offered.expiresAt) <= now())
    throw new ToolCatalogError("expired-compatibility");
  // Binding is by name only and grants nothing (ADR-0175 D2): the producer owns its tools. A name
  // the request did not offer goes to it as in standalone OpenCode, which answers the model with
  // its own unavailable-tool result and continues the turn; refusing it here ended the whole turn.
  const offered = advertisement.tools.some((tool) => tool.name === call.name);
  log.write(
    activityLogEvent(TOOL_CATALOG_NATIVE_PASSTHROUGH_OPERATION, toolCatalogEnvelope(log, "info"), {
      projectionDigest: advertisement.toolSetDigest,
      toolCount: 1,
      ...(offered ? {} : { unofferedCount: 1 }),
    }),
  );
  return call;
}

function bindNativeExtensionCall(
  normalizer: ToolInvocationNormalizer,
  call: NormalizedToolCall,
  now: () => number,
  log: ModelGatewayLogSink,
): NormalizedToolCall {
  normalizer.tools(now());
  log.write(
    activityLogEvent(TOOL_CATALOG_NATIVE_PASSTHROUGH_OPERATION, toolCatalogEnvelope(log, "info"), {
      projectionDigest: normalizer.binding.projection.projectionDigest,
      toolCount: 1,
    }),
  );
  return call;
}

/** What the called name means in this round, and the call under the offered alias when it binds. */
function resolvedCall(
  normalizer: ToolInvocationNormalizer,
  call: NormalizedToolCall,
  now: () => number,
): { readonly named: NormalizedToolCall; readonly resolution: ToolNameResolution } {
  const resolution = normalizer.resolveName(call.name, now());
  const binds = resolution.kind === "exact" || resolution.kind === "folded";
  return { named: binds ? { ...call, name: resolution.alias } : call, resolution };
}

function unofferedNameClass(
  cause: unknown,
  resolution: ToolNameResolution | undefined,
): UnofferedNameClass | undefined {
  if (!(cause instanceof ToolCatalogError) || cause.reason !== "invalid-identity") return undefined;
  if (resolution?.kind === "ambiguous") return "folds-to-several";
  if (resolution?.kind === "not-offered") return "known-not-offered";
  return resolution?.kind === "unknown" ? "unknown" : undefined;
}

/** Closed class, length and a short digest of the called name: attribution without its text. */
function unofferedAttribution(
  name: string,
  nameClass: UnofferedNameClass,
): CatalogRejectionDetails {
  return {
    unofferedNameClass: nameClass,
    calledNameLength: name.length,
    calledNameDigest: sha256Hex(name).slice(0, 16),
  };
}

function bindCall(
  normalizer: ToolInvocationNormalizer | undefined,
  input: NormalizedToolCall,
  now: () => number,
  log: ModelGatewayLogSink,
  native?: GatewayNativeToolAdvertisement,
  runtimeNames: readonly string[] = [],
): NormalizedToolCall {
  let captured: NormalizedToolCall | undefined;
  let resolution: ToolNameResolution | undefined;
  try {
    const call = captureCall(input, normalizer, native);
    captured = call;
    if (native !== undefined) return bindNativeCall(native, call, now, log);
    requireBridge(normalizer !== undefined, "unoffered-tool");
    if (isNativeExtensionAlias(normalizer, call.name))
      return bindNativeExtensionCall(normalizer, call, now, log);
    requireBridge(!isCodeModeProjection(normalizer), "unoffered-tool");
    const resolved = resolvedCall(normalizer, call, now);
    resolution = resolved.resolution;
    captured = resolved.named;
    const invocation = normalizer.bindAlias(resolved.named.name, call.arguments, now());
    log.write(
      activityLogEvent(TOOL_CATALOG_CALL_BOUND_OPERATION, toolCatalogEnvelope(log, "info"), {
        projectionDigest: invocation.projectionDigest,
        toolCount: 1,
        ...(resolution.kind === "folded" ? { nameResolution: "folded" } : {}),
      }),
    );
    return Object.freeze({
      ...resolved.named,
      arguments: invocation.arguments as Record<string, unknown>,
      invocation,
    });
  } catch (cause) {
    const nameClass = unofferedNameClass(cause, resolution);
    return recordAndReject(
      log,
      "response",
      cause,
      {
        ...rejectionDetails(normalizer, captured ?? input, cause),
        ...(nameClass === undefined ? {} : unofferedAttribution(input.name, nameClass)),
      },
      captured === undefined ? undefined : schemaRepair(normalizer, captured, cause),
      unofferedAliasCorrection(normalizer, captured, cause, now, log, runtimeNames),
      nameClass,
    );
  }
}
// `captureCatalogJson`'s budget is a single accumulator shared across everything it copies --
// right-sized for one call's arguments, wrong for a batch: `TOOL_CATALOG_LIMITS.maxResultBytes`
// equals `maxArgumentBytes`, so passing the whole array through it with that budget would reject
// up to `maxArrayItems` legitimate calls (e.g. 50 parallel tool calls) the moment their COMBINED
// size passes one call's ceiling, even though every one of them is individually well under it --
// reusing that helper here would resurrect the exact shared-budget bug the batch bounds test below
// ("binds a batch whose combined size exceeds one call's byte budget...") pins as fixed. The array
// only needs to be proven genuine and bounded in length here -- mirrors `copyArray`'s own shape
// checks (dense, correctly-prototyped, no smuggled own keys, no sparse holes or accessor-backed
// indices) without sharing a byte budget across siblings; `captureCall` below still re-validates
// (and re-bounds) every entry individually.
//
// The denseness check MUST be an explicit index loop, not `Array.prototype.every`/`map`: both
// SKIP an index that doesn't exist as an own property (a hole) instead of visiting and rejecting
// it. A hole paired with one smuggled extra own key (e.g. `calls.length = 2; calls.extra = "x"`)
// keeps `Reflect.ownKeys(calls).length === calls.length + 1` true by coincidence, so only this
// per-index walk still catches it.
function requireGenuineCallArray(calls: readonly NormalizedToolCall[]): void {
  requireBridge(
    Array.isArray(calls) &&
      Object.getPrototypeOf(calls) === Array.prototype &&
      Reflect.ownKeys(calls).length === calls.length + 1 &&
      calls.length <= TOOL_CATALOG_LIMITS.maxArrayItems,
    "invalid-arguments",
  );
  for (let index = 0; index < calls.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(calls, String(index));
    requireBridge(
      descriptor !== undefined && "value" in descriptor && descriptor.enumerable === true,
      "invalid-arguments",
    );
  }
}
function captureCallBatch(
  normalizer: ToolInvocationNormalizer | undefined,
  calls: readonly NormalizedToolCall[],
  log: ModelGatewayLogSink,
  native?: GatewayNativeToolAdvertisement,
): readonly NormalizedToolCall[] {
  try {
    requireGenuineCallArray(calls);
    const entries = calls.map((call) => captureCall(call, normalizer, native));
    requireBridge(
      new Set(entries.map((call) => call.id)).size === entries.length,
      "invalid-arguments",
    );
    return entries;
  } catch (cause) {
    return recordAndReject(log, "response", cause);
  }
}

function bindCalls(
  normalizer: ToolInvocationNormalizer | undefined,
  calls: readonly NormalizedToolCall[],
  now: () => number,
  log: ModelGatewayLogSink,
  native?: GatewayNativeToolAdvertisement,
  runtimeNames: readonly string[] = [],
): readonly NormalizedToolCall[] {
  const entries = captureCallBatch(normalizer, calls, log, native);
  return Object.freeze(
    entries.map((call) => bindCall(normalizer, call, now, log, native, runtimeNames)),
  );
}

// Reserved model transport markers outside Markdown code are a failed tool invocation, never
// executable prose. Only aliases from this captured, validated offer can request a correction.
const TEXT_TOOL_CALL =
  /(?:<channel>\s*<tool_call>|<\|tool_call>)\s*(?:call:)?([A-Za-z]\w{0,127})\s*\{/gu;

function textInvocationAlias(
  content: string,
  tools: readonly ToolDefinition[],
): string | undefined {
  const code = markdownCodeRanges(content);
  const aliases = new Set(tools.map((tool) => tool.name));
  let range = 0;
  for (const match of content.matchAll(TEXT_TOOL_CALL)) {
    while ((code[range]?.end ?? Number.POSITIVE_INFINITY) <= match.index) range += 1;
    if ((code[range]?.start ?? Number.POSITIVE_INFINITY) <= match.index) continue;
    const alias = match[1];
    if (alias !== undefined && aliases.has(alias)) return alias;
  }
  return undefined;
}

function assertNativeTransport(
  response: NormalizedResponse,
  tools: readonly ToolDefinition[],
  log: ModelGatewayLogSink,
): void {
  if (tools.length === 0 || response.toolCalls.length > 0) return;
  const offeredAlias = textInvocationAlias(response.content, tools);
  if (offeredAlias === undefined) return;
  const repair = Object.freeze({
    toolCallId: "assistant-text-call",
    offeredAlias,
    transport: "assistant-text" as const,
  });
  recordAndReject(
    log,
    "response",
    new GatewayToolCatalogError("invalid-arguments", undefined, true, repair),
    {
      catalogReason: "invalid-shape",
      transport: "assistant-text",
    },
  );
}

function bridge(
  normalizer: ToolInvocationNormalizer | undefined,
  tools: readonly ToolDefinition[],
  now: () => number,
  log: ModelGatewayLogSink,
  runtimeNames: readonly string[] = [],
): TransportBridge {
  return Object.freeze({
    tools,
    assertNativeTransport: (response: NormalizedResponse): void => {
      assertNativeTransport(response, tools, log);
    },
    bind: (call: NormalizedToolCall): NormalizedToolCall =>
      bindCall(normalizer, call, now, log, undefined, runtimeNames),
    bindCalls: (calls: readonly NormalizedToolCall[]): readonly NormalizedToolCall[] =>
      bindCalls(normalizer, calls, now, log, undefined, runtimeNames),
    isExactContentTool: (alias: string): boolean => isExactContentTool(normalizer, alias),
  });
}

function mappedRuntimeBridge(
  normalizer: ToolInvocationNormalizer,
  mapped: TransportBridge,
  channel: "mcp" | "windows-shell",
  runtime: GatewayNativeToolAdvertisement,
  now: () => number,
  log: ModelGatewayLogSink,
): TransportBridge {
  const { projection } = normalizer.binding;
  const reserved = new Set([
    ...projection.tools.map(({ alias }) => alias.toLowerCase()),
    ...projection.nativeExtensions.map(({ alias }) => alias.toLowerCase()),
  ]);
  const names = new Set(runtime.tools.map(({ name }) => name));
  const admitted =
    channel === "windows-shell"
      ? isGatewayMappedWindowsShell(runtime.tools)
      : runtime.tools.every(({ name }) => isGatewayMappedMcpToolName(name));
  requireBridge(
    projection.profile.id === "opencode" &&
      admitted &&
      runtime.tools.every(({ name }) => !reserved.has(name.toLowerCase())),
    "projection-mismatch",
  );
  const transport = nativeBridge(runtime, now, log);
  const tools = Object.freeze([...mapped.tools, ...transport.tools]);
  const bind = (call: NormalizedToolCall): NormalizedToolCall => {
    const name = dataField(call, "name");
    return typeof name === "string" && names.has(name) ? transport.bind(call) : mapped.bind(call);
  };
  return Object.freeze({
    tools,
    assertNativeTransport: (response: NormalizedResponse): void => {
      assertNativeTransport(response, tools, log);
    },
    bind,
    bindCalls: (calls: readonly NormalizedToolCall[]): readonly NormalizedToolCall[] =>
      Object.freeze(captureCallBatch(normalizer, calls, log).map(bind)),
    isExactContentTool: (name: string): boolean =>
      names.has(name) ? transport.isExactContentTool(name) : mapped.isExactContentTool(name),
  });
}

function recordBoundOffer(
  log: ModelGatewayLogSink,
  advertisement: GatewayToolCatalogAdvertisement,
  normalizer: ToolInvocationNormalizer,
  toolCount: number,
  now: number,
): void {
  let digest: string = normalizer.binding.projection.projectionDigest;
  let expiresAt = Date.parse(advertisement.offered.expiresAt);
  for (const runtime of [advertisement.runtimeMcpTools, advertisement.runtimeWindowsShell]) {
    if (runtime === undefined) continue;
    digest = sha256Hex(digest + runtime.toolSetDigest);
    expiresAt = Math.min(expiresAt, Date.parse(runtime.offered.expiresAt));
  }
  log.write(
    activityLogEvent(TOOL_CATALOG_PROJECTED_OPERATION, toolCatalogEnvelope(log, "info"), {
      projectionDigest: digest,
      toolCount,
      compatibility: advertisement.kind,
      offerRemainingMs: Math.max(0, expiresAt - now),
    }),
  );
}

interface CatalogClocks {
  readonly offerNow: () => number;
  readonly wallNow?: (() => number) | undefined;
}

function prepare(
  request: GatewayRequest,
  clocks: CatalogClocks,
  log: ModelGatewayLogSink,
  recordProjection: boolean,
): GatewayToolCatalogBridge {
  const now = clocks.offerNow;
  const input = dataField(request, "toolCatalog");
  const oldTools = dataField(request, "tools");
  if (input === undefined) {
    requireBridge(oldTools === undefined, "projection-mismatch");
    return Object.freeze({
      ...bridge(undefined, Object.freeze([]), now, log),
      handBackCalls: (): undefined => undefined,
    });
  }
  const advertisement = capturedAdvertisement(input);
  requireBridge(oldTools === undefined, "projection-mismatch");
  if (advertisement.kind === "native") {
    if (recordProjection)
      log.write(
        activityLogEvent(TOOL_CATALOG_PROJECTED_OPERATION, toolCatalogEnvelope(log, "info"), {
          projectionDigest: advertisement.toolSetDigest,
          toolCount: advertisement.tools.length,
          compatibility: advertisement.kind,
          offerRemainingMs: Math.max(0, Date.parse(advertisement.offered.expiresAt) - now()),
        }),
      );
    return withHandBack((sink) => nativeBridge(advertisement, now, sink), log, {
      projectionDigest: advertisement.toolSetDigest,
      answered: true,
    });
  }
  const normalizer = normalizerFor(advertisement, clocks.wallNow);
  const { projection } = normalizer.binding;
  const combined = withHandBack((sink) => boundBridge(normalizer, advertisement, now, sink), log, {
    projectionDigest: projection.projectionDigest,
    // A chat turn holds its own next round (#4357), and a code-mode program is no single call.
    answered: projection.profile.id === "opencode" && !isCodeModeProjection(normalizer),
  });
  if (recordProjection)
    recordBoundOffer(log, advertisement, normalizer, combined.tools.length, now());
  return combined;
}

/** The catalog's tools and beside them the run's own mapped ones, each on its transport. */
function boundBridge(
  normalizer: ToolInvocationNormalizer,
  advertisement: GatewayToolCatalogAdvertisement,
  now: () => number,
  log: ModelGatewayLogSink,
): TransportBridge {
  const tools = definitions(normalizer, now());
  const { runtimeMcpTools: mcp, runtimeWindowsShell: shell } = advertisement;
  // The single shell first: a long list of connected tools must never push it out of the hint.
  const runtimeNames = [shell, mcp].flatMap((own) => own?.tools.map((tool) => tool.name) ?? []);
  let combined = bridge(normalizer, tools, now, log, runtimeNames);
  if (mcp !== undefined) combined = mappedRuntimeBridge(normalizer, combined, "mcp", mcp, now, log);
  if (shell !== undefined)
    combined = mappedRuntimeBridge(normalizer, combined, "windows-shell", shell, now, log);
  return combined;
}

/**
 * Adds the hand-back. It binds the answer's calls once more over the same captured advertisement on
 * a transport that writes no line, because the first pass already wrote each binding and rejection.
 */
function withHandBack(
  open: (log: ModelGatewayLogSink) => TransportBridge,
  log: ModelGatewayLogSink,
  runtime: { readonly projectionDigest: string; readonly answered: boolean },
): GatewayToolCatalogBridge {
  const { projectionDigest, answered } = runtime;
  return Object.freeze({
    ...open(log),
    handBackCalls: (
      calls: readonly NormalizedToolCall[],
      secrets: readonly string[],
    ): readonly NormalizedToolCall[] | undefined =>
      !answered || calls.length === 0
        ? undefined
        : handBackCalls(calls, {
            bind: open(resolveLogSink(undefined)).bind,
            secrets,
            projectionDigest,
            log,
          }),
  });
}
/**
 * What the model is told about a call of an earlier round that this offer refuses: the correction the
 * gateway's own retry would carry. Undefined for a call the offer accepts, and for a refusal that is
 * no mistake of the model. Writes no log line; the round that produced the call already did. The
 * offer is prepared once, for every refused call of one transcript.
 */
export function toolCallCorrector(
  toolCatalog: NonNullable<GatewayRequest["toolCatalog"]>,
  now: () => number,
): (call: Pick<NormalizedToolCall, "id" | "name" | "arguments">) => string | undefined {
  const offered = prepare(
    { modelId: "", messages: [], toolCatalog },
    { offerNow: now },
    resolveLogSink(undefined),
    false,
  );
  // The native transport forwards every name and leaves the refusal to the runtime (ADR-0175 D2), so
  // what is offered is read here and not from a rejected binding.
  const nativeNames =
    toolCatalog.kind === "native" ? offered.tools.map((tool) => tool.name) : undefined;
  return (call) => {
    if (nativeNames !== undefined) {
      return nativeNames.includes(call.name)
        ? undefined
        : offeredAliasExamples(ALIAS_CORRECTION_PREFIXES.gateway, nativeNames);
    }
    try {
      offered.bind({ id: call.id, name: call.name, arguments: call.arguments });
      return undefined;
    } catch (error) {
      if (!(error instanceof GatewayToolCatalogError)) throw error;
      return error.correction();
    }
  };
}

/**
 * Runs before transport; captures the exact advertisement used again after asynchronous provider
 * work. Streaming and buffered calls bind identically -- the streaming adapter accumulates tool
 * calls from SSE deltas and binds them at the terminal `done` chunk via the same `bindCalls`.
 */
export function createGatewayToolCatalogBridge(
  request: GatewayRequest,
  clock: (() => number) | CatalogClocks,
  sink?: ModelGatewayLogSink,
  recordProjection = true,
): GatewayToolCatalogBridge {
  const log = resolveLogSink(sink);
  const clocks = typeof clock === "function" ? { offerNow: clock } : clock;
  try {
    return prepare(request, clocks, log, recordProjection);
  } catch (cause) {
    return recordAndReject(log, "projection", cause);
  }
}
