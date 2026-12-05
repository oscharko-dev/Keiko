import { expect, it } from "vitest";
import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
} from "../../../../tests/support/property-testing.js";
import { validGitHubSearch } from "./requests.js";
const tools = ["github.search-issues", "github.search-pulls", "github.search-code"] as const;
it("accepts plain search terms and rejects a qualifier, quotation mark or escape at any position", async () => {
  const name = "repository-bounded search accepts literal terms and refuses native query syntax";
  let accepted = 0,
    refused = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      body:
        "A" +
        Array.from({ length: r.integer(0, 198) }, () =>
          r.pick(["a", "ä", "中", " ", "+", ".", "/", "9", "_"]),
        ).join(""),
      offset: r.integer(0, 199),
    }),
    property: ({ body, offset }) => {
      const position = offset % (body.length + 1);
      for (const tool of tools) {
        expect(validGitHubSearch(tool, body)).toBe(true);
        accepted++;
        for (const forbidden of [":", '"', "\\"]) {
          expect(
            validGitHubSearch(tool, body.slice(0, position) + forbidden + body.slice(position)),
          ).toBe(false);
          refused++;
        }
      }
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(accepted).toBe(runs * tools.length);
  expect(refused).toBe(runs * tools.length * 3);
});
it("bounds the cost of checking each repository search", () => {
  const scaling = measureScaling({
    size: 256,
    maximumSize: 16_384,
    build: (size) => Array.from({ length: size }, () => "a".repeat(199) + ":"),
    run: (queries) => queries.filter((q) => validGitHubSearch("github.search-issues", q)).length,
  });
  expect(scaling.measurable).toBe(true);
  expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
});
