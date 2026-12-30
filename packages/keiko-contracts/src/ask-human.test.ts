import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ASK_HUMAN_INPUT_FIELDS,
  ASK_HUMAN_INPUT_PROBLEMS,
  ASK_HUMAN_INPUT_SCHEMA,
  ASK_HUMAN_KINDS,
  ASK_HUMAN_LIMITS,
  ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
  askHumanLanguage,
  ASK_HUMAN_RESPONSE_REFUSALS,
  ASK_HUMAN_RESULT_STATUSES,
  ASK_HUMAN_SURFACES,
  ASK_HUMAN_STATUS_INPUT_SCHEMA,
  ASK_HUMAN_STATUS_TOOL_DESCRIPTION,
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_DESCRIPTION,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanAnswered,
  type AskHumanCallResult,
  type AskHumanResumption,
  type AskHumanResult,
} from "./ask-human.js";

describe("ask_human wire contract", () => {
  it("keeps exactly the two information kinds and the four call fields", () => {
    expect(ASK_HUMAN_INPUT_SCHEMA.required).toEqual(["kind", "question", "why"]);
    expect(ASK_HUMAN_INPUT_SCHEMA.additionalProperties).toBe(false);
    expect(Object.keys(ASK_HUMAN_INPUT_SCHEMA.properties)).toEqual([
      "kind",
      "question",
      "why",
      "reference",
    ]);
    expect(ASK_HUMAN_KINDS).toEqual(["needs_internet", "needs_source"]);
    expect(ASK_HUMAN_INPUT_SCHEMA.properties.kind.enum).toEqual(ASK_HUMAN_KINDS);
  });

  it("derives every schema bound from the one limits table", () => {
    const { properties } = ASK_HUMAN_INPUT_SCHEMA;
    expect(properties.question.maxLength).toBe(500);
    expect(properties.why.maxLength).toBe(1000);
    expect(properties.reference.maxLength).toBe(300);
    // A call that matches the schema is never refused as empty.
    expect(properties.question.minLength).toBe(1);
    expect(properties.why.minLength).toBe(1);
    expect(properties.reference.minLength).toBe(1);
    for (const text of [properties.question, properties.why, properties.reference]) {
      const blank = new RegExp(text.pattern, "u");
      expect(blank.test(" \n\t ")).toBe(false);
      expect(blank.test(" a ")).toBe(true);
    }
    expect(ASK_HUMAN_LIMITS.defaultRequestsPerRun).toBe(20);
    expect(ASK_HUMAN_LIMITS.materialMaxItems).toBe(8);
    expect(ASK_HUMAN_LIMITS.materialMaxBytes).toBe(2 * 1024 * 1024);
    expect(ASK_HUMAN_LIMITS.answerMaxBytes).toBe(8 * 1024 * 1024);
  });

  it("serializes both tool definitions within the 8 KiB tool-list bound", () => {
    const listing = [
      {
        name: ASK_HUMAN_TOOL_NAME,
        description: ASK_HUMAN_TOOL_DESCRIPTION,
        inputSchema: ASK_HUMAN_INPUT_SCHEMA,
      },
      {
        name: ASK_HUMAN_STATUS_TOOL_NAME,
        description: ASK_HUMAN_STATUS_TOOL_DESCRIPTION,
        inputSchema: ASK_HUMAN_STATUS_INPUT_SCHEMA,
      },
    ];
    expect(new TextEncoder().encode(JSON.stringify(listing)).byteLength).toBeLessThanOrEqual(
      8 * 1024,
    );
    expect(listing.map(({ name }) => name)).toEqual(["ask_human", "ask_human_status"]);
  });

  it("describes status collection without accepting a response or authority", () => {
    expect(ASK_HUMAN_STATUS_TOOL_NAME).toBe("ask_human_status");
    expect(ASK_HUMAN_STATUS_TOOL_DESCRIPTION).toContain("request id");
    expect(ASK_HUMAN_STATUS_INPUT_SCHEMA).toEqual({
      type: "object",
      required: ["requestId"],
      additionalProperties: false,
      properties: { requestId: { type: "string", minLength: 1, maxLength: 128 } },
    });
  });

  it("directs the model to retrieve inaccessible information after using its tools", () => {
    for (const instruction of [
      "only to get information you need but cannot access",
      "workspace files, Knowledge Pods, and retrieval",
      "one specific piece of information per call",
      "where the person can probably find it",
      "clarify a task, ask the person to choose, or get consent for an action",
      "Never ask for passwords, keys or tokens.",
      "the person supplied it",
    ])
      expect(ASK_HUMAN_TOOL_DESCRIPTION).toContain(instruction);
  });

  it("keeps every closed vocabulary closed and free of duplicates", () => {
    for (const list of [
      ASK_HUMAN_KINDS,
      ASK_HUMAN_SURFACES,
      ASK_HUMAN_RESULT_STATUSES,
      ASK_HUMAN_INPUT_FIELDS,
      ASK_HUMAN_INPUT_PROBLEMS,
      ASK_HUMAN_RESPONSE_REFUSALS,
    ]) {
      expect(new Set(list).size).toBe(list.length);
    }
    expect(ASK_HUMAN_SURFACES).toContain("standalone");
    expect(ASK_HUMAN_RESULT_STATUSES).toEqual([
      "pending",
      "answered",
      "declined",
      "dismissed",
      "budget_exhausted",
      "duplicate",
      "run_ended",
    ]);
  });

  it("makes an answer impossible to read as granted authority", () => {
    expectTypeOf<AskHumanAnswered["authority"]>().toEqualTypeOf<"none">();
    expectTypeOf<AskHumanAnswered["kind"]>().toEqualTypeOf<(typeof ASK_HUMAN_KINDS)[number]>();
    expectTypeOf<keyof AskHumanAnswered["answer"]>().toEqualTypeOf<"text" | "material">();
    expectTypeOf<
      Extract<keyof AskHumanAnswered, "approved" | "granted" | "allowed">
    >().toEqualTypeOf<never>();
  });

  it("puts the missing-information instruction on every terminal no-answer outcome", () => {
    type NoAnswer = Exclude<
      AskHumanCallResult | AskHumanResumption["result"],
      { status: "pending" | "answered" | "duplicate" }
    >;
    expectTypeOf<NoAnswer["instruction"]>().toEqualTypeOf<
      typeof ASK_HUMAN_NO_INFORMATION_INSTRUCTION
    >();
    expect(ASK_HUMAN_NO_INFORMATION_INSTRUCTION).toContain(
      "Say in your result what information is missing.",
    );
    expect(ASK_HUMAN_NO_INFORMATION_INSTRUCTION).toContain(
      "Do not invent it or ask for it again, even in different words.",
    );
  });

  it.each([
    ["de-CH,en;q=0.5", "de"],
    ["fr,de;q=0.6,en;q=0.8", "en"],
    ["DE;q=0,*;q=0.4", "en"],
    ["de;q=1.1", "en"],
    ["de ; Q=1.000, en", "de"],
    ["de;q=1.001", "en"],
    ["de;q=0.1234", "en"],
    ["de;q=1;q=0", "en"],
    ["de;q=0, de;q=0.5", "de"],
    ["*-x;q=1, de;q=0.2", "de"],
    ["de_DE", "en"],
    [null, "en"],
    ["de,".repeat(400), "en"],
  ])("chooses a supported display language for %s", (hint, language) => {
    expect(askHumanLanguage(hint)).toBe(language);
  });

  it("honors an explicit English exclusion despite a wildcard", () => {
    expect(askHumanLanguage("en;q=0, de;q=0.8, *;q=1")).toBe("de");
  });

  it("keeps the structural refusal apart from the closed outcomes", () => {
    expectTypeOf<Extract<AskHumanResult, { status: "refused" }>>().toEqualTypeOf<never>();
    expectTypeOf<
      Extract<AskHumanCallResult, { status: "refused" }>["status"]
    >().toEqualTypeOf<"refused">();
  });
});
