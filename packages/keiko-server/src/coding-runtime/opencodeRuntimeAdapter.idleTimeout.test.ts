import { OPENCODE_TOOL_PROFILES } from "@oscharko-dev/keiko-tool-catalog";
import { describe, expect, it } from "vitest";
import { facadeFetchSource } from "./opencodePluginFacadeFetch.js";
import {
  createGeneratedOpenCodeBundle,
  createGeneratedOpenCodeV2Plugins,
} from "./opencodeRuntimeAdapter.js";

// 2026-11-29 (UI walk on 1.5.11): a shell approval left open for six minutes was cancelled although
// the human-decision wait is an hour. The sidecar runs on Bun, whose fetch ends a request that
// receives nothing for five minutes unless it passes `timeout: false`; the governed call's own
// AbortSignal is meant to be the only bound. Every generated call to Keiko's tool facade therefore
// opts out of Bun's idle timer. Since #4698 every call goes through the one shared reader
// `facadeFetch`, which hands the caller's options to `fetch` unchanged.

function generatedSources(): readonly string[] {
  return [
    ...Object.values(createGeneratedOpenCodeBundle().toolSources),
    ...OPENCODE_TOOL_PROFILES.flatMap((profile) =>
      Object.values(createGeneratedOpenCodeV2Plugins(profile)),
    ),
  ];
}

function facadeCalls(source: string): readonly string[] {
  return source.match(/await facadeFetch\(endpoint, \{[^}]*/gu) ?? [];
}

describe("generated calls to Keiko's tool facade", () => {
  it("never let Bun's five-minute idle timer end a call waiting for a human decision", () => {
    const calls = generatedSources().flatMap((source) => facadeCalls(source));

    // The ask, the governed tool call, the native policy check and the web search all call it.
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) {
      expect(call).toContain("timeout: false");
      expect(call).toMatch(/signal/u);
    }
    // The shared reader passes those options through as they are, a retry's included (it only adds
    // the generation header to the caller's own options), and no call bypasses it.
    const reader = facadeFetchSource().join("\n");
    expect(reader).toContain("let attempt = init;");
    expect(reader).toContain("await fetch(endpoint, attempt)");
    expect(reader).toContain("attempt = { ...init, headers: { ...init.headers,");
    expect(reader.match(/attempt =/gu)).toHaveLength(2);
    for (const source of generatedSources()) {
      expect(source.split(reader).join("")).not.toMatch(/await fetch\(endpoint/u);
    }
  });
});
