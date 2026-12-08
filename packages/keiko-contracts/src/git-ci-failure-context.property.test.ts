import { expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  shrinkString,
  unicodeString,
  type Generator,
  type Random,
} from "../../../tests/support/property-testing.js";
import {
  appendGitCiCheckSummary,
  boundGitCiFailureContext,
  createGitCiFailureCollection,
  gitCiTailText,
  isGitCiFailureContextResult,
  type GitCiFailureCollection,
  type GitCiFailureContextEntry,
  type GitCiFailureTextPolicy,
} from "./git-ci-failure-context.js";

// eslint-disable-next-line no-control-regex -- the terminal sequence under test starts with ESC
const ANSI = /\u001b\[[0-9;]*m/gu;
const SECRET = /ghp_[A-Za-z0-9]{8,}/gu;
const policy: GitCiFailureTextPolicy = {
  stripTerminal: (value) => value.replace(ANSI, ""),
  redact: (value) => value.replace(SECRET, "[REDACTED]"),
};
const source = { kind: "check-run", id: 5 } as const;
const FACTS = {
  repository: "team/first",
  prNumber: 7,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  sourceCount: 1,
  pages: 1,
  bytes: 1024,
} as const;
const ALPHANUMERIC = Array.from("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
const wellFormed = (value: string): boolean => !LONE_SURROGATE.test(value);

const bytesOf = (value: string): number => new TextEncoder().encode(value).byteLength;

function summaryRow(title: string, summary: string, text: string): Record<string, unknown> {
  return { title, summary, text };
}
function collect(row: Record<string, unknown>): GitCiFailureCollection {
  const collection = createGitCiFailureCollection();
  appendGitCiCheckSummary(row, source, policy, collection);
  return collection;
}
function onlyEntry(collection: GitCiFailureCollection): GitCiFailureContextEntry {
  const [entry] = collection.entries;
  if (entry === undefined) throw new Error("The row produced no entry.");
  return entry;
}
function repeated(piece: Generator<string>): Generator<string> {
  return (random) => {
    const unit = piece(random);
    return unit.repeat(random.pick([0, 1, 1, 40, 300, 900]));
  };
}
function secretOf(random: Parameters<Generator<string>>[0]): string {
  const tail = Array.from({ length: random.integer(8, 24) }, () => random.pick(ALPHANUMERIC)).join(
    "",
  );
  return `ghp_${tail}`;
}

it("keeps every cleaned entry inside its byte bounds and the serialized context valid", async () => {
  const name = "cleaned CI entries stay inside their UTF-8 bounds";
  const seen = { truncated: 0, exact: 0, entries: 0 };
  await checkProperty({
    name,
    generate: (random) => ({
      title: repeated(unicodeString(8))(random),
      summary: repeated(unicodeString(40))(random),
      text: repeated(unicodeString(40))(random),
    }),
    shrink: function* (row) {
      for (const title of shrinkString(row.title)) yield { ...row, title };
      for (const summary of shrinkString(row.summary)) yield { ...row, summary };
      for (const text of shrinkString(row.text)) yield { ...row, text };
    },
    property: ({ title, summary, text }) => {
      const collection = collect(summaryRow(title, summary, text));
      const context = boundGitCiFailureContext(FACTS, collection);
      expect(isGitCiFailureContextResult({ status: "observed", context })).toBe(true);
      for (const item of context.entries) {
        seen.entries += 1;
        expect(bytesOf(item.title)).toBeLessThanOrEqual(256);
        expect(bytesOf(item.text)).toBeLessThanOrEqual(2048);
        expect(wellFormed(item.title) || !wellFormed(title)).toBe(true);
      }
      if (collection.truncated) seen.truncated += 1;
      else {
        // Nothing was cut; the exact cleaned output is pinned by the literal examples below.
        seen.exact += 1;
        const [first] = context.entries;
        if (first !== undefined) expect(first.title.length).toBeLessThanOrEqual(title.length);
      }
    },
  });
  const { runs } = propertySettings({ name });
  for (const [what, count] of [
    ["truncated entry", seen.truncated],
    ["untruncated entry", seen.exact],
    ["entry observed", seen.entries],
  ] as const)
    assertFrequencyFloor({ what, count, runs, share: 0.1, validatedRuns: 200 });
});

// Printable characters, ASCII or not, that cleaning keeps, and characters it removes or keeps as
// layout. Each generated input is built from them, so its expected output is known by construction.
const PRINTABLE = Array.from("aZ7-é ßüΩ漢字—😀");
const REMOVED = ["\u0000", "\u0001", "\u0007", "\u007f", "\u0085", "\u009f", "\u200b", "\u202e"];
const LAYOUT = ["\n", "\t"];

interface CleaningCase {
  readonly input: string;
  readonly expected: string;
  readonly removed: number;
}

function cleaningCase(random: Parameters<Generator<string>>[0]): CleaningCase {
  const pieces = Array.from({ length: random.integer(0, 40) }, () => {
    const kind = random.pick(["printable", "printable", "removed", "layout"] as const);
    if (kind === "removed") return { raw: random.pick(REMOVED), kept: "" };
    const character = random.pick(kind === "layout" ? LAYOUT : PRINTABLE);
    return { raw: character, kept: character };
  });
  // At least one printable non-ASCII character, so the row always yields an entry.
  const anchor = random.pick(["é", "漢", "😀", "Ω"]);
  pieces.splice(random.integer(0, pieces.length), 0, { raw: anchor, kept: anchor });
  return {
    input: pieces.map(({ raw }) => raw).join(""),
    expected: pieces.map(({ kept }) => kept).join(""),
    removed: pieces.filter(({ raw, kept }) => raw !== kept).length,
  };
}

it("keeps every printable character, ASCII or not, and removes only controls and invisibles", async () => {
  const name = "cleaning keeps printable Unicode and removes controls";
  const seen = { removed: 0, cases: 0 };
  await checkProperty({
    name,
    generate: cleaningCase,
    property: ({ input, expected, removed }) => {
      seen.cases += 1;
      if (removed > 0) seen.removed += 1;
      expect(onlyEntry(collect(summaryRow(input, "", ""))).title).toBe(expected);
      expect(onlyEntry(collect(summaryRow("", input, ""))).text).toBe(expected);
    },
  });
  const { runs } = propertySettings({ name });
  expect(seen.cases).toBe(runs);
  assertFrequencyFloor({
    what: "case with a removed character",
    count: seen.removed,
    runs,
    share: 0.5,
    validatedRuns: 200,
  });
});

it("redacts a credential the cap would cut, so no fragment of it survives", async () => {
  const name = "a credential straddling the cap is redacted before truncation";
  let straddling = 0;
  await checkProperty({
    name,
    generate: (random) => ({
      secret: secretOf(random),
      // The credential starts within ten units before the byte cap of the summary.
      offset: random.integer(1, 10),
      wrapper: random.pick(["", " ", "\n", "token="]),
    }),
    property: ({ secret, offset, wrapper }) => {
      const filler = "x".repeat(2048 - offset - wrapper.length);
      const raw = `${filler}${wrapper}${secret}`;
      expect(raw.length - secret.length).toBeLessThan(2048);
      straddling += 1;
      const first = onlyEntry(collect(summaryRow("", raw, "")));
      expect(first.text).not.toContain("ghp_");
      // The marker may itself be cut by the cap, but never a piece of the credential.
      expect(first.text).not.toContain(secret.slice(0, 8));
    },
  });
  expect(straddling).toBe(propertySettings({ name }).runs);
});

it("strips terminal sequences before controls and redacts after both, whatever splits them", async () => {
  const name = "terminal strip, then control strip, then redaction";
  const seen = { colored: 0, hidden: 0 };
  await checkProperty({
    name,
    generate: (random) => ({
      secret: secretOf(random),
      color: random.pick(["\u001b[31m", "\u001b[0m", "\u001b[1;32m"]),
      invisible: random.pick(["\u200b", "\u0000", "\u202e", "\u0007", "\u200d"]),
      cut: random.integer(5, 12),
      word: random.pick(["fail", "error", "boom"]),
    }),
    property: ({ secret, color, invisible, cut, word }) => {
      const hidden = `${secret.slice(0, cut)}${invisible}${secret.slice(cut)}`;
      const entry = onlyEntry(
        collect(summaryRow(`${color}${word}${color}`, `${color}${hidden}`, "")),
      );
      // A terminal sequence leaves no residue ("[31m") because it goes before the control strip.
      expect(entry.title).toBe(word);
      seen.colored += 1;
      // A credential split by an invisible character is whole again before redaction runs.
      expect(entry.text).toBe("[REDACTED]");
      seen.hidden += 1;
    },
  });
  const { runs } = propertySettings({ name });
  expect(seen.colored).toBe(runs);
  expect(seen.hidden).toBe(runs);
});

it.each([
  ["a C0 control", "a\u0001b\u0007c", "abc"],
  ["a NUL byte", "x\u0000y", "xy"],
  ["a C1 control", "a\u0085b\u009fc", "abc"],
  ["DEL", "a\u007fb", "ab"],
  ["a zero-width space", "a\u200bb", "ab"],
  ["a right-to-left override", "a\u202eb", "ab"],
  ["a byte order mark", "\ufeffab", "ab"],
  ["an ANSI colour sequence", "\u001b[31mred\u001b[0m", "red"],
  ["a bare escape character", "a\u001bb", "ab"],
  ["a newline and a tab", "a\nb\tc", "a\nb\tc"],
  ["a carriage return", "a\r\nb", "a\nb"],
  ["plain text", "plain text", "plain text"],
])("cleans %s down to its literal expected output", (_label, input, expected) => {
  expect(onlyEntry(collect(summaryRow(input, "", ""))).title).toBe(expected);
  expect(onlyEntry(collect(summaryRow("", input, ""))).text).toBe(expected);
});

const MARK = "…";

// One-, two-, three- and four-byte characters and a line break.
const TAIL_CHARACTERS = ["a", "Z", "ä", "€", "😀", "\n", " ", "#"] as const;

interface TailCase {
  readonly text: string;
  readonly bound: number;
}

function tailCase(random: Random): TailCase {
  const text = Array.from({ length: random.integer(0, 60) }, () =>
    random.pick(TAIL_CHARACTERS),
  ).join("");
  const size = bytesOf(text);
  // Bounds below the mark, around the text's own size, and far below it.
  const bound = random.pick([
    random.integer(0, 4),
    size,
    Math.max(0, size - random.integer(1, 8)),
    size + random.integer(0, 8),
    random.integer(0, Math.max(0, size)),
  ]);
  return { text, bound };
}

it("gitCiTailText keeps a whole-character end of the text within the bound, after the mark when cut", async () => {
  const name = "a CI log tail stays within its bound and is the text's own end";
  const settings = propertySettings({ name });
  const seen = { whole: 0, cut: 0, empty: 0 };
  await checkProperty<TailCase>({
    name,
    generate: tailCase,
    property: ({ text, bound }) => {
      const kept = gitCiTailText(text, bound);
      if (bytesOf(text) <= bound) {
        seen.whole += 1;
        expect(kept).toBe(text);
        return;
      }
      expect(bytesOf(kept)).toBeLessThanOrEqual(bound);
      if (kept === "") {
        seen.empty += 1;
        expect(bound).toBeLessThan(bytesOf(MARK));
        return;
      }
      seen.cut += 1;
      expect(kept.startsWith(MARK)).toBe(true);
      const end = kept.slice(MARK.length);
      expect(text.endsWith(end)).toBe(true);
      // No lone surrogate: the end starts on a character boundary.
      expect(end).toBe(Array.from(end).join(""));
      expect(wellFormed(end)).toBe(true);
      // Maximal: one more character from the text would not have fitted.
      const before = Array.from(text.slice(0, text.length - end.length)).at(-1);
      if (before !== undefined) expect(bytesOf(MARK + before + end)).toBeGreaterThan(bound);
    },
  });
  for (const [what, count] of Object.entries(seen))
    assertFrequencyFloor({ what, count, runs: settings.runs, share: 0.02, validatedRuns: 200 });
});
