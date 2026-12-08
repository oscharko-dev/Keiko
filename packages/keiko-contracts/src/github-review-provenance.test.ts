import { describe, expect, it } from "vitest";
import {
  GITHUB_REVIEW_PROVENANCE_LINE_MAX,
  gitHubReviewLines,
  readGitHubReviewProvenance,
} from "./github-review-provenance.js";

const COMMIT = "c".repeat(40);
const TEMPLATE_TRAILER = `Review provenance | Template Team review v1 | Template revision ${COMMIT} | Head abc | Check conforms | Published by Keiko`;

describe("GitHub review provenance trailer", () => {
  it("reads a template trailer as what it claims", () => {
    expect(readGitHubReviewProvenance(`## Summary\nFine.\n\n${TEMPLATE_TRAILER}\n`)).toEqual({
      kind: "template",
      name: "Team review",
      version: 1,
      revision: COMMIT,
    });
  });

  it.each([
    ["a body without a trailer", "Body.", { kind: "absent" }],
    ["an empty body", "", { kind: "absent" }],
    [
      "a review without a template",
      "Review provenance | Template none | Template revision none | Head abc | Check not-applied | x",
      { kind: "none" },
    ],
    ["a disclosure", "Review provenance | Head abc | Disclosure text", { kind: "disclosure" }],
    ["a broken trailer", "Review provenance | Template broken", { kind: "malformed" }],
    [
      "a trailer over the line bound",
      "Review provenance | " + "x".repeat(GITHUB_REVIEW_PROVENANCE_LINE_MAX),
      { kind: "malformed" },
    ],
    ["a trailer that is not the last line", `${TEMPLATE_TRAILER}\nMore text.`, { kind: "absent" }],
  ] as const)("classifies %s", (_, body, expected) => {
    expect(readGitHubReviewProvenance(body)).toEqual(expected);
  });

  it("reads every line ending as a line feed", () => {
    expect(gitHubReviewLines("a\r\nb\rc\n\n")).toEqual(["a", "b", "c"]);
    expect(readGitHubReviewProvenance(`Fine.\r\n${TEMPLATE_TRAILER}\r\n`)).toMatchObject({
      kind: "template",
    });
  });
});
