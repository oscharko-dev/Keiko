// Run on one idle desktop at a time with vitest bench --run codingHistoryTransfer.bench.ts.
// This exercises the paired JSON handlers including body admission, redaction and disk-backed SQLite.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { UiHandlerDeps } from "../deps.js";
import type { RouteContext } from "../routes.js";
import { createNodeUiStore, type UiStore } from "../store/index.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { CodingRuntimeHistory } from "../coding-runtime/codingRuntimeHistory.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";

import { afterAll, bench, expect } from "vitest";
import {
  CODING_TASK_IMPORT_MAX_BYTES,
  CODING_TASK_IMPORT_MAX_MESSAGES,
  CODING_TASK_EXPORT_MAX_BYTES,
  CODING_TASK_EXPORT_SCHEMA,
  CODING_TASK_EXPORT_SCHEMA_VERSION,
  type CodingTaskImportResponse,
  type CodingTaskExportResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { importCodingHistory, exportCodingHistory } from "../coding-runtime/codingHistoryRoutes.js";

function context(cookie: string, url: URL, body: string, taskId: string): RouteContext {
  const stream = new PassThrough();
  const req = stream as unknown as RouteContext["req"];
  req.headers = { cookie };
  queueMicrotask(() => stream.end(body));
  return {
    req,
    res: new PassThrough() as unknown as RouteContext["res"],
    params: { id: taskId },
    url,
    correlationId: "history-route-test",
  };
}

function fixture(
  root: string,
  store: UiStore,
): { readonly deps: UiHandlerDeps; readonly cookie: string } {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("Pairing failed");
  const cookie = `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`;

  store.createProject(root);
  const workspace = {
    instance: {
      repositoryRoot: root,
      workspaceId: "ws-import",
      taskId: "task-import",
      taskBranch: "feature/imported",
    },
  };
  const deps = {
    codingAppSessionChannel: channel,
    codingHistory: new CodingRuntimeHistory(store, () => "operator", undefined),
    workspaceLifecycle: { getActive: () => workspace },
    env: {},
  } as unknown as UiHandlerDeps;
  return { deps, cookie };
}

function transcript(count: number, ceiling: number): string {
  const document = {
    schema: CODING_TASK_EXPORT_SCHEMA,
    schemaVersion: CODING_TASK_EXPORT_SCHEMA_VERSION,
    task: { title: "Synthetic dense transcript" },
    messages: Array.from({ length: count }, (_, index) => ({
      role: "user",
      index: index + 1,
      text: "Sample document",
    })),
  };
  const padding = Math.floor((ceiling - Buffer.byteLength(JSON.stringify(document))) / count);
  const suffix = " abcde".repeat(Math.ceil(padding / 6)).slice(0, padding);
  for (const message of document.messages) message.text += suffix;
  return JSON.stringify(document);
}

const root = mkdtempSync(join(tmpdir(), "history-transfer-"));
const store = createNodeUiStore(join(root, "store.sqlite"));
afterAll(() => {
  try {
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const { deps, cookie } = fixture(root, store);
const body = transcript(CODING_TASK_IMPORT_MAX_MESSAGES, CODING_TASK_IMPORT_MAX_BYTES);
assert.ok(Buffer.byteLength(body) > CODING_TASK_IMPORT_MAX_BYTES * 0.99, "body too small");
assert.ok(Buffer.byteLength(body) <= CODING_TASK_IMPORT_MAX_BYTES, "body too large");
const url = new URL("http://localhost/api/coding-workbench/history/import");
async function importTask(body: string, count: number): Promise<string> {
  const result = await importCodingHistory(context(cookie, url, body, ""), deps);
  expect(result.status).toBe(201);
  const imported = result.body as CodingTaskImportResponse;
  expect(imported.messageCount).toBe(count);
  return imported.task.id;
}

const samples = { iterations: 3, time: 1, warmupIterations: 1, warmupTime: 0, throws: true };

bench(
  `import ${String(Buffer.byteLength(body))} bytes at the message ceiling`,
  async () => {
    await importTask(body, CODING_TASK_IMPORT_MAX_MESSAGES);
  },
  samples,
);

// Short rows reserve more JSON formatting overhead per byte. Longer rows exercise the actual output limit.
let exportUrl: URL;
let taskId: string;
bench(
  "export JSON near the byte ceiling",
  () => {
    const result = exportCodingHistory(context(cookie, exportUrl, "", taskId), deps);
    expect(result.status).toBe(200);
    const response = result.body as CodingTaskExportResponse;
    expect(response.byteCount).toBeGreaterThan(CODING_TASK_EXPORT_MAX_BYTES * 0.95);
    expect(response.byteCount).toBeLessThanOrEqual(CODING_TASK_EXPORT_MAX_BYTES);
  },
  {
    ...samples,
    setup: async () => {
      const count = 1_024;
      taskId = await importTask(transcript(count, CODING_TASK_EXPORT_MAX_BYTES), count);
      exportUrl = new URL(
        `${url.origin}/api/coding-workbench/history/${taskId}/export?format=json`,
      );
    },
  },
);
