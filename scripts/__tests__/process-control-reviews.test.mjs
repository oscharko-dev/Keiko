import { describe, expect, it } from "vitest";

import { arrayOf, checkProperty, oneOf } from "../../tests/support/property-testing.ts";
import { cleanStreak, readReviews } from "../lib/process-control-reviews.mjs";

const REVIEWER = "coderabbitai[bot]";
const plan = { login: REVIEWER, since: "2027-01-04T00:00:00Z", cleanMerges: 10 };
const hour = (count) => new Date(Date.parse(plan.since) + count * 3_600_000).toISOString();
const pull = (number, at = number) => ({
  number,
  merged_at: hour(at),
  head: { sha: `head-${String(number)}` },
});

let ids = 0;
const comment = (number, login, extra = {}) => ({
  id: (ids += 1),
  user: { login, type: login === REVIEWER ? "Bot" : "User" },
  pull_request_url: `https://api.github.com/repos/o/r/pulls/${String(number)}`,
  created_at: hour(ids / 100),
  body: "text",
  ...extra,
});
const answer = (finding, body, login = "maintainer") =>
  comment(1, login, { in_reply_to_id: finding.id, body });

const saw = (sha, { state = "APPROVED", body = "", login = REVIEWER } = {}) => ({
  user: { login },
  commit_id: sha,
  state,
  body,
});

/** The endpoints one table needs; `reviews` maps a pull request to its reviews. */
function reader(reviews = {}) {
  const asked = [];
  return {
    asked,
    get: async (path) => {
      asked.push(path);
      const [, login] = /^collaborators\/(.+)\/permission$/u.exec(path) ?? [];
      if (login !== undefined) return { permission: login === "maintainer" ? "admin" : "read" };
      return { changed_files: 7 };
    },
    pages: async (path) => {
      asked.push(path);
      return reviews[/^pulls\/(\d+)\/reviews$/u.exec(path)[1]] ?? [];
    },
  };
}
const rowsOf = (comments, reviews, pulls = [pull(1)]) =>
  readReviews(reader(reviews), plan, pulls, comments);
const allSeen = (count) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [index + 1, [saw(`head-${String(index + 1)}`)]]),
  );
const merges = (count) => Array.from({ length: count }, (_, index) => pull(index + 1));

describe("the findings of the automated reviewer", () => {
  it("counts valid, refuted and open findings of each merge", async () => {
    const findings = Array.from({ length: 4 }, () => comment(1, REVIEWER));
    const comments = [
      ...findings,
      comment(2, REVIEWER),
      comment(1, "maintainer"),
      comment(1, "ghost", { user: null }),
      answer(findings[0], "Fixed in abc.\r\n\r\nVerdict: valid\r\n\r\n---\r\n_Generated_"),
      answer(findings[1], "Verdict: refuted, the caller checks it"),
      answer(findings[2], "Still looking"),
    ];
    expect(await rowsOf(comments, { 1: [saw("head-1")] }, [pull(1), pull(2)])).toEqual([
      { at: hour(1), label: "#1", files: 7, valid: 1, refuted: 1, open: 2, reviewed: true },
      { at: hour(2), label: "#2", files: 7, valid: 0, refuted: 0, open: 1, reviewed: false },
    ]);
  });

  it.each([
    ["the bare line", "Verdict: valid", "valid"],
    ["other letters", "VERDICT: Valid", "valid"],
    ["a reason", "Verdict: valid, fixed in abc", "valid"],
    ["spaces at the end", "Verdict: valid  \r\nDone.", "valid"],
    [
      "a line after a list example",
      "- ```\n  Verdict: valid\n  ```\nVerdict: refuted, no",
      "refuted",
    ],
    ["a line after inline code", "```a``` is wrong\n\nVerdict: valid", "valid"],
    ["a line after a longer end", "  ~~~\nx\n  ~~~~\nVerdict: valid", "valid"],
    ["the last of two lines", "Verdict: valid\n\nVerdict: refuted, I misread it", "refuted"],
    ["a line after an example", "```text\nVerdict: valid\n```\nVerdict: refuted, dead", "refuted"],
    ["a refutation without a reason", "Verdict: refuted", "open"],
    ["an empty reason", "Verdict: refuted, ", "open"],
    ["the template", "Verdict: valid|refuted", "open"],
    ["doubt", "Verdict: valid? not sure", "open"],
    ["another word", "Verdict: validated", "open"],
    ["the middle of a line", "This Verdict: valid is no line of its own", "open"],
    ["a quote", "> Verdict: valid", "open"],
    ["a fenced example", "```text\nVerdict: valid\n```", "open"],
    ["a fence that names a language inside", "```md\n```js\nVerdict: valid\n```", "open"],
    ["a shorter fence inside", "````\n```\nVerdict: valid\n````", "open"],
    ["another fence inside", "```\n~~~\nVerdict: valid\n```", "open"],
    ["an indented example", "  ```\nVerdict: valid\n  ```", "open"],
    ["an open fence", "~~~\nVerdict: valid", "open"],
    ["indented code", "    Verdict: valid", "open"],
    ["no text", null, "open"],
  ])("reads %s", async (_, body, expected) => {
    const finding = comment(1, REVIEWER);
    const [row] = await rowsOf([finding, answer(finding, body)]);
    expect(row).toMatchObject({ valid: 0, refuted: 0, open: 0, [expected]: 1 });
  });

  it("takes the newest verdict, and only from a person who may write to the repository", async () => {
    const [changed, forged, own, gone] = Array.from({ length: 4 }, () => comment(1, REVIEWER));
    const comments = [
      changed,
      forged,
      own,
      gone,
      answer(changed, "Verdict: refuted, no caller"),
      answer(changed, "Verdict: valid"),
      answer(forged, "Verdict: refuted, trust me", "stranger"),
      answer(own, "Verdict: refuted, says the reviewer itself", REVIEWER),
      comment(1, "ghost", { user: null, in_reply_to_id: gone.id, body: "Verdict: valid" }),
    ];
    // GitHub does not promise an order.
    const [row] = await rowsOf(comments.reverse());
    expect(row).toMatchObject({ valid: 1, refuted: 0, open: 3 });
  });

  it("asks for rights only where a verdict answers a finding of a shown merge", async () => {
    const [finding, human, elsewhere] = [
      comment(1, REVIEWER),
      comment(1, "maintainer"),
      comment(77, REVIEWER),
    ];
    const asking = reader();
    await readReviews(
      asking,
      plan,
      [pull(1)],
      [
        finding,
        human,
        elsewhere,
        answer(finding, "Verdict: valid"),
        answer(finding, "No verdict here", "talker"),
        answer(human, "Verdict: valid", "stranger-1"),
        answer(elsewhere, "Verdict: valid", "stranger-2"),
      ],
    );
    expect(asking.asked.filter((path) => path.startsWith("collaborators/"))).toEqual([
      "collaborators/maintainer/permission",
    ]);
  });

  it.each([
    ["approved it", [saw("head-1")], true],
    ["had its approval dismissed", [saw("head-1", { state: "DISMISSED" })], true],
    ["commented on it", [saw("head-1", { state: "COMMENTED", body: "1 finding" })], true],
    ["only answered in a thread", [saw("head-1", { state: "COMMENTED" })], false],
    ["saw only an older commit", [saw("old")], false],
    ["left it to a person", [saw("head-1", { login: "maintainer" })], false],
  ])("knows whether the reviewer saw the merged commit: it %s", async (_, reviews, seen) => {
    expect(await rowsOf([], { 1: reviews })).toMatchObject([{ reviewed: seen }]);
  });

  it("starts with the verdict line and reads twenty merges when they decide the row", async () => {
    const rows = await rowsOf([], allSeen(25), [pull(99, 0), ...merges(25)]);
    expect(rows.map(({ label }) => label)).toEqual(
      Array.from({ length: 20 }, (_, index) => `#${String(index + 6)}`),
    );
    expect(await rowsOf([], {}, [pull(99, 0), pull(1)])).toHaveLength(1);
  });

  it("follows the row past merges the reviewer did not see, up to sixty", async () => {
    // Of the newest twenty none was seen, of the twenty before them fifteen.
    const rows = await rowsOf([], allSeen(40), merges(65));
    expect([rows.length, cleanStreak(rows)]).toEqual([40, 15]);
    expect(await rowsOf([], {}, merges(65))).toHaveLength(60);
    // The newest finding ends the row, so nothing older is asked about.
    expect(await rowsOf([comment(60, REVIEWER)], {}, merges(65))).toHaveLength(20);
  });
});

describe("merges in a row without a valid finding", () => {
  const row = (valid, open = 0, reviewed = true) => ({ valid, open, refuted: 0, reviewed });

  it("counts back to the newest valid or undecided finding", () => {
    expect(cleanStreak([])).toBe(0);
    expect(cleanStreak([row(0), row(0)])).toBe(2);
    expect(cleanStreak([row(0), row(1), { ...row(0), refuted: 3 }])).toBe(1);
    expect(cleanStreak([row(0), row(0, 1)])).toBe(0);
  });

  it("neither counts a merge the reviewer did not see nor forgets what it found there earlier", () => {
    expect(cleanStreak([row(0), row(0, 0, false), row(0)])).toBe(2);
    expect(cleanStreak([row(0, 0, false)])).toBe(0);
    expect(cleanStreak([row(0), row(2, 0, false), row(0)])).toBe(1);
  });
});

describe("the verdict of an answer, whatever is around it", () => {
  const pick = (values) => (random) => values[random.integer(0, values.length - 1)];
  const LINES = ["Fixed in abc.", "", "Verdict is open", "> Verdict: valid", "`Verdict: valid`"];
  /** One part of an answer: its lines, and the verdict they state, if any. */
  const prose = (random) => ({ lines: [pick(LINES)(random)] });
  const stated = (random) =>
    pick([
      { lines: ["Verdict: valid"], verdict: "valid" },
      { lines: ["  verdict: VALID, fixed in abc"], verdict: "valid" },
      { lines: ["Verdict: refuted, the guard exists"], verdict: "refuted" },
    ])(random);
  const quoted = (random) => {
    const mark = pick(["```", "````", "~~~"])(random);
    const other = mark === "~~~" ? "```" : "~~~";
    const inside = pick([[], [other], [`${mark} text`]])(random);
    return { lines: [`${mark}text`, ...inside, "Verdict: refuted, an example", mark] };
  };

  it("is the last one stated outside a code block", async () => {
    await checkProperty({
      name: "the last verdict line outside code blocks counts",
      generate: arrayOf(oneOf(prose, stated, quoted), 0, 8),
      property: async (parts) => {
        const finding = comment(1, REVIEWER);
        const body = parts.flatMap(({ lines }) => lines).join("\n");
        const said = parts.findLast(({ verdict }) => verdict !== undefined)?.verdict;
        const [row] = await rowsOf([finding, answer(finding, body)]);
        expect([row.valid, row.refuted, row.open]).toEqual([
          said === "valid" ? 1 : 0,
          said === "refuted" ? 1 : 0,
          said === undefined ? 1 : 0,
        ]);
      },
    });
  });
});
