import { afterEach, describe, expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  awaitOpenCodeMcpReadiness,
  OPENCODE_MCP_READINESS_MAX_MS,
  OPENCODE_MCP_READINESS_POLL_MS,
  type OpenCodeMcpReadinessInput,
} from "./opencodeNativeMcpReadiness.js";
import { OPENCODE_MCP_TIMEOUT } from "./opencodeLaunchProfile.js";
import {
  OpenCodeV2HttpStatusError,
  type OpenCodeV2McpServer,
  type OpenCodeV2McpStatus,
} from "./opencodeV2HttpClient.js";

afterEach(() => {
  vi.useRealTimers();
});

function entry(name: string, status: OpenCodeV2McpStatus): OpenCodeV2McpServer {
  return { name, status };
}

function harness(
  listings: readonly (readonly OpenCodeV2McpServer[] | Error)[],
  overrides: Partial<OpenCodeMcpReadinessInput> = {},
): {
  readonly input: OpenCodeMcpReadinessInput;
  readonly reads: () => number;
  readonly lines: () => readonly Readonly<Record<string, unknown>>[];
} {
  const activityLog = createBufferedServerLogSink();
  let reads = 0;
  const input: OpenCodeMcpReadinessInput = {
    runId: "run-readiness",
    servers: ["docs", "wiki"],
    listServers: () => {
      const listing = listings[Math.min(reads, listings.length - 1)];
      reads += 1;
      if (listing instanceof Error) return Promise.reject(listing);
      return Promise.resolve(listing ?? []);
    },
    signal: new AbortController().signal,
    activityLog,
    ...overrides,
  };
  return {
    input,
    reads: () => reads,
    lines: () =>
      activityLog.events.map((event) =>
        expectActivityLogProof(
          "coding-runtime.mcp-readiness.emitted-line",
          formatActivityLogProofLine(event),
        ),
      ),
  };
}

describe("the first prompt's wait for the run's MCP servers (Codex review #6)", () => {
  it("reads once and goes on when every admitted server is settled", async () => {
    const h = harness([[entry("docs", "connected"), entry("wiki", "failed")]]);
    await expect(awaitOpenCodeMcpReadiness(h.input)).resolves.toBe("ready");
    expect(h.reads()).toBe(1);
    expect(h.lines()).toEqual([
      expect.objectContaining({ outcome: "ready", serverCount: 2, pendingCount: 0 }),
    ]);
  });

  it("waits while a server is pending or not listed yet, then goes on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = harness([
      [entry("docs", "pending")],
      [entry("docs", "connected"), entry("wiki", "pending")],
      [entry("docs", "connected"), entry("wiki", "needs-auth")],
    ]);
    const told: number[] = [];
    const waiting = awaitOpenCodeMcpReadiness({
      ...h.input,
      onPendingChanged: (count) => told.push(count),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(waiting).resolves.toBe("ready");
    expect(h.reads()).toBe(3);
    // Told on every change only: two pending, one pending, none.
    expect(told).toEqual([2, 1, 0]);
    expect(h.lines()).toEqual([
      expect.objectContaining({ outcome: "ready", pendingCount: 0, waitedMs: 1_000 }),
    ]);
  });

  it("never gives up on a server before the runtime itself would", () => {
    expect(OPENCODE_MCP_READINESS_MAX_MS).toBeGreaterThanOrEqual(
      OPENCODE_MCP_TIMEOUT.startup + OPENCODE_MCP_TIMEOUT.catalog,
    );
    // Owner decision 2026-12-12: OpenCode's 150 s MCP start plus its 120 s tool listing, never less.
    expect(OPENCODE_MCP_READINESS_MAX_MS).toBeGreaterThanOrEqual(270_000);
  });

  it("ends at its bound with the servers still connecting and never fails the turn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = harness([[entry("docs", "pending"), entry("wiki", "connected")]]);
    let settled = false;
    const waiting = awaitOpenCodeMcpReadiness(h.input).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(OPENCODE_MCP_READINESS_MAX_MS - 1_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waiting).resolves.toBe("timed-out");
    expect(h.lines()).toEqual([
      expect.objectContaining({
        outcome: "timed-out",
        pendingCount: 1,
        waitedMs: OPENCODE_MCP_READINESS_MAX_MS,
      }),
    ]);
  });

  it("holds a status read that never answers to the bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = harness([[]], {
      // A runtime that never answers: only the signal it was handed ends the read.
      listServers: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("status read aborted"));
          });
        }),
    });
    let settled = false;
    const waiting = awaitOpenCodeMcpReadiness(h.input).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(OPENCODE_MCP_READINESS_MAX_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toBe("timed-out");
    expect(h.lines()).toEqual([expect.objectContaining({ outcome: "timed-out", pendingCount: 2 })]);
  });

  it("holds a status read that ignores its signal to the bound and to Stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const ignoring = (): Promise<never> => new Promise<never>(() => undefined);
    const h = harness([[]], { listServers: ignoring });
    let settled = false;
    const waiting = awaitOpenCodeMcpReadiness(h.input).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(OPENCODE_MCP_READINESS_MAX_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toBe("timed-out");

    const stop = new AbortController();
    const stopped = harness([[]], { listServers: ignoring, signal: stop.signal });
    const cancelled = awaitOpenCodeMcpReadiness(stopped.input);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    await expect(cancelled).resolves.toBe("cancelled");
  });

  it.each(["failed", "needs-auth", "disabled"] as const)(
    "refuses a strict mapped start when a selected server is %s",
    async (status) => {
      const fixture = harness([[entry("docs", "connected"), entry("wiki", status)]], {
        requireConnected: true,
      });
      await expect(awaitOpenCodeMcpReadiness(fixture.input)).resolves.toBe("unavailable");
      expect(fixture.lines()).toEqual([
        expect.objectContaining({ outcome: "unavailable", serverCount: 2 }),
      ]);
    },
  );

  it("waits for all selected mapped servers to connect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const connected = entry("docs", "connected");
    const fixture = harness(
      [
        [connected, entry("wiki", "pending")],
        [connected, entry("wiki", "connected")],
      ],
      { requireConnected: true },
    );
    const waiting = awaitOpenCodeMcpReadiness(fixture.input);
    await vi.advanceTimersByTimeAsync(OPENCODE_MCP_READINESS_POLL_MS);
    await expect(waiting).resolves.toBe("ready");
    expect(fixture.reads()).toBe(2);
  });

  it("ends at once when Stop aborts the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const stop = new AbortController();
    const h = harness([[entry("docs", "pending")]], { signal: stop.signal });
    const waiting = awaitOpenCodeMcpReadiness(h.input);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    await expect(waiting).resolves.toBe("cancelled");
    expect(h.reads()).toBe(1);
    expect(h.lines()).toEqual([expect.objectContaining({ outcome: "cancelled", pendingCount: 2 })]);
  });

  it.each([
    ["has no status route", new OpenCodeV2HttpStatusError(404)],
    ["refuses the status read", new OpenCodeV2HttpStatusError(403)],
    ["answers the status malformed", new Error("opencode-v2-envelope-invalid")],
  ])("goes on without waiting when the runtime %s", async (_label, failure) => {
    const h = harness([failure]);
    await expect(awaitOpenCodeMcpReadiness(h.input)).resolves.toBe("unavailable");
    expect(h.reads()).toBe(1);
    const [line] = h.lines();
    expect(line).toMatchObject({ outcome: "unavailable", serverCount: 2 });
    expect(line).not.toHaveProperty("message");
    expect(line).not.toHaveProperty("failedReadCount");
  });

  // Codex review of #4681: a read that fails for a moment while a server is pending never ends the
  // wait; the last known pending count stands until a read answers again.
  it("reads a status that failed for a moment again and keeps the pending count", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = harness([
      [entry("docs", "pending"), entry("wiki", "connected")],
      new OpenCodeV2HttpStatusError(503),
      new TypeError("fetch failed"),
      new OpenCodeV2HttpStatusError(429),
      new OpenCodeV2HttpStatusError(408),
      [entry("docs", "connected"), entry("wiki", "connected")],
    ]);
    const told: number[] = [];
    const waiting = awaitOpenCodeMcpReadiness({
      ...h.input,
      onPendingChanged: (count) => told.push(count),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(waiting).resolves.toBe("ready");
    expect(h.reads()).toBe(6);
    // The failed reads told nothing: one pending, then none.
    expect(told).toEqual([1, 0]);
    expect(h.lines()).toEqual([
      expect.objectContaining({ outcome: "ready", pendingCount: 0, failedReadCount: 4 }),
    ]);
  });

  it("ends a wait whose status keeps failing for a moment at its bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = harness([[entry("docs", "pending")], new OpenCodeV2HttpStatusError(502)]);
    let settled = false;
    const waiting = awaitOpenCodeMcpReadiness(h.input).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(OPENCODE_MCP_READINESS_MAX_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toBe("timed-out");
    const [line] = h.lines();
    expect(line).toMatchObject({ outcome: "timed-out", pendingCount: 2 });
    expect(line?.failedReadCount).toBeGreaterThan(1);
  });

  it("ends at once when Stop comes while a failed status read waits to be read again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const stop = new AbortController();
    const h = harness([[entry("docs", "pending")], new OpenCodeV2HttpStatusError(503)], {
      signal: stop.signal,
    });
    const waiting = awaitOpenCodeMcpReadiness(h.input);
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(2);
    stop.abort();
    await expect(waiting).resolves.toBe("cancelled");
    expect(h.reads()).toBe(2);
    expect(h.lines()).toEqual([
      expect.objectContaining({ outcome: "cancelled", pendingCount: 2, failedReadCount: 1 }),
    ]);
  });

  it("does not read the status of a run without admitted servers", async () => {
    const h = harness([[]], { servers: [] });
    await expect(awaitOpenCodeMcpReadiness(h.input)).resolves.toBe("ready");
    expect(h.reads()).toBe(0);
    expect(h.lines()).toEqual([]);
  });
});
