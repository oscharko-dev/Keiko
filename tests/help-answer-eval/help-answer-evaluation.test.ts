import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { HelpAnswerSourceWire, HelpGuideWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { CLIENT_WINDOW_HELP_TOPICS } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { Gateway } from "@oscharko-dev/keiko-model-gateway";
import {
  helpAnswerModelRequest,
  readHelpAnswer,
} from "../../packages/keiko-server/src/help-answer-prompt.js";

// The fixed evaluation set of #4654. The set itself is checked on every run; the answers of a real
// model are measured only when a person names one (see README.md).

type Topic = (typeof CLIENT_WINDOW_HELP_TOPICS)[number];

interface EvaluationQuestion {
  readonly topic: Topic;
  readonly language: "en" | "de";
  readonly question: string;
  /** Every source that answers it: a step's number, "note", "guide", or "none". */
  readonly sources: readonly string[];
}

const QUESTIONS = JSON.parse(
  readFileSync(new URL("questions.json", import.meta.url), "utf8"),
) as readonly EvaluationQuestion[];

type Messages = Readonly<Record<string, string>>;

/** The shipped guide texts. The browser package is no part of this program, so it is loaded by path. */
async function shippedMessages(language: "en" | "de", name: string): Promise<Messages> {
  const path = `../../packages/keiko-ui/src/lib/i18n-messages.optional.${language}.ts`;
  const loaded = (await import(path)) as Readonly<Record<string, Messages | undefined>>;
  const messages = loaded[name];
  if (messages === undefined) throw new Error(`the ${language} guide texts moved`);
  return messages;
}

const MESSAGES: Readonly<Record<EvaluationQuestion["language"], Messages>> = {
  en: await shippedMessages("en", "OPTIONAL_WIDGET_EN_MESSAGES"),
  de: await shippedMessages("de", "OPTIONAL_WIDGET_DE_MESSAGES"),
};

function guideOf(topic: Topic, language: EvaluationQuestion["language"]): HelpGuideWire {
  const text = (part: string): string | undefined =>
    MESSAGES[language][`help.topic.${topic}.${part}`];
  const required = (part: string): string => {
    const found = text(part);
    if (found === undefined) throw new Error(`no ${part} in the ${language} guide for ${topic}`);
    return found;
  };
  const steps: { title: string; body: string }[] = [];
  for (let step = 1; text(`step${String(step)}.title`) !== undefined; step += 1)
    steps.push({
      title: required(`step${String(step)}.title`),
      body: required(`step${String(step)}.body`),
    });
  return { title: required("title"), lead: required("lead"), steps, note: required("note") };
}

function sourceName(source: HelpAnswerSourceWire): string {
  return source.kind === "step" ? String(source.step) : source.kind;
}

describe("the help answer evaluation set", () => {
  it.each(CLIENT_WINDOW_HELP_TOPICS)("asks %s about steps, its note and the uncovered", (topic) => {
    const asked = QUESTIONS.filter((question) => question.topic === topic);
    expect(asked.length).toBeGreaterThanOrEqual(5);
    expect(new Set(asked.map(({ language }) => language))).toEqual(new Set(["en", "de"]));
    const sources = asked.map((question) => question.sources);
    expect(sources.some((accepted) => accepted.includes("note"))).toBe(true);
    expect(sources.some((accepted) => accepted.includes("none"))).toBe(true);
    expect(sources.some((accepted) => accepted.some((name) => /^\d$/u.test(name)))).toBe(true);
  });

  it.each(QUESTIONS)("expects a source the guide has: $question", (asked) => {
    const { steps } = guideOf(asked.topic, asked.language);
    expect(steps.length).toBeGreaterThan(0);
    for (const name of asked.sources) {
      const reply = {
        content: `SOURCE: ${name}\nText.`,
        finishReason: "stop",
        toolCalls: [],
      } as const;
      const read = readHelpAnswer(reply, steps.length);
      expect(read === undefined ? undefined : sourceName(read.source)).toBe(name);
    }
    // An uncovered question has no second acceptable source: an answer to it is invented.
    if (asked.sources.includes("none")) expect(asked.sources).toEqual(["none"]);
  });
});

const baseUrl = process.env.KEIKO_HELP_EVAL_BASE_URL;
const modelId = process.env.KEIKO_HELP_EVAL_MODEL;
/** The share of questions a model must answer from an accepted source. */
const MINIMUM_CORRECT = 0.9;

describe.runIf(baseUrl !== undefined && modelId !== undefined)("a real model", () => {
  it("answers the set from the guides", { timeout: 60 * 60_000 }, async () => {
    const model = modelId ?? "";
    const gateway = new Gateway({
      providers: [
        {
          modelId: model,
          baseUrl: baseUrl ?? "",
          apiKey: process.env.KEIKO_HELP_EVAL_API_KEY ?? "local",
          timeoutMs: 300_000,
          maxRetries: 1,
          retryBaseDelayMs: 500,
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    });
    const missed: string[] = [];
    let invented = 0;
    for (const { topic, language, question, sources } of QUESTIONS) {
      const guide = guideOf(topic, language);
      const request = { topic, uiLanguage: language, guide, question, history: [] };
      const reply = await gateway.chat(
        helpAnswerModelRequest(request, model, `help-eval-${topic}`),
      );
      const answer = readHelpAnswer(reply, guide.steps.length);
      const named = answer === undefined ? "unusable" : sourceName(answer.source);
      if (sources.includes(named)) continue;
      if (sources.includes("none") && answer !== undefined) invented += 1;
      missed.push(`${topic}: ${question} — expected ${sources.join(" or ")}, got ${named}`);
    }
    const correct = QUESTIONS.length - missed.length;
    process.stdout.write(
      `${[`${model}: ${String(correct)}/${String(QUESTIONS.length)} from an accepted source`, ...missed].join("\n")}\n`,
    );
    expect(invented).toBe(0);
    expect(correct / QUESTIONS.length).toBeGreaterThanOrEqual(MINIMUM_CORRECT);
  });
});
