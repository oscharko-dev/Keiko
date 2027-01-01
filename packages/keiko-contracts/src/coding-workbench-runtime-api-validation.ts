import {
  isCodingWorkbenchRefusedProjectAgents,
  isCodingWorkbenchReplacedAgentModels,
} from "./coding-workbench.js";
import { exactKeys, isRecord } from "./contract-validation-primitives.js";
export { exactKeys, isRecord } from "./contract-validation-primitives.js";
import {
  CODING_WORKBENCH_AUXILIARY_STATUSES,
  CODING_WORKBENCH_CONTENT_TRUST_VALUES,
  CODING_WORKBENCH_RUNTIME_EVENT_KINDS,
  isCodingWorkbenchNativeRetry,
  type CodingWorkbenchValidationResult,
  type CodingWorkbenchVerificationSummary,
} from "./coding-workbench.js";
import {
  CODING_WORKBENCH_GATEWAY_EVENT_KINDS,
  CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
  CODING_WORKBENCH_RUNTIME_FAILURE_CODES,
  CODING_WORKBENCH_RUNTIME_STATE_NAMES,
  CODING_WORKBENCH_VERIFICATION_GAPS,
  type CodingWorkbenchTurnFailureCode,
} from "./coding-workbench-runtime-constants.js";
import { isVerificationKind } from "./editor-verification.js";
import { stripUnsafeFormatChars } from "./text-safety.js";

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const STRICT_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;

export function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

export function result<T>(value: unknown, errors: string[]): CodingWorkbenchValidationResult<T> {
  return errors.length === 0 ? { ok: true, value: value as T } : { ok: false, errors };
}

export function invalid<T>(error: string): CodingWorkbenchValidationResult<T> {
  return { ok: false, errors: [error] };
}

export function validateSafeId(
  value: unknown,
  path: string,
  errors: string[],
  maxChars: number,
): void {
  if (typeof value !== "string" || value.length > maxChars || !SAFE_IDENTIFIER.test(value)) {
    errors.push(`${path} must be a bounded safe identifier`);
  }
}

export function validateUntrustedDisplayText(
  value: unknown,
  maxChars: number,
  options: { readonly minChars?: number | undefined } = {},
): value is string {
  const minChars = options.minChars ?? 1;
  return (
    typeof value === "string" &&
    value.length >= minChars &&
    value.length <= maxChars &&
    stripUnsafeFormatChars(value) === value
  );
}

export function validateStrictUtcInstant(value: unknown, path: string, errors: string[]): void {
  if (
    typeof value !== "string" ||
    !STRICT_UTC_INSTANT.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== (value.includes(".") ? value : `${value.slice(0, -1)}.000Z`)
  ) {
    errors.push(`${path} must be a strict UTC instant`);
  }
}

export function sseEventKeys(kind: unknown): readonly string[] {
  const common = [
    "schemaVersion",
    "cursor",
    "sequence",
    "occurredAt",
    "kind",
    "runId",
    "state",
    "revision",
    "failureCode",
  ];
  return kind === "runtime-event"
    ? [
        ...common,
        "eventKind",
        "auxiliaryOutcome",
        "contentTrust",
        "verificationSummary",
        "nativeRetry",
        "activeSubagentCount",
        "startingMcpServerCount",
        "refusedAgentModelCount",
        "refusedProjectAgents",
        "replacedAgentModels",
      ]
    : [...common, "verificationGap"];
}

export function validateSseEventFields(
  value: Record<string, unknown>,
  errors: string[],
  idMaxChars: number,
  allowedEventKinds: readonly string[],
): void {
  if (value.schemaVersion !== CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION) {
    errors.push("schemaVersion is invalid");
  }
  validateSafeId(value.cursor, "cursor", errors, idMaxChars);
  validateNonNegativeSafeInteger(value.sequence, "sequence", errors);
  validateStrictUtcInstant(value.occurredAt, "occurredAt", errors);
  if (!isOneOf(value.kind, allowedEventKinds)) errors.push("kind is invalid");
  validateSafeId(value.runId, "runId", errors, idMaxChars);
  if (!isOneOf(value.state, CODING_WORKBENCH_RUNTIME_STATE_NAMES)) errors.push("state is invalid");
  validateNonNegativeSafeInteger(value.revision, "revision", errors);
  validateSseEventKind(value, errors);
  validateSseOptionalEnums(value, errors);
  validateSseVerificationGap(value, errors);
  validateSseVerificationSummary(value, errors);
  validateSseNativeRetry(value, errors);
  validateSseCountFact(value, errors, "native-subagents-changed", "activeSubagentCount");
  validateSseCountFact(value, errors, "native-mcp-starting-changed", "startingMcpServerCount");
  validateSseCountFact(value, errors, "native-agent-models-refused", "refusedAgentModelCount");
  validateSseProjectAgents(value, errors);
  validateSseReplacedAgentModels(value, errors);
}

function validateSseProjectAgents(value: Record<string, unknown>, errors: string[]): void {
  const own = value.kind === "runtime-event" && value.eventKind === "native-project-agents-refused";
  const agents = value.refusedProjectAgents;
  if (own ? !isCodingWorkbenchRefusedProjectAgents(agents) : agents !== undefined) {
    errors.push("refusedProjectAgents is invalid");
  }
}

function validateSseReplacedAgentModels(value: Record<string, unknown>, errors: string[]): void {
  const own = value.kind === "runtime-event" && value.eventKind === "native-agent-models-refused";
  const models = value.replacedAgentModels;
  if (own ? !isCodingWorkbenchReplacedAgentModels(models) : models !== undefined) {
    errors.push("replacedAgentModels is invalid");
  }
}

// A count fact (U-52, U-53): required on its own event kind and admissible on no other.
function validateSseCountFact(
  value: Record<string, unknown>,
  errors: string[],
  eventKind: string,
  key: string,
): void {
  if (value.kind === "runtime-event" && value.eventKind === eventKind) {
    validateNonNegativeSafeInteger(value[key], key, errors);
  } else if (value[key] !== undefined) {
    errors.push(`${key} is only admissible on ${eventKind}`);
  }
}

export function isCodingWorkbenchVerificationSummary(
  value: unknown,
): value is CodingWorkbenchVerificationSummary {
  if (!isRecord(value)) return false;
  const keys = ["verifierId", "status", "passedCount", "failedCount", "skippedCount", "durationMs"];
  const optional = ["deniedCount", "notRunCount", "scriptChanged"];
  return (
    exactKeys(value, [...keys, ...optional], "verificationSummary").length === 0 &&
    keys.every((key) => Object.hasOwn(value, key)) &&
    onlyTrueWhenPresent(value, "scriptChanged") &&
    isVerificationKind(value.verifierId) &&
    isOneOf(value.status, ["passed", "failed", "partial"]) &&
    validVerificationCounts(value) &&
    typeof value.durationMs === "number" &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0
  );
}

function onlyTrueWhenPresent(value: Record<string, unknown>, key: string): boolean {
  return !Object.hasOwn(value, key) || value[key] === true;
}

function validVerificationCounts(value: Record<string, unknown>): boolean {
  const counts = [value.passedCount, value.failedCount, value.skippedCount];
  if (!counts.every((count) => Number.isSafeInteger(count) && Number(count) >= 0)) return false;
  if (value.status === "passed" && value.failedCount !== 0) return false;
  return (
    optionalCountWithin(value, "deniedCount", Number(value.failedCount)) &&
    optionalCountWithin(value, "notRunCount", Number(value.failedCount)) &&
    // A denied step never ran, so the not-run count includes it.
    (!Object.hasOwn(value, "notRunCount") ||
      !Object.hasOwn(value, "deniedCount") ||
      Number(value.deniedCount) <= Number(value.notRunCount))
  );
}

function optionalCountWithin(value: Record<string, unknown>, key: string, bound: number): boolean {
  if (!Object.hasOwn(value, key)) return true;
  const count = value[key];
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= bound;
}

function validateSseNativeRetry(value: Record<string, unknown>, errors: string[]): void {
  if (value.kind === "runtime-event" && value.eventKind === "native-retry-changed") {
    if (value.nativeRetry !== null && !isCodingWorkbenchNativeRetry(value.nativeRetry)) {
      errors.push("nativeRetry must be canonical native retry facts or null");
    }
  } else if (value.nativeRetry !== undefined) {
    errors.push("nativeRetry is only admissible on native-retry-changed");
  }
}

function validateSseVerificationSummary(value: Record<string, unknown>, errors: string[]): void {
  if (value.verificationSummary === undefined) return;
  if (
    value.kind !== "runtime-event" ||
    value.eventKind !== "verification-summarized" ||
    !isCodingWorkbenchVerificationSummary(value.verificationSummary)
  ) {
    errors.push("verificationSummary is invalid or outside verification-summarized");
  }
}

// The `eventKind` of a runtime-event frame: an adapter event kind, or one of the SSE-only gateway
// facts (#3873 review), which carry nothing else — no failure code, outcome or trust marker.
function validateSseEventKind(value: Record<string, unknown>, errors: string[]): void {
  if (value.kind !== "runtime-event") return;
  if (isOneOf(value.eventKind, CODING_WORKBENCH_GATEWAY_EVENT_KINDS)) {
    if (
      value.failureCode !== undefined ||
      value.auxiliaryOutcome !== undefined ||
      value.contentTrust !== undefined
    ) {
      errors.push("a gateway fact carries no failureCode, auxiliaryOutcome or contentTrust");
    }
    return;
  }
  if (!isOneOf(value.eventKind, CODING_WORKBENCH_RUNTIME_EVENT_KINDS)) {
    errors.push("eventKind is invalid");
  }
}

// The redacted per-turn gateway causes. A Record over the union, so a new cause that is not listed
// here fails the build instead of every frame that carries it failing validation (#3610).
const TURN_FAILURE_CODES: Readonly<Record<CodingWorkbenchTurnFailureCode, true>> = {
  "provider-failed": true,
  "stream-incomplete": true,
  "turn-rejected": true,
  "output-exhausted": true,
  "empty-answer": true,
  "invalid-tool-call": true,
  "context-overflow": true,
};

function isTurnFailureCode(value: unknown): boolean {
  return typeof value === "string" && Object.hasOwn(TURN_FAILURE_CODES, value);
}

// The optional closed-vocabulary fields an SSE frame may carry. Split out of `validateSseEventFields`
// so that function stays inside the repository complexity bound as the vocabulary grows.
function validateSseOptionalEnums(value: Record<string, unknown>, errors: string[]): void {
  if (
    value.auxiliaryOutcome !== undefined &&
    !isOneOf(value.auxiliaryOutcome, CODING_WORKBENCH_AUXILIARY_STATUSES)
  ) {
    errors.push("auxiliaryOutcome is invalid");
  }
  validateSseContentTrust(value, errors);
  if (
    value.failureCode !== undefined &&
    !isOneOf(value.failureCode, CODING_WORKBENCH_RUNTIME_FAILURE_CODES) &&
    // Non-runtime frames cannot carry eventKind; exactKeys rejects them.
    !(value.eventKind === "failure-redacted" && isTurnFailureCode(value.failureCode))
  ) {
    errors.push("failureCode is invalid");
  }
}

// #4491: the concrete gap of a run that settled `verification-not-evidenced`; only a status frame
// carries it, and only with that code.
function validateSseVerificationGap(value: Record<string, unknown>, errors: string[]): void {
  if (value.verificationGap === undefined) return;
  if (!isOneOf(value.verificationGap, CODING_WORKBENCH_VERIFICATION_GAPS)) {
    errors.push("verificationGap is invalid");
  } else if (value.kind !== "status" || value.failureCode !== "verification-not-evidenced") {
    errors.push("verificationGap is only admissible on a verification-not-evidenced status frame");
  }
}

// #2637: the SSE boundary mirrors the runtime-event rule rather than merely type-checking the field.
// An accepted `research-performed` frame MUST declare the marker, and no other frame may carry it —
// otherwise the timeline could render a skill invocation or a denied fetch as though it had taken in
// untrusted page content, or render an accepted research read without saying what it took in. Both
// directions are a lie about provenance, so both fail closed.
function validateSseContentTrust(value: Record<string, unknown>, errors: string[]): void {
  const isAcceptedResearch =
    value.kind === "runtime-event" &&
    value.eventKind === "research-performed" &&
    value.auxiliaryOutcome === "accepted";
  if (isAcceptedResearch) {
    if (!isOneOf(value.contentTrust, CODING_WORKBENCH_CONTENT_TRUST_VALUES)) {
      errors.push("contentTrust is required on an accepted research-performed frame");
    }
    return;
  }
  if (value.contentTrust !== undefined) {
    errors.push("contentTrust is only admissible on an accepted research-performed frame");
  }
}

function validateNonNegativeSafeInteger(value: unknown, path: string, errors: string[]): void {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    errors.push(`${path} must be a non-negative safe integer`);
  }
}

/**
 * The envelope every session-scoped channel payload shares: exact keys, a known session facet, and
 * no content field at all for an unpaired caller.
 */
export function channelEnvelopeErrors(
  value: Readonly<Record<string, unknown>>,
  label: string,
  sessionStates: readonly string[],
  contentKeys: readonly string[],
): string[] {
  const errors = exactKeys(value, ["session", ...contentKeys], label);
  if (!isOneOf(value.session, sessionStates)) errors.push(`${label}.session is invalid`);
  if (value.session !== "unpaired") return errors;
  for (const key of contentKeys.filter((key) => value[key] !== undefined)) {
    errors.push(`${label}.${key} must be absent when the session is unpaired`);
  }
  return errors;
}

/** A bounded, duplicate-free channel listing; each entry is judged against the ids seen so far. */
export function boundedListErrors(
  list: unknown,
  path: string,
  max: number,
  entryErrors: (entry: unknown, index: number, seen: Set<string>) => string[],
): string[] {
  if (!Array.isArray(list)) return [`${path} must be an array`];
  const errors: string[] = [];
  if (list.length > max) {
    errors.push(
      `${path.slice(path.lastIndexOf(".") + 1)} must hold at most ${String(max)} entries`,
    );
  }
  const seen = new Set<string>();
  list.forEach((entry: unknown, index) => {
    errors.push(...entryErrors(entry, index, seen));
  });
  return errors;
}
