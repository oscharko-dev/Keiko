// Structural validation of an `ask_human` call (ADR-0188 D2). Structure only: required fields,
// types, lengths, the closed kind, no unknown fields, no options on `needs_permission`, well-formed
// Unicode, and no control characters other than tab and line breaks. No word lists and no language
// rules decide whether a question is good. Every rule reads a plain-data snapshot, never the raw call.

import {
  ASK_HUMAN_KINDS,
  ASK_HUMAN_LIMITS,
  type AskHumanAsker,
  type AskHumanInputField,
  type AskHumanInputIssue,
  type AskHumanInputProblem,
  type AskHumanKind,
  type AskHumanRequestInput,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { snapshotData, UNREADABLE } from "./snapshot.js";

export type AskHumanInputValidation =
  | { readonly ok: true; readonly input: AskHumanRequestInput }
  | { readonly ok: false; readonly issues: readonly AskHumanInputIssue[] };

const INPUT_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "question",
  "why",
  "reference",
  "options",
]);
const KINDS: ReadonlySet<string> = new Set(ASK_HUMAN_KINDS);

/** True when `value` has more than `max` Unicode code points; never walks past `max + 1`. */
export function exceedsCodePoints(value: string, max: number): boolean {
  if (value.length <= max) return false;
  let count = 0;
  for (const _codePoint of value) {
    count += 1;
    if (count > max) return true;
  }
  return false;
}

/** Unicode code points of `value`, as JSON Schema `maxLength` counts them. */
export function codePointCount(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

/** Never a control character; stands in for a position past the end, which the loop never reads. */
const SPACE = 0x20;

function isControlCode(code: number): boolean {
  if (code < 0x20) return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  // DEL and the C1 controls; then the bidi embedding, override and isolate controls, which can make
  // plain text on a card read differently from what it is (LRM and RLM marks stay allowed).
  return (
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** C0 controls other than tab and line breaks, DEL, C1 controls and bidi formatting controls. */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isControlCode(value.codePointAt(index) ?? SPACE)) return true;
  }
  return false;
}

/** False when the text holds a lone surrogate, which no UTF-8 store can keep. */
export function isWellFormedText(value: string): boolean {
  return !/\p{Cs}/u.test(value);
}

export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The problem with one text value, or undefined when it is acceptable. The maximum counts the value
 * as sent, as JSON Schema `maxLength` does; emptiness is judged after trimming.
 */
export function textProblem(value: unknown, max: number): AskHumanInputProblem | undefined {
  if (typeof value !== "string") return "wrong-type";
  // A code point takes at most two UTF-16 units, so a longer string is too long without a walk.
  if (value.length > max * 2) return "too-long";
  if (value.trim().length === 0) return "empty";
  if (exceedsCodePoints(value, max)) return "too-long";
  if (!isWellFormedText(value)) return "malformed-text";
  if (hasControlCharacter(value)) return "control-character";
  return undefined;
}

function requiredText(
  record: Readonly<Record<string, unknown>>,
  field: "question" | "why",
  max: number,
  issues: AskHumanInputIssue[],
): string | undefined {
  if (!Object.hasOwn(record, field)) {
    issues.push({ field, problem: "missing" });
    return undefined;
  }
  const value = record[field];
  const problem = textProblem(value, max);
  if (problem !== undefined) issues.push({ field, problem });
  return typeof value === "string" && problem === undefined ? value : undefined;
}

function isKind(value: unknown): value is AskHumanKind {
  return typeof value === "string" && KINDS.has(value);
}

function checkKind(
  record: Readonly<Record<string, unknown>>,
  issues: AskHumanInputIssue[],
): AskHumanKind | undefined {
  if (!Object.hasOwn(record, "kind")) {
    issues.push({ field: "kind", problem: "missing" });
    return undefined;
  }
  const kind = record.kind;
  if (isKind(kind)) return kind;
  issues.push({ field: "kind", problem: "wrong-type" });
  return undefined;
}

function checkReference(
  record: Readonly<Record<string, unknown>>,
  issues: AskHumanInputIssue[],
): string | undefined {
  if (!Object.hasOwn(record, "reference")) return undefined;
  const value = record.reference;
  const problem = textProblem(value, ASK_HUMAN_LIMITS.referenceMaxChars);
  if (problem !== undefined) issues.push({ field: "reference", problem });
  return typeof value === "string" && problem === undefined ? value : undefined;
}

function optionsProblem(value: unknown): AskHumanInputProblem | undefined {
  if (!Array.isArray(value)) return "wrong-type";
  if (value.length === 0) return "empty";
  if (value.length > ASK_HUMAN_LIMITS.optionsMaxItems) return "too-many";
  for (const option of value) {
    const problem = textProblem(option, ASK_HUMAN_LIMITS.optionMaxChars);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function checkOptions(
  record: Readonly<Record<string, unknown>>,
  kind: AskHumanKind | undefined,
  issues: AskHumanInputIssue[],
): readonly string[] | undefined {
  if (!Object.hasOwn(record, "options")) return undefined;
  const value = record.options;
  // A permission is never granted by picking an answer, so a permission request offers none.
  const problem = kind === "needs_permission" ? "not-for-kind" : optionsProblem(value);
  if (problem !== undefined) issues.push({ field: "options", problem });
  return isStringArray(value) && problem === undefined ? [...value] : undefined;
}

function issue(field: AskHumanInputField, problem: AskHumanInputProblem): AskHumanInputIssue {
  return { field, problem };
}

/**
 * Validates an untrusted `ask_human` call. One issue per field is reported, in field order, so one
 * retry can fix every field. The call is read once into a plain-data snapshot (an object holding at
 * most the options array), and every rule reads that snapshot.
 */
export function validateAskHumanInput(raw: unknown): AskHumanInputValidation {
  const data = snapshotData(raw, 2);
  if (data === UNREADABLE || !isPlainObject(data)) {
    return { ok: false, issues: [issue("input", "wrong-type")] };
  }
  const issues: AskHumanInputIssue[] = [];
  if (Object.keys(data).some((key) => !INPUT_KEYS.has(key))) {
    issues.push(issue("input", "unknown-field"));
  }
  const kind = checkKind(data, issues);
  const question = requiredText(data, "question", ASK_HUMAN_LIMITS.questionMaxChars, issues);
  const why = requiredText(data, "why", ASK_HUMAN_LIMITS.whyMaxChars, issues);
  const reference = checkReference(data, issues);
  const options = checkOptions(data, kind, issues);
  if (issues.length > 0 || kind === undefined || question === undefined || why === undefined) {
    return { ok: false, issues };
  }
  return {
    ok: true,
    input: {
      kind,
      question,
      why,
      ...(reference === undefined ? {} : { reference }),
      ...(options === undefined ? {} : { options }),
    },
  };
}

function displayLabel(value: unknown): string | undefined {
  return typeof value === "string" &&
    textProblem(value, ASK_HUMAN_LIMITS.askerLabelMaxChars) === undefined
    ? value
    : undefined;
}

/**
 * Asker labels are untrusted display text chosen by a client or model. A label that is not a
 * non-empty, well-formed string within the bound, or that carries a control character, is left off
 * the card; the call itself goes on.
 */
export function displayAsker(raw: unknown): AskHumanAsker | undefined {
  const data = snapshotData(raw, 1);
  if (data === UNREADABLE || !isPlainObject(data)) return undefined;
  const clientLabel = displayLabel(data.clientLabel);
  const modelLabel = displayLabel(data.modelLabel);
  if (clientLabel === undefined && modelLabel === undefined) return undefined;
  return {
    ...(clientLabel === undefined ? {} : { clientLabel }),
    ...(modelLabel === undefined ? {} : { modelLabel }),
  };
}
