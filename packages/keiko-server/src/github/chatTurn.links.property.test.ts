import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
} from "../../../../tests/support/property-testing.js";
import { explicitPull } from "./chatTurn.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";

const endpoints = githubConnectionEndpoints("https://github.com");
if (endpoints === undefined) throw new TypeError("Invalid fixture URL");

// Only the parts of a resolved Pod the link reader looks at.
const POD = {
  pod: {
    repositories: [
      { id: 1, owner: "fixture-organization", name: "primary" },
      { id: 2, owner: "fixture-organization", name: "secondary" },
    ],
  },
  binding: { endpoints },
} as unknown as ResolvedGitHubPod;

const LINK = "https://github.com/fixture-organization/secondary/pull/7";

describe("the pull request a message links", () => {
  it("binds the link whatever marks a sentence or Markdown puts around it", async () => {
    const name = "trailing marks never unbind a pasted link";
    const settings = propertySettings({ name });
    let checked = 0;
    await checkProperty<{ readonly before: string; readonly after: string }>({
      name,
      generate: (random) => {
        const marks = (count: number, pool: readonly string[]): string =>
          Array.from({ length: count }, () => random.pick(pool)).join("");
        return {
          before: marks(random.integer(0, 3), ["*", "_", "~", "'", '"', " ", "“", "("]),
          after: marks(random.integer(0, 5), [
            "*",
            "_",
            "~",
            "'",
            '"',
            "”",
            "’",
            ".",
            ",",
            ";",
            ":",
            "!",
            "?",
          ]),
        };
      },
      property: ({ before, after }) => {
        const reference = explicitPull(`Read ${before}${LINK}${after} please`, POD);
        expect(reference).toMatchObject({
          repository: "fixture-organization/secondary",
          number: 7,
        });
        checked += 1;
      },
    });
    expect(checked).toBe(settings.runs);
  });

  it.each([
    ["a long run of hyphenated words", (size: number): string => `${"a-".repeat(size)} ${LINK}`],
    [
      "many written repositories",
      (size: number): string =>
        `${Array.from({ length: size }, (_, index) => `owner/repo${String(index)}`).join(" ")} ${LINK}`,
    ],
    ["many repeated links", (size: number): string => `${LINK} `.repeat(size)],
  ])("reads a message with %s in time linear to its length", (_label, build) => {
    const scaling = measureScaling({
      size: 2048,
      maximumSize: 131_072,
      build,
      run: (content) => explicitPull(content, POD),
    });
    expect(scaling.measurable).toBe(true);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
});
