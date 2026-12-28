#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { parse } from "yaml";
import { changeKind, isolatedPlan, uiTest } from "./lib/ci-test-concept.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { changedEntries } from "./select-ci-tests.mjs";

const TOOL = "node_modules/vitest/vitest.mjs";
// The closeout gate drives the native search runtime, which npm does not install.
const needsKnowledgeCloseout = (path) =>
  path.startsWith("docs/qa/knowledge-m2-") && path.endsWith(".md");

function scriptChecks(kind, base) {
  const commands = [];
  if (kind === "Workflow files")
    commands.push(["npm", ["run", "check:release-required-workflows"]]);
  if (kind === "Check scripts" || kind === "Workflow files") {
    commands.push(
      ["npm", ["run", "test:coverage:scripts:merge"]],
      ["npm", ["run", "check:coverage:new-code", "--", `--base=${base}`]],
    );
  }
  return commands;
}

function testChecks(files) {
  const tests = files.filter((path) => path.includes(".test."));
  const root = tests.filter((path) => !uiTest(path));
  const ui = tests.filter(uiTest).map((path) => path.slice("packages/keiko-ui/".length));
  const calls = [];
  if (root.length) calls.push(["node", [TOOL, "run", ...root]]);
  if (ui.length) calls.push(["node", ["../../" + TOOL, "run", ...ui], "packages/keiko-ui"]);
  return calls;
}

function documentationChecks(paths) {
  const docs = paths.filter((path) => path.endsWith(".md"));
  const commands = [];
  if (docs.length) {
    commands.push(
      ["node", ["node_modules/prettier/bin/prettier.cjs", "--check", ...docs]],
      ["npm", ["run", "check:adr-index"]],
      ["npm", ["run", "check:editor-doc-links"]],
      ["node", [TOOL, "run", "scripts/__tests__/stage-publish-package.test.mjs"]],
    );
  }
  if (docs.some(needsKnowledgeCloseout))
    commands.push(["npm", ["run", "check:knowledge-m2-closeout"]]);
  return commands;
}

export function checksFor(paths, kind, base, deleted = new Set()) {
  if (!isolatedPlan(kind) || changeKind(paths) !== kind)
    throw new Error("plan does not cover this diff");
  const checks = [];
  const active = paths.filter((path) => !deleted.has(path));
  const files = active.filter((path) => /\.(?:mjs|ts|tsx)$/u.test(path));
  const sharded = kind === "Check scripts" || kind === "Workflow files";
  if (kind !== "Documents only" || active.some(needsKnowledgeCloseout))
    checks.push(["npm", ["run", "provision:usearch"]]);
  checks.push(["npm", ["run", "build"]]);
  if (files.length)
    checks.push([
      "node",
      ["node_modules/eslint/bin/eslint.js", "--max-warnings=0", "--", ...files],
    ]);
  checks.push(
    ["npm", ["run", "check:sonar-rules", "--", "--scope=changed"]],
    ...scriptChecks(kind, base),
    ["npm", ["run", "verify:generated"]],
    ...documentationChecks(active).filter(([, args]) => !sharded || !args.includes(TOOL)),
    ...testChecks(files.filter((path) => !sharded || !path.startsWith("scripts/"))),
  );
  return checks;
}

function readCandidate(cwd, base, candidate) {
  const sha = /^[a-f0-9]{40}$/u;
  if (!sha.test(base) || !sha.test(candidate)) throw new Error("invalid candidate");
  const entries = changedEntries(cwd, base, candidate);
  const updated = entries.filter(({ status }) => status !== "D");
  for (const { path } of updated) {
    if (path.endsWith(".yml") && !parse(readFileSync(join(cwd, path), "utf8"))?.jobs)
      throw new Error(path);
  }
  return entries;
}

export function runScope(env, cwd, run = execFileSync) {
  const entries = readCandidate(cwd, env.BASE_REV, env.MERGE_REV);
  const paths = entries.map(({ path }) => path);
  const deleted = new Set(entries.filter(({ status }) => status === "D").map(({ path }) => path));
  for (const [command, args, workspace] of checksFor(paths, env.PLAN, env.BASE_REV, deleted)) {
    run(resolveHostExecutable(command), args, {
      cwd: workspace ? resolve(cwd, workspace) : cwd,
      stdio: "inherit",
    });
  }
}

if (isMainModule(import.meta.url)) runScope(process.env, process.cwd());
