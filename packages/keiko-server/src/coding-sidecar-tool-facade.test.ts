import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// #3390 (ADR-0043 D11-D14): the coding-sidecar tool facade rides the SAME attested loopback BFF
// port as `/api/coding-sidecar/gateway/*` instead of a second ephemeral listener the Seatbelt
// `keiko-gateway` egress profile denies (packages/keiko-sandbox/src/backends.ts
// buildGatewaySeatbeltCommand). This route builds no second authenticator: it forwards the
// request to the active run's tool bridge (`OpenCodeRuntimeComposition.toolBridge.handle`, exposed
// here as `deps.toolFacadeBridge`), which already authenticates the bearer capability
// (`preflightToolRequest` in opencodeRuntimeComposition.ts) and enforces its own admission gate.
import { Readable, PassThrough } from "node:stream";
import { createServer, request, type IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import { STREAMING } from "./route-outcome.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { activityLogEventRegistration } from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { UiHandlerDeps } from "./deps.js";
import type { CodingRuntimeToolFacadeBridge } from "./coding-runtime/codingRuntimeControlPlane.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { API_ROUTES, matchRoute, type RouteContext, type HandlerOutcome } from "./routes.js";
import { mockRequest, mockResponse } from "./_support.js";
import { handleCodingSidecarToolFacade } from "./coding-sidecar-tool-facade.js";
import {
  CODING_RUN_PAUSE_GATE_MAX_CALLS,
  CodingRunPauseGate,
  CODING_RUN_PAUSE_ENDED_SETTLE_MS,
  type CodingRunPauseEnter,
} from "./coding-runtime/codingRunPauseHold.js";
import { invalidBranchNameToolResult } from "./coding-runtime/codingToolFacade.js";
import { CODING_TOOL_MAX_REQUEST_BODY_BYTES } from "./coding-runtime/codingToolIpc.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

function captureServerLog(): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "warn" }));
  return sink;
}

afterEach(() => {
  resetServerLogger();
  vi.useRealTimers();
});

function toolFacadeContext(
  options: {
    readonly body?: string | Buffer;
    readonly origin?: string;
    readonly bearer?: string;
    readonly generation?: string;
  } = {},
): RouteContext {
  const headers: Record<string, string> = {};
  if (options.generation !== undefined) headers["x-keiko-call-generation"] = options.generation;
  if (options.origin !== undefined) headers.origin = options.origin;
  if (options.bearer !== undefined) headers.authorization = `Bearer ${options.bearer}`;
  return {
    correlationId: "run-tool-facade-test",
    req: mockRequest({
      method: "POST",
      url: "/api/coding-sidecar/tool",
      body: options.body ?? '{"action":"read"}',
      headers,
    }),
    res: mockResponse().res,
    params: {},
    url: new URL("http://127.0.0.1/api/coding-sidecar/tool"),
  };
}

// A real pause gate over a run whose state the test controls.
function controllablePauseGate(): {
  readonly gate: CodingRunPauseGate;
  readonly enterPause: CodingRunPauseEnter;
  readonly resume: () => void;
} {
  let paused = true;
  const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
  return {
    gate,
    enterPause: (_capability, call) =>
      gate.enter(
        "run-gated-0001",
        { holds: () => paused, resumed: () => !paused, deadlineMs: undefined, now: Date.now },
        call,
      ),
    resume: (): void => {
      paused = false;
      gate.wake();
    },
  };
}

function pausedRunDeps(
  handle: CodingRuntimeToolFacadeBridge["handle"],
  enterPause: CodingRunPauseEnter,
): UiHandlerDeps {
  return {
    ...depsWith(bridge(handle)),
    runtimeCapabilityAuthenticator: {
      authenticate: (capability, audience) =>
        capability === "tool-of-paused-run" && audience === "tool-facade"
          ? { ok: true, binding: { runId: "run-paused" } }
          : { ok: false },
      enterPause,
    },
  };
}

function bridge(
  handle: CodingRuntimeToolFacadeBridge["handle"],
  requestDeadlineMs = 30_000,
): {
  readonly resolve: () => CodingRuntimeToolFacadeBridge | undefined;
} {
  return { resolve: (): CodingRuntimeToolFacadeBridge => ({ handle, requestDeadlineMs }) };
}

function depsWith(toolFacadeBridge: UiHandlerDeps["toolFacadeBridge"] | undefined): UiHandlerDeps {
  return { toolFacadeBridge } as unknown as UiHandlerDeps;
}

/**
 * A request whose body never finishes -- unlike {@link mockRequest} (which reads from a fixed,
 * already-buffered chunk list and always emits `"end"`), this stream deliberately withholds
 * `push(null)` so `readJsonObject`'s underlying `readBody` never resolves on its own. Used to prove
 * `readToolFacadeBody` bounds ingestion by `bridge.requestDeadlineMs` instead of waiting forever.
 */
function neverEndingRequestBody(headers: Record<string, string>, bearer: string): IncomingMessage {
  const readable = new Readable({
    read(): void {
      // Never pushes data or null -- the client is mid-upload and stalls indefinitely.
    },
  }) as unknown as IncomingMessage & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  readable.method = "POST";
  readable.url = "/api/coding-sidecar/tool";
  readable.headers = { ...headers, authorization: `Bearer ${bearer}` };
  return readable;
}

describe("coding-sidecar tool facade route", () => {
  it("is wired into the real route table at POST /api/coding-sidecar/tool", () => {
    const match = matchRoute("POST", "/api/coding-sidecar/tool");
    expect(match).not.toBe("method-not-allowed");
    expect(match).not.toBeUndefined();
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/coding-sidecar/tool"),
    ).toBeDefined();
    // ADR-0043 D11-D14: routing (not this bridge) now owns "wrong method" -- the shared
    // `matchRoute` engine reports method-not-allowed for any other verb on this exact pattern,
    // the same generic mechanism every other route in routes.test.ts is pinned against.
    expect(matchRoute("GET", "/api/coding-sidecar/tool")).toBe("method-not-allowed");
  });

  it("dispatches an authorized JSON body through the real route dispatcher to the run's bridge and returns its 200", async () => {
    const handle = vi.fn(
      (
        _request: Parameters<CodingRuntimeToolFacadeBridge["handle"]>[0],
      ): ReturnType<CodingRuntimeToolFacadeBridge["handle"]> =>
        Promise.resolve({ status: 200, body: JSON.stringify({ status: "completed" }) }),
    );
    const deps = depsWith(bridge(handle));
    const ctx = toolFacadeContext({ bearer: "tool-capability-material" });
    const match = matchRoute("POST", "/api/coding-sidecar/tool");
    if (match === undefined || match === "method-not-allowed") {
      throw new Error("tool-facade-route-not-registered");
    }
    const result = await match.definition.handler(ctx, deps);
    expect(result).toEqual({ status: 200, body: { status: "completed" } });
    expect(handle).toHaveBeenCalledOnce();
    const call = handle.mock.calls[0]?.[0];
    expect(call?.method).toBe("POST");
    expect(call?.headers.get("authorization")).toBe("Bearer tool-capability-material");
    expect(call?.body).toBe('{"action":"read"}');
  });

  it("routes an authenticated capability to its run and records the refusal on that run", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 401, body: "{}" }));
    const resolve = vi.fn((runId?: string) =>
      runId === "run-9876" ? bridge(handle).resolve() : undefined,
    );
    const deps: UiHandlerDeps = {
      ...depsWith({ resolve }),
      runtimeCapabilityAuthenticator: {
        authenticate: (capability, audience) =>
          capability === "tool-bound-to-this-run" && audience === "tool-facade"
            ? { ok: true, binding: { runId: "run-9876" } }
            : { ok: false },
      },
    };
    const result = await handleCodingSidecarToolFacade(
      toolFacadeContext({ bearer: "tool-bound-to-this-run" }),
      deps,
    );

    expect(result).toMatchObject({ status: 401 });
    expect(resolve).toHaveBeenCalledExactlyOnceWith("run-9876");
    expect(log.events[0]).toMatchObject({
      op: "coding-sidecar.tool-facade.rejected",
      correlationId: "run-9876",
      errorKind: "permission-denied",
      extra: { runId: "run-9876" },
    });
    expect(log.lines().join("\n")).not.toContain("tool-bound-to-this-run");
  });

  // #4698 R10 and review: a tool call that reaches a paused run waits at the run's pause gate for
  // Resume; the bridge learns how long it was held (a held Web Search keeps its grant for as long).
  it("holds a tool call of a paused run until Resume, then dispatches it with its held time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const run = controllablePauseGate();
    const deps = pausedRunDeps(handle, run.enterPause);
    const pending = handleCodingSidecarToolFacade(
      toolFacadeContext({ bearer: "tool-of-paused-run" }),
      deps,
    );
    await vi.waitFor(() => {
      expect(run.gate.held).toBe(1);
    });
    expect(handle).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 5_000);
    run.resume();
    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(handle).toHaveBeenCalledOnce();
    const [dispatched] = handle.mock.calls[0] as unknown as [{ readonly heldMs?: number }];
    expect(dispatched.heldMs).toBeGreaterThanOrEqual(5_000);
    expect(run.gate.places).toBe(0);
  });

  // #4698 review: a busy answer hands the call its generation; the retry carries it back, so a
  // replaced task's retry that arrives after the replacement took over is ended like its first
  // attempt and never reaches the bridge as the successor's work.
  it("ends a busy retry of a replaced task instead of dispatching it as its successor's work", async () => {
    vi.useFakeTimers();
    const handle = vi.fn(() => Promise.resolve({ status: 429, body: "" }));
    const run = controllablePauseGate();
    run.resume();
    const deps = pausedRunDeps(handle, run.enterPause);
    const busy = await handleCodingSidecarToolFacade(
      toolFacadeContext({ bearer: "tool-of-paused-run" }),
      deps,
    );
    expect(busy).toMatchObject({ status: 429 });
    const generation = (busy as { readonly headers?: Record<string, string> }).headers?.[
      "x-keiko-call-generation"
    ];
    if (generation === undefined) throw new Error("expected the busy answer's generation");
    expect(generation).toMatch(/^[1-9]\d*$/u);
    run.gate.supersede(run.gate.mark());
    const retry = handleCodingSidecarToolFacade(
      toolFacadeContext({ bearer: "tool-of-paused-run", generation }),
      deps,
    );
    await vi.advanceTimersByTimeAsync(CODING_RUN_PAUSE_ENDED_SETTLE_MS);
    await expect(retry).resolves.toMatchObject({
      status: 410,
      body: { error: { code: "CODING_RUN_PAUSE_ENDED" } },
    });
    expect(handle).toHaveBeenCalledOnce();
    // A new call of the successor goes on.
    await handleCodingSidecarToolFacade(toolFacadeContext({ bearer: "tool-of-paused-run" }), deps);
    expect(handle).toHaveBeenCalledTimes(2);
    expect(run.gate.places).toBe(0);
  });

  it("lets a native read's later packets of a paused run through at once", async () => {
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const run = controllablePauseGate();
    const deps = pausedRunDeps(handle, run.enterPause);
    for (const phase of ["readBytes", "stat", "list", "close"]) {
      await handleCodingSidecarToolFacade(
        toolFacadeContext({
          bearer: "tool-of-paused-run",
          body: JSON.stringify({ action: "native-read-invocation", phase }),
        }),
        deps,
      );
    }
    expect(handle).toHaveBeenCalledTimes(4);
    expect(run.gate.held).toBe(0);
    expect(run.gate.places).toBe(0);
  });

  it("answers a tool call whose pause ended without Resume with the closed pause-ended code", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const run = controllablePauseGate();
    const deps = pausedRunDeps(handle, run.enterPause);
    const ctx = toolFacadeContext({ bearer: "tool-of-paused-run" });
    const pending = handleCodingSidecarToolFacade(ctx, deps);
    await vi.waitFor(() => {
      expect(run.gate.held).toBe(1);
    });
    ctx.res.emit("close");
    await expect(pending).resolves.toMatchObject({
      status: 410,
      body: { error: { code: "CODING_RUN_PAUSE_ENDED" } },
    });
    expect(handle).not.toHaveBeenCalled();
    expect(log.events.map((event) => event.extra?.reason)).toContain("pause-ended");
  });

  // #4698 lab audit: a paused run's tool calls beyond the gate's bound are never refused as busy
  // (a model or policy would read that as a denial); they wait unread, and go on after Resume.
  it("lets a paused run's tool calls beyond the parking bound wait and go on after Resume", async () => {
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const run = controllablePauseGate();
    const deps = pausedRunDeps(handle, run.enterPause);
    const calls = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS + 1 }, () =>
      handleCodingSidecarToolFacade(toolFacadeContext({ bearer: "tool-of-paused-run" }), deps),
    );
    await vi.waitFor(() => {
      expect(run.gate.held).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS + 1);
    });
    expect(run.gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    expect(handle).not.toHaveBeenCalled();
    run.resume();
    for (const call of await Promise.all(calls)) expect(call).toMatchObject({ status: 200 });
    expect(handle).toHaveBeenCalledTimes(CODING_RUN_PAUSE_GATE_MAX_CALLS + 1);
    expect(run.gate.places).toBe(0);
  });

  it("rejects a browser-origin request with 403 before reaching the bridge, and logs one body-free rejected line", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const deps = depsWith(bridge(handle));
    const ctx = toolFacadeContext({ origin: "http://evil.test", bearer: "tool-capability" });
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "FORBIDDEN" } },
    });
    expect(handle).not.toHaveBeenCalled();
    expect(log.events).toEqual([
      expect.objectContaining({
        category: "gateway",
        op: "coding-sidecar.tool-facade.rejected",
        correlationId: "run-tool-facade-test",
        status: 403,
        errorKind: "authority-denied",
        extra: { reason: "origin-not-allowed", completeness: "complete", loss: "none" },
      }),
    ]);
    expect(
      activityLogEventRegistration(
        log.events[0] as unknown as Readonly<Record<PropertyKey, unknown>>,
      ),
    ).toBeDefined();
    // Body-free: the log line never carries the browser origin value itself.
    expect(log.lines().join("\n")).not.toContain("evil.test");
    const persisted = expectActivityLogProof(
      "coding-sidecar.tool-facade.rejected.line",
      formatActivityLogProofLine(log.events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ reason: "origin-not-allowed" });
  });

  it("returns 503 CODING_TOOL_FACADE_UNAVAILABLE, without logging a rejection, when no run is active", async () => {
    const log = captureServerLog();
    const noRunDeps = depsWith({ resolve: (): undefined => undefined });
    const ctx = toolFacadeContext({ bearer: "tool-capability" });
    const result = await handleCodingSidecarToolFacade(ctx, noRunDeps);
    expect(result).toMatchObject({
      status: 503,
      body: { error: { code: "CODING_TOOL_FACADE_UNAVAILABLE" } },
    });
    expect(log.events).toEqual([]);

    // Deps carrying no `toolFacadeBridge` at all fails closed the same way.
    const missingDeps = depsWith(undefined);
    const missingResult = await handleCodingSidecarToolFacade(ctx, missingDeps);
    expect(missingResult).toMatchObject({ status: 503 });
  });

  it("maps the bridge's 401 to UNAUTHORIZED and logs capability-invalid (missing/invalid bearer)", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 401, body: "" }));
    const deps = depsWith(bridge(handle));
    const ctx = toolFacadeContext({});
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({ status: 401, body: { error: { code: "UNAUTHORIZED" } } });
    expect(log.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.tool-facade.rejected",
        status: 401,
        errorKind: "permission-denied",
        extra: { reason: "capability-invalid", completeness: "complete", loss: "none" },
      }),
    ]);
  });

  // #3610: a refused governed ask is a 403 like an origin refusal, but the bridge names the human
  // decision's outcome. A denied or expired decision was logged as origin-not-allowed before.
  it.each([
    ["approval-denied", "authority-denied"],
    ["approval-expired", "timeout"],
    ["approval-cancelled", "cancelled"],
    ["approval-unavailable", "unavailable"],
  ] as const)(
    "logs a refused governed ask as %s (%s), never as an origin violation",
    async (rejection, errorKind) => {
      const log = captureServerLog();
      const handle = vi.fn(() => Promise.resolve({ status: 403, body: "", rejection }));
      const result = await handleCodingSidecarToolFacade(
        toolFacadeContext({}),
        depsWith(bridge(handle)),
      );
      expect(result).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
      expect(log.events).toEqual([
        expect.objectContaining({
          op: "coding-sidecar.tool-facade.rejected",
          status: 403,
          errorKind,
          extra: { reason: rejection, completeness: "complete", loss: "none" },
        }),
      ]);
    },
  );

  // PR #3617 review: a refused ask's line names its run as parent, and the run and permission
  // request, so it joins the run's approval.waiting and approval.decided lines.
  it("links a refused governed ask's line to its run and permission request", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() =>
      Promise.resolve({
        status: 403,
        body: "",
        rejection: "approval-cancelled" as const,
        approval: { runId: "run-tool-facade", requestId: "permission-1" },
      }),
    );
    await handleCodingSidecarToolFacade(toolFacadeContext({}), depsWith(bridge(handle)));
    expect(log.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.tool-facade.rejected",
        parentCorrelationId: "run-tool-facade",
        errorKind: "cancelled",
        extra: {
          reason: "approval-cancelled",
          runId: "run-tool-facade",
          requestId: "permission-1",
          completeness: "complete",
          loss: "none",
        },
      }),
    ]);
  });

  // Owner decision 2026-09-26 (ADR-0124 D6): a declined or expired step answers 409 with the call's
  // own result. The route logs the human decision and hands the result to the plugin, which returns
  // it to the model in place of the call, so the run goes on without the step.
  it.each([
    ["approval-denied", "authority-denied"],
    ["approval-expired", "timeout"],
  ] as const)(
    "logs a declined step as %s (%s) and passes its own result through",
    async (rejection, errorKind) => {
      const log = captureServerLog();
      const refusal = { status: "denied", evidence: [], guidance: "Do not repeat it." };
      const handle = vi.fn(() =>
        Promise.resolve({ status: 409, body: JSON.stringify(refusal), rejection }),
      );
      const result = await handleCodingSidecarToolFacade(
        toolFacadeContext({}),
        depsWith(bridge(handle)),
      );
      expect(result).toEqual({ status: 409, body: refusal });
      expect(log.events).toEqual([
        expect.objectContaining({
          op: "coding-sidecar.tool-facade.rejected",
          status: 409,
          errorKind,
          extra: { reason: rejection, completeness: "complete", loss: "none" },
        }),
      ]);
    },
  );

  // U-27: a task-branch ask Keiko refuses itself reaches the model through the real route with its
  // invalid-name guidance, and leaves a body-free closed line.
  it("passes the blocked invalid-name branch result through the route and logs it", async () => {
    const log = captureServerLog();
    const refusal = invalidBranchNameToolResult();
    const handle = vi.fn(() =>
      Promise.resolve({
        status: 409,
        body: JSON.stringify(refusal),
        rejection: "branch-name-refused" as const,
      }),
    );
    const result = await handleCodingSidecarToolFacade(
      toolFacadeContext({}),
      depsWith(bridge(handle)),
    );
    expect(result).toMatchObject({
      status: 409,
      body: { git: { kind: "branch", status: "blocked", reason: "invalid-name" } },
    });
    expect(JSON.stringify(result)).toContain("not a branch name Keiko will create");
    expect(log.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.tool-facade.rejected",
        status: 409,
        errorKind: "invalid-request",
        extra: { reason: "branch-name-refused", completeness: "complete", loss: "none" },
      }),
    ]);
  });

  // PR #3625 review: only a denied or expired ask's own result reaches the model. Any other 409 is
  // answered with the route's own refusal and its body is never parsed or passed on.
  it.each([
    ["without a decision", undefined],
    ["for a cancelled ask", "approval-cancelled"],
  ] as const)("never passes a 409 body through %s", async (_label, rejection) => {
    const handle = vi.fn(() =>
      Promise.resolve({
        status: 409,
        body: "not json from the bridge",
        ...(rejection === undefined ? {} : { rejection }),
      }),
    );
    const result = await handleCodingSidecarToolFacade(
      toolFacadeContext({}),
      depsWith(bridge(handle)),
    );
    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "CODING_TOOL_FACADE_UNAVAILABLE" } },
    });
    expect(JSON.stringify(result)).not.toContain("not json");
  });

  it("rejects an oversized body with 413 before ever calling the bridge, and logs body-too-large", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const deps = depsWith(bridge(handle));
    const oversized = `{"padding":"${"x".repeat(CODING_TOOL_MAX_REQUEST_BODY_BYTES)}"}`;
    const ctx = toolFacadeContext({ bearer: "tool-capability", body: oversized });
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({
      status: 413,
      body: { error: { code: "PAYLOAD_TOO_LARGE" } },
    });
    expect(handle).not.toHaveBeenCalled();
    expect(log.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.tool-facade.rejected",
        status: 413,
        errorKind: "invalid-request",
        extra: { reason: "body-too-large", completeness: "complete", loss: "none" },
      }),
    ]);
  });

  // Owner decision 2026-10-28: the bound is the changeset-edit request ceiling, not 256 KiB, so a
  // governed edit above 64 KiB reaches the bridge instead of being cut off at the BFF.
  it("admits a body above the response bound, up to the request bound", async () => {
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const deps = depsWith(bridge(handle));
    const large = `{"padding":"${"x".repeat(2_000_000)}"}`;
    const ctx = toolFacadeContext({ bearer: "tool-capability", body: large });
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({ status: 200 });
    expect(handle).toHaveBeenCalledOnce();
  });

  // #3390: relocated from opencodeRuntimeComposition.test.ts's retired raw-listener fatal-UTF-8
  // pin -- the BFF's own body reader (`readJsonObject`, over the real `IncomingMessage`) is now
  // the layer that decodes ingress bytes, so a byte sequence that cannot round-trip as valid JSON
  // is rejected HERE, before the bridge is ever reached.
  it("rejects a body with an invalid byte sequence as 400 body-invalid, before calling the bridge", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const deps = depsWith(bridge(handle));
    // `{`, an invalid UTF-8 continuation byte, `}` -- decodes (lossily) to something that is not
    // valid JSON, so `readJsonObject`'s `JSON.parse` rejects it the same way a fatal decoder would.
    const ctx = toolFacadeContext({
      bearer: "tool-capability",
      body: Buffer.from([0x7b, 0xc3, 0x28, 0x7d]),
    });
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(handle).not.toHaveBeenCalled();
    expect(log.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.tool-facade.rejected",
        status: 400,
        errorKind: "invalid-request",
        extra: { reason: "body-invalid", completeness: "complete", loss: "none" },
      }),
    ]);
  });

  it("passes a genuine facade-execution failure (502) through verbatim without logging a rejection", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 502, body: "" }));
    const deps = depsWith(bridge(handle));
    const ctx = toolFacadeContext({ bearer: "tool-capability" });
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({
      status: 502,
      body: { error: { code: "CODING_TOOL_FACADE_UNAVAILABLE" } },
    });
    // 502 is a genuine, already-diagnosed facade failure (its own source already logged it) --
    // this route intentionally emits no SECOND, redundant "rejected" line for it.
    expect(log.events).toEqual([]);
  });

  it("bounds the disconnect signal to the request/response lifecycle (bindRouteDisconnect)", async () => {
    let observedSignal: AbortSignal | undefined;
    let releaseHandle: (() => void) | undefined;
    const invoked = new Promise<void>((resolve) => {
      releaseHandle = resolve;
    });
    const handle = vi.fn(
      (input: {
        readonly signal?: AbortSignal;
      }): Promise<{ readonly status: number; readonly body: string }> => {
        observedSignal = input.signal;
        releaseHandle?.();
        return new Promise((resolve) => {
          input.signal?.addEventListener(
            "abort",
            () => {
              resolve({ status: 502, body: "" });
            },
            { once: true },
          );
        });
      },
    );
    const deps = depsWith(bridge(handle));
    const ctx = toolFacadeContext({ bearer: "tool-capability" });
    const handled = (async (): Promise<unknown> => {
      return handleCodingSidecarToolFacade(ctx, deps);
    })();
    await invoked;
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);
    // Simulates the client disconnecting mid-request: a real `res.close` without `writableFinished`
    // being true, exactly what `bindRouteDisconnect` listens for.
    ctx.res.emit("close");
    await vi.waitFor(() => {
      expect(observedSignal?.aborted).toBe(true);
    });
    await expect(handled).resolves.toMatchObject({ status: 502 });
  });

  // Major finding, #3390 follow-up: before this test existed, a slow/partial POST body was bounded
  // ONLY by Node's generic http.Server defaults, because the bridge's own `requestDeadlineMs` timer
  // (`createToolBridgeAdmissionGate`) only starts once `bridge.handle` is called -- i.e. after the
  // whole body has already arrived. `readToolFacadeBody` now races body-ingestion against the SAME
  // `bridge.requestDeadlineMs` the admission gate uses for execution, so this pin fails before the
  // fix (the request would hang until the test's own timeout) and passes after.
  it("bounds body ingestion by the bridge's requestDeadlineMs, before ever calling handle", async () => {
    const log = captureServerLog();
    const handle = vi.fn(() => Promise.resolve({ status: 200, body: "{}" }));
    const deps = depsWith(bridge(handle, 20));
    const ctx: RouteContext = {
      correlationId: "run-tool-facade-deadline-test",
      req: neverEndingRequestBody({}, "tool-capability"),
      res: mockResponse().res,
      params: {},
      url: new URL("http://127.0.0.1/api/coding-sidecar/tool"),
    };
    const result = await handleCodingSidecarToolFacade(ctx, deps);
    expect(result).toMatchObject({
      status: 408,
      body: { error: { code: "CODING_TOOL_FACADE_DEADLINE_EXCEEDED" } },
    });
    expect(handle).not.toHaveBeenCalled();
    expect(log.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.tool-facade.rejected",
        correlationId: "run-tool-facade-deadline-test",
        status: 408,
        errorKind: "timeout",
        extra: { reason: "deadline", completeness: "complete", loss: "none" },
      }),
    ]);
  });
});

it("delivers native binary responses without passing them through public JSON rendering", async () => {
  const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
  const expected = Buffer.from(bytes);
  const handle = vi.fn(() => Promise.resolve({ status: 200, body: "", nativeBytes: bytes }));
  const response = mockResponse();
  const ctx: RouteContext = {
    ...toolFacadeContext({ bearer: "tool-capability-material" }),
    res: response.res,
  };
  const chunks: Buffer[] = [];
  ctx.res.on("data", (chunk: Buffer) => {
    chunks.push(Buffer.from(chunk));
  });
  const result = await handleCodingSidecarToolFacade(ctx, depsWith(bridge(handle)));
  expect(result).toBe(STREAMING);
  expect(Buffer.concat(chunks)).toEqual(expected);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-length")).toBe(String(expected.length));
  expect(bytes.every((byte) => byte === 0)).toBe(true);
});

it("waits for actual backpressure drainage before wiping native bytes", async () => {
  const bytes = Buffer.alloc(262144, 255);
  const response = mockResponse({ captureBody: true });
  nativeResponseStream(response).pause();
  const ctx: RouteContext = { ...toolFacadeContext(), res: response.res };
  const handle = vi.fn(() => Promise.resolve({ status: 200, body: "", nativeBytes: bytes }));
  let settled = false;
  const pending = handleCodingSidecarToolFacade(ctx, depsWith(bridge(handle))).then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() => {
    expect(response.statusCode()).toBe(200);
  });
  expect(settled).toBe(false);
  expect(bytes[0]).toBe(255);
  nativeResponseStream(response).resume();
  expect(await pending).toBe(STREAMING);
  expect(response.body()).toHaveLength(bytes.length);
  expect(bytes.every((byte) => byte === 0)).toBe(true);
});

it("wipes native payload and logs only the closed failure on a disconnected response", async () => {
  const bytes = Buffer.alloc(262144, 65);
  const response = mockResponse({ captureBody: true });
  nativeResponseStream(response).pause();
  const ctx: RouteContext = { ...toolFacadeContext(), res: response.res };
  const log = captureServerLog();
  const pending = handleCodingSidecarToolFacade(
    ctx,
    depsWith(bridge(() => Promise.resolve({ status: 200, body: "", nativeBytes: bytes }))),
  );
  await vi.waitFor(() => {
    expect(response.statusCode()).toBe(200);
  });
  ctx.res.destroy();
  expect(await pending).toBe(STREAMING);
  expect(bytes.every((byte) => byte === 0)).toBe(true);
  const failures = log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.extra).toMatchObject({ reason: "native-response-failed" });
  expect(log.lines().join("\n")).not.toContain("AAAA");
});

it("preserves closed native refusal JSON instead of calling it a public model result", async () => {
  const log = captureServerLog();
  const result = await handleCodingSidecarToolFacade(
    toolFacadeContext(),
    depsWith(
      bridge(() =>
        Promise.resolve({
          status: 409,
          body: '{"ok":false,"reason":"initialization-closed"}',
          nativeResult: true,
        }),
      ),
    ),
  );
  expect(result).toEqual({ status: 409, body: { ok: false, reason: "initialization-closed" } });
  const failures = log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.extra).toMatchObject({ reason: "native-initialization-refused" });
});

function nativeResponseStream(response: ReturnType<typeof mockResponse>): PassThrough {
  if (!(response.res instanceof PassThrough)) throw new TypeError("Expected actual stream fixture");
  return response.res;
}

it("forwards actual native write errors to exactly one owning closed failure log", async () => {
  const bytes = Buffer.from([0, 128, 255]);
  const response = mockResponse();
  response.res.write = (): never => {
    throw new Error("PRIVATE_NATIVE_WRITE_FAILURE");
  };
  const ctx: RouteContext = { ...toolFacadeContext(), res: response.res };
  const log = captureServerLog();
  expect(
    await handleCodingSidecarToolFacade(
      ctx,
      depsWith(bridge(() => Promise.resolve({ status: 200, body: "", nativeBytes: bytes }))),
    ),
  ).toBe(STREAMING);
  const failures = log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.extra).toMatchObject({ reason: "native-response-failed" });
  expect(log.lines().join("\n")).not.toContain("PRIVATE_NATIVE_WRITE_FAILURE");
  expect(bytes.every((byte) => byte === 0)).toBe(true);
});

it("logs a refused native Read transport using the closed owning rejection without payload", async () => {
  const log = captureServerLog();
  const result = await handleCodingSidecarToolFacade(
    toolFacadeContext({
      body: JSON.stringify({
        action: "native-read-invocation",
        phase: "stat",
        runId: "run-private",
        identity: "PRIVATE_NOT_AUTHORITY",
      }),
    }),
    depsWith(
      bridge(() =>
        Promise.resolve({
          status: 409,
          body: '{"ok":false,"reason":"dispatch-refused"}',
          nativeResult: true,
        }),
      ),
    ),
  );
  expect(result).toEqual({ status: 409, body: { ok: false, reason: "dispatch-refused" } });
  const failures = log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.extra).toMatchObject({ reason: "native-read-refused" });
  expect(log.lines().join("\n")).not.toContain("PRIVATE_NOT_AUTHORITY");
});

interface OwnedNativeHttpDelivery {
  readonly ctx: RouteContext;
  readonly response: IncomingMessage;
  readonly complete: Promise<HandlerOutcome>;
  readonly settled: () => boolean;
  readonly retainedFinishListeners: () => number;
  readonly close: () => Promise<void>;
}

async function ownedNativeHttpDelivery(
  bytes: Uint8Array,
  deadlineMs: number,
): Promise<OwnedNativeHttpDelivery> {
  let ctx: RouteContext | undefined;
  let settled = false;
  let retainedFinishListeners = 0;
  let completeDelivery: (result: HandlerOutcome) => void = (): void => undefined;
  let rejectDelivery: (error: unknown) => void = (): void => undefined;
  const complete = new Promise<HandlerOutcome>((resolve, reject) => {
    completeDelivery = resolve;
    rejectDelivery = reject;
  });
  const server = createServer((req, res) => {
    ctx = {
      req,
      res,
      params: {},
      correlationId: "owned-native-http",
      url: new URL("http://127.0.0.1/api/coding-sidecar/tool"),
    };
    retainedFinishListeners = res.listenerCount("finish");
    void handleCodingSidecarToolFacade(
      ctx,
      depsWith(
        bridge(() => Promise.resolve({ status: 200, body: "", nativeBytes: bytes }), deadlineMs),
      ),
    ).then((result) => {
      settled = true;
      completeDelivery(result);
    }, rejectDelivery);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new TypeError("owned-listener-address");
  const client = request({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    path: "/api/coding-sidecar/tool",
  });
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    client.once("error", reject);
    client.once("response", (incoming) => {
      incoming.pause();
      resolve(incoming);
    });
    client.end('{"action":"native-initialization","phase":"stat"}');
  });
  if (ctx === undefined) throw new TypeError("owned-route-context");
  return {
    ctx,
    response,
    complete,
    settled: (): boolean => settled,
    retainedFinishListeners: (): number => retainedFinishListeners,
    close: async (): Promise<void> => {
      response.destroy();
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
      await complete;
    },
  };
}

it("bounds an actually connected non-reading native HTTP client by the existing request deadline", async () => {
  const log = captureServerLog();
  const bytes = Buffer.alloc(8 * 1024 * 1024, 65);
  const fixture = await ownedNativeHttpDelivery(bytes, 300);
  try {
    await vi.waitFor(() => {
      expect(fixture.ctx.res.writableNeedDrain).toBe(true);
    });
    expect(fixture.settled()).toBe(false);
    expect(bytes[0]).toBe(65);
    await vi.waitFor(
      () => {
        expect(fixture.settled()).toBe(true);
      },
      { timeout: 1500 },
    );
    expect(await fixture.complete).toBe(STREAMING);
    expect(fixture.ctx.res.destroyed).toBe(true);
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(fixture.ctx.res.listenerCount("drain")).toBe(0);
    const failures = log.events.filter(
      (event) => event.op === "coding-sidecar.tool-facade.rejected",
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      correlationId: "owned-native-http",
      status: 408,
      errorKind: "timeout",
      extra: { reason: "deadline" },
    });
    expect(
      activityLogEventRegistration(
        failures[0] as unknown as Readonly<Record<PropertyKey, unknown>>,
      ),
    ).toBeDefined();
    expect(log.lines().join("\n")).not.toContain("AAAA");
  } finally {
    await fixture.close();
  }
});

function drainNativeHttpResponse(
  response: IncomingMessage,
): Promise<{ readonly bytes: number; readonly digest: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  return new Promise((resolve, reject) => {
    response.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    response.once("error", reject);
    response.once("end", () => {
      resolve({ bytes, digest: hash.digest("hex") });
    });
    response.resume();
  });
}

it("preserves full actual HTTP bytes and wipe on timely native response consumption", async () => {
  const log = captureServerLog();
  const bytes = Buffer.alloc(8 * 1024 * 1024, 65);
  const expected = {
    bytes: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
  const fixture = await ownedNativeHttpDelivery(bytes, 2000);
  try {
    expect(await drainNativeHttpResponse(fixture.response)).toEqual(expected);
    expect(await fixture.complete).toBe(STREAMING);
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(
      log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected"),
    ).toHaveLength(0);
    expect(fixture.ctx.res.listenerCount("drain")).toBe(0);
  } finally {
    await fixture.close();
  }
});

it("cancels actual blocked native HTTP delivery and removes its retained write listeners", async () => {
  const log = captureServerLog();
  const bytes = Buffer.alloc(8 * 1024 * 1024, 65);
  const fixture = await ownedNativeHttpDelivery(bytes, 2000);
  try {
    await vi.waitFor(() => {
      expect(fixture.ctx.res.writableNeedDrain).toBe(true);
    });
    fixture.response.destroy();
    expect(await fixture.complete).toBe(STREAMING);
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(fixture.ctx.res.listenerCount("drain")).toBe(0);
    expect(fixture.ctx.res.listenerCount("finish")).toBe(fixture.retainedFinishListeners());
    expect(
      log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected"),
    ).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

it("does not renew the existing execution deadline when native bridge work already consumed it", async () => {
  const bytes = Buffer.alloc(262144, 65);
  const response = mockResponse({ captureBody: true });
  nativeResponseStream(response).pause();
  const write = vi.spyOn(response.res, "write");
  const log = captureServerLog();
  let settled = false;
  const pending = handleCodingSidecarToolFacade(
    { ...toolFacadeContext(), res: response.res },
    depsWith(
      bridge(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 70);
        });
        return { status: 200, body: "", nativeBytes: bytes };
      }, 30),
    ),
  ).then((result) => {
    settled = true;
    return result;
  });
  try {
    await vi.waitFor(
      () => {
        expect(settled).toBe(true);
      },
      { timeout: 500 },
    );
    expect(await pending).toBe(STREAMING);
    expect(write).not.toHaveBeenCalled();
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(
      log.events.filter((event) => event.op === "coding-sidecar.tool-facade.rejected"),
    ).toEqual([
      expect.objectContaining({
        status: 408,
        errorKind: "timeout",
        extra: { reason: "deadline", completeness: "complete", loss: "none" },
      }),
    ]);
  } finally {
    response.res.destroy();
    await pending;
    write.mockRestore();
  }
});

it("withholds late bridge bytes after the route has already disconnected", async () => {
  const bytes = Buffer.alloc(262144, 65);
  const response = mockResponse({ captureBody: true });
  const write = vi.spyOn(response.res, "write");
  let deliver: () => void = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  const handle = vi.fn(async (_request: Parameters<CodingRuntimeToolFacadeBridge["handle"]>[0]) => {
    await held;
    return { status: 200, body: "", nativeBytes: bytes };
  });
  const pending = handleCodingSidecarToolFacade(
    { ...toolFacadeContext(), res: response.res },
    depsWith(bridge(handle)),
  );
  try {
    await vi.waitFor(() => {
      expect(handle).toHaveBeenCalledOnce();
    });
    response.res.destroy();
    await vi.waitFor(() => {
      expect(handle.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
    });
    deliver();
    expect(await pending).toBe(STREAMING);
    expect(write).not.toHaveBeenCalled();
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  } finally {
    deliver();
    response.res.destroy();
    await pending;
    write.mockRestore();
  }
});
