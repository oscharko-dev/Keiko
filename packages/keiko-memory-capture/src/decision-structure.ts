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

/** Who gives a reason: the person, or someone else (a quote, another person's view). */
export const REASON_SPEAKERS = ["self", "other"] as const;
/** How the reason is said: as a statement, asked, or only supposed. */
export const REASON_MOODS = ["stated", "asked", "supposed"] as const;
/** Whether the person affirms the reason or denies it. */
export const REASON_POLARITIES = ["affirmed", "negated"] as const;

export interface RawReason {
  readonly text: string;
  readonly by: (typeof REASON_SPEAKERS)[number];
  readonly mood: (typeof REASON_MOODS)[number];
  readonly polarity: (typeof REASON_POLARITIES)[number];
}

export interface RawDecision {
  readonly status: DecisionStatus;
  readonly option: string;
  readonly reason: RawReason | null;
}

export type DecisionDropReason =
  | "decision-unstructured"
  | "decision-not-chosen"
  | "decision-unanchored"
  // A second reason in one message, for the same or another learned decision.
  | "decision-ambiguous"
  // A later reason the model marks as quoted, someone else's, asked, supposed or denied.
  | "decision-reason-disowned"
  // A later reason for a decision that already holds a different one, which it keeps.
  | "decision-reason-kept";

export type DecisionCheck =
  | {
      readonly kind: "kept";
      readonly reason: string | null;
      // The model gave a reason it marks as not the person's own stated, affirmed one.
      readonly reasonDisowned: boolean;
    }
  | { readonly kind: "dropped"; readonly drop: DecisionDropReason };

const STATUS_SET: ReadonlySet<string> = new Set(DECISION_STATUSES);

function isStatus(value: unknown): value is DecisionStatus {
  return typeof value === "string" && STATUS_SET.has(value);
}

const DECISION_KEYS = ["option", "reason", "status"];
const REASON_KEYS = ["by", "mood", "polarity", "text"];

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/** Whether a value is a JSON object, neither null nor an array. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The reason object, or undefined when it does not match the schema exactly.
function rawReason(value: unknown): RawReason | null | undefined {
  if (value === null) return null;
  if (!isPlainObject(value) || !hasExactKeys(value, REASON_KEYS)) return undefined;
  const { text, by, mood, polarity } = value;
  if (typeof text !== "string" || !isOneOf(REASON_SPEAKERS, by)) return undefined;
  if (!isOneOf(REASON_MOODS, mood) || !isOneOf(REASON_POLARITIES, polarity)) return undefined;
  return { text, by, mood, polarity };
}

/** Whether an object has exactly these keys, given in sorted order, and no other. */
export function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort((left, right) => left.localeCompare(right));
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
}

/**
 * The decision object of one model item, or null when it is absent or does not match the schema
 * exactly: the three fields, a reason's four, with their types and closed values and nothing else.
 */
export function rawDecision(value: unknown): RawDecision | null {
  if (!isPlainObject(value) || !hasExactKeys(value, DECISION_KEYS)) return null;
  const { status, option } = value;
  if (!isStatus(status) || typeof option !== "string" || option.length === 0) return null;
  const reason = rawReason(value.reason);
  return reason === undefined ? null : { status, option, reason };
}

// Unicode composition and runs of whitespace do not change what the person said; case does.
/** The text as quotes are compared and stored: NFC, single spaces, trimmed. */
export function normalized(text: string): string {
  return text.normalize("NFC").replaceAll(/\s+/gu, " ").trim();
}

// A quote covers whole names: letters, digits and marks of any plane, and the "#", "+" and "_" that
// engineering names carry, so "C" is no quote from "C#" or "C++", nor "e" from "Kork".
const NAME_CHARACTER = /^[\p{L}\p{N}\p{M}#+_]$/u;

function isNameCharacter(character: string | undefined): boolean {
  return character !== undefined && NAME_CHARACTER.test(character);
}

// The whole code point that ends right before an index, and the one that starts at it.
function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  return Array.from(text.slice(Math.max(0, index - 2), index)).at(-1);
}

function codePointAt(text: string, index: number): string | undefined {
  const point = text.codePointAt(index);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

// A match that starts or ends inside a surrogate pair quotes half of a character, never a name. A
// position is inside a pair when the code unit before it opens one.
function opensPair(source: string, index: number): boolean {
  return index > 0 && (source.codePointAt(index - 1) ?? 0) > 0xffff;
}

function splitsCharacter(source: string, at: number, end: number): boolean {
  return opensPair(source, at) || opensPair(source, end);
}

function standsWhole(source: string, wanted: string, at: number): boolean {
  const end = at + wanted.length;
  if (splitsCharacter(source, at, end)) return false;
  const opens =
    !isNameCharacter(codePointBefore(source, at)) || !isNameCharacter(codePointAt(wanted, 0));
  const closes =
    !isNameCharacter(codePointAt(source, end)) ||
    !isNameCharacter(codePointBefore(wanted, wanted.length));
  return opens && closes;
}

function containsWhole(source: string, wanted: string): boolean {
  for (let at = source.indexOf(wanted); at !== -1; at = source.indexOf(wanted, at + 1)) {
    if (standsWhole(source, wanted, at)) return true;
  }
  return false;
}

/** Whether a quote is non-empty and stands as whole words, word for word, in one of the sources. */
export function isQuotedFrom(quote: string, sources: readonly string[]): boolean {
  const wanted = normalized(quote);
  return wanted.length > 0 && sources.some((source) => containsWhole(normalized(source), wanted));
}

export interface DecisionSources {
  /** The person's exact words for the decision, as admission settled them. */
  readonly evidence: string;
  /** The person's own words a reason may be quoted from: the decision's own sentence. */
  readonly messages: readonly string[];
}

/**
 * Whether the model marks a reason as the person's own, stated and affirmed. A quote, someone
 * else's reason, a question, a supposition or a denied reason is none; the model classifies, the
 * code reads only the closed values.
 */
export function isOwnStatedReason(reason: RawReason): boolean {
  return reason.by === "self" && reason.mood === "stated" && reason.polarity === "affirmed";
}

/**
 * Verifies the model's classification of a decision. Kept only when the decision matches the
 * schema, the person chose, the option stands in the decision's evidence and a reason, when given,
 * stands in the person's own words. A reason the model does not mark as the person's own stated,
 * affirmed one is not kept; the decision stands without it.
 */
export function verifyDecision(
  decision: RawDecision | null,
  sources: DecisionSources,
): DecisionCheck {
  if (decision === null) return { kind: "dropped", drop: "decision-unstructured" };
  if (decision.status !== "chosen") return { kind: "dropped", drop: "decision-not-chosen" };
  // An absent reason is null and nothing else: a blank reason quotes no words, so, like any quote the
  // person did not say, owned or not, it voids the whole answer.
  const reason = decision.reason === null ? null : normalized(decision.reason.text);
  const anchored =
    isQuotedFrom(decision.option, [sources.evidence]) &&
    (reason === null || isQuotedFrom(reason, sources.messages));
  if (!anchored) return { kind: "dropped", drop: "decision-unanchored" };
  return keptReason(decision.reason, reason);
}

// A quoted reason is kept only under the person's own marks; under any other it is disowned.
function keptReason(given: RawReason | null, reason: string | null): DecisionCheck {
  if (given === null || reason === null) {
    return { kind: "kept", reason: null, reasonDisowned: false };
  }
  const owned = isOwnStatedReason(given);
  return { kind: "kept", reason: owned ? reason : null, reasonDisowned: !owned };
}
