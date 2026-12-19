// Model-assisted learning from natural conversation for keiko-memory-capture.
//
// The regex intent extractors (intent-explicit.ts) only fire on imperative phrases ("remember that
// X"). This module learns the durable facts a person states about themselves in ordinary
// conversation ("Ich bevorzuge Tabellen") as normalized facts with their verbatim evidence.
//
// The model understands the message and proposes the facts worth remembering; code checks only
// structure: verbatim evidence, the secret floor and the relation to known facts (fact-admission.ts,
// fact-relation.ts). The boundary stays thin: one `callModel` await,
// defensive JSON parsing that can NEVER throw (malformed prose -> []), then the same deterministic
// secret/policy pipeline the regex path uses.

import { MEMORY_BODY_MAX_CHARS_DEFAULT } from "./_constants.js";
import { buildProposal } from "./_envelopes.js";
import { memoryTextCaptureRejectionReason } from "./capture-safety.js";
import { admitProposedFact } from "./fact-admission.js";
import { isMarkedAsQuoted, originalSpan } from "./evidence.js";
import {
  decideFactRelation,
  FACT_RELATION_LABELS,
  statesSameFact,
  type FactRelationLabel,
  type KnownFact,
} from "./fact-relation.js";
import { applyPolicy, type PolicyDecision } from "./policy.js";
import { inferScopeFromContext } from "./scope-inference.js";
import { sentenceHolding, sentencesOf } from "./sentences.js";
export { SALIENCE_FACT_TYPES, SALIENCE_SYSTEM_PROMPT } from "./salience-window.js";
import {
  MAX_MODEL_ITEMS,
  planSalienceWindow,
  SALIENCE_FACT_TYPES,
  SALIENCE_SYSTEM_PROMPT,
  salienceWindowMessages,
  type SalienceWindowPlan,
} from "./salience-window.js";
import { looksLikePersonalIdentifier } from "./secret-patterns.js";
import {
  hasExactKeys,
  isOwnStatedReason,
  isPlainObject,
  isQuotedFrom,
  normalized,
  rawDecision,
  verifyDecision,
  type DecisionCheck,
  type RawDecision,
} from "./decision-structure.js";
import type {
  CaptureContext,
  CapturePolicyOptions,
  LearnedFactRelation,
  SalienceDeps,
  SalienceDropReason,
  SalienceInput,
  SalienceModelMessage,
  SalienceOutcome,
  SalienceSubjectLabelCounts,
} from "./types.js";
import {
  STANDING_FACT_RETENTION_POLICY_KEY,
  validateMemoryStructuredPayload,
  type MemoryId,
  type MemoryProposal,
  type MemoryStructuredPayload,
  type MemoryType,
} from "@oscharko-dev/keiko-contracts/memory";

// Provenance string surfaced in the MemoriaViva detail view (decision 2). Salience reuses the
// "system-default" source kind (no dedicated conversation-inferred kind exists yet), so this
// rationale is the explainability signal that the memory was inferred, not user-instructed.
const SALIENCE_RATIONALE = "Automatically inferred from conversation (salience capture)";

// Raw item shape the model is instructed to emit. Every field is validated before use; nothing
// here is trusted as a contract type. A missing evidence is an empty one, which admission drops.
interface RawSalienceItem {
  readonly body: string;
  readonly evidence: string;
  readonly about: string;
  readonly type: string;
  readonly relation: FactRelationLabel;
  readonly related: number | null;
  // What is true now when the person told of something they did or reached, else null (#4792).
  readonly state: string | null;
  // How the person stands to a choice, verified before a decision is learned (#4697).
  // "invalid" when the model gave a decision that does not match the schema exactly.
  readonly decision: RawDecision | null | "invalid";
}

// ─── Extraction prompt ───────────────────────────────────────────────────────
/** The learner call for one message and the known facts it numbers, exactly as given. */
export function buildSalienceMessages(
  userText: string,
  assistantText: string | undefined,
  known: readonly KnownFact[] = [],
  previousUserText?: string,
): readonly SalienceModelMessage[] {
  return salienceWindowMessages(
    [{ userText, ...(assistantText === undefined ? {} : { assistantText }) }],
    known,
    previousUserText,
  );
}

function buildLegacyUserPrompt(messages: readonly SalienceModelMessage[]): string {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => message.content)
    .join("\n\n");
}

/** Asks the model once for a planned window, over the deps' message or legacy text boundary. */
export async function callSalienceWindow(
  plan: SalienceWindowPlan,
  deps: Pick<SalienceDeps, "callModel" | "callModelMessages">,
): Promise<string> {
  if (deps.callModelMessages !== undefined) return deps.callModelMessages(plan.messages);
  return deps.callModel(SALIENCE_SYSTEM_PROMPT, buildLegacyUserPrompt(plan.messages));
}

// ─── Defensive JSON parsing (never throws) ───────────────────────────────────
function stripCodeFences(raw: string): string {
  return raw.replaceAll(/```[a-zA-Z]*\n?/g, "").replaceAll("```", "");
}

// Scan state for firstBalancedArray: bracket nesting depth plus the string/escape tracking that
// keeps brackets inside string values from being mistaken for structural array brackets.
interface ArrayScanState {
  depth: number;
  inString: boolean;
  escaped: boolean;
}

// Applies string-literal and backslash-escape tracking for one character. Returns true when the
// character was consumed by that tracking (i.e. the caller must not also treat it as a bracket).
function consumeStringOrEscape(ch: string | undefined, state: ArrayScanState): boolean {
  if (state.escaped) {
    state.escaped = false;
    return true;
  }
  if (ch === "\\") {
    state.escaped = true;
    return true;
  }
  if (ch === '"') {
    state.inString = !state.inString;
    return true;
  }
  return state.inString;
}

// Updates bracket depth for one non-string, non-escape character. Returns the index at which the
// top-level array closes, or null if scanning should continue.
function trackBracketDepth(
  ch: string | undefined,
  index: number,
  state: ArrayScanState,
): number | null {
  if (ch === "[") {
    state.depth += 1;
    return null;
  }
  if (ch === "]") {
    state.depth -= 1;
    if (state.depth === 0) {
      return index;
    }
  }
  return null;
}

// Locate the first balanced top-level JSON array. Returns the substring or null. Scans for the
// first "[" then walks to its matching "]" tracking string literals and escapes so a bracket
// inside a string value does not close the array early.
function firstBalancedArray(text: string): string | null {
  const start = text.indexOf("[");
  if (start === -1) {
    return null;
  }
  const state: ArrayScanState = { depth: 0, inString: false, escaped: false };
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (consumeStringOrEscape(ch, state)) {
      continue;
    }
    const closingIndex = trackBracketDepth(ch, i, state);
    if (closingIndex !== null) {
      return text.slice(start, closingIndex + 1);
    }
  }
  return null;
}

function relationLabel(value: unknown): FactRelationLabel {
  const label = typeof value === "string" ? value.trim().toLowerCase() : "";
  return FACT_RELATION_LABELS.find((known) => known === label) ?? "new";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const ITEM_KEYS = ["about", "body", "decision", "evidence", "related", "relation", "state", "type"];
// A model that only reads the schema in the prompt may leave the state out; the fact is then read by
// its words alone.
const STATELESS_ITEM_KEYS = ITEM_KEYS.filter((key) => key !== "state");
const ABOUT_VALUES: ReadonlySet<unknown> = new Set(["self", "team", "other", "unclear"]);
const RELATION_VALUES: ReadonlySet<unknown> = new Set(FACT_RELATION_LABELS);

const SCHEMA_TYPES: ReadonlySet<unknown> = new Set(SALIENCE_FACT_TYPES);

// A decision is read only from an answer that matches the response schema exactly as a whole: the
// root is the envelope and nothing else, there are at most MAX_MODEL_ITEMS items, and every item
// matches the item schema with its decision object, whether the gateway enforced the schema or the
// model only read it in the prompt (#4697). Any other answer still feeds ordinary capture, but every
// choice in it is unstructured.
function schemaDecision(
  item: Record<string, unknown>,
  exact: boolean,
): RawDecision | null | "invalid" {
  if (item.decision === null || item.decision === undefined) return null;
  return (exact ? rawDecision(item.decision) : null) ?? "invalid";
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function hasItemKeys(item: Record<string, unknown>): boolean {
  if (hasExactKeys(item, STATELESS_ITEM_KEYS)) return true;
  return hasExactKeys(item, ITEM_KEYS) && (item.state === null || typeof item.state === "string");
}

function isSchemaItem(item: Record<string, unknown>): boolean {
  return (
    hasItemKeys(item) &&
    isNonEmptyString(item.body) &&
    isNonEmptyString(item.evidence) &&
    SCHEMA_TYPES.has(item.type) &&
    ABOUT_VALUES.has(item.about) &&
    RELATION_VALUES.has(item.relation) &&
    (item.related === null || Number.isInteger(item.related))
  );
}

function isSchemaEntry(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isSchemaItem(value) &&
    (value.decision === null || rawDecision(value.decision) !== null)
  );
}

function rawSalienceItem(value: unknown, exact: boolean): RawSalienceItem | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.body !== "string" || typeof value.type !== "string") return null;
  return {
    body: value.body,
    type: value.type,
    evidence: stringField(value.evidence),
    about: stringField(value.about),
    relation: relationLabel(value.relation),
    related: typeof value.related === "number" ? value.related : null,
    state: typeof value.state === "string" ? value.state : null,
    decision: schemaDecision(value, exact),
  };
}

// A misbehaving provider cannot make background capture scan an unbounded answer: a response past
// these bounds is read as no answer, and only the first items of a long list are checked at all.
const MAX_RESPONSE_CHARS = 64_000;

// Words of a malformed entry that marks a choice: such an entry teaches nothing itself, yet its words
// stay out of every other item (#4697).
type UnreadChoice = (evidence: string) => void;

function marksChoice(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    ((value.decision !== null && value.decision !== undefined) || value.type === "decision")
  );
}

function answerOf(
  entries: readonly unknown[],
  exact: boolean,
  onUnreadChoice: UnreadChoice,
): readonly RawSalienceItem[] {
  const items: RawSalienceItem[] = [];
  for (const entry of entries.slice(0, MAX_MODEL_ITEMS)) {
    const item = rawSalienceItem(entry, exact);
    if (item !== null) items.push(item);
    else if (marksChoice(entry)) onUnreadChoice(stringField(entry.evidence));
  }
  return items;
}

// A reply wrapped as one Markdown code block, opened by a fence with an optional language name on
// its own line and closed by a fence, without the wrapper; any other reply as it is. Fences inside
// the JSON are its string values and stay untouched.
function withoutOuterFence(raw: string): string {
  const text = raw.trim();
  if (text.length < 6 || !text.startsWith("```") || !text.endsWith("```")) return raw;
  const lineEnd = text.indexOf("\n");
  if (lineEnd === -1 || !/^[A-Za-z]*$/u.test(text.slice(3, lineEnd))) return raw;
  return text.slice(lineEnd + 1, -3);
}

// The items of an answer that is exactly the schema, or null.
function schemaItems(raw: string): readonly unknown[] | null {
  const parsed = unwrapWrappedItems(withoutOuterFence(raw));
  if (parsed === null || !hasExactKeys(parsed, ["items"])) return null;
  const { items } = parsed;
  if (!Array.isArray(items) || items.length > MAX_MODEL_ITEMS) return null;
  return items.every(isSchemaEntry) ? items : null;
}

// Structured-output callers wrap the item array in a root object under "items" — Azure OpenAI
// rejects a root array schema, so the server's SALIENCE_RESPONSE_FORMAT mandates that object shape
// (F-11) — while the prompt-only fallback path may emit the bare array. Returns the root object when
// the whole payload parses as one, or null to fall back to the balanced-array scan. Defensive: any
// parse failure yields null, never a throw.
function unwrapWrappedItems(text: string): Record<string, unknown> | null {
  // Bare-array replies (the fallback path) skip straight to the balanced-array scan instead of
  // paying a guaranteed-to-fail full-text parse first (#2842 review).
  if (!text.trimStart().startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
}

// Parse the model output into validated raw items. An answer that is exactly the schema carries
// structured choices; any other answer (a recovered array, an extra key, a malformed item, an
// oversized list) feeds ordinary capture only. ANY failure (no array, bad JSON, an oversized
// answer) yields [] — capture must never throw into the chat path.
export function parseSalienceItems(
  raw: string,
  onUnreadChoice: UnreadChoice = () => undefined,
): readonly RawSalienceItem[] {
  if (raw.length > MAX_RESPONSE_CHARS) return [];
  const exact = schemaItems(raw);
  if (exact !== null) return answerOf(exact, true, onUnreadChoice);
  const found = answerEntries(raw);
  return found === null ? [] : answerOf(found.entries, false, onUnreadChoice);
}

// The model's items, and the words of every malformed entry that marks a choice.
interface SalienceAnswer {
  readonly items: readonly RawSalienceItem[];
  readonly unreadChoices: readonly string[];
}

// Every quote of the answer is resolved to the person's own words as it enters, so learning a fact,
// verifying a decision and blocking a rejected choice all read the same span (#4787).
function parseSalienceAnswer(
  raw: string,
  userText: string,
  learned: readonly string[],
): SalienceAnswer {
  const unreadChoices: string[] = [];
  const items = parseSalienceItems(raw, (evidence) =>
    unreadChoices.push(originalSpan(userText, evidence)),
  );
  return { items: items.map((item) => inOwnWords(item, userText, learned)), unreadChoices };
}

function inOwnWords(
  item: RawSalienceItem,
  userText: string,
  learned: readonly string[],
): RawSalienceItem {
  const evidence = originalSpan(userText, item.evidence);
  const { decision } = item;
  if (decision === null || decision === "invalid") return { ...item, evidence };
  const { option, reason } = decision;
  return {
    ...item,
    evidence,
    decision: {
      ...decision,
      // An option stands in the decision's words: this message's, or those of a learned decision.
      option: quotedWords(option, [evidence, ...learned]),
      reason:
        reason === null
          ? null
          : { ...reason, text: quotedWords(reason.text, [evidence, userText]) },
    },
  };
}

function quotedWords(quote: string, sources: readonly string[]): string {
  for (const source of sources) {
    const words = originalSpan(source, quote);
    if (isQuotedFrom(words, [source])) return words;
  }
  return quote;
}

// A choice that names a fact the model was not shown is no structured answer: every choice of that
// answer is unstructured, so a malformed correction never becomes a second decision.
function withResolvedReferences(
  items: readonly RawSalienceItem[],
  shown: readonly KnownFact[],
): readonly RawSalienceItem[] {
  // A new item refers to nothing, so its number is not read; any other must name a shown fact.
  const resolved = items.every(
    (item) => item.relation === "new" || relatedFact(item, shown) !== undefined,
  );
  if (resolved) return items;
  return items.map((item) => (item.decision === null ? item : { ...item, decision: "invalid" }));
}

// ─── Loose-label → contract mapping ──────────────────────────────────────────
const TYPE_MAP: Readonly<
  Record<string, MemoryType> & Record<(typeof SALIENCE_FACT_TYPES)[number], MemoryType>
> = {
  identity: "semantic-fact",
  fact: "semantic-fact",
  constraint: "semantic-fact",
  goal: "semantic-fact",
  environment: "semantic-fact",
  team: "semantic-fact",
  preference: "preference",
  decision: "decision",
  lesson: "procedural",
  procedural: "procedural",
  workflow: "procedural",
};

function mapType(loose: string): MemoryType | null {
  const name = loose.trim().toLowerCase();
  return Object.hasOwn(TYPE_MAP, name) ? (TYPE_MAP[name] ?? null) : null;
}

// Labels of a standing fact about the person: who they are and what always holds for them. Such a
// fact is stored as a semantic fact but belongs to the standing profile (#4228).
const STANDING_LABELS: ReadonlySet<string> = new Set(["identity", "constraint"]);

function standingRetentionHint(fact: AdmittedFact): MemoryProposal["retentionHint"] {
  return fact.subject === "self" && STANDING_LABELS.has(fact.item.type.trim().toLowerCase())
    ? { policyKey: STANDING_FACT_RETENTION_POLICY_KEY }
    : undefined;
}

// ─── Candidate construction ──────────────────────────────────────────────────
// Effective context overlays deps-supplied clock/id factories onto the caller context so the
// scripted test (and the audit ledger) deterministically controls time and ids (decision 3).
function effectiveContext(input: SalienceInput, deps: SalienceLearnDeps): CaptureContext {
  return {
    ...input.context,
    nowMs: deps.now(),
    newMemoryId: deps.newMemoryId,
    newProposalId: deps.newProposalId,
  };
}

// The store refuses a record with a control character other than tab and line breaks.
function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

// The model's statement, the person's words it rests on and the stored body are each checked: the
// body can carry words from the person's clause or previous message that neither of the others has.
function isDeniedContent(texts: readonly string[], policy: CapturePolicyOptions): boolean {
  return texts.some(
    (text) => hasControlCharacter(text) || memoryTextCaptureRejectionReason(text, policy) !== null,
  );
}

// The decision's key-value payload with its verified reason, checked against the Vault's own payload
// contract so a reason the Vault would refuse never reaches it. Whose reason it is the model marked
// and capture verified; only identifiers, content the Vault refuses and the contract's bounds are
// checked here.
function checkedDecisionPayload(
  body: string,
  reason: string,
  policy: CapturePolicyOptions,
): MemoryStructuredPayload | undefined {
  if (looksLikePersonalIdentifier(reason) || isDeniedContent([reason], policy)) return undefined;
  const payload: MemoryStructuredPayload = {
    kind: "key-value",
    entries: [
      { key: "decision", value: body },
      { key: "reason", value: reason },
    ],
  };
  return validateMemoryStructuredPayload(payload).ok ? payload : undefined;
}

interface LearningTurn {
  readonly input: SalienceInput;
  readonly context: CaptureContext;
  readonly policy: CapturePolicyOptions;
  readonly shown: readonly KnownFact[];
  readonly known: readonly KnownFact[];
  readonly drop: (reason: SalienceDropReason) => void;
  readonly plan: DecisionPlan;
  // The person's sentences, split once per turn: every check reads them, never the text again.
  readonly sentences: readonly string[];
  // How many items the model's answer holds.
  readonly itemCount: number;
}

interface AdmittedFact {
  readonly item: RawSalienceItem;
  readonly type: MemoryType;
  readonly body: string;
  // The person's verbatim words the fact rests on, as admission settled them.
  readonly evidence: string;
  readonly sentence: string;
  readonly subject: "self" | "team";
  readonly confidence: number;
  // A decision's reason in the person's own words, as the verified model answer quotes it, and the
  // payload that carries it, checked once against the Vault's contract.
  readonly reason: string | null;
  readonly payload: MemoryStructuredPayload | undefined;
}

// A decision, and any item the model marks as a choice whatever its type, is verified against the
// model's structured answer, so a choice the person negated or took back is learned under no type.
// The reason must stand in the decision's own admitted sentence, so a quote, a question or another
// sentence of the message never lends it one.
function decisionCheck(
  type: MemoryType,
  item: RawSalienceItem,
  words: { readonly evidence: string; readonly sentence: string },
): DecisionCheck {
  if (type !== "decision" && item.decision === null)
    return { kind: "kept", reason: null, reasonDisowned: false };
  const decision = item.decision === "invalid" ? null : item.decision;
  const check = verifyDecision(decision, { evidence: words.evidence, messages: [words.sentence] });
  if (check.kind !== "kept" || check.reason === null || decision === null) return check;
  return oneClauseHolds(words.sentence, words.evidence, check.reason)
    ? check
    : { ...check, reason: null };
}

// The clauses of one sentence, split where a semicolon joins two statements.
function clausesOf(sentence: string): readonly string[] {
  return sentence.split(/[;；]/u);
}

// A reason belongs to a choice only inside the one clause that carries it: a semicolon closes a
// clause, so words beyond it belong to what follows. The anchor (a decision's admitted words, or the
// option a later reason names) must stand in exactly one clause, and the reason in that same clause;
// otherwise which choice the reason explains cannot be told.
function oneClauseHolds(sentence: string, anchor: string, reason: string): boolean {
  const holding = clausesOf(sentence).filter((clause) => isQuotedFrom(anchor, [clause]));
  return holding.length === 1 && isQuotedFrom(reason, holding);
}

type SettledCheck =
  | {
      readonly kind: "kept";
      readonly reason: string | null;
      readonly payload: MemoryStructuredPayload | undefined;
    }
  | { readonly kind: "dropped"; readonly drop: SalienceDropReason };

// A kept decision's reason, unless another choice of the answer could own it, and its payload. A
// reason the Vault's payload contract refuses drops the decision with it, so nothing half-checked
// is stored.
function decisionOutcome(
  type: MemoryType,
  check: Extract<DecisionCheck, { readonly kind: "kept" }>,
  body: string,
  shared: boolean,
  policy: CapturePolicyOptions,
): SettledCheck {
  const reason = shared ? null : check.reason;
  if (type !== "decision" || reason === null) {
    return { kind: "kept", reason: null, payload: undefined };
  }
  const payload = checkedDecisionPayload(body, reason, policy);
  return payload === undefined
    ? { kind: "dropped", drop: "denied-content" }
    : { kind: "kept", reason, payload };
}

// The last checks of an admitted fact: its length, its content and, for a choice, the model's
// verified classification.
function settledCheck(
  type: MemoryType,
  item: RawSalienceItem,
  index: number,
  words: { readonly evidence: string; readonly sentence: string; readonly body: string },
  turn: LearningTurn,
): SettledCheck {
  if (words.body.length > (turn.policy.maxBodyChars ?? MEMORY_BODY_MAX_CHARS_DEFAULT)) {
    return { kind: "dropped", drop: "evidence-too-long" };
  }
  if (isDeniedContent([item.body, words.evidence, words.body], turn.policy)) {
    return { kind: "dropped", drop: "denied-content" };
  }
  const check = decisionCheck(type, item, words);
  if (check.kind === "dropped") return check;
  return decisionOutcome(type, check, words.body, turn.plan.sharesReason(index), turn.policy);
}

// The memory type of an item that names one and states something.
function admittedType(item: RawSalienceItem, turn: LearningTurn): MemoryType | null {
  const type = mapType(item.type);
  if (type === null) {
    turn.drop("unknown-type");
    return null;
  }
  // The statement only shows which fact the span carries; its length does not matter.
  if (item.body.trim().length === 0) {
    turn.drop("not-entailed");
    return null;
  }
  return type;
}

// A choice is learned as a decision only when the model says the words are the person's own or
// their team's. The model's label decides, never the person's grammar (#4698); anything else the
// person tells, also about others, is learned as they said it (#4205 L2).
function isOthersChoice(item: RawSalienceItem, type: MemoryType): boolean {
  if (type !== "decision" && item.decision === null) return false;
  const about = item.about.trim().toLowerCase();
  return about !== "self" && about !== "team";
}

// The model's statement as one line: one form of every character, single spaces.
function statedBody(body: string): string {
  return body.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function admitItem(item: RawSalienceItem, index: number, turn: LearningTurn): AdmittedFact | null {
  const type = admittedType(item, turn);
  if (type === null) return null;
  if (isOthersChoice(item, type)) {
    turn.drop("not-self");
    return null;
  }
  const admission = admitProposedFact(item, turn.input.userText);
  if (!admission.admitted) {
    turn.drop(admission.reason);
    return null;
  }
  // The model's statement of the fact is what is learned; the person's verbatim words stay as its
  // evidence and prove it (#4205 build step 1, schema v2).
  const body = statedBody(item.body);
  const check = settledCheck(
    type,
    item,
    index,
    { evidence: admission.evidence, sentence: admission.sentence, body },
    turn,
  );
  if (check.kind === "dropped") {
    turn.drop(check.drop);
    return null;
  }
  return {
    item,
    type,
    body,
    evidence: admission.evidence,
    sentence: admission.sentence,
    subject: admission.subject,
    confidence: admission.confidence,
    reason: check.reason,
    payload: check.payload,
  };
}

function relatedFact(item: RawSalienceItem, shown: readonly KnownFact[]): KnownFact | undefined {
  return item.related === null ? undefined : shown[item.related - 1];
}

// A team's fact meets only its project's facts: it never confirms or replaces a private one.
function comparableFact(fact: AdmittedFact, known: KnownFact): boolean {
  return fact.subject !== "team" || known.scopeKind === "project";
}

// The sensitivity and review need of everything a learned record keeps.
function policyFor(texts: readonly string[], policy: CapturePolicyOptions): PolicyDecision {
  return applyPolicy(texts.join("\n"), {
    ...(policy.defaultSensitivity !== undefined && {
      defaultSensitivity: policy.defaultSensitivity,
    }),
  });
}

function learnedCandidate(
  fact: AdmittedFact,
  relation: LearnedFactRelation,
  turn: LearningTurn,
): SalienceOutcome | null {
  // A team's fact belongs to its project and is not learned outside one.
  const scopeKind = fact.subject === "team" ? "project" : "user";
  const scope = inferScopeFromContext(turn.context, { scopeKind });
  if (scope === null) return null;
  // Everything the record keeps is classified: the model's statement, the person's words it rests
  // on and a decision's reason.
  const decision = policyFor(
    fact.reason === null ? [fact.body, fact.evidence] : [fact.body, fact.evidence, fact.reason],
    turn.policy,
  );
  const { payload } = fact;
  const proposal = buildProposal(
    {
      context: turn.context,
      scope,
      body: fact.body,
      type: fact.type,
      sensitivity: decision.sensitivity,
      sourceKind: "system-default",
      captureRationale: SALIENCE_RATIONALE,
      evidenceSpan: fact.evidence.trim(),
      ...(turn.input.sourceMessageIds === undefined
        ? {}
        : { sourceMessageIds: turn.input.sourceMessageIds }),
    },
    fact.confidence,
  );
  const retentionHint = standingRetentionHint(fact);
  return {
    kind: "candidate",
    proposal: {
      ...proposal,
      ...(payload === undefined ? {} : { payload }),
      ...(retentionHint === undefined ? {} : { retentionHint }),
    },
    requiresApproval: decision.requiresApproval,
    relation,
    relationLabel: fact.item.relation,
  };
}

// The person said a known fact again: it is confirmed. When the fact holds until is the model's to
// state (#4205 step 2); no date words of any language end or replace it (#4205 L3).
function confirmationOf(fact: AdmittedFact, factId: string): SalienceOutcome {
  return { kind: "confirmation", memoryId: factId as MemoryId, relationLabel: fact.item.relation };
}

// A reason the person gives for a decision Keiko learned before (#4697). The model names that
// decision by its number with relation "update", quotes the option from it and the reason from this
// message, and marks the reason as the person's own; capture verifies all of it. The decision keeps
// its record, words, pin, validity and source: only its reason is added in place, through a
// revision-checked update of the record the learner saw. Undefined when the item is no such reason,
// so the ordinary path judges it.
function reasonForKnownDecision(
  item: RawSalienceItem,
  index: number,
  turn: LearningTurn,
): SalienceOutcome | null | undefined {
  const named = knownDecisionNamed(item, turn);
  if (named === undefined) return undefined;
  const { known, decision } = named;
  const check = verifyDecision(decision, {
    evidence: knownText(known),
    messages: [turn.input.userText],
  });
  if (check.kind === "dropped") {
    turn.drop(check.drop);
    return null;
  }
  if (check.reasonDisowned) {
    turn.drop("decision-reason-disowned");
    return null;
  }
  if (check.reason === null) return undefined;
  const drop = reasonDrop(item, known, check.reason, turn);
  if (drop !== null) {
    turn.drop(drop);
    return null;
  }
  return reasonedDecision({ item, index, known, reason: check.reason }, turn);
}

// The learned decision Keiko may change that a decision item names by number as one it updates or
// restates, with the same option (#4698 lab: a restatement with a reason is "same", not a change).
// Another option is a changed decision, which the ordinary path judges.
function knownDecisionNamed(
  item: RawSalienceItem,
  turn: LearningTurn,
): { readonly known: KnownFact; readonly decision: RawDecision } | undefined {
  const known = relatedFact(item, turn.shown);
  const { decision } = item;
  if (decision === null || decision === "invalid" || known === undefined) return undefined;
  const named =
    (item.relation === "update" || item.relation === "same") &&
    item.about === "self" &&
    mapType(item.type) === "decision" &&
    isChangeableOwnDecision(known) &&
    isQuotedFrom(decision.option, [knownText(known)]);
  return named ? { known, decision } : undefined;
}

// What a known fact says and, when Keiko learned it, the person's words it rests on: an option the
// person names is found in either (#4205 build step 1).
function knownText(known: KnownFact): string {
  const evidence = known.evidence?.trim() ?? "";
  return evidence.length === 0 || evidence === known.body.trim()
    ? known.body
    : `${known.body}\n${evidence}`;
}

// A decision Keiko learned in the person's own scope and may change.
function isChangeableOwnDecision(known: KnownFact): boolean {
  return known.type === "decision" && known.fixed !== true && known.scopeKind !== "project";
}

// Which decision a reason explains must be settled by the person, not by the model's number. It is
// a decision of this conversation whose option names no other decision the model was shown, and
// either the reason's own sentence names it in the clause that holds the reason, or the whole
// message is that one single-clause sentence naming no option and no word that sets another decision
// apart, the answer holds nothing else, and it is the one decision Keiko learned last in this
// conversation. A sentence that names the option binds only explicitly: when that binding fails,
// nothing binds.
function isDistinguished(
  claim: { readonly option: string; readonly reason: string },
  known: KnownFact,
  sentence: string,
  turn: LearningTurn,
): boolean {
  const { option, reason } = claim;
  if (known.inConversation !== true) return false;
  // Every decision the person could mean, shown to the model or not. A sentence that repeats another
  // decision's own words, or an option that names one, tells nothing about which is meant.
  const others = [...turn.shown, ...turn.known].filter(
    (other) => other.id !== known.id && isChangeableOwnDecision(other),
  );
  const shared = others.some(
    (other) =>
      isQuotedFrom(option, [knownText(other)]) ||
      isQuotedFrom(other.body, [sentence]) ||
      (other.evidence !== undefined && isQuotedFrom(other.evidence, [sentence])),
  );
  if (shared) return false;
  if (isQuotedFrom(option, [sentence])) return oneClauseHolds(sentence, option, reason);
  // Words that name no option bind only when they hold no word that sets another decision apart.
  return (
    known.latestInConversation === true &&
    !others.some((other) => namesApart(sentence, knownText(other), knownText(known))) &&
    isReasonAloneInTurn(sentence, reason, turn)
  );
}

// Whether the sentence holds a word of another decision that this decision's own words lack, such
// as that decision's option: a set difference of the two decisions' words, not a list of words.
// Letter case is ignored, so a capitalised sentence start still counts; that only refuses more.
function namesApart(sentence: string, otherBody: string, ownBody: string): boolean {
  const said = wordsOf(sentence);
  const own = wordsOf(ownBody);
  return [...wordsOf(otherBody)].some((word) => !own.has(word) && said.has(word));
}

function wordsOf(text: string): ReadonlySet<string> {
  return new Set(
    normalized(text)
      .toLocaleLowerCase()
      .split(/[^\p{L}\p{N}\p{M}#+_]+/u)
      .filter((word) => word.length > 0),
  );
}

// The one item of a one-sentence message whose single clause says nothing but the reason.
function isReasonAloneInTurn(sentence: string, reason: string, turn: LearningTurn): boolean {
  return (
    turn.itemCount === 1 &&
    turn.sentences.length === 1 &&
    clausesOf(sentence).length === 1 &&
    isReasonAlone(sentence, reason)
  );
}

// The sentence says nothing but the reason, to its very end, at most behind one leading word
// ("Weil …", "Because …"): a position, not a list of words. A word after the reason, such as a time
// qualifier, or a choice of its own says more.
function isReasonAlone(sentence: string, reason: string): boolean {
  const said = normalized(withoutClosingStop(sentence));
  const wanted = normalized(reason);
  const firstSpace = said.indexOf(" ");
  return said === wanted || (firstSpace > 0 && said.slice(firstSpace + 1) === wanted);
}

// The words that give the reason must stand word for word in one sentence of this message, hold the
// reason, and be content the Vault keeps; the decision they explain must be the person's to tell.
// Whether they are the person's own stated, affirmed reason is the model's verified mark, never a
// word list.
function reasonDrop(
  item: RawSalienceItem,
  known: KnownFact,
  reason: string,
  turn: LearningTurn,
): SalienceDropReason | null {
  const { evidence } = item;
  const sentence = sentenceHolding(turn.input.userText, evidence)?.text;
  if (sentence === undefined || !isQuotedFrom(reason, [evidence])) return "decision-unanchored";
  // What punctuation alone shows the model may not overrule: copied material and a question.
  const marked = markedSpanDrop(turn.input.userText, evidence, sentence);
  if (marked !== null) return marked;
  const option = chosenOption(item);
  if (!isDistinguished({ option, reason }, known, sentence, turn)) return "decision-ambiguous";
  return isDeniedContent([evidence], turn.policy) ? "denied-content" : null;
}

// The option the model names for the item's decision; none for a malformed or missing decision.
function chosenOption(item: RawSalienceItem): string {
  return item.decision === null || item.decision === "invalid" ? "" : item.decision.option;
}

function markedSpanDrop(
  userText: string,
  evidence: string,
  sentence: string,
): SalienceDropReason | null {
  const text = userText.normalize("NFC");
  const span = evidence.normalize("NFC").trim();
  const at = text.indexOf(span);
  if (at !== -1 && isMarkedAsQuoted(text, at)) return "quoted";
  const asked =
    sentence.trimEnd().endsWith("?") ||
    span.includes("?") ||
    (at !== -1 && endsAsQuestion(text, at + span.length));
  return asked ? "question" : null;
}

// Whether the first stop after the words is a question mark, whatever word follows it.
function endsAsQuestion(text: string, from: number): boolean {
  for (let at = from; at < text.length; at += 1) {
    const character = text.charAt(at);
    if (character === "?") return true;
    if (character === "." || character === "!" || character === "\n") return false;
  }
  return false;
}

interface LaterReason {
  readonly item: RawSalienceItem;
  readonly index: number;
  readonly known: KnownFact;
  readonly reason: string;
}

function reasonedDecision(later: LaterReason, turn: LearningTurn): SalienceOutcome | null {
  const { item, known, reason } = later;
  if (known.validUntil !== undefined && known.validUntil <= turn.context.nowMs) {
    // A decision no longer in force gains no reason.
    turn.drop("past-statement");
    return null;
  }
  // Only a decision without a reason gains one; a different reason leaves the stored one alone.
  if (known.reason !== undefined && reason !== normalized(known.reason)) {
    turn.drop("decision-reason-kept");
    return null;
  }
  const evidence = item.evidence.trim();
  const payload = checkedDecisionPayload(known.body, reason, turn.policy);
  // A reason the Vault would not keep, or one that needs a person's review, changes nothing.
  const policy = policyFor([known.body, evidence, reason], turn.policy);
  if (payload === undefined || policy.requiresApproval) {
    turn.drop("denied-content");
    return null;
  }
  return reasonOutcome(later, payload, evidence, turn);
}

function reasonOutcome(
  later: LaterReason,
  payload: MemoryStructuredPayload,
  evidence: string,
  turn: LearningTurn,
): SalienceOutcome {
  const { item, known } = later;
  const memoryId = known.id as MemoryId;
  if (known.reason !== undefined) {
    return { kind: "confirmation", memoryId, relationLabel: item.relation };
  }
  return {
    kind: "details-added",
    memoryId,
    payload,
    evidenceSpan: evidence,
    ...(turn.input.sourceMessageIds === undefined
      ? {}
      : { sourceMessageIds: turn.input.sourceMessageIds }),
    relationLabel: item.relation,
  };
}

// ─── Decisions settled across the whole answer (#4697) ──────────────────────
// What one item of the answer says about a choice can depend on the others, so it is settled before
// any outcome is emitted and never by the order of the model's list:
// - words the model classifies as a choice the person did not make (or in a malformed choice) teach
//   nothing under any type, from any item;
// - two choices in one sentence, or one reason quoted for two choices, keep their choices but no
//   reason, because which reason is whose cannot be told;
// - competing reasons for learned decisions (two for one decision, or one for two) add nothing, and a
//   repeat of the same reason for the same decision counts once.
interface DecisionPlan {
  readonly settledItem: (index: number) => SalienceDropReason | "repeat" | null;
  // Whether words rest on any of the person's characters that a choice they did not make covers.
  readonly blocks: (evidence: string) => boolean;
  readonly sharesReason: (index: number) => boolean;
}

const NO_DECISION_PLAN: DecisionPlan = {
  settledItem: () => null,
  blocks: () => false,
  sharesReason: () => false,
};

// A choice the person did not make, a malformed one, or an item typed as a decision without one.
function isRejectedChoice(item: RawSalienceItem): boolean {
  if (item.decision === null) return mapType(item.type) === "decision";
  return item.decision === "invalid" || item.decision.status !== "chosen";
}

// Where in the person's message words stand: every place in the message after the same NFC and
// whitespace normalisation as quotes, whatever spacing each place has. Comparing places, not quotes, also covers what admission widens a quote to.
type SourceRange = readonly [number, number];

// Past this many places, the words are taken to cover everything from their first place on, so the
// comparison stays bounded and errs towards blocking.
const MAX_SOURCE_RANGES = 64;

function sourceRanges(userText: string, evidence: string): readonly SourceRange[] {
  // One normalised text for every comparison, so each spelling of the same words is found.
  const text = normalized(userText);
  const quoted = normalized(evidence);
  const ranges: SourceRange[] = [];
  if (quoted.length === 0) return ranges;
  for (let at = text.indexOf(quoted); at !== -1; at = text.indexOf(quoted, at + 1)) {
    if (ranges.length === MAX_SOURCE_RANGES) return [[ranges[0]?.[0] ?? at, text.length]];
    ranges.push([at, at + quoted.length]);
  }
  return ranges;
}

// A rejection whose words do not stand in this message refers to none of the person's words here, so
// it covers nothing: only words of this message are ever learned.
interface Rejection {
  readonly index: number;
  readonly ranges: readonly SourceRange[];
}

function rejectionsOf(answer: SalienceAnswer, userText: string): readonly Rejection[] {
  const unread = answer.unreadChoices.map((evidence) => ({
    index: -1,
    ranges: sourceRanges(userText, evidence),
  }));
  return answer.items
    .flatMap((item, index) =>
      isRejectedChoice(item) ? [{ index, ranges: sourceRanges(userText, item.evidence) }] : [],
    )
    .concat(unread);
}

function touches(rejection: Rejection, ranges: readonly SourceRange[]): boolean {
  return rejection.ranges.some(([start, end]) =>
    ranges.some(([from, to]) => start < to && from < end),
  );
}

function overlaps(left: string, right: string): boolean {
  const a = normalized(left);
  const b = normalized(right);
  return a.length > 0 && b.length > 0 && (a.includes(b) || b.includes(a));
}

interface ReasonBinding {
  readonly index: number;
  readonly target: string;
  readonly reason: string;
}

function reasonBindings(items: readonly RawSalienceItem[], turn: LearningTurn): ReasonBinding[] {
  const bindings: ReasonBinding[] = [];
  items.forEach((item, index) => {
    const named = knownDecisionNamed(item, turn);
    const reason = named?.decision.reason;
    if (named === undefined || reason === null || reason === undefined) return;
    // Only a binding that could add a reason competes; a disowned one never hides an eligible one.
    if (named.decision.status !== "chosen" || !isOwnStatedReason(reason)) return;
    bindings.push({ index, target: named.known.id, reason: normalized(reason.text) });
  });
  return bindings;
}

// Each binding is clear, a repeat of an earlier identical one, or in conflict with another.
function bindingVerdicts(
  bindings: readonly ReasonBinding[],
): ReadonlyMap<number, "decision-ambiguous" | "repeat"> {
  const verdicts = new Map<number, "decision-ambiguous" | "repeat">();
  bindings.forEach((binding, position) => {
    const others = bindings.filter((_, at) => at !== position);
    const conflicting = others.some(
      (other) =>
        (other.target === binding.target) !== (other.reason === binding.reason) ||
        (other.target !== binding.target && overlaps(other.reason, binding.reason)),
    );
    if (conflicting) {
      verdicts.set(binding.index, "decision-ambiguous");
      return;
    }
    const repeated = bindings
      .slice(0, position)
      .some((other) => other.target === binding.target && other.reason === binding.reason);
    if (repeated) verdicts.set(binding.index, "repeat");
  });
  return verdicts;
}

interface ReasonClaim {
  readonly index: number;
  readonly bound: boolean;
  readonly option: string;
  // Where the sentence that holds the claim starts in the message; -1 when none holds it.
  readonly sentence: number;
  readonly reason: string | null;
}

function isRepeatedClaim(claim: ReasonClaim, other: ReasonClaim): boolean {
  return (
    !claim.bound &&
    !other.bound &&
    claim.option === other.option &&
    claim.reason === other.reason &&
    claim.sentence === other.sentence
  );
}

// Two claims of the answer that could own each other's reason: in one sentence, or quoting one
// reason. Two reasons for learned decisions are settled among themselves; an item the model simply
// repeated is no rival of itself.
function rivals(claim: ReasonClaim, other: ReasonClaim): boolean {
  if (other.index === claim.index || (claim.bound && other.bound)) return false;
  if (isRepeatedClaim(claim, other)) return false;
  const sameSentence = claim.sentence !== -1 && other.sentence === claim.sentence;
  const sameReason =
    claim.reason !== null && other.reason !== null && overlaps(claim.reason, other.reason);
  return sameSentence || sameReason;
}

// The choices of the answer, new or explaining a learned decision, whose reasons cannot be told
// apart. A new one keeps its choice without a reason; a later reason adds nothing.
function sharedReasonItems(
  items: readonly RawSalienceItem[],
  userText: string,
  bound: ReadonlySet<number>,
  disowned: ReadonlySet<number>,
): ReadonlySet<number> {
  const claims = items.flatMap((item, index): ReasonClaim[] =>
    item.decision === null || item.decision === "invalid" || disowned.has(index)
      ? []
      : [
          {
            index,
            bound: bound.has(index),
            option: normalized(item.decision.option),
            sentence: sentenceHolding(userText, item.evidence)?.from ?? -1,
            reason: item.decision.reason === null ? null : normalized(item.decision.reason.text),
          },
        ],
  );
  return new Set(
    claims
      .filter((claim) => claims.some((other) => rivals(claim, other)))
      .map((claim) => claim.index),
  );
}

function planDecisions(answer: SalienceAnswer, turn: LearningTurn): DecisionPlan {
  const { items } = answer;
  const rejected = rejectionsOf(answer, turn.input.userText);
  const bindings = reasonBindings(items, turn);
  const verdicts = bindingVerdicts(bindings);
  const bound = new Set(bindings.map((binding) => binding.index));
  // A later reason that could add nothing claims no reason from the others.
  const disowned = new Set(
    items.flatMap((item, index) =>
      !bound.has(index) && knownDecisionNamed(item, turn) !== undefined ? [index] : [],
    ),
  );
  const shared = sharedReasonItems(items, turn.input.userText, bound, disowned);
  const blockedBy = (evidence: string, except: number): boolean => {
    const ranges = sourceRanges(turn.input.userText, evidence);
    return rejected.some(
      (choice) => (choice.index === -1 || choice.index !== except) && touches(choice, ranges),
    );
  };
  return {
    settledItem: (index): SalienceDropReason | "repeat" | null => {
      const item = items[index];
      if (item !== undefined && blockedBy(item.evidence, index)) return "decision-not-chosen";
      const verdict = verdicts.get(index);
      if (verdict !== undefined) return verdict;
      return bound.has(index) && shared.has(index) ? "decision-ambiguous" : null;
    },
    blocks: (evidence) => blockedBy(evidence, -1),
    sharesReason: (index) => shared.has(index),
  };
}

function outcomeForItem(
  item: RawSalienceItem,
  index: number,
  turn: LearningTurn,
  accepted: readonly SalienceOutcome[],
): SalienceOutcome | null {
  const settled = turn.plan.settledItem(index);
  if (settled === "repeat") return null;
  if (settled !== null) {
    turn.drop(settled);
    return null;
  }
  const reasoned = reasonForKnownDecision(item, index, turn);
  return reasoned === undefined ? admittedOutcome(item, index, turn, accepted) : reasoned;
}

function admittedOutcome(
  item: RawSalienceItem,
  index: number,
  turn: LearningTurn,
  accepted: readonly SalienceOutcome[],
): SalienceOutcome | null {
  const fact = admitItem(item, index, turn);
  if (fact === null || isRepeatInTurn(fact.evidence, accepted)) return null;
  const related = relatedFact(item, turn.shown);
  const comparable = related !== undefined && comparableFact(fact, related);
  const decision = decideFactRelation({
    body: fact.body,
    evidence: fact.evidence,
    label: comparable && !restatesKnownChoice(item, related) ? item.relation : "new",
    ...(comparable ? { related } : {}),
    known: turn.known.filter((known) => comparableFact(fact, known)),
  });
  if (decision.kind === "confirm") return confirmationOf(fact, decision.factId);
  if (decision.kind === "supersede") {
    const relation = {
      kind: "supersede",
      memoryId: decision.factId as MemoryId,
      basis: decision.basis,
    } as const;
    return learnedCandidate(fact, relation, turn);
  }
  return learnedCandidate(fact, { kind: decision.kind }, turn);
}

// An item whose still chosen option quotes the known fact it names restates that choice or gives
// its reason (#4697): it never replaces the fact. When the reason path cannot take it (the fact is no
// decision, is fixed or is the project's), the fact stays and the item is at most a fact of its own.
// Only a chosen option reaches it: a choice the person did not make is dropped before any relation
// (`isRejectedChoice`).
function restatesKnownChoice(item: RawSalienceItem, known: KnownFact | undefined): boolean {
  const { decision } = item;
  if (known === undefined || decision === null || decision === "invalid") return false;
  return isQuotedFrom(decision.option, [knownText(known)]);
}

// Repeats are told apart by the person's words they rest on, before any pronoun is resolved.
function evidenceOf(outcome: SalienceOutcome): string | null {
  return outcome.kind === "candidate" ? (outcome.proposal.provenance.evidenceSpan ?? null) : null;
}

function isRepeatInTurn(evidence: string, accepted: readonly SalienceOutcome[]): boolean {
  return accepted.some((outcome) => {
    const earlier = evidenceOf(outcome);
    return earlier !== null && statesSameFact(earlier, evidence);
  });
}

function collectOutcomes(
  items: readonly RawSalienceItem[],
  turn: LearningTurn,
  onAccepted: (index: number, outcome: SalienceOutcome) => void = () => undefined,
): readonly SalienceOutcome[] {
  const accepted: SalienceOutcome[] = [];
  for (const [index, item] of items.entries()) {
    const outcome = outcomeForItem(item, index, turn, accepted);
    if (outcome === null) continue;
    // The words as admission settled them, which may be wider than the model's quote.
    if (isBlockedOutcome(outcome, turn.plan)) {
      turn.drop("decision-not-chosen");
      continue;
    }
    accepted.push(outcome);
    onAccepted(index, outcome);
  }
  return accepted;
}

function isBlockedOutcome(outcome: SalienceOutcome, plan: DecisionPlan): boolean {
  const evidence = outcome.kind === "details-added" ? outcome.evidenceSpan : evidenceOf(outcome);
  return evidence !== null && plan.blocks(evidence);
}

function emitExtractionDiagnostics(
  deps: Pick<SalienceDeps, "onDiagnostic">,
  items: readonly RawSalienceItem[],
  acceptedCount: number,
  droppedByReason: ReadonlyMap<SalienceDropReason, number>,
): void {
  if (items.length === 0) {
    deps.onDiagnostic?.({ kind: "parse-or-empty-output", rawItemCount: 0 });
  }
  for (const [reason, count] of droppedByReason) {
    deps.onDiagnostic?.({ kind: "dropped-model-items", reason, count });
  }
  if (items.length > 0 && acceptedCount === 0) {
    deps.onDiagnostic?.({
      kind: "zero-candidates-after-filter",
      rawItemCount: items.length,
      acceptedCount: 0,
    });
  }
}

function withoutClosingStop(sentence: string): string {
  let end = sentence.length;
  while (end > 0 && (sentence.charAt(end - 1) === "." || sentence.charAt(end - 1) === "!")) {
    end -= 1;
  }
  return sentence.slice(0, end).trimEnd();
}

// How the model labelled each item's subject, as closed counts: any label other than self, team
// or other counts as unclear, so the log never carries the model's free text.
function subjectLabelCounts(items: readonly RawSalienceItem[]): SalienceSubjectLabelCounts {
  const labels = items.map((item) => item.about.trim().toLowerCase());
  const count = (label: string): number => labels.filter((value) => value === label).length;
  const self = count("self");
  const team = count("team");
  const other = count("other");
  return { self, team, other, unclear: labels.length - self - team - other };
}

// How many decisions the turn learned and how many reasons it added to learned ones.
function decisionCounts(outcomes: readonly SalienceOutcome[]): {
  readonly decisionCount?: number;
  readonly reasonAddedCount?: number;
} {
  const decisionCount = outcomes.filter(
    (outcome) => outcome.kind === "candidate" && outcome.proposal.type === "decision",
  ).length;
  const reasonAddedCount = outcomes.filter((outcome) => outcome.kind === "details-added").length;
  return {
    ...(decisionCount === 0 ? {} : { decisionCount }),
    ...(reasonAddedCount === 0 ? {} : { reasonAddedCount }),
  };
}

// ─── Public entry point ──────────────────────────────────────────────────────
const WORDED_TEXT_RE = /[\p{L}\p{N}]/u;

/**
 * Whether a message holds a letter or digit in any script. A message without one ("?!", "👍") can
 * yield no fact: every fact must quote the person's own words (#4844).
 */
export function statesWords(text: string): boolean {
  return WORDED_TEXT_RE.test(text);
}

/** What checking a model answer needs besides the answer: the clock, ids and diagnostics. */
export type SalienceLearnDeps = Pick<
  SalienceDeps,
  "now" | "newMemoryId" | "newProposalId" | "onDiagnostic"
>;

// ─── Window answers ──────────────────────────────────────────────────────────
// Where a window's answer names a fact: the item's position in the whole answer, from 1.
interface WindowEntry {
  readonly value: unknown;
  readonly position: number;
}

/** A window's answer, read once and split by the turn each item names. */
export interface SalienceWindowAnswer {
  // Whether the answer held an item list at all; an unreadable answer teaches nothing.
  readonly readable: boolean;
  // Whether the whole answer is exactly the schema: only then are its choices structured (#4697).
  readonly exact: boolean;
  readonly turns: readonly (readonly WindowEntry[])[];
  readonly known: readonly KnownFact[];
}

/** What a turn learned from an item of the answer, so a later turn's item can relate to it. */
export type LearnedItem =
  | { readonly kind: "stored"; readonly body: string }
  | { readonly kind: "known"; readonly memoryId: string };

/** One turn's part of a window's answer, in the form the per-turn checks read. */
export interface SalienceTurnAnswer {
  readonly text: string;
  readonly shown: readonly KnownFact[];
  // The answer positions of the turn's readable items, in order.
  readonly positions: readonly number[];
}

const WINDOW_KEYS = new Set(["turn", "earlier"]);

// An item the per-turn parser reads at all: an object with a string body and type.
function isReadableEntry(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && typeof value.body === "string" && typeof value.type === "string";
}

function withoutWindowKeys(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !WINDOW_KEYS.has(key)));
}

function isOptionalInteger(value: unknown): boolean {
  return value === undefined || value === null || Number.isInteger(value);
}

// An entry that is exactly the window schema: the turn schema plus its turn and earlier item.
function isWindowSchemaEntry(value: unknown, turnCount: number): boolean {
  if (!isPlainObject(value) || !isOptionalInteger(value.earlier)) return false;
  const turnNamed = Number.isInteger(value.turn);
  if (!turnNamed && (value.turn !== undefined || turnCount !== 1)) return false;
  return isSchemaEntry(withoutWindowKeys(value));
}

// The entries of an answer and whether its root is exactly the envelope, or null when no item list
// can be read from it.
function answerEntries(
  raw: string,
): { readonly entries: readonly unknown[]; readonly root: boolean } | null {
  const enveloped = unwrapWrappedItems(withoutOuterFence(raw));
  if (enveloped !== null && hasExactKeys(enveloped, ["items"]) && Array.isArray(enveloped.items)) {
    return { entries: enveloped.items, root: true };
  }
  const text = stripCodeFences(raw);
  const wrapped = unwrapWrappedItems(text)?.items;
  if (Array.isArray(wrapped)) return { entries: wrapped, root: false };
  const arrayText = firstBalancedArray(text);
  if (arrayText === null) return null;
  // The balanced array is read through the one defensive parse: `{"items": X}` is valid JSON exactly
  // when X is, and X opens with "[", so a readable X is the array itself.
  const recovered = unwrapWrappedItems(`{"items":${arrayText}}`)?.items;
  return Array.isArray(recovered) ? { entries: recovered, root: false } : null;
}

// The turn an entry names, from 0, or undefined when it names none of the window's turns. In a
// window of one turn an entry without a turn belongs to it.
function entryTurn(value: unknown, turnCount: number): number | undefined {
  const turn = isPlainObject(value) ? value.turn : undefined;
  if (turn === undefined && turnCount === 1) return 0;
  return typeof turn === "number" && Number.isInteger(turn) && turn >= 1 && turn <= turnCount
    ? turn - 1
    : undefined;
}

function unreadableWindow(turnCount: number, known: readonly KnownFact[]): SalienceWindowAnswer {
  return {
    readable: false,
    exact: false,
    turns: Array.from({ length: turnCount }, () => []),
    known,
  };
}

// The answer's entries per turn, each with its place in the answer, at most MAX_MODEL_ITEMS a turn,
// and how many entries named a turn of the window at all.
function entriesByTurn(
  entries: readonly unknown[],
  turnCount: number,
): { readonly turns: WindowEntry[][]; readonly attributed: number } {
  const turns: WindowEntry[][] = Array.from({ length: turnCount }, () => []);
  let attributed = 0;
  for (const [index, value] of entries.entries()) {
    const turn = entryTurn(value, turnCount);
    const items = turn === undefined ? undefined : turns[turn];
    if (items === undefined) continue;
    attributed += 1;
    if (items.length < MAX_MODEL_ITEMS) items.push({ value, position: index + 1 });
  }
  return { turns, attributed };
}

/**
 * Reads a window's answer and splits it by turn. A turn keeps at most MAX_MODEL_ITEMS items, an
 * item that names no turn of the window teaches nothing, an answer none of whose items names one is
 * unreadable, and the answer is exact only when all of it is the schema. Never throws.
 */
export function splitSalienceWindowAnswer(
  raw: string,
  plan: Pick<SalienceWindowPlan, "turns" | "known">,
): SalienceWindowAnswer {
  const turnCount = plan.turns.length;
  if (raw.length > MAX_RESPONSE_CHARS * Math.max(1, turnCount)) {
    return unreadableWindow(turnCount, plan.known);
  }
  const read = answerEntries(raw);
  if (read === null) return unreadableWindow(turnCount, plan.known);
  const entries = read.entries.slice(0, MAX_MODEL_ITEMS * turnCount);
  const { turns, attributed } = entriesByTurn(entries, turnCount);
  // Items none of which names a turn of the window say nothing about any turn: reading them as
  // "nothing to learn" would move every turn on unlearned, so the turns stay pending instead.
  if (entries.length > 0 && attributed === 0) return unreadableWindow(turnCount, plan.known);
  const exact =
    read.root &&
    entries.length === read.entries.length &&
    entries.every((value) => isWindowSchemaEntry(value, turnCount));
  return { readable: true, exact, turns, known: plan.known };
}

// The known fact an item of an earlier turn stands for, as the caller learned it.
type EarlierFact = (position: number) => KnownFact | undefined;

// An item that relates to an earlier turn's item names it by its answer position; the fact that
// item became is shown after the known facts, so the per-turn checks read it like any known fact.
// An earlier item that taught nothing leaves the item new.
function relatedEntry(
  entry: WindowEntry,
  known: readonly KnownFact[],
  extra: KnownFact[],
  earlierFact: EarlierFact,
): unknown {
  const { value } = entry;
  if (!isPlainObject(value)) return value;
  const item = withoutWindowKeys(value);
  const { earlier } = value;
  if (item.related !== null || typeof earlier !== "number" || earlier >= entry.position) {
    return item;
  }
  const fact = earlierFact(earlier);
  if (fact === undefined) return { ...item, relation: "new", related: null };
  const shownAt = extra.findIndex((shown) => shown.id === fact.id);
  if (shownAt === -1) extra.push(fact);
  const number = known.length + (shownAt === -1 ? extra.length : shownAt + 1);
  return { ...item, related: number };
}

/** One turn's part of a window's answer, with what earlier turns' items became. */
export function salienceTurnAnswer(
  answer: SalienceWindowAnswer,
  turnIndex: number,
  earlierFact: EarlierFact = () => undefined,
): SalienceTurnAnswer {
  const entries = answer.turns[turnIndex] ?? [];
  const extra: KnownFact[] = [];
  const items = entries.map((entry) => relatedEntry(entry, answer.known, extra, earlierFact));
  return {
    text: answer.exact ? JSON.stringify({ items }) : JSON.stringify(items),
    shown: [...answer.known, ...extra],
    positions: entries.filter((entry) => isReadableEntry(entry.value)).map((e) => e.position),
  };
}

function learnedItemOf(outcome: SalienceOutcome): LearnedItem {
  return outcome.kind === "candidate"
    ? { kind: "stored", body: outcome.proposal.body }
    : { kind: "known", memoryId: outcome.memoryId };
}

/** What one turn learned from its part of a window's answer. */
export interface SalienceTurnLearning {
  readonly outcomes: readonly SalienceOutcome[];
  // What each of the turn's items became, by its answer position.
  readonly learned: ReadonlyMap<number, LearnedItem>;
}

/**
 * Checks one turn's part of the answer against that turn's own words and turns it into outcomes:
 * verbatim evidence, the secret floor, decision structure and the relation to the shown facts.
 */
export function learnFromSalienceTurnAnswer(
  input: SalienceInput,
  answer: SalienceTurnAnswer,
  deps: SalienceLearnDeps,
): SalienceTurnLearning {
  const { shown } = answer;
  const parsed = parseSalienceAnswer(
    answer.text,
    input.userText,
    shown.map((fact) => fact.body),
  );
  const resolved = { ...parsed, items: withResolvedReferences(parsed.items, shown) };
  const { items } = resolved;
  const droppedByReason = new Map<SalienceDropReason, number>();
  const base: LearningTurn = {
    input,
    context: effectiveContext(input, deps),
    policy: input.policy ?? {},
    shown,
    known: input.knownFacts,
    drop: (reason) => {
      droppedByReason.set(reason, (droppedByReason.get(reason) ?? 0) + 1);
    },
    plan: NO_DECISION_PLAN,
    sentences: sentencesOf(input.userText),
    itemCount: items.length,
  };
  const turn: LearningTurn = { ...base, plan: planDecisions(resolved, base) };
  const learned = new Map<number, LearnedItem>();
  const outcomes = collectOutcomes(items, turn, (index, outcome) => {
    const position = answer.positions[index];
    if (position !== undefined) learned.set(position, learnedItemOf(outcome));
  });
  reportTurnLearning(deps, input, items, outcomes, droppedByReason);
  return { outcomes, learned };
}

function reportTurnLearning(
  deps: Pick<SalienceDeps, "onDiagnostic">,
  input: SalienceInput,
  items: readonly RawSalienceItem[],
  outcomes: readonly SalienceOutcome[],
  droppedByReason: ReadonlyMap<SalienceDropReason, number>,
): void {
  emitExtractionDiagnostics(deps, items, outcomes.length, droppedByReason);
  deps.onDiagnostic?.({
    kind: "extraction-summary",
    rawItemCount: items.length,
    acceptedCount: outcomes.length,
    knownFactCount: input.knownFacts.length,
    ...decisionCounts(outcomes),
    subjectLabels: subjectLabelCounts(items),
  });
}

/** Learns one message: a window of one turn. */
export async function extractSalientMemories(
  input: SalienceInput,
  deps: SalienceDeps,
): Promise<readonly SalienceOutcome[]> {
  // A turn without a letter or digit in any script ("?!", "👍", "...") has no words a fact could
  // quote, so it costs no model call (#4844). Whether a worded turn holds a fact is the model's to read.
  if (!statesWords(input.userText)) {
    return [];
  }
  const plan = planSalienceWindow(
    [
      {
        userText: input.userText,
        ...(input.assistantText === undefined ? {} : { assistantText: input.assistantText }),
        ...(input.sourceTimestampMs === undefined
          ? {}
          : { sourceTimestampMs: input.sourceTimestampMs }),
      },
    ],
    input.knownFacts,
    input.previousUserText,
  );
  const raw = await callSalienceWindow(plan, deps);
  const answer = salienceTurnAnswer(splitSalienceWindowAnswer(raw, plan), 0);
  return learnFromSalienceTurnAnswer(input, answer, deps).outcomes;
}
