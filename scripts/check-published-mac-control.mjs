#!/usr/bin/env node
import { URL } from "node:url";
import { appendFileSync, readFileSync } from "node:fs";
// An unassigned Intel job cannot report its own absence. The alignment schedule
// observes both jobs independently and only counts actual successful executions.
import { execFileSync, spawnSync } from "node:child_process";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const processors = ["macos-arm64", "macos-x64"];
const releaseTag = /^v\d+\.\d+\.\d+$/u;
const hour = 3600000;
const begun = (run) => Date.parse(run.created_at);
const matches = (item, event) => item.event === event && Number.isSafeInteger(item.id);

// The nightly slot of coding-workbench-customer-shape.yml, and how late GitHub may start it
// (8 h 19 min observed for the alignment schedule on 2026-12-29).
const nightlySlot = (14 * 60 + 17) * 60000;
const lateStart = 12 * hour;
const day = 24 * hour;
const slotAfter = (time) => Math.floor((time - nightlySlot) / day + 1) * day + nightlySlot;
const lastOverdueSlot = (now) => slotAfter(now - lateStart) - day;
const overdue = (published, now) => now >= slotAfter(published) + lateStart;

function publicationsOf(releases) {
  return releases.filter(
    (entry) =>
      matches(entry, "workflow_dispatch") &&
      releaseTag.test(entry.head_branch) &&
      (entry.conclusion === "success" || entry.registryPublished === true),
  );
}

// The newest finished (or overlong) nightly run. Absence is a finding only once a run after the
// newest publication was due; until then it is neither a pass nor an alarm.
function nightlyMeasurement(nights, publications, now) {
  const recent = nights
    .filter((run) => matches(run, "schedule") && begun(run) >= now - 36 * hour)
    .sort((a, b) => begun(b) - begun(a));
  const settled = recent.find((run) => run.status === "completed" || now - begun(run) > hour);
  const newest = Math.max(...publications.map((entry) => Date.parse(entry.updated_at)));
  const due = publications.length === 0 || overdue(newest, now);
  if (!due) return { run: settled, pending: settled ? [] : ["nightly Mac control"] };
  if (settled && begun(settled) >= lastOverdueSlot(now)) return { run: settled, pending: [] };
  throw new Error("missing completed nightly Mac control");
}

// The nightly run measures the npm `latest` version only, so it can stand in for that release. A
// release published to `next` is never the measured one, whatever `latest` says after a promotion.
function nightlyStandsIn(entry, { night, latest, channel }) {
  const version = entry.head_branch.slice(1);
  const later = night && begun(night) > Date.parse(entry.updated_at);
  return Boolean(later) && channel(version) !== "next" && latest() === version;
}

function publicationMeasurement(entry, { after, now, night, latest, channel }) {
  const published = Date.parse(entry.updated_at);
  const title =
    "Native npm audit of release run " + String(entry.id) + " attempt " + String(entry.run_attempt);
  // Only the harness on dev counts: a dispatch from another branch could claim the same name.
  const run = after.find(
    (candidate) =>
      matches(candidate, "workflow_dispatch") &&
      candidate.head_branch === "dev" &&
      candidate.display_title === title,
  );
  const waiting = { pending: entry.head_branch };
  if (run) {
    const running = run.status !== undefined && run.status !== "completed";
    return running && !overdue(published, now) ? waiting : { run };
  }
  if (nightlyStandsIn(entry, { night, latest, channel })) return {};
  if (!overdue(published, now)) return waiting;
  throw new Error("missing post-publication Mac control for " + entry.head_branch);
}

function catalogChannel(version) {
  const url = new URL("../release-impact.catalog.json", import.meta.url);
  const rows = JSON.parse(readFileSync(url, "utf8")).entries;
  const next = rows.some(
    (row) => row.packageVersion === version && row.publicationChannel === "next",
  );
  return next ? "next" : undefined;
}

export function requiredMeasurements(input) {
  const { nights, releases, after, now } = input;
  const { latest = () => undefined, channel = catalogChannel } = input;
  const publications = publicationsOf(releases);
  const nightly = nightlyMeasurement(nights, publications, now);
  const required = nightly.run ? [nightly.run] : [];
  const pending = [...nightly.pending];
  for (const entry of publications) {
    const found = publicationMeasurement(entry, {
      after,
      now,
      night: nightly.run,
      latest,
      channel,
    });
    if (found.run) required.push(found.run);
    if (found.pending) pending.push("post-publication Mac control for " + found.pending);
  }
  return { required, pending };
}

export function requireHardwareJobs(jobs) {
  for (const target of processors) {
    const hits = jobs.filter((job) => job.name === "Audit the published npm runtime on " + target);
    if (
      hits.length !== 1 ||
      hits[0].conclusion !== "success" ||
      !hits[0].started_at ||
      !hits[0].completed_at
    )
      throw new Error(target + " has no completed green published-package qualification");
  }
}

// Keep each gh invocation small even for years of releases. Never treat a
// truncated page, a repeated page or a changing inventory as a complete list.
function inventory(gh, path, field, label) {
  const size = 10;
  const entries = [];
  let total;
  for (let page = 1; ; page++) {
    const url = path + "&per_page=" + String(size) + "&page=" + String(page);
    const result = JSON.parse(gh(["api", url]));
    total ??= result.total_count;
    const batch = result[field];
    const expected = Math.min(size, total - entries.length);
    if (
      !Number.isSafeInteger(total) ||
      total < 0 ||
      total !== result.total_count ||
      !Array.isArray(batch) ||
      batch.length !== expected
    )
      throw new Error(label);
    entries.push(...batch);
    if (entries.length === total) break;
  }
  if (new Set(entries.map((item) => item.id)).size !== total) throw new Error(label);
  return entries;
}

function publicRuns(gh, path) {
  return inventory(gh, path, "workflow_runs", "unreadable or partial hardware run inventory");
}

// A second stage can fail after the public registry write. An exact job
// attempt is the event source for the native check in that case.
export function registryStepSucceeded(view, run, served = () => false) {
  const jobs = view?.jobs;
  if (!Array.isArray(jobs) || view.total_count !== jobs.length)
    throw new Error("partial npm publisher inventory");
  const actual = jobs.filter(
    (job) =>
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.head_sha === run.head_sha &&
      job.name === "Publish to npm",
  );
  if (actual.length > 1) throw new Error("ambiguous registry publisher");
  return publisherDelivered(actual[0], run, served);
}

function publisherDelivered(job, run, served) {
  const steps = job?.steps?.filter((step) => step.name === "Publish package") ?? [];
  if (steps.length !== 1) return false;
  if (steps[0].conclusion === "success") return true;
  return served(run);
}

function registryView(suffix, field) {
  const name = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).name;
  const npm = hostNpmInvocation(resolveHostExecutable("npm"));
  const result = spawnSync(
    npm.command,
    [
      ...npm.args,
      "view",
      name + suffix,
      field,
      "--json",
      "--prefer-online",
      "--registry=https://registry.npmjs.org/",
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    if (String(result.stderr).includes("E404")) return undefined;
    throw new Error("could not check a partially published registry version");
  }
  return JSON.parse(result.stdout);
}

const registryVersion = (tag) => registryView("@" + tag, "version");
const registryPublicationTime = (version) => registryView("", "time")?.[version];

// GitHub writes to a run again long after it ran, for example when its retention ends, so
// `updated_at` alone does not date a publication. A run updated that late is dated by the registry,
// and never earlier than its own start, which a real rerun moves.
const inspected = 48 * hour;

function publicationSeen(run, publishedAt) {
  const started = Date.parse(run.run_started_at ?? run.updated_at);
  const late = Date.parse(run.updated_at) - started > inspected;
  // A request run on a branch publishes nothing and names no version.
  if (!late || !releaseTag.test(run.head_branch)) return run.updated_at;
  const published = Date.parse(publishedAt(run.head_branch.slice(1)));
  if (!Number.isFinite(published))
    throw new Error("the registry names no publication time for " + run.head_branch);
  return new Date(Math.max(published, started)).toISOString();
}

function servedVersion(run) {
  const version = run.head_branch.slice(1);
  return registryVersion(version) === version;
}

function admissionAfterFailure(base, run, gh) {
  if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt))
    throw new Error("invalid release run");
  const api =
    base + "runs/" + String(run.id) + "/attempts/" + String(run.run_attempt) + "/jobs?per_page=100";
  return registryStepSucceeded(JSON.parse(gh(["api", api])), run, servedVersion);
}

function publishedAttempt(base, run, gh) {
  if (run.conclusion === "success") return true;
  return (
    run.event === "workflow_dispatch" &&
    run.status === "completed" &&
    releaseTag.test(run.head_branch) &&
    admissionAfterFailure(base, run, gh)
  );
}

export function inspectPublishedControls(
  repo,
  gh,
  now = Date.now(),
  publishedAt = registryPublicationTime,
) {
  const base = "repos/" + repo + "/actions/";
  const workflow = base + "workflows/coding-workbench-customer-shape.yml/runs?event=";
  const nights = publicRuns(
    gh,
    workflow + "schedule&created=>=" + new Date(now - 36 * hour).toISOString(),
  );
  // A recent successful rerun can belong to a release requested long ago.
  const publications = publicRuns(
    gh,
    base + "workflows/release.yml/runs?exclude_pull_requests=true",
  )
    .filter(
      (entry) =>
        now - Date.parse(entry.updated_at) <= inspected && publishedAttempt(base, entry, gh),
    )
    .map((entry) => ({
      ...entry,
      updated_at: publicationSeen(entry, publishedAt),
      registryPublished: true,
    }))
    .filter((entry) => now - Date.parse(entry.updated_at) <= inspected);
  const after = publicRuns(
    gh,
    workflow + "workflow_dispatch&created=>=" + new Date(now - 48 * hour).toISOString(),
  );
  const { required, pending } = requiredMeasurements({
    nights,
    releases: publications,
    after,
    now,
    latest: () => registryVersion("latest"),
  });
  for (const run of required) {
    const path = base + "runs/" + String(run.id) + "/jobs?filter=latest";
    requireHardwareJobs(inventory(gh, path, "jobs", "incomplete Mac hardware job inventory"));
  }
  return pending;
}

function isReleaseRun(run, repo) {
  const trusted = {
    event: "workflow_dispatch",
    path: ".github/workflows/release.yml",
    repository: repo,
  };
  const seen = { ...run, repository: run.head_repository?.full_name };
  return (
    Object.entries(trusted).every(([field, value]) => seen[field] === value) &&
    releaseTag.test(run.head_branch) &&
    /^[a-f0-9]{40}$/u.test(run.head_sha ?? "")
  );
}

// The release run asks for its own audit while it is still open, so its publisher job, not the
// run's conclusion, says whether npm received the package.
export function auditedRelease(repo, gh, { runId, attempt }) {
  const base = "repos/" + repo + "/actions/";
  if (![runId, attempt].every((value) => /^\d+$/u.test(value ?? "")))
    throw new Error("invalid release run number");
  const run = JSON.parse(gh(["api", base + "runs/" + runId + "/attempts/" + attempt]));
  if (!isReleaseRun(run, repo)) throw new Error("not a release run of this repository");
  const admitted = run.conclusion === "success" || admissionAfterFailure(base, run, gh);
  return { admitted, sha: run.head_sha, tag: run.head_branch };
}

function report(pending, output) {
  const status = pending.length === 0 ? "passed" : "pending";
  if (output) appendFileSync(output, "status=" + status + "\n");
  console.log(
    status === "passed"
      ? "Published Mac native measurements: PASS"
      : "::notice::Published Mac native measurements: NOT YET DUE (" + pending.join(", ") + ")",
  );
}

if (isMainModule(import.meta.url)) {
  const query = (args) => execFileSync("/usr/bin/gh", args, { encoding: "utf8" });
  const repo = process.env.GITHUB_REPOSITORY;
  if (process.argv[2] === "--registry") {
    const { AUDIT_RELEASE_RUN: runId, AUDIT_RELEASE_ATTEMPT: attempt } = process.env;
    const audited = auditedRelease(repo, query, { runId, attempt });
    for (const [name, value] of Object.entries(audited)) console.log(name + "=" + String(value));
  } else {
    report(inspectPublishedControls(repo, query), process.env.GITHUB_OUTPUT);
  }
}
