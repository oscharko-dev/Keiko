import { describe, expect, it } from "vitest";
import { parseGitHubReviewTemplate } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../../tests/support/property-testing.js";
import { auditGitHubReview, type GitHubAuditTemplate } from "./reviewAudit.js";

const HEADINGS = ["Summary", "Risks", "Decision", "Tests"] as const;
const REVISION = "d".repeat(40);
const TRAILER = `Review provenance | Template Team v1 | Template revision ${REVISION} | Head ${"e".repeat(40)} | Check conforms | Prepared with Keiko`;

function catalog(): readonly GitHubAuditTemplate[] {
  const result = parseGitHubReviewTemplate(
    [
      "---",
      "keiko: github-review-template",
      "name: Team",
      "version: 1",
      "language: en",
      "---",
      ...HEADINGS.flatMap((heading) => [`## ${heading}`, "Guidance."]),
    ].join("\n"),
  );
  if (!result.ok) throw new Error("Invalid synthetic template");
  return [{ template: result.template, revision: REVISION }];
}

function review(present: readonly boolean[]): string {
  const sections = HEADINGS.flatMap((heading, index) =>
    present[index] === true ? [`## ${heading}`, "Written text."] : [],
  );
  return [...sections, "", TRAILER].join("\n");
}

describe("review audit conformance rule", () => {
  it("lacks exactly the headings a review omits, whatever its trailer claims", async () => {
    const templates = catalog();
    const seen = { follows: 0, lacks: 0 };
    const name = "audit lacking sections equal the omitted template headings";
    await checkProperty({
      name,
      generate: (random) => HEADINGS.map(() => random.chance(0.7)),
      property: (present) => {
        const verdict = auditGitHubReview(review(present), templates);
        const omitted = HEADINGS.filter((_heading, index) => present[index] !== true);
        if (omitted.length === 0) {
          seen.follows += 1;
          expect(verdict.status).toBe("follows");
        } else {
          seen.lacks += 1;
          expect(verdict).toMatchObject({ status: "lacks", lacking: omitted });
        }
      },
    });
    const { runs } = propertySettings({ name });
    // A review keeps every one of four headings with probability 0.7^4, about 0.24.
    assertFrequencyFloor({
      what: "complete review",
      count: seen.follows,
      runs,
      share: 0.1,
      validatedRuns: 200,
    });
    assertFrequencyFloor({
      what: "review lacking a heading",
      count: seen.lacks,
      runs,
      share: 0.5,
      validatedRuns: 200,
    });
  });
});
