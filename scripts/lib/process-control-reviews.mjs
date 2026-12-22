// What the automated reviewer still found after our own review (docs/qa/process-control.md): per merged
// pull request its valid and refuted inline findings. It is a measure of our review before the push,
// so it is shown and never alarms. The verdict is one line that a maintainer writes into the thread.

import { maintainersAmong } from "./process-control-sources.mjs";

/** The newest merges asked about; two requests each. */
const SHOWN = 20;
const VERDICT = /^Verdict:[ \t]*(valid|refuted)\b/imu;

const isBy = (login) => (entry) => entry.user?.login === login;
const numberOf = (comment) => Number(comment.pull_request_url.split("/").at(-1));

/** The verdict lines of people, by the finding they answer. The newest one of a finding counts. */
function verdictLines(comments) {
  return comments
    .filter(({ in_reply_to_id: finding, user }) => finding !== undefined && user?.type !== "Bot")
    .map(({ in_reply_to_id: finding, user, body, created_at: at }) => ({
      finding,
      login: user?.login,
      at,
      verdict: VERDICT.exec(body)?.[1].toLowerCase(),
    }))
    .filter(({ login, verdict }) => login !== undefined && verdict !== undefined)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

async function readRow(reader, reviewer, pull, findings) {
  const path = `pulls/${String(pull.number)}`;
  const [{ changed_files: files }, reviews] = await Promise.all([
    reader.get(path),
    reader.pages(`${path}/reviews`, null),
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
    reviewed: reviews.filter(isBy(reviewer)).some(({ commit_id: head }) => head === pull.head.sha),
  };
}

/** One row per pull request merged since the verdict line exists, oldest first. */
export async function readReviews(reader, { login, since }, pulls, comments) {
  const lines = verdictLines(comments);
  const writers = await maintainersAmong(reader, [...new Set(lines.map((line) => line.login))]);
  const verdicts = new Map(
    lines
      .filter((line) => writers.has(line.login))
      .map(({ finding, verdict }) => [finding, verdict]),
  );
  const findings = comments
    .filter(({ in_reply_to_id: finding }) => finding === undefined)
    .filter(isBy(login));
  const shown = pulls
    .filter(({ merged_at: at }) => Date.parse(at) > Date.parse(since))
    .slice(-SHOWN);
  return Promise.all(
    shown.map((pull) => {
      const own = findings.filter((comment) => numberOf(comment) === pull.number);
      return readRow(
        reader,
        login,
        pull,
        own.map(({ id }) => verdicts.get(id)),
      );
    }),
  );
}

/**
 * How many merges in a row, up to the newest, the reviewer saw without a valid finding. A finding
 * without a verdict ends the row like a valid one. A merge it did not see neither counts nor ends it.
 */
export function cleanStreak(rows) {
  const seen = rows.filter(({ reviewed, valid, open }) => reviewed || valid + open > 0);
  const last = seen.findLastIndex(({ valid, open }) => valid + open > 0);
  return seen.length - 1 - last;
}
