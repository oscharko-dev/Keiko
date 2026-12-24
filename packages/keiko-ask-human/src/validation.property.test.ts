// Seeded properties of `validateAskHumanInput` (AGENTS.md section 10): a valid call stays valid and
// comes back field for field; a control character in any text field is always a control-character
// issue for exactly that field; and a call broken in several fields gets one issue per field, in
// field order.

import { describe, expect, it } from "vitest";
import {
  ASK_HUMAN_KINDS,
  ASK_HUMAN_LIMITS,
  type AskHumanInputField,
  type AskHumanInputIssue,
  type AskHumanInputProblem,
  type AskHumanKind,
  type AskHumanRequestInput,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  arrayOf,
  checkProperty,
  type Generator,
  type Random,
} from "../../../tests/support/property-testing.js";
import { validateAskHumanInput } from "./validation.js";

// Characters every text field accepts: printable ASCII, tab and line breaks, letters beyond Latin-1,
// an astral emoji, the no-break space and the left-to-right and right-to-left marks.
const ALLOWED_EXTRAS = ["\t", "\n", "\r", " ", "é", "ä", "ß", "中", "я", "😀", "\u00a0", "\u200e"];

const allowedCharacter: Generator<string> = (random) =>
  random.chance(0.3)
    ? random.pick(ALLOWED_EXTRAS)
    : String.fromCharCode(random.integer(0x21, 0x7e));

/** Non-blank allowed text of 1 to `maxCodePoints` code points; it always starts with a letter. */
function allowedText(random: Random, maxCodePoints: number): string {
  const rest = arrayOf(allowedCharacter, 0, maxCodePoints - 1)(random).join("");
  return `${random.pick(["a", "Z", "q", "ü"])}${rest}`;
}

/** Text exactly at the bound, mixing one- and two-unit code points. */
function textAtLimit(random: Random, max: number): string {
  return Array.from({ length: max }, () => random.pick(["x", "😀", "é", "\u200e"])).join("");
}

function fieldText(random: Random, max: number): string {
  return random.chance(0.1) ? textAtLimit(random, max) : allowedText(random, Math.min(max, 40));
}

function optionsFor(random: Random, kind: AskHumanKind): readonly string[] | undefined {
  if (kind === "needs_permission" || random.chance(0.5)) return undefined;
  return Array.from({ length: random.integer(1, ASK_HUMAN_LIMITS.optionsMaxItems) }, () =>
    fieldText(random, ASK_HUMAN_LIMITS.optionMaxChars),
  );
}

const validInput: Generator<AskHumanRequestInput> = (random) => {
  const kind = random.pick(ASK_HUMAN_KINDS);
  const reference = random.chance(0.5)
    ? fieldText(random, ASK_HUMAN_LIMITS.referenceMaxChars)
    : undefined;
  const options = optionsFor(random, kind);
  return {
    kind,
    question: fieldText(random, ASK_HUMAN_LIMITS.questionMaxChars),
    why: fieldText(random, ASK_HUMAN_LIMITS.whyMaxChars),
    ...(reference === undefined ? {} : { reference }),
    ...(options === undefined ? {} : { options }),
  };
};

// Every character class the rule refuses: C0 controls other than tab and line breaks, DEL, C1
// controls, and the bidi embedding, override and isolate controls.
const CONTROL_CHARACTERS = [
  "\u0000",
  "\u0001",
  "\u0007",
  "\u0008",
  "\u000b",
  "\u000c",
  "\u001b",
  "\u001f",
  "\u007f",
  "\u0080",
  "\u0085",
  "\u009f",
  "\u202a",
  "\u202b",
  "\u202c",
  "\u202d",
  "\u202e",
  "\u2066",
  "\u2067",
  "\u2068",
  "\u2069",
];

/** Short valid text, so one inserted character never reaches a length bound. */
const shortValidInput: Generator<AskHumanRequestInput> = (random) => {
  const kind = random.pick(ASK_HUMAN_KINDS);
  const options = kind === "needs_permission" ? undefined : ["Yes", allowedText(random, 20)];
  return {
    kind,
    question: allowedText(random, 20),
    why: allowedText(random, 20),
    reference: allowedText(random, 20),
    ...(options === undefined ? {} : { options }),
  };
};

interface Injection {
  readonly input: AskHumanRequestInput;
  readonly target: "question" | "why" | "reference" | "option";
  readonly control: string;
  readonly at: number;
}

const injection: Generator<Injection> = (random) => {
  const input = shortValidInput(random);
  const targets: readonly Injection["target"][] =
    input.options === undefined
      ? ["question", "why", "reference"]
      : ["question", "why", "reference", "option"];
  return {
    input,
    target: random.pick(targets),
    control: random.pick(CONTROL_CHARACTERS),
    at: random.integer(0, 25),
  };
};

/** Inserts `control` between two code points, never inside a surrogate pair. */
function insertAt(text: string, control: string, at: number): string {
  const points = Array.from(text);
  const index = Math.min(at, points.length);
  return [...points.slice(0, index), control, ...points.slice(index)].join("");
}

function injected(value: Injection): Record<string, unknown> {
  const { input, target, control, at } = value;
  if (target === "option") {
    const options = input.options ?? [];
    return { ...input, options: [options[0], insertAt(options[1] ?? "", control, at)] };
  }
  return { ...input, [target]: insertAt(input[target] ?? "", control, at) };
}

interface Corruption {
  readonly value?: unknown;
  readonly absent?: true;
  readonly problem?: AskHumanInputProblem;
}

interface BrokenCall {
  readonly raw: Record<string, unknown>;
  readonly expected: readonly AskHumanInputIssue[];
}

function kindCorruption(random: Random): Corruption {
  return random.pick<Corruption>([
    { value: random.pick(ASK_HUMAN_KINDS) },
    { value: random.pick(ASK_HUMAN_KINDS) },
    { absent: true, problem: "missing" },
    { value: random.pick(["approve", "NEEDS_PERMISSION", 7, null]), problem: "wrong-type" },
  ]);
}

function requiredTextCorruption(random: Random, max: number): Corruption {
  return random.pick<Corruption>([
    { value: allowedText(random, 20) },
    { absent: true, problem: "missing" },
    { value: random.pick([42, null, true]), problem: "wrong-type" },
    { value: random.pick(["", "   ", "\n\t"]), problem: "empty" },
    { value: `${allowedText(random, 10)}\u0007`, problem: "control-character" },
    { value: "x".repeat(max + 1), problem: "too-long" },
  ]);
}

function referenceCorruption(random: Random): Corruption {
  return random.pick<Corruption>([
    { absent: true },
    { value: allowedText(random, 20) },
    { value: random.pick([42, null, false]), problem: "wrong-type" },
    { value: " ", problem: "empty" },
    { value: "ref\u202e", problem: "control-character" },
  ]);
}

function optionsCorruption(random: Random): Corruption {
  return random.pick<Corruption>([
    { absent: true },
    { value: ["Yes", "No"] },
    { value: random.pick(["Paste", 3]), problem: "wrong-type" },
    { value: [], problem: "empty" },
    { value: ["a", "b", "c", "d", "e"], problem: "too-many" },
    { value: ["Ok", "bad\u0007"], problem: "control-character" },
    { value: ["Ok", "o".repeat(ASK_HUMAN_LIMITS.optionMaxChars + 1)], problem: "too-long" },
  ]);
}

/** A permission request offers no options at all, whatever their shape. */
function optionsProblemFor(kind: Corruption, options: Corruption): Corruption {
  if (options.absent === true || kind.problem !== undefined || kind.value !== "needs_permission") {
    return options;
  }
  return { value: options.value, problem: "not-for-kind" };
}

const brokenCall: Generator<BrokenCall> = (random) => {
  const kind = kindCorruption(random);
  const fields: readonly (readonly [AskHumanInputField, Corruption])[] = [
    ["kind", kind],
    ["question", requiredTextCorruption(random, ASK_HUMAN_LIMITS.questionMaxChars)],
    ["why", requiredTextCorruption(random, ASK_HUMAN_LIMITS.whyMaxChars)],
    ["reference", referenceCorruption(random)],
    ["options", optionsProblemFor(kind, optionsCorruption(random))],
  ];
  const unknownKeys = random.pick([[], ["approve"], ["approve", "granted", "extra"]]);
  const raw: Record<string, unknown> = {};
  const expected: AskHumanInputIssue[] =
    unknownKeys.length > 0 ? [{ field: "input", problem: "unknown-field" }] : [];
  for (const [field, corruption] of fields) {
    if (corruption.absent !== true) raw[field] = corruption.value;
    if (corruption.problem !== undefined) expected.push({ field, problem: corruption.problem });
  }
  for (const key of unknownKeys) raw[key] = true;
  return { raw, expected };
};

describe("validateAskHumanInput properties", () => {
  it("keeps every valid call valid and returns exactly its fields", async () => {
    await expect(
      checkProperty<AskHumanRequestInput>({
        name: "ask-human validation keeps valid calls",
        generate: validInput,
        property: (input) => {
          expect(validateAskHumanInput(input)).toEqual({ ok: true, input });
        },
        runs: 300,
      }),
    ).resolves.toBeUndefined();
  });

  it("reports a control character in any text field as that field's control-character issue", async () => {
    await expect(
      checkProperty<Injection>({
        name: "ask-human validation control characters",
        generate: injection,
        property: (value) => {
          const field = value.target === "option" ? "options" : value.target;
          expect(validateAskHumanInput(injected(value))).toEqual({
            ok: false,
            issues: [{ field, problem: "control-character" }],
          });
        },
        runs: 400,
      }),
    ).resolves.toBeUndefined();
  });

  it("reports one issue per broken field, in field order, and none for a valid field", async () => {
    await expect(
      checkProperty<BrokenCall>({
        name: "ask-human validation one issue per field",
        generate: brokenCall,
        property: ({ raw, expected }) => {
          const result = validateAskHumanInput(raw);
          expect(result).toEqual(
            expected.length === 0 ? { ok: true, input: raw } : { ok: false, issues: expected },
          );
        },
        runs: 400,
      }),
    ).resolves.toBeUndefined();
  });
});
