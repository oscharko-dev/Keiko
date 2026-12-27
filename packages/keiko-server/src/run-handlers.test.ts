import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// Integration tests for the run-engine BFF routes (ADR-0011 D5 routes 5–9). They bind a real
// ephemeral 127.0.0.1 socket and drive the full HTTP/SSE flow with an INJECTED fake ModelPort
// (deterministic, offline — no network, no gateway). A real temp workspace (copy of the unit-test
// fixture) lets the dry-run workflow produce a genuine proposedDiff. Assertions cover dry-run
// default, SSE replay+ready+live framing+terminal close, cancel, GET projection, the apply gate
// (409 when not appliable), and that NO secret-shaped string appears in ANY response body.

import { EventEmitter } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_HOST } from "./server.js";
import { buildCspHeader } from "./csp.js";
import {
  buildRedactor,
  createRunRegistry,
  handleApplyRun,
  handleGetRun,
  QueueEventSink,
  type UiHandlerDeps,
} from "./index.js";
import { createInMemoryUiStore } from "./store/index.js";
import { handleAllRunEvents, handleRunEvents } from "./run-handlers.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import {
  createInMemoryEvidenceStore,
  listEvidence,
  loadEvidence,
  persistConnectedContextEvidence,
  type EvidenceStore,
} from "@oscharko-dev/keiko-evidence";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { CancelledError } from "@oscharko-dev/keiko-model-gateway";
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import type { ConnectedContextPack, WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { CONNECTED_CONTEXT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/connected-context";
import { EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import {
  deriveManagedWorktreePath,
  deriveRepositoryId,
  deriveTaskBranchName,
  deriveWorkspaceId,
} from "./task-workspace/naming.js";
import { assertManagedRootOwned } from "./task-workspace/managed-root.js";
import { inspectManagedGitdirIdentity } from "./task-workspace/gitdir-identity.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";
import type { AppSession } from "./coding-app-session/sessionRegistry.js";
import type { CodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import {
  contentFreeCodingAppSessionAnswerResponse,
  contentFreeCodingAppSessionChannelSnapshot,
  contentFreeCodingAppSessionSentPictureResponse,
  contentFreeCodingAppSessionToolDetailResponse,
} from "./coding-app-session/channelContract.js";
import { editorAgentAuthorityRegistry } from "./editor/agentAuthorityRegistry.js";
import { reserveAgentRunBudget } from "./agent-run-governance.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "..", "..", "..", "tests", "fixtures", "unit-tests", "target-project");

// A secret-shaped value the redactor must scrub from every response body.
const SECRET = ["sk-", "abcdefghijklmnop0123456789"].join("");

const TEST_DIFF =
  "--- /dev/null\n+++ b/tests/add.test.ts\n@@ -0,0 +1,6 @@\n" +
  "+import { describe, expect, it } from 'vitest';\n" +
  "+import { add } from '../src/add';\n" +
  `+// token ${SECRET}\n` +
  "+describe('add', () => {\n" +
  "+  it('adds', () => expect(add(1, 2)).toBe(3));\n" +
  "+});\n";

const POST_JSON_HEADERS = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" } as const;

function fakeModel(content: string): ModelPort {
  const response: NormalizedResponse = {
    modelId: "m",
    content,
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: { requestId: "r", promptTokens: 1, completionTokens: 1, latencyMs: 1, costClass: "low" },
  };
  return { call: (): Promise<NormalizedResponse> => Promise.resolve(response) };
}

function emptyConnectedContextPack(emittedAtMs: number): ConnectedContextPack {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: `ordinary-chat-pack-${String(emittedAtMs)}`,
    scope: {
      schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
      scopeId: "ordinary-chat-scope",
      workspaceRoot: workspace,
      kind: "directory",
      relativePaths: [],
      conversationId: "ordinary-chat",
      connectedAtMs: emittedAtMs,
    },
    query: {
      kind: "natural-language",
      text: "ordinary chat turn",
      caseSensitive: false,
      maxResults: 1,
      emittedAtMs,
    },
    budget: {
      searchCallsMax: 1,
      filesReadMax: 1,
      excerptBytesMax: 1,
      modelInputTokensMax: 1,
      modelOutputTokensMax: 1,
      elapsedMsMax: 1,
      rerankCallsMax: 0,
    },
    usage: {
      searchCalls: 0,
      filesRead: 0,
      excerptBytes: 0,
      modelInputTokens: 0,
      modelOutputTokens: 0,
      elapsedMs: 0,
      rerankCalls: 0,
    },
    files: [],
    omitted: [],
    uncertainty: [],
    emittedAtMs,
    ledgerRef: undefined,
  };
}

let server: Server;
let port: number;
let staticRoot: string;
let workspace: string;
let registry: ReturnType<typeof createRunRegistry>;
let evidenceStore: EvidenceStore;

interface HandlerDepsOptions {
  readonly registerWorkspace?: boolean;
  readonly modelPortFactory?: () => ModelPort | undefined;
  readonly managedTaskWorkspaceRoot?: string | undefined;
  readonly managedWorkspaceInstance?: WorkspaceInstance | undefined;
  readonly appSessionPaired?: boolean | undefined;
  readonly maxActiveRuns?: number | undefined;
  readonly store?: ReturnType<typeof createInMemoryUiStore> | undefined;
}

const TEST_APP_SESSION: AppSession = {
  sessionId: "sess_0123456789abcdef01234567",
  principalLabel: "local-user",
  issuedAtMs: 1,
  lastSeenAtMs: 1,
  rotationCount: 0,
};

function testAppSessionChannel(paired: boolean): CodingAppSessionChannel {
  return {
    pair: () => ({ paired: false, reason: "authority-unavailable" }),
    ensureLocalSession: () =>
      paired ? { status: "active", maxAgeSeconds: 3600 } : { status: "unavailable" },
    snapshot: () => contentFreeCodingAppSessionChannelSnapshot(),
    answerPage: () => contentFreeCodingAppSessionAnswerResponse(),
    toolDetail: () => contentFreeCodingAppSessionToolDetailResponse(),
    sentPicture: () => contentFreeCodingAppSessionSentPictureResponse(),
    rotate: () => ({ rotated: false }),
    signOut: () => false,
    sessionCount: () => (paired ? 1 : 0),
    verifySession: () => (paired ? TEST_APP_SESSION : undefined),
    beginOperation: () => (paired ? (): void => undefined : undefined),
    subscribe: () => ({
      snapshot: contentFreeCodingAppSessionChannelSnapshot(),
      live: false,
      stop: () => undefined,
      detach: () => undefined,
      reportBackpressure: () => undefined,
    }),
  };
}

function handlerDeps(model: ModelPort, options: HandlerDepsOptions = {}): UiHandlerDeps {
  const store = options.store ?? createInMemoryUiStore();
  if (options.registerWorkspace !== false) {
    store.createProject(workspace);
  }
  return {
    config: undefined,
    configPresent: false,
    evidenceStore,
    env: { KEY: SECRET },
    redactor: buildRedactor({ KEY: SECRET }),
    registry,
    modelPortFactory: options.modelPortFactory ?? ((): ModelPort => model),
    codingAppSessionChannel: testAppSessionChannel(options.appSessionPaired !== false),
    store,
    ...(options.managedTaskWorkspaceRoot === undefined
      ? {}
      : { managedTaskWorkspaceRoot: options.managedTaskWorkspaceRoot }),
    ...(options.managedWorkspaceInstance === undefined
      ? {}
      : {
          workspaceProvisioning: {
            getInstance: (id: string): WorkspaceInstance | undefined =>
              id === options.managedWorkspaceInstance?.workspaceId
                ? options.managedWorkspaceInstance
                : undefined,
            provision: () => Promise.reject(new Error("not used")),
            activate: () => Promise.reject(new Error("not used")),
          },
        }),
  };
}

async function start(model: ModelPort, options: HandlerDepsOptions = {}): Promise<void> {
  staticRoot = mkdtempSync(join(tmpdir(), "keiko-ui-runs-"));
  registry = createRunRegistry(
    options.maxActiveRuns === undefined ? {} : { maxActiveRuns: options.maxActiveRuns },
  );
  evidenceStore = createInMemoryEvidenceStore();
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: handlerDeps(model, options),
  });
  server = started.server;
  port = started.port;
}

function base(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

interface CreateResponse {
  readonly runId: string;
  readonly fingerprint: string;
}

async function createRun(apply = false): Promise<{ status: number; body: CreateResponse }> {
  const res = await fetch(`${base()}/api/runs`, {
    method: "POST",
    headers: POST_JSON_HEADERS,
    body: JSON.stringify({
      workflowId: "unit-test-generation",
      input: { workspaceRoot: workspace, target: { kind: "file", filePath: "src/add.ts" } },
      modelId: "test-model",
      apply,
    }),
  });
  return { status: res.status, body: (await res.json()) as CreateResponse };
}

// The engine closes the existing sink after registry completion. Verify runs real npm commands,
// so a one-second polling budget raced subprocess startup under coverage. Keep Vitest's existing
// test deadline and observe actual completion instead of imposing a second, shorter deadline.
async function awaitTerminal(runId: string): Promise<void> {
  const record = registry.get(runId);
  if (record === undefined) throw new Error("run was not registered");
  if (record.status !== "running") return;
  await new Promise<void>((resolve) => {
    record.sink.attach({ write: () => true, close: resolve }, 0);
  });
  expect(registry.get(runId)?.status).not.toBe("running");
}

async function awaitAcceptedRunTerminal(response: Response): Promise<void> {
  const created = (await response.json()) as CreateResponse;
  await awaitTerminal(created.runId);
  expect(registry.get(created.runId)?.status).not.toBe("running");
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "keiko-ui-ws-"));
  cpSync(FIXTURE, workspace, { recursive: true });
});

afterEach(async () => {
  await new Promise<void>((res) =>
    server.close(() => {
      res();
    }),
  );
  rmSync(staticRoot, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe("POST /api/runs", () => {
  it("starts a dry-run by default and returns 202 with runId + fingerprint", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const created = await createRun();
    expect(created.status).toBe(202);
    expect(created.body.runId).toBeTruthy();
    expect(created.body.fingerprint).toBeTruthy();
  });

  it("fails closed without a launcher-paired app session", async () => {
    await start(fakeModel("unused"), { appSessionPaired: false });
    const created = await createRun();
    expect(created.status).toBe(401);
    expect(created.body).toMatchObject({
      error: { code: "BROWSER_SESSION_REQUIRED" },
    });
  });

  it("revokes the minted Authority Envelope when synchronous run admission fails", async () => {
    const revoke = vi.spyOn(editorAgentAuthorityRegistry, "revoke");
    await start(fakeModel("unused"), { maxActiveRuns: 0 });
    const created = await createRun();
    expect(created.status).toBe(429);
    expect(revoke).toHaveBeenCalledTimes(1);
    revoke.mockRestore();
  });

  it("rejects a missing model with 400 NO_MODEL", async () => {
    await start(fakeModel("noop"));
    await closeUiTestServer(server);
    const started = await startUiTestServer({
      staticRoot,
      csp: buildCspHeader([]),
      handlerDeps: { ...handlerDeps(fakeModel("noop")), modelPortFactory: () => undefined },
    });
    server = started.server;
    port = started.port;
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "explain-plan",
        input: { filePath: "x", workspaceRoot: workspace },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "NO_MODEL" },
    });
  });

  it("rejects a body with neither workflowId nor taskType (400)", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ input: {}, modelId: "m" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/runs carries an explicitly selected private skill (#4025 AC1)", () => {
  const MARKER = "SYNTHETIC_UNIT_TEST_SKILL_RECEIPT";
  const SKILL_BODY = `# Test method\nName the generated tests after ${MARKER}.\n`;
  const DIFF_ANSWER = ["```diff", TEST_DIFF.trimEnd(), "```"].join("\n");

  afterEach(resetServerLogger);

  function skillStore(): {
    readonly store: ReturnType<typeof createInMemoryUiStore>;
    readonly skill: { readonly id: string; readonly revision: number; readonly digest: string };
  } {
    const store = createInMemoryUiStore();
    const imported = store.markdownSkills.import({
      fileName: "method.md",
      contentBase64: Buffer.from(SKILL_BODY).toString("base64"),
    });
    return {
      store,
      skill: { id: imported.id, revision: imported.revision, digest: imported.digest },
    };
  }

  /** A model that answers each call in turn and records what reached it. */
  function scriptedModel(
    answers: readonly string[],
    onCall: (index: number) => void = () => undefined,
  ): { readonly model: ModelPort; readonly sent: string[] } {
    const sent: string[] = [];
    const model: ModelPort = {
      call: (request, signal): ReturnType<ModelPort["call"]> => {
        onCall(sent.length);
        sent.push(JSON.stringify(request.messages));
        return fakeModel(answers[sent.length - 1] ?? DIFF_ANSWER).call(request, signal);
      },
    };
    return { model, sent };
  }

  async function launch(skill?: object, taskType?: string): Promise<Response> {
    return fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        ...(taskType === undefined
          ? {
              workflowId: "unit-test-generation",
              input: { workspaceRoot: workspace, target: { kind: "file", filePath: "src/add.ts" } },
            }
          : { taskType, input: { filePath: "src/add.ts", workspaceRoot: workspace } }),
        modelId: "test-model",
        ...(skill === undefined ? {} : { skill }),
      }),
    });
  }

  const markers = (sent: readonly string[]): number[] =>
    sent.map((messages) => messages.split(MARKER).length - 1);

  it("sends the selected skill once in every model call, a repair after a rejected patch included", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { store, skill } = skillStore();
    const { model, sent } = scriptedModel(["no patch in this answer", DIFF_ANSWER]);
    await start(model, { store });

    const res = await launch(skill);
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as CreateResponse;
    await awaitTerminal(runId);

    expect(markers(sent)).toEqual([1, 1]);
    expect(registry.get(runId)?.appliable?.markdownSkill).toEqual(skill);
    expect(JSON.stringify(registry.get(runId)?.report)).not.toContain(MARKER);
    const attached = sink.events.filter((event) => event.op === "skills.workflow.attached");
    expect(attached.map((event) => event.extra?.phase)).toEqual(["attached", "attached"]);
    expect(attached[0]?.extra).toMatchObject({ runId, workflow: "unit-tests" });
    expect(JSON.stringify(sink.events)).not.toContain(MARKER);
  });

  it("sends no skill text for a run launched without a selection", async () => {
    const { store } = skillStore();
    const { model, sent } = scriptedModel([DIFF_ANSWER]);
    await start(model, { store });

    const res = await launch();
    const { runId } = (await res.json()) as CreateResponse;
    await awaitTerminal(runId);

    expect(markers(sent)).toEqual([0]);
    expect(sent[0]).not.toContain("Selected skill instructions");
  });

  it("refuses the launch when the selected skill is already gone, before any model call", async () => {
    const { store, skill } = skillStore();
    store.markdownSkills.delete(skill.id, skill.revision);
    const { model, sent } = scriptedModel([DIFF_ANSWER]);
    await start(model, { store });

    const res = await launch(skill);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "SKILL_SELECTION_CHANGED" } });
    expect(sent).toHaveLength(0);
  });

  it("fails the run, unapplied, when the skill is deleted after its first model call", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { store, skill } = skillStore();
    const { model, sent } = scriptedModel(["no patch in this answer", DIFF_ANSWER], (index) => {
      if (index === 0) store.markdownSkills.delete(skill.id, skill.revision);
    });
    await start(model, { store });

    const res = await launch(skill);
    const { runId } = (await res.json()) as CreateResponse;
    await awaitTerminal(runId);

    expect(sent).toHaveLength(1);
    const record = registry.get(runId);
    expect(record?.status).toBe("failed");
    expect(record?.appliable).toBeUndefined();
    expect(JSON.stringify(record?.report)).toContain("no longer available");
    expect(
      sink.events.find(
        (event) => event.op === "skills.workflow.attached" && event.extra?.phase === "refused",
      )?.extra,
    ).toMatchObject({ runId, reason: "skill-unavailable" });
  });

  it.each([
    [
      "a run kind that builds no prompt of its own",
      { id: "x", revision: 1, digest: "a".repeat(64) },
      "explain-plan",
    ],
    ["a malformed selection", { id: "x", revision: 0, digest: "a".repeat(64) }, undefined],
    [
      "a selection with an extra field",
      { id: "x", revision: 1, digest: "a".repeat(64), body: "x" },
      undefined,
    ],
  ])("refuses %s", async (_label, skill, taskType) => {
    const { store } = skillStore();
    const { model, sent } = scriptedModel([DIFF_ANSWER]);
    await start(model, { store });

    const res = await launch(skill, taskType);

    expect(res.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("reads no private skill without the paired app session", async () => {
    const { store, skill } = skillStore();
    const { model, sent } = scriptedModel([DIFF_ANSWER]);
    await start(model, { store, appSessionPaired: false });

    const res = await launch(skill);

    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
  });
});

describe("GET /api/runs/:runId", () => {
  it("reports running then the final dry-run projection", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const res = await fetch(`${base()}/api/runs/${body.runId}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      report: {
        status: string;
        evidence: {
          runId: string;
          fingerprint: string;
          evidenceLocation: string;
          usageTotals: { requestCount: number };
          verificationStatus: string;
          knownLimitations: readonly string[];
        };
      };
    };
    expect(json.report.status).toBe("dry-run");
    expect(json.report.evidence.runId).toBe(body.runId);
    expect(json.report.evidence.fingerprint).toBe(body.fingerprint);
    expect(json.report.evidence.evidenceLocation).toBe(`${body.runId}.json`);
    expect(json.report.evidence.usageTotals.requestCount).toBe(1);
    expect(json.report.evidence.verificationStatus).toBe("not-run");
    expect(json.report.evidence.knownLimitations.length).toBeGreaterThan(0);
  });

  it("returns 404 for an unknown run", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs/nope`);
    expect(res.status).toBe(404);
  });
});

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
  timeoutMs = 2_000,
): Promise<string> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      void reader.cancel().catch(() => undefined);
      reject(new Error(`SSE marker was not received within ${String(timeoutMs)} ms: ${marker}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([consumeSseUntil(reader, marker), deadline]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function consumeSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(marker)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}

function sseReader(chunks: readonly Uint8Array[]): ReadableStreamDefaultReader<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }).getReader();
}

describe("readSseUntil", () => {
  const encoder = new TextEncoder();

  it("finds a marker split beyond five transport chunks", async () => {
    const chunks = ["ev", "en", "t", ":", " ", "rea", "dy", "\n\n"].map((value) =>
      encoder.encode(value),
    );
    await expect(readSseUntil(sseReader(chunks), "event: ready")).resolves.toContain(
      "event: ready",
    );
  });

  it("returns cleanly at EOF after empty chunks without inventing a marker", async () => {
    const chunks = [new Uint8Array(), encoder.encode("event: partial")];
    await expect(readSseUntil(sseReader(chunks), "event: ready")).resolves.toBe("event: partial");
  });

  it("preserves malformed bytes while continuing to a valid marker", async () => {
    const chunks = [Uint8Array.of(0xff), new Uint8Array(), encoder.encode("event: ready\n\n")];
    const text = await readSseUntil(sseReader(chunks), "event: ready");
    expect(text.codePointAt(0)).toBe(0xfffd);
    expect(text).toContain("event: ready");
  });

  it("cancels a stream that never yields the marker", async () => {
    let cancelled = false;
    const reader = new ReadableStream<Uint8Array>({
      pull(): Promise<void> {
        return new Promise<void>(() => {
          // Remain pending until the deadline cancels this deliberately stalled transport.
        });
      },
      cancel(): void {
        cancelled = true;
      },
    }).getReader();
    await expect(readSseUntil(reader, "event: ready", 25)).rejects.toThrow("within 25 ms");
    expect(cancelled).toBe(true);
  });
});

describe("GET /api/runs/:runId/events (SSE)", () => {
  it("frames events as SSE, sends ready, and replays the buffer on connect", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const res = await fetch(`${base()}/api/runs/${body.runId}/events`);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).toContain("event: ready");
    expect(text).not.toContain("event: workflow:started");
    expect(text).toContain('"type":"workflow:started"');
    expect(text).toContain("data: ");
  });

  it("streams recent run events on the shared aggregate SSE route", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);

    const controller = new AbortController();
    const res = await fetch(`${base()}/api/runs/events`, { signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (reader === undefined) {
      throw new Error("expected an SSE reader");
    }

    const text = await readSseUntil(reader, "event: ready");
    controller.abort();
    await reader.cancel().catch(() => undefined);

    expect(text).toContain("event: ready");
    expect(text).toContain('"type":"workflow:started"');
    expect(text).toContain(`"runId":"${body.runId}"`);
  });

  // User finding #2456 — the wake-up replay burst: a reconnecting desktop passes per-run resume
  // cursors so the aggregate stream stops re-replaying every run's entire ring buffer. Driven
  // through the real HTTP server so the query string provably reaches the handler via ctx.url.
  it("skips replay for a run whose resume cursor is already past its buffer", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);

    const controller = new AbortController();
    const res = await fetch(
      `${base()}/api/runs/events?resume=${encodeURIComponent(body.runId)}:999999`,
      { signal: controller.signal },
    );
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (reader === undefined) {
      throw new Error("expected an SSE reader");
    }

    const text = await readSseUntil(reader, "event: ready");
    controller.abort();
    await reader.cancel().catch(() => undefined);

    expect(text).toContain("event: ready");
    expect(text).not.toContain('"type":"workflow:started"');
  });

  it("returns 404 for an unknown run", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs/unknown/events`);
    expect(res.status).toBe(404);
  });
});

describe("POST /api/runs/:runId/cancel", () => {
  it("is idempotent and returns ok", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    const first = await fetch(`${base()}/api/runs/${body.runId}/cancel`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    expect(first.status).toBe(200);
    expect((await first.json()) as { ok: boolean }).toEqual({ ok: true });
    await awaitTerminal(body.runId);
    const second = await fetch(`${base()}/api/runs/${body.runId}/cancel`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    expect(second.status).toBe(200);
  });

  it("returns 404 for an unknown run", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs/none/cancel`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(404);
  });
});

describe("POST /api/runs/:runId/apply (gated write path)", () => {
  it("returns 404 for an unknown run", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs/none/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 409 when the run is not in an appliable state (explain-plan)", async () => {
    await start(fakeModel("a read-only explanation, no patch"));
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "explain-plan",
        input: { filePath: "src/add.ts", workspaceRoot: workspace },
        modelId: "m",
      }),
    });
    const created = (await res.json()) as CreateResponse;
    await awaitTerminal(created.runId);
    const apply = await fetch(`${base()}/api/runs/${created.runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    expect(apply.status).toBe(409);
    expect((await apply.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "NOT_APPLIABLE" },
    });
  });
});

function vitestHostRoot(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    return dirname(dirname(dirname(require.resolve("vitest/package.json"))));
  } catch {
    return undefined;
  }
}

const hostRoot = vitestHostRoot();
const maybeApply = hostRoot === undefined ? describe.skip : describe;

maybeApply("POST /api/runs/:runId/apply — applies through the gated workflow", () => {
  it("re-invokes the workflow with apply:true and returns the apply+verify report", async () => {
    rmSync(workspace, { recursive: true, force: true });
    workspace = mkdtempSync(join(hostRoot ?? ".", ".keiko-ui-apply-"));
    cpSync(FIXTURE, workspace, { recursive: true });
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const unconfirmed = await fetch(`${base()}/api/runs/${body.runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(unconfirmed.status).toBe(403);
    expect((await unconfirmed.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    const res = await fetch(`${base()}/api/runs/${body.runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { report: { status: string } };
    expect(["completed", "dry-run"]).toContain(json.report.status);
  }, 60_000);

  it("carries the dry run's selected skill into the gated apply, the same revision (#4025 AC1)", async () => {
    rmSync(workspace, { recursive: true, force: true });
    workspace = mkdtempSync(join(hostRoot ?? ".", ".keiko-ui-apply-skill-"));
    cpSync(FIXTURE, workspace, { recursive: true });
    const marker = "SYNTHETIC_APPLY_SKILL_RECEIPT";
    const store = createInMemoryUiStore();
    const imported = store.markdownSkills.import({
      fileName: "method.md",
      contentBase64: Buffer.from(`# Apply method\n${marker}\n`).toString("base64"),
    });
    const sent: string[] = [];
    const delegate = fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n"));
    await start(
      {
        call: (request, signal): ReturnType<ModelPort["call"]> => {
          sent.push(JSON.stringify(request.messages));
          return delegate.call(request, signal);
        },
      },
      { store },
    );
    const created = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        workflowId: "unit-test-generation",
        input: { workspaceRoot: workspace, target: { kind: "file", filePath: "src/add.ts" } },
        modelId: "test-model",
        skill: { id: imported.id, revision: imported.revision, digest: imported.digest },
      }),
    });
    const { runId } = (await created.json()) as CreateResponse;
    await awaitTerminal(runId);
    const dryRunCalls = sent.length;
    store.markdownSkills.replace(imported.id, imported.revision, {
      fileName: "method.md",
      contentBase64: Buffer.from("# Apply method\nA REPLACED METHOD.\n").toString("base64"),
    });

    const res = await fetch(`${base()}/api/runs/${runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });

    expect(res.status).toBe(200);
    // The dry run carried the selected revision once per request. The apply writes the reviewed
    // patch and asks the model nothing (#4025 AC4), so no request can carry a replaced method.
    for (const messages of sent.slice(0, dryRunCalls))
      expect(messages.split(marker).length - 1).toBe(1);
    expect(sent.slice(dryRunCalls)).toEqual([]);
  }, 60_000);

  // #4025 AC4, the auditor's counterexample: preview A changes one file and the model's next answer
  // B would change two. Apply must write exactly the reviewed A, with no further model call.
  it("writes only the reviewed patch and asks the model nothing (#4025 AC4)", async () => {
    rmSync(workspace, { recursive: true, force: true });
    workspace = mkdtempSync(join(hostRoot ?? ".", ".keiko-ui-apply-reviewed-"));
    cpSync(FIXTURE, workspace, { recursive: true });
    const unreviewed =
      "--- /dev/null\n+++ b/tests/unreviewed.test.ts\n@@ -0,0 +1,1 @@\n+// not reviewed\n";
    const answers = [
      ["```diff", TEST_DIFF.trimEnd(), "```"].join("\n"),
      ["```diff", (TEST_DIFF + unreviewed).trimEnd(), "```"].join("\n"),
    ];
    let calls = 0;
    const applyLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: applyLog, level: "info" }));
    await start({
      call: (request, signal): ReturnType<ModelPort["call"]> => {
        const content = answers[Math.min(calls, answers.length - 1)] ?? "";
        calls += 1;
        return fakeModel(content).call(request, signal);
      },
    });
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const dryRunCalls = calls;

    const res = await fetch(`${base()}/api/runs/${body.runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(dryRunCalls);
    expect(existsSync(join(workspace, "tests", "add.test.ts"))).toBe(true);
    expect(existsSync(join(workspace, "tests", "unreviewed.test.ts"))).toBe(false);
    const json = (await res.json()) as {
      report: { applyReport: { addedTestFiles: readonly unknown[]; modelCallCount: number } };
    };
    expect(json.report.applyReport.addedTestFiles).toHaveLength(1);
    expect(json.report.applyReport.modelCallCount).toBe(0);
    // The settled apply is reconstructable from the Activity Log alone, without any body.
    const settled = applyLog.events.find((event) => event.op === "runs.apply.settled");
    if (settled === undefined) throw new Error("expected a runs.apply.settled line");
    const persisted = expectActivityLogProof(
      "runs.apply.settled.line",
      formatActivityLogProofLine(settled),
    );
    expect(persisted).toMatchObject({
      workflow: "unit-tests",
      outcome: "applied",
      modelCallCount: 0,
      fileCount: 1,
      completeness: "complete",
      loss: "none",
    });
    expect(JSON.stringify(persisted)).not.toContain("describe('add'");
    resetServerLogger();
  }, 60_000);

  // A reviewed patch that no longer fits the workspace is rejected, not regenerated: nothing is
  // written and the model is not asked again.
  it("refuses a reviewed patch the workspace no longer accepts, without writing (#4025 AC4)", async () => {
    rmSync(workspace, { recursive: true, force: true });
    workspace = mkdtempSync(join(hostRoot ?? ".", ".keiko-ui-apply-stale-"));
    cpSync(FIXTURE, workspace, { recursive: true });
    let calls = 0;
    const delegate = fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n"));
    await start({
      call: (request, signal): ReturnType<ModelPort["call"]> => {
        calls += 1;
        return delegate.call(request, signal);
      },
    });
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const dryRunCalls = calls;
    // The reviewed patch creates this file; it now exists with other content.
    mkdirSync(join(workspace, "tests"), { recursive: true });
    writeFileSync(join(workspace, "tests", "add.test.ts"), "// written after the review\n");

    const res = await fetch(`${base()}/api/runs/${body.runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(dryRunCalls);
    expect(readFileSync(join(workspace, "tests", "add.test.ts"), "utf8")).toBe(
      "// written after the review\n",
    );
    const json = (await res.json()) as { report: { applyReport: { status: string } } };
    expect(json.report.applyReport.status).not.toBe("completed");
  }, 60_000);

  it("denies an exhausted apply budget before any downstream model call", async () => {
    rmSync(workspace, { recursive: true, force: true });
    workspace = mkdtempSync(join(hostRoot ?? ".", ".keiko-ui-apply-budget-"));
    cpSync(FIXTURE, workspace, { recursive: true });
    let modelCalls = 0;
    const delegate = fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n"));
    const model: ModelPort = {
      call: (request, signal): ReturnType<ModelPort["call"]> => {
        modelCalls += 1;
        return delegate.call(request, signal);
      },
    };
    await start(model);
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const beforeApplyCalls = modelCalls;
    const record = registry.get(body.runId);
    if (record?.governance === undefined) throw new Error("expected governed run");
    expect(
      reserveAgentRunBudget({
        binding: record.governance,
        workspaceRoot: workspace,
        usage: {
          toolCalls: 0,
          patchBytes: EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES,
        },
        nowIso: new Date().toISOString(),
      }),
    ).toEqual({ ok: true });

    const res = await fetch(`${base()}/api/runs/${body.runId}/apply`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    const json = (await res.json()) as { error: { code: string; message: string } };

    expect(res.status).toBe(403);
    expect(json.error.code).toBe("AGENT_RUN_BUDGET_EXCEEDED");
    expect(JSON.stringify(json)).not.toContain(SECRET);
    expect(modelCalls).toBe(beforeApplyCalls);
    expect(record.appliable).toBeDefined();
  }, 60_000);
});

describe("no secret reaches any response body", () => {
  it("scrubs the secret from the SSE stream and the run report", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const report = await (await fetch(`${base()}/api/runs/${body.runId}`)).text();
    const events = await (await fetch(`${base()}/api/runs/${body.runId}/events`)).text();
    expect(report).not.toContain(SECRET);
    expect(events).not.toContain(SECRET);
  });
});

// A model that never resolves until aborted, then rejects with the gateway CancelledError the
// workflow maps to a "cancelled" report. Lets a test deterministically cancel an in-flight run.
function abortableModel(): ModelPort {
  return {
    call: (_req, signal): Promise<NormalizedResponse> =>
      new Promise<NormalizedResponse>((_res, reject) => {
        const fail = (): void => {
          reject(new CancelledError("aborted in test"));
        };
        if (signal.aborted) {
          fail();
          return;
        }
        signal.addEventListener("abort", fail, { once: true });
      }),
  };
}

describe("FIX 1 — UI runs persist a redacted evidence manifest (AC5)", () => {
  it("persists a dry-run that listEvidence/loadEvidence return, with no secret", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    await awaitEvidence(body.runId);

    const entries = listEvidence(evidenceStore);
    expect(entries.map((e) => e.runId)).toContain(body.runId);
    const entry = entries.find((e) => e.runId === body.runId);
    expect(entry?.taskType).toBe("generate-unit-tests");
    expect(entry?.outcome).toBe("completed");

    const manifest = loadEvidence(evidenceStore, body.runId);
    expect(manifest?.evidenceSchemaVersion).toBe("1");
    expect(manifest?.run.runId).toBe(body.runId);
    expect(manifest?.run.fingerprint).toBe(body.fingerprint);
    expect(manifest?.autonomy).toEqual({
      requestedMode: "governed-assist",
      effectiveMode: "governed-assist",
      deploymentCeiling: "governed-assist",
    });
    expect(JSON.stringify(manifest?.autonomy)).not.toMatch(/authorityRef|sessionId|prompt|file/iu);
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
  });

  it("keeps governed run evidence after 55 ordinary connected-context writes", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    await awaitEvidence(body.runId);

    const firstChatFinishedAt = 1_700_000_100_000;
    for (let index = 0; index < 55; index += 1) {
      const finishedAt = firstChatFinishedAt + index;
      persistConnectedContextEvidence(
        {
          runId: `ordinary-chat-${String(index).padStart(2, "0")}`,
          modelId: "test-model",
          workspaceRoot: workspace,
          chatId: "ordinary-chat",
          pack: emptyConnectedContextPack(finishedAt),
          citationCount: 0,
          elapsedMs: 0,
          startedAt: finishedAt,
          finishedAt,
        },
        { store: evidenceStore, env: {} },
      );
    }

    expect(loadEvidence(evidenceStore, body.runId)?.run.taskType).toBe("generate-unit-tests");
    expect(listEvidence(evidenceStore)).toHaveLength(51);
  });

  it("persists a cancelled run with a cancelled outcome (literal AC5)", async () => {
    await start(abortableModel());
    const { body } = await createRun();
    await fetch(`${base()}/api/runs/${body.runId}/cancel`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ confirm: true }),
    });
    await awaitTerminal(body.runId);
    await awaitEvidence(body.runId);

    const entry = listEvidence(evidenceStore).find((e) => e.runId === body.runId);
    expect(entry?.outcome).toBe("cancelled");
    const manifest = loadEvidence(evidenceStore, body.runId);
    expect(manifest?.run.outcome).toBe("cancelled");
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
  });

  it("surfaces the persisted run through the /api/evidence routes", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    await awaitEvidence(body.runId);

    const list = (await (await fetch(`${base()}/api/evidence`)).json()) as {
      entries: { runId: string }[];
    };
    expect(list.entries.map((e) => e.runId)).toContain(body.runId);
    const detail = await fetch(`${base()}/api/evidence/${body.runId}`);
    expect(detail.status).toBe(200);
    const json = (await detail.json()) as { manifest: { run: { runId: string } } };
    expect(json.manifest.run.runId).toBe(body.runId);
  });
});

// Polls the evidence store until the (best-effort, post-terminal) persist has landed.
async function awaitEvidence(runId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (loadEvidence(evidenceStore, runId) !== undefined) {
      return;
    }
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error("evidence was not persisted");
}

describe("FIX 2 — POST /api/runs is always dry-run (security M1)", () => {
  it("refuses a reviewed patch supplied by the client (#4025 AC4)", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        workflowId: "unit-test-generation",
        input: {
          workspaceRoot: workspace,
          target: { kind: "file", filePath: "src/add.ts" },
          reviewedPatch: { diff: TEST_DIFF },
        },
        modelId: "test-model",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("ignores apply:true in the body and still produces a dry-run (no write)", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")));
    const created = await createRun(true);
    expect(created.status).toBe(202);
    await awaitTerminal(created.body.runId);
    const res = await fetch(`${base()}/api/runs/${created.body.runId}`);
    const json = (await res.json()) as { report: { status: string } };
    expect(json.report.status).toBe("dry-run");
  });
});

describe("FIX 3 — a failed UI run's report is redacted (security L1)", () => {
  it("scrubs a secret carried in the failure error", async () => {
    const failing: ModelPort = {
      call: (): Promise<NormalizedResponse> =>
        Promise.reject(new Error(`model exploded with token ${SECRET}`)),
    };
    await start(failing);
    const { body } = await createRun();
    await awaitTerminal(body.runId);
    const report = await (await fetch(`${base()}/api/runs/${body.runId}`)).text();
    expect(report).not.toContain(SECRET);
  });
});

/**
 * The apply route re-proves workspace authorization at the write boundary, so an apply fixture must
 * satisfy the same precondition production does: a real directory registered in the project store.
 * The helper returns that store plus the canonical path the appliable payload must name.
 */
function authorizedApplyWorkspace(): {
  readonly store: ReturnType<typeof createInMemoryUiStore>;
  readonly root: string;
} {
  const store = createInMemoryUiStore();
  const created = store.createProject(realpathSync(mkdtempSync(join(tmpdir(), "keiko-apply-ws-"))));
  return { store, root: created.path };
}

describe("FIX 4 — apply rebuilds the ModelPort from the run's modelId, not the fingerprint", () => {
  it("passes record.modelId (never the fingerprint) to the model-port factory", async () => {
    const localRegistry = createRunRegistry();
    const applyWorkspace = authorizedApplyWorkspace();
    const record = localRegistry.register({
      runId: "fix4-run",
      fingerprint: "deadbeefcafef00d",
      modelId: "example-chat-model",
      sink: new QueueEventSink(),
      cancel: (): void => undefined,
    });
    localRegistry.complete(
      "fix4-run",
      "completed",
      { status: "dry-run" },
      {
        kind: "unit-tests",
        payload: {
          workspaceRoot: applyWorkspace.root,
          target: { kind: "file", filePath: "x.ts" },
        },
        limits: undefined,
        reviewedPatch: { diff: TEST_DIFF },
      },
    );

    const seen: string[] = [];
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: createInMemoryEvidenceStore(),
      env: {},
      redactor: buildRedactor({}),
      registry: localRegistry,
      store: applyWorkspace.store,
      modelPortFactory: (modelId): undefined => {
        seen.push(modelId);
        return undefined;
      },
    };
    const ctx = {
      req: {} as never,
      res: {} as never,
      params: { runId: "fix4-run" },
      url: new URL("http://127.0.0.1/api/runs/fix4-run/apply"),
      correlationId: undefined,
    };
    await handleApplyRun(ctx, deps);
    expect(seen).toEqual(["example-chat-model"]);
    expect(seen).not.toContain(record.fingerprint);
  });
});

describe("FIX B — apply snapshot retains the original limits from the dry-run", () => {
  it("stores limits in the appliable snapshot and threads them into the apply re-invocation", async () => {
    // Build a registry record whose appliable snapshot carries non-undefined limits.
    const localRegistry = createRunRegistry();
    const applyWorkspace = authorizedApplyWorkspace();
    const testLimits = { maxTokens: 1000, timeoutMs: 30_000 };
    localRegistry.register({
      runId: "fixb-run",
      fingerprint: "fp-fixb",
      modelId: "example-chat-model",
      sink: new QueueEventSink(),
      cancel: (): void => undefined,
    });
    localRegistry.complete(
      "fixb-run",
      "completed",
      { status: "dry-run" },
      {
        kind: "unit-tests",
        payload: {
          workspaceRoot: applyWorkspace.root,
          target: { kind: "file", filePath: "x.ts" },
        },
        limits: testLimits,
        reviewedPatch: { diff: TEST_DIFF },
      },
    );

    // The snapshot stored in the registry must carry the limits verbatim.
    const record = localRegistry.get("fixb-run");
    expect(record?.appliable?.limits).toEqual(testLimits);

    // Call handleApplyRun: the workflow is invoked (model rejects → failed report, not 500/409).
    // This confirms applyRun reaches the workflow — if limits were dropped the shape would differ.
    const failingModel: ModelPort = {
      call: (): Promise<NormalizedResponse> => Promise.reject(new Error("test-stop")),
    };
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: createInMemoryEvidenceStore(),
      env: {},
      redactor: buildRedactor({}),
      registry: localRegistry,
      store: applyWorkspace.store,
      modelPortFactory: (): ModelPort => failingModel,
    };
    const ctx = {
      req: {} as never,
      res: {} as never,
      params: { runId: "fixb-run" },
      url: new URL("http://127.0.0.1/api/runs/fixb-run/apply"),
      correlationId: undefined,
    };
    const result = await handleApplyRun(ctx, deps);
    // 200 = applyRun was invoked (workflow failure yields a report, not an HTTP error).
    expect(result.status).toBe(200);
    const appliedRecord = localRegistry.get("fixb-run");
    expect(appliedRecord?.appliable).toBeUndefined();
    expect(appliedRecord?.applyReport).toBeDefined();

    const getResult = handleGetRun(ctx, deps);
    expect(getResult.status).toBe(200);
    expect(getResult.body).toMatchObject({
      report: {
        status: "dry-run",
        applyReport: { status: "failed" },
      },
    });

    const second = await handleApplyRun(ctx, deps);
    expect(second.status).toBe(409);
  });
});

describe("FIX G/H — oversized request body returns 413 PAYLOAD_TOO_LARGE", () => {
  it("returns 413 with PAYLOAD_TOO_LARGE code when the body exceeds 1 MB", async () => {
    await start(fakeModel("noop"));
    // 1 MB + 1 byte — just over MAX_BODY_BYTES.
    const oversized = "x".repeat(1_000_001);
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: oversized,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { error: { code: string } };
    expect(json).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
  });
});

describe("Security #1 — workflow workspaceRoot project-allowlist check", () => {
  it("requires a live paired app session before launching verify", async () => {
    await start(fakeModel("noop"), { appSessionPaired: false });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "verify",
        input: { workspaceRoot: workspace },
        modelId: "m",
      }),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "BROWSER_SESSION_REQUIRED" },
    });
  });

  it("hides workspace registration state from an unpaired verify caller", async () => {
    await start(fakeModel("noop"), { appSessionPaired: false, registerWorkspace: false });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "verify",
        input: { workspaceRoot: "/tmp/not-registered" },
        modelId: "m",
      }),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "BROWSER_SESSION_REQUIRED" },
    });
  });

  it("returns 403 WORKSPACE_NOT_REGISTERED for verify with an unregistered workspaceRoot", async () => {
    await start(fakeModel("noop"), { registerWorkspace: false });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "verify",
        input: { workspaceRoot: "/tmp/not-registered" },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: { code: string } };
    expect(json).toMatchObject({ error: { code: "WORKSPACE_NOT_REGISTERED" } });
  });

  it("returns 202 for verify with a registered workspaceRoot", async () => {
    await start(fakeModel("noop"));
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "verify",
        input: { workspaceRoot: workspace },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(202);
    await awaitAcceptedRunTerminal(res);
  });

  it("returns 202 for verify with a persisted managed task workspace root", async () => {
    const managedRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-run-managed-")));
    // #3347: resolveRegisteredOrManagedWorkspaceRoot now composes resolveManagedWorkspaceRootAccess,
    // which re-proves ownership and a real Git linked-worktree pointer instead of trusting path
    // shape alone -- a plain mkdir no longer admits, so this fixture builds a genuine `git worktree
    // add` linkage off a dedicated repository root (never the shared `workspace` fixture, which is
    // not a Git repository).
    assertManagedRootOwned(managedRoot);
    const repositoryRoot = mkdtempSync(join(tmpdir(), "keiko-run-managed-source-"));
    execFileSync("git", ["init", "-q"], { cwd: repositoryRoot });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repositoryRoot });
    execFileSync("git", ["config", "user.name", "Keiko Test"], { cwd: repositoryRoot });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "fixture"], {
      cwd: repositoryRoot,
    });
    const repositoryId = deriveRepositoryId(repositoryRoot);
    const workspaceId = deriveWorkspaceId({ repositoryId, taskId: "task-443" });
    const managedWorktreePath = deriveManagedWorktreePath({
      managedRoot,
      repositoryId,
      workspaceId,
    });
    const taskBranch = deriveTaskBranchName({ taskId: "task-443" });
    mkdirSync(dirname(managedWorktreePath), { recursive: true });
    execFileSync("git", ["worktree", "add", "-q", "-b", taskBranch, managedWorktreePath, "HEAD"], {
      cwd: repositoryRoot,
    });
    const gitdirInspection = inspectManagedGitdirIdentity(managedWorktreePath, repositoryRoot);
    if (gitdirInspection === undefined) {
      throw new Error("fixture git worktree did not produce a resolvable gitdir identity");
    }
    const instance: WorkspaceInstance = {
      schemaVersion: "1",
      workspaceId,
      taskId: "task-443",
      repositoryId,
      repositoryRoot,
      baseBranch: "main",
      taskBranch,
      managedWorktreePath,
      gitdirIdentity: gitdirInspection.identity,
      lifecycleState: "active",
      health: "healthy",
      lock: null,
      createdAt: "2026-06-26T00:00:00.000Z",
      updatedAt: "2026-06-26T00:00:00.000Z",
      driftMarkers: [],
      recoveryHints: [],
      auditCorrelationId: workspaceId,
    };
    try {
      await start(fakeModel("noop"), {
        registerWorkspace: false,
        managedTaskWorkspaceRoot: managedRoot,
        managedWorkspaceInstance: instance,
      });
      const res = await fetch(`${base()}/api/runs`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          taskType: "verify",
          input: { workspaceRoot: managedWorktreePath },
          modelId: "m",
        }),
      });
      expect(res.status).toBe(202);
      await awaitAcceptedRunTerminal(res);
    } finally {
      rmSync(managedRoot, { recursive: true, force: true });
      rmSync(repositoryRoot, { recursive: true, force: true });
    }
  });

  it("returns 202 for verify with a registered workspaceRoot even when no model provider is configured", async () => {
    await start(fakeModel("noop"), { modelPortFactory: () => undefined });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "verify",
        input: { workspaceRoot: workspace },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(202);
    await awaitAcceptedRunTerminal(res);
  });

  it("returns 403 WORKSPACE_NOT_REGISTERED for unit-test-generation with an unregistered workspaceRoot", async () => {
    await start(fakeModel(["```diff", TEST_DIFF.trimEnd(), "```"].join("\n")), {
      registerWorkspace: false,
    });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        workflowId: "unit-test-generation",
        input: { workspaceRoot: workspace, target: { kind: "file", filePath: "src/add.ts" } },
        modelId: "test-model",
      }),
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: { code: string } };
    expect(json).toMatchObject({ error: { code: "WORKSPACE_NOT_REGISTERED" } });
  });

  it("returns 403 WORKSPACE_NOT_REGISTERED for bug-investigation with an unregistered workspaceRoot", async () => {
    await start(fakeModel("investigation"), { registerWorkspace: false });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        workflowId: "bug-investigation",
        input: { report: { description: "bug" }, workspaceRoot: workspace },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: { code: string } };
    expect(json).toMatchObject({ error: { code: "WORKSPACE_NOT_REGISTERED" } });
  });

  it("returns 403 WORKSPACE_NOT_REGISTERED for explain-plan with an unregistered workspaceRoot", async () => {
    await start(fakeModel("an explanation"), { registerWorkspace: false });
    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "explain-plan",
        input: { filePath: "src/add.ts", workspaceRoot: workspace },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: { code: string } };
    expect(json).toMatchObject({ error: { code: "WORKSPACE_NOT_REGISTERED" } });
  });
});

// Issue #638 — the apply handler must atomically claim the pending snapshot before awaiting
// applyRun so two overlapping POST /api/runs/:runId/apply requests cannot both consume the
// same patch. The second request enters the handler while the first is suspended in applyRun on the
// workflow's workspace reads; the reviewed patch is written without a model call (#4025 AC4).
describe("issue #638 — overlapping apply requests cannot reuse the same snapshot", () => {
  it("returns 409 to the second request while the first is still applying", async () => {
    // start() is called so the file-level afterEach has a real HTTP server to close (the
    // handler-only test below does not depend on the HTTP path itself).
    await start(fakeModel("noop"));

    const localRegistry = createRunRegistry();
    const applyWorkspace = authorizedApplyWorkspace();
    localRegistry.register({
      runId: "race-run",
      fingerprint: "fp-race",
      modelId: "example-chat-model",
      sink: new QueueEventSink(),
      cancel: (): void => undefined,
    });
    localRegistry.complete(
      "race-run",
      "completed",
      { status: "dry-run" },
      {
        kind: "unit-tests",
        payload: {
          workspaceRoot: applyWorkspace.root,
          target: { kind: "file", filePath: "x.ts" },
        },
        limits: undefined,
        reviewedPatch: { diff: TEST_DIFF },
      },
    );

    const modelCalls: string[] = [];
    const recordingModel: ModelPort = {
      call: (): Promise<NormalizedResponse> => {
        modelCalls.push("call");
        return Promise.reject(new Error("the apply asks the model nothing"));
      },
    };

    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: createInMemoryEvidenceStore(),
      env: {},
      redactor: buildRedactor({}),
      registry: localRegistry,
      store: applyWorkspace.store,
      modelPortFactory: (): ModelPort => recordingModel,
    };
    const ctx = {
      req: {} as never,
      res: {} as never,
      params: { runId: "race-run" },
      url: new URL("http://127.0.0.1/api/runs/race-run/apply"),
      correlationId: undefined,
    };

    const first = handleApplyRun(ctx, deps);
    // Yield so the first request progresses through its synchronous prologue (claiming the
    // snapshot) and suspends at `await applyRun(...)` on the workflow's workspace reads.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();

    // The snapshot must have been claimed atomically before the await: a second concurrent
    // request observes `record.appliable === undefined` and is rejected with 409.
    expect(localRegistry.get("race-run")?.appliable).toBeUndefined();
    const second = await handleApplyRun(ctx, deps);
    expect(second.status).toBe(409);

    const firstResult = await first;
    expect(firstResult.status).toBe(200);
    expect(localRegistry.get("race-run")?.applyReport).toBeDefined();
    expect(modelCalls).toEqual([]);
  });
});

// GAP-E — workspace detection failures during run launch must return 400, not 500.
// A directory with no .git / package.json causes WorkspaceNotFoundError inside startRun.
// The fix catches WorkspaceError at the run-launch boundary and maps it to a safe 4xx.
// A one-line revert of the catch (removing the WorkspaceError branch) makes these tests see a 500.
describe("GAP-E — workspace detection failure returns 400 not 500 (run launch resilience)", () => {
  let noMarkerWorkspace: string;

  beforeEach(() => {
    // A plain directory with no .git or package.json — detectWorkspace throws WorkspaceNotFoundError.
    noMarkerWorkspace = mkdtempSync(join(tmpdir(), "keiko-no-marker-"));
    mkdirSync(join(noMarkerWorkspace, "somefile"), { recursive: true });
  });

  afterEach(() => {
    rmSync(noMarkerWorkspace, { recursive: true, force: true });
  });

  it("POST /api/runs explain-plan with no workspace marker → 400 with path-safe message", async () => {
    await start(fakeModel("an explanation"), { registerWorkspace: false });
    // Re-register the no-marker workspace so the allowlist check passes but detectWorkspace fails.
    const store = createInMemoryUiStore();
    store.createProject(noMarkerWorkspace);
    await closeUiTestServer(server);
    registry = createRunRegistry();
    evidenceStore = createInMemoryEvidenceStore();
    const started = await startUiTestServer({
      staticRoot,
      csp: buildCspHeader([]),
      handlerDeps: {
        config: undefined,
        configPresent: false,
        evidenceStore,
        env: {},
        redactor: buildRedactor({}),
        registry,
        modelPortFactory: (): ModelPort => fakeModel("an explanation"),
        store,
        codingAppSessionChannel: testAppSessionChannel(true),
      },
    });
    server = started.server;
    port = started.port;

    const res = await fetch(`${base()}/api/runs`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        taskType: "explain-plan",
        input: { filePath: "src/add.ts", workspaceRoot: noMarkerWorkspace },
        modelId: "m",
      }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe("WORKSPACE_UNAVAILABLE");
    // The absolute path must NOT appear in the response body.
    expect(JSON.stringify(json)).not.toContain(noMarkerWorkspace);
  });
});

/**
 * Regression: POST /api/runs/:runId/apply is the ONLY write path of the unit-test and bug-fix agent
 * surfaces, and it mutates the working tree. `handleCreateRun` authorizes the workspaceRoot against
 * the local project store precisely so a CSRF-equipped local client cannot drive workflows in an
 * arbitrary directory; before this pin the write boundary itself never re-asked, so a root that had
 * since been de-registered — or one that was never registered because the record was created by any
 * other path — was still written to. Authorization must be re-proven at the moment of the write.
 */
describe("apply re-proves workspace authorization at the write boundary", () => {
  function applyDeps(
    store: ReturnType<typeof createInMemoryUiStore>,
    registry: ReturnType<typeof createRunRegistry>,
  ): { readonly deps: UiHandlerDeps; readonly modelCalls: string[] } {
    const modelCalls: string[] = [];
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: createInMemoryEvidenceStore(),
      env: {},
      redactor: buildRedactor({}),
      registry,
      store,
      modelPortFactory: (modelId: string): ModelPort => {
        modelCalls.push(modelId);
        return { call: (): Promise<NormalizedResponse> => Promise.reject(new Error("test-stop")) };
      },
    };
    return { deps, modelCalls };
  }

  function appliableRun(
    registry: ReturnType<typeof createRunRegistry>,
    runId: string,
    workspaceRoot: string,
  ): void {
    registry.register({
      runId,
      fingerprint: `fp-${runId}`,
      modelId: "example-chat-model",
      sink: new QueueEventSink(),
      cancel: (): void => undefined,
    });
    registry.complete(
      runId,
      "completed",
      { status: "dry-run" },
      {
        kind: "unit-tests",
        payload: { workspaceRoot, target: { kind: "file", filePath: "x.ts" } },
        limits: undefined,
        reviewedPatch: { diff: TEST_DIFF },
      },
    );
  }

  function applyContext(runId: string): Parameters<typeof handleApplyRun>[0] {
    return {
      correlationId: undefined,
      req: {} as never,
      res: {} as never,
      params: { runId },
      url: new URL(`http://127.0.0.1/api/runs/${runId}/apply`),
    };
  }

  it("refuses to write into a root the project store does not authorize and keeps the run appliable", async () => {
    const registry = createRunRegistry();
    appliableRun(registry, "unregistered-run", "/not/a/registered/project");
    const { deps, modelCalls } = applyDeps(createInMemoryUiStore(), registry);

    const result = await handleApplyRun(applyContext("unregistered-run"), deps);

    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "WORKSPACE_NOT_REGISTERED" } },
    });
    // No model is resolved and the pending patch is NOT consumed: a refused write leaves the run
    // exactly as it was, so a later authorized apply is still possible.
    expect(modelCalls).toEqual([]);
    expect(registry.get("unregistered-run")?.appliable).toBeDefined();
  });

  it("refuses a root that was authorized at start but de-registered before the write", async () => {
    const registry = createRunRegistry();
    const store = createInMemoryUiStore();
    const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-apply-authz-")));
    const project = store.createProject(projectRoot);
    appliableRun(registry, "revoked-run", project.path);
    const authorized = applyDeps(store, registry);

    // Same run, same snapshot — only the authorization fact changed between the two calls.
    const revoked = applyDeps(createInMemoryUiStore(), registry);
    const refused = await handleApplyRun(applyContext("revoked-run"), revoked.deps);
    expect(refused.status).toBe(403);

    const allowed = await handleApplyRun(applyContext("revoked-run"), authorized.deps);
    expect(allowed.status).toBe(200);
    expect(authorized.modelCalls).toEqual(["example-chat-model"]);
  });

  it("refuses a snapshot whose payload carries no workspace root at all", async () => {
    const registry = createRunRegistry();
    registry.register({
      runId: "rootless-run",
      fingerprint: "fp-rootless",
      modelId: "example-chat-model",
      sink: new QueueEventSink(),
      cancel: (): void => undefined,
    });
    registry.complete(
      "rootless-run",
      "completed",
      { status: "dry-run" },
      {
        kind: "unit-tests",
        payload: { target: { kind: "file", filePath: "x.ts" } },
        limits: undefined,
        reviewedPatch: { diff: TEST_DIFF },
      },
    );
    const { deps, modelCalls } = applyDeps(createInMemoryUiStore(), registry);

    const result = await handleApplyRun(applyContext("rootless-run"), deps);

    expect(result.status).toBe(403);
    expect(modelCalls).toEqual([]);
  });
});

describe("apply threads the run's own id into its verification egress probe", () => {
  afterEach(() => {
    vi.doUnmock("./editor/verificationExecution.js");
    vi.resetModules();
  });

  it("passes record.runId through to the network-isolation probe failure diagnostic, not a disconnected mint", async () => {
    // ADR-0173 D5 / g12: run-handlers.ts's gated apply path always has RunRecord.runId in scope;
    // a network-isolation probe failure reached through the replayed verify stage must carry it.
    vi.resetModules();
    const actualVerification = await vi.importActual<
      typeof import("./editor/verificationExecution.js")
    >("./editor/verificationExecution.js");
    vi.doMock("./editor/verificationExecution.js", () => ({
      ...actualVerification,
      probeNetworkIsolation: (): never => {
        throw new Error("probe backend detection failed");
      },
    }));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { handleApplyRun: freshHandleApplyRun } = await import("./index.js");
      const registry = createRunRegistry();
      const workspace = authorizedApplyWorkspace();
      registry.register({
        runId: "probe-thread-run",
        fingerprint: "fp-probe-thread-run",
        modelId: "example-chat-model",
        sink: new QueueEventSink(),
        cancel: (): void => undefined,
      });
      registry.complete(
        "probe-thread-run",
        "completed",
        { status: "dry-run" },
        {
          kind: "unit-tests",
          payload: { workspaceRoot: workspace.root, target: { kind: "file", filePath: "x.ts" } },
          limits: undefined,
          reviewedPatch: { diff: TEST_DIFF },
        },
      );
      const deps: UiHandlerDeps = {
        config: undefined,
        configPresent: false,
        evidenceStore: createInMemoryEvidenceStore(),
        env: {},
        redactor: buildRedactor({}),
        registry,
        store: workspace.store,
        modelPortFactory: (): ModelPort => ({
          call: (): Promise<NormalizedResponse> => Promise.reject(new Error("test-stop")),
        }),
      };

      const result = await freshHandleApplyRun(
        {
          correlationId: undefined,
          req: {} as never,
          res: {} as never,
          params: { runId: "probe-thread-run" },
          url: new URL("http://127.0.0.1/api/runs/probe-thread-run/apply"),
        },
        deps,
      );

      expect(result.status).toBe(200);
      expect(consoleError).toHaveBeenCalled();
      const diagnosticCall = consoleError.mock.calls.find((call) =>
        String(call[0]).includes("workflow.network-isolation-probe"),
      );
      expect(diagnosticCall).toBeDefined();
      const line = String(diagnosticCall?.[0]);
      const record = JSON.parse(line.slice(line.indexOf("{"))) as { correlationId?: unknown };
      expect(record.correlationId).toBe("probe-thread-run");
    } finally {
      consoleError.mockRestore();
    }
  });
});

// #3452 audit finding sse.ts:108: `handleAllRunEvents` and `handleRunEvents` (via `openSseStream`)
// are two of the five openers that wrote the ready frame bare before this fix. Each now threads the
// request's own `ctx.correlationId` into `writeReadyMessage`, so a stream that closes right after
// its ready frame — never reaching a real event or a heartbeat tick — still produces the terminal
// `sse.stream.closed` line the customer log needs to reconstruct it (AGENTS.md §8 Rule 1). Mirrors
// how editor/agentRoutes.test.ts's "editor-agent bridge stream evidence" captures server log lines.
describe("run-event SSE openers evidence a ready-then-close stream (#3452 audit finding sse.ts:108)", () => {
  afterEach(() => {
    resetServerLogger();
  });

  // A minimal fake SSE connection: an EventEmitter-backed res/req pair. `closeRes` fires the one
  // event every real ServerResponse reaches exactly once, whether the client disconnected, the
  // server ended it, or (as here) the test closes it deliberately right after the ready frame.
  function fakeSseConnection(): {
    req: IncomingMessage;
    res: ServerResponse;
    closeRes: () => void;
  } {
    const resEvents = new EventEmitter();
    const res = {
      writeHead(): ServerResponse {
        return res as unknown as ServerResponse;
      },
      write(): boolean {
        return true;
      },
      end(): ServerResponse {
        return res as unknown as ServerResponse;
      },
      destroy(): void {
        // Not inspected by these tests: nothing here reaches the backpressure-kill path.
      },
      on(event: string, listener: (...args: unknown[]) => void): ServerResponse {
        resEvents.on(event, listener);
        return res as unknown as ServerResponse;
      },
    };
    const reqEvents = new EventEmitter();
    const req = {
      headers: {},
      on(event: string, listener: (...args: unknown[]) => void): IncomingMessage {
        reqEvents.on(event, listener);
        return req as unknown as IncomingMessage;
      },
    };
    return {
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      closeRes: (): void => {
        resEvents.emit("close");
      },
    };
  }

  function closedLines(sink: BufferedServerLogSink): readonly ServerLogEvent[] {
    return sink.events.filter((event) => event.op === "sse.stream.closed");
  }

  function minimalDeps(registry: ReturnType<typeof createRunRegistry>): UiHandlerDeps {
    return {
      config: undefined,
      configPresent: false,
      evidenceStore: createInMemoryEvidenceStore(),
      env: {},
      redactor: buildRedactor({}),
      registry,
      store: createInMemoryUiStore(),
      modelPortFactory: (): ModelPort => ({
        call: (): Promise<NormalizedResponse> => Promise.reject(new Error("unused in this test")),
      }),
    };
  }

  it("handleAllRunEvents: closing right after the ready frame writes one sse.stream.closed line under the request's correlation id", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { req, res, closeRes } = fakeSseConnection();

    handleAllRunEvents(
      {
        req,
        res,
        params: {},
        url: new URL("http://127.0.0.1/api/runs/events"),
        correlationId: "corr-all-run-events-1",
      },
      minimalDeps(createRunRegistry()),
    );
    closeRes();

    const closed = closedLines(sink);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      category: "http",
      op: "sse.stream.closed",
      correlationId: "corr-all-run-events-1",
    });
    const frameCount = (closed[0]?.extra as { frameCount?: number } | undefined)?.frameCount ?? 0;
    expect(frameCount).toBeGreaterThanOrEqual(1);
  });

  it("handleRunEvents: closing right after the ready frame writes one sse.stream.closed line under the request's correlation id", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { req, res, closeRes } = fakeSseConnection();
    const registry = createRunRegistry();
    registry.register({
      runId: "run-ready-close-1",
      fingerprint: "fp-run-ready-close-1",
      modelId: "example-chat-model",
      sink: new QueueEventSink(),
      cancel: (): void => undefined,
    });

    handleRunEvents(
      {
        req,
        res,
        params: { runId: "run-ready-close-1" },
        url: new URL("http://127.0.0.1/api/runs/run-ready-close-1/events"),
        correlationId: "corr-run-events-1",
      },
      minimalDeps(registry),
    );
    closeRes();

    const closed = closedLines(sink);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      category: "http",
      op: "sse.stream.closed",
      correlationId: "corr-run-events-1",
    });
    const frameCount = (closed[0]?.extra as { frameCount?: number } | undefined)?.frameCount ?? 0;
    expect(frameCount).toBeGreaterThanOrEqual(1);
  });
});
