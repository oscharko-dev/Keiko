// What the automated reviewer still found after our own review (docs/qa/process-control.md): per merged
// pull request its valid and refuted inline findings. It is a measure of our review before the push,
// so it is shown and never alarms. The verdict is one line that a maintainer writes into the thread.

import { maintainersAmong } from "./process-control-sources.mjs";

/** The merges of one table; two requests each. */
export const SHOWN = 20;
/** How far back the row of clean merges is followed when the table alone does not decide it. */
const FOLLOWED = 3 * SHOWN;
const VERDICT = /^ {0,3}Verdict:[ \t]*(?:(valid)(?:,.*)?|(refuted),[ \t]*\S.*)$/iu;
/** A code block opens with a fence, also as a list entry; inline code in backticks is none. */
const FENCE = /^(`{3,}(?![^`]*`)|~{3,})/u;
const LIST_MARK = /^(?:[-*+]|\d+[.)])\s+/u;

const isBy = (login) => (entry) => entry.user?.login === login;
const numberOf = (comment) => Number(comment.pull_request_url.split("/").at(-1));

/** The lines outside code blocks: a quoted example is no verdict. An open block reaches to the end. */
function proseLines(body) {
  let fence = null;
  return body.split(/\r?\n/u).filter((line) => {
    const text = line.trim();
    if (fence === null) {
      fence = FENCE.exec(text.replace(LIST_MARK, ""))?.[1] ?? null;
      return fence === null;
    }
    // Only a line of nothing but at least as many of the same marks closes the block.
    if (FENCE.exec(text)?.[1] === text && text.startsWith(fence)) fence = null;
    return false;
  });
}

/** The last verdict line of one answer. */
function verdictOf(body) {
  const verdicts = proseLines(body ?? "").map((line) => VERDICT.exec(line.trimEnd()));
  const match = verdicts.findLast((found) => found !== null);
  return (match?.[1] ?? match?.[2])?.toLowerCase();
}

/** The newest verdict of each finding. Only an answer to one of them costs a question about rights. */
async function readVerdicts(reader, comments, findings) {
  const known = new Set(findings.map(({ id }) => id));
  const lines = comments
    .filter(({ in_reply_to_id: finding, user }) => known.has(finding) && user?.type === "User")
    .map(({ in_reply_to_id: finding, user, body, created_at: at }) => ({
      finding,
      login: user.login,
      at,
      verdict: verdictOf(body),
    }))
    .filter(({ verdict }) => verdict !== undefined)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  const writers = await maintainersAmong(reader, [...new Set(lines.map(({ login }) => login))]);
  return new Map(
    lines
      .filter(({ login }) => writers.has(login))
      .map(({ finding, verdict }) => [finding, verdict]),
  );
}

/** Whether this review looked at the commit. A mere answer in a thread is an empty COMMENTED review. */
const looked = (review) => review.state !== "COMMENTED" || Boolean(review.body);

async function readRow(reader, reviewer, pull, findings) {
  const path = `pulls/${String(pull.number)}`;
  const [{ changed_files: files }, reviews] = await Promise.all([
    reader.get(path),
    reader.pages(`${path}/reviews`, "review"),
  ]);
  const count = (verdict) => findings.filter((finding) => finding === verdict).length;
  return {
    at: pull.merged_at,
    label: `#${String(pull.number)}`,
    files,
    valid: count("valid"),
    refuted: count("refuted"),
    open: count(undefined),
    // Without a look at what was merged, no finding says nothing.
    reviewed: reviews
      .filter(isBy(reviewer))
      .some((review) => review.commit_id === pull.head.sha && looked(review)),
  };
}

/** The merges, oldest first, that say something: the reviewer saw them or found something in them. */
const telling = (rows) => rows.filter(({ reviewed, valid, open }) => reviewed || valid + open > 0);

/**
 * How many merges in a row, up to the newest, the reviewer saw without a valid finding. A finding
 * without a verdict ends the row like a valid one. A merge it did not see neither counts nor ends it.
 */
export function cleanStreak(rows) {
  const seen = telling(rows);
  return seen.length - 1 - seen.findLastIndex(({ valid, open }) => valid + open > 0);
}

/** Older merges cannot change the answer: the row is long enough, or a finding ended it. */
const isDecided = (rows, cleanMerges) => {
  const streak = cleanStreak(rows);
  return streak >= cleanMerges || streak < telling(rows).length;
};

/** One row per pull request merged since the verdict line exists, oldest first. */
export async function readReviews(reader, { login, since, cleanMerges }, pulls, comments) {
  const merged = pulls
    .filter(({ merged_at: at }) => Date.parse(at) > Date.parse(since))
    .slice(-FOLLOWED);
  const numbers = new Set(merged.map(({ number }) => number));
  const findings = comments
    .filter(({ in_reply_to_id: finding }) => finding === undefined)
    .filter(isBy(login))
    .filter((comment) => numbers.has(numberOf(comment)));
  const verdicts = await readVerdicts(reader, comments, findings);
  const row = (pull) => {
    const own = findings.filter((comment) => numberOf(comment) === pull.number);
    return readRow(
      reader,
      login,
      pull,
      own.map(({ id }) => verdicts.get(id)),
    );
  };
  const readBack = async (rows) => {
    if (merged.length === 0 || isDecided(rows, cleanMerges)) return rows;
    return readBack([...(await Promise.all(merged.splice(-SHOWN).map(row))), ...rows]);
  };
  return readBack([]);
}
