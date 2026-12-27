// What the process control reads (docs/qa/process-control.md): run, job, pull request, issue label and
// release metadata of the GitHub API, turned into dated opportunities and events. No log, artifact or
// title is read. GitHub's annotation of a job that never started is only matched against the pinned
// runner signatures, so nothing a stranger writes can reach the notice board.

import {
  checkRunIdOf,
  CLASSIFICATION,
  classifyRunJobs,
  isAggregateJob,
  isFailedJob,
} from "../check-infra-failure-signature.mjs";
import { api } from "../report-ci-health.mjs";

const PAGE_SIZE = 100;
/** GitHub refuses more than a hundred requests at once; a long window would reach that. */
const PARALLEL_REQUESTS = 16;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const RUN_SLICE_DAYS = 3;
const HOTFIX_HOURS = 72;
const DEV = "dev";
const USER_FINDING_LABEL = "type: user-finding";
/** This control's own workflow: its red runs report defects and must not count as one. */
const OWN_WORKFLOW = ".github/workflows/process-control.yml";
const CI_WORKFLOW = ".github/workflows/ci.yml";
/** A maintainer closed the issue with one of these: it was no defect, or is already counted. */
const DISCOUNTED = new Set(["not_planned", "duplicate"]);
const RED = new Set(["failure", "timed_out", "startup_failure"]);
const DECIDED = new Set(["success", ...RED]);
/** The red step of a job that joins the results of others and says that one of them is missing. */
export const NO_VERDICT_STEP = "Stop without a verdict";
/** The step of CI's coverage job that is red because a suite's job, which counts on its own, did not succeed. */
const COVERAGE_JOIN_STEP = "Require every coverage suite to have executed";
/** The suite jobs that step joins, also under the name of the workflow job that calls CI. */
const COVERAGE_SUITE_JOB = /(?:^|\/ )Coverage (?:shard|suite) \(/u;
/** A red run in which no job judged the commit, because GitHub had no runner: neither red nor green. */
const NOT_JUDGED = "not_judged";

export const isRed = (run) => RED.has(run.conclusion);
const isDecided = (run) => run.status === "completed" && DECIDED.has(run.conclusion);

const isId = Number.isSafeInteger;
const isTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isText = (value) => typeof value === "string" && value !== "";
const isCount = (value) => isId(value) && value >= 1;
/** GitHub may send null here, for example for a deleted account. A missing field is a broken answer. */
const isSent = (value) => value !== undefined;
/** What finished must say how; before that GitHub sends null. */
const isOutcome = (value, { status }) => (status === "completed" ? isText(value) : isSent(value));
/**
 * What every record must carry, by kind; the first field tells two records apart. These are the fields
 * the charts are built from: a record without one of them would drop out of a chart without a word.
 */
const RECORDS = {
  run: {
    id: isId,
    created_at: isTime,
    updated_at: isTime,
    status: isText,
    event: isText,
    conclusion: isOutcome,
    run_attempt: isCount,
    head_sha: isText,
    head_branch: isSent,
    path: isText,
  },
  job: { id: isId, name: isText, conclusion: isSent },
  pull: {
    number: isId,
    created_at: isTime,
    updated_at: isTime,
    merged_at: (value) => value === null || isTime(value),
    merge_commit_sha: (value, { merged_at: merged }) => merged === null || isText(value),
    head: (value) => isText(value?.sha) && isText(value.ref),
  },
  match: { number: isId },
  issue: { number: isId, created_at: isTime },
  comment: {
    id: isId,
    created_at: isTime,
    user: isSent,
    body: (value) => typeof value === "string",
  },
  review: { id: isId, state: isText, user: isSent, commit_id: isSent },
  release: {
    id: isId,
    tag_name: (value, { draft }) => draft === true || isText(value),
    published_at: (value, { draft }) => draft === true || isTime(value),
  },
};
/** Under which name GitHub wraps a list; the others come as they are. */
const WRAPPED = { run: "workflow_runs", job: "jobs", match: "items" };

function requireRecord(record, kind, path) {
  const fields = Object.entries(RECORDS[kind]);
  const broken = fields.find(([field, isValid]) => !isValid(record?.[field], record ?? {}));
  if (broken === undefined) return record;
  throw new TypeError(`GitHub answered ${path} with a ${kind} without a valid ${broken[0]}`);
}

function requireList(value, path) {
  if (Array.isArray(value)) return value;
  throw new TypeError(`GitHub answered ${path} without a list`);
}

/** The records of one page and how many the whole list has, where GitHub says so. */
function readPage(body, kind, path) {
  const isWrapped = kind in WRAPPED;
  const records = isWrapped ? body?.[WRAPPED[kind]] : body;
  requireList(records, path);
  const isComplete = kind !== "match" || body.incomplete_results === false;
  if (isWrapped && !(isId(body.total_count) && isComplete)) {
    throw new TypeError(`GitHub did not say how many entries ${path} has`);
  }
  return {
    records: records.map((record) => requireRecord(record, kind, path)),
    total: isWrapped ? body.total_count : 0,
  };
}

/**
 * Adds one page to `list` and says whether it was the last one needed. A page that is not full ends the
 * list only when GitHub names no other and everything it counted has arrived; `mayShift` leaves that
 * last question to the caller, who can read again.
 */
function takePage(list, { body, more }, { kind, path, until, mayShift }) {
  const { records, total } = readPage(body, kind, path);
  const [id] = Object.keys(RECORDS[kind]);
  for (const record of records) list.found.set(record[id], record);
  list.total = Math.max(list.total, total);
  const isFull = records.length === PAGE_SIZE;
  const isWhole = isFull || list.found.size >= list.total;
  if (!isWhole && !more) {
    if (mayShift) return true;
    throw new RangeError(
      `GitHub sent ${String(list.found.size)} of ${String(list.total)} entries of ${path}`,
    );
  }
  return isWhole && (records.some(until) || !(isFull || more));
}

/**
 * `task` with at most `width` calls at a time; the others wait for their turn. After a failure the
 * waiting ones are not sent any more: the measurement has failed, and they would only use up requests.
 */
function atMost(width, task) {
  const waiting = [];
  let active = 0;
  let failure = null;
  return async (...args) => {
    if (active === width) await new Promise((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      if (failure !== null) throw failure;
      return await task(...args);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (waiting.length > 0) waiting.shift()();
      else active -= 1;
    }
  };
}

/** The search for pull requests merged into `dev` after `start` and not after `end`. */
function mergesQuery(repo, start, end) {
  const range = `${wholeSecond(Date.parse(start) + 1000)}..${wholeSecond(Date.parse(end))}`;
  const query = `repo:${repo} is:pr is:merged base:${DEV} merged:${range}`;
  return `/search/issues?q=${encodeURIComponent(query)}&sort=created&order=asc`;
}

const nothingRead = () => ({ found: new Map(), total: 0 });

const jobLists = new WeakMap();

/** The jobs of one attempt of a run. Several questions are asked about them, and GitHub only once. */
function jobsOf(reader, run, attempt) {
  if (!jobLists.has(reader)) jobLists.set(reader, new Map());
  const lists = jobLists.get(reader);
  const path = `actions/runs/${String(run.id)}/attempts/${String(attempt)}/jobs`;
  if (!lists.has(path)) lists.set(path, reader.pages(path, "job"));
  return lists.get(path);
}

/** A reader bound to one repository; every list is checked before anything is counted. */
export function githubReader(repo, token, options = {}) {
  const { fetch = globalThis.fetch } = options;
  let sent = 0;
  /** One answer, and whether GitHub names a page after it. */
  async function send(path) {
    let more = false;
    const counted = async (...request) => {
      sent += 1;
      const response = await fetch(...request);
      more = /rel="next"/u.test(response.headers?.get("link") ?? "");
      return response;
    };
    const body = await api(path, token, { ...options, fetch: counted });
    return { body, more };
  }
  // `accept` reads the answer in here, so a malformed one stops the waiting requests like a refusal.
  const ask = atMost(PARALLEL_REQUESTS, async (path, accept) => accept(await send(path)));
  const get = (path) => ask(`/repos/${repo}/${path}`, ({ body }) => body);
  const plainList = (path) => ask(`/repos/${repo}/${path}`, ({ body }) => requireList(body, path));
  const one = (path, kind) =>
    ask(`/repos/${repo}/${path}`, ({ body }) => requireRecord(body, kind, path));
  /** Every record of a list, once, up to the page on which `until` holds. */
  async function list(path, kind, until = () => false, read = nothingRead()) {
    const separator = path.includes("?") ? "&" : "?";
    const accept = (answer) =>
      takePage(read, answer, { kind, path, until, mayShift: kind === "match" });
    const readFrom = async (page) => {
      const isLast = await ask(
        `${path}${separator}per_page=${String(PAGE_SIZE)}&page=${String(page)}`,
        accept,
      );
      return isLast ? [...read.found.values()] : readFrom(page + 1);
    };
    return readFrom(1);
  }
  const pages = (path, kind, until) => list(`/repos/${repo}/${path}`, kind, until);
  /** What the search named and how many it counted: a new entry can move another off its page. */
  async function mergesBetween(start, end) {
    const read = nothingRead();
    return {
      merges: await list(mergesQuery(repo, start, end), "match", undefined, read),
      total: read.total,
    };
  }
  const countMerges = (start, end) =>
    ask(
      `${mergesQuery(repo, start, end)}&per_page=1`,
      ({ body }) => readPage(body, "match", "search").total,
    );
  return { get, one, pages, plainList, mergesBetween, countMerges, requests: () => sent };
}

const WRITERS = new Set(["admin", "write"]);

/** Who of the given people may write to the repository. A private member looks like a stranger. */
export async function maintainersAmong(reader, logins) {
  const roles = await Promise.all(
    logins.map((login) => reader.get(`collaborators/${encodeURIComponent(login)}/permission`)),
  );
  return new Set(logins.filter((_, index) => WRITERS.has(roles[index].permission)));
}

const wholeSecond = (time) => new Date(Math.floor(time / 1000) * 1000).toISOString();

/**
 * Short windows, because one run query answers at most a thousand runs. They start at a whole
 * second, as GitHub's own times do: between two windows with a fraction one second would be lost.
 */
async function runsSince(reader, path, from, now) {
  const slices = [];
  const first = Date.parse(wholeSecond(Date.parse(from)));
  for (let start = first; start < now.getTime(); start += RUN_SLICE_DAYS * DAY_MS) {
    const end = Math.min(start + RUN_SLICE_DAYS * DAY_MS - 1000, now.getTime());
    slices.push(`${new Date(start).toISOString()}..${new Date(end).toISOString()}`);
  }
  const lists = await Promise.all(
    slices.map((slice) => reader.pages(`${path}&created=${encodeURIComponent(slice)}`, "run")),
  );
  return lists.flat();
}

async function listedPulls(reader, from) {
  const pulls = await reader.pages(
    `pulls?state=closed&base=${DEV}&sort=updated&direction=desc`,
    "pull",
    (pull) => Date.parse(pull.updated_at) < Date.parse(from),
  );
  return pulls
    .filter(({ merged_at: at }) => at !== null && Date.parse(at) > Date.parse(from))
    .sort((left, right) => Date.parse(left.merged_at) - Date.parse(right.merged_at));
}

/**
 * The pull requests merged since `from`. The list is sorted by the last update, so one that changes
 * while the pages are read moves to a page that was read already and is missed. The search names
 * every merge, but may learn of the newest ones a little later, so only what the list lacks counts.
 */
async function mergedPulls(reader, from, now, attempts = 3) {
  const pulls = await listedPulls(reader, from);
  const listed = new Set(pulls.map(({ number }) => number));
  const { merges, total } = await reader.mergesBetween(from, now.toISOString());
  const missing = merges.filter(({ number }) => !listed.has(number));
  if (missing.length === 0 && merges.length >= total) return pulls;
  if (attempts > 1) return mergedPulls(reader, from, now, attempts - 1);
  const names = missing.map(({ number }) => `#${String(number)}`).join(", ");
  const left = names || `the search sent ${String(merges.length)} of ${String(total)}`;
  throw new RangeError(`GitHub left merged pull requests out three times in a row: ${left}`);
}

const neverStarted = (job) => (job.steps ?? []).every(({ conclusion }) => !conclusion);

/** GitHub's own words about every failed job that never started, by job id. */
async function startFailures(reader, jobs) {
  const entries = jobs
    .filter((job) => isFailedJob(job) && neverStarted(job))
    .map((job) => [job.id, checkRunIdOf(job)])
    .filter(([, checkRun]) => checkRun !== undefined)
    .map(async ([id, checkRun]) => [
      id,
      await reader.plainList(`check-runs/${checkRun}/annotations?per_page=${PAGE_SIZE}`),
    ]);
  return Object.fromEntries(await Promise.all(entries));
}

/**
 * Whether one red attempt failed only because GitHub had no runner. The rule is the one that starts
 * such a run again (ADR-0161), so an automatic re-run is never read as a defect or an unstable test.
 * Whatever that rule does not recognise stays red.
 */
async function lackedRunner(reader, run, attempt) {
  const jobs = await jobsOf(reader, run, attempt);
  const annotations = await startFailures(reader, jobs);
  // The bound on further attempts belongs to the re-run, not to the question whether this one judged.
  const observed = { ...run, run_attempt: 1 };
  const verdict = classifyRunJobs({
    run: observed,
    jobs,
    jobsTotal: jobs.length,
    annotations,
  });
  return verdict.classification === CLASSIFICATION.infra;
}

const attemptOf = (reader, run, attempt) =>
  reader.one(`actions/runs/${String(run.id)}/attempts/${String(attempt)}`, "run");

/** Whether an attempt before the newest one judged the commit red. */
async function wasRedBefore(reader, run) {
  const attempts = await Promise.all(
    Array.from({ length: run.run_attempt - 1 }, async (_, index) => {
      const seen = await attemptOf(reader, run, index + 1);
      if (!isRed(seen) || (await lackedRunner(reader, run, index + 1))) return false;
      return !measuredNothing(run, await jobsOf(reader, run, index + 1));
    }),
  );
  return attempts.includes(true);
}

/** The newest attempt, from `attempt` down, that judged the commit; null when none did. */
async function lastVerdict(reader, run, attempt) {
  if (attempt < 1) return null;
  const { conclusion, updated_at } = await attemptOf(reader, run, attempt);
  const judges =
    DECIDED.has(conclusion) &&
    (conclusion === "success" || !(await lackedRunner(reader, run, attempt)));
  return judges
    ? { conclusion, updated_at, judgedBy: attempt }
    : lastVerdict(reader, run, attempt - 1);
}

/**
 * The run with the verdict that stands. An attempt that is still running, was cancelled or got no
 * runner judged nothing, so the one before it still counts: starting a red run again must not make
 * it disappear. `isChecked` says for which red runs GitHub is asked whether it had a runner.
 */
async function withVerdict(reader, run, isChecked) {
  if (run.conclusion === "success") return run;
  const { run_attempt: newest } = run;
  if (isRed(run) && !(isChecked(run) && (await lackedRunner(reader, run, newest)))) return run;
  const verdict = await lastVerdict(reader, run, newest - 1);
  if (verdict !== null) return { ...run, status: "completed", ...verdict };
  return isRed(run) ? { ...run, conclusion: NOT_JUDGED } : run;
}

const withVerdicts = (reader, runs, isChecked = () => true) =>
  Promise.all(runs.map((run) => withVerdict(reader, run, isChecked)));

/** Runs that judged the commit red before they judged it green: same commit, other verdict. */
async function recoveredRuns(reader, runs) {
  const candidates = runs.filter((run) => run.conclusion === "success" && run.run_attempt > 1);
  const before = await Promise.all(candidates.map((run) => wasRedBefore(reader, run)));
  return new Set(candidates.filter((_, index) => before[index]).map(({ id }) => id));
}

/**
 * Whether a run did the work its monitor watches. Only a run by hand can be asked for something
 * else, and GitHub does not say what it was asked for; the jobs of the attempt that judged do.
 */
async function didItsWork(reader, run, job) {
  if (job === undefined || run.event !== "workflow_dispatch") return true;
  const jobs = await jobsOf(reader, run, run.judgedBy ?? run.run_attempt);
  return jobs.some(
    ({ name, conclusion }) =>
      name.startsWith(job) && conclusion !== null && conclusion !== "skipped",
  );
}

/**
 * A red job in which no step failed: its machine was lost. GitHub leaves the step it was in without an
 * end and, a week later, answers without any step; a job that failed by itself keeps its failed one.
 */
const lostItsMachine = ({ steps }) =>
  Array.isArray(steps) && steps.every(({ conclusion }) => !RED.has(conclusion));

const hasRedStep = ({ steps }, name) =>
  Array.isArray(steps) && steps.some((step) => step.name === name && isRed(step));

const hasNoVerdict = (job) => hasRedStep(job, NO_VERDICT_STEP);

/**
 * Whether a red run measured nothing although GitHub calls it a failure, as the mutation run did for
 * weeks: every job that failed on its own lost its machine, or none did and the verdict still found no
 * result. A job that joins the results of others is red because of them and does not count here; the
 * coverage job's guard only when a suite job is red or stopped, else it is red for its own reason. The
 * aggregate of a full control counts when a job was stopped: nothing else says that it judged.
 */
function measuredNothing(run, jobs) {
  const red = jobs.filter(isRed);
  const wasStopped = jobs.some(({ conclusion }) => conclusion === "cancelled");
  const isAggregate = (job) => !wasStopped && isAggregateJob(run.path, job.name);
  const lacksSuite = jobs.some(
    (job) => COVERAGE_SUITE_JOB.test(job.name) && (isRed(job) || job.conclusion === "cancelled"),
  );
  const joins = (job) =>
    hasNoVerdict(job) ||
    (lacksSuite && hasRedStep(job, COVERAGE_JOIN_STEP)) ||
    (isAggregate(job) && !lostItsMachine(job));
  const own = red.filter((job) => !joins(job));
  return own.length === 0 ? red.some(hasNoVerdict) : own.every(lostItsMachine);
}

/**
 * A red run with the names of its jobs that were red or stopped (GitHub calls a job at its time limit
 * "cancelled"), or null when it measured nothing.
 */
async function measuredRed(reader, run) {
  const jobs = await jobsOf(reader, run, run.judgedBy ?? run.run_attempt);
  if (measuredNothing(run, jobs)) return null;
  const notGreen = jobs.filter((job) => isRed(job) || job.conclusion === "cancelled");
  return { ...run, redJobs: notGreen.map(({ name }) => name) };
}

/** The run with its verdict when it finished, judged and did the watched work, else null. */
async function finishedRun(reader, run, job) {
  return countedRun(reader, run, await withVerdict(reader, run, () => true), job);
}

/** `judged` as it counts; a red attempt that measured nothing leaves the verdict before it. */
async function countedRun(reader, run, judged, job) {
  if (!isDecided(judged) || !(await didItsWork(reader, judged, job))) return null;
  if (!isRed(judged)) return judged;
  const red = await measuredRed(reader, judged);
  if (red !== null) return red;
  const earlier = await lastVerdict(reader, run, (judged.judgedBy ?? run.run_attempt) - 1);
  return earlier && countedRun(reader, run, { ...run, status: "completed", ...earlier }, job);
}

/** The first `count` runs of a list that count; older ones are not asked about. */
async function newestFinished(reader, [run, ...older], job, count) {
  if (run === undefined || count === 0) return [];
  const finished = await finishedRun(reader, run, job);
  if (finished === null) return newestFinished(reader, older, job, count);
  return [finished, ...(await newestFinished(reader, older, job, count - 1))];
}

/** Older runs that were started again and ended after `newest`: a watched signal judges by them. */
async function judgedLater(reader, runs, newest, job) {
  const again = runs.filter(
    (run) =>
      run.run_attempt > 1 &&
      run.id !== newest.id &&
      Date.parse(run.updated_at) > Date.parse(newest.updated_at),
  );
  const finished = await Promise.all(again.map((run) => finishedRun(reader, run, job)));
  return finished.filter((run) => run !== null);
}

/** The newest run that counts and, for a watched signal, every run judged after it. */
async function newestCounting(reader, runs, { job, alarmsRed }) {
  const newest = await newestFinished(reader, runs, job, 1);
  if (!alarmsRed || newest.length === 0) return newest;
  return [...newest, ...(await judgedLater(reader, runs, newest[0], job))];
}

/**
 * The runs of a monitored workflow that count: of the full control all since `from` and before it,
 * because each of them judges the merges; of every other workflow the newest two. A run that was
 * cancelled, got no runner, lost its machine, gave no verdict or did something else is none of them.
 */
async function scheduledRuns(reader, monitor, from, needsAll) {
  const { workflow, job } = monitor;
  const listed = await reader.pages(
    `actions/workflows/${workflow}/runs?branch=${DEV}`,
    "run",
    (run) => !needsAll || Date.parse(run.created_at) <= Date.parse(from),
  );
  const runs = listed
    .filter((run) => run.event !== "pull_request")
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
  if (!needsAll) {
    return monitor.alarmsRed
      ? newestCounting(reader, runs, monitor)
      : newestFinished(reader, runs, job, 2);
  }
  const finished = await Promise.all(runs.map((run) => finishedRun(reader, run, job)));
  return finished.filter((run) => run !== null);
}

/** A pull request merged in the window may have opened, run and been reviewed before it. */
function earliest(pulls, from) {
  const starts = pulls.map((pull) => Date.parse(pull.created_at));
  return new Date(Math.min(Date.parse(from), ...starts)).toISOString();
}

/** Reads everything one measurement needs. Any refused or malformed answer fails the whole one. */
export async function readProcess(reader, plan, from, now) {
  const pulls = await mergedPulls(reader, from, now);
  const opened = earliest(pulls, from);
  const [devRuns, pullRuns, comments, findings, releases, monitors, before] = await Promise.all([
    runsSince(reader, `actions/runs?branch=${DEV}&event=push`, from, now).then((runs) =>
      withVerdicts(reader, runs),
    ),
    // Only a run that was started again: a pull-request run without a runner is, and asking about
    // every red one would spend most of the hourly request limit.
    runsSince(reader, "actions/workflows/ci.yml/runs?event=pull_request", opened, now).then(
      (runs) => withVerdicts(reader, runs, (run) => run.run_attempt > 1),
    ),
    reader.pages(`pulls/comments?since=${opened}`, "comment"),
    reader.pages(
      `issues?state=all&labels=${encodeURIComponent(USER_FINDING_LABEL)}&since=${from}`,
      "issue",
    ),
    reader.pages("releases", "release"),
    Promise.all(
      plan.monitors.map((monitor) =>
        scheduledRuns(reader, monitor, from, monitor.workflow === plan.fullControl),
      ),
    ),
    Date.parse(from) > Date.parse(plan.start) ? reader.countMerges(plan.start, from) : 0,
  ]);
  const byWorkflow = new Map(
    plan.monitors.map(({ workflow }, index) => [workflow, monitors[index]]),
  );
  const controlRuns = byWorkflow
    .get(plan.fullControl)
    .filter((run) => Date.parse(run.created_at) > Date.parse(from));
  // Every full or partial CI run of the window, wherever it ran: the base of the unstable chart.
  const ciRuns = [
    ...pullRuns,
    ...devRuns.filter((run) => run.path === CI_WORKFLOW),
    ...controlRuns,
  ];
  return {
    pulls,
    pullsBefore: before,
    ciRuns,
    devRuns: devRuns.filter((run) => run.path !== OWN_WORKFLOW),
    pullRuns,
    findings: findings.filter(
      (issue) => issue.pull_request === undefined && !DISCOUNTED.has(issue.state_reason),
    ),
    releases,
    comments,
    monitors: byWorkflow,
    recovered: await recoveredRuns(reader, ciRuns),
  };
}

/** Product releases that repair the one before within 72 hours: a patch number above zero. */
export function hotfixReleases(releases) {
  const products = releases
    .filter((release) => !release.draft && !release.prerelease)
    .map((release) => ({
      at: release.published_at,
      match: /^v\d+\.\d+\.(\d+)$/u.exec(release.tag_name),
    }))
    .filter(({ match }) => match !== null)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  return products
    .filter(({ at, match }, index) => {
      const previous = products[index - 1];
      if (previous === undefined || match[1] === "0") return false;
      return Date.parse(at) - Date.parse(previous.at) < HOTFIX_HOURS * HOUR_MS;
    })
    .map(({ at, match }) => ({ at, event: `hotfix release ${match[0]}` }));
}

/**
 * Full control runs that turned red after a green one. A second red night is the same escape, and
 * the first run ever is the baseline: nothing says when its defects arrived.
 */
function controlEscapes(controlRuns) {
  const runs = [...controlRuns].sort(
    (left, right) => Date.parse(left.created_at) - Date.parse(right.created_at),
  );
  return runs
    .filter((run, index) => index > 0 && isRed(run) && !isRed(runs[index - 1]))
    .map((run) => ({
      at: run.updated_at,
      // It judged the state it started from: a gate change merged while it ran is not in it.
      since: run.created_at,
      event: `red full control run ${String(run.id)}`,
    }));
}

const named = (dated) => ({
  events: dated.map(({ event }) => event),
  times: Object.fromEntries(dated.map(({ at, since, event }) => [event, since ?? at])),
});

function redPushEvents(devRuns, pull) {
  const red = devRuns.some((run) => run.head_sha === pull.merge_commit_sha && isRed(run));
  // Several red workflows on one merge are one event, named after the merge: an answered event must
  // keep its name when another workflow of the same merge turns red later.
  return red ? [`dev red at ${pull.merge_commit_sha.slice(0, 12)}`] : [];
}

/**
 * One opportunity per merged pull request. A dev run counts at the merge it judged; everything
 * dated (a user finding, a hotfix release, a red full control) counts at the next merge, and what
 * happened after the newest merge is counted already, at a merge that is still to come (`pending`).
 * `times` keeps when each event itself happened: a gate change after that did not let it through.
 */
export function escapeOpportunities({ pulls, devRuns, findings, releases, controlRuns }, from) {
  const dated = [
    ...findings.map((issue) => ({
      at: issue.created_at,
      event: `user finding #${String(issue.number)}`,
    })),
    ...hotfixReleases(releases),
    ...controlEscapes(controlRuns),
  ].filter(({ at }) => Date.parse(at) > Date.parse(from));
  const between = (start, end) =>
    dated.filter(({ at }) => Date.parse(at) > start && Date.parse(at) <= end);
  let previous = Date.parse(from);
  const opportunities = pulls.map((pull) => {
    const end = Date.parse(pull.merged_at);
    const own = redPushEvents(devRuns, pull).map((event) => ({ at: pull.merged_at, event }));
    const events = [...own, ...between(previous, end)];
    previous = end;
    return { at: pull.merged_at, label: `#${String(pull.number)}`, ...named(events) };
  });
  const open = between(previous, Infinity);
  if (open.length === 0) return opportunities;
  const at = new Date(Math.max(...open.map((entry) => Date.parse(entry.at)))).toISOString();
  return [...opportunities, { at, label: "since the last merge", ...named(open), pending: true }];
}

/**
 * Whether the run belongs to the pull request: same branch, and started while it was open. Two forks
 * can use the same branch name, so the owner must match too; a deleted fork no longer names its own.
 */
function belongsTo({ head, ...pull }, run) {
  const at = Date.parse(run.created_at);
  const owner = run.head_repository?.owner?.login ?? head.user?.login;
  return (
    head.ref === run.head_branch &&
    (head.user?.login ?? owner) === owner &&
    at >= Date.parse(pull.created_at) &&
    at <= Date.parse(pull.merged_at)
  );
}

/** The pull request of a run: GitHub names it while it is open, the merged branch afterwards. */
function pullLabel(run, pulls) {
  const number =
    run.pull_requests?.[0]?.number ?? pulls.find((pull) => belongsTo(pull, run))?.number;
  return Number.isInteger(number) ? `#${String(number)}` : `run ${String(run.id)}`;
}

/** One opportunity per decided run of `runs`; `isEvent` says which of them count. */
export function runOpportunities({ runs, pulls }, from, isEvent, describe) {
  return runs
    .filter((run) => isDecided(run) && Date.parse(run.created_at) > Date.parse(from))
    .map((run) => ({
      at: run.created_at,
      label: pullLabel(run, pulls),
      events: isEvent(run) ? [`${describe} ${String(run.id)}`] : [],
    }));
}

function flowReadings(pull, pullRuns, threads) {
  const runs = pullRuns.filter((run) => belongsTo(pull, run));
  const final = runs.filter((run) => run.head_sha === pull.head.sha);
  return {
    "lead-hours": (Date.parse(pull.merged_at) - Date.parse(pull.created_at)) / HOUR_MS,
    "ci-runs": runs.length,
    "review-threads": threads.get(pull.number) ?? 0,
    "final-head-attempts":
      final.length === 0 ? null : Math.max(...final.map((run) => run.run_attempt)),
  };
}

/** The flow readings of every merged pull request, in merge order. */
export function flowRows({ pulls, pullRuns, comments }) {
  const threads = new Map();
  for (const comment of comments) {
    if (comment.in_reply_to_id !== undefined) continue;
    const number = Number(comment.pull_request_url.split("/").at(-1));
    threads.set(number, (threads.get(number) ?? 0) + 1);
  }
  return pulls.map((pull) => ({
    at: pull.merged_at,
    label: `#${String(pull.number)}`,
    ...flowReadings(pull, pullRuns, threads),
  }));
}

/** Red twice in a row: which jobs stayed red and which joined them in the newest run, else null. */
function staysRed([newest, previous]) {
  if (previous === undefined || !isRed(newest) || !isRed(previous)) return null;
  const wasRed = new Set(previous.redJobs);
  return {
    again: newest.redJobs.filter((name) => wasRed.has(name)),
    joined: newest.redJobs.filter((name) => !wasRed.has(name)),
  };
}

/**
 * The run whose verdict stands, of runs listed newest first. A watched signal is also red when an
 * older night was run again and ended red after the newest one. A green re-run of an older night clears
 * no other red: it judged an older commit.
 */
function standingVerdict(ordered, alarmsRed) {
  const [newest] = ordered;
  if (!alarmsRed || newest === undefined || isRed(newest)) return newest;
  const after = Date.parse(newest.updated_at);
  return ordered.find((run) => isRed(run) && Date.parse(run.updated_at) > after) ?? newest;
}

/**
 * The newest decided run of a scheduled workflow and whether it is overdue. Its age counts from its
 * start: a re-run of an old night judges the old commit again and is not a fresh measurement.
 */
export function monitorState({ workflow, maxHours, stopsReuse, alarmsRed }, runs, now) {
  const ordered = [...runs].sort(
    (left, right) => Date.parse(right.created_at) - Date.parse(left.created_at),
  );
  const [newest] = ordered;
  const verdict = standingVerdict(ordered, alarmsRed);
  const green = ordered.findIndex((run) => !isRed(run));
  const hours =
    newest === undefined ? null : (now.getTime() - Date.parse(newest.created_at)) / HOUR_MS;
  return {
    workflow,
    maxHours,
    stopsReuse,
    hours,
    conclusion: verdict?.conclusion ?? null,
    run: verdict?.id ?? null,
    // Since when it has been red: the start of the first red run after the last green one.
    redSince: ordered.at(green === -1 ? ordered.length - 1 : green - 1)?.created_at ?? null,
    overdue: hours === null || hours > maxHours,
    staysRed: staysRed(ordered),
  };
}
