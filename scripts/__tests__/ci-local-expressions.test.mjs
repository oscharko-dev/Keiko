import { describe, expect, it, vi } from "vitest";

import {
  evaluate,
  evaluateCondition,
  expressionScope,
  interpolate,
  interpolateAll,
  UnavailableHereError,
  withoutToken,
} from "../lib/ci-local/expressions.mjs";
import { checkProperty } from "../../tests/support/property-testing.ts";

function scopeOf(contexts = {}, failed = false) {
  return expressionScope(contexts, {
    success: () => !failed,
    failure: () => failed,
    always: () => true,
    cancelled: () => false,
  });
}

describe("GitHub expression evaluation", () => {
  it.each([
    ["1 == '1'", true],
    ["'ABC' == 'abc'", true],
    ["null == ''", true],
    ["true && 'yes' || 'no'", "yes"],
    ["false && 'yes' || 'no'", "no"],
    ["!(1 > 2) && 3 >= 3", true],
    ["2 < 1", false],
    ["1 <= 0x1", true],
    ["'it''s'", "it's"],
    ["contains(fromJSON('[\"a\",\"b\"]'), 'B')", true],
    ["contains('Hello', 'ell')", true],
    ["startsWith('Refs/heads', 'refs/')", true],
    ["endsWith('a.yml', '.YML')", true],
    ["format('{{{0}}} {1}', 'x', 2)", "{x} 2"],
    ["join(fromJSON('[1,2]'), '-')", "1-2"],
    ["toJSON(fromJSON('{\"a\":1}'))", '{\n  "a": 1\n}'],
    ['fromJSON(\'["a","b"]\')[1]', "b"],
  ])("evaluates %s", (source, expected) => {
    expect(evaluate(source, scopeOf())).toEqual(expected);
  });

  it("reads nested properties without regard to case and answers null for a missing one", () => {
    const scope = scopeOf({ needs: { "change-scope": { outputs: { "Test-UI": "true" } } } });
    expect(evaluate("needs.change-scope.outputs.test-ui", scope)).toBe("true");
    expect(evaluate("needs['change-scope'].outputs.other", scope)).toBeNull();
    expect(evaluate("needs.missing.outputs.other", scope)).toBeNull();
  });

  it.each(["a b", "github.*.id", "unknown(1)", "1 +", "(1", "missing.value"])(
    "refuses %s instead of guessing",
    (source) => {
      expect(() => evaluate(source, scopeOf({ a: 1, github: {} }))).toThrow(Error);
    },
  );

  it("reports a secret or the workflow token as unavailable, but not in a skipped branch", () => {
    const scope = scopeOf({ github: withoutToken({ sha: "abc" }) });
    expect(() => evaluate("secrets.SONAR_TOKEN != ''", scope)).toThrow(UnavailableHereError);
    expect(() => evaluate("github.token", scope)).toThrow(UnavailableHereError);
    expect(evaluate("github.sha", scope)).toBe("abc");
    expect(evaluate("false && secrets.SONAR_TOKEN", scope)).toBe(false);
    expect(evaluate("true || secrets.SONAR_TOKEN", scope)).toBe(true);
  });

  it("substitutes templates in text and keeps the type of a whole expression", () => {
    const scope = scopeOf({ matrix: { shard: 2, os: ["a"] } });
    expect(interpolate("--shard=${{ matrix.shard }}/${{ 3 }}", scope)).toBe("--shard=2/3");
    expect(interpolate("${{ matrix.os }}", scope)).toEqual(["a"]);
    expect(interpolate("${{ format('{0}}}', 'x') }}", scope)).toBe("x}");
    expect(interpolate(7, scope)).toBe(7);
    expect(interpolateAll({ A: "${{ matrix.shard }}", B: true }, scope)).toEqual({
      A: "2",
      B: "true",
    });
  });
});

describe("operators", () => {
  it("compares two strings as text without case, and everything else as numbers", () => {
    const scope = scopeOf({ a: { b: "10" } });
    for (const [source, answer] of [
      ["'b' > 'A'", true],
      ["'a' < 'B'", true],
      ["'10' < '9'", true],
      ["a.b > 9", true],
      ["'a' >= 'A'", true],
      ["'a' <= 'A'", true],
      ["'x' > 1", false],
    ]) {
      expect([source, evaluate(source, scope)]).toEqual([source, answer]);
    }
  });

  it("does not call a function in a skipped branch, nor read an inherited name", () => {
    const boom = vi.fn();
    const scope = expressionScope({ a: {} }, { boom });
    expect(evaluate("false && boom()", scope)).toBe(false);
    expect(boom).not.toHaveBeenCalled();
    expect(() => evaluate("constructor", scope)).toThrow("Unknown expression context");
    expect(evaluate("a.constructor", scope)).toBeNull();
  });

  it("reads every quoted text back", async () => {
    const pieces = ["'", "}}", "${{", "a", " ", "{", "\\"];
    await checkProperty({
      name: "quoted text in an expression",
      generate: (random) =>
        Array.from({ length: random.integer(0, 8) }, () => random.pick(pieces)).join(""),
      property: (text) => {
        const source = `<\${{ '${text.replaceAll("'", "''")}' }}>`;
        expect(interpolate(source, scopeOf())).toBe(`<${text}>`);
      },
    });
  });
});

describe("text around expressions", () => {
  const scope = expressionScope({ a: { b: 5 } });

  it("finds the end of an expression outside its quoted strings", () => {
    expect(interpolate("x ${{ format('}}{0}', a.b) }} y", scope)).toBe("x }5 y");
    expect(interpolate("${{ 'it''s }}' }}!", scope)).toBe("it's }}!");
    expect(() => interpolate("${{ a.b", scope)).toThrow("Unterminated");
  });

  it("keeps plain and empty text", () => {
    for (const text of ["", " ", "no expression", "a } b }}"]) {
      expect(interpolate(text, scope)).toBe(text);
    }
    expect(interpolate(" ${{ a.b }} ", scope)).toBe(5);
    expect(interpolate("${{ a.b }}${{ a.b }}", scope)).toBe("55");
  });
});

describe("conditions", () => {
  it("implies success() unless the condition asks for a status itself", () => {
    const scope = scopeOf({ github: { event_name: "pull_request" } }, true);
    expect(evaluateCondition(undefined, scope)).toBe(false);
    expect(evaluateCondition("github.event_name == 'pull_request'", scope)).toBe(false);
    expect(evaluateCondition("${{ failure() }}", scope)).toBe(true);
    expect(evaluateCondition("!cancelled() && github.event_name == 'pull_request'", scope)).toBe(
      true,
    );
    expect(evaluateCondition("Always()", scope)).toBe(true);
    expect(evaluateCondition(undefined, scopeOf())).toBe(true);
  });
});
