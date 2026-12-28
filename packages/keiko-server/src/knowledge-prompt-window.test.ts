// Field report 1.1.13: the Knowledge Pod answer prompt ignored the answering model's window, so a
// small deployment refused every grounded question and a provider-reported window left nothing to
// re-plan. These pin the fitting rule: keep the highest-ranked references that fit, refuse locally
// when not even one fits, and leave body-free evidence of both.
import { afterEach, describe, expect, it } from "vitest";
import { deriveContextProfile } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { ContextOverflowError } from "@oscharko-dev/keiko-security/errors/gateway";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { capExcerpt } from "@oscharko-dev/keiko-local-knowledge";
import { passagePromptLabel, SHORTENED_PASSAGES_PROMPT_RULE } from "./knowledge-passage-budget.js";
import { fitKnowledgePrompt, type KnowledgePromptInput } from "./knowledge-prompt-window.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

afterEach(() => {
  resetServerLogger();
});

const EXCERPT = "Die Kontoeröffnung setzt eine erfolgreiche Legitimationsprüfung voraus. ".repeat(
  20,
);

function render(count: number): {
  readonly messages: readonly { readonly role: "system" | "user"; readonly content: string }[];
} {
  const citations = Array.from(
    { length: count },
    (_, index) => `[${String(index + 1)}] ${EXCERPT}`,
  );
  return {
    messages: [
      { role: "system", content: "Answer from the citations." },
      { role: "user", content: ["Question: Welche Kontoarten?", ...citations].join("\n") },
    ],
  };
}

function profile(maxInputTokens: number): ReturnType<typeof deriveContextProfile> {
  return deriveContextProfile({
    maxInputTokens,
    reservedOutputTokens: 512,
    safetyMarginTokens: 64,
  });
}

function capture(): ReturnType<typeof createBufferedServerLogSink> {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  return sink;
}

describe("fitKnowledgePrompt", () => {
  it("sends every reference when the prompt fits and records nothing", () => {
    const sink = capture();
    const fitted = fitKnowledgePrompt(16, render, profile(128_000), { correlationId: "corr-fits" });
    expect(fitted.referenceCount).toBe(16);
    expect(sink.events).toHaveLength(0);
  });

  it("keeps the highest-ranked references that fit a small window", () => {
    const sink = capture();
    const fitted = fitKnowledgePrompt(16, render, profile(3_072), { correlationId: "corr-trim" });
    expect(fitted.referenceCount).toBeGreaterThan(0);
    expect(fitted.referenceCount).toBeLessThan(16);
    expect(fitted.prompt).toEqual(render(fitted.referenceCount));
    // The largest fitting count (PR #3678 review): one more reference would not fit.
    const window = profile(3_072);
    const tokens = (count: number): number =>
      countGatewayPromptTokens(render(count), window.tokenAccounting, {
        contextWindow: window.maxInputTokens,
      });
    expect(tokens(fitted.referenceCount)).toBeLessThanOrEqual(window.effectiveInputBudget);
    expect(tokens(fitted.referenceCount + 1)).toBeGreaterThan(window.effectiveInputBudget);
    const line = formatActivityLogProofLine(sink.events[0] ?? {});
    const record = expectActivityLogProof("search.prompt.window-fitted.line", line);
    expect(record).toMatchObject({
      correlationId: "corr-trim",
      state: "trimmed",
      referenceCount: 16,
      sentReferenceCount: fitted.referenceCount,
    });
  });

  it("refuses locally when not even one reference fits", () => {
    const sink = capture();
    const diagnostics: ServerDiagnosticRecord[] = [];
    expect(() =>
      fitKnowledgePrompt(16, render, profile(900), {
        correlationId: "corr-refused",
        diagnostics: { record: (record) => diagnostics.push(record) },
      }),
    ).toThrow(ContextOverflowError);
    const record = expectActivityLogProof(
      "search.prompt.window-fitted.line",
      formatActivityLogProofLine(sink.events[0] ?? {}),
    );
    expect(record).toMatchObject({
      correlationId: "corr-refused",
      errorKind: "invalid-request",
      state: "refused",
      sentReferenceCount: 0,
    });
    expect((record as { readonly promptTokens: number }).promptTokens).toBeGreaterThan(
      profile(900).effectiveInputBudget,
    );
    // PR #3678 review: the refusal never reaches the gateway, so it carries its own structured
    // failure diagnostic on the request's correlation.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      correlationId: "corr-refused",
      operation: "search.prompt.window-fitted",
      source: "knowledge-prompt-window.fit",
      errorClass: "ContextOverflowError",
    });
    expect(diagnostics[0]?.frames?.length ?? 0).toBeGreaterThan(0);
  });

  it("sends the full prompt when no profile is known", () => {
    expect(
      fitKnowledgePrompt(4, render, undefined, { correlationId: undefined }).referenceCount,
    ).toBe(4);
  });
});

// Passages give up length before the prompt gives up a passage.
describe("fitKnowledgePrompt with passage lengths", () => {
  const range = { floor: 900, ceiling: 1_440 };
  function cut(
    count: number,
    passageChars: number,
  ): {
    readonly messages: readonly { readonly role: "user"; readonly content: string }[];
  } {
    const passages = Array.from({ length: count }, () => EXCERPT.slice(0, passageChars));
    return { messages: [{ role: "user", content: passages.join("\n") }] };
  }
  function tokens(count: number, passageChars: number): number {
    return countGatewayPromptTokens(cut(count, passageChars), profile(8_000).tokenAccounting, {
      contextWindow: 8_000,
    });
  }
  function windowFor(count: number, passageChars: number): ReturnType<typeof profile> {
    return profile(tokens(count, passageChars) + 576);
  }

  it("keeps every passage at one shorter length and logs that length", () => {
    const sink = capture();
    const fitted = fitKnowledgePrompt(
      8,
      cut,
      windowFor(8, 1_100),
      { correlationId: "corr-cut" },
      range,
    );
    expect(fitted.referenceCount).toBe(8);
    expect(fitted.passageChars).toBeGreaterThanOrEqual(1_100);
    expect(fitted.passageChars).toBeLessThan(range.ceiling);
    const line = sink.events.find((event) => event.op === "search.prompt.window-fitted");
    expect(line?.extra).toMatchObject({
      sentReferenceCount: 8,
      passageCharsLimit: fitted.passageChars,
    });
  });

  it("keeps one whole passage when shortening would add more tokens than it saves", () => {
    const nearFloor = `The complete source ${"is described in the manual. ".repeat(34)}`.slice(
      0,
      905,
    );
    function renderWithRule(count: number, chars: number): ReturnType<typeof render> {
      const shortened = chars < nearFloor.length;
      const evidence = shortened ? `${nearFloor.slice(0, chars - 1)}…` : nearFloor;
      return {
        messages: [
          {
            role: "system",
            content: shortened
              ? `Answer from the citations. ${SHORTENED_PASSAGES_PROMPT_RULE}`
              : "Answer from the citations.",
          },
          { role: "user", content: Array.from({ length: count }, () => evidence).join("\n") },
        ],
      };
    }
    function size(count: number, chars: number): number {
      return countGatewayPromptTokens(renderWithRule(count, chars), profile(8_000).tokenAccounting);
    }
    const budget = size(1, range.ceiling);
    expect(size(1, range.floor)).toBeGreaterThan(budget);
    expect(size(2, range.ceiling)).toBeGreaterThan(budget);
    const fitted = fitKnowledgePrompt(
      2,
      renderWithRule,
      profile(budget + 576),
      { correlationId: "corr-whole-fits" },
      range,
    );
    expect(fitted.referenceCount).toBe(1);
    expect(fitted.prompt).toEqual(renderWithRule(1, range.ceiling));
  });

  it("keeps both passages across an intermediate change in their shortening labels", () => {
    const source = "The complete source is described in the manual. ".repeat(36);
    const excerpts = [source.slice(0, 904).trimEnd(), source.slice(0, 1610).trimEnd()];
    function renderWithLabels(count: number, chars: number): KnowledgePromptInput {
      const projected = excerpts.slice(0, count).map((text) => capExcerpt(text, chars));
      const system = projected.some(({ shortened }) => shortened)
        ? `Answer from the citations. ${SHORTENED_PASSAGES_PROMPT_RULE}`
        : "Answer from the citations.";
      const blocks = projected.map(
        ({ text, shortened }, index) =>
          `${passagePromptLabel(`[${String(index + 1)}] Source`, shortened)}\n\`\`\`text\n${text}\n\`\`\``,
      );
      return {
        messages: [
          { role: "system" as const, content: system },
          { role: "user" as const, content: blocks.join("\n") },
        ],
        completePassageChars: excerpts.map((text) => text.length),
      };
    }
    function size(count: number, chars: number): number {
      return countGatewayPromptTokens(
        renderWithLabels(count, chars),
        profile(8_000).tokenAccounting,
      );
    }
    const budget = size(2, 910);
    expect(size(2, 900)).toBeGreaterThan(budget);
    expect(size(2, 1610)).toBeGreaterThan(budget);
    const fitted = fitKnowledgePrompt(
      2,
      renderWithLabels,
      profile(budget + 576),
      { correlationId: "corr-mixed-lengths" },
      { floor: 900, ceiling: 1610 },
    );
    expect(fitted.referenceCount).toBe(2);
    expect(fitted.passageChars).toBeGreaterThanOrEqual(910);
    expect(size(2, fitted.passageChars)).toBeLessThanOrEqual(budget);
  });

  it("drops a passage only once all are at the floor", () => {
    const fitted = fitKnowledgePrompt(
      8,
      cut,
      windowFor(5, 900),
      { correlationId: "corr-drop" },
      range,
    );
    expect(fitted.referenceCount).toBe(5);
    expect(fitted.passageChars).toBeGreaterThanOrEqual(900);
  });
});
