import { expect, it } from "vitest";
import { checkProperty, propertySettings } from "../../../../tests/support/property-testing.js";
import { GITHUB_SEARCH_QUERY_MAX, validGitHubSearch } from "./requests.js";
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
        expect(validGitHubSearch(tool, "e\u0301" + body)).toBe(
          body.length + 2 <= GITHUB_SEARCH_QUERY_MAX,
        );
        accepted++;
        for (const forbidden of [":", '"', "\\", "：", "\r", "\n", "\t", "\u0000"]) {
          expect(
            validGitHubSearch(tool, body.slice(0, position) + forbidden + body.slice(position)),
          ).toBe(false);
          refused++;
        }
        for (const prefix of [" ", "-", "(", "\u0301"]) {
          expect(validGitHubSearch(tool, prefix + body)).toBe(false);
          refused++;
        }
      }
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(accepted).toBe(runs * tools.length);
  expect(refused).toBe(runs * tools.length * 12);
});
it("rejects overlong native search terms at the 200-code-unit boundary", () => {
  for (const tool of tools) {
    expect(validGitHubSearch(tool, "a".repeat(200))).toBe(true);
    for (const length of [201, 4096, 1_000_000])
      expect(validGitHubSearch(tool, "a".repeat(length))).toBe(false);
  }
});
