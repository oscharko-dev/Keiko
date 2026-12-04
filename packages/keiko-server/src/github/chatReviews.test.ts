import { expect, it } from "vitest";
import { requestedReplyComment, requestedReviewEvent } from "./reviewIntent.js";

it.each([
  "Publish it as a comment, do not approve",
  "Veröffentliche als Kommentar, nicht genehmigen",
  "gib mir eine Zusammenfassung",
  "Approve it or request changes",
])("requires an unambiguous human publication command for %s", (content) => {
  expect(requestedReviewEvent(content)).toBeUndefined();
});

it.each([
  ["Publish it", "COMMENT"],
  ["Publish as a comment", "COMMENT"],
  ["Please approve the pull request.", "APPROVE"],
  ["Request changes", "REQUEST_CHANGES"],
  ["Veröffentliche als Kommentar", "COMMENT"],
  ["Genehmige den Pull Request", "APPROVE"],
  ["Fordere Änderungen an", "REQUEST_CHANGES"],
] as const)("accepts an explicit publication command %s", (content, event) => {
  expect(requestedReviewEvent(content)).toBe(event);
});

it("anchors a reply to the single comment named by the person", () => {
  expect(requestedReplyComment("Reply to comment 42: Please mention issue 13.")).toBe(42);
  expect(requestedReplyComment("Antworte auf Kommentar 42 mit Dank.")).toBe(42);
  expect(requestedReplyComment("Summarize comment 42 and tell me how to reply.")).toBeUndefined();
  expect(requestedReplyComment("Reply to comment 42 or 13.")).toBeUndefined();
});
