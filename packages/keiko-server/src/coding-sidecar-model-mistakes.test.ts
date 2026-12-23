import { describe, expect, it } from "vitest";
import { MalformedToolCallError } from "@oscharko-dev/keiko-security/errors/gateway";
import {
  MODEL_MISTAKE_ROUND_BOUND,
  assertModelMistakesBounded,
  withModelMistakeCorrections,
} from "./coding-sidecar-model-mistakes.js";

type Message = Parameters<typeof withModelMistakeCorrections>[0][number];

const UNAVAILABLE =
  '{"error":{"type":"tool.execution","message":"No tool named \\"shell\\" is currently available."},"content":[]}';
const UNREADABLE =
  '{"error":{"type":"tool.input-json","message":"The tool input could not be parsed as JSON."},"content":[]}';
const INVALID_NATIVE =
  '{"error":{"type":"tool.execution","message":"Invalid arguments for tool \\"question\\":\\n- questions: Missing key"},"content":[]}';
const INVALID_KEIKO = '{"status":"invalid","evidence":[]}';
const FAILED =
  '{"error":{"type":"tool.execution","message":"The file does not exist."},"content":[]}';

function call(
  id: string,
  name = "bash",
): { id: string; name: string; arguments: Record<string, unknown> } {
  return { id, name, arguments: {} };
}

function round(
  results: readonly { readonly id: string; readonly name?: string; readonly result?: string }[],
): readonly Message[] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: results.map((entry) => call(entry.id, entry.name)),
    },
    ...results.flatMap((entry) =>
      entry.result === undefined
        ? []
        : [{ role: "tool" as const, content: entry.result, toolCallId: entry.id }],
    ),
  ];
}

const correct = (entry: { readonly name: string }): string | undefined =>
  entry.name === "read" ? undefined : `CORRECTION for ${entry.name}`;

function read(messages: readonly Message[]): ReturnType<typeof withModelMistakeCorrections> {
  return withModelMistakeCorrections(messages, correct);
}

describe("withModelMistakeCorrections", () => {
  it.each([
    ["an unavailable tool", UNAVAILABLE],
    ["a bare refusal of Keiko's own tool", INVALID_KEIKO],
  ])("adds the correction to %s and keeps the runtime's text", (_label, result) => {
    const { messages, correctedToolCallCount, mistakenToolRoundCount } = read(
      round([{ id: "1", result }]),
    );
    expect(messages[1]?.content).toBe(`${result}\n\nCORRECTION for bash`);
    expect({ correctedToolCallCount, mistakenToolRoundCount }).toEqual({
      correctedToolCallCount: 1,
      mistakenToolRoundCount: 1,
    });
  });

  it.each([
    ["unreadable arguments", UNREADABLE],
    ["invalid arguments the runtime explains", INVALID_NATIVE],
  ])("counts %s without a second explanation", (_label, result) => {
    expect(read(round([{ id: "1", result }]))).toMatchObject({
      messages: [{}, { content: result }],
      correctedToolCallCount: 0,
      mistakenToolRoundCount: 1,
    });
  });

  it("counts an unavailable tool even where no correction can be worded", () => {
    expect(read(round([{ id: "1", name: "read", result: UNAVAILABLE }]))).toMatchObject({
      correctedToolCallCount: 0,
      mistakenToolRoundCount: 1,
    });
  });

  it.each([
    ["a tool that ran and failed", FAILED],
    ["a refusal of a call the offer accepts", INVALID_KEIKO],
    ["a finished call", "file content"],
    ["output that only looks like JSON", "{ not json"],
    ["a JSON list", '["error"]'],
    ["a file whose own content names an error", '{"error":"disk full"}'],
  ])("leaves %s alone", (_label, result) => {
    const messages = round([{ id: "1", name: "read", result }]);
    expect(read(messages)).toEqual({
      messages,
      correctedToolCallCount: 0,
      mistakenToolRoundCount: 0,
    });
  });

  it("leaves a result alone that belongs to no call of its round", () => {
    const messages: readonly Message[] = [
      ...round([{ id: "1", result: "ok" }]),
      { role: "tool", content: UNAVAILABLE, toolCallId: "unknown" },
      { role: "tool", content: UNAVAILABLE },
    ];
    expect(read(messages)).toEqual({
      messages,
      correctedToolCallCount: 0,
      mistakenToolRoundCount: 0,
    });
  });

  it("counts only rounds in a row in which every call was a mistake", () => {
    const wrong = round([{ id: "1", result: UNAVAILABLE }]);
    const mixed = round([
      { id: "1", result: UNAVAILABLE },
      { id: "2", name: "read", result: "ok" },
    ]);
    const unanswered = round([{ id: "1", result: UNAVAILABLE }, { id: "2" }]);
    const person: Message = { role: "user", content: "go on" };
    const system: Message = { role: "system", content: "reminder" };
    const rounds = (messages: readonly Message[]): number => read(messages).mistakenToolRoundCount;

    expect(rounds([...wrong, ...wrong, ...wrong])).toBe(3);
    expect(rounds([...wrong, ...mixed])).toBe(0);
    expect(rounds([...wrong, ...mixed, ...wrong])).toBe(1);
    expect(rounds([...wrong, ...unanswered])).toBe(0);
    expect(rounds([...wrong, person])).toBe(0);
    expect(rounds([...wrong, person, ...wrong])).toBe(1);
    expect(rounds([...wrong, system, ...wrong])).toBe(2);
    expect(rounds([])).toBe(0);
  });

  it("reads the same transcript to the same text each time and never changes its input", () => {
    const messages = [
      ...round([{ id: "1", result: UNAVAILABLE }]),
      ...round([{ id: "2", result: FAILED }]),
    ];
    const before = structuredClone(messages);
    expect(read(messages)).toEqual(read(messages));
    expect(messages).toEqual(before);
  });
});

describe("assertModelMistakesBounded", () => {
  it("ends the turn at the bound and not before", () => {
    expect(() => {
      assertModelMistakesBounded(MODEL_MISTAKE_ROUND_BOUND - 1);
    }).not.toThrow();
    expect(() => {
      assertModelMistakesBounded(MODEL_MISTAKE_ROUND_BOUND);
    }).toThrow(MalformedToolCallError);
  });
});
