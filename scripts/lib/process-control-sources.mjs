// What the process control reads (docs/qa/process-control.md): run, job, pull request, issue label and
// release metadata of the GitHub API, turned into dated opportunities and events. No log, artifact or
// title is read. GitHub's annotation of a job that never started is only matched against the pinned
// runner signatures, so nothing a stranger writes can reach the notice board.

import {
  checkRunIdOf,
  CLASSIFICATION,
  classifyRunJobs,
  isFailedJob,
} from "../check-infra-failure-signature.mjs";
import { api } from "../report-ci-health.mjs";

const PAGE_SIZE = 100;
/** GitHub refuses more than a hundred requests at once; a long window would reach that. */
const PARALLEL_REQUESTS = 16;
/** GitHub answers at most this many runs per query, however many pages are asked for. */
const RUN_QUERY_CEILING = 1000;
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
/** A red run in which no job judged the commit, because GitHub had no runner: neither red nor green. */
const NOT_JUDGED = "not_judged";

export const isRed = (run) => RED.has(run.conclusion);
const isDecided = (run) => run.status === "completed" && DECIDED.has(run.conclusion);

/** The entries of one page; a malformed answer is a failed measurement, never an empty page. */
function pageEntries(body, key, path) {
  const batch = key === null ? body : body?.[key];
  if (!Array.isArray(batch)) throw new TypeError(`GitHub answered ${path} without a list`);
  if (key === "workflow_runs" && body.total_count > RUN_QUERY_CEILING) {
    throw new RangeError(`${path} matches more than ${String(RUN_QUERY_CEILING)} runs`);
  }
  return batch;
}

/** `task` with at most `width` calls at a time; the others wait for their turn. */
function atMost(width, task) {
  const waiting = [];
  let active = 0;
  return async (...args) => {
    if (active === width) await new Promise((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await task(...args);
    } finally {
      if (waiting.length > 0) waiting.shift()();
      else active -= 1;
    }
  };
}

/** A reader bound to one repository; every list is checked before anything is counted. */
export function githubReader(repo, token, options = {}) {
  const { fetch = globalThis.fetch } = options;
  let sent = 0;
  const counted = (...request) => {
    sent += 1;
    return fetch(...request);
  };
  const ask = atMost(PARALLEL_REQUESTS, (path) => api(path, token, { ...options, fetch: counted }));
  const get = (path) => ask(`/repos/${repo}/${path}`);
  async function pages(path, key, until = () => false, page = 1, found = []) {
    const separator = path.includes("?") ? "&" : "?";
    const body = await get(`${path}${separator}per_page=${PAGE_SIZE}&page=${page}`);
    const batch = pageEntries(body, key, path);
    found.push(...batch);
    if (batch.length < PAGE_SIZE || batch.some(until)) return found;
    return pages(path, key, until, page + 1, found);
  }
  /** How many pull requests were merged into `dev` after `start` and not after `end`. */
  async function mergesBetween(start, end) {
    const range = `${wholeSecond(Date.parse(start) + 1000)}..${wholeSecond(Date.parse(end))}`;
    const query = `repo:${repo} is:pr is:merged base:${DEV} merged:${range}`;
    const body = await ask(`/search/issues?q=${encodeURIComponent(query)}&per_page=1`);
    if (!Number.isSafeInteger(body?.total_count) || body.incomplete_results !== false) {
      throw new TypeError("GitHub answered the search for merged pull requests incompletely");
    }
    return body.total_count;
  }
  return { get, pages, mergesBetween, requests: () => sent };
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
    slices.map((slice) =>
      reader.pages(`${path}&created=${encodeURIComponent(slice)}`, "workflow_runs"),
    ),
  );
  return [...new Map(lists.flat().map((run) => [run.id, run])).values()];
}

async function mergedPulls(reader, from) {
  const pulls = await reader.pages(
    `pulls?state=closed&base=${DEV}&sort=updated&direction=desc`,
    null,
    (pull) => Date.parse(pull.updated_at) < Date.parse(from),
  );
  // A pull request updated while the pages are read can appear on two of them.
  return [...new Map(pulls.map((pull) => [pull.number, pull])).values()]
    .filter(({ merged_at: at }) => at !== null && Date.parse(at) > Date.parse(from))
    .sort((left, right) => Date.parse(left.merged_at) - Date.parse(right.merged_at));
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
      await reader.get(`check-runs/${checkRun}/annotations?per_page=${PAGE_SIZE}`),
    ]);
  return Object.fromEntries(await Promise.all(entries));
}

/**
 * Whether one red attempt failed only because GitHub had no runner. The rule is the one that starts
 * such a run again (ADR-0161), so an automatic re-run is never read as a defect or an unstable test.
 * Whatever that rule does not recognise stays red.
 */
async function lackedRunner(reader, run, attempt) {
  const path = `actions/runs/${String(run.id)}/attempts/${String(attempt)}/jobs`;
  const body = await reader.get(`${path}?per_page=${PAGE_SIZE}`);
  const jobs = pageEntries(body, "jobs", path);
  const annotations = await startFailures(reader, jobs);
  // The bound on further attempts belongs to the re-run, not to the question whether this one judged.
  const observed = { ...run, run_attempt: 1 };
  const verdict = classifyRunJobs({
    run: observed,
    jobs,
    jobsTotal: body.total_count,
    annotations,
  });
  return verdict.classification === CLASSIFICATION.infra;
}

const attemptOf = (reader, run, attempt) =>
  reader.get(`actions/runs/${String(run.id)}/attempts/${String(attempt)}`);

/** Whether an attempt before the newest one judged the commit red. */
async function wasRedBefore(reader, run) {
  const attempts = await Promise.all(
    Array.from({ length: run.run_attempt - 1 }, async (_, index) => {
      const seen = await attemptOf(reader, run, index + 1);
      return isRed(seen) && !(await lackedRunner(reader, run, index + 1));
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
  return judges ? { conclusion, updated_at } : lastVerdict(reader, run, attempt - 1);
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
 * else, and GitHub does not say what it was asked for; its jobs do.
 */
async function didItsWork(reader, run, job) {
  if (job === undefined || run.event !== "workflow_dispatch") return true;
  const path = `actions/runs/${String(run.id)}/attempts/${String(run.run_attempt)}/jobs`;
  const jobs = pageEntries(await reader.get(`${path}?per_page=${PAGE_SIZE}`), "jobs", path);
  return jobs.some(({ name, conclusion }) => name.startsWith(job) && conclusion !== "skipped");
}

/** The decided runs of a monitored workflow; of the full control only those that judged. */
async function scheduledRuns(reader, { workflow, job }, mustJudge) {
  const body = await reader.get(
    `actions/workflows/${workflow}/runs?branch=${DEV}&per_page=${PAGE_SIZE}`,
  );
  if (!Array.isArray(body?.workflow_runs)) {
    throw new TypeError(`GitHub answered ${workflow} without a run list`);
  }
  const own = body.workflow_runs.filter((run) => run.event !== "pull_request");
  const decided = (await withVerdicts(reader, own, () => mustJudge)).filter(isDecided);
  const worked = await Promise.all(decided.map((run) => didItsWork(reader, run, job)));
  return decided.filter((_, index) => worked[index]);
}

/** A pull request merged in the window may have opened, run and been reviewed before it. */
function earliest(pulls, from) {
  const starts = pulls.map((pull) => Date.parse(pull.created_at));
  return new Date(Math.min(Date.parse(from), ...starts)).toISOString();
}

/** Reads everything one measurement needs. Any refused or malformed answer fails the whole one. */
export async function readProcess(reader, plan, from, now) {
  const pulls = await mergedPulls(reader, from);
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
    reader.pages(`pulls/comments?since=${opened}`, null),
    reader.pages(
      `issues?state=all&labels=${encodeURIComponent(USER_FINDING_LABEL)}&since=${from}`,
      null,
    ),
    reader.get("releases?per_page=100"),
    Promise.all(
      plan.monitors.map((monitor) =>
        scheduledRuns(reader, monitor, monitor.workflow === plan.fullControl),
      ),
    ),
    Date.parse(from) > Date.parse(plan.start) ? reader.mergesBetween(plan.start, from) : 0,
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
    .map((run) => ({ at: run.updated_at, event: `red full control run ${String(run.id)}` }));
}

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
    const events = [
      ...redPushEvents(devRuns, pull),
      ...between(previous, end).map(({ event }) => event),
    ];
    previous = end;
    return { at: pull.merged_at, label: `#${String(pull.number)}`, events };
  });
  const open = between(previous, Infinity);
  if (open.length === 0) return opportunities;
  const at = new Date(Math.max(...open.map((entry) => Date.parse(entry.at)))).toISOString();
  return [
    ...opportunities,
    { at, label: "since the last merge", events: open.map(({ event }) => event), pending: true },
  ];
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

/**
 * The newest decided run of a scheduled workflow and whether it is overdue. Its age counts from its
 * start: a re-run of an old night judges the old commit again and is not a fresh measurement.
 */
export function monitorState({ workflow, maxHours, stopsReuse }, runs, now) {
  const newest = [...runs].sort(
    (left, right) => Date.parse(right.created_at) - Date.parse(left.created_at),
  )[0];
  const hours =
    newest === undefined ? null : (now.getTime() - Date.parse(newest.created_at)) / HOUR_MS;
  return {
    workflow,
    maxHours,
    stopsReuse,
    hours,
    conclusion: newest?.conclusion ?? null,
    run: newest?.id ?? null,
    overdue: hours === null || hours > maxHours,
  };
}
