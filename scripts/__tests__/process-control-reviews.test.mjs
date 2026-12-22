import { describe, expect, it } from "vitest";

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

/** The endpoints one table needs; `reviews` maps a pull request to the commits the reviewer saw. */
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
      const seen = reviews[/^pulls\/(\d+)\/reviews$/u.exec(path)[1]] ?? [];
      return [
        ...seen.map((commit) => ({ user: { login: REVIEWER }, commit_id: commit })),
        { user: { login: "maintainer" }, commit_id: "head-1" },
      ];
    },
  };
}

describe("the findings of the automated reviewer", () => {
  it("counts valid, refuted and open findings of each merge", async () => {
    const findings = Array.from({ length: 4 }, () => comment(1, REVIEWER));
    const comments = [
      ...findings,
      comment(2, REVIEWER),
      comment(1, "maintainer"),
      answer(findings[0], "Fixed in abc.\r\n\r\nVerdict: valid\r\n\r\n---\r\n_Generated_"),
      answer(findings[1], "Verdict: refuted, the caller checks it"),
      answer(findings[2], "This Verdict: valid is no line of its own"),
    ];
    const rows = await readReviews(
      reader({ 1: ["old", "head-1"] }),
      plan,
      [pull(1), pull(2)],
      comments,
    );
    expect(rows).toEqual([
      { at: hour(1), label: "#1", files: 7, valid: 1, refuted: 1, open: 2, reviewed: true },
      { at: hour(2), label: "#2", files: 7, valid: 0, refuted: 0, open: 1, reviewed: false },
    ]);
  });

  it("takes the newest verdict, and only from a person who may write to the repository", async () => {
    const [changed, forged, own] = Array.from({ length: 3 }, () => comment(1, REVIEWER));
    const comments = [
      changed,
      forged,
      own,
      answer(changed, "Verdict: refuted, no caller", "maintainer"),
      answer(changed, "Verdict: valid"),
      answer(forged, "Verdict: refuted, trust me", "stranger"),
      answer(own, "Verdict: refuted, says the reviewer itself", REVIEWER),
    ];
    // GitHub does not promise an order.
    const asking = reader();
    const [row] = await readReviews(asking, plan, [pull(1)], comments.reverse());
    expect(row).toMatchObject({ valid: 1, refuted: 0, open: 2 });
    expect(asking.asked).not.toContain(`collaborators/${encodeURIComponent(REVIEWER)}/permission`);
  });

  it("starts with the verdict line and reads the newest twenty merges", async () => {
    const pulls = [pull(99, 0), ...Array.from({ length: 25 }, (_, index) => pull(index + 1))];
    const rows = await readReviews(reader(), plan, pulls, []);
    expect(rows.map(({ label }) => label)).toEqual(
      Array.from({ length: 20 }, (_, index) => `#${String(index + 6)}`),
    );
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
