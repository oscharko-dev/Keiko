import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { checkProperty, type Random } from "../../../../tests/support/property-testing.js";
import { windowsAliasingSpelling, workspaceRelative } from "./opencodeNativePaths.js";

const WORKSPACE = resolve("/work/repo");
const CHARACTERS = ["a", "b", ".", " ", "-", "é"] as const;

function plainSegment(random: Random): string {
  const length = random.integer(1, 5);
  const text = Array.from({ length }, () => random.pick(CHARACTERS)).join("");
  return /^\.+$/u.test(text) ? `${text}x` : text;
}

const plainPath = (random: Random): string =>
  Array.from({ length: random.integer(1, 4) }, () => plainSegment(random)).join("/");

describe("the lexical path rules", () => {
  it("name a file inside the workspace exactly as it was given", async () => {
    await checkProperty({
      name: "workspaceRelative keeps every character of a contained name",
      generate: plainPath,
      property: (path) => {
        expect(workspaceRelative(path, WORKSPACE)).toBe(path);
        expect(workspaceRelative(`${WORKSPACE}/${path}`, WORKSPACE)).toBe(path);
      },
    });
  });

  it("admit no path with a step upwards out of the workspace", async () => {
    await checkProperty({
      name: "workspaceRelative refuses a relative path with a parent segment",
      generate: (random) => `${plainPath(random)}/${"../".repeat(random.integer(1, 5))}x`,
      property: (path) => {
        expect(workspaceRelative(path, WORKSPACE)).toBeUndefined();
      },
    });
  });

  it.each(["/", "\\"])(
    "keeps ordinary Windows names and refuses constructed aliases with %j",
    async (separator) => {
      await checkProperty({
        name: "windowsAliasingSpelling finds a trailing dot or space in any segment",
        generate: (random) => {
          const segments = Array.from(
            { length: random.integer(2, 4) },
            () => `a${plainSegment(random)}z`,
          );
          return { segments, index: random.integer(0, segments.length - 1) };
        },
        property: ({ segments, index }) => {
          const path = segments.join(separator);
          const root = `C:${separator}repo${separator}`;
          expect(windowsAliasingSpelling(path)).toBe(false);
          expect(windowsAliasingSpelling(root + path)).toBe(false);
          for (const suffix of [".", " "]) {
            const aliased = segments
              .map((segment, at) => (at === index ? segment + suffix : segment))
              .join(separator);
            expect(windowsAliasingSpelling(aliased)).toBe(true);
            expect(windowsAliasingSpelling(root + aliased)).toBe(true);
          }
          expect(windowsAliasingSpelling(`${path}:stream`)).toBe(true);
        },
      });
    },
  );
});
