import { describe, expect, it } from "vitest";

import type { IndexingJobError } from "@oscharko-dev/keiko-contracts";

import {
  NO_GATEWAY_EVIDENCE,
  followedBy,
  gatewayEvidenceOf,
  streakAfter,
} from "./gateway-evidence.js";

const LOST: IndexingJobError = {
  code: "EMBEDDING_ADAPTER_FAILED",
  message: "timeout",
  transient: true,
};
const REFUSED: IndexingJobError = { code: "EMBEDDING_ADAPTER_FAILED", message: "invalid" };
const STOPPED: IndexingJobError = { code: "CANCELLED", message: "stopped" };

const TOO_LONG: IndexingJobError = { code: "CHUNKING_FAILED", message: "tokenizer failed" };

const answered = { answered: true, unanswered: false };
const unanswered = { answered: false, unanswered: true };

describe("gatewayEvidenceOf", () => {
  it.each([
    { name: "every vector", chunks: 4, vectors: 4, errors: [], expected: answered },
    { name: "nothing asked", chunks: 0, vectors: 0, errors: [], expected: NO_GATEWAY_EVIDENCE },
    { name: "no vector", chunks: 4, vectors: 0, errors: [LOST], expected: unanswered },
    { name: "a quarter", chunks: 4, vectors: 1, errors: [LOST], expected: unanswered },
    { name: "exactly half", chunks: 4, vectors: 2, errors: [LOST], expected: unanswered },
    { name: "most", chunks: 4, vectors: 3, errors: [LOST], expected: NO_GATEWAY_EVIDENCE },
    { name: "a refusal", chunks: 4, vectors: 0, errors: [LOST, REFUSED], expected: answered },
    { name: "a stop", chunks: 4, vectors: 0, errors: [STOPPED], expected: NO_GATEWAY_EVIDENCE },
    { name: "loss and stop", chunks: 4, vectors: 0, errors: [LOST, STOPPED], expected: unanswered },
    {
      name: "a text never sent",
      chunks: 4,
      vectors: 0,
      errors: [TOO_LONG],
      expected: NO_GATEWAY_EVIDENCE,
    },
    {
      name: "loss and a text never sent",
      chunks: 4,
      vectors: 0,
      errors: [LOST, TOO_LONG],
      expected: unanswered,
    },
  ])("judges $name", ({ chunks, vectors, errors, expected }) => {
    expect(gatewayEvidenceOf(chunks, vectors, errors)).toEqual(expected);
  });
});

describe("the streak over one document's calls", () => {
  it("counts several unanswered calls of one document once", () => {
    expect(streakAfter(2, followedBy(followedBy(undefined, unanswered), unanswered))).toBe(3);
  });

  it("starts again at an answer and counts what failed after it", () => {
    expect(streakAfter(4, followedBy(unanswered, answered))).toBe(0);
    expect(streakAfter(4, followedBy(answered, unanswered))).toBe(1);
  });

  it("leaves the streak alone when a call proves nothing", () => {
    expect(streakAfter(4, NO_GATEWAY_EVIDENCE)).toBe(4);
    expect(followedBy(unanswered, NO_GATEWAY_EVIDENCE)).toEqual(unanswered);
    expect(followedBy(answered, NO_GATEWAY_EVIDENCE)).toEqual(answered);
  });
});
