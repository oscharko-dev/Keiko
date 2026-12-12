// Every production outbound request names the log its transport lines go to. Without one the lines
// land on the null sink and are counted as `port-unwired` loss (ADR-0173), so a failed update check
// or voice negotiation would leave a gap where its cause should be.
import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Helpers that build the options with a log of their own, and the connector egress, whose callers
// pass `log` as part of the options it spreads.
const WIRED_BY_HELPER = /\b(?:fetchOptions|transportOptions)\(/u;
const WIRED_BY_CALLER = new Set(["packages/keiko-connector-runtime/src/connectorEgress.ts"]);
const CALL = /(?<!function )\bgatewayFetch\(/gu;

function callArguments(source: string, start: number): string {
  let depth = 1;
  let end = start;
  while (depth > 0 && end < source.length) {
    if (source[end] === "(") depth += 1;
    if (source[end] === ")") depth -= 1;
    end += 1;
  }
  return source.slice(start, end);
}

function unwiredCalls(file: string, source: string): readonly string[] {
  return [...source.matchAll(CALL)].flatMap((match) => {
    const call = callArguments(source, match.index + match[0].length);
    if (/\blog\b/u.test(call) || WIRED_BY_HELPER.test(call)) return [];
    return [`${file}:${String(source.slice(0, match.index).split("\n").length)}`];
  });
}

describe("outbound request log wiring", () => {
  const files = globSync("packages/*/src/**/*.ts").filter((file) => !file.includes(".test."));

  it("passes a log with every production gatewayFetch call", () => {
    const callers = files.filter((file) => readFileSync(file, "utf8").search(CALL) !== -1);
    expect(callers.length).toBeGreaterThan(10);
    const unwired = files
      .filter((file) => !WIRED_BY_CALLER.has(file))
      .flatMap((file) => unwiredCalls(file, readFileSync(file, "utf8")));
    expect(unwired).toEqual([]);
  });

  it("recognises a call without one", () => {
    expect(unwiredCalls("a.ts", "x;\nawait gatewayFetch(url(1), { method });")).toEqual(["a.ts:2"]);
    expect(unwiredCalls("a.ts", "gatewayFetch(url, { log: sink })")).toEqual([]);
  });
});
