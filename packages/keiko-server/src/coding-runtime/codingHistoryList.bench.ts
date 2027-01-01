// Run with vitest bench --run codingHistoryList.bench.ts. Setup is outside the measurement.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, bench, expect } from "vitest";
import { createInMemoryUiStore } from "../store/index.js";
import { CodingRuntimeHistory } from "./codingRuntimeHistory.js";

const count = 2_000;
const operator = "history-benchmark";
const store = createInMemoryUiStore();
const history = new CodingRuntimeHistory(store, () => operator, undefined);
const root = mkdtempSync(join(tmpdir(), "history-list-"));

beforeAll(() => {
  const tasks = store.codingHistory;
  if (tasks === undefined) throw new Error("Missing history store");
  store.createProject(root);
  const operatorDigest = createHash("sha256").update(operator).digest("hex");
  for (let index = 0; index < count; index += 1) {
    tasks.create({
      projectPath: root,
      title: `Investigate parser case ${String(index)}`,
      modelId: "coding",
      workspaceId: `workspace-${String(index)}`,
      taskId: `task-${String(index)}`,
      branch: `feature/parser-${String(index)}`,
      operatorDigest,
    });
  }
  expect(history.list("history-probe")).toHaveLength(count);
});

afterAll(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

bench(
  "hydrate and serialize 2,000 tasks for one operator",
  () => {
    JSON.stringify({ tasks: history.list("history-measurement") });
  },
  { iterations: 5, time: 500, warmupIterations: 1 },
);
