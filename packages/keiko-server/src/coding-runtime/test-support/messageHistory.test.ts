import { MIN_BACKGROUND_DOCUMENTS } from "@oscharko-dev/keiko-memory-retrieval";
import { expect, it } from "vitest";
import { messageWordBackground } from "./messageHistory.js";

it("keeps the Coding recall fixture large enough to distinguish project words from everyday words", () => {
  const history = messageWordBackground();
  expect(history.documentCount).toBeGreaterThanOrEqual(MIN_BACKGROUND_DOCUMENTS);
  expect(history.documentsStating("the")).toBe(39);
  expect(history.documentsStating("this")).toBe(15);
  expect(history.documentsStating("with")).toBe(2);
  for (const word of ["format", "formats", "repository", "prettier"]) {
    expect(history.documentsStating(word), word).toBe(0);
  }
});
