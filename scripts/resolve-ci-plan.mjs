#!/usr/bin/env node
// The base checkout is the sole source of plan outputs. Empty means ordinary CI.
import { appendFileSync } from "node:fs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { jobGroups, planFor } from "./lib/ci-test-concept.mjs";
import { releasePlan } from "./resolve-ci-version-cut.mjs";

export function excluded(kind) {
  const values = [];
  for (const [key, group] of Object.entries(jobGroups)) {
    if (!key.startsWith("ci/")) continue;
    const legs = typeof group === "string" ? [""] : Object.keys(group);
    if (legs.length && legs.every((leg) => planFor(kind, key, leg) === "out")) values.push(key.slice(3));
  }
  return `,${values.join(",")},`;
}

export async function planOutputs(env, cwd, classify = releasePlan) {
  const result = await classify(env, cwd);
  const scope = result.cut ? "Version cut" : "";
  const omissions = scope ? excluded(scope) : "";
  return {
    message: JSON.stringify(result.reason),
    fields: {
      "ci-plan": scope,
      "ci-out": omissions,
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
