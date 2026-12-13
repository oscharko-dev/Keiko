// A decision is learned from the model's structured answer, never from word lists (#4697). The
// model classifies what the person did with a choice; this module only verifies the answer, the
// same way whether the gateway enforced the response schema or the model only read it in the
// prompt: the answer matches the schema exactly, the person chose, and every quoted part is the
// person's own words. Anything else learns nothing (fail closed). Model output is hostile input.

/** What the person did with a choice, as the model classifies it. Only "chosen" is learned. */
export const DECISION_STATUSES = [
  "chosen",
  "negated",
  "retracted",
  "hypothetical",
  "question",
  "one-off",
] as const;

export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export interface RawDecision {
  readonly status: DecisionStatus;
  readonly option: string;
  readonly reason: string | null;
}

export type DecisionDropReason =
  "decision-unstructured" | "decision-not-chosen" | "decision-unanchored";

export type DecisionCheck =
  | { readonly kind: "kept"; readonly reason: string | null }
  | { readonly kind: "dropped"; readonly drop: DecisionDropReason };

const STATUS_SET: ReadonlySet<string> = new Set(DECISION_STATUSES);

function isStatus(value: unknown): value is DecisionStatus {
  return typeof value === "string" && STATUS_SET.has(value);
}

const DECISION_KEYS = ["option", "reason", "status"];

/** Whether an object has exactly these keys, given in sorted order, and no other. */
export function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort((left, right) => left.localeCompare(right));
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
}

/**
 * The decision object of one model item, or null when it is absent or does not match the schema
 * exactly: the three fields with their types and nothing else.
 */
export function rawDecision(value: unknown): RawDecision | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (!hasExactKeys(value, DECISION_KEYS)) return null;
  const { status, option, reason } = value as Record<string, unknown>;
  if (!isStatus(status) || typeof option !== "string") return null;
  if (reason !== null && typeof reason !== "string") return null;
  return { status, option, reason };
}

// Unicode composition and runs of whitespace do not change what the person said; case does.
function normalized(text: string): string {
  return text.normalize("NFC").replaceAll(/\s+/gu, " ").trim();
}

/** Whether a quote is non-empty and stands word for word in one of the sources. */
export function isQuotedFrom(quote: string, sources: readonly string[]): boolean {
  const wanted = normalized(quote);
  return wanted.length > 0 && sources.some((source) => normalized(source).includes(wanted));
}

export interface DecisionSources {
  /** The person's exact words for the decision, as admission settled them. */
  readonly evidence: string;
  /** The person's own messages a reason may be quoted from: this one, and the one before. */
  readonly messages: readonly string[];
}

/**
 * Verifies the model's classification of a decision. Kept only when the decision matches the
 * schema, the person chose, the option stands in the decision's evidence and a reason, when given,
 * stands in the person's own words.
 */
export function verifyDecision(
  decision: RawDecision | null,
  sources: DecisionSources,
): DecisionCheck {
  if (decision === null) return { kind: "dropped", drop: "decision-unstructured" };
  if (decision.status !== "chosen") return { kind: "dropped", drop: "decision-not-chosen" };
  const anchored =
    isQuotedFrom(decision.option, [sources.evidence]) &&
    (decision.reason === null || isQuotedFrom(decision.reason, sources.messages));
  if (!anchored) return { kind: "dropped", drop: "decision-unanchored" };
  return { kind: "kept", reason: decision.reason === null ? null : decision.reason.trim() };
}
