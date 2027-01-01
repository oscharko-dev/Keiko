/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local test fixture callbacks are contextually typed. */
import {
  requireUnguardedRunChoice,
  resetUnguardedChoice,
  settleUnguardedRunQuestion,
  UnguardedChoiceRequiredError,
  type UnguardedOutcome,
} from "./unguardedRunChoice.js";
import { windowsPowerShellHost } from "@oscharko-dev/keiko-security";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { SSE_STALLED_READER_TIMEOUT_MS } from "../sse-write.js";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  SkillDiscoveryResultV1,
} from "@oscharko-dev/keiko-contracts";
import { parseCodingWorkbenchRuntimeMcpChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { validateSkillDiscoveryResultV1 } from "@oscharko-dev/keiko-contracts/runtime/coding-skill-discovery";
import {
  CODING_WORKBENCH_PROMPT_REQUEST_MAX_BYTES,
  validateCodingWorkbenchRuntimeReadiness,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  API_ROUTES,
  STREAMING,
  matchRoute,
  type HandlerOutcome,
  type RouteContext,
  type HumanRouteTableEntry,
  type RouteResult,
} from "../routes.js";
import {
  CODING_RUNTIME_ROUTE_GROUP,
  handleCodingRuntimeApproval,
  handleCodingRuntimeApprovalReview,
  handleCodingRuntimeDescriptionDraft,
  handleCodingRuntimeEvents,
  handleCodingRuntimeFollowUp,
  handleCodingRuntimeInbox,
  handleCodingRuntimeInboxAction,
  handleCodingRuntimePause,
  handleCodingRuntimeQuestionAnswer,
  handleCodingRuntimeQuestionList,
  handleCodingRuntimeQuestionReject,
  handleCodingRuntimeReadiness,
  handleCodingRuntimeResearch,
  handleCodingRuntimeResearchRevoke,
  handleCodingRuntimeResume,
  handleCodingRuntimeRetry,
  handleCodingRuntimeRevert,
  handleCodingRuntimeCommands,
  handleCodingRuntimeRevertState,
  handleCodingRuntimeSkills,
  handleCodingRuntimeMemories,
  handleCodingRuntimeMcpServers,
  handleCodingRuntimeStatus,
  handleCodingRuntimeStop,
  handleCodingRuntimeTakeover,
  handleCreateCodingRuntimeRun,
  handleGetCodingRuntimeRun,
  openCodingRuntimeSse,
} from "./codingRuntimeRoutes.js";
import { CodingRuntimeEventHub } from "./codingRuntimeEventHub.js";
import type { CodingWorkbenchRuntimeGitOutcome } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { codingUndoUnavailable, publicRevertState } from "./codingRuntimeRevert.js";
import { productionOpenCodeToolProfile } from "../deps.js";

import { createOpenCodeMcpServerListing } from "./opencodeNativeMcpAuthorization.js";
import { createOpenCodeV2HttpClient } from "./opencodeV2HttpClient.js";

const snapshot: CodingWorkbenchRuntimeSnapshot = {
  schemaVersion: "1",
  state: "ready",
  revision: 2,
  updatedAt: "2026-07-13T00:00:00.000Z",
  runId: "run-1",
  requestedMode: "governed-assist",
  runtimeSource: "keiko-sidecar",
  modelSource: "keiko-model-gateway",
};

function expectRequestLease(
  records: readonly { readonly op: string }[],
  correlationId: string,
): void {
  expect(
    records.filter((event) => event.op === "coding-app-session.operation.state"),
  ).toMatchObject([
    {
      correlationId,
      extra: { surface: "coding-run-admission", phase: "acquired", concurrentOperations: 1 },
    },
    {
      correlationId,
      extra: {
        surface: "coding-run-admission",
        phase: "released",
        concurrentOperations: 0,
        releaseReason: "settled",
      },
    },
  ]);
}

function context(
  body = "{}",
  params: Record<string, string> = {},
  path = "/api/coding-workbench/runtime/runs",
  cookie?: string,
  correlationId?: string,
): RouteContext {
  const req = new PassThrough() as unknown as RouteContext["req"];
  req.headers = cookie === undefined ? {} : { cookie };
  queueMicrotask(() => (req as unknown as PassThrough).end(body));
  return {
    correlationId,
    req,
    res: new FakeResponse() as unknown as RouteContext["res"],
    params,
    url: new URL(`http://localhost${path}`),
  };
}

// #2478: the question routes enforce the app-session read authority, so the fixtures pair a real
// channel + registry once and present its cookie; unpaired contexts simply omit the cookie.
function pairedAppSession(): { channel: UiHandlerDeps["codingAppSessionChannel"]; cookie: string } {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("test pairing failed");
  return { channel, cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}` };
}

class FakeResponse extends EventEmitter {
  public readonly chunks: string[] = [];
  public writableEnded = false;
  public destroyed = false;
  public writeHead(): this {
    return this;
  }
  public write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  public end(): this {
    this.writableEnded = true;
    return this;
  }
  public destroy(): this {
    this.destroyed = true;
    this.emit("close");
    return this;
  }
}

// Derived through the contract's own validator, never restated here: the branded skill ids and
// digests are the producer's, so a fixture cannot drift away from the shape the route answers.
function approvedSkillsFixture(): SkillDiscoveryResultV1 {
  const validated = validateSkillDiscoveryResultV1({
    schemaVersion: 1,
    catalogDigest: "a".repeat(64),
    skills: [
      {
        skillId: "skl_repo-structure-summary@1",
        version: "1",
        sourceDigest: "b".repeat(64),
        category: "repository-analysis",
        capabilities: ["keiko.workspace.read"],
        compatibility: { profile: "opencode", minVersion: 1, maxVersion: 1 },
        readiness: { state: "ready" },
      },
    ],
  });
  if (!validated.ok) throw new Error(`fixture is not a listing: ${validated.errors.join(", ")}`);
  return validated.value;
}

function fixtureRuntimeOwner(
  this: UiHandlerDeps,
): ReturnType<NonNullable<UiHandlerDeps["resolveCodingRun"]>> {
  const orchestrator = this.codingRuntimeOrchestrator;
  const events = this.codingRuntimeEventHub;
  return orchestrator === undefined || events === undefined
    ? undefined
    : {
        host: {
          operations: orchestrator,
          events: {
            subscribe: (runId, cursor, subscriber) => events.subscribe(runId, cursor, subscriber),
          },
        },
        orchestrator,
      };
}

function runtime(
  overrides: Partial<Record<string, unknown>> = {},
  runtimeSnapshot: CodingWorkbenchRuntimeSnapshot = snapshot,
  researchGrant?: {
    readonly grantId: string;
    readonly domains: readonly string[];
    readonly expiresAt: string;
  },
  approvedSkills?: SkillDiscoveryResultV1,
): UiHandlerDeps {
  const calls: unknown[] = [];
  // codingRuntimeRoutes.ts's mutation() funnel and the direct listQuestions call site now thread
  // ctx.correlationId as an extra positional argument into these four methods (review 3941746512):
  // captured separately from `calls`/`__calls` so the existing exact-shape assertions on that array
  // stay untouched.
  const correlationIds: (string | undefined)[] = [];
  const orchestrator = {
    start: (body: unknown) => {
      calls.push(body);
      return Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot });
    },
    retry: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    decideApproval: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    stop: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    takeover: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    pause: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    resume: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    revokeResearch: () => Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot }),
    submitFollowUp: (_runId: string, body: unknown, correlationId?: string) => {
      calls.push(body);
      correlationIds.push(correlationId);
      return Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot });
    },
    submitRevert: (_runId: string, body: unknown, correlationId?: string) => {
      calls.push(body);
      correlationIds.push(correlationId);
      return Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot });
    },
    revertState: (runId: string) =>
      Promise.resolve(
        runId === "run-1" ? { staged: true, fileCount: 2, additions: 12, deletions: 4 } : undefined,
      ),
    listCommands: (runId: string) =>
      Promise.resolve(
        runId === "run-1"
          ? [{ name: "init", description: "guided AGENTS.md setup" }, { name: "review" }]
          : undefined,
      ),
    listMentions: (runId: string) =>
      Promise.resolve(
        runId === "run-1"
          ? {
              agents: [{ name: "general", description: "General-purpose agent" }],
              skills: [{ id: "review-method", name: "review-method" }],
            }
          : undefined,
      ),
    submitInboxAction: (_runId: string, body: unknown, correlationId?: string) => {
      calls.push(body);
      correlationIds.push(correlationId);
      return Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot });
    },
    listInbox: (runId: string) =>
      Promise.resolve(
        runId === "run-1"
          ? [
              { itemId: "msg_item_1", delivery: "steer", preview: "Use the new logger" },
              { itemId: "msg_item_2", delivery: "queue", preview: "Then update the docs" },
            ]
          : undefined,
      ),
    answerQuestion: (_runId: string, body: unknown, correlationId?: string) => {
      calls.push(body);
      correlationIds.push(correlationId);
      return Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot });
    },
    rejectQuestion: (_runId: string, _body: unknown, correlationId?: string) => {
      correlationIds.push(correlationId);
      return Promise.resolve({ ok: true as const, snapshot: runtimeSnapshot });
    },
    listQuestions: (_runId: string, _body: unknown, correlationId?: string) => {
      correlationIds.push(correlationId);
      return Promise.resolve({
        ok: true as const,
        snapshot: runtimeSnapshot,
        questions: { schemaVersion: "1" as const, questions: [] },
      });
    },
    status: () => runtimeSnapshot,
    getSnapshot: (runId: string) => (runId === "run-1" ? runtimeSnapshot : undefined),
    pendingResearchAsk: (runId: string) =>
      runId === "run-1"
        ? {
            requestId: "research-approval-1",
            host: "nodejs.org",
            requestLine: "/docs/latest/api/stream.html backpressure",
            expiresAt: "2026-07-13T00:02:00.000Z",
          }
        : undefined,
    researchGrant: (runId: string) => (runId === "run-1" ? researchGrant : undefined),
    approvedSkills: (runId: string) => (runId === "run-1" ? approvedSkills : undefined),
    memoriesUsed: () => ({ memories: [], partial: false, unavailable: false }),
    releaseApprovalReview: () => undefined,
    pendingApprovalReview: (runId: string) =>
      runId === "run-1"
        ? {
            requestId: "permission-7",
            paths: ["src/alpha.ts", "src/beta.ts"],
            pathsTruncated: false,
            fileCount: 2,
            addedLines: 12,
            deletedLines: 4,
          }
        : undefined,
    reviewDescriptionDraft: (runId: string, proposalId: string, snapshotDigest: string) =>
      runId === "run-1" && proposalId === "proposal-1" && snapshotDigest === "b".repeat(64)
        ? {
            schemaVersion: "1",
            proposalId,
            expiresAt: "2026-09-05T18:00:00.000Z",
            artifact: { markdown: "## Exact generic draft" },
          }
        : undefined,
  };
  const eventHub = {
    agentFactsOf: () => ({}),
    subscribe: (
      _runId: string,
      _cursor: string | undefined,
      subscriber: { write: (event: CodingWorkbenchRuntimeSseEvent) => boolean },
    ) => {
      subscriber.write({
        schemaVersion: "1",
        cursor: "run-1:0",
        sequence: 0,
        occurredAt: snapshot.updatedAt,
        kind: "status",
        runId: "run-1",
        state: "ready",
        revision: 2,
      });
      return { ok: true as const, detach: () => undefined };
    },
  };
  const deps = {
    codingRuntimeOrchestrator: orchestrator,
    codingRuntimeEventHub: eventHub,
    __calls: calls,
    __correlationIds: correlationIds,
    ...overrides,
  } as unknown as UiHandlerDeps;
  return deps.codingRuntimeOrchestrator === undefined || deps.codingRuntimeEventHub === undefined
    ? deps
    : { ...deps, resolveCodingRun: fixtureRuntimeOwner };
}

describe("coding runtime routes", () => {
  it("mounts the inline follow-up, question, and pause/resume operations behind the runtime group", () => {
    const patterns = API_ROUTES.map(({ pattern }) => pattern);
    // #2386: these operations ARE now mounted — behind the same loopback+CSRF+serverPrincipal
    // boundary that already guards the runtime group (POST + JSON + CSRF enforced in server.ts).
    expect(patterns.some((pattern) => pattern.endsWith("/questions"))).toBe(true);
    expect(patterns.some((pattern) => pattern.endsWith("/questions/answer"))).toBe(true);
    expect(patterns.some((pattern) => pattern.endsWith("/questions/reject"))).toBe(true);
    expect(patterns.some((pattern) => pattern.endsWith("/follow-up"))).toBe(true);
    expect(patterns.filter((pattern) => pattern.endsWith("/revert"))).toHaveLength(2);
    expect(patterns.filter((pattern) => pattern.endsWith("/inbox"))).toHaveLength(2);
    expect(patterns.some((pattern) => pattern.endsWith("/pause"))).toBe(true);
    expect(patterns.some((pattern) => pattern.endsWith("/resume"))).toBe(true);
    // #2387: the research revoke mutation shares the same guarded runtime group.
    expect(patterns.some((pattern) => pattern.endsWith("/research/revoke"))).toBe(true);
  });

  it("declares the productive singleton lifecycle routes and leaves deprecated authority routes unmounted", () => {
    expect(CODING_RUNTIME_ROUTE_GROUP.map(({ method, pattern }) => `${method} ${pattern}`)).toEqual(
      [
        "GET /api/coding-workbench/runtime/schedules",
        "POST /api/coding-workbench/runtime/schedules/:scheduleId/:action",
        "POST /api/coding-workbench/runtime/runs",
        "GET /api/coding-workbench/runtime/readiness",
        "GET /api/coding-workbench/runtime/status",
        "GET /api/coding-workbench/runtime/runs/:runId/events",
        "GET /api/coding-workbench/runtime/runs/:runId/research",
        "GET /api/coding-workbench/runtime/runs/:runId/skills",
        "GET /api/coding-workbench/runtime/runs/:runId/memories",
        "GET /api/coding-workbench/runtime/runs/:runId/approval-review",
        "GET /api/coding-workbench/runtime/runs/:runId/description-draft",
        "POST /api/coding-workbench/runtime/runs/:runId/approvals",
        "POST /api/coding-workbench/runtime/runs/:runId/stop",
        "POST /api/coding-workbench/runtime/runs/:runId/takeover",
        "POST /api/coding-workbench/runtime/runs/:runId/retry",
        "POST /api/coding-workbench/runtime/runs/:runId/pause",
        "POST /api/coding-workbench/runtime/runs/:runId/resume",
        "POST /api/coding-workbench/runtime/runs/:runId/follow-up",
        "POST /api/coding-workbench/runtime/runs/:runId/revert",
        "GET /api/coding-workbench/runtime/runs/:runId/revert",
        "GET /api/coding-workbench/runtime/runs/:runId/commands",
        "GET /api/coding-workbench/runtime/runs/:runId/mcp",
        "POST /api/coding-workbench/runtime/runs/:runId/mcp/authorization",
        "POST /api/coding-workbench/runtime/runs/:runId/mcp/authorization/status",
        "POST /api/coding-workbench/runtime/runs/:runId/mcp/authorization/cancel",
        "POST /api/coding-workbench/runtime/runs/:runId/inbox",
        "GET /api/coding-workbench/runtime/runs/:runId/inbox",
        "POST /api/coding-workbench/runtime/runs/:runId/research/revoke",
        "POST /api/coding-workbench/runtime/runs/:runId/questions",
        "POST /api/coding-workbench/runtime/runs/:runId/questions/answer",
        "POST /api/coding-workbench/runtime/runs/:runId/questions/reject",
        "GET /api/coding-workbench/runtime/runs/:runId",
      ],
    );
    expect(API_ROUTES.some(({ pattern }) => pattern.includes("autonomous-delivery"))).toBe(false);
    expect(matchRoute("DELETE", "/api/coding-workbench/runtime/runs/run-1")).toBe(
      "method-not-allowed",
    );
    expect(matchRoute("GET", "/api/coding-workbench/runtime/nope")).toBeUndefined();
  });

  it("routes pause, resume, follow-up, and question mutations to the live run only", async () => {
    const session = pairedAppSession();
    const runPath = "/api/coding-workbench/runtime/runs";
    const handlers = [
      handleCodingRuntimePause,
      handleCodingRuntimeResume,
      handleCodingRuntimeResearchRevoke,
      handleCodingRuntimeFollowUp,
      handleCodingRuntimeRevert,
      handleCodingRuntimeInboxAction,
      handleCodingRuntimeQuestionAnswer,
      handleCodingRuntimeQuestionReject,
      handleCodingRuntimeQuestionList,
    ];
    for (const handler of handlers) {
      const deps = runtime({ codingAppSessionChannel: session.channel });
      await expect(
        handler(context("{}", { runId: "run-1" }, runPath, session.cookie), deps),
      ).resolves.toMatchObject({ status: 200 });
      await expect(
        handler(context("{}", { runId: "run-9" }, runPath, session.cookie), deps),
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        handler(context("{}", {}, runPath, session.cookie), deps),
      ).resolves.toMatchObject({ status: 404 });
    }
  });

  it("caps a question answer body at 64KB and never echoes its untrusted text", async () => {
    const session = pairedAppSession();
    const runPath = "/api/coding-workbench/runtime/runs";
    const tooLarge = await handleCodingRuntimeQuestionAnswer(
      context(
        JSON.stringify({ padding: "x".repeat(64 * 1024 + 1) }),
        { runId: "run-1" },
        runPath,
        session.cookie,
      ),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    expect(tooLarge).toMatchObject({ status: 413 });
    expect(JSON.stringify(tooLarge.body)).not.toContain("xxxx");

    const deps = runtime({ codingAppSessionChannel: session.channel });
    const answered = await handleCodingRuntimeQuestionAnswer(
      context(
        JSON.stringify({
          requestId: "req-1",
          expectedRevision: 2,
          questionId: "que_1",
          answers: [["untrusted-answer-text"]],
        }),
        { runId: "run-1" },
        runPath,
        session.cookie,
      ),
      deps,
    );
    expect(answered).toMatchObject({ status: 200, body: snapshot });
    // The route response projects only the content-free snapshot, never the answer text.
    expect(JSON.stringify(answered.body)).not.toContain("untrusted-answer-text");
  });

  // Review 3941746512: the per-request ctx.correlationId used to stop at this route boundary --
  // the orchestrator's follow-up/answer/reject/list methods had no correlationId parameter at all,
  // so a question-mutation transport failure could only ever correlate by run id. Proves every one
  // of the four question/follow-up routes now forwards ctx.correlationId through to the
  // orchestrator call.
  it("threads ctx.correlationId into every follow-up/question orchestrator call", async () => {
    const session = pairedAppSession();
    const runPath = "/api/coding-workbench/runtime/runs";
    const correlationId = "route-correlation-id-1";
    const handlers = [
      handleCodingRuntimeFollowUp,
      handleCodingRuntimeRevert,
      handleCodingRuntimeInboxAction,
      handleCodingRuntimeQuestionAnswer,
      handleCodingRuntimeQuestionReject,
      handleCodingRuntimeQuestionList,
    ];
    for (const handler of handlers) {
      const deps = runtime({ codingAppSessionChannel: session.channel });
      await expect(
        handler(context("{}", { runId: "run-1" }, runPath, session.cookie, correlationId), deps),
      ).resolves.toMatchObject({ status: 200 });
      expect(
        (deps as unknown as { __correlationIds: (string | undefined)[] }).__correlationIds,
      ).toContain(correlationId);
    }
  });

  // Epic #3384 defect B: every refused mutation used to return its 400/403 with nothing in the
  // activity log. Before this fix neither case below wrote a line; the mutation() funnel now emits
  // exactly one body-free warn line per refusal, naming which operation and which closed reason.
  it("#3384 defect B: logs a body-free refusal when a mutation body is malformed", async () => {
    const session = pairedAppSession();
    const records: unknown[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: unknown) => void records.push(event) },
    });
    const refused = await handleCodingRuntimeQuestionAnswer(
      context("not-json", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", session.cookie),
      deps,
    );
    expect(refused).toMatchObject({ status: 400 });
    expect(records).toEqual([
      expect.objectContaining({
        level: "warn",
        category: "process",
        op: "coding-runtime.operation.refused",
        errorKind: "invalid-request",
        // The fixture's context() carries no correlation id; the log line must still fall back to
        // the sanctioned UNKNOWN_CORRELATION_ID rather than silently omitting the field
        // (AGENTS.md §8 rule 1).
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: {
          completeness: "complete",
          loss: "none",
          operation: "answer",
          runId: "run-1",
          reason: "invalid-intent",
        },
      }),
    ]);
    const [refusedLine] = records;
    if (typeof refusedLine !== "object" || refusedLine === null) {
      throw new Error("expected operation.refused line");
    }
    expect(
      expectActivityLogProof(
        "coding-runtime.operation.refused.emitted-line",
        formatActivityLogProofLine(refusedLine),
      ),
    ).toMatchObject({ operation: "answer", reason: "invalid-intent" });
  });

  it("#3384 defect B: logs the closed failure code the runtime returned, e.g. replay-cap-exhausted", async () => {
    const session = pairedAppSession();
    const records: unknown[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: unknown) => void records.push(event) },
    });
    (
      deps.codingRuntimeOrchestrator as unknown as {
        answerQuestion: (
          runId: string,
          body: unknown,
        ) => Promise<{ readonly ok: false; readonly failureCode: string }>;
      }
    ).answerQuestion = () =>
      Promise.resolve({ ok: false as const, failureCode: "replay-cap-exhausted" });
    const refused = await handleCodingRuntimeQuestionAnswer(
      context(
        JSON.stringify({
          requestId: "req-1",
          expectedRevision: 2,
          questionId: "que_1",
          answers: [["ok"]],
        }),
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      deps,
    );
    expect(refused).toMatchObject({ status: 400 });
    expect(records).toEqual([
      expect.objectContaining({
        op: "coding-runtime.operation.refused",
        errorKind: "rate-limited",
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: {
          completeness: "complete",
          loss: "none",
          operation: "answer",
          runId: "run-1",
          reason: "replay-cap-exhausted",
        },
      }),
    ]);
  });

  // A start the orchestrator refused AFTER minting its run id (issue admission, launch resolution)
  // used to leave a request-scoped refusal line and run-scoped cause lines that shared no key: the
  // support id the operator saw led to `authority-resolution-failed` and nothing else (2026-09-10).
  // The refusal line now names the run, so the two halves of one failed start join.
  it("names the minted run on the refusal line of a start the runtime refused", async () => {
    const session = pairedAppSession();
    const records: { readonly op: string }[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
    });
    (
      deps.codingRuntimeOrchestrator as unknown as {
        start: (
          body: unknown,
        ) => Promise<{ readonly ok: false; readonly failureCode: string; readonly runId: string }>;
      }
    ).start = () =>
      Promise.resolve({
        ok: false as const,
        failureCode: "authority-resolution-failed",
        runId: "run-9",
      });
    const refused = await handleCreateCodingRuntimeRun(
      context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "start-corr-1"),
      deps,
    );
    expect(refused).toMatchObject({ status: 403 });
    expect(refused.body).not.toHaveProperty("preBodySessionDenied");
    expect(records.filter((event) => event.op === "coding-runtime.operation.refused")).toEqual([
      expect.objectContaining({
        op: "coding-runtime.operation.refused",
        errorKind: "authority-denied",
        correlationId: "start-corr-1",
        extra: {
          completeness: "complete",
          loss: "none",
          operation: "start",
          runId: "run-9",
          reason: "authority-resolution-failed",
        },
      }),
    ]);
    expectRequestLease(records, "start-corr-1");
  });

  it.each([
    ["session-read-timeout", "timeout"],
    ["session-read-unavailable", "unavailable"],
    ["session-read-incomplete", "unavailable"],
    ["session-read-invalid", "validation-failed"],
    ["session-read-oversized", "validation-failed"],
  ] as const)(
    "retains %s on the refusal line and in the start response",
    async (failureCode, errorKind) => {
      const session = pairedAppSession();
      const records: { readonly op: string }[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
      });
      const runtimeHost = deps.codingRuntimeOrchestrator;
      if (runtimeHost === undefined) throw new Error("Missing runtime host");
      vi.spyOn(runtimeHost, "start").mockResolvedValueOnce({
        ok: false,
        failureCode,
        runId: "run-9",
      });
      const refused = await handleCreateCodingRuntimeRun(
        context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "start-corr-1"),
        deps,
      );
      expect(refused.status).toBe(409);
      expect(JSON.stringify(refused.body)).toContain(
        `CODING_RUNTIME_${failureCode.replaceAll("-", "_").toUpperCase()}`,
      );
      const line = records.find((event) => event.op === "coding-runtime.operation.refused");
      expect(line).toMatchObject({
        errorKind,
        correlationId: "start-corr-1",
        extra: {
          operation: "start",
          runId: "run-9",
          reason: "session-read-failed",
          readFailure: failureCode,
        },
      });
      expectActivityLogProof(
        "coding-runtime.operation.refused.emitted-line",
        formatActivityLogProofLine(line ?? {}),
      );
    },
  );

  it("names the active slot hold in the start response and Activity Log (#4931)", async () => {
    const session = pairedAppSession();
    const records: { readonly op: string }[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
    });
    const host = deps.codingRuntimeOrchestrator;
    if (host === undefined) throw new Error("Missing runtime host");
    vi.spyOn(host, "start").mockResolvedValueOnce({
      ok: false,
      failureCode: "active-run-conflict",
      slotHold: "run-executing",
    });
    const refused = await handleCreateCodingRuntimeRun(
      context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "slot-corr-1"),
      deps,
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ slotHold: "run-executing" });
    const line = records.find((event) => event.op === "coding-runtime.operation.refused");
    expect(line).toMatchObject({
      correlationId: "slot-corr-1",
      errorKind: "conflict",
      extra: {
        operation: "start",
        reason: "active-run-conflict",
        slotHold: "run-executing",
      },
    });
    expectActivityLogProof(
      "coding-runtime.operation.refused.emitted-line",
      formatActivityLogProofLine(line ?? {}),
    );
  });

  // The Workbench asks the person with the reason the refusal carries.
  it.each([
    ["spawn-refused", "blocked"],
    ["probe-waiting", "unanswered"],
    ["settled by another start", "unanswered"],
    ["followed by another start's block", "unanswered"],
    ["met by the launch itself", "unanswered"],
  ] as const)("names why a held start needs the person (%s)", async (outcome, reason) => {
    const session = pairedAppSession();
    const records: { readonly op: string }[] = [];
    const activityLog = { write: (event: { readonly op: string }) => void records.push(event) };
    const deps = runtime({ codingAppSessionChannel: session.channel, activityLog });
    const host = deps.codingRuntimeOrchestrator;
    if (host === undefined) throw new Error("Missing runtime host");
    resetUnguardedChoice();
    vi.spyOn(host, "start").mockImplementationOnce(() => {
      const refuse = (verdict: UnguardedOutcome, correlationId: string): void => {
        expect(() => {
          requireUnguardedRunChoice(verdict, correlationId, activityLog);
        }).toThrow(UnguardedChoiceRequiredError);
      };
      // The launch asks under the id of the run it belongs to.
      const launched = outcome === "met by the launch itself" ? { runId: "run-held" } : {};
      refuse(
        outcome === "spawn-refused" ? outcome : "probe-waiting",
        launched.runId ?? "start-corr-1",
      );
      if (outcome === "settled by another start") settleUnguardedRunQuestion();
      if (outcome === "followed by another start's block" || launched.runId !== undefined)
        refuse("spawn-refused", "start-corr-2");
      return Promise.resolve({
        ok: false,
        failureCode: "unprotected-choice-required",
        ...launched,
      });
    });
    const send = (): ReturnType<typeof handleCreateCodingRuntimeRun> =>
      handleCreateCodingRuntimeRun(
        context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "start-corr-1"),
        deps,
      );
    const refused = await send();
    // Any other refusal of the same request says nothing of the question.
    vi.spyOn(host, "start").mockResolvedValueOnce({
      ok: false,
      failureCode: "active-run-conflict",
    });
    expect((await send()).body).not.toHaveProperty("unprotectedReason");
    resetUnguardedChoice();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: { code: "CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED" },
      unprotectedReason: reason,
    });
    expect(records.find((event) => event.op === "coding-runtime.operation.refused")).toMatchObject({
      correlationId: "start-corr-1",
      errorKind: "conflict",
      extra: { operation: "start", reason: "unprotected-choice-required" },
    });
  });

  // #3603: a start refused because of the chosen model's window names that reason in the body the
  // Workbench reads; a refusal without one carries no reason key at all.
  it.each([
    [
      "model-context-window-insufficient",
      { modelRefusalReason: "model-context-window-insufficient" },
    ],
    ["model-verification-pending", { modelRefusalReason: "model-verification-pending" }],
    [undefined, {}],
  ] as const)(
    "returns the model refusal reason %s in the refused start's body",
    async (reason, extra) => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (
        deps.codingRuntimeOrchestrator as unknown as {
          start: (body: unknown) => Promise<Readonly<Record<string, unknown>>>;
        }
      ).start = () =>
        Promise.resolve({
          ok: false as const,
          failureCode: "model-unavailable",
          runId: "run-9",
          ...(reason === undefined ? {} : { modelRefusalReason: reason }),
        });
      const refused = await handleCreateCodingRuntimeRun(
        context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "start-corr-2"),
        deps,
      );
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({
        error: {
          code: "CODING_RUNTIME_MODEL_UNAVAILABLE",
          message: "Runtime request was rejected.",
          correlationId: "start-corr-2",
        },
        ...extra,
      });
    },
  );

  // The Workbench showed one repository while the server's active workspace was another: the
  // refusal reaches the browser as a 409 with its own closed code, never as a generic 400.
  it("answers a selection mismatch as a conflict with its own closed code and refusal line", async () => {
    const session = pairedAppSession();
    const records: Record<string, unknown>[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: unknown) => void records.push(event as never) },
    });
    (
      deps.codingRuntimeOrchestrator as unknown as {
        start: (body: unknown) => Promise<Readonly<Record<string, unknown>>>;
      }
    ).start = () =>
      Promise.resolve({ ok: false as const, failureCode: "workspace-selection-mismatch" });
    const refused = await handleCreateCodingRuntimeRun(
      context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "start-corr-mm"),
      deps,
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      error: {
        code: "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH",
        message: "Runtime request was rejected.",
        correlationId: "start-corr-mm",
      },
    });
    const line = records.find(
      (record) =>
        (record.extra as { reason?: string } | undefined)?.reason ===
        "workspace-selection-mismatch",
    );
    expect(line).toMatchObject({ correlationId: "start-corr-mm", errorKind: "conflict" });
  });

  // A window opened before an upgrade sends no repository. The refusal is a 409 with its own closed
  // code and a sentence that names the next step, which is all such a window can show.
  it("answers a start without a stated repository as a conflict that says to reload", async () => {
    const session = pairedAppSession();
    const records: Record<string, unknown>[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: unknown) => void records.push(event as never) },
    });
    (
      deps.codingRuntimeOrchestrator as unknown as {
        start: (body: unknown) => Promise<Readonly<Record<string, unknown>>>;
      }
    ).start = () =>
      Promise.resolve({ ok: false as const, failureCode: "expected-workspace-missing" });
    const refused = await handleCreateCodingRuntimeRun(
      context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie, "start-corr-ew"),
      deps,
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      error: {
        code: "CODING_RUNTIME_EXPECTED_WORKSPACE_MISSING",
        message: "This window is out of date. Reload this window, then start again.",
        correlationId: "start-corr-ew",
      },
    });
    const line = records.find(
      (record) =>
        (record.extra as { reason?: string } | undefined)?.reason === "expected-workspace-missing",
    );
    expect(line).toMatchObject({ correlationId: "start-corr-ew", errorKind: "conflict" });
  });

  it.each(["start", "retry"] as const)(
    "returns and logs an unsupported configured MCP surface on %s",
    async (operation) => {
      const session = pairedAppSession();
      const records: { readonly op: string }[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
      });
      const orchestrator = deps.codingRuntimeOrchestrator;
      if (orchestrator === undefined) throw new Error("Runtime fixture missing its orchestrator");
      vi.spyOn(orchestrator, operation).mockResolvedValue({
        ok: false,
        failureCode: "mcp-runtime-unsupported",
        runId: "refused-run",
      });
      const path = "/api/coding-workbench/runtime/runs";
      const retry = operation === "retry";
      const request = context(
        "{}",
        retry ? { runId: "run-1" } : {},
        retry ? `${path}/run-1/retry` : path,
        session.cookie,
        "mcp-refusal-corr",
      );
      const handle = retry ? handleCodingRuntimeRetry : handleCreateCodingRuntimeRun;
      const refused = await handle(request, deps);
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({
        error: {
          code: "CODING_RUNTIME_MCP_RUNTIME_UNSUPPORTED",
          message: "Runtime request was rejected.",
          correlationId: "mcp-refusal-corr",
        },
      });
      expect(records.filter((event) => event.op === "coding-runtime.operation.refused")).toEqual([
        expect.objectContaining({
          errorKind: "conflict",
          correlationId: "mcp-refusal-corr",
          extra: {
            completeness: "complete",
            loss: "none",
            operation,
            runId: "refused-run",
            reason: "mcp-runtime-unsupported",
          },
        }),
      ]);
    },
  );

  // A retry mints a NEW run against the predecessor named in the URL; when the runtime refuses it
  // after minting, every cause line is keyed to the new run. Keyed on the URL's predecessor, the
  // refusal line and the cause again shared no key (review of PR #3452).
  it("names the newly minted run, not the URL predecessor, on a refused retry", async () => {
    const session = pairedAppSession();
    const records: { readonly op: string }[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
    });
    (
      deps.codingRuntimeOrchestrator as unknown as {
        retry: (
          runId: string,
          body: unknown,
        ) => Promise<{ readonly ok: false; readonly failureCode: string; readonly runId: string }>;
      }
    ).retry = (predecessorRunId) =>
      Promise.resolve({
        ok: false as const,
        failureCode: "authority-resolution-failed",
        runId: `${predecessorRunId}-successor`,
      });
    const refused = await handleCodingRuntimeRetry(
      context(
        "{}",
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs/run-1/retry",
        session.cookie,
        "retry-corr-1",
      ),
      deps,
    );
    expect(refused).toMatchObject({ status: 403 });
    expect(records.filter((event) => event.op === "coding-runtime.operation.refused")).toEqual([
      expect.objectContaining({
        op: "coding-runtime.operation.refused",
        errorKind: "authority-denied",
        correlationId: "retry-corr-1",
        extra: {
          completeness: "complete",
          loss: "none",
          operation: "retry",
          runId: "run-1-successor",
          reason: "authority-resolution-failed",
        },
      }),
    ]);
    expectRequestLease(records, "retry-corr-1");
  });

  it("returns and logs the closed question-answer-rejected reason from the runtime", async () => {
    const session = pairedAppSession();
    const records: unknown[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: unknown) => void records.push(event) },
    });
    (
      deps.codingRuntimeOrchestrator as unknown as {
        answerQuestion: () => Promise<{
          readonly ok: false;
          readonly failureCode: "question-answer-rejected";
        }>;
      }
    ).answerQuestion = () =>
      Promise.resolve({ ok: false, failureCode: "question-answer-rejected" });

    const refused = await handleCodingRuntimeQuestionAnswer(
      context(
        JSON.stringify({
          requestId: "req-answer-rejected",
          expectedRevision: 2,
          questionId: "que_1",
          answers: [["free text"]],
        }),
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      deps,
    );

    expect(refused).toMatchObject({
      status: 400,
      body: { error: { code: "CODING_RUNTIME_QUESTION_ANSWER_REJECTED" } },
    });
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.operation.refused",
        errorKind: "invalid-request",
        extra: expect.objectContaining({
          operation: "answer",
          runId: "run-1",
          reason: "question-answer-rejected",
        }) as unknown,
      }),
    );
    expect(JSON.stringify(records)).not.toContain("free text");
  });

  it("#2478: serves the paired question list as the channel payload with the active session facet", async () => {
    const session = pairedAppSession();
    const listed = await handleCodingRuntimeQuestionList(
      context("{}", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    expect(listed).toEqual({ status: 200, body: { session: "active", questions: [] } });
  });

  it("#2478: an unpaired question list yields the one constant content-free projection before any run resolution", async () => {
    const session = pairedAppSession();
    const unpairedProjection = { status: 200, body: { session: "unpaired", questions: [] } };
    // Same constant shape for a live run, an unknown run, a missing runId, and even a server
    // composed without the runtime — the response never becomes an existence oracle (ADR-0141 D6).
    const cases: readonly [Record<string, string>, UiHandlerDeps][] = [
      [{ runId: "run-1" }, runtime({ codingAppSessionChannel: session.channel })],
      [{ runId: "run-9" }, runtime({ codingAppSessionChannel: session.channel })],
      [{}, runtime({ codingAppSessionChannel: session.channel })],
      [
        { runId: "run-1" },
        runtime({ codingAppSessionChannel: session.channel, codingRuntimeOrchestrator: undefined }),
      ],
      [{ runId: "run-1" }, runtime()],
    ];
    for (const [params, deps] of cases) {
      await expect(handleCodingRuntimeQuestionList(context("{}", params), deps)).resolves.toEqual(
        unpairedProjection,
      );
    }
  });

  // #3417: the operator's view of the approved skills of the run they are watching. The listing is
  // the closed, body-free record discovery reports the model; an unpaired browser sees the constant
  // re-pair projection instead, before any run is resolved (ADR-0141 D6).
  it("#3417: the paired skills route carries the run's approved skills with their readiness", async () => {
    const session = pairedAppSession();
    const listing = approvedSkillsFixture();

    const answered = await handleCodingRuntimeSkills(
      context("", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }, snapshot, undefined, listing),
    );

    expect(answered).toEqual({ status: 200, body: { session: "active", skills: listing } });
  });

  it("#3417: a paired run without a composed projection carries none, and an unknown run is not found", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });

    expect(
      await handleCodingRuntimeSkills(
        context("", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", session.cookie),
        deps,
      ),
    ).toEqual({ status: 200, body: { session: "active" } });
    expect(
      await handleCodingRuntimeSkills(
        context("", { runId: "run-404" }, "/api/coding-workbench/runtime/runs", session.cookie),
        deps,
      ),
    ).toMatchObject({ status: 404 });
  });

  it("#3417: an unpaired skills read yields the constant content-free projection", async () => {
    const unpairedProjection = { status: 200, body: { session: "unpaired" } };

    for (const params of [{ runId: "run-1" }, { runId: "run-404" }, {}]) {
      expect(
        await handleCodingRuntimeSkills(
          context("", params, "/api/coding-workbench/runtime/runs"),
          runtime({}, snapshot, undefined, approvedSkillsFixture()),
        ),
      ).toEqual(unpairedProjection);
    }
  });

  // ADR-0141 D2, #4698 review: the memory disclosure polls on its own, so its read never renews the
  // browser session; a session nobody acts in still reaches its idle deadline.
  it("reads a run's memories without renewing the browser session", async () => {
    let now = 0;
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry({ now: () => now, idleTtlMs: 100 }),
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("test pairing failed");
    const cookie = `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`;
    const deps = runtime({ codingAppSessionChannel: channel });
    const read = (): Promise<RouteResult> =>
      handleCodingRuntimeMemories(
        context("", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", cookie),
        deps,
      );
    now = 60;
    expect(await read()).toEqual({ status: 200, body: { session: "active", memories: [] } });
    now = 120;
    expect(await read()).toEqual({ status: 200, body: { session: "unpaired" } });
  });

  // MemoriaViva in the Workbench: memory text is the person's own content, so the list rides only
  // the paired app-session channel and an unpaired caller gets the constant payload first.
  it("lists a paired run's memories, refuses an unknown run and answers unpaired callers alike", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const route = "/api/coding-workbench/runtime/runs";

    expect(
      await handleCodingRuntimeMemories(
        context("", { runId: "run-1" }, route, session.cookie),
        deps,
      ),
    ).toEqual({ status: 200, body: { session: "active", memories: [] } });
    const entry = { memoryId: "memory-1", bodyExcerpt: "Use Prettier.", via: "recall" };
    const cut = runtime({ codingAppSessionChannel: session.channel });
    Object.assign(cut.codingRuntimeOrchestrator as object, {
      memoriesUsed: () => ({ memories: [entry], partial: true, unavailable: false }),
    });
    expect(
      await handleCodingRuntimeMemories(
        context("", { runId: "run-1" }, route, session.cookie),
        cut,
      ),
    ).toEqual({ status: 200, body: { session: "active", memories: [entry], partial: true } });
    // A run whose memory use the server no longer knows says so beside its empty list.
    const unknown = runtime({ codingAppSessionChannel: session.channel });
    Object.assign(unknown.codingRuntimeOrchestrator as object, {
      memoriesUsed: () => ({ memories: [], partial: false, unavailable: true }),
    });
    expect(
      await handleCodingRuntimeMemories(
        context("", { runId: "run-1" }, route, session.cookie),
        unknown,
      ),
    ).toEqual({ status: 200, body: { session: "active", memories: [], unavailable: true } });
    expect(
      await handleCodingRuntimeMemories(
        context("", { runId: "run-404" }, route, session.cookie),
        deps,
      ),
    ).toMatchObject({ status: 404 });
    for (const params of [{ runId: "run-1" }, { runId: "run-404" }, {}]) {
      expect(await handleCodingRuntimeMemories(context("", params, route), deps)).toEqual({
        status: 200,
        body: { session: "unpaired" },
      });
    }
  });

  it("#2387: the paired research route shows the operator the exact host and request line", async () => {
    const session = pairedAppSession();
    const reviewed = await handleCodingRuntimeResearch(
      context("", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );

    expect(reviewed).toEqual({
      status: 200,
      body: {
        session: "active",
        pending: {
          requestId: "research-approval-1",
          host: "nodejs.org",
          requestLine: "/docs/latest/api/stream.html backpressure",
          expiresAt: "2026-07-13T00:02:00.000Z",
        },
      },
    });
  });

  it("#2387: an unpaired research read yields the constant content-free projection, never the host", async () => {
    const session = pairedAppSession();
    const unpairedProjection = { status: 200, body: { session: "unpaired" } };
    // Same constant shape for a live run, an unknown run, a missing runId, and a server composed
    // without the runtime, so the response is not an existence oracle (ADR-0141 D6).
    const cases: readonly [Record<string, string>, UiHandlerDeps][] = [
      [{ runId: "run-1" }, runtime({ codingAppSessionChannel: session.channel })],
      [{ runId: "run-9" }, runtime({ codingAppSessionChannel: session.channel })],
      [{}, runtime({ codingAppSessionChannel: session.channel })],
      [
        { runId: "run-1" },
        runtime({ codingAppSessionChannel: session.channel, codingRuntimeOrchestrator: undefined }),
      ],
      [{ runId: "run-1" }, runtime()],
    ];
    for (const [params, deps] of cases) {
      const result = await handleCodingRuntimeResearch(context("", params), deps);
      expect(result).toEqual(unpairedProjection);
      expect(JSON.stringify(result.body)).not.toContain("nodejs.org");
    }
  });

  it("#2387: a paired read of an unknown run conceals existence instead of reporting no ask", async () => {
    const session = pairedAppSession();

    const result = await handleCodingRuntimeResearch(
      context("", { runId: "run-9" }, "/api/coding-workbench/runtime/runs", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );

    expect(result.status).toBe(404);
    expect(JSON.stringify(result.body)).not.toContain("nodejs.org");
  });

  describe("turn revert (B3, S04)", () => {
    const runPath = "/api/coding-workbench/runtime/runs/run-1/revert";

    it("passes the revert body and the request's correlation id to the orchestrator untouched", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      const body = { requestId: "req-1", expectedRevision: 2, action: "undo" };

      await expect(
        handleCodingRuntimeRevert(
          context(
            JSON.stringify(body),
            { runId: "run-1" },
            runPath,
            session.cookie,
            "revert-correlation-id-1",
          ),
          deps,
        ),
      ).resolves.toEqual({ status: 200, body: snapshot });

      const calls = deps as unknown as {
        __calls: unknown[];
        __correlationIds: (string | undefined)[];
      };
      expect(calls.__calls).toEqual([body]);
      expect(calls.__correlationIds).toEqual(["revert-correlation-id-1"]);
    });

    it("logs one body-free refusal naming the revert operation when the orchestrator refuses", async () => {
      const session = pairedAppSession();
      const records: unknown[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: unknown) => void records.push(event) },
      });
      (deps.codingRuntimeOrchestrator as unknown as { submitRevert: unknown }).submitRevert = () =>
        Promise.resolve({
          ok: false as const,
          failureCode: "invalid-intent" as const,
          revertRefusalReason: "files-changed" as const,
        });

      const refused = await handleCodingRuntimeRevert(
        context("{}", { runId: "run-1" }, runPath, session.cookie, "revert-correlation-id-2"),
        deps,
      );

      // The window learns why no file changed, so it says that instead of a refused start.
      expect(refused).toMatchObject({
        status: 400,
        body: { revertRefusalReason: "files-changed" },
      });
      expect(records).toMatchObject([
        {
          level: "warn",
          op: "coding-runtime.operation.refused",
          correlationId: "revert-correlation-id-2",
          errorKind: "invalid-request",
          extra: { operation: "revert", reason: "invalid-intent", runId: "run-1" },
        },
      ]);
    });

    it("conceals the run from a caller without an app session, reaching no orchestrator method", async () => {
      const { channel } = pairedAppSession();
      const spy = spyingRuntime(channel);

      const denied = await handleCodingRuntimeRevert(
        context("{}", { runId: "run-1" }, runPath),
        spy.deps,
      );

      expect(denied).toMatchObject({ status: 404 });
      expect(spy.invoked).toEqual([]);
    });

    it("shows the paired operator the counts behind the undo control, and no path", async () => {
      const session = pairedAppSession();

      const state = await handleCodingRuntimeRevertState(
        context("", { runId: "run-1" }, runPath, session.cookie),
        runtime({ codingAppSessionChannel: session.channel }),
      );

      expect(state).toEqual({
        status: 200,
        body: {
          session: "active",
          revert: { staged: true, fileCount: 2, additions: 12, deletions: 4 },
        },
      });
    });

    it.each([
      ["succeeded", 1],
      ["failed", 1],
      ["cancelled", 1],
      ["taken-over", 1],
      ["recovery-required", 1],
      ["running", 0],
      ["paused", 0],
      ["stopping", 0],
      ["awaiting-approval", 0],
    ] as const)("asks Git about a %s run %i times", async (state, asked) => {
      const session = pairedAppSession();
      const git = {
        state: "read",
        changed: true,
        uncommittedCount: 2,
        uncommittedBeforeCount: 0,
      } as const;
      const outcome = vi.fn((_runId: string) => Promise.resolve(git));
      const deps = runtime(
        { codingAppSessionChannel: session.channel, codingTurnGit: { outcome } },
        { ...snapshot, state },
      );

      const answer = await handleCodingRuntimeRevertState(
        context("", { runId: "run-1" }, runPath, session.cookie),
        deps,
      );

      expect(outcome.mock.calls).toEqual(asked === 1 ? [["run-1"]] : []);
      expect((answer.body as { git?: unknown }).git).toEqual(asked === 1 ? git : undefined);
    });

    it("keeps the Windows fallback for the legacy direct profile", () => {
      expect(codingUndoUnavailable("win32", "direct")).toBe("windows");
      expect(codingUndoUnavailable("darwin", "native")).toBeUndefined();
    });

    it("lets Windows native runs report the Undo reason for their own settled turn", () => {
      expect(
        codingUndoUnavailable("win32", productionOpenCodeToolProfile("win32")),
      ).toBeUndefined();
    });

    it.each(["win32", "darwin", "linux"] as const)(
      "uses run state to report Undo on %s",
      async (platform) => {
        const session = pairedAppSession();
        const deps = runtime({ codingAppSessionChannel: session.channel });
        (deps.codingRuntimeOrchestrator as unknown as { revertState: unknown }).revertState = () =>
          Promise.resolve(undefined);
        const actual = process.platform;
        Object.defineProperty(process, "platform", { value: platform });
        try {
          const answer = await handleCodingRuntimeRevertState(
            context("", { runId: "run-1" }, runPath, session.cookie),
            deps,
          );

          expect(answer).toEqual({ status: 200, body: { session: "active" } });
        } finally {
          Object.defineProperty(process, "platform", { value: actual });
        }
      },
    );

    it("relays a damaged Undo record without a competing restart", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      const revert = {
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
        unavailable: "undo-record-damaged",
      };
      (deps.codingRuntimeOrchestrator as unknown as { revertState: unknown }).revertState = () =>
        Promise.resolve(revert);
      const response = await handleCodingRuntimeRevertState(
        context("", { runId: "run-1" }, runPath, session.cookie),
        deps,
      );
      expect(response.body).toMatchObject({ session: "active", revert });
    });

    it("names a restart of Keiko beside the run, without counts nobody knows", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (deps.codingRuntimeOrchestrator as unknown as { revertState: unknown }).revertState = () =>
        Promise.resolve({
          staged: false,
          fileCount: 0,
          additions: 0,
          deletions: 0,
          unavailable: "keiko-restarted",
        });

      const answer = await handleCodingRuntimeRevertState(
        context("", { runId: "run-1" }, runPath, session.cookie),
        deps,
      );

      expect(answer).toEqual({
        status: 200,
        body: { session: "active", unavailable: "keiko-restarted" },
      });
    });

    it.each([
      ["changed files", { state: "read", changed: true }, "state-path-too-long"],
      ["changed nothing", { state: "read", changed: false }, undefined],
      [
        "committed too many files to list",
        { state: "uncounted", commit: {} },
        "state-path-too-long",
      ],
      ["left too many files to list", { state: "uncounted" }, undefined],
      ["cannot be read", { state: "unreadable" }, undefined],
      ["has no answer", undefined, undefined],
    ] as const)(
      "tells the window that no record was possible only when Git says the turn %s",
      (_name, git, unavailable) => {
        const counts = { staged: false, fileCount: 0, additions: 0, deletions: 0 };
        const state = { ...counts, unavailable: "no-record-possible" } as const;
        const answer = publicRevertState(
          state,
          git as CodingWorkbenchRuntimeGitOutcome | undefined,
        );
        expect(answer).toEqual(unavailable === undefined ? counts : { ...counts, unavailable });
      },
    );

    it("passes a proven reason on whatever Git says", () => {
      const state = {
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
        unavailable: "turn-not-recorded",
      } as const;
      expect(publicRevertState(state, undefined)).toEqual(state);
      expect(publicRevertState(undefined, undefined)).toBeUndefined();
    });

    it("reports no undo for a run the runtime cannot revert", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (deps.codingRuntimeOrchestrator as unknown as { revertState: unknown }).revertState = () =>
        Promise.resolve(undefined);

      await expect(
        handleCodingRuntimeRevertState(
          context("", { runId: "run-1" }, runPath, session.cookie),
          deps,
        ),
      ).resolves.toEqual({ status: 200, body: { session: "active" } });
    });

    it("answers an unpaired read with the constant projection whatever the run, asking the runtime nothing", async () => {
      const { channel } = pairedAppSession();
      const unpaired = { status: 200, body: { session: "unpaired" } };
      const spy = spyingRuntime(channel);
      const cases: readonly [Record<string, string>, UiHandlerDeps][] = [
        [{ runId: "run-1" }, spy.deps],
        [{ runId: "run-9" }, spy.deps],
        [{}, spy.deps],
        [{ runId: "run-1" }, runtime({ codingRuntimeOrchestrator: undefined })],
      ];
      for (const [params, deps] of cases) {
        await expect(handleCodingRuntimeRevertState(context("", params), deps)).resolves.toEqual(
          unpaired,
        );
      }
      expect(spy.invoked).toEqual([]);
    });

    it("conceals an unknown run from a paired read and reports an unconfigured runtime", async () => {
      const session = pairedAppSession();

      await expect(
        handleCodingRuntimeRevertState(
          context("", { runId: "run-9" }, runPath, session.cookie),
          runtime({ codingAppSessionChannel: session.channel }),
        ),
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        handleCodingRuntimeRevertState(
          context("", { runId: "run-1" }, runPath, session.cookie),
          runtime({
            codingAppSessionChannel: session.channel,
            codingRuntimeOrchestrator: undefined,
          }),
        ),
      ).resolves.toMatchObject({ status: 503 });
    });
  });

  it("keeps a failed live MCP listing distinct on the paired run channel", async () => {
    const session = pairedAppSession();
    const lifetime = new AbortController();
    const fetchListing = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json({ data: [{ name: "docs", status: { status: "connected" } }] }),
        ),
      );
    const run = {
      runId: "run-1",
      workspaceRoot: "/workspace",
      mcpAuthorizationLifetime: lifetime,
      mcp: { actions: new Map(), servers: new Map<string, { remote: boolean }>() },
      client: createOpenCodeV2HttpClient({
        endpoint: "http://127.0.0.1:1984",
        password: "fixture-password",
        fetch: fetchListing,
      }),
    };
    const listMcpServers = createOpenCodeMcpServerListing(
      { readyRun: (id) => (id === run.runId ? run : undefined), activityLog: undefined },
      "none",
    );
    const deps = runtime({ codingAppSessionChannel: session.channel });
    Object.assign(deps.codingRuntimeOrchestrator ?? {}, { listMcpServers });
    const path = "/api/coding-workbench/runtime/runs/run-1/mcp";
    const read = async (cookie: string | undefined = session.cookie) => {
      const response = await handleCodingRuntimeMcpServers(
        context("", { runId: run.runId }, path, cookie),
        deps,
      );
      expect(response.status).toBe(200);
      return parseCodingWorkbenchRuntimeMcpChannelPayload(response.body);
    };

    expect(await read("not-an-app-session")).toEqual({ session: "unpaired" });
    expect(await read()).toEqual({ session: "active" });
    expect(fetchListing).not.toHaveBeenCalled();
    run.mcp.servers.set("docs", { remote: false });
    const connected = {
      session: "active",
      servers: [{ name: "docs", status: "connected", authorization: "none" }],
    };
    expect(await read()).toEqual(connected);
    fetchListing.mockResolvedValueOnce(
      new Response("synthetic runtime status failure", { status: 503 }),
    );
    expect(await read()).toEqual({ session: "active", servers: "unavailable" });
    expect(await read()).toEqual(connected);
    lifetime.abort();
    expect(await read()).toEqual({ session: "active" });
    expect(fetchListing).toHaveBeenCalledTimes(3);
  });

  // C02 (ADR-0137 D10): the slash commands the run's runtime lists, for the composer's `/` menu.
  describe("slash commands", () => {
    const runPath = "/api/coding-workbench/runtime/runs/run-1/commands";

    it("shows the paired operator the names and descriptions the runtime lists", async () => {
      const session = pairedAppSession();

      await expect(
        handleCodingRuntimeCommands(
          context("", { runId: "run-1" }, runPath, session.cookie),
          runtime({ codingAppSessionChannel: session.channel }),
        ),
      ).resolves.toEqual({
        status: 200,
        body: {
          session: "active",
          commands: [{ name: "init", description: "guided AGENTS.md setup" }, { name: "review" }],
          // The subagents and skills a prompt may mention ride the same read (#3906).
          agents: [{ name: "general", description: "General-purpose agent" }],
          skills: [{ id: "review-method", name: "review-method" }],
        },
      });
    });

    it("threads the request correlation to the listing and reads no body", async () => {
      const session = pairedAppSession();
      const seen: (string | undefined)[] = [];
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (deps.codingRuntimeOrchestrator as unknown as { listCommands: unknown }).listCommands = (
        _runId: string,
        correlationId?: string,
      ) => {
        seen.push(correlationId);
        return Promise.resolve([]);
      };

      await handleCodingRuntimeCommands(
        context("", { runId: "run-1" }, runPath, session.cookie, "commands-correlation-id-1"),
        deps,
      );

      expect(seen).toEqual(["commands-correlation-id-1"]);
    });

    it("reports no commands for a run whose runtime offers none", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (deps.codingRuntimeOrchestrator as unknown as { listCommands: unknown }).listCommands = () =>
        Promise.resolve(undefined);
      (deps.codingRuntimeOrchestrator as unknown as { listMentions: unknown }).listMentions = () =>
        Promise.resolve(undefined);

      await expect(
        handleCodingRuntimeCommands(context("", { runId: "run-1" }, runPath, session.cookie), deps),
      ).resolves.toEqual({ status: 200, body: { session: "active" } });
    });

    it("answers an unpaired read with the constant projection whatever the run, asking the runtime nothing", async () => {
      const { channel } = pairedAppSession();
      const spy = spyingRuntime(channel);
      const cases: readonly [Record<string, string>, UiHandlerDeps][] = [
        [{ runId: "run-1" }, spy.deps],
        [{ runId: "run-9" }, spy.deps],
        [{}, spy.deps],
        [{ runId: "run-1" }, runtime({ codingRuntimeOrchestrator: undefined })],
      ];
      for (const [params, deps] of cases) {
        await expect(handleCodingRuntimeCommands(context("", params), deps)).resolves.toEqual({
          status: 200,
          body: { session: "unpaired" },
        });
      }
      expect(spy.invoked).toEqual([]);
    });

    it("conceals an unknown run from a paired read and reports an unconfigured runtime", async () => {
      const session = pairedAppSession();

      await expect(
        handleCodingRuntimeCommands(
          context("", { runId: "run-9" }, runPath, session.cookie),
          runtime({ codingAppSessionChannel: session.channel }),
        ),
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        handleCodingRuntimeCommands(
          context("", { runId: "run-1" }, runPath, session.cookie),
          runtime({
            codingAppSessionChannel: session.channel,
            codingRuntimeOrchestrator: undefined,
          }),
        ),
      ).resolves.toMatchObject({ status: 503 });
    });
  });

  // S07 (ADR-0137 D10): the messages sent into the running turn that the runtime has not taken yet.
  describe("pending messages of the running turn", () => {
    const runPath = "/api/coding-workbench/runtime/runs/run-1/inbox";
    const body = {
      requestId: "req-1",
      expectedRevision: 2,
      action: "cancel",
      itemId: "msg_item_1",
    };

    it("passes the action body and the request's correlation id to the orchestrator untouched", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });

      await expect(
        handleCodingRuntimeInboxAction(
          context(
            JSON.stringify(body),
            { runId: "run-1" },
            runPath,
            session.cookie,
            "inbox-correlation-id-1",
          ),
          deps,
        ),
      ).resolves.toEqual({ status: 200, body: snapshot });

      const calls = deps as unknown as {
        __calls: unknown[];
        __correlationIds: (string | undefined)[];
      };
      expect(calls.__calls).toEqual([body]);
      expect(calls.__correlationIds).toEqual(["inbox-correlation-id-1"]);
    });

    it("logs one body-free refusal naming the inbox operation when the orchestrator refuses", async () => {
      const session = pairedAppSession();
      const records: unknown[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: unknown) => void records.push(event) },
      });
      (
        deps.codingRuntimeOrchestrator as unknown as { submitInboxAction: unknown }
      ).submitInboxAction = () =>
        Promise.resolve({ ok: false as const, failureCode: "invalid-intent" as const });

      const refused = await handleCodingRuntimeInboxAction(
        context(
          JSON.stringify(body),
          { runId: "run-1" },
          runPath,
          session.cookie,
          "inbox-correlation-id-2",
        ),
        deps,
      );

      expect(refused).toMatchObject({ status: 400 });
      expect(records).toMatchObject([
        {
          level: "warn",
          op: "coding-runtime.operation.refused",
          correlationId: "inbox-correlation-id-2",
          errorKind: "invalid-request",
          extra: { operation: "inbox", reason: "invalid-intent", runId: "run-1" },
        },
      ]);
      expect(JSON.stringify(records)).not.toContain("msg_item_1");
    });

    it("conceals the run from a caller without an app session, reaching no orchestrator method", async () => {
      const { channel } = pairedAppSession();
      const spy = spyingRuntime(channel);

      const denied = await handleCodingRuntimeInboxAction(
        context(JSON.stringify(body), { runId: "run-1" }, runPath),
        spy.deps,
      );

      expect(denied).toMatchObject({ status: 404 });
      expect(spy.invoked).toEqual([]);
    });

    it("caps an action body at 64KB", async () => {
      const session = pairedAppSession();
      const spy = spyingRuntime(session.channel);

      await expect(
        handleCodingRuntimeInboxAction(
          context(
            JSON.stringify({ ...body, padding: "x".repeat(64 * 1024 + 1) }),
            { runId: "run-1" },
            runPath,
            session.cookie,
          ),
          spy.deps,
        ),
      ).resolves.toMatchObject({ status: 413 });
      expect(spy.invoked).toEqual([]);
    });

    it("shows the paired operator the pending messages with their delivery and preview, and nothing else", async () => {
      const session = pairedAppSession();

      await expect(
        handleCodingRuntimeInbox(
          context("", { runId: "run-1" }, runPath, session.cookie),
          runtime({ codingAppSessionChannel: session.channel }),
        ),
      ).resolves.toEqual({
        status: 200,
        body: {
          session: "active",
          items: [
            { itemId: "msg_item_1", delivery: "steer", preview: "Use the new logger" },
            { itemId: "msg_item_2", delivery: "queue", preview: "Then update the docs" },
          ],
        },
      });
    });

    it("threads the request correlation to the listing and reads no body", async () => {
      const session = pairedAppSession();
      const seen: (string | undefined)[] = [];
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (deps.codingRuntimeOrchestrator as unknown as { listInbox: unknown }).listInbox = (
        _runId: string,
        correlationId?: string,
      ) => {
        seen.push(correlationId);
        return Promise.resolve([]);
      };

      await expect(
        handleCodingRuntimeInbox(
          context("", { runId: "run-1" }, runPath, session.cookie, "inbox-correlation-id-3"),
          deps,
        ),
      ).resolves.toEqual({ status: 200, body: { session: "active", items: [] } });

      expect(seen).toEqual(["inbox-correlation-id-3"]);
    });

    it("reports no inbox for a run whose runtime offers none", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      (deps.codingRuntimeOrchestrator as unknown as { listInbox: unknown }).listInbox = () =>
        Promise.resolve(undefined);

      await expect(
        handleCodingRuntimeInbox(context("", { runId: "run-1" }, runPath, session.cookie), deps),
      ).resolves.toEqual({ status: 200, body: { session: "active" } });
    });

    it("answers an unpaired read with the constant projection whatever the run, asking the runtime nothing", async () => {
      const { channel } = pairedAppSession();
      const spy = spyingRuntime(channel);
      const cases: readonly [Record<string, string>, UiHandlerDeps][] = [
        [{ runId: "run-1" }, spy.deps],
        [{ runId: "run-9" }, spy.deps],
        [{}, spy.deps],
        [{ runId: "run-1" }, runtime({ codingRuntimeOrchestrator: undefined })],
      ];
      for (const [params, deps] of cases) {
        await expect(handleCodingRuntimeInbox(context("", params), deps)).resolves.toEqual({
          status: 200,
          body: { session: "unpaired" },
        });
      }
      expect(spy.invoked).toEqual([]);
    });

    it("conceals an unknown run from a paired read and reports an unconfigured runtime", async () => {
      const session = pairedAppSession();

      await expect(
        handleCodingRuntimeInbox(
          context("", { runId: "run-9" }, runPath, session.cookie),
          runtime({ codingAppSessionChannel: session.channel }),
        ),
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        handleCodingRuntimeInbox(
          context("", { runId: "run-1" }, runPath, session.cookie),
          runtime({
            codingAppSessionChannel: session.channel,
            codingRuntimeOrchestrator: undefined,
          }),
        ),
      ).resolves.toMatchObject({ status: 503 });
    });
  });

  it("#2802: the paired approval-review route shows the operator the files the change would write", async () => {
    const session = pairedAppSession();

    const reviewed = await handleCodingRuntimeApprovalReview(
      context(
        "",
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs/run-1/approval-review",
        session.cookie,
      ),
      runtime({ codingAppSessionChannel: session.channel }),
    );

    expect(reviewed).toEqual({
      status: 200,
      body: {
        session: "active",
        pending: {
          requestId: "permission-7",
          paths: ["src/alpha.ts", "src/beta.ts"],
          pathsTruncated: false,
          fileCount: 2,
          addedLines: 12,
          deletedLines: 4,
        },
      },
    });
  });

  it("#2802: an unpaired approval-review read yields the constant projection, never a path", async () => {
    const session = pairedAppSession();
    const unpairedProjection = { status: 200, body: { session: "unpaired" } };
    // Same constant shape for a live run, an unknown run, a missing runId, and a server composed
    // without the runtime, so the response is not an existence oracle (ADR-0141 D6).
    const cases: readonly [Record<string, string>, UiHandlerDeps][] = [
      [{ runId: "run-1" }, runtime({ codingAppSessionChannel: session.channel })],
      [{ runId: "run-9" }, runtime({ codingAppSessionChannel: session.channel })],
      [{}, runtime({ codingAppSessionChannel: session.channel })],
      [
        { runId: "run-1" },
        runtime({ codingAppSessionChannel: session.channel, codingRuntimeOrchestrator: undefined }),
      ],
      [{ runId: "run-1" }, runtime()],
    ];
    for (const [params, deps] of cases) {
      const result = await handleCodingRuntimeApprovalReview(context("", params), deps);
      expect(result).toEqual(unpairedProjection);
      expect(JSON.stringify(result.body)).not.toContain("src/alpha.ts");
    }
  });

  it("#2802: a paired review of an unknown run conceals existence instead of reporting no review", async () => {
    const session = pairedAppSession();

    const result = await handleCodingRuntimeApprovalReview(
      context(
        "",
        { runId: "run-9" },
        "/api/coding-workbench/runtime/runs/run-9/approval-review",
        session.cookie,
      ),
      runtime({ codingAppSessionChannel: session.channel }),
    );

    expect(result.status).toBe(404);
    expect(JSON.stringify(result.body)).not.toContain("src/alpha.ts");
  });

  it("serves an exact generic description proposal only over the paired run channel", async () => {
    const session = pairedAppSession();
    const path = `/api/coding-workbench/runtime/runs/run-1/description-draft?proposalId=proposal-1&snapshotDigest=${"b".repeat(64)}`;
    const reviewed = await handleCodingRuntimeDescriptionDraft(
      context("", { runId: "run-1" }, path, session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    expect(reviewed).toMatchObject({
      status: 200,
      body: {
        outcome: "draft",
        draft: { proposalId: "proposal-1", artifact: { markdown: "## Exact generic draft" } },
      },
    });
    const denied = await handleCodingRuntimeDescriptionDraft(
      context("", { runId: "run-1" }, path),
      runtime(),
    );
    expect(denied.status).toBe(404);
  });

  it("#2802: the content-free status and run projections never carry a reviewable path", async () => {
    const session = pairedAppSession();
    const status = await handleCodingRuntimeStatus(
      context("", {}, "/api/coding-workbench/runtime/status", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    const run = await handleGetCodingRuntimeRun(
      context("", { runId: "run-1" }, "/api/coding-workbench/runtime/runs/run-1", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );

    for (const body of [status.body, run.body]) {
      expect(JSON.stringify(body)).not.toContain("src/alpha.ts");
      expect(JSON.stringify(body)).not.toContain("src/beta.ts");
    }
  });

  it("#2387: the content-free status projection never carries the pending research destination", async () => {
    const status = await handleCodingRuntimeStatus(context(""), runtime());

    expect(JSON.stringify(status.body)).not.toContain("nodejs.org");
    expect(JSON.stringify(status.body)).not.toContain("backpressure");
  });

  it("#2644: rejects caller-controlled status selectors instead of ignoring the request", async () => {
    const status = await handleCodingRuntimeStatus(
      context("", {}, "/api/coding-workbench/runtime/status?include=research"),
      runtime(),
    );

    expect(status).toMatchObject({
      status: 400,
      body: { error: { code: "CODING_RUNTIME_INVALID_INTENT" } },
    });
    expect(JSON.stringify(status.body)).not.toContain("research");
  });

  it("#2644: serves an approved research host only over the paired research channel", async () => {
    const session = pairedAppSession();
    const approvedHost = "approved.example.org";
    const runningSnapshot: CodingWorkbenchRuntimeSnapshot = {
      ...snapshot,
      state: "running",
    };
    const grant = {
      grantId: "grant-1",
      domains: [approvedHost],
      expiresAt: "2026-07-13T00:03:00.000Z",
    };
    const withoutGrant = await handleCodingRuntimeStatus(
      context(""),
      runtime({ codingAppSessionChannel: session.channel }, runningSnapshot),
    );
    const unpairedWithGrant = await handleCodingRuntimeStatus(
      context(""),
      runtime({ codingAppSessionChannel: session.channel }, runningSnapshot, grant),
    );
    const pairedStatus = await handleCodingRuntimeStatus(
      context("", {}, "/api/coding-workbench/runtime/status", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }, runningSnapshot, grant),
    );
    const unpairedResearch = await handleCodingRuntimeResearch(
      context("", { runId: "run-1" }),
      runtime({ codingAppSessionChannel: session.channel }, runningSnapshot, grant),
    );
    const pairedResearch = await handleCodingRuntimeResearch(
      context(
        "",
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs/run-1/research",
        session.cookie,
      ),
      runtime({ codingAppSessionChannel: session.channel }, runningSnapshot, grant),
    );

    expect(unpairedWithGrant).toEqual(withoutGrant);
    expect(pairedStatus).toEqual(withoutGrant);
    expect(unpairedResearch).toEqual({ status: 200, body: { session: "unpaired" } });
    expect(pairedResearch).toEqual({
      status: 200,
      body: {
        session: "active",
        pending: {
          requestId: "research-approval-1",
          host: "nodejs.org",
          requestLine: "/docs/latest/api/stream.html backpressure",
          expiresAt: "2026-07-13T00:02:00.000Z",
        },
        grant,
      },
    });
  });

  it("#2478: unpaired question mutations receive the existence-concealing not-found result", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    for (const handler of [handleCodingRuntimeQuestionAnswer, handleCodingRuntimeQuestionReject]) {
      const denied = await handler(context("{}", { runId: "run-1" }), deps);
      const unknownRun = await handler(
        context("{}", { runId: "run-9" }, "/api/coding-workbench/runtime/runs", session.cookie),
        deps,
      );
      // Byte-identical to the unknown-run response: a probe cannot tell "not paired" apart.
      expect(denied).toEqual(unknownRun);
      expect(denied.status).toBe(404);
    }
  });

  it("#2478: a rotated-away or revoked cookie loses the question read authority", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    session.channel?.signOut(session.cookie.split("=")[1]);
    await expect(
      handleCodingRuntimeQuestionList(
        context("{}", { runId: "run-1" }, "/api/coding-workbench/runtime/runs", session.cookie),
        deps,
      ),
    ).resolves.toEqual({ status: 200, body: { session: "unpaired", questions: [] } });
  });

  // The Workbench reads readiness often; a message window that stands in PowerShell's place may open once
  // per opened Workbench, not once per read.
  it("lets a silent Windows PowerShell be asked again only by the first read after opening", async () => {
    const read = (query: string): Promise<{ readonly status: number }> =>
      handleCodingRuntimeReadiness(
        context(
          "",
          {},
          `/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding${query}`,
        ),
        runtime({ codingRuntimeOrchestrator: undefined }),
      );
    const host = windowsPowerShellHost("powershell.exe");
    host.endedWithoutAnswer();
    for (const [query, status] of [
      ["", 200],
      ["&opened=false", 400],
      ["&opened=1&opened=1", 400],
    ] as const) {
      expect((await read(query)).status).toBe(status);
      expect(host.refusal).toBe("refused-earlier");
    }
    expect((await read("&opened=1")).status).toBe(200);
    expect(host.refusal).toBeUndefined();
  });

  it("projects only server-owned readiness facts and computes the effective mode fail-closed", async () => {
    const result = await handleCodingRuntimeReadiness(
      context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=autonomous-delivery"),
      runtime({
        // #2475: readiness reports the coding-runtime ceiling — the same knob the mint clamp
        // enforces — never the separate autonomous-delivery ceiling.
        codingRuntimeDeploymentCeiling: "supervised-coding",
        autonomousDeliveryDeploymentCeiling: "autonomous-delivery",
        codingRuntimeHostQualified: true,
        // No live run: the effective mode is the plain ceiling clamp.
        codingRuntimeOrchestrator: undefined,
      }),
    );

    expect(result).toEqual({
      status: 200,
      body: {
        schemaVersion: "1",
        requestedMode: "autonomous-delivery",
        deploymentCeiling: "supervised-coding",
        effectiveMode: "supervised-coding",
        runtimeAvailable: true,
        // ADR-0163 D9 fail-closed default: this deps fixture threads NO evidence class, and an
        // unthreaded path must degrade to the weak value, never silently to a verified claim.
        runtimeEvidenceClass: "functional-not-platform-qualified",
        // No tool profile is threaded either: the agents default to the baseline, never to plan.
        selectableAgents: ["build"],
        // ...and the prompt inputs default to none: no delivery, no references, no commands.
        promptInputs: { delivery: false, references: false, commands: false, mentions: false },
        // ...and an unthreaded profile is never reported as native (#4068 W12).
        toolProfile: "mapped",
        // ...and serves no Pods or configured MCP servers, so the Workbench offers none.
        podTools: false,
        configuredMcpSelection: "unavailable",
      },
    });
    const serialized = JSON.stringify(result.body);
    for (const forbidden of ["workspace", "authority", "endpoint", "credential", "path"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("computes the selectable agents from the composed OpenCode tool profile (#3897)", async () => {
    const selectable = async (overrides: Partial<Record<string, unknown>>): Promise<unknown> => {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
        runtime({ codingRuntimeOrchestrator: undefined, ...overrides }),
      );
      return (result.body as { selectableAgents?: unknown }).selectableAgents;
    };
    const registry = (toolProfile: string): Record<string, unknown> => ({
      openCodeGatewayReadinessRegistry: { toolProfile },
    });

    // A qualified Windows deployment advertises read-only Plan on the direct profile.
    const windows = {
      codingRuntimeHostQualified: true,
      codingRuntimePortableTarget: "windows-x64",
    };
    expect(await selectable({ ...windows, ...registry("direct") })).toEqual(["build", "plan"]);
    expect(await selectable({ ...windows, ...registry("code-mode") })).toEqual(["build"]);
    expect(await selectable(windows)).toEqual(["build"]);
    expect(
      await selectable({ ...windows, ...registry("direct"), codingRuntimeHostQualified: false }),
    ).toEqual(["build"]);
    expect(
      await selectable({
        ...windows,
        ...registry("direct"),
        codingRuntimePortableTarget: "linux-x64",
      }),
    ).toEqual(["build"]);
    expect(await selectable({ codingRuntimeHostQualified: true, ...registry("native") })).toEqual([
      "build",
      "plan",
    ]);
    for (const profile of ["direct", "code-mode"]) {
      expect(await selectable({ codingRuntimeHostQualified: true, ...registry(profile) })).toEqual([
        "build",
      ]);
    }
    // No composed registry (unqualified host, or an unthreaded dependency) fails closed to build.
    expect(await selectable({ codingRuntimeHostQualified: true })).toEqual(["build"]);
    expect(await selectable({ codingRuntimeHostQualified: false })).toEqual(["build"]);
    // A registry that does not state a profile is not a native one.
    expect(
      await selectable({ codingRuntimeHostQualified: true, openCodeGatewayReadinessRegistry: {} }),
    ).toEqual(["build"]);
  });

  // #4698 review: the picker offers Pods only where the resolver would bind them.
  it("offers Knowledge alone on the qualified Windows mapped relay", async () => {
    const read = async (
      target: string,
      profile: string | undefined,
      qualified: boolean,
      selection: string,
    ): Promise<unknown> => {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
        runtime({
          codingRuntimeOrchestrator: undefined,
          codingRuntimeHostQualified: qualified,
          codingRuntimePortableTarget: target,
          codingRuntimeConfiguredMcpSelection: selection,
          openCodeGatewayReadinessRegistry: { toolProfile: profile },
        }),
      );
      return result.body;
    };
    expect(await read("windows-x64", "direct", true, "explicit")).toMatchObject({
      podTools: false,
      knowledgePodTools: true,
    });
    for (const [target, profile, qualified, selection] of [
      ["windows-x64", undefined, true, "explicit"],
      ["windows-x64", "code-mode", true, "explicit"],
      ["windows-x64", "direct", false, "explicit"],
      ["windows-x64", "direct", true, "unavailable"],
      ["macos-arm64", "direct", true, "explicit"],
    ] as const) {
      expect(await read(target, profile, qualified, selection)).not.toHaveProperty(
        "knowledgePodTools",
      );
    }
  });

  it("reports Pod tools only for the native profile", async () => {
    const podTools = async (overrides: Partial<Record<string, unknown>>): Promise<unknown> => {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
        runtime({ codingRuntimeOrchestrator: undefined, ...overrides }),
      );
      return (result.body as { podTools?: unknown }).podTools;
    };
    const registry = (toolProfile: string): Record<string, unknown> => ({
      codingRuntimeHostQualified: true,
      openCodeGatewayReadinessRegistry: { toolProfile },
    });
    expect(await podTools(registry("native"))).toBe(true);
    for (const profile of ["direct", "code-mode"])
      expect(await podTools(registry(profile))).toBe(false);
    expect(await podTools({ codingRuntimeHostQualified: true })).toBe(false);
  });

  it.each(["implicit", "explicit", "unavailable"] as const)(
    "reports %s configured MCP selection from the qualified backend",
    async (configuredMcpSelection) => {
      const read = async (overrides: Partial<Record<string, unknown>>): Promise<unknown> => {
        const result = await handleCodingRuntimeReadiness(
          context(
            "",
            {},
            "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding",
          ),
          runtime({ codingRuntimeOrchestrator: undefined, ...overrides }),
        );
        return result.body;
      };
      const mode = { codingRuntimeConfiguredMcpSelection: configuredMcpSelection };
      expect(await read({ codingRuntimeHostQualified: true, ...mode })).toMatchObject({
        configuredMcpSelection,
      });
      expect(await read({ codingRuntimeHostQualified: false, ...mode })).not.toHaveProperty(
        "configuredMcpSelection",
      );
      expect(await read({ codingRuntimeHostQualified: true })).toMatchObject({
        configuredMcpSelection: "unavailable",
      });
    },
  );

  it("reports the composed tool profile and never labels a mapped one native (#4068 W12)", async () => {
    const toolProfile = async (overrides: Partial<Record<string, unknown>>): Promise<unknown> => {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
        runtime({ codingRuntimeOrchestrator: undefined, ...overrides }),
      );
      return (result.body as { toolProfile?: unknown }).toolProfile;
    };
    const registry = (profile: string): Record<string, unknown> => ({
      openCodeGatewayReadinessRegistry: { toolProfile: profile },
    });
    expect(await toolProfile({ codingRuntimeHostQualified: true, ...registry("native") })).toBe(
      "native",
    );
    for (const profile of ["direct", "code-mode"]) {
      expect(await toolProfile({ codingRuntimeHostQualified: true, ...registry(profile) })).toBe(
        "mapped",
      );
    }
    expect(await toolProfile({ codingRuntimeHostQualified: true })).toBe("mapped");
  });

  it("computes the prompt inputs from the composed OpenCode tool profile (ADR-0137 D10)", async () => {
    const promptInputs = async (overrides: Partial<Record<string, unknown>>): Promise<unknown> => {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
        runtime({ codingRuntimeOrchestrator: undefined, ...overrides }),
      );
      return (result.body as { promptInputs?: unknown }).promptInputs;
    };
    const registry = (toolProfile: string): Record<string, unknown> => ({
      openCodeGatewayReadinessRegistry: { toolProfile },
    });

    // Only the native service can steer, queue and read a referenced file under its own policy.
    // The same holds for the runtime's slash commands.
    expect(await promptInputs({ codingRuntimeHostQualified: true, ...registry("native") })).toEqual(
      {
        delivery: true,
        references: true,
        commands: true,
        mentions: true,
      },
    );
    for (const profile of ["direct", "code-mode"]) {
      expect(
        await promptInputs({ codingRuntimeHostQualified: true, ...registry(profile) }),
      ).toEqual({
        delivery: false,
        references: false,
        commands: false,
        mentions: false,
      });
    }
    // No composed registry fails closed to nothing, and so does one that states no profile.
    expect(await promptInputs({ codingRuntimeHostQualified: true })).toEqual({
      delivery: false,
      references: false,
      commands: false,
      mentions: false,
    });
    expect(
      await promptInputs({
        codingRuntimeHostQualified: true,
        openCodeGatewayReadinessRegistry: {},
      }),
    ).toEqual({ delivery: false, references: false, commands: false, mentions: false });
  });

  it("serves a readiness payload the shared contract validator accepts", async () => {
    for (const toolProfile of ["native", "direct"]) {
      for (const codingRuntimeHostQualified of [true, false]) {
        const result = await handleCodingRuntimeReadiness(
          context(
            "",
            {},
            "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding",
          ),
          runtime({
            codingRuntimeOrchestrator: undefined,
            codingRuntimeHostQualified,
            openCodeGatewayReadinessRegistry: { toolProfile },
          }),
        );
        expect(validateCodingWorkbenchRuntimeReadiness(result.body)).toMatchObject({ ok: true });
      }
    }
  });

  // #3904 AC4: the Workbench shows what runs, so readiness carries only the version the
  // activation verified, and never one for a runtime that is not available.
  it("reports the activated runtime's version facts only while the runtime is available", async () => {
    const runtimeVersion = { opencode: "2.0.10", pinned: "2.1.4", origin: "npm-runtime-package" };
    const read = async (
      overrides: Partial<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> =>
      (
        await handleCodingRuntimeReadiness(
          context(
            "",
            {},
            "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding",
          ),
          runtime({ codingRuntimeOrchestrator: undefined, ...overrides }),
        )
      ).body as Record<string, unknown>;

    const available = await read({
      codingRuntimeHostQualified: true,
      codingRuntimeVersion: runtimeVersion,
    });
    expect(available.runtimeVersion).toEqual(runtimeVersion);
    expect(validateCodingWorkbenchRuntimeReadiness(available)).toMatchObject({ ok: true });
    expect(await read({ codingRuntimeHostQualified: true })).not.toHaveProperty("runtimeVersion");
    const unavailable = await read({
      codingRuntimeHostQualified: false,
      codingRuntimeVersion: runtimeVersion,
    });
    expect(unavailable).not.toHaveProperty("runtimeVersion");
    expect(validateCodingWorkbenchRuntimeReadiness(unavailable)).toMatchObject({ ok: true });
  });

  it("names the precise unavailable reason exactly while the runtime host is unqualified", async () => {
    const unavailable = await handleCodingRuntimeReadiness(
      context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
      runtime({
        codingRuntimeHostQualified: false,
        codingRuntimeUnavailableReason: "payload-tampered",
        codingRuntimeOrchestrator: undefined,
      }),
    );
    expect(unavailable).toMatchObject({
      status: 200,
      body: { runtimeAvailable: false, runtimeUnavailableReason: "payload-tampered" },
    });

    const fallback = await handleCodingRuntimeReadiness(
      context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
      runtime({ codingRuntimeHostQualified: false, codingRuntimeOrchestrator: undefined }),
    );
    expect(fallback).toMatchObject({
      status: 200,
      body: { runtimeAvailable: false, runtimeUnavailableReason: "runtime-unqualified" },
    });

    const available = await handleCodingRuntimeReadiness(
      context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding"),
      runtime({ codingRuntimeHostQualified: true, codingRuntimeOrchestrator: undefined }),
    );
    expect(
      (available.body as { runtimeUnavailableReason?: string }).runtimeUnavailableReason,
    ).toBeUndefined();
  });

  // #2386 regression, strengthened by the 0.3.0 release audit: the server-confirmed effective mode
  // is anchored to the LIVE run. Requesting a wider mode while a supervised run is live must keep
  // confirming the run's own posture — the original invariant, unchanged.
  //
  // The audit found the NARROWING direction lies in exactly the same way: a narrowing selection
  // that no Resume accepted does not change the envelope, so confirming `governed-assist` for a
  // paused run minted as `supervised-coding` told the operator the run holds LESS authority than
  // the tool facade actually enforces. Both directions are pinned for every state in which a run
  // still holds a minted envelope. A Resume that the authority service accepts under a narrower
  // mode does narrow the envelope; the next test pins that the answer follows it.
  it("anchors the confirmed effective mode to the live run's minted envelope", async () => {
    const liveStatus = (state: string): unknown => ({
      ...snapshot,
      state,
      requestedMode: "supervised-coding",
      allowedMode: "supervised-coding",
    });
    const readiness = async (state: string, requestedMode: string): Promise<unknown> => {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, `/api/coding-workbench/runtime/readiness?requestedMode=${requestedMode}`),
        runtime({
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
          codingRuntimeHostQualified: true,
          codingRuntimeOrchestrator: { status: () => liveStatus(state) },
        }),
      );
      // U-37: whatever the server confirms must be accepted by the browser's own contract check.
      expect(validateCodingWorkbenchRuntimeReadiness(result.body)).toMatchObject({ ok: true });
      if (state === "recovery-required") expect(result.body).not.toHaveProperty("liveRunAnchored");
      else expect(result.body).toMatchObject({ liveRunAnchored: true });
      return (result.body as { effectiveMode?: string }).effectiveMode;
    };

    for (const state of [
      "starting",
      "ready",
      "running",
      "awaiting-approval",
      "paused",
      "stopping",
    ]) {
      // Widening past the live run is never confirmed — not even while paused.
      expect(await readiness(state, "autonomous-delivery")).toBe("supervised-coding");
      // Neither is narrowing: the live envelope still grants supervised-coding.
      expect(await readiness(state, "governed-assist")).toBe("supervised-coding");
    }
    // A run holding no envelope confirms what the next mint will actually clamp the request to.
    expect(await readiness("recovery-required", "governed-assist")).toBe("governed-assist");
    expect(await readiness("recovery-required", "autonomous-delivery")).toBe("autonomous-delivery");
  });

  // #4698 lab audit: a run started broad and resumed under a narrower mode holds only that mode.
  // The answer reads the run's last allowed mode, never the broader mode it was started with.
  it("confirms the narrower mode a Resume left a live run with", async () => {
    const resumedNarrower = {
      ...snapshot,
      state: "running",
      requestedMode: "autonomous-delivery",
      allowedMode: "governed-assist",
    };
    for (const requestedMode of ["autonomous-delivery", "supervised-coding", "governed-assist"]) {
      const result = await handleCodingRuntimeReadiness(
        context("", {}, `/api/coding-workbench/runtime/readiness?requestedMode=${requestedMode}`),
        runtime({
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
          codingRuntimeHostQualified: true,
          codingRuntimeOrchestrator: { status: () => resumedNarrower },
        }),
      );
      expect(result.body).toMatchObject({
        effectiveMode: "governed-assist",
        liveRunAnchored: true,
      });
    }
  });

  it("keeps readiness independently available when the runtime is absent and rejects malformed modes", async () => {
    const unavailable = await handleCodingRuntimeReadiness(
      context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist"),
      runtime({ codingRuntimeOrchestrator: undefined, codingRuntimeEventHub: undefined }),
    );
    expect(unavailable).toMatchObject({
      status: 200,
      body: {
        requestedMode: "governed-assist",
        deploymentCeiling: "governed-assist",
        effectiveMode: "governed-assist",
        runtimeAvailable: false,
      },
    });

    for (const path of [
      "/api/coding-workbench/runtime/readiness",
      "/api/coding-workbench/runtime/readiness?requestedMode=nope",
      "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist&extra=forged",
      "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist&requestedMode=supervised-coding",
    ]) {
      expect(await handleCodingRuntimeReadiness(context("", {}, path), runtime())).toMatchObject({
        status: 400,
        body: { error: { code: "CODING_RUNTIME_INVALID_INTENT" } },
      });
    }
  });

  it("kicks off the shared supervisor check only on a Workbench open", async () => {
    const warm = vi.fn();
    const deps = runtime({
      codingRuntimeHostQualified: true,
      codingRuntimeWarmWindowsSupervisor: warm,
    });
    const path = "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist";
    await expect(handleCodingRuntimeReadiness(context("", {}, path), deps)).resolves.toMatchObject({
      status: 200,
    });
    expect(warm).not.toHaveBeenCalled();
    const opening = context("", {}, path + "&opened=1", undefined, "workbench-open");
    await expect(handleCodingRuntimeReadiness(opening, deps)).resolves.toMatchObject({
      status: 200,
    });
    expect(warm).toHaveBeenCalledExactlyOnceWith("workbench-open");
  });

  it("reports the runtime unavailable when lifecycle collaborators exist without a qualified host", async () => {
    const result = await handleCodingRuntimeReadiness(
      context("", {}, "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist"),
      runtime(),
    );

    expect(result).toMatchObject({
      status: 200,
      body: { runtimeAvailable: false },
    });
  });

  // #4271: a client that hung up mid-start gave the start up, and one that got its answer did not.
  it("tells the orchestrator when the start's client hung up, and not otherwise", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const request = (): RouteContext =>
      context(
        '{"requestId":"r","taskIntent":"private","requestedMode":"governed-assist"}',
        {},
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      );
    const start = vi.fn((_body: unknown, _correlationId?: string, _abandoned?: AbortSignal) =>
      Promise.resolve({ ok: true as const, snapshot }),
    );
    Object.assign(deps.codingRuntimeOrchestrator as object, { start });
    const aborted = (): boolean | undefined => start.mock.lastCall?.[2]?.aborted;
    const hungUp = request();
    await handleCreateCodingRuntimeRun(hungUp, deps);
    (hungUp.res as unknown as EventEmitter).emit("close");
    expect(aborted()).toBe(true);
    const answered = request();
    await handleCreateCodingRuntimeRun(answered, deps);
    Object.assign(answered.res, { writableFinished: true });
    (answered.res as unknown as EventEmitter).emit("close");
    expect(aborted()).toBe(false);
  });

  it("names a start its client gave up on the refusal line, without a stored failure code", async () => {
    const session = pairedAppSession();
    const records: { readonly op: string }[] = [];
    const deps = runtime({
      codingAppSessionChannel: session.channel,
      activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
    });
    Object.assign(deps.codingRuntimeOrchestrator as object, {
      start: () =>
        Promise.resolve({
          ok: false as const,
          failureCode: "runtime-unavailable" as const,
          startAbandoned: true as const,
        }),
    });
    await handleCreateCodingRuntimeRun(
      context(
        '{"requestId":"r","taskIntent":"private","requestedMode":"governed-assist"}',
        {},
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      deps,
    );
    expect(
      records.filter((event) => event.op === "coding-runtime.operation.refused"),
    ).toMatchObject([
      { errorKind: "cancelled", extra: { operation: "start", reason: "start-abandoned" } },
    ]);
    expect(
      records.filter((event) => event.op === "coding-app-session.operation.state"),
    ).toMatchObject([
      { extra: { surface: "coding-run-admission", phase: "acquired", concurrentOperations: 1 } },
      { extra: { surface: "coding-run-admission", phase: "released", concurrentOperations: 0 } },
    ]);
  });

  it("parses a bounded JSON body and passes it only to the orchestrator", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const result = await handleCreateCodingRuntimeRun(
      context(
        '{"requestId":"r","taskIntent":"private","requestedMode":"governed-assist"}',
        {},
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      deps,
    );
    expect(result).toMatchObject({ status: 200, body: { runId: "run-1" } });
    expect((deps as unknown as { __calls: unknown[] }).__calls).toEqual([
      { requestId: "r", taskIntent: "private", requestedMode: "governed-assist" },
    ]);
    expect(JSON.stringify(result.body)).not.toContain("private");
  });

  it("hands the browser's primary agent to the orchestrator untouched on start and follow-up (#3897)", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const runPath = "/api/coding-workbench/runtime/runs";
    const start = {
      requestId: "r",
      taskIntent: "outline first",
      requestedMode: "governed-assist",
      agent: "plan",
    };
    const followUp = {
      requestId: "f",
      expectedRevision: 2,
      taskIntent: "now build it",
      agent: "build",
    };

    await expect(
      handleCreateCodingRuntimeRun(
        context(JSON.stringify(start), {}, runPath, session.cookie),
        deps,
      ),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      handleCodingRuntimeFollowUp(
        context(JSON.stringify(followUp), { runId: "run-1" }, runPath, session.cookie),
        deps,
      ),
    ).resolves.toMatchObject({ status: 200 });

    expect((deps as unknown as { __calls: unknown[] }).__calls).toEqual([start, followUp]);
  });

  it("fails closed when runtime dependencies are absent and returns 404 for a stale run", async () => {
    const session = pairedAppSession();
    const records: unknown[] = [];
    await expect(
      handleCreateCodingRuntimeRun(
        context(
          "{}",
          {},
          "/api/coding-workbench/runtime/runs",
          session.cookie,
          "runtime-unavailable-correlation",
        ),
        {
          codingAppSessionChannel: session.channel,
          activityLog: { write: (event: unknown) => void records.push(event) },
        } as UiHandlerDeps,
      ),
    ).resolves.toMatchObject({ status: 503 });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      op: "coding-runtime.operation.refused",
      correlationId: "runtime-unavailable-correlation",
      errorKind: "unavailable",
      extra: { operation: "start", reason: "runtime-unavailable" },
    });
    const stopRoute = CODING_RUNTIME_ROUTE_GROUP.find(({ pattern }) => pattern.endsWith("/stop"));
    if (!stopRoute) throw new Error("missing stop route");
    const stale = await stopRoute.handler(
      context(
        '{"requestId":"gone"}',
        { runId: "gone" },
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    expect(stale).toMatchObject({ status: 404 });
  });

  it("replays SSE events and closes the heartbeat after a bounded cursor reset", () => {
    vi.useFakeTimers();
    try {
      const response = new FakeResponse();
      const req = new EventEmitter() as unknown as RouteContext["req"];
      const hub = {
        subscribe: (_runId: string, cursor: string | undefined) =>
          cursor === "bad"
            ? {
                ok: false as const,
                reason: "cursor-malformed" as const,
                snapshotNeeded: true as const,
              }
            : { ok: true as const, detach: () => undefined },
      };
      void openCodingRuntimeSse(
        response as unknown as RouteContext["res"],
        req,
        hub,
        "run-1",
        "bad",
      );
      expect(response.chunks.join("")).toContain("event: reset");
      expect(response.chunks.join("")).toContain("cursor-malformed");
      expect(response.writableEnded).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  function openBufferedRuntimeSse(response: FakeResponse): void {
    response.write = (chunk: string): boolean => {
      response.chunks.push(chunk);
      return false;
    };
    const req = new EventEmitter() as unknown as RouteContext["req"];
    const hub = {
      subscribe: (
        _runId: string,
        _cursor: string | undefined,
        subscriber: {
          write: (event: CodingWorkbenchRuntimeSseEvent) => boolean;
        },
      ) => {
        subscriber.write({
          schemaVersion: "1",
          cursor: "run-1:0",
          sequence: 0,
          occurredAt: snapshot.updatedAt,
          kind: "status",
          runId: "run-1",
          state: "ready",
          revision: 2,
        });
        return { ok: true as const, detach: () => undefined };
      },
    };
    void openCodingRuntimeSse(
      response as unknown as RouteContext["res"],
      req,
      hub as never,
      "run-1",
      undefined,
    );
  }

  // A false write is flow control (Node answers false for any frame of 64 KiB or more): the frame is
  // queued and the stream waits for drain. Only a reader that drains nothing within the shared
  // stalled-reader bound is destroyed (relocated from the former immediate kill, not relaxed).
  it("destroys a stalled SSE reader only after the shared stalled-reader bound", () => {
    vi.useFakeTimers();
    try {
      const response = new FakeResponse();
      openBufferedRuntimeSse(response);
      vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS - 1);
      expect(response.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(response.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a buffered SSE connection open when the reader drains", () => {
    vi.useFakeTimers();
    try {
      const response = new FakeResponse();
      openBufferedRuntimeSse(response);
      // The reader takes the buffered frame; later writes (heartbeats) are accepted again.
      response.write = (chunk: string): boolean => {
        response.chunks.push(chunk);
        return true;
      };
      response.emit("drain");
      vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS * 2);
      expect(response.destroyed).toBe(false);
      expect(response.chunks.join("")).toContain('"cursor":"run-1:0"');
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the event handler as streaming and includes replay data", async () => {
    const ctx = context("", { runId: "run-1" });
    ctx.req.headers["last-event-id"] = "run-1:0";
    expect(await handleCodingRuntimeEvents(ctx, runtime())).toBe(STREAMING);
    expect((ctx.res as unknown as FakeResponse).chunks.join("")).toContain('"cursor":"run-1:0"');
  });

  it("resumes a watchdog-recreated stream from its query cursor", async () => {
    const subscribe = vi.fn(() => ({ ok: true as const, detach: () => undefined }));
    const ctx = context(
      "",
      { runId: "run-1" },
      "/api/coding-workbench/runtime/runs/run-1/events?cursor=run-1%3A42",
    );

    expect(
      await handleCodingRuntimeEvents(ctx, runtime({ codingRuntimeEventHub: { subscribe } })),
    ).toBe(STREAMING);
    expect(subscribe).toHaveBeenCalledWith("run-1", "run-1:42", expect.any(Object));
  });

  it("treats an empty Last-Event-ID header as an absent cursor", async () => {
    const subscribe = vi.fn(() => ({ ok: true as const, detach: () => undefined }));
    const ctx = context("", { runId: "run-1" });
    ctx.req.headers["last-event-id"] = "";

    expect(
      await handleCodingRuntimeEvents(ctx, runtime({ codingRuntimeEventHub: { subscribe } })),
    ).toBe(STREAMING);
    expect(subscribe).toHaveBeenCalledWith("run-1", undefined, expect.any(Object));
  });

  it("does not fall back to a query cursor for repeated Last-Event-ID headers", async () => {
    const subscribe = vi.fn(() => ({ ok: true as const, detach: () => undefined }));
    const ctx = context(
      "",
      { runId: "run-1" },
      "/api/coding-workbench/runtime/runs/run-1/events?cursor=run-1%3A42",
    );
    ctx.req.headers["last-event-id"] = ["run-1:1", "run-1:2"];

    expect(
      await handleCodingRuntimeEvents(ctx, runtime({ codingRuntimeEventHub: { subscribe } })),
    ).toBe(STREAMING);
    expect(subscribe).toHaveBeenCalledWith("run-1", undefined, expect.any(Object));
  });

  it("keeps an idle runtime event stream alive and stops heartbeats on close", async () => {
    vi.useFakeTimers();
    try {
      const response = new FakeResponse();
      const req = new EventEmitter() as unknown as RouteContext["req"];
      const hub = {
        subscribe: () => ({ ok: true as const, detach: () => undefined }),
      };
      void openCodingRuntimeSse(
        response as unknown as RouteContext["res"],
        req,
        hub,
        "run-1",
        undefined,
      );

      await vi.advanceTimersByTimeAsync(15_000);
      expect(response.chunks).toContain(": keep-alive\n\n");
      expect(response.chunks).toContain("event: heartbeat\ndata: {}\n\n");
      response.destroy();
      const heartbeatCount = response.chunks.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(response.chunks).toHaveLength(heartbeatCount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an over-budget mutation body with 413 without buffering it", async () => {
    const session = pairedAppSession();
    // A start carries the prompt's attached files, so its bound is the prompt request bound.
    const oversized = "x".repeat(CODING_WORKBENCH_PROMPT_REQUEST_MAX_BYTES + 1);
    const records: unknown[] = [];
    const result = await handleCreateCodingRuntimeRun(
      context(
        JSON.stringify({ padding: oversized }),
        {},
        "/api/coding-workbench/runtime/runs",
        session.cookie,
        "oversized-runtime-correlation",
      ),
      runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: unknown) => void records.push(event) },
      }),
    );
    expect(result).toMatchObject({ status: 413 });
    expect(JSON.stringify(result.body)).toContain("PAYLOAD_TOO_LARGE");
    expect(JSON.stringify(result.body)).not.toContain("xxxx");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      op: "coding-runtime.operation.refused",
      correlationId: "oversized-runtime-correlation",
      errorKind: "invalid-request",
      extra: { operation: "start", reason: "payload-too-large" },
    });
  });

  // Review 2026-11-29: a client that crosses the limit and then stops sending still gets its 413 at
  // once; the refusal never waits for the end of a body it will not read.
  it("answers 413 as soon as a body crosses the limit, without waiting for its end", async () => {
    const session = pairedAppSession();
    const req = new PassThrough();
    const ctx = context(
      "{}",
      { runId: "run-1" },
      "/api/coding-workbench/runtime/runs",
      session.cookie,
    );
    (ctx as { req: unknown }).req = Object.assign(req, { headers: { cookie: session.cookie } });
    req.write("x".repeat(64 * 1024 + 1));
    // A handler that waited for the body's end would never answer: the test would time out.
    try {
      const stopped = await handleCodingRuntimeStop(
        ctx,
        runtime({ codingAppSessionChannel: session.channel }),
      );
      // The body never ended while the refusal was formed: the answer did not wait for it.
      expect(req.writableEnded).toBe(false);
      expect(stopped).toMatchObject({ status: 413 });
    } finally {
      req.end();
    }
  });

  // Images and PDFs ride inline on a prompt-carrying request; every other mutation stays a small
  // control body under the 64 KiB bound.
  it("reads a prompt-carrying body above the control bound, and only that one", async () => {
    const session = pairedAppSession();
    const padding = "x".repeat(64 * 1024 + 1);
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const started = await handleCreateCodingRuntimeRun(
      context(
        JSON.stringify({ padding }),
        {},
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      deps,
    );
    expect(started).toMatchObject({ status: 200 });
    const stopped = await handleCodingRuntimeStop(
      context(
        JSON.stringify({ padding }),
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs",
        session.cookie,
      ),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    expect(stopped).toMatchObject({ status: 413 });
  });

  it("normalizes an empty mutation body to an empty object for the orchestrator", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const result = await handleCreateCodingRuntimeRun(
      context("", {}, "/api/coding-workbench/runtime/runs", session.cookie),
      deps,
    );
    expect(result).toMatchObject({ status: 200 });
    expect((deps as unknown as { __calls: unknown[] }).__calls).toEqual([{}]);
  });

  it.each([
    ["malformed JSON", "not json"],
    ["a JSON array", "[1,2,3]"],
    ["a JSON scalar", "42"],
  ])("rejects %s mutation bodies as invalid intent", async (_label, body) => {
    const session = pairedAppSession();
    const result = await handleCreateCodingRuntimeRun(
      context(body, {}, "/api/coding-workbench/runtime/runs", session.cookie),
      runtime({ codingAppSessionChannel: session.channel }),
    );
    expect(result).toMatchObject({ status: 400 });
    expect(JSON.stringify(result.body)).toContain("CODING_RUNTIME_INVALID_INTENT");
  });

  it("propagates unexpected orchestrator failures to the server diagnostic boundary", async () => {
    const session = pairedAppSession();
    const deps = runtime({ codingAppSessionChannel: session.channel });
    const orchestrator = deps.codingRuntimeOrchestrator as unknown as {
      start: (body: unknown) => Promise<never>;
    };
    const failure = new Error("runtime-start-failure");
    orchestrator.start = () => Promise.reject(failure);

    await expect(
      handleCreateCodingRuntimeRun(
        context("{}", {}, "/api/coding-workbench/runtime/runs", session.cookie),
        deps,
      ),
    ).rejects.toBe(failure);
  });

  it("serves the singleton status and fails closed without the runtime", async () => {
    expect(await handleCodingRuntimeStatus(context(""), runtime())).toEqual({
      status: 200,
      body: snapshot,
    });
    expect(
      await handleCodingRuntimeStatus(context(""), {
        codingRuntimeOrchestrator: undefined,
      } as unknown as UiHandlerDeps),
    ).toMatchObject({ status: 503 });
  });

  it("serves a run snapshot by id and 404s an unknown run", async () => {
    expect(await handleGetCodingRuntimeRun(context("", { runId: "run-1" }), runtime())).toEqual({
      status: 200,
      body: snapshot,
    });
    expect(
      await handleGetCodingRuntimeRun(context("", { runId: "run-9" }), runtime()),
    ).toMatchObject({
      status: 404,
    });
  });

  it.each([
    ["approval", handleCodingRuntimeApproval],
    ["stop", handleCodingRuntimeStop],
    ["takeover", handleCodingRuntimeTakeover],
    ["retry", handleCodingRuntimeRetry],
  ] as const)("routes the %s mutation to the live run only", async (_label, handler) => {
    const session = pairedAppSession();
    const runPath = "/api/coding-workbench/runtime/runs";
    const deps = runtime({ codingAppSessionChannel: session.channel });
    await expect(
      handler(context("{}", { runId: "run-1" }, runPath, session.cookie), deps),
    ).resolves.toMatchObject({ status: 200, body: snapshot });
    await expect(handler(context("{}", {}, runPath, session.cookie), deps)).resolves.toMatchObject({
      status: 404,
    });
    await expect(
      handler(context("{}", { runId: "run-9" }, runPath, session.cookie), deps),
    ).resolves.toMatchObject({ status: 404 });
  });

  const pairedControls = [
    ["pause", handleCodingRuntimePause, "pause"],
    ["resume", handleCodingRuntimeResume, "resume"],
    ["approval", handleCodingRuntimeApproval, "decideApproval"],
  ] as const;

  it.each(pairedControls)(
    "carries the paired proof for %s and conceals lost admission",
    async (operation, handler, method) => {
      const session = pairedAppSession();
      const expires = new AbortController();
      const proof = {
        ownerId: "paired-control-fixture",
        signal: expires.signal,
        isCurrent: () => !expires.signal.aborted,
      };
      const records: { readonly op: string }[] = [];
      const deps = runtime({
        codingAppSessionChannel: { ...session.channel, observeAdmissionAuthority: () => proof },
        activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
      });
      const actor = deps.codingRuntimeOrchestrator;
      if (actor === undefined) throw new Error("Missing test actor");
      const control = vi.spyOn(actor, method).mockImplementation(() => {
        expires.abort();
        const refusal = {
          ok: false,
          failureCode: "authority-resolution-failed",
          controlAdmissionLost: true,
        } as const;
        return Promise.resolve(refusal);
      });
      const route = `/api/coding-workbench/runtime/runs/run-1/${operation === "approval" ? "approvals" : operation}`;
      const correlationId = "paired-control-fixture";
      const result = await handler(
        context("{}", { runId: "run-1" }, route, session.cookie, correlationId),
        deps,
      );
      expect(control).toHaveBeenCalledExactlyOnceWith("run-1", {}, proof, expect.any(AbortSignal));
      expect(records.filter((event) => event.op === "coding-runtime.operation.refused")).toEqual([
        expect.objectContaining({
          correlationId,
          errorKind: "authority-denied",
          extra: {
            completeness: "complete",
            loss: "none",
            operation,
            reason: "authority-resolution-failed",
          },
        }),
      ]);
      expect(result).toEqual(
        await handler(context("{}", { runId: "run-1" }, route, undefined, correlationId), deps),
      );
    },
  );

  describe.each(pairedControls)("%s paired admission", (operation, handler, method) => {
    const route = `/api/coding-workbench/runtime/runs/run-1/${operation === "approval" ? "approvals" : operation}`;

    it("rechecks a real paired session lost while the request body was being read", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      const actor = deps.codingRuntimeOrchestrator;
      if (!actor) throw new Error("Missing test actor");
      const control = vi.spyOn(actor, method);
      const ctx = context("{}", { runId: "run-1" }, route, session.cookie);
      ctx.req.once("end", () => {
        session.channel?.signOut(session.cookie.split("=")[1]);
      });
      expect(await handler(ctx, deps)).toMatchObject({ status: 404 });
      expect(control).not.toHaveBeenCalled();
    });

    it("refuses a connection that closed before the handler attached its listener", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      const actor = deps.codingRuntimeOrchestrator;
      if (!actor) throw new Error("Missing test actor");
      const control = vi.spyOn(actor, method);
      const ctx = context("{}", { runId: "run-1" }, route, session.cookie);
      ctx.res.destroy();
      expect(await handler(ctx, deps)).toMatchObject({ status: 404 });
      expect(control).not.toHaveBeenCalled();
    });

    it("conceals the run when the proof is unavailable after a bounded body rejection", async () => {
      const session = pairedAppSession();
      const channel = { ...session.channel, observeAdmissionAuthority: vi.fn(() => undefined) };
      const records: { readonly op: string }[] = [];
      const deps = runtime({
        codingAppSessionChannel: channel,
        activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
      });
      const correlationId = "control-body-refusal";
      const result = await handler(
        context(
          " ".repeat(64 * 1024) + "{}",
          { runId: "run-1" },
          route,
          session.cookie,
          correlationId,
        ),
        deps,
      );
      expect(channel.observeAdmissionAuthority).toHaveBeenCalledOnce();
      expect(records.filter((event) => event.op === "coding-runtime.operation.refused")).toEqual([
        expect.objectContaining({
          correlationId,
          errorKind: "authority-denied",
          extra: {
            completeness: "complete",
            loss: "none",
            operation,
            reason: "authority-resolution-failed",
          },
        }),
      ]);
      expect(result).toEqual(
        await handler(
          context("{}", { runId: "missing" }, route, session.cookie, correlationId),
          deps,
        ),
      );
    });

    it("keeps the existing bounded response for a current paired session", async () => {
      const session = pairedAppSession();
      const deps = runtime({ codingAppSessionChannel: session.channel });
      const atLimit = " ".repeat(64 * 1024 - 2) + "{}";
      expect(
        await handler(context(atLimit, { runId: "run-1" }, route, session.cookie), deps),
      ).toMatchObject({ status: 200 });
      expect(
        await handler(context(atLimit + " ", { runId: "run-1" }, route, session.cookie), deps),
      ).toMatchObject({ status: 413, body: { error: { code: "PAYLOAD_TOO_LARGE" } } });
    });

    it("conceals the run when the proof is unavailable after reading a malformed body", async () => {
      const session = pairedAppSession();
      const channel = { ...session.channel, observeAdmissionAuthority: vi.fn(() => undefined) };
      const deps = runtime({ codingAppSessionChannel: channel });
      const result = await handler(
        context("malformed", { runId: "run-1" }, route, session.cookie),
        deps,
      );
      expect(channel.observeAdmissionAuthority).toHaveBeenCalledOnce();
      expect(result).toEqual(await handler(context("malformed", { runId: "run-1" }, route), deps));
      expect(
        await handler(
          context("malformed", { runId: "run-1" }, route, session.cookie),
          runtime({ codingAppSessionChannel: session.channel }),
        ),
      ).toMatchObject({ status: 400 });
    });

    it("records the control refusal when the client disconnects before admission", async () => {
      const session = pairedAppSession();
      const records: { readonly op: string }[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
      });
      const ctx = context("{}", { runId: "run-1" }, route, session.cookie);
      const pending = handler(ctx, deps);
      ctx.res.destroy();
      expect(await pending).toMatchObject({ status: 404 });
      expect(records.filter((event) => event.op === "coding-runtime.operation.refused")).toEqual([
        expect.objectContaining({
          errorKind: "authority-denied",
          extra: {
            completeness: "complete",
            loss: "none",
            operation,
            reason: "authority-resolution-failed",
          },
        }),
      ]);
    });

    it("forwards the client disconnect signal to the queued control", async () => {
      const session = pairedAppSession();
      const records: { readonly op: string }[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: { readonly op: string }) => void records.push(event) },
      });
      const actor = deps.codingRuntimeOrchestrator;
      if (actor === undefined) throw new Error("Missing test actor");
      const ctx = context("{}", { runId: "run-1" }, route, session.cookie);
      vi.spyOn(actor, method).mockImplementation(
        (_runId, _body, _proof, abandoned?: AbortSignal) => {
          ctx.res.destroy();
          const result =
            abandoned?.aborted === true
              ? ({
                  ok: false,
                  failureCode: "authority-resolution-failed",
                  controlAdmissionLost: true,
                } as const)
              : ({ ok: true, snapshot } as const);
          return Promise.resolve(result);
        },
      );
      expect(await handler(ctx, deps)).toMatchObject({ status: 404 });
      expect(
        records.filter((event) => event.op === "coding-app-session.operation.state"),
      ).toMatchObject([
        { extra: { surface: "coding-run-admission", phase: "acquired" } },
        { extra: { surface: "coding-run-admission", phase: "released", releaseReason: "aborted" } },
      ]);
    });
  });

  it("resumes a live run after the tab closes and delivers its terminal state", async () => {
    const hub = new CodingRuntimeEventHub({ maxSubscribers: 1 });
    const runId = "run-1";
    const status = { schemaVersion: "1", kind: "status", runId, state: "running" } as const;
    const first = context("", { runId });
    await openCodingRuntimeSse(first.res, first.req, hub, runId, undefined);
    const started = hub.publish({ ...status, revision: 1 });
    if (!started.ok) throw new Error(started.reason);
    const closed = first.res as unknown as FakeResponse;
    expect(closed.chunks.join("")).toContain(`id: ${started.event.cursor}`);
    closed.destroy();

    expect(hub.publish({ ...status, revision: 2 }).ok).toBe(true);
    const next = context("", { runId });
    await openCodingRuntimeSse(next.res, next.req, hub, runId, started.event.cursor);
    const reopened = next.res as unknown as FakeResponse;
    expect(reopened.chunks.join("")).toContain('"revision":2');
    expect(reopened.chunks.join("")).not.toContain(`id: ${started.event.cursor}`);
    expect(hub.publish({ ...status, state: "succeeded", revision: 3 }).ok).toBe(true);
    expect(reopened.chunks.join("")).toContain('"state":"succeeded"');
    expect(reopened.writableEnded).toBe(true);
    expect(closed.chunks.join("")).not.toContain('"revision":2');
  });

  it("detaches the SSE subscriber exactly once when the response closes", () => {
    const ctx = context("", { runId: "run-1" });
    let detached = 0;
    const hub = {
      subscribe: () => ({
        ok: true as const,
        detach: () => {
          detached += 1;
        },
      }),
    };
    void openCodingRuntimeSse(ctx.res, ctx.req, hub, "run-1", undefined);
    const response = ctx.res as unknown as FakeResponse;
    response.destroy();
    response.destroy();
    expect(detached).toBe(1);
    // A destroyed transport is never end()ed again; the guard must not double-finalize it.
    expect(response.writableEnded).toBe(false);
  });
});

// Release-audit P0: every authority-granting coding-runtime mutation — start, approve, stop,
// takeover, retry, pause, resume, follow-up, research revoke — was reachable by any
// same-user local process that could set the constant CSRF header. ADR-0141 D1 fixes loopback,
// Origin, CSRF and runId knowledge as routing facts that never grant a route; D2 makes the
// launcher-attested app session the authority. These routes bind to it and fail closed.
// The one POST in the group that is a READ, not a mutation: the question list keeps its documented
// ADR-0141 F1 content-free `{ session: "unpaired", questions: [] }` projection (HTTP 200) instead of
// a denial, so the sweep asserts that exact shape for it rather than exempting it.
const UNPAIRED_CONTENT_FREE_POST = "/api/coding-workbench/runtime/runs/:runId/questions";

const STATE_CHANGING_RUNTIME_ROUTES: readonly HumanRouteTableEntry[] =
  CODING_RUNTIME_ROUTE_GROUP.filter(
    ({ method, pattern }) => method === "POST" && pattern !== UNPAIRED_CONTENT_FREE_POST,
  );

const RUNTIME_POST_ROUTES: readonly HumanRouteTableEntry[] = CODING_RUNTIME_ROUTE_GROUP.filter(
  ({ method }) => method === "POST",
);

interface SpyingRuntime {
  readonly deps: UiHandlerDeps;
  readonly invoked: readonly string[];
}

/** Deps whose orchestrator records every lifecycle call, so a denial can be proven to reach none. */
function spyingRuntime(channel: UiHandlerDeps["codingAppSessionChannel"]): SpyingRuntime {
  const invoked: string[] = [];
  const settle = (name: string) => () => {
    invoked.push(name);
    return Promise.resolve({ ok: true as const, snapshot });
  };
  const orchestrator = {
    start: settle("start"),
    retry: settle("retry"),
    decideApproval: settle("decideApproval"),
    stop: settle("stop"),
    takeover: settle("takeover"),
    pause: settle("pause"),
    resume: settle("resume"),
    revokeResearch: settle("revokeResearch"),
    submitFollowUp: settle("submitFollowUp"),
    submitRevert: settle("submitRevert"),
    revertState: () => {
      invoked.push("revertState");
      return Promise.resolve(undefined);
    },
    listCommands: () => {
      invoked.push("listCommands");
      return Promise.resolve(undefined);
    },
    listMentions: () => {
      invoked.push("listMentions");
      return Promise.resolve(undefined);
    },
    startMcpAuthorization: () => {
      invoked.push("startMcpAuthorization");
      return Promise.resolve({ outcome: "refused", reason: "unavailable" });
    },
    mcpAuthorizationStatus: () => {
      invoked.push("mcpAuthorizationStatus");
      return Promise.resolve("unavailable");
    },
    submitInboxAction: settle("submitInboxAction"),
    listInbox: () => {
      invoked.push("listInbox");
      return Promise.resolve(undefined);
    },
    answerQuestion: settle("answerQuestion"),
    rejectQuestion: settle("rejectQuestion"),
    listQuestions: () => {
      invoked.push("listQuestions");
      return Promise.resolve({
        ok: true as const,
        snapshot,
        questions: { schemaVersion: "1" as const, questions: [] },
      });
    },
    status: () => snapshot,
    getSnapshot: (runId: string) => (runId === "run-1" ? snapshot : undefined),
    pendingResearchAsk: () => undefined,
    researchGrant: () => undefined,
  };
  return {
    deps: {
      codingRuntimeOrchestrator: orchestrator,
      resolveCodingRun: fixtureRuntimeOwner,
      codingRuntimeEventHub: { subscribe: () => ({ ok: false as const, reason: "unused" }) },
      codingAppSessionChannel: channel,
      codingScheduledWakes: {
        control: () => {
          invoked.push("scheduleControl");
          return { ok: true as const, status: "paused" as const };
        },
      },
    } as unknown as UiHandlerDeps,
    get invoked(): readonly string[] {
      return invoked;
    },
  };
}

function statusOf(outcome: HandlerOutcome): number {
  return outcome === STREAMING ? 200 : outcome.status;
}

async function invokeRoute(
  route: HumanRouteTableEntry,
  deps: UiHandlerDeps,
  cookie?: string,
): Promise<HandlerOutcome> {
  return Promise.resolve(
    route.handler(context(sweepBody(route), SWEEP_PARAMS, route.pattern, cookie), deps),
  );
}

/** Route parameters every runtime route of the sweep finds: a run, a schedule and its action. */
const SWEEP_PARAMS = { runId: "run-1", scheduleId: "aut_a", action: "pause" } as const;

/** The smallest valid body: a schedule change names its task, every other mutation sends `{}`. */
function sweepBody(route: HumanRouteTableEntry): string {
  return route.pattern.includes(":scheduleId") ? '{"taskId":"task-1"}' : "{}";
}

describe("coding runtime mutation authority boundary (ADR-0141 D1/D2)", () => {
  it("denies every state-changing runtime route to a caller that presents no app session", async () => {
    const { channel } = pairedAppSession();
    // The sweep is over the mounted group, so a lifecycle route added later is covered by default.
    expect(STATE_CHANGING_RUNTIME_ROUTES.length).toBeGreaterThan(9);
    for (const route of STATE_CHANGING_RUNTIME_ROUTES) {
      const spy = spyingRuntime(channel);
      const outcome = await invokeRoute(route, spy.deps);
      expect(statusOf(outcome), route.pattern).not.toBe(200);
      expect(spy.invoked, route.pattern).toEqual([]);
    }
  });

  it("reaches no orchestrator operation at all from any unpaired POST in the runtime group", async () => {
    const { channel } = pairedAppSession();
    for (const route of RUNTIME_POST_ROUTES) {
      const spy = spyingRuntime(channel);
      const outcome = await invokeRoute(route, spy.deps);
      expect(spy.invoked, route.pattern).toEqual([]);
      if (route.pattern === UNPAIRED_CONTENT_FREE_POST) {
        expect(outcome, route.pattern).toEqual({
          status: 200,
          body: { session: "unpaired", questions: [] },
        });
      }
    }
  });

  it("denies a forged, revoked, or idle-expired session on every state-changing runtime route", async () => {
    const forged = `${APP_SESSION_COOKIE_NAME}=sess_000000000000000000000000.forged`;
    const revokedSession = pairedAppSession();
    revokedSession.channel?.signOut(
      revokedSession.cookie.slice(revokedSession.cookie.indexOf("=") + 1),
    );
    let clock = 0;
    const expiring = createCodingAppSessionChannel({
      registry: createSessionRegistry({ now: () => clock, idleTtlMs: 10, absoluteTtlMs: 1_000 }),
      pairingPort: createFakeSessionPairingPort(),
    });
    const expired = expiring.pair(fakePairingRequestBody());
    if (!expired.paired) throw new Error("test pairing failed");
    clock = 1_000;
    const hostile: readonly (readonly [
      string,
      UiHandlerDeps["codingAppSessionChannel"],
      string,
    ])[] = [
      ["forged", revokedSession.channel, forged],
      ["revoked", revokedSession.channel, revokedSession.cookie],
      ["idle-expired", expiring, `${APP_SESSION_COOKIE_NAME}=${expired.cookieToken}`],
      ["empty cookie value", revokedSession.channel, `${APP_SESSION_COOKIE_NAME}=`],
      ["another window's cookie prefix", revokedSession.channel, "unrelated=value"],
    ];
    for (const [label, channel, cookie] of hostile) {
      for (const route of STATE_CHANGING_RUNTIME_ROUTES) {
        const spy = spyingRuntime(channel);
        const outcome = await invokeRoute(route, spy.deps, cookie);
        expect(statusOf(outcome), `${label} ${route.pattern}`).not.toBe(200);
        expect(spy.invoked, `${label} ${route.pattern}`).toEqual([]);
      }
    }
  });

  it("fails closed on every state-changing runtime route when no app-session channel is composed", async () => {
    const { cookie } = pairedAppSession();
    for (const route of STATE_CHANGING_RUNTIME_ROUTES) {
      const spy = spyingRuntime(undefined);
      const outcome = await invokeRoute(route, spy.deps, cookie);
      expect(statusOf(outcome), route.pattern).not.toBe(200);
      expect(spy.invoked, route.pattern).toEqual([]);
    }
  });

  it("admits every state-changing runtime route for the launcher-attested paired caller", async () => {
    const { channel, cookie } = pairedAppSession();
    for (const route of STATE_CHANGING_RUNTIME_ROUTES) {
      const spy = spyingRuntime(channel);
      const outcome = await invokeRoute(route, spy.deps, cookie);
      expect(statusOf(outcome), route.pattern).toBe(200);
      expect(spy.invoked, route.pattern).toHaveLength(1);
    }
  });

  it("resolves authority before run existence, so an unpaired per-run denial is byte-identical to an unknown run", async () => {
    const { channel, cookie } = pairedAppSession();
    const perRun = STATE_CHANGING_RUNTIME_ROUTES.filter(({ pattern }) =>
      pattern.includes(":runId"),
    );
    for (const route of perRun) {
      const deps = spyingRuntime(channel).deps;
      const unpaired = await Promise.resolve(
        route.handler(context("{}", { runId: "run-1" }, route.pattern), deps),
      );
      const unknownRun = await Promise.resolve(
        route.handler(context("{}", { runId: "run-9" }, route.pattern, cookie), deps),
      );
      expect(unpaired, route.pattern).toEqual(unknownRun);
      expect(statusOf(unpaired), route.pattern).toBe(404);
    }
  });

  it("answers an unpaired run start with the honest authority-resolution failure, never a silent success", async () => {
    const { channel } = pairedAppSession();
    const records: unknown[] = [];
    const deps = runtime({
      codingAppSessionChannel: channel,
      activityLog: { write: (event: unknown) => void records.push(event) },
    });
    const denied = await handleCreateCodingRuntimeRun(
      context(
        '{"requestId":"r","taskIntent":"secret","requestedMode":"governed-assist"}',
        {},
        "/api/coding-workbench/runtime/runs",
        undefined,
        "unpaired-start-correlation",
      ),
      deps,
    );
    expect(denied).toMatchObject({
      status: 403,
      body: {
        error: { code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED" },
        preBodySessionDenied: true,
      },
    });
    expect((deps as unknown as { __calls: unknown[] }).__calls).toEqual([]);
    expect(JSON.stringify(denied.body)).not.toContain("secret");
    expect(records).toEqual([
      expect.objectContaining({
        level: "warn",
        category: "process",
        op: "coding-runtime.operation.refused",
        errorKind: "authority-denied",
        correlationId: "unpaired-start-correlation",
        extra: {
          completeness: "complete",
          loss: "none",
          operation: "start",
          reason: "authority-resolution-failed",
        },
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain("secret");
  });

  // Epic #3384 defect B follow-up / PR #3394 review: handleCodingRuntimeQuestionAnswer/Reject used
  // to resolve the app-session precheck with their own pasted "check authority, log, return
  // not-found" block instead of the shared mutation() funnel, so the funnel's own denial log added
  // for defect B never ran for them -- an unpaired caller could attempt either state-changing
  // question mutation and leave zero `coding-runtime.operation.refused` evidence. They now call
  // mutation() directly with `{ conceal: "not-found" }` (codingRuntimeRoutes.ts) and inherit this
  // log from the shared funnel by construction; this regression stays green across that change
  // because the observable contract is unchanged -- still the existence-concealing 404 (#2478
  // boundary) plus exactly the body-free activity line recorded below, matching the sibling
  // unpaired-`start` case above.
  it.each([
    ["answer", handleCodingRuntimeQuestionAnswer],
    ["reject", handleCodingRuntimeQuestionReject],
  ] as const)(
    "logs the unpaired question %s precheck denial before returning the concealing not-found",
    async (operation, handler) => {
      const { channel } = pairedAppSession();
      const records: unknown[] = [];
      const deps = runtime({
        codingAppSessionChannel: channel,
        activityLog: { write: (event: unknown) => void records.push(event) },
      });
      const denied = await handler(
        context(
          "{}",
          { runId: "run-1" },
          "/api/coding-workbench/runtime/runs",
          undefined,
          `unpaired-${operation}-correlation`,
        ),
        deps,
      );
      // Byte-identical to the pre-existing #2478 boundary: still a concealing 404, never a distinct
      // auth error and never a 200.
      expect(denied).toMatchObject({
        status: 404,
        body: { error: { code: "CODING_RUNTIME_RUN_NOT_FOUND" } },
      });
      expect(records).toEqual([
        expect.objectContaining({
          level: "warn",
          category: "process",
          op: "coding-runtime.operation.refused",
          errorKind: "authority-denied",
          correlationId: `unpaired-${operation}-correlation`,
          // No runId: the precheck fails before a per-run identifier is resolved, matching the
          // unpaired-start log shape above.
          extra: {
            completeness: "complete",
            loss: "none",
            operation,
            reason: "authority-resolution-failed",
          },
        }),
      ]);
    },
  );

  // PR #3394 review: answer/reject must not merely look like they share the funnel -- their
  // refusal has to BE the funnel's own logRuntimeOperationRefusal call, not a second block that
  // happens to log something similar. `stop` has only ever gone through mutation() directly, so
  // its refusal is the funnel's canonical shape; cross-checking against it pins that answer/reject
  // now produce the identical shape (level, category, op, reason, and the absent runId) --
  // differing only in the closed `operation` value each route names itself -- which is what
  // "inherits the log by construction" has to mean from outside the module.
  it("emits the identical funnel-shaped refusal for answer/reject as an ordinary mutation route", async () => {
    interface RefusalRecord {
      readonly level: string;
      readonly category: string;
      readonly op: string;
      readonly extra: { readonly reason: string; readonly runId?: string };
    }
    const session = pairedAppSession();
    const runPath = "/api/coding-workbench/runtime/runs";
    const refusalOf = async (
      handler: (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>,
    ): Promise<RefusalRecord> => {
      const records: RefusalRecord[] = [];
      const deps = runtime({
        codingAppSessionChannel: session.channel,
        activityLog: { write: (event: unknown) => void records.push(event as RefusalRecord) },
      });
      const denied = await handler(context("{}", { runId: "run-1" }, runPath), deps);
      expect(denied.status).toBe(404);
      expect(records).toHaveLength(1);
      const [record] = records;
      if (!record) throw new Error("expected exactly one refusal record");
      return record;
    };

    const stopRefusal = await refusalOf(handleCodingRuntimeStop);
    const answerRefusal = await refusalOf(handleCodingRuntimeQuestionAnswer);
    const rejectRefusal = await refusalOf(handleCodingRuntimeQuestionReject);

    for (const refusal of [answerRefusal, rejectRefusal]) {
      expect(refusal).toMatchObject({
        level: stopRefusal.level,
        category: stopRefusal.category,
        op: stopRefusal.op,
        extra: { reason: "authority-resolution-failed" },
      });
      expect(refusal.extra.runId).toBeUndefined();
    }
  });

  // The recorded attack, end to end: the unauthenticated status route publishes the pending
  // permission's requestId and the snapshot revision — the two values `approvalChallengeMatches`
  // binds on. Knowing them is now worthless, because the challenge is only spendable by a caller
  // that also holds the launcher-attested session, which no route publishes and no same-user local
  // process can mint (ADR-0141 D1: routing facts are never authority).
  it("refuses an approval minted from the challenge binding harvested off the unauthenticated status route", async () => {
    const { channel } = pairedAppSession();
    const awaitingApproval: CodingWorkbenchRuntimeSnapshot = {
      ...snapshot,
      state: "awaiting-approval",
      pendingPermission: {
        requestId: "permission-1",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "approval-required",
        actionKind: "file-edit",
        expiresAt: "2099-07-13T00:05:00.000Z",
      },
    };
    const spy = spyingRuntime(channel);
    const deps = {
      ...spy.deps,
      codingRuntimeOrchestrator: {
        ...(spy.deps.codingRuntimeOrchestrator as object),
        status: () => awaitingApproval,
        getSnapshot: (runId: string) => (runId === "run-1" ? awaitingApproval : undefined),
      },
    } as unknown as UiHandlerDeps;

    const harvested = await handleCodingRuntimeStatus(context(""), deps);
    const published = harvested.body as CodingWorkbenchRuntimeSnapshot;
    expect(published.pendingPermission?.requestId).toBe("permission-1");

    const replayed = await handleCodingRuntimeApproval(
      context(
        JSON.stringify({
          requestId: published.pendingPermission?.requestId,
          decision: "approved",
          expectedRevision: published.revision,
        }),
        { runId: published.runId ?? "" },
        "/api/coding-workbench/runtime/runs",
      ),
      deps,
    );

    expect(replayed).toMatchObject({ status: 404 });
    expect(spy.invoked).toEqual([]);
  });

  it("denies an unpaired caller before the body is read, so an oversized hostile body is never buffered", async () => {
    const { channel } = pairedAppSession();
    const spy = spyingRuntime(channel);
    const denied = await handleCodingRuntimeFollowUp(
      context(
        JSON.stringify({ taskIntent: "x".repeat(64 * 1024 + 1) }),
        { runId: "run-1" },
        "/api/coding-workbench/runtime/runs",
      ),
      spy.deps,
    );
    expect(denied).toMatchObject({ status: 404 });
    expect(spy.invoked).toEqual([]);
    expect(JSON.stringify(denied.body)).not.toContain("xxxx");
  });
});

describe("scheduled continuation routes (#4271, ADR-0137 D10)", () => {
  const listRoute = CODING_RUNTIME_ROUTE_GROUP.find(
    ({ pattern }) => pattern === "/api/coding-workbench/runtime/schedules",
  );
  const controlRoute = CODING_RUNTIME_ROUTE_GROUP.find(({ pattern }) =>
    pattern.includes(":scheduleId"),
  );
  const listed = {
    id: "aut_a",
    status: "active" as const,
    cadence: "every" as const,
    runCount: 0,
  };

  function scheduleDeps(
    cookieChannel: UiHandlerDeps["codingAppSessionChannel"],
    wakes?: unknown,
  ): UiHandlerDeps {
    return {
      codingAppSessionChannel: cookieChannel,
      ...(wakes === undefined ? {} : { codingScheduledWakes: wakes }),
    } as unknown as UiHandlerDeps;
  }

  async function list(
    query: string,
    deps: UiHandlerDeps,
    cookie?: string,
  ): Promise<HandlerOutcome> {
    if (listRoute === undefined) throw new Error("schedule list route is not mounted");
    return Promise.resolve(
      listRoute.handler(
        context("", {}, `/api/coding-workbench/runtime/schedules${query}`, cookie, "corr-sched-1"),
        deps,
      ),
    );
  }

  async function control(
    params: Record<string, string>,
    body: string,
    deps: UiHandlerDeps,
    cookie?: string,
  ): Promise<HandlerOutcome> {
    if (controlRoute === undefined) throw new Error("schedule control route is not mounted");
    return Promise.resolve(
      controlRoute.handler(
        context(body, params, controlRoute.pattern, cookie, "corr-sched-2"),
        deps,
      ),
    );
  }

  it("lists a task's schedules for the paired caller and passes its correlation", async () => {
    const { channel, cookie } = pairedAppSession();
    const calls: (readonly [string, string])[] = [];
    const deps = scheduleDeps(channel, {
      list: (taskId: string, correlationId: string) => {
        calls.push([taskId, correlationId]);
        return { ok: true, schedules: [listed] };
      },
    });

    await expect(list("?taskId=task-1", deps, cookie)).resolves.toEqual({
      status: 200,
      body: { taskId: "task-1", schedules: [listed] },
    });
    expect(calls).toEqual([["task-1", "corr-sched-1"]]);
  });

  it("lists nothing when Keiko composes no scheduled wakes", async () => {
    const { channel, cookie } = pairedAppSession();

    await expect(list("?taskId=task-1", scheduleDeps(channel), cookie)).resolves.toEqual({
      status: 200,
      body: { taskId: "task-1", schedules: [] },
    });
  });

  it.each([
    ["no task", ""],
    ["an invalid task id", "?taskId=..%2Fescape"],
    ["an additional parameter", "?taskId=task-1&session=ses_1"],
  ])("refuses a list request with %s", async (_name, query) => {
    const { channel, cookie } = pairedAppSession();

    await expect(
      list(query, scheduleDeps(channel, { list: () => undefined }), cookie),
    ).resolves.toMatchObject({
      status: 400,
    });
  });

  it("denies a list and a change to a caller without an app session", async () => {
    const { channel } = pairedAppSession();
    const invoked: string[] = [];
    const deps = scheduleDeps(channel, {
      list: () => invoked.push("list"),
      control: () => invoked.push("control"),
    });

    await expect(list("?taskId=task-1", deps)).resolves.toMatchObject({ status: 403 });
    await expect(
      control({ scheduleId: "aut_a", action: "pause" }, '{"taskId":"task-1"}', deps),
    ).resolves.toMatchObject({ status: 403 });
    expect(invoked).toEqual([]);
  });

  it.each([
    ["not-found", 404],
    ["no-retained-state", 404],
    ["not-applicable", 409],
    ["run-active", 409],
    ["undo-window", 409],
    ["integrity-failed", 409],
    ["schema-unknown", 409],
    ["unavailable", 503],
  ] as const)("answers a %s refusal with %i", async (reason, status) => {
    const { channel, cookie } = pairedAppSession();
    const deps = scheduleDeps(channel, {
      control: () => ({ ok: false, reason }),
    });

    await expect(
      control({ scheduleId: "aut_a", action: "resume" }, '{"taskId":"task-1"}', deps, cookie),
    ).resolves.toMatchObject({
      status,
      body: { error: { code: `CODING_SCHEDULE_${reason.replaceAll("-", "_").toUpperCase()}` } },
    });
  });

  it("changes a schedule and passes the task, schedule, action and correlation", async () => {
    const { channel, cookie } = pairedAppSession();
    const calls: unknown[] = [];
    const deps = scheduleDeps(channel, {
      control: (...args: unknown[]) => {
        calls.push(args);
        return { ok: true, status: "deleted" };
      },
    });

    await expect(
      control({ scheduleId: "aut_a", action: "delete" }, '{"taskId":"task-1"}', deps, cookie),
    ).resolves.toEqual({ status: 200, body: { status: "deleted" } });
    expect(calls).toEqual([["task-1", "aut_a", "delete", "corr-sched-2"]]);
  });

  it.each([
    ["an unknown action", { scheduleId: "aut_a", action: "fire" }, '{"taskId":"task-1"}', 404],
    [
      "an invalid schedule id",
      { scheduleId: "aut_a-b", action: "pause" },
      '{"taskId":"task-1"}',
      404,
    ],
    // A 2.2.5 schedule id names a row that no longer exists: it is listed as removed, never changed.
    [
      "a retired 2.2.5 schedule id",
      { scheduleId: "sch_a", action: "delete" },
      '{"taskId":"task-1"}',
      404,
    ],
    ["a body without a task", { scheduleId: "aut_a", action: "pause" }, "{}", 400],
    [
      "a body with another field",
      { scheduleId: "aut_a", action: "pause" },
      '{"taskId":"task-1","sessionId":"ses_1"}',
      400,
    ],
  ] as const)("refuses a change with %s", async (_name, params, body, status) => {
    const { channel, cookie } = pairedAppSession();
    const invoked: string[] = [];
    const deps = scheduleDeps(channel, {
      control: () => {
        invoked.push("control");
        return { ok: true, status: "paused" };
      },
    });

    await expect(control(params, body, deps, cookie)).resolves.toMatchObject({ status });
    expect(invoked).toEqual([]);
  });

  it("answers a change without composed scheduled wakes as unavailable", async () => {
    const { channel, cookie } = pairedAppSession();

    await expect(
      control(
        { scheduleId: "aut_a", action: "pause" },
        '{"taskId":"task-1"}',
        scheduleDeps(channel),
        cookie,
      ),
    ).resolves.toMatchObject({ status: 503 });
  });
});
