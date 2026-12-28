#!/usr/bin/env node
import { URL } from "node:url";
import { readFileSync } from "node:fs";
// An unassigned Intel job cannot report its own absence. The alignment schedule
// observes both jobs independently and only counts actual successful executions.
import { execFileSync, spawnSync } from "node:child_process";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const processors = ["macos-arm64", "macos-x64"];
const hour = 3600000;
const begun = (run) => Date.parse(run.created_at);
const matches = (item, event) => item.event === event && Number.isSafeInteger(item.id);

export function requiredMeasurements({ nights, releases, after, now }) {
  const nightly = nights.filter((run) => matches(run, "schedule") && begun(run) >= now - 36 * hour);
  const recent = nightly.sort((a, b) => begun(b) - begun(a));
  const settled = recent.find((run) => run.status === "completed" || now - begun(run) > hour);
  if (!settled) throw new Error("missing completed nightly Mac control");
  const required = [settled];
  for (const entry of releases) {
    if (
      !matches(entry, "workflow_dispatch") ||
      !/^v\d+\.\d+\.\d+$/u.test(entry.head_branch) ||
      (entry.conclusion !== "success" && entry.registryPublished !== true) ||
      now - Date.parse(entry.updated_at) < hour
    )
      continue;
    const run = after.find(
      (candidate) =>
        matches(candidate, "workflow_run") &&
        candidate.display_title ===
          "Native npm audit of release run " +
            String(entry.id) +
            " attempt " +
            String(entry.run_attempt),
    );
    if (!run) throw new Error("missing post-publication Mac control for " + entry.head_branch);
    required.push(run);
  }
  return required;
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

function servedVersion(run) {
  const name = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).name;
  const spec = name + "@" + run.head_branch.slice(1);
  const npm = hostNpmInvocation(resolveHostExecutable("npm"));
  const result = spawnSync(
    npm.command,
    [
      ...npm.args,
      "view",
      spec,
      "version",
      "--json",
      "--prefer-online",
      "--registry=https://registry.npmjs.org/",
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    if (String(result.stderr).includes("E404")) return false;
    throw new Error("could not check a partially published registry version");
  }
  return JSON.parse(result.stdout) === run.head_branch.slice(1);
}

function admissionAfterFailure(base, run, gh) {
  if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt))
    throw new Error("invalid release run");
  const api =
    base + "runs/" + String(run.id) + "/attempts/" + String(run.run_attempt) + "/jobs?per_page=10";
  return registryStepSucceeded(JSON.parse(gh(["api", api])), run, servedVersion);
}

function publishedAttempt(base, run, gh) {
  if (run.conclusion === "success") return true;
  return (
    run.event === "workflow_dispatch" &&
    run.status === "completed" &&
    /^v\d+\.\d+\.\d+$/u.test(run.head_branch) &&
    admissionAfterFailure(base, run, gh)
  );
}

export function inspectPublishedControls(repo, gh, now = Date.now()) {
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
        now - Date.parse(entry.updated_at) <= 48 * hour && publishedAttempt(base, entry, gh),
    )
    .map((entry) => ({ ...entry, registryPublished: true }));
  const after = publicRuns(
    gh,
    workflow + "workflow_run&created=>=" + new Date(now - 48 * hour).toISOString(),
  );
  for (const run of requiredMeasurements({ nights, releases: publications, after, now })) {
    const path = base + "runs/" + String(run.id) + "/jobs?filter=latest";
    requireHardwareJobs(inventory(gh, path, "jobs", "incomplete Mac hardware job inventory"));
  }
}

if (isMainModule(import.meta.url)) {
  const query = (args) => execFileSync("/usr/bin/gh", args, { encoding: "utf8" });
  const repo = process.env.GITHUB_REPOSITORY;
  if (process.argv[2] === "--registry") {
    const run = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).workflow_run;
    console.log("admitted=" + String(publishedAttempt("repos/" + repo + "/actions/", run, query)));
  } else {
    inspectPublishedControls(repo, query);
    console.log("Published Mac native measurements: PASS");
  }
}
