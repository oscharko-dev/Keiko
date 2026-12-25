/* The quick check compares this clone's release tags with the published ones (#4995). */
import { describe, expect, it } from "vitest";

import { checkProperty } from "../../tests/support/property-testing.ts";
import { releaseRepository, releaseTagProblem } from "../lib/release-tags.mjs";

const repository = "https://example.invalid/repo.git";
const problem = (local, published) => releaseTagProblem({ local, published, repository });

describe("the release tags of a clone", () => {
  it("takes the commit of an annotated tag, not the tag object", () => {
    const published = "aaa refs/tags/v1.0.0\nccc refs/tags/v1.0.0^{}";
    expect(problem("ccc refs/tags/v1.0.0", published)).toBeUndefined();
    expect(problem("aaa refs/tags/v1.0.0", published)).toContain("another commit here: v1.0.0");
  });

  it("looks at release tags only", () => {
    const local = "ccc refs/tags/v1.0.0\nddd refs/tags/nightly\neee refs/tags/v2.0.0-rc.1";
    expect(problem(local, "ccc refs/tags/v1.0.0")).toBeUndefined();
  });

  it("names every release of a clone that has no tag at all", () => {
    expect(problem(undefined, "ccc refs/tags/v1.0.0")).toContain("missing here: v1.0.0");
  });

  it("asks the manifest's repository, and origin without one", () => {
    expect(releaseRepository({ repository: { url: `git+${repository}` } })).toBe(repository);
    expect(releaseRepository({})).toBe("origin");
  });

  it("finds exactly the tags that differ, in any order", async () => {
    const line = ([name, commit]) => `${commit} refs/tags/${name}`;
    await checkProperty({
      name: "release tags that differ",
      generate: (random) => {
        const count = random.integer(1, 8);
        const tags = Array.from({ length: count }, (_value, index) => [
          `v${String(random.integer(0, 3))}.${String(index)}.0`,
          random.integer(1, 0xfffff).toString(16),
        ]);
        return { tags, dropped: random.integer(0, count - 1) };
      },
      property: ({ tags, dropped }) => {
        const published = tags.map(line).join("\n");
        expect(problem(tags.toReversed().map(line).join("\n"), published)).toBeUndefined();
        const local = tags.filter((_tag, index) => index !== dropped).map(line);
        const found = problem(local.join("\n"), published);
        expect(found.split("\n").filter((text) => text.startsWith("  "))).toEqual([
          `  missing here: ${tags[dropped][0]}`,
        ]);
      },
    });
  });
});
