import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ASK_HUMAN_INPUT_FIELDS,
  ASK_HUMAN_INPUT_PROBLEMS,
  ASK_HUMAN_INPUT_SCHEMA,
  ASK_HUMAN_KINDS,
  ASK_HUMAN_LIMITS,
  ASK_HUMAN_RESPONSE_REFUSALS,
  ASK_HUMAN_RESULT_STATUSES,
  ASK_HUMAN_SURFACES,
  ASK_HUMAN_TOOL_DESCRIPTION,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanAnswered,
  type AskHumanCallResult,
  type AskHumanPermissionAnswered,
  type AskHumanResult,
} from "./ask-human.js";

describe("ask_human wire contract", () => {
  it("keeps the schema of #4839 section 1: five fields, three required, nothing else", () => {
    expect(ASK_HUMAN_INPUT_SCHEMA.required).toEqual(["kind", "question", "why"]);
    expect(ASK_HUMAN_INPUT_SCHEMA.additionalProperties).toBe(false);
    expect(Object.keys(ASK_HUMAN_INPUT_SCHEMA.properties)).toEqual([
      "kind",
      "question",
      "why",
      "reference",
      "options",
    ]);
    expect(ASK_HUMAN_INPUT_SCHEMA.properties.kind.enum).toEqual([
      "missing_knowledge",
      "needs_internet",
      "needs_permission",
      "unclear_request",
    ]);
  });

  it("derives every schema bound from the one limits table", () => {
    const { properties } = ASK_HUMAN_INPUT_SCHEMA;
    expect(properties.question.maxLength).toBe(500);
    expect(properties.why.maxLength).toBe(1000);
    expect(properties.reference.maxLength).toBe(300);
    expect(properties.options.maxItems).toBe(4);
    expect(properties.options.items.maxLength).toBe(80);
    // A call that matches the schema is never refused as empty.
    expect(properties.question.minLength).toBe(1);
    expect(properties.why.minLength).toBe(1);
    expect(properties.reference.minLength).toBe(1);
    expect(properties.options.minItems).toBe(1);
    expect(properties.options.items.minLength).toBe(1);
    for (const text of [
      properties.question,
      properties.why,
      properties.reference,
      properties.options.items,
    ]) {
      const blank = new RegExp(text.pattern, "u");
      expect(blank.test(" \n\t ")).toBe(false);
      expect(blank.test(" a ")).toBe(true);
    }
    expect(ASK_HUMAN_LIMITS.defaultRequestsPerRun).toBe(20);
    expect(ASK_HUMAN_LIMITS.materialMaxItems).toBe(8);
    expect(ASK_HUMAN_LIMITS.materialMaxBytes).toBe(2 * 1024 * 1024);
    expect(ASK_HUMAN_LIMITS.answerMaxBytes).toBe(8 * 1024 * 1024);
  });

  it("serializes the tool definition within the 8 KiB tool-list bound of ADR-0186 D2", () => {
    const definition = JSON.stringify({
      name: ASK_HUMAN_TOOL_NAME,
      description: ASK_HUMAN_TOOL_DESCRIPTION,
      inputSchema: ASK_HUMAN_INPUT_SCHEMA,
    });
    expect(new TextEncoder().encode(definition).byteLength).toBeLessThanOrEqual(8 * 1024);
    expect(JSON.parse(definition)).toMatchObject({ name: "ask_human" });
  });

  it("tells the model to try its tools first and never to ask for credentials", () => {
    expect(ASK_HUMAN_TOOL_DESCRIPTION).toContain("Ask the person instead of guessing.");
    expect(ASK_HUMAN_TOOL_DESCRIPTION).toContain("First use the tools you have");
    expect(ASK_HUMAN_TOOL_DESCRIPTION).toContain("Never ask for passwords, keys or tokens.");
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
    expectTypeOf<AskHumanPermissionAnswered["authority"]>().toEqualTypeOf<"none">();
    expectTypeOf<AskHumanPermissionAnswered["permission"]>().toEqualTypeOf<"not_granted">();
    expectTypeOf<AskHumanPermissionAnswered["kind"]>().toEqualTypeOf<"needs_permission">();
    expectTypeOf<Extract<AskHumanAnswered["kind"], "needs_permission">>().toEqualTypeOf<never>();
    type AnswerKeys = keyof AskHumanAnswered | keyof AskHumanPermissionAnswered;
    expectTypeOf<Extract<AnswerKeys, "approved" | "granted" | "allowed">>().toEqualTypeOf<never>();
    // A permission answer carries no picked option that could read as "yes, go ahead".
    expectTypeOf<
      Extract<keyof AskHumanPermissionAnswered["answer"], "option">
    >().toEqualTypeOf<never>();
  });

  it("keeps the structural refusal apart from the closed outcomes", () => {
    expectTypeOf<Extract<AskHumanResult, { status: "refused" }>>().toEqualTypeOf<never>();
    expectTypeOf<
      Extract<AskHumanCallResult, { status: "refused" }>["status"]
    >().toEqualTypeOf<"refused">();
  });
});
