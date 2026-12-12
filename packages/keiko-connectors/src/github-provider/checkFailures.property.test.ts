import { describe, expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../tests/support/property-testing.js";
import { gitHubJobLogExcerpt } from "./checkFailures.js";

// What `project` is shown: the owning keys above the window, then the window itself.
function projected(log: readonly string[]): string {
  let seen = "";
  gitHubJobLogExcerpt(
    [...log, "##[error]Process completed with exit code 1."].join("\n"),
    (text) => {
      seen = text;
      return text;
    },
  );
  return seen;
}

const WORDS = ["PASS", "ok", "case", "expected", "status", "200", "build", "step"] as const;
const phrase = (random: Random): string =>
  Array.from({ length: random.integer(1, 4) }, () => random.pick(WORDS)).join(" ");

// The window's own shape: column-0 list items, indented list items, or plain lines.
type Tail = "items" | "indented-items" | "plain";
const TAILS: readonly Tail[] = ["items", "indented-items", "plain"];

function tailLine(random: Random, tail: Tail): string {
  if (random.chance(0.1)) return "";
  if (tail === "items") return `- ${phrase(random)}`;
  if (tail === "indented-items") return `  - ${phrase(random)}`;
  return `${random.pick(["", "  ", "    "])}${phrase(random)}`;
}

// Everyday lines above the window: other keys, comments, items, plain and indented lines.
function anyLine(random: Random): string {
  return random.pick([
    (): string => phrase(random),
    (): string => `  ${phrase(random)}`,
    (): string => `- ${phrase(random)}`,
    (): string => "steps:",
    (): string => "# note",
    (): string => "",
  ])();
}

// Far more tail lines than an excerpt shows, so the window lies wholly inside the tail.
const TAIL_LINES = 100;

interface FarCase {
  readonly tail: Tail;
  readonly log: readonly string[];
}

function far(random: Random): FarCase {
  const tail = random.pick(TAILS);
  const above = Array.from({ length: random.integer(0, 30) }, () => anyLine(random));
  const between = Array.from({ length: random.integer(0, 30) }, () => anyLine(random));
  return {
    tail,
    log: [
      ...above,
      random.pick(["password:", "token: |", "secret: &s"]),
      ...between,
      // A plain column-0 line: no key, no list item, no comment.
      phrase(random),
      ...Array.from({ length: TAIL_LINES }, () => tailLine(random, tail)),
    ],
  };
}

describe("gitHubJobLogExcerpt owning keys", () => {
  // #4659 review round 10: a window of `- ` lines climbed past a plain column-0 line to a
  // credential key far above it, and the whole window was blanked as that key's value.
  it("never lets a key reach the window past a plain column-0 line", async () => {
    const name = "a plain column-0 line ends every key's reach above it";
    const settings = propertySettings({ name });
    const seen = { items: 0, "indented-items": 0, plain: 0 };
    await checkProperty<FarCase>({
      name,
      generate: far,
      property: ({ tail, log }) => {
        const shown = projected(log);
        expect(shown).not.toMatch(/^(password|token|secret):/mu);
        seen[tail] += 1;
      },
    });
    for (const [what, count] of Object.entries(seen)) {
      assertFrequencyFloor({
        what: `a window of ${what}`,
        count,
        runs: settings.runs,
        share: 0.2,
        validatedRuns: 200,
      });
    }
  });

  // The other side: a list under a credential key stays its value across comments and blank lines.
  it("keeps a credential key over its own list across comments and blank lines", async () => {
    const name = "a credential key owns the column-0 list below it";
    const settings = propertySettings({ name });
    let commented = 0;
    await checkProperty<readonly string[]>({
      name,
      generate: (random) => {
        const gap = Array.from({ length: random.integer(0, 20) }, () =>
          random.pick([`- ${phrase(random)}`, "# rotated", ""]),
        );
        return [
          "password:",
          ...gap,
          ...Array.from({ length: TAIL_LINES }, () => `- ${phrase(random)}`),
        ];
      },
      property: (log) => {
        expect(projected(log).startsWith("password:\n")).toBe(true);
        if (log.includes("# rotated")) commented += 1;
      },
    });
    assertFrequencyFloor({
      what: "a comment between key and list",
      count: commented,
      runs: settings.runs,
      share: 0.3,
      validatedRuns: 200,
    });
  });
});
