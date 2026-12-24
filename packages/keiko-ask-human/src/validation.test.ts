import { describe, expect, it } from "vitest";
import {
  ASK_HUMAN_INPUT_SCHEMA,
  ASK_HUMAN_LIMITS,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  codePointCount,
  displayAsker,
  exceedsCodePoints,
  hasControlCharacter,
  isWellFormedText,
  textProblem,
  validateAskHumanInput,
} from "./validation.js";

const VALID = { kind: "needs_internet", question: "Which version?", why: "The docs changed." };
const ASTRAL = "\u{1F600}";

function issuesOf(raw: unknown): unknown {
  const validation = validateAskHumanInput(raw);
  return validation.ok ? [] : validation.issues;
}

describe("validateAskHumanInput", () => {
  it("accepts the three required fields and keeps every value verbatim", () => {
    const markup = "<script>alert(1)</script> & [link](https://example.invalid)";
    const result = validateAskHumanInput({
      ...VALID,
      question: markup,
      why: "Line one\n\tline two\r\n",
      reference: "foo 5.2",
      options: ["a", "b"],
    });
    expect(result).toEqual({
      ok: true,
      input: {
        ...VALID,
        question: markup,
        why: "Line one\n\tline two\r\n",
        reference: "foo 5.2",
        options: ["a", "b"],
      },
    });
  });

  it("refuses anything that is not a plain object", () => {
    class Crafted {
      readonly kind = "needs_internet";
    }
    for (const raw of [null, undefined, "ask", 7, [], [VALID], new Crafted(), new Map()]) {
      expect(issuesOf(raw)).toEqual([{ field: "input", problem: "wrong-type" }]);
    }
  });

  it("accepts a null-prototype object", () => {
    const raw = Object.assign(Object.create(null) as Record<string, unknown>, VALID);
    expect(validateAskHumanInput(raw).ok).toBe(true);
  });

  it("refuses unknown fields without echoing their names", () => {
    expect(issuesOf({ ...VALID, approve: true })).toEqual([
      { field: "input", problem: "unknown-field" },
    ]);
  });

  it("reports every missing required field in field order", () => {
    expect(issuesOf({})).toEqual([
      { field: "kind", problem: "missing" },
      { field: "question", problem: "missing" },
      { field: "why", problem: "missing" },
    ]);
  });

  it("refuses a kind outside the closed list and a kind of the wrong type", () => {
    for (const kind of ["guess", "NEEDS_INTERNET", "", 1, null]) {
      expect(issuesOf({ ...VALID, kind })).toEqual([{ field: "kind", problem: "wrong-type" }]);
    }
  });

  it.each([
    ["question", ASK_HUMAN_LIMITS.questionMaxChars],
    ["why", ASK_HUMAN_LIMITS.whyMaxChars],
    ["reference", ASK_HUMAN_LIMITS.referenceMaxChars],
  ] as const)("bounds %s in code points, not UTF-16 units", (field, max) => {
    expect(issuesOf({ ...VALID, [field]: ASTRAL.repeat(max) })).toEqual([]);
    expect(issuesOf({ ...VALID, [field]: "x".repeat(max) })).toEqual([]);
    expect(issuesOf({ ...VALID, [field]: ASTRAL.repeat(max + 1) })).toEqual([
      { field, problem: "too-long" },
    ]);
    // A combining mark is its own code point.
    expect(issuesOf({ ...VALID, [field]: `${"e".repeat(max - 1)}e\u0301` })).toEqual([
      { field, problem: "too-long" },
    ]);
  });

  it.each(["question", "why", "reference"] as const)(
    "refuses an empty, blank, non-string or control-character %s",
    (field) => {
      expect(issuesOf({ ...VALID, [field]: "" })).toEqual([{ field, problem: "empty" }]);
      expect(issuesOf({ ...VALID, [field]: " \n\t " })).toEqual([{ field, problem: "empty" }]);
      expect(issuesOf({ ...VALID, [field]: 42 })).toEqual([{ field, problem: "wrong-type" }]);
      expect(issuesOf({ ...VALID, [field]: "a\u0000b" })).toEqual([
        { field, problem: "control-character" },
      ]);
      expect(issuesOf({ ...VALID, [field]: "a\u001bb" })).toEqual([
        { field, problem: "control-character" },
      ]);
    },
  );

  it("bounds the options list and every option", () => {
    const max = ASK_HUMAN_LIMITS.optionsMaxItems;
    expect(issuesOf({ ...VALID, options: Array.from({ length: max }, () => "x") })).toEqual([]);
    expect(issuesOf({ ...VALID, options: Array.from({ length: max + 1 }, () => "x") })).toEqual([
      { field: "options", problem: "too-many" },
    ]);
    expect(issuesOf({ ...VALID, options: [] })).toEqual([{ field: "options", problem: "empty" }]);
    expect(issuesOf({ ...VALID, options: "a" })).toEqual([
      { field: "options", problem: "wrong-type" },
    ]);
    expect(issuesOf({ ...VALID, options: ["a", 2] })).toEqual([
      { field: "options", problem: "wrong-type" },
    ]);
    expect(issuesOf({ ...VALID, options: ["a", " "] })).toEqual([
      { field: "options", problem: "empty" },
    ]);
    const longest = "o".repeat(ASK_HUMAN_LIMITS.optionMaxChars);
    expect(issuesOf({ ...VALID, options: [longest] })).toEqual([]);
    expect(issuesOf({ ...VALID, options: [`${longest}o`] })).toEqual([
      { field: "options", problem: "too-long" },
    ]);
  });

  it("returns every issue at once, so one retry can fix the call", () => {
    expect(
      issuesOf({ kind: "x", question: "", why: 1, reference: "a\u0007", options: [], more: 1 }),
    ).toEqual([
      { field: "input", problem: "unknown-field" },
      { field: "kind", problem: "wrong-type" },
      { field: "question", problem: "empty" },
      { field: "why", problem: "wrong-type" },
      { field: "reference", problem: "control-character" },
      { field: "options", problem: "empty" },
    ]);
  });

  it("does not copy a hostile options array by reference", () => {
    const options = ["a"];
    const result = validateAskHumanInput({ ...VALID, options });
    options.push("b");
    expect(result.ok && result.input.options).toEqual(["a"]);
  });

  it.each(["question", "why", "reference"] as const)(
    "refuses a lone surrogate in %s as malformed text",
    (field) => {
      expect(issuesOf({ ...VALID, [field]: "half \ud83d of a pair" })).toEqual([
        { field, problem: "malformed-text" },
      ]);
      expect(issuesOf({ ...VALID, [field]: "a whole \u{1F600} pair" })).toEqual([]);
    },
  );

  it("refuses a lone surrogate in an option", () => {
    expect(issuesOf({ ...VALID, options: ["ok", "\ude00"] })).toEqual([
      { field: "options", problem: "malformed-text" },
    ]);
  });

  it("refuses options on needs_permission: picking an answer is never consent", () => {
    const permission = { ...VALID, kind: "needs_permission" };
    expect(issuesOf({ ...permission, options: ["Yes, go ahead", "No"] })).toEqual([
      { field: "options", problem: "not-for-kind" },
    ]);
    expect(issuesOf({ ...permission, options: [] })).toEqual([
      { field: "options", problem: "not-for-kind" },
    ]);
    expect(issuesOf(permission)).toEqual([]);
    for (const kind of ["missing_knowledge", "needs_internet", "unclear_request"]) {
      expect(issuesOf({ ...VALID, kind, options: ["a", "b"] })).toEqual([]);
    }
  });

  it("refuses a huge text as too long before it scans it", () => {
    const max = ASK_HUMAN_LIMITS.questionMaxChars;
    // Twice the bound in UTF-16 units can still be within the bound in code points.
    expect(issuesOf({ ...VALID, question: ASTRAL.repeat(max) })).toEqual([]);
    expect(issuesOf({ ...VALID, question: " ".repeat(max * 2 + 1) })).toEqual([
      { field: "question", problem: "too-long" },
    ]);
    expect(textProblem("x".repeat(10_000_000), max)).toBe("too-long");
  });

  it("never calls a getter: an accessor makes the call unreadable", () => {
    let reads = 0;
    const raw = { ...VALID };
    Object.defineProperty(raw, "question", {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? "Which version?" : "a\u0000".repeat(5000);
      },
    });
    expect(issuesOf(raw)).toEqual([{ field: "input", problem: "wrong-type" }]);
    expect(reads).toBe(0);
  });

  it("never calls a getter on an option", () => {
    let reads = 0;
    const options = ["a"];
    Object.defineProperty(options, 1, {
      enumerable: true,
      get: () => {
        reads += 1;
        return "b";
      },
    });
    expect(issuesOf({ ...VALID, options })).toEqual([{ field: "input", problem: "wrong-type" }]);
    expect(reads).toBe(0);
  });

  it("refuses a proxy whose traps throw, without throwing itself", () => {
    const hostile = new Proxy(
      { ...VALID },
      {
        ownKeys: (): never => {
          throw new Error("trap");
        },
      },
    );
    expect(issuesOf(hostile)).toEqual([{ field: "input", problem: "wrong-type" }]);
  });

  it("refuses any proxy, also a well-behaved one, without calling a single trap", () => {
    let traps = 0;
    const count = (): void => {
      traps += 1;
    };
    const proxy = new Proxy(
      { ...VALID, options: ["a"] },
      {
        getOwnPropertyDescriptor: (target, key): PropertyDescriptor | undefined => {
          count();
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        ownKeys: (target): (string | symbol)[] => {
          count();
          return Reflect.ownKeys(target);
        },
      },
    );
    expect(issuesOf(proxy)).toEqual([{ field: "input", problem: "wrong-type" }]);
    expect(issuesOf({ ...VALID, options: new Proxy(["a"], {}) })).toEqual([
      { field: "input", problem: "wrong-type" },
    ]);
    expect(traps).toBe(0);
  });

  it("refuses as empty exactly the texts the schema pattern refuses", () => {
    const pattern = new RegExp(ASK_HUMAN_INPUT_SCHEMA.properties.question.pattern, "u");
    for (const text of [" ", "\n\t ", "\u00a0", "\u2028", "\ufeff", "\u3000", " a ", "\u200b"]) {
      const refusedAsEmpty = JSON.stringify(issuesOf({ ...VALID, question: text })).includes(
        '"empty"',
      );
      expect(refusedAsEmpty).toBe(!pattern.test(text));
    }
  });

  it("sees a parsed __proto__ key as an unknown field, never as a prototype", () => {
    const parsed: unknown = JSON.parse(
      '{"kind":"needs_internet","question":"Q?","why":"W.","__proto__":{"options":["x"]}}',
    );
    expect(issuesOf(parsed)).toEqual([{ field: "input", problem: "unknown-field" }]);
  });

  it("refuses an option that is a nested object or array, and ignores symbol keys", () => {
    expect(issuesOf({ ...VALID, options: [["a"]] })).toEqual([
      { field: "options", problem: "wrong-type" },
    ]);
    expect(issuesOf({ ...VALID, options: [{ label: "a" }] })).toEqual([
      { field: "options", problem: "wrong-type" },
    ]);
    expect(issuesOf({ ...VALID, [Symbol("hidden")]: true })).toEqual([]);
  });
});

describe("text helpers", () => {
  it("counts code points and stops early on long text", () => {
    expect(codePointCount(`a${ASTRAL}e\u0301`)).toBe(4);
    expect(exceedsCodePoints(ASTRAL.repeat(3), 3)).toBe(false);
    expect(exceedsCodePoints(ASTRAL.repeat(4), 3)).toBe(true);
    expect(exceedsCodePoints("x".repeat(1_000_000), 10)).toBe(true);
  });

  it("allows tab and line breaks and refuses every other C0 control character", () => {
    expect(hasControlCharacter("a\tb\nc\rd")).toBe(false);
    for (let code = 0; code < 0x20; code += 1) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
      expect(hasControlCharacter(`a${String.fromCharCode(code)}`)).toBe(true);
    }
  });

  it("refuses DEL, the C1 controls and the bidi embedding, override and isolate controls", () => {
    for (let code = 0x7f; code <= 0x9f; code += 1) {
      expect(hasControlCharacter(`a${String.fromCharCode(code)}`)).toBe(true);
    }
    for (const code of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(hasControlCharacter(`a${String.fromCharCode(code)}b`)).toBe(true);
    }
    // The left-to-right and right-to-left marks, ordinary right-to-left text and the characters
    // next to each range stay allowed.
    expect(hasControlCharacter("\u200e\u200f\u05e9\u05dc\u05d5\u05dd \u00a0\u2029\u206a~")).toBe(
      false,
    );
  });

  it("finds lone surrogates and keeps whole pairs", () => {
    expect(isWellFormedText("\u{1F600}")).toBe(true);
    expect(isWellFormedText("\ud83d")).toBe(false);
    expect(isWellFormedText("\ude00a")).toBe(false);
  });
});

describe("displayAsker", () => {
  it("keeps valid labels as plain text", () => {
    expect(displayAsker({ clientLabel: "Claude Desktop 1.2", modelLabel: "<b>Qwen</b>" })).toEqual({
      clientLabel: "Claude Desktop 1.2",
      modelLabel: "<b>Qwen</b>",
    });
  });

  it("leaves off a label that is too long, blank, not text or carries a control character", () => {
    const long = "c".repeat(ASK_HUMAN_LIMITS.askerLabelMaxChars + 1);
    expect(displayAsker({ clientLabel: long, modelLabel: "ok" })).toEqual({ modelLabel: "ok" });
    expect(displayAsker({ clientLabel: "ok", modelLabel: "a\u001b[31m" })).toEqual({
      clientLabel: "ok",
    });
    expect(displayAsker({ clientLabel: " ", modelLabel: 7 })).toBeUndefined();
    expect(displayAsker({ clientLabel: "c".repeat(ASK_HUMAN_LIMITS.askerLabelMaxChars) })).toEqual({
      clientLabel: "c".repeat(ASK_HUMAN_LIMITS.askerLabelMaxChars),
    });
  });

  it("leaves off a malformed label and never calls a label getter", () => {
    let reads = 0;
    const raw = { modelLabel: "Qwen" };
    Object.defineProperty(raw, "clientLabel", {
      enumerable: true,
      get: () => {
        reads += 1;
        return "Spoofed";
      },
    });
    expect(displayAsker(raw)).toBeUndefined();
    expect(reads).toBe(0);
    expect(displayAsker({ clientLabel: "half \ud83d", modelLabel: "ok" })).toEqual({
      modelLabel: "ok",
    });
    expect(displayAsker({ clientLabel: "evil\u202Etxt.exe", modelLabel: "ok" })).toEqual({
      modelLabel: "ok",
    });
  });

  it("ignores anything that is not a plain object", () => {
    for (const raw of [undefined, null, "Claude", ["a"]]) expect(displayAsker(raw)).toBeUndefined();
  });
});
