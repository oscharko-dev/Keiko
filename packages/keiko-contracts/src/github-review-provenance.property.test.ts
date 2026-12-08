import { expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  unicodeString,
  type Random,
} from "../../../tests/support/property-testing.js";
import {
  GITHUB_REVIEW_PROVENANCE_LINE_MAX,
  GITHUB_REVIEW_PROVENANCE_PREFIX,
  gitHubReviewLines,
  readGitHubReviewProvenance,
  type GitHubReviewProvenance,
} from "./github-review-provenance.js";

const ENDINGS = ["\n", "\r\n", "\r"] as const;
const LINE_BREAKS = /[\r\n\u2028\u2029]/gu;
const HEX = Array.from("0123456789abcdef");
const TAILS = ["", "\n", "\r\n", "\r", " \n\t", "\n\n\n", "  "] as const;

function plainLine(random: Random): string {
  return unicodeString(24)(random).replaceAll(LINE_BREAKS, "");
}
function hex(random: Random, length: number): string {
  return Array.from({ length }, () => random.pick(HEX)).join("");
}
// Field text without the separator, starting and ending on a visible character.
function fieldText(random: Random): string {
  return `k${plainLine(random).replaceAll("|", "")}k`;
}
function bodyLines(random: Random): string[] {
  return Array.from({ length: random.integer(0, 4) }, () => plainLine(random)).map((line) =>
    line.startsWith("Review provenance") ? `.${line}` : line,
  );
}
function joinLines(lines: readonly string[], endings: readonly string[]): string {
  return lines
    .map((line, index) =>
      index === 0 ? line : `${endings[index % endings.length] ?? "\n"}${line}`,
    )
    .join("");
}
function endingsOf(random: Random): readonly string[] {
  return random.chance(0.4)
    ? Array.from({ length: 6 }, () => random.pick(ENDINGS))
    : [random.pick(ENDINGS)];
}

it("reads every line ending as a line feed and ignores trailing whitespace", async () => {
  const name = "review lines are independent of the line ending style";
  const seen = { mixed: 0, trailing: 0 };
  await checkProperty({
    name,
    generate: (random) => {
      const lines = Array.from({ length: random.integer(1, 6) }, () => plainLine(random));
      lines[lines.length - 1] = `${lines.at(-1) ?? ""}Z`;
      return { lines, endings: endingsOf(random), tail: random.pick(TAILS) };
    },
    property: ({ lines, endings, tail }) => {
      expect(gitHubReviewLines(joinLines(lines, endings) + tail)).toEqual(lines);
      if (new Set(endings).size > 1) seen.mixed += 1;
      if (tail !== "") seen.trailing += 1;
    },
  });
  const { runs } = propertySettings({ name });
  assertFrequencyFloor({
    what: "mixed endings",
    count: seen.mixed,
    runs,
    share: 0.1,
    validatedRuns: 200,
  });
  assertFrequencyFloor({
    what: "trailing blanks",
    count: seen.trailing,
    runs,
    share: 0.5,
    validatedRuns: 200,
  });
});

type Shape = "template" | "none" | "disclosure";
interface Trailer {
  readonly line: string;
  readonly expected: GitHubReviewProvenance;
}
function trailerOf(random: Random, shape: Shape): Trailer {
  const head = hex(random, 40);
  const note = fieldText(random);
  const prefix = GITHUB_REVIEW_PROVENANCE_PREFIX;
  if (shape === "disclosure")
    return { line: `${prefix}Head ${head} | ${note}`, expected: { kind: "disclosure" } };
  if (shape === "none")
    return {
      line: `${prefix}Template none | Template revision none | Head ${head} | Check not-applied | ${note}`,
      expected: { kind: "none" },
    };
  const name = fieldText(random);
  const version = random.integer(0, 999_999_999);
  const revision = hex(random, random.pick([7, 40, 64]));
  const check = random.pick([
    "conforms",
    "not-applied",
    `advisory ${String(random.integer(0, 999))}`,
  ]);
  return {
    line: `${prefix}Template ${name} v${String(version)} | Template revision ${revision} | Head ${head} | Check ${check} | ${note}`,
    expected: { kind: "template", name, version, revision },
  };
}

it("recognizes the trailer on the final line whatever the line endings and trailing blanks", async () => {
  const name = "provenance trailer is read from the final line";
  const seen = { template: 0, none: 0, disclosure: 0 };
  await checkProperty({
    name,
    generate: (random) => {
      const shape = random.pick<Shape>(["template", "none", "disclosure"]);
      return {
        shape,
        before: bodyLines(random),
        built: trailerOf(random, shape),
        endings: endingsOf(random),
        tail: random.pick(TAILS),
      };
    },
    property: ({ shape, before, built, endings, tail }) => {
      const body = joinLines([...before, built.line], endings) + tail;
      expect(readGitHubReviewProvenance(body)).toEqual(built.expected);
      seen[shape] += 1;
    },
  });
  const { runs } = propertySettings({ name });
  for (const shape of ["template", "none", "disclosure"] as const)
    assertFrequencyFloor({
      what: `${shape} trailer`,
      count: seen[shape],
      runs,
      share: 0.2,
      validatedRuns: 200,
    });
});

it("never reads a trailer that is not the final line", async () => {
  const name = "a trailer before the final line is absent";
  let checked = 0;
  await checkProperty({
    name,
    generate: (random) => {
      const shape = random.pick<Shape>(["template", "none", "disclosure"]);
      return {
        built: trailerOf(random, shape),
        after: bodyLines(random).concat(`${random.pick(["", "x"])}tail`),
        endings: endingsOf(random),
      };
    },
    property: ({ built, after, endings }) => {
      const final = after.at(-1) ?? "";
      expect(final.startsWith(GITHUB_REVIEW_PROVENANCE_PREFIX)).toBe(false);
      expect(readGitHubReviewProvenance(joinLines([built.line, ...after], endings))).toEqual({
        kind: "absent",
      });
      checked += 1;
    },
  });
  expect(checked).toBe(propertySettings({ name }).runs);
  expect(readGitHubReviewProvenance("")).toEqual({ kind: "absent" });
});

it("accepts a trailer line up to the length bound and calls a longer one malformed", async () => {
  const name = "trailer length boundary is exact";
  const seen = { atBound: 0, over: 0, under: 0 };
  await checkProperty({
    name,
    generate: (random) => ({
      length: GITHUB_REVIEW_PROVENANCE_LINE_MAX + random.integer(-3, 3),
      head: hex(random, random.pick([7, 40])),
      before: bodyLines(random),
      endings: endingsOf(random),
    }),
    property: ({ length, head, before, endings }) => {
      const stem = `${GITHUB_REVIEW_PROVENANCE_PREFIX}Head ${head} | `;
      const line = stem + "k".repeat(length - stem.length);
      expect(line).toHaveLength(length);
      const read = readGitHubReviewProvenance(joinLines([...before, line], endings));
      const within = length <= GITHUB_REVIEW_PROVENANCE_LINE_MAX;
      expect(read).toEqual({ kind: within ? "disclosure" : "malformed" });
      if (length === GITHUB_REVIEW_PROVENANCE_LINE_MAX) seen.atBound += 1;
      else if (within) seen.under += 1;
      else seen.over += 1;
    },
  });
  const { runs } = propertySettings({ name });
  for (const [what, count] of [
    ["a line exactly at the bound", seen.atBound],
    ["a line under the bound", seen.under],
    ["a line over the bound", seen.over],
  ] as const)
    assertFrequencyFloor({ what, count, runs, share: 0.05, validatedRuns: 200 });
});

it("calls a prefixed line without a valid shape malformed and never throws on hostile text", async () => {
  const name = "prefixed junk is malformed";
  const seen = { malformed: 0, absent: 0 };
  await checkProperty({
    name,
    generate: (random) => ({
      junk: unicodeString(40)(random).replaceAll(/[|\r\n\u2028\u2029]/gu, ""),
      prefixed: random.chance(0.6),
      before: bodyLines(random),
    }),
    property: ({ junk, prefixed, before }) => {
      // Every valid trailer needs a " | " separator, which this text never contains.
      const last = prefixed
        ? GITHUB_REVIEW_PROVENANCE_PREFIX + junk + "k"
        : junk.replace(/^Review/u, "") + "k";
      const read = readGitHubReviewProvenance([...before, last].join("\n"));
      expect(read).toEqual({ kind: prefixed ? "malformed" : "absent" });
      seen[prefixed ? "malformed" : "absent"] += 1;
    },
  });
  const { runs } = propertySettings({ name });
  assertFrequencyFloor({
    what: "malformed trailer",
    count: seen.malformed,
    runs,
    share: 0.3,
    validatedRuns: 200,
  });
  assertFrequencyFloor({
    what: "unprefixed line",
    count: seen.absent,
    runs,
    share: 0.2,
    validatedRuns: 200,
  });
});
