#!/usr/bin/env node
// Writes docs/qa/workflow-node-lanes.generated.json from the workflows (scripts/lib/
// workflow-node-lanes.mjs explains why). Part of `npm run fix:generated`; `--check` fails on drift.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

import { startedDirectly } from "./lib/started-directly.mjs";
import { WORKFLOW_NODE_LANES_PATH, workflowNodeLanes } from "./lib/workflow-node-lanes.mjs";

export async function renderWorkflowNodeLanes(repoRoot) {
  const target = join(repoRoot, WORKFLOW_NODE_LANES_PATH);
  const options = (await resolveConfig(target)) ?? {};
  return format(JSON.stringify(workflowNodeLanes(repoRoot)), { ...options, filepath: target });
}

function readRecorded(target) {
  try {
    return readFileSync(target, "utf8");
  } catch (cause) {
    if (cause?.code === "ENOENT") return "";
    throw cause;
  }
}

/** `--check` fails while the committed inventory differs from the live workflows; otherwise writes it. */
export async function main(options = {}) {
  const { argv, repoRoot, log, error } = {
    argv: process.argv.slice(2),
    repoRoot: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    log: console.log,
    error: console.error,
    ...options,
  };
  const target = join(repoRoot, WORKFLOW_NODE_LANES_PATH);
  const rendered = await renderWorkflowNodeLanes(repoRoot);
  if (!argv.includes("--check")) {
    writeFileSync(target, rendered, "utf8");
    log(`workflow-node-lanes: wrote ${WORKFLOW_NODE_LANES_PATH}`);
    return 0;
  }
  if (readRecorded(target) !== rendered) {
    error(
      `workflow-node-lanes: FAIL — ${WORKFLOW_NODE_LANES_PATH} is stale; run npm run fix:generated`,
    );
    return 1;
  }
  log("workflow-node-lanes: PASS");
  return 0;
}

if (startedDirectly(import.meta)) process.exitCode = await main();
