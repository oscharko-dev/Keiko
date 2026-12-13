// Every production outbound request names the log its transport lines go to and the operation they
// belong to. Without a log the lines land on the null sink and are counted as `port-unwired` loss
// (ADR-0173), so a failed update check or voice negotiation would leave a gap where its cause should
// be; without a correlation id they cannot be joined to it.
import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Its options type requires `log`, so the compiler checks its callers.
const WIRED_BY_TYPE = new Set(["packages/keiko-connector-runtime/src/connectorEgress.ts"]);
const CALL = /(?<!function )\bgatewayFetch\(/gu;
const OPTIONS_HELPER = /\b(\w+Options)\(/u;

function balanced(source: string, start: number, open: string, close: string): string {
  let depth = 1;
  let end = start;
  while (depth > 0 && end < source.length) {
    if (source[end] === open) depth += 1;
    if (source[end] === close) depth -= 1;
    end += 1;
  }
  return source.slice(start, end);
}

// The options as written at the call, plus the body of a same-file helper that builds them.
function optionsText(source: string, call: string): string {
  const helper = OPTIONS_HELPER.exec(call)?.[1];
  if (helper === undefined) return call;
  const declared = source.indexOf(`function ${helper}(`);
  if (declared === -1) return call;
  const body = source.indexOf("  return {", declared);
  return call + balanced(source, body + "  return {".length, "{", "}");
}

function unwiredCalls(file: string, source: string): readonly string[] {
  return [...source.matchAll(CALL)].flatMap((match) => {
    const call = balanced(source, match.index + match[0].length, "(", ")");
    const options = optionsText(source, call);
    const logged = /\blog(?:,|: (?!undefined\b))/u.test(options);
    // The adapters of the model gateway bind the id to the sink instead.
    const correlated = options.includes("logContext") || source.includes("withCorrelationId(");
    if (logged && correlated) return [];
    return [`${file}:${String(source.slice(0, match.index).split("\n").length)}`];
  });
}

describe("outbound request log wiring", () => {
  const files = globSync("packages/*/src/**/*.ts").filter((file) => !file.includes(".test."));

  it("passes a log and a correlation id with every production gatewayFetch call", () => {
    const callers = files.filter((file) => readFileSync(file, "utf8").search(CALL) !== -1);
    expect(callers.length).toBeGreaterThan(10);
    const unwired = files
      .filter((file) => !WIRED_BY_TYPE.has(file))
      .flatMap((file) => unwiredCalls(file, readFileSync(file, "utf8")));
    expect(unwired).toEqual([]);
  });

  it.each([
    ["no options", "x;\nawait gatewayFetch(url(1));"],
    ["no log", "x;\nawait gatewayFetch(url, { method, logContext });"],
    ["an undefined log", "x;\nawait gatewayFetch(url, { log: undefined, logContext });"],
    ["no correlation id", "x;\nawait gatewayFetch(url, { log: sink });"],
    [
      "a helper that sets no log",
      "x;\nawait gatewayFetch(url, fetchOptions(a));\nfunction fetchOptions(a) {\n  return { logContext };\n}",
    ],
  ])("names a call with %s", (_name, source) => {
    expect(unwiredCalls("a.ts", source)).toEqual(["a.ts:2"]);
  });

  it("accepts a log given at the call or by its helper", () => {
    expect(unwiredCalls("a.ts", "gatewayFetch(url, { log: sink, logContext })")).toEqual([]);
    const helper = "function fetchOptions(a) {\n  return { log: a.log, logContext };\n}";
    expect(unwiredCalls("a.ts", `gatewayFetch(url, fetchOptions(a));\n${helper}`)).toEqual([]);
  });
});
