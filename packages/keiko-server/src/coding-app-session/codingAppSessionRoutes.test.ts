import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import {
  codingAppSessionAcknowledgement,
  type CodingAppSessionChannelSnapshot,
} from "./channelContract.js";
import type { UiHandlerDeps } from "../deps.js";
import type { RouteContext, RouteResult } from "../routes.js";
import type { CodingRunHost, ResolvedCodingRun } from "../coding-runtime/codingRunHost.js";
import {
  createFakeSessionPairingPort,
  createStaticContentSource,
  fakePairingRequestBody,
} from "./_support.js";
import {
  handleCodingAppSessionAnswerPage,
  handleCodingAppSessionSentPicture,
  handleCodingAppSessionToolDetail,
  handleCodingAppSessionChannelSnapshot,
  handleCodingAppSessionChannelStream,
  handleCodingAppSessionLocalSession,
  handleCodingAppSessionPair,
  handleCodingAppSessionRotate,
  handleCodingAppSessionSignOut,
  readPairingBody,
} from "./codingAppSessionRoutes.js";
import { createCodingAppSessionChannel, type CodingAppSessionChannel } from "./sessionChannel.js";
import {
  APP_SESSION_COOKIE_NAME,
  APP_SESSION_COOKIE_MAX_AGE_SECONDS,
  APP_SESSION_ACTIVE_COOKIE_COUNT,
  serializeSessionCookies,
} from "./sessionCookie.js";
import { CodingAppSessionDenialWindows, DENIAL_ALERT_THRESHOLD } from "./denialWindows.js";
import { createSessionRegistry } from "./sessionRegistry.js";
import {
  createLauncherSessionPairingPort,
  mintLauncherPairingAttestation,
} from "./launcherSessionPairingPort.js";
import { CODING_APP_SESSION_PAIRING_MAX_AGE_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { type ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { validateCodingSafeActivityAnswerPage } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

const CANARY = { kind: "probe", body: "handler-canary" } as const;

function fakeReq(cookie?: string): IncomingMessage {
  return {
    headers: cookie === undefined ? {} : { cookie },
    socket: {},
    once: vi.fn(),
  } as unknown as IncomingMessage;
}

function ctx(cookie?: string): RouteContext {
  return {
    correlationId: undefined,
    req: fakeReq(cookie),
    res: {} as ServerResponse,
    params: {},
    url: new URL("http://127.0.0.1/"),
  };
}

function deps(channel?: CodingAppSessionChannel, runId?: string): UiHandlerDeps {
  return {
    codingAppSessionChannel: channel,
    resolveCodingRun:
      channel === undefined || runId === undefined
        ? undefined
        : (requestedRunId: string): ResolvedCodingRun | undefined =>
            requestedRunId === runId
              ? { host: {} as unknown as CodingRunHost, content: channel }
              : undefined,
  } as unknown as UiHandlerDeps;
}

function pairedChannel(): { channel: CodingAppSessionChannel; cookie: string } {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
    contentSource: createStaticContentSource(CANARY),
  });
  const result = channel.pair(fakePairingRequestBody());
  if (!result.paired) throw new Error("pair failed");
  return { channel, cookie: `${APP_SESSION_COOKIE_NAME}=${result.cookieToken}` };
}

function snapshotOf(result: RouteResult): CodingAppSessionChannelSnapshot {
  return result.body as CodingAppSessionChannelSnapshot;
}

describe("app-session route handlers (fail-closed defensive branches)", () => {
  it("snapshot without a composed channel is content-free", () => {
    expect(snapshotOf(handleCodingAppSessionChannelSnapshot(ctx(), deps())).content).toBeNull();
  });

  it("snapshot with a paired cookie returns the bounded payload", () => {
    const { channel, cookie } = pairedChannel();
    const result = handleCodingAppSessionChannelSnapshot(ctx(cookie), deps(channel));
    expect(snapshotOf(result).content).toEqual(CANARY);
  });

  it("snapshot with an unknown cookie is content-free", () => {
    const { channel } = pairedChannel();
    const result = handleCodingAppSessionChannelSnapshot(
      ctx(`${APP_SESSION_COOKIE_NAME}=sess_000000000000000000000000.forged`),
      deps(channel),
    );
    expect(snapshotOf(result).content).toBeNull();
  });

  it("pair without a composed channel acknowledges without issuing a cookie", async () => {
    const result = await handleCodingAppSessionPair(ctx(), deps());
    expect(result.headers).toBeUndefined();
  });

  it("local-session without a composed channel acknowledges without issuing a cookie", () => {
    const result = handleCodingAppSessionLocalSession(ctx(), deps());
    expect(result.status).toBe(200);
    expect(result.body).toEqual(codingAppSessionAcknowledgement());
    expect(result.headers).toBeUndefined();
  });

  it.each([undefined, `${APP_SESSION_COOKIE_NAME}=sess_000000000000000000000000.forged`])(
    "local-session cannot issue a bearer without launcher attestation (%s)",
    (cookie) => {
      const channel = createCodingAppSessionChannel({
        registry: createSessionRegistry(),
        pairingPort: createFakeSessionPairingPort(),
      });
      expect(
        handleCodingAppSessionLocalSession(ctx(cookie), deps(channel)).headers,
      ).toBeUndefined();
      expect(handleCodingAppSessionLocalSession(ctx(cookie), deps(channel))).toMatchObject({
        status: 200,
        body: codingAppSessionAcknowledgement(),
      });
      expect(channel.sessionCount()).toBe(0);
    },
  );
  it("local-session restores every scoped cookie using the same verified bearer", () => {
    const { channel, cookie } = pairedChannel();
    const count = channel.sessionCount();
    const headers = handleCodingAppSessionLocalSession(ctx(cookie), deps(channel)).headers;
    const projections = headers?.["Set-Cookie"];
    expect(projections).toHaveLength(
      serializeSessionCookies("test", { secure: false, maxAgeSeconds: 1 }).length,
    );
    expect(String(projections)).toContain("Path=/api/diagnostics/report;");
    expect(String(projections)).toContain("Path=/api/chats/messages/grounded;");
    const values = typeof projections === "string" || projections === undefined ? [] : projections;
    for (const projection of values) {
      if (!projection.includes("Max-Age=0")) expect(projection.split(";")[0]).toBe(cookie);
    }
    expect(channel.sessionCount()).toBe(count);
  });

  it("bounds restored cookie projections by the registry's remaining absolute lifetime", () => {
    let now = 0;
    const registry = createSessionRegistry({ now: () => now, absoluteTtlMs: 10_000 });
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new TypeError("Pairing failed");
    now = 2500;
    const projections = handleCodingAppSessionLocalSession(
      ctx(`${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`),
      deps(channel),
    ).headers?.["Set-Cookie"];
    if (typeof projections === "string" || projections === undefined)
      throw new TypeError("Expected scoped cookie projections");
    const active = projections.filter((projection) => !projection.includes("Max-Age=0"));
    expect(active.length).toBeGreaterThan(0);
    for (const projection of active)
      expect(/(?:^|; )Max-Age=(\d+)/u.exec(projection)?.[1]).toBe("7");
    expect(registry.inspect(paired.cookieToken)?.issuedAtMs).toBe(0);
  });

  it("scoped cookie repair never extends absolute expiry or revives a revoked session", () => {
    let now = 0;
    const registry = createSessionRegistry({ now: () => now, absoluteTtlMs: 2000 });
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new TypeError("Pairing failed");
    const cookie = `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`;
    now = 500;
    expect(handleCodingAppSessionLocalSession(ctx(cookie), deps(channel)).headers).toBeDefined();
    now = 2001;
    expect(handleCodingAppSessionLocalSession(ctx(cookie), deps(channel)).headers).toBeUndefined();
    const replacement = channel.pair(fakePairingRequestBody());
    if (!replacement.paired) throw new TypeError("Replacement pairing failed");
    channel.signOut(replacement.cookieToken);
    expect(
      handleCodingAppSessionLocalSession(
        ctx(`${APP_SESSION_COOKIE_NAME}=${replacement.cookieToken}`),
        deps(channel),
      ).headers,
    ).toBeUndefined();
  });

  it("rotate without a composed channel acknowledges without a cookie", () => {
    expect(handleCodingAppSessionRotate(ctx(), deps()).headers).toBeUndefined();
  });

  it("rotate with a paired cookie re-issues a cookie", () => {
    const { channel, cookie } = pairedChannel();
    const setCookie = handleCodingAppSessionRotate(ctx(cookie), deps(channel)).headers?.[
      "Set-Cookie"
    ];
    expect(setCookie).toHaveLength(
      serializeSessionCookies("test", { secure: false, maxAgeSeconds: 1 }).length,
    );
    expect(String(setCookie)).toContain("Path=/api/chats/messages/grounded;");
    expect(String(setCookie)).toContain("Path=/api/task-workspaces;");
    expect(String(setCookie)).toContain(APP_SESSION_COOKIE_NAME);
    expect(String(setCookie)).toContain("Path=/api/coding-workbench");
    expect(String(setCookie)).toContain("Path=/api/git");
    expect(String(setCookie)).toContain("Path=/api/files");
    expect(String(setCookie)).toContain("Path=/api/editor");
    expect(String(setCookie)).toContain("Path=/api/editor/local-history");
    expect(String(setCookie)).toContain("Path=/api/runtime");
    expect(String(setCookie)).toContain("Path=/api/runs");
    expect(String(setCookie)).toContain("Path=/api/workspaces");
    expect(String(setCookie)).toContain("HttpOnly");
  });

  it("sign-out clears the cookie and revokes the session", () => {
    const { channel, cookie } = pairedChannel();
    const setCookie = handleCodingAppSessionSignOut(ctx(cookie), deps(channel)).headers?.[
      "Set-Cookie"
    ];
    expect(setCookie).toHaveLength(
      serializeSessionCookies("test", { secure: false, maxAgeSeconds: 1 }).length,
    );
    expect(String(setCookie)).toContain("Path=/api/chats/messages/grounded;");
    expect(String(setCookie)).toContain("Path=/api/task-workspaces;");
    expect(String(setCookie)).toContain("Path=/api/editor/local-history");
    expect(String(setCookie)).toContain("Path=/api/runs");
    expect(String(setCookie)).toContain("Path=/api/workspaces");
    expect(String(setCookie)).toContain("Max-Age=0");
    expect(channel.sessionCount()).toBe(0);
  });

  it("stream without a composed channel writes a content-free frame", () => {
    const writes: string[] = [];
    const res = {
      writeHead: vi.fn(),
      write: vi.fn((chunk: string) => {
        writes.push(chunk);
        return true;
      }),
      once: vi.fn(),
      end: vi.fn(),
      writableEnded: false,
      destroyed: false,
    } as unknown as ServerResponse;
    handleCodingAppSessionChannelStream(
      {
        correlationId: undefined,
        req: fakeReq(),
        res,
        params: {},
        url: new URL("http://127.0.0.1/"),
      },
      deps(),
    );
    expect(writes[0]).toContain('"content":null');
  });
});

describe("app-session lifecycle lines (F65)", () => {
  function logged(channel: CodingAppSessionChannel): {
    readonly deps: UiHandlerDeps;
    readonly events: readonly ServerLogEvent[];
  } {
    const activityLog = createBufferedServerLogSink();
    return {
      deps: {
        codingAppSessionChannel: channel,
        activityLog,
        codingAppSessionDenialWindows: new CodingAppSessionDenialWindows(),
      } as unknown as UiHandlerDeps,
      events: activityLog.events,
    };
  }

  function pairingRequest(body: unknown, cookie?: string): RouteContext {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      headers: cookie === undefined ? {} : { cookie },
      socket: {},
    });
    return { ...ctx(), correlationId: "pair-correlation", req: req as unknown as IncomingMessage };
  }

  it("counts a link that arrived after its window and a replay under their closed reasons (#4801)", async () => {
    vi.useFakeTimers();
    try {
      const secret = "synthetic-launcher-secret-of-at-least-32-chars";
      const mintedAtMs = 5_000_000;
      let nowMs = mintedAtMs + CODING_APP_SESSION_PAIRING_MAX_AGE_MS + 1;
      const channel = createCodingAppSessionChannel({
        registry: createSessionRegistry(),
        pairingPort: createLauncherSessionPairingPort({ secret, now: () => nowMs }),
        contentSource: createStaticContentSource(CANARY),
      });
      const { deps: logDeps, events } = logged(channel);
      const late = mintLauncherPairingAttestation({
        secret,
        requestId: "req_late_cold_start",
        issuedAtMs: mintedAtMs,
      });
      await handleCodingAppSessionPair(pairingRequest(late), logDeps);
      const fresh = mintLauncherPairingAttestation({
        secret,
        requestId: "req_fresh",
        issuedAtMs: nowMs,
      });
      await handleCodingAppSessionPair(pairingRequest(fresh), logDeps);
      nowMs += 1;
      await handleCodingAppSessionPair(pairingRequest(fresh), logDeps);
      // One paired line; the two denials wait for their window's summary.
      expect(events.map((event) => event.op)).toEqual(["coding-app-session.paired"]);
      vi.advanceTimersByTime(60_000);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        op: "coding-app-session.pairing.denied",
        level: "info",
        correlationId: "pair-correlation",
        extra: {
          count: 2,
          windowClosed: true,
          staleCount: 1,
          replayedCount: 1,
          malformedCount: 0,
          clockInvalidCount: 0,
          futureSkewCount: 0,
          capacityCount: 0,
          claimMismatchCount: 0,
          authorityUnavailableCount: 0,
        },
      });
      expectActivityLogProof(
        "coding-app-session.pairing.denied.window",
        formatActivityLogProofLine(events[1] ?? {}),
      );
      const persisted = JSON.stringify(events);
      for (const value of ["req_late_cold_start", "req_fresh", late.claim, fresh.claim])
        expect(persisted).not.toContain(value);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a pairing that issued a session, correlated and body-free", async () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
      contentSource: createStaticContentSource(CANARY),
    });
    const { deps: logDeps, events } = logged(channel);

    await handleCodingAppSessionPair(pairingRequest(fakePairingRequestBody()), logDeps);

    expect(events).toEqual([
      {
        level: "info",
        category: "http",
        op: "coding-app-session.paired",
        correlationId: "pair-correlation",
        extra: {
          expiredSessionCount: 0,
          evictedSessionClass: "none",
          reconnect: "no-credential",
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
    expectActivityLogProof(
      "coding-app-session.paired.request",
      formatActivityLogProofLine(events[0] ?? {}),
    );
  });

  it("records how a pairing relates to the credential the browser presented (#4370)", async () => {
    let now = 0;
    const registry = createSessionRegistry({ now: () => now, idleTtlMs: 100 });
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const { deps: logDeps, events } = logged(channel);
    const foreign = `${APP_SESSION_COOKIE_NAME}=sess_${"e".repeat(24)}.credential-of-an-earlier-process`;
    const live = registry.mint("live");
    const stale = registry.mint("stale");
    now = 90;
    registry.verify(live.cookieToken);
    now = 101;

    // A credential from before the process, presented twice (two tabs): both are after-restart.
    await handleCodingAppSessionPair(pairingRequest(fakePairingRequestBody(), foreign), logDeps);
    await handleCodingAppSessionPair(pairingRequest(fakePairingRequestBody(), foreign), logDeps);
    await handleCodingAppSessionPair(
      pairingRequest(fakePairingRequestBody(), `${APP_SESSION_COOKIE_NAME}=${live.cookieToken}`),
      logDeps,
    );
    // Expired and still stored: ended, not live.
    await handleCodingAppSessionPair(
      pairingRequest(fakePairingRequestBody(), `${APP_SESSION_COOKIE_NAME}=${stale.cookieToken}`),
      logDeps,
    );
    await handleCodingAppSessionPair(pairingRequest(fakePairingRequestBody()), logDeps);

    expect(events.map((event) => event.extra?.reconnect)).toEqual([
      "after-restart",
      "after-restart",
      "live-credential",
      "ended-credential",
      "no-credential",
    ]);
    const persisted = JSON.stringify(events);
    for (const value of ["credential-of-an-earlier-process", live.cookieToken, stale.cookieToken])
      expect(persisted).not.toContain(value);
  });

  it("records expiry cleanup and active-session protection during capacity admission", async () => {
    let now = 0;
    const registry = createSessionRegistry({ now: () => now, idleTtlMs: 100, maxSessions: 2 });
    const active = registry.mint("active");
    const release = registry.beginOperation(active.cookieToken);
    now = 1;
    registry.mint("expired");
    now = 102;
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const { deps: logDeps, events } = logged(channel);
    await handleCodingAppSessionPair(pairingRequest(fakePairingRequestBody()), logDeps);
    expect(events[0]?.extra).toMatchObject({ expiredSessionCount: 1, evictedSessionClass: "none" });
    expect(
      expectActivityLogProof(
        "coding-app-session.paired.request",
        formatActivityLogProofLine(events[0] ?? {}),
      ),
    ).toMatchObject({ expiredSessionCount: 1, evictedSessionClass: "none" });
    expect(registry.inspect(active.cookieToken)).toBeDefined();
    release?.();
  });

  it.each(["inactive", "active"] as const)(
    "records %s capacity eviction with the actual pairing correlation",
    async (evictedSessionClass) => {
      let now = 0;
      const registry = createSessionRegistry({ now: () => now, maxSessions: 2 });
      const oldest = registry.mint("oldest");
      const releaseOldest =
        evictedSessionClass === "active" ? registry.beginOperation(oldest.cookieToken) : undefined;
      now = 1;
      const protectedSession = registry.mint("protected");
      const releaseProtected = registry.beginOperation(protectedSession.cookieToken);
      const { deps: logDeps, events } = logged(
        createCodingAppSessionChannel({
          registry,
          pairingPort: createFakeSessionPairingPort(),
        }),
      );
      await handleCodingAppSessionPair(pairingRequest(fakePairingRequestBody()), logDeps);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        op: "coding-app-session.paired",
        correlationId: "pair-correlation",
      });
      expect(
        expectActivityLogProof(
          "coding-app-session.paired.request",
          formatActivityLogProofLine(events[0] ?? {}),
        ),
      ).toMatchObject({ expiredSessionCount: 0, evictedSessionClass });
      expect(registry.inspect(oldest.cookieToken)).toBeUndefined();
      expect(registry.inspect(protectedSession.cookieToken)).toBeDefined();
      expect(registry.sessionCount()).toBe(2);
      releaseOldest?.();
      releaseProtected?.();
    },
  );

  it.each([0, 1, 400, 999])(
    "does not clear cookies or confirm repair with %i ms remaining",
    (remaining) => {
      let now = 0;
      const registry = createSessionRegistry({ now: () => now, absoluteTtlMs: 10_000 });
      const mint = registry.mint("local");
      const channel = createCodingAppSessionChannel({ registry });
      const { deps: logDeps, events } = logged(channel);
      now = 10_000 - remaining;
      const result = handleCodingAppSessionLocalSession(
        {
          ...ctx(`${APP_SESSION_COOKIE_NAME}=${mint.cookieToken}`),
          correlationId: "repair-boundary",
        },
        logDeps,
      );
      expect(result.status).toBe(200);
      expect(result.body).toEqual(codingAppSessionAcknowledgement());
      expect(result.headers).toBeUndefined();
      const reason = remaining === 0 ? "lifetime" : "lifetime-insufficient";
      expect(events).toMatchObject([
        {
          op: "coding-app-session.local-session.refused",
          correlationId: "repair-boundary",
          extra: { reason, count: 1 },
        },
      ]);
      expectActivityLogProof(
        "coding-app-session.local-session.refused.reason",
        formatActivityLogProofLine(events[0] ?? {}),
      );
      expect(channel.ensureLocalSession(mint.cookieToken)).toEqual({
        status: "unavailable",
        reason: remaining === 0 ? "session-unregistered" : reason,
      });
    },
  );

  it("repairs the active projections with one complete second remaining", () => {
    let now = 0;
    const registry = createSessionRegistry({ now: () => now, absoluteTtlMs: 10_000 });
    const mint = registry.mint("local");
    const { deps: logDeps, events } = logged(createCodingAppSessionChannel({ registry }));
    now = 9_000;
    const result = handleCodingAppSessionLocalSession(
      {
        ...ctx(`${APP_SESSION_COOKIE_NAME}=${mint.cookieToken}`),
        correlationId: "repair-boundary",
      },
      logDeps,
    );
    const cookies = result.headers?.["Set-Cookie"];
    if (cookies === undefined || typeof cookies === "string")
      throw new TypeError("Missing cookie projections");
    expect(cookies).toEqual(
      serializeSessionCookies(mint.cookieToken, { secure: false, maxAgeSeconds: 1 }),
    );
    expect(
      expectActivityLogProof(
        "coding-app-session.local-session.confirmed.request",
        formatActivityLogProofLine(events[0] ?? {}),
      ),
    ).toMatchObject({ cookieMaxAgeSeconds: 1, projectionCount: APP_SESSION_ACTIVE_COOKIE_COUNT });
    now = 10_001;
    expect(registry.inspect(mint.cookieToken)).toBeUndefined();
  });

  it("logs a confirmed existing session with body-free lifecycle evidence", () => {
    const { channel, cookie } = pairedChannel();
    const { deps: logDeps, events } = logged(channel);
    const result = handleCodingAppSessionLocalSession(
      { ...ctx(cookie), correlationId: "local-correlation" },
      logDeps,
    );
    const projections = result.headers?.["Set-Cookie"];
    if (typeof projections === "string" || projections === undefined)
      throw new TypeError("Expected repaired cookie projections");
    expect(projections.filter((cookie) => !cookie.endsWith("Max-Age=0"))).toHaveLength(
      APP_SESSION_ACTIVE_COOKIE_COUNT,
    );
    expect(events).toMatchObject([
      {
        level: "info",
        category: "http",
        op: "coding-app-session.local-session.confirmed",
        correlationId: "local-correlation",
        extra: {
          projectionCount: APP_SESSION_ACTIVE_COOKIE_COUNT,
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
    expect(events[0]?.extra?.cookieMaxAgeSeconds).toBeGreaterThan(0);
    expect(events[0]?.extra?.cookieMaxAgeSeconds).toBeLessThanOrEqual(
      APP_SESSION_COOKIE_MAX_AGE_SECONDS,
    );
    expectActivityLogProof(
      "coding-app-session.local-session.confirmed.request",
      formatActivityLogProofLine(events[0] ?? {}),
    );
  });
  it("does not log attacker-controlled local-session denials individually", () => {
    const { channel } = pairedChannel();
    const { deps: logDeps, events } = logged(channel);
    handleCodingAppSessionLocalSession(ctx(), logDeps);
    expect(events).toEqual([]);
  });

  it("counts an isolated refused repair under its closed reason once its window closes (#4370)", () => {
    vi.useFakeTimers();
    try {
      const { channel } = pairedChannel();
      const { deps: logDeps, events } = logged(channel);
      const stale = `${APP_SESSION_COOKIE_NAME}=sess_${"f".repeat(24)}.synthetic-foreign`;
      handleCodingAppSessionLocalSession(ctx(stale), logDeps);
      handleCodingAppSessionLocalSession(ctx(), logDeps);
      handleCodingAppSessionLocalSession(ctx(), logDeps);
      // Nothing is written per request, and nothing below the alert threshold used to be written at all.
      expect(events).toEqual([]);
      vi.advanceTimersByTime(60_000);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        op: "coding-app-session.local-session.denied",
        level: "info",
        extra: {
          reason: "authority-unavailable",
          count: 3,
          windowClosed: true,
          sessionUnregisteredCount: 1,
          proofMissingCount: 2,
          proofMalformedCount: 0,
          secretMismatchCount: 0,
          inactivityCount: 0,
          lifetimeCount: 0,
          approvalCount: 0,
          invalidClockCount: 0,
          lifetimeInsufficientCount: 0,
          proofUnavailableCount: 0,
          channelUnavailableCount: 0,
        },
      });
      expectActivityLogProof(
        "coding-app-session.local-session.denied.request",
        formatActivityLogProofLine(events[0] ?? {}),
      );
      expect(JSON.stringify(events)).not.toContain("synthetic-foreign");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aggregates a flood of caller-controlled local-session denials without bearer material", () => {
    const { channel } = pairedChannel();
    const { deps: logDeps, events } = logged(channel);
    const presented = [
      undefined,
      "attacker-private-cookie",
      `${APP_SESSION_COOKIE_NAME}=sess_${"f".repeat(24)}.synthetic-foreign`,
    ];
    for (let index = 0; index < 1_000; index += 1)
      expect(handleCodingAppSessionLocalSession(ctx(presented[index % 3]), logDeps).status).toBe(
        200,
      );
    // One aggregate per minute, whatever the caller sends; no line per refused request.
    expect(events).toMatchObject([
      {
        op: "coding-app-session.local-session.denied",
        level: "warn",
        extra: { reason: "authority-unavailable", count: DENIAL_ALERT_THRESHOLD },
      },
    ]);
    expect(events).toHaveLength(1);
    expectActivityLogProof(
      "coding-app-session.local-session.denied.request",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    const persisted = JSON.stringify(events);
    for (const value of ["sess_", "attacker-private-cookie", "synthetic-foreign"])
      expect(persisted).not.toContain(value);
  });

  it("keeps a failing sink from escaping the window timer and reports it on the structured path (#4370)", () => {
    vi.useFakeTimers();
    try {
      const { channel } = pairedChannel();
      const diagnostics = { record: vi.fn() };
      const failing = {
        write: (): void => {
          throw new Error("sink unavailable");
        },
      };
      const logDeps = {
        codingAppSessionChannel: channel,
        activityLog: failing,
        diagnostics,
        codingAppSessionDenialWindows: new CodingAppSessionDenialWindows(),
      } as unknown as UiHandlerDeps;
      handleCodingAppSessionLocalSession(ctx(), logDeps);
      // The timer's write throws; before the guard this was an uncaught exception in the timer.
      expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
      expect(diagnostics.record).toHaveBeenCalledOnce();
      expect(diagnostics.record.mock.calls[0]?.[0]).toMatchObject({
        operation: "coding-app-session.local-session.denied",
        source: "coding-app-session-routes",
      });
      expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("sink unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failing sink from failing the request that closes the previous window (#4370)", () => {
    const { channel } = pairedChannel();
    const diagnostics = { record: vi.fn() };
    let failing = false;
    const events: ServerLogEvent[] = [];
    const windows = new CodingAppSessionDenialWindows();
    const logDeps = {
      codingAppSessionChannel: channel,
      activityLog: {
        write: (event: ServerLogEvent): void => {
          if (failing) throw new Error("sink unavailable");
          events.push(event);
        },
      },
      diagnostics,
      codingAppSessionDenialWindows: windows,
    } as unknown as UiHandlerDeps;
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_000);
    handleCodingAppSessionLocalSession(ctx(), logDeps);
    failing = true;
    now.mockReturnValue(70_000);
    expect(handleCodingAppSessionLocalSession(ctx(), logDeps).status).toBe(200);
    expect(diagnostics.record).toHaveBeenCalledOnce();
    now.mockRestore();
    windows.reset();
  });

  it("keeps a failing sink from escaping the pairing-denial window timer (#4801)", async () => {
    vi.useFakeTimers();
    try {
      const { channel } = pairedChannel();
      const diagnostics = { record: vi.fn() };
      const logDeps = {
        codingAppSessionChannel: channel,
        activityLog: {
          write: (): void => {
            throw new Error("sink unavailable");
          },
        },
        diagnostics,
        codingAppSessionDenialWindows: new CodingAppSessionDenialWindows(),
      } as unknown as UiHandlerDeps;
      await handleCodingAppSessionPair(pairingRequest({ requestId: "forged" }), logDeps);
      expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
      expect(diagnostics.record).toHaveBeenCalledOnce();
      expect(diagnostics.record.mock.calls[0]?.[0]).toMatchObject({
        operation: "coding-app-session.pairing.denied",
        source: "coding-app-session-routes",
      });
      expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("sink unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes no line of its own for a denied pairing; denials stay aggregated (KEIKO-0838)", async () => {
    const { channel } = pairedChannel();
    const { deps: logDeps, events } = logged(channel);

    await handleCodingAppSessionPair(pairingRequest({ requestId: "forged" }), logDeps);

    expect(events).toEqual([]);
  });

  it("logs a rotation and a sign-out", () => {
    const { channel, cookie } = pairedChannel();
    const { deps: logDeps, events } = logged(channel);

    const issued = handleCodingAppSessionRotate(ctx(cookie), logDeps).headers?.["Set-Cookie"];
    // The rotation invalidated the paired cookie, so the sign-out presents the one it issued.
    handleCodingAppSessionSignOut(ctx(String(issued).split(";")[0] ?? ""), logDeps);

    expect(events.map((event) => event.op)).toEqual([
      "coding-app-session.rotated",
      "coding-app-session.signed-out",
    ]);
    expectActivityLogProof(
      "coding-app-session.rotated.request",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expectActivityLogProof(
      "coding-app-session.signed-out.request",
      formatActivityLogProofLine(events[1] ?? {}),
    );
  });

  // PR #3452 review: the log never shows a sign-out that did not happen. An absent or unknown
  // cookie, a repeated sign-out from a stale tab and an unconfigured channel revoke nothing.
  it("logs a sign-out only when it revoked a session", () => {
    const { channel, cookie } = pairedChannel();
    const { deps: logDeps, events } = logged(channel);

    handleCodingAppSessionSignOut(ctx(), logDeps);
    handleCodingAppSessionSignOut(ctx(`${APP_SESSION_COOKIE_NAME}=sess_unknown.token`), logDeps);
    handleCodingAppSessionSignOut(ctx(cookie), logDeps);
    handleCodingAppSessionSignOut(ctx(cookie), logDeps);
    const unconfigured = createBufferedServerLogSink();
    handleCodingAppSessionSignOut(ctx(cookie), {
      activityLog: unconfigured,
    } as unknown as UiHandlerDeps);

    expect(events.map((event) => event.op)).toEqual(["coding-app-session.signed-out"]);
    expect(unconfigured.events).toEqual([]);
    expect(channel.sessionCount()).toBe(0);
  });
});

function streamOf(chunks: readonly Buffer[]): IncomingMessage {
  return Readable.from([...chunks]) as unknown as IncomingMessage;
}

describe("readPairingBody (fail-closed body reader)", () => {
  it("parses a bounded JSON object", async () => {
    expect(await readPairingBody(streamOf([Buffer.from(JSON.stringify({ a: 1 }))]))).toEqual({
      a: 1,
    });
  });

  it("resolves undefined for an empty body", async () => {
    expect(await readPairingBody(streamOf([]))).toBeUndefined();
  });

  it("resolves undefined for malformed JSON", async () => {
    expect(await readPairingBody(streamOf([Buffer.from("{not json")]))).toBeUndefined();
  });

  it("resolves undefined and drains a body that exceeds the cap", async () => {
    expect(await readPairingBody(streamOf([Buffer.alloc(9 * 1024, 0x61)]))).toBeUndefined();
  });

  it("resolves undefined when the request stream errors", async () => {
    const erroring = new Readable({
      read(): void {
        this.destroy(new Error("stream boom"));
      },
    }) as unknown as IncomingMessage;
    expect(await readPairingBody(erroring)).toBeUndefined();
  });
});

it("rotation cookies retain the original remaining absolute lifetime", () => {
  let now = 0;
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry({
      now: () => now,
      idleTtlMs: 1_000_000,
      absoluteTtlMs: 500_000,
    }),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new TypeError("Synthetic pairing must succeed");
  now = 450_000;
  const activityLog = createBufferedServerLogSink();
  const logDeps = { ...deps(channel), activityLog };
  const events = activityLog.events;
  const projections = handleCodingAppSessionRotate(
    ctx(`${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`),
    logDeps,
  ).headers?.["Set-Cookie"];
  if (typeof projections === "string" || projections === undefined)
    throw new TypeError("Expected rotated cookies");
  const active = projections.filter((projection) => !projection.includes("Max-Age=0"));
  expect(active).toHaveLength(APP_SESSION_ACTIVE_COOKIE_COUNT);
  for (const cookie of active) expect(/(?:^|; )Max-Age=(\d+)/u.exec(cookie)?.[1]).toBe("50");
  expect(events[0]?.extra).toMatchObject({ cookieMaxAgeSeconds: 50, activeOperationCount: 0 });
});

it("defers rotation during an active turn even when its response is discarded", () => {
  let now = 0;
  const activityLog = createBufferedServerLogSink();
  const registry = createSessionRegistry({ now: () => now, activityLog });
  const mint = registry.mint("synthetic");
  const release = registry.beginOperation(mint.cookieToken);
  const channel = createCodingAppSessionChannel({ registry });
  const result = handleCodingAppSessionRotate(
    {
      ...ctx(`${APP_SESSION_COOKIE_NAME}=${mint.cookieToken}`),
      correlationId: "rotation-held-audit",
    },
    { ...deps(channel), activityLog },
  );
  expect(result).toEqual({ status: 200, body: { status: "deferred" } });
  expect(activityLog.events).toMatchObject([
    {
      op: "coding-app-session.rotation.state",
      correlationId: "rotation-held-audit",
      extra: { activeOperationCount: 1, reason: "active-operation" },
    },
  ]);
  now = 40 * 60_000;
  expect(registry.inspect(mint.cookieToken)).toBeDefined();
  release?.();
  expect(registry.inspectOperationCount(mint.cookieToken)).toBe(0);
  expect(registry.inspect(mint.cookieToken)).toBeDefined();
});

it("records no caller-controlled repair individually, even while a session is registered", () => {
  const activityLog = createBufferedServerLogSink();
  const registry = createSessionRegistry({ activityLog });
  registry.mint("synthetic");
  const channel = createCodingAppSessionChannel({ registry });
  const handlerDeps = {
    ...deps(channel),
    activityLog,
    codingAppSessionDenialWindows: new CodingAppSessionDenialWindows(),
  };
  for (const correlationId of ["repair-observation-one", "repair-observation-two"]) {
    expect(
      handleCodingAppSessionLocalSession({ ...ctx(), correlationId }, handlerDeps).status,
    ).toBe(200);
  }
  expect(activityLog.events).toEqual([]);
});

it("records an absent channel only in the denial aggregate", () => {
  const activityLog = createBufferedServerLogSink();
  expect(
    handleCodingAppSessionLocalSession(ctx(), { ...deps(undefined), activityLog }).status,
  ).toBe(200);
  expect(activityLog.events).toEqual([]);
});

// A long answer is read page by page over the authenticated channel, never cut to fit the feed.
describe("app-session answer pages", () => {
  const PAGE = {
    schemaVersion: "1",
    runId: "run-answer",
    messageId: "msg-answer",
    part: "answer",
    offset: 0,
    text: "## Review\n",
    length: 10,
    truncated: false,
  } as const;

  function answerChannel(
    answerPageFor: (request: {
      runId: string;
      messageId: string;
      part: string;
      offset: number;
    }) => unknown,
  ): { channel: CodingAppSessionChannel; cookie: string } {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
      contentSource: {
        contentFor: () => CANARY,
        answerPageFor: answerPageFor as never,
      },
    });
    const result = channel.pair(fakePairingRequestBody());
    if (!result.paired) throw new Error("pair failed");
    return { channel, cookie: `${APP_SESSION_COOKIE_NAME}=${result.cookieToken}` };
  }

  function answerCtx(query: string, cookie?: string): RouteContext {
    return {
      ...ctx(cookie),
      correlationId: "answer-correlation",
      url: new URL(`http://127.0.0.1/api/coding-workbench/app-session/channel/answer?${query}`),
    };
  }

  function loggedDeps(channel?: CodingAppSessionChannel): {
    readonly deps: UiHandlerDeps;
    readonly events: readonly ServerLogEvent[];
  } {
    const activityLog = createBufferedServerLogSink();
    return {
      deps: { ...deps(channel, PAGE.runId), activityLog },
      events: activityLog.events,
    };
  }

  it("serves a paired session the page it names and records it body-free", () => {
    const requests: unknown[] = [];
    const { channel, cookie } = answerChannel((request) => {
      requests.push(request);
      return PAGE;
    });
    const { deps: logDeps, events } = loggedDeps(channel);

    const result = handleCodingAppSessionAnswerPage(
      answerCtx("runId=run-answer&messageId=msg-answer&offset=0", cookie),
      logDeps,
    );

    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", page: PAGE } });
    // An unnamed part is the answer.
    expect(requests).toEqual([
      { runId: "run-answer", messageId: "msg-answer", part: "answer", offset: 0 },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "coding-app-session.answer-page.read",
      correlationId: "run-answer",
      extra: {
        outcome: "served",
        offset: 0,
        pageChars: 10,
        answerChars: 10,
        complete: true,
        answerTruncated: false,
        textPart: "answer",
      },
    });
    expect(JSON.stringify(events)).not.toContain("Review");
    expect(
      expectActivityLogProof(
        "coding-app-session.answer-page.read.outcome",
        formatActivityLogProofLine(events[0] ?? {}),
      ),
    ).toMatchObject({ outcome: "served" });
  });

  it("does not serve a primary channel's answer when its run is unresolved", () => {
    const requests: unknown[] = [];
    const { channel, cookie } = answerChannel((request) => {
      requests.push(request);
      return PAGE;
    });
    const handlerDeps = deps(channel, "run-peer");

    expect(
      handleCodingAppSessionAnswerPage(
        answerCtx("runId=run-answer&messageId=msg-answer&offset=0", cookie),
        handlerDeps,
      ),
    ).toEqual({ status: 200, body: { schemaVersion: "1", page: null } });
    expect(requests).toEqual([]);
  });

  it.each([
    ["no channel", undefined, "runId=run-answer&messageId=msg-answer&offset=0"],
    ["no session", "unpaired", "runId=run-answer&messageId=msg-answer&offset=0"],
    ["a malformed offset", "paired", "runId=run-answer&messageId=msg-answer&offset=01"],
    ["a negative offset", "paired", "runId=run-answer&messageId=msg-answer&offset=-1"],
    ["a missing message", "paired", "runId=run-answer&offset=0"],
    ["an extra key", "paired", "runId=run-answer&messageId=msg-answer&offset=0&raw=1"],
    ["an unknown part", "paired", "runId=run-answer&messageId=msg-answer&part=prompt&offset=0"],
    ["an unsafe run id", "paired", "runId=..%2Frun&messageId=msg-answer&offset=0"],
    ["an overlong message id", "paired", `runId=run-answer&messageId=${"m".repeat(129)}&offset=0`],
  ] as const)("serves the page-free response for %s", (_label, session, query) => {
    let asked = 0;
    const { channel, cookie } = answerChannel(() => {
      asked += 1;
      return PAGE;
    });
    const { deps: logDeps, events } = loggedDeps(session === undefined ? undefined : channel);
    const result = handleCodingAppSessionAnswerPage(
      answerCtx(query, session === "paired" ? cookie : undefined),
      logDeps,
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", page: null } });
    expect(asked).toBe(0);
    expect(events[0]).toMatchObject({
      correlationId: "answer-correlation",
      extra: { outcome: "unavailable", pageChars: 0 },
    });
  });

  it("records refused reads at their 1st, 2nd and 4th occurrence, never one line per request", () => {
    const { deps: logDeps, events } = loggedDeps(undefined);
    for (let index = 0; index < 7; index += 1) {
      handleCodingAppSessionAnswerPage(
        answerCtx("runId=run-answer&messageId=msg-answer&offset=0"),
        logDeps,
      );
    }
    expect(events.map((event) => event.extra?.occurrenceCount)).toEqual([1, 2, 4]);
  });

  it("writes one line when a read completes, none for the pages before it", () => {
    const first = { ...PAGE, text: "Review", length: 10 } as const;
    const { channel, cookie } = answerChannel(({ offset }) =>
      offset === 0 ? first : { ...PAGE, offset: 6, text: " ok.", length: 10 },
    );
    const { deps: logDeps, events } = loggedDeps(channel);
    handleCodingAppSessionAnswerPage(
      answerCtx("runId=run-answer&messageId=msg-answer&offset=0", cookie),
      logDeps,
    );
    expect(events).toEqual([]);
    handleCodingAppSessionAnswerPage(
      answerCtx("runId=run-answer&messageId=msg-answer&offset=6", cookie),
      logDeps,
    );
    expect(events.map((event) => event.extra)).toEqual([
      expect.objectContaining({ outcome: "served", offset: 6, complete: true, answerChars: 10 }),
    ]);
  });

  it("serves a reasoning page under the run's correlation", () => {
    const reasoningPage = { ...PAGE, part: "reasoning", text: "Think.", length: 6 } as const;
    const { channel, cookie } = answerChannel(() => reasoningPage);
    const { deps: logDeps, events } = loggedDeps(channel);
    const result = handleCodingAppSessionAnswerPage(
      answerCtx("runId=run-answer&messageId=msg-answer&part=reasoning&offset=0", cookie),
      logDeps,
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", page: reasoningPage } });
    expect(events[0]).toMatchObject({
      correlationId: "run-answer",
      extra: { outcome: "served", textPart: "reasoning" },
    });
    expect(JSON.stringify(events)).not.toContain("Think");
  });

  it.each([
    ["another run", { runId: "run-other" }],
    ["another message", { messageId: "msg-other" }],
    ["another part", { part: "reasoning" }],
    // A valid page in itself (it lies inside the answer), so only the identity check rejects it.
    ["another offset", { offset: 3, text: "Review\n" }],
  ] as const)("fails closed when the source returns a page of %s", (_label, override) => {
    const page = { ...PAGE, ...override };
    expect(validateCodingSafeActivityAnswerPage(page).ok).toBe(true);
    const { channel, cookie } = answerChannel(() => page);
    const result = handleCodingAppSessionAnswerPage(
      answerCtx("runId=run-answer&messageId=msg-answer&offset=0", cookie),
      deps(channel),
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", page: null } });
  });

  it("fails closed when the source returns a page that breaks the contract", () => {
    const { channel, cookie } = answerChannel(() => ({ ...PAGE, text: "x".repeat(11) }));
    const result = handleCodingAppSessionAnswerPage(
      answerCtx("runId=run-answer&messageId=msg-answer&offset=0", cookie),
      deps(channel),
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", page: null } });
  });
});

// #4586: a call whose row the feed shed is read by its id over the authenticated channel.
describe("app-session tool detail", () => {
  const DETAIL = {
    schemaVersion: "1",
    runId: "run-tools",
    callId: "call-shell",
    command: { text: "npm test -- --private-case", truncated: false },
    output: {
      head: "PASS private-case",
      tail: "",
      lineCount: 1,
      hiddenLineCount: 0,
      truncated: false,
    },
  } as const;

  function detailChannel(toolDetailFor: (request: { runId: string; callId: string }) => unknown): {
    channel: CodingAppSessionChannel;
    cookie: string;
  } {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
      contentSource: { contentFor: () => CANARY, toolDetailFor: toolDetailFor as never },
    });
    const result = channel.pair(fakePairingRequestBody());
    if (!result.paired) throw new Error("pair failed");
    return { channel, cookie: `${APP_SESSION_COOKIE_NAME}=${result.cookieToken}` };
  }

  function detailCtx(query: string, cookie?: string): RouteContext {
    return {
      ...ctx(cookie),
      correlationId: "detail-correlation",
      url: new URL(
        `http://127.0.0.1/api/coding-workbench/app-session/channel/tool-detail?${query}`,
      ),
    };
  }

  function loggedDeps(channel?: CodingAppSessionChannel): {
    readonly deps: UiHandlerDeps;
    readonly events: readonly ServerLogEvent[];
  } {
    const activityLog = createBufferedServerLogSink();
    return {
      deps: { ...deps(channel, DETAIL.runId), activityLog },
      events: activityLog.events,
    };
  }

  it("serves a paired session the call it names and records it body-free", () => {
    const requests: unknown[] = [];
    const fullDiff = "@@ -1 +1 @@\n-old\n+private-diff-line";
    const detail = { ...DETAIL, fullDiff };
    const { channel, cookie } = detailChannel((request) => {
      requests.push(request);
      return detail;
    });
    const { deps, events } = loggedDeps(channel);
    const result = handleCodingAppSessionToolDetail(
      detailCtx("runId=run-tools&callId=call-shell", cookie),
      deps,
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", detail } });
    expect(requests).toEqual([{ runId: "run-tools", callId: "call-shell" }]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "coding-app-session.tool-detail.read",
      correlationId: "run-tools",
      extra: {
        outcome: "served",
        hasCommand: true,
        hasOutput: true,
        hasFullDiff: true,
        hasErrorText: false,
        hasTaskPrompt: false,
        detailChars: DETAIL.command.text.length + DETAIL.output.head.length + fullDiff.length,
      },
    });
    const logged = JSON.stringify(events);
    expect(logged).not.toContain("private-case");
    expect(logged).not.toContain("private-diff-line");
    expect(logged).not.toContain("call-shell");
    expect(
      expectActivityLogProof(
        "coding-app-session.tool-detail.read.outcome",
        formatActivityLogProofLine(events[0] ?? {}),
      ),
    ).toMatchObject({ outcome: "served" });
  });

  it("does not serve a primary channel's tool detail when its run is unresolved", () => {
    const requests: unknown[] = [];
    const { channel, cookie } = detailChannel((request) => {
      requests.push(request);
      return DETAIL;
    });
    const handlerDeps = deps(channel, "run-peer");

    expect(
      handleCodingAppSessionToolDetail(
        detailCtx("runId=run-tools&callId=call-shell", cookie),
        handlerDeps,
      ),
    ).toEqual({ status: 200, body: { schemaVersion: "1", detail: null } });
    expect(requests).toEqual([]);
  });

  it.each([
    ["no channel", undefined, "runId=run-tools&callId=call-shell"],
    ["no session", "unpaired", "runId=run-tools&callId=call-shell"],
    ["a missing call", "paired", "runId=run-tools"],
    ["a repeated call", "paired", "runId=run-tools&callId=call-shell&callId=call-other"],
    ["an extra key", "paired", "runId=run-tools&callId=call-shell&raw=1"],
    ["an unsafe call id", "paired", "runId=run-tools&callId=..%2Fcall"],
    ["an overlong run id", "paired", `runId=${"r".repeat(129)}&callId=call-shell`],
  ] as const)("serves the detail-free response for %s", (_label, session, query) => {
    let asked = 0;
    const { channel, cookie } = detailChannel(() => {
      asked += 1;
      return DETAIL;
    });
    const { deps, events } = loggedDeps(session === undefined ? undefined : channel);
    const result = handleCodingAppSessionToolDetail(
      detailCtx(query, session === "paired" ? cookie : undefined),
      deps,
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", detail: null } });
    expect(asked).toBe(0);
    expect(events[0]).toMatchObject({
      correlationId: "detail-correlation",
      extra: { outcome: "unavailable", detailChars: 0 },
    });
  });

  it.each([
    ["another call's detail", { ...DETAIL, callId: "call-other" }],
    ["a detail without texts", { schemaVersion: "1", runId: "run-tools", callId: "call-shell" }],
    ["an unknown call", null],
  ] as const)("fails closed on %s from the source", (_label, served) => {
    const { channel, cookie } = detailChannel(() => served);
    const { deps } = loggedDeps(channel);
    const result = handleCodingAppSessionToolDetail(
      detailCtx("runId=run-tools&callId=call-shell", cookie),
      deps,
    );
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", detail: null } });
  });

  it("records refused reads at their 1st, 2nd and 4th occurrence, never one line per request", () => {
    const { deps, events } = loggedDeps(undefined);
    for (let index = 0; index < 7; index += 1) {
      handleCodingAppSessionToolDetail(detailCtx("runId=run-tools&callId=call-shell"), deps);
    }
    expect(events.map((event) => event.extra?.occurrenceCount)).toEqual([1, 2, 4]);
  });
});

// 2026-12-22: the history shows a sent picture again; its bytes are read one at a time.
describe("app-session sent picture", () => {
  const PICTURE = {
    schemaVersion: "1",
    runId: "run-picture",
    messageId: "msg-picture",
    index: 1,
    mime: "image/png",
    base64: "iVBORw0KGgo=",
  } as const;
  const QUERY = "runId=run-picture&messageId=msg-picture&index=1";
  const NONE = { status: 200, body: { schemaVersion: "1", picture: null } };

  function read(
    query: string,
    options: { readonly picture?: unknown; readonly paired?: boolean } = {},
  ): {
    readonly result: unknown;
    readonly events: readonly ServerLogEvent[];
    readonly asked: unknown[];
  } {
    const asked: unknown[] = [];
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
      contentSource: {
        contentFor: () => CANARY,
        sentPictureFor: (request) => {
          asked.push(request);
          return ("picture" in options ? options.picture : PICTURE) as never;
        },
      },
    });
    const pairing = channel.pair(fakePairingRequestBody());
    if (!pairing.paired) throw new Error("pair failed");
    const activityLog = createBufferedServerLogSink();
    const cookie =
      options.paired === false ? undefined : `${APP_SESSION_COOKIE_NAME}=${pairing.cookieToken}`;
    const result = handleCodingAppSessionSentPicture(
      {
        ...ctx(cookie),
        correlationId: "picture-correlation",
        url: new URL(
          `http://127.0.0.1/api/coding-workbench/app-session/channel/sent-picture?${query}`,
        ),
      },
      { ...deps(channel, PICTURE.runId), activityLog },
    );
    return { result, events: activityLog.events, asked };
  }

  it("serves a paired session the picture it names and records it body-free", () => {
    const { result, events, asked } = read(QUERY);
    expect(result).toEqual({ status: 200, body: { schemaVersion: "1", picture: PICTURE } });
    expect(asked).toEqual([{ runId: "run-picture", messageId: "msg-picture", index: 1 }]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "coding-app-session.sent-picture.read",
      correlationId: "run-picture",
      extra: { outcome: "served", pictureBytes: 8 },
    });
    expect(JSON.stringify(events)).not.toMatch(/iVBOR|msg-picture/u);
    expect(
      expectActivityLogProof(
        "coding-app-session.sent-picture.read.outcome",
        formatActivityLogProofLine(events[0] ?? {}),
      ),
    ).toMatchObject({ outcome: "served" });
  });

  // ADR-0141: a passive read never renews the session, or an open history would keep it.
  it("does not renew the session of the page that shows the picture", () => {
    let now = 1_000;
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry({ now: () => now, idleTtlMs: 100 }),
      pairingPort: createFakeSessionPairingPort(),
      contentSource: { contentFor: () => CANARY, sentPictureFor: () => PICTURE },
    });
    const pairing = channel.pair(fakePairingRequestBody());
    if (!pairing.paired) throw new Error("pair failed");
    const picture = (): unknown =>
      handleCodingAppSessionSentPicture(
        {
          ...ctx(`${APP_SESSION_COOKIE_NAME}=${pairing.cookieToken}`),
          url: new URL(`http://127.0.0.1/sent-picture?${QUERY}`),
        },
        deps(channel, PICTURE.runId),
      );
    now += 80;
    expect(picture()).toMatchObject({ body: { picture: PICTURE } });
    now += 21;
    expect(picture()).toEqual(NONE);
  });

  it("answers an unpaired caller like a picture there is none of", () => {
    const { result, asked, events } = read(QUERY, { paired: false });
    expect(result).toEqual(NONE);
    expect(asked).toEqual([]);
    expect(events[0]).toMatchObject({
      correlationId: "picture-correlation",
      extra: { outcome: "unavailable", pictureBytes: 0, occurrenceCount: 1 },
    });
  });

  it("writes a refused read at its 1st, 2nd and 4th occurrence", () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    const activityLog = createBufferedServerLogSink();
    const sharedDeps = { ...deps(channel, PICTURE.runId), activityLog };
    const url = new URL(
      `http://127.0.0.1/api/coding-workbench/app-session/channel/sent-picture?${QUERY}`,
    );
    for (let index = 0; index < 5; index += 1) {
      handleCodingAppSessionSentPicture({ ...ctx(undefined), url }, sharedDeps);
    }
    expect(activityLog.events.map(({ extra }) => extra?.occurrenceCount)).toEqual([1, 2, 4]);
  });

  it.each([
    ["no index", "runId=run-picture&messageId=msg-picture"],
    ["an index past the list", "runId=run-picture&messageId=msg-picture&index=16"],
    ["an index that is no number", "runId=run-picture&messageId=msg-picture&index=1e1"],
    ["an unsafe message id", "runId=run-picture&messageId=..%2Fm&index=1"],
    ["a repeated key", `${QUERY}&index=1`],
    ["an unknown key", `${QUERY}&path=a`],
  ])("reads nothing for %s", (_label, query) => {
    const { result, asked } = read(query);
    expect(result).toEqual(NONE);
    expect(asked).toEqual([]);
  });

  it.each([
    ["no picture", null],
    ["another run's picture", { ...PICTURE, runId: "run-other" }],
    ["another message's picture", { ...PICTURE, messageId: "msg-other" }],
    ["another file", { ...PICTURE, index: 0 }],
    ["a format that breaks the contract", { ...PICTURE, mime: "image/svg+xml" }],
  ])("fails closed when the source answers %s", (_label, picture) => {
    expect(read(QUERY, { picture }).result).toEqual(NONE);
  });
});
