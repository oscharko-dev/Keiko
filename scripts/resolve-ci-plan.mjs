#!/usr/bin/env node
// The base checkout is the sole source of plan outputs. Empty means ordinary CI.
import { appendFileSync } from "node:fs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  jobGroups,
  planFor,
  reviewedCorrection,
  changeKind,
  forcedMatrix,
  isolatedPlan,
} from "./lib/ci-test-concept.mjs";
import { versionReceipt } from "./lib/ci-version-receipt.mjs";
import { measuredPaths, releasePlan } from "./resolve-ci-version-cut.mjs";

export function omissions(kind, workflow = "ci") {
  const values = [];
  for (const [key, group] of Object.entries(jobGroups)) {
    if (!key.startsWith(`${workflow}/`)) continue;
    const legs = typeof group === "string" ? [""] : Object.keys(group);
    if (legs.length && legs.every((leg) => planFor(kind, key, leg) === "out"))
      values.push(key.slice(workflow.length + 1));
  }
  return `,${values.join(",")},`;
}

function installationMatrix(scope) {
  const name = "ci/cross-platform-smoke";
  const excluded = [];
  const hosts = new Set();
  for (const target of Object.keys(jobGroups[name])) {
    const [platform, channel, ...step] = target.split("-");
    const os = `${platform}-${channel}`;
    if (planFor(scope, name, target) === "out") excluded.push({ os, leg: step.join("-") });
    else hosts.add(os);
  }
  return {
    hosts: JSON.stringify([...hosts]),
    exclude: JSON.stringify({ "cross-platform-smoke": excluded }),
  };
}

// Keep independent forks and baseline changes on the complete admission path.
export function sourcePlan(paths) {
  const kind = changeKind(paths);
  const product = !isolatedPlan(kind);
  return { kind, product };
}

function ordinary(reason) {
  return { cut: false, reason, row: "" };
}

function canMeasure(env) {
  return (
    env.GITHUB_EVENT_NAME === "pull_request" &&
    env.GITHUB_BASE_REF === "dev" &&
    env.KEIKO_HEAD_REPOSITORY === env.GITHUB_REPOSITORY &&
    Boolean(env.GITHUB_REPOSITORY) &&
    !forcedMatrix(env.KEIKO_CI_FULL_TESTS)
  );
}

async function classifyPaths(paths, env, cwd, release, receipt) {
  if (!paths.length) return ordinary("no changed files");
  const { kind, product } = sourcePlan(paths);
  if (reviewedCorrection(paths)) return { ...ordinary(paths[0]), canCorrect: true };
  if (kind === "Full")
    return ordinary(paths.find((path) => changeKind([path]) === "Full") ?? paths[0]);
  if (!product) return { cut: false, row: kind, reason: paths[0] };
  if (paths.includes("package.json")) {
    if (env.KEIKO_PLAN_WORKFLOW) return receipt(env, cwd);
    return release(env, cwd);
  }
  return {
    ...ordinary(paths.find((path) => sourcePlan([path]).product) ?? paths[0]),
    canCorrect: true,
  };
}

export async function measuredPlan(
  env,
  cwd,
  changed = measuredPaths,
  release = releasePlan,
  receipt = versionReceipt,
) {
  if (!canMeasure(env)) return ordinary("event or override");
  try {
    const paths = changed(env, cwd);
    return await classifyPaths(paths, env, cwd, release, receipt);
  } catch (error) {
    return ordinary(error.message);
  }
}

export async function planOutputs(env, cwd, classify = measuredPlan) {
  const result = await classify(env, cwd);
  const scope = result.cut ? "Version cut" : result.row || "";
  const omitted = scope ? omissions(scope, env.KEIKO_PLAN_WORKFLOW) : "";
  const windows = scope === "Version cut" ? installationMatrix(scope) : {};
  return {
    message: JSON.stringify(result.reason),
    fields: {
      "ci-plan": scope,
      "allow-correction": String(!scope && result.canCorrect === true),
      "plan-os": windows.hosts ?? "",
      "plan-exclude": windows.exclude ?? "",
      "ci-out": omitted,
      "runtime-changed": String(result.runtimeChanged === true),
    },
  };
}

export async function publishPlan(env, cwd, classify) {
  const { fields, message } = await planOutputs(env, cwd, classify);
  const lines = Object.entries(fields).map(([field, value]) => `${field}=${value}`);
  appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  console.log(`CI plan: ${fields["ci-plan"] || "ordinary"} (${message})`);
}

if (isMainModule(import.meta.url)) await publishPlan(process.env, process.cwd());
