import { describe, expect, it } from "vitest";

import { recordPodAnswer } from "../testing/release-lab/customer-pod.mjs";

// The fields an installed 1.7.1, 1.7.2 and 1.8.0 answer a Pod question with.
const answer = (changes = {}, status = 200) => ({
  status,
  json: {
    groundingKind: "local-knowledge",
    assistantMessageId: "answer-1",
    content: "The sample is named Cobalt.",
    noEvidence: false,
    ...changes,
  },
});

describe("a grounded Pod turn of the customer gate", () => {
  it("counts an answer the Pod was read for", () => {
    const answers = new Set();
    recordPodAnswer(answer(), answers, 1);
    expect([...answers]).toEqual(["answer-1"]);
  });

  it.each([
    ["a refusal", answer({}, 403)],
    ["no stored answer", answer({ assistantMessageId: undefined })],
    ["an answer from somewhere else", answer({ content: "I do not know." })],
    ["an answer without the Pod", answer({ noEvidence: true })],
    ["no statement about the Pod", answer({ noEvidence: undefined })],
  ])("refuses %s", (_name, result) => {
    expect(() => recordPodAnswer(result, new Set(), 3)).toThrow("grounded turn 3");
  });

  it("refuses the same answer a second time", () => {
    expect(() => recordPodAnswer(answer(), new Set(["answer-1"]), 2)).toThrow("grounded turn 2");
  });
});
