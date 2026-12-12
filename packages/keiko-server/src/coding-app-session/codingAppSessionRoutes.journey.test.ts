import { describe, expect, it } from "vitest";

import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { CodingAppSessionChannelSnapshot } from "./channelContract.js";
import { DENIAL_ALERT_THRESHOLD } from "./denialWindows.js";
import {
  APP_SESSION_PATHS,
  createFakeSessionPairingPort,
  createStaticContentSource,
  extractSessionCookie,
  fakePairingRequestBody,
  postHeaders,
  startAppSessionTestServer,
  type AppSessionTestServer,
} from "./_support.js";

import {
  createLauncherSessionPairingPort,
  mintLauncherPairingAttestation,
} from "./launcherSessionPairingPort.js";

const LAUNCHER_SECRET = "journey-launcher-pairing-secret-with-32-characters";
const CANARY = { kind: "transcript-probe", body: "milestone-1-bounded-canary" } as const;

// The local-session route path lives here rather than in `_support.ts` because that file is a
// pinned coding-runtime measurement input; adding a member there would change the harness ruler
// digest and force a recalibration for every new session-route entry (issue #3494).
const APP_SESSION_LOCAL_SESSION_PATH = "/api/coding-workbench/app-session/local-session";

function startServer(): Promise<AppSessionTestServer> {
  return startAppSessionTestServer({
    sessionPairingPort: createLauncherSessionPairingPort({ secret: LAUNCHER_SECRET }),
    contentSource: createStaticContentSource(CANARY),
  });
}

async function snapshotContent(
  server: AppSessionTestServer,
  cookie?: string,
): Promise<CodingAppSessionChannelSnapshot["content"]> {
  const response = await fetch(`${server.baseUrl}${APP_SESSION_PATHS.channel}`, {
    headers: cookie === undefined ? {} : { cookie },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as CodingAppSessionChannelSnapshot).content;
}

async function expectSessionRefused(
  server: AppSessionTestServer,
  path: string,
  cookie?: string,
): Promise<void> {
  const response = await fetch(`${server.baseUrl}${path}`, {
    headers: cookie === undefined ? {} : { cookie },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: "BROWSER_SESSION_REQUIRED" } });
}

async function pairSession(server: AppSessionTestServer): Promise<string> {
  const response = await fetch(`${server.baseUrl}${APP_SESSION_PATHS.pair}`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify(
      mintLauncherPairingAttestation({
        secret: LAUNCHER_SECRET,
        requestId: "req_journey_pairing",
        issuedAtMs: Date.now(),
      }),
    ),
  });
  expect(response.status).toBe(200);
  const cookie = extractSessionCookie(response);
  if (cookie === undefined) throw new Error("pairing did not issue a cookie");
  return cookie;
}

// ADR-0141: a refused local-session repair is the content-free acknowledgement with no cookie.
async function ensureLocalSession(
  server: AppSessionTestServer,
  cookie?: string,
): Promise<string | undefined> {
  const response = await fetch(`${server.baseUrl}${APP_SESSION_LOCAL_SESSION_PATH}`, {
    method: "POST",
    headers: postHeaders(cookie),
  });
  expect(response.status).toBe(200);
  return extractSessionCookie(response);
}

async function readStreamContent(
  server: AppSessionTestServer,
  cookie?: string,
): Promise<CodingAppSessionChannelSnapshot["content"]> {
  const response = await fetch(`${server.baseUrl}${APP_SESSION_PATHS.stream}`, {
    headers: cookie === undefined ? {} : { cookie },
  });
  const body = response.body;
  if (body === null) throw new Error("stream had no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!buffer.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  const dataLine = buffer.split("\n").find((line) => line.startsWith("data:")) ?? "data:{}";
  return (JSON.parse(dataLine.slice("data:".length).trim()) as CodingAppSessionChannelSnapshot)
    .content;
}

describe("authenticated app-session channel journey (ADR-0141, #2477)", () => {
  it("refuses both the snapshot and stream before browser pairing", async () => {
    const server = await startServer();
    try {
      await expectSessionRefused(server, APP_SESSION_PATHS.channel);
      await expectSessionRefused(server, APP_SESSION_PATHS.stream);
    } finally {
      await server.close();
    }
  });

  it("a paired session reads the bounded payload over snapshot and stream", async () => {
    const server = await startServer();
    try {
      const cookie = await pairSession(server);
      expect(await snapshotContent(server, cookie)).toEqual(CANARY);
      expect(await readStreamContent(server, cookie)).toEqual(CANARY);
    } finally {
      await server.close();
    }
  });

  it("local confirmation restores scoped projections of the same launcher-attested session", async () => {
    const server = await startServer();
    try {
      await expect(ensureLocalSession(server)).resolves.toBeUndefined();
      await expectSessionRefused(server, APP_SESSION_PATHS.channel);
      const cookie = await pairSession(server);
      await expect(ensureLocalSession(server, cookie)).resolves.toBe(cookie);
      expect(await snapshotContent(server, cookie)).toEqual(CANARY);
      expect(await readStreamContent(server, cookie)).toEqual(CANARY);
    } finally {
      await server.close();
    }
  });

  it("local-session stays fail-closed when no pairing authority is composed", async () => {
    const server = await startAppSessionTestServer();
    try {
      await expect(ensureLocalSession(server)).resolves.toBeUndefined();
      await expectSessionRefused(server, APP_SESSION_PATHS.channel);
    } finally {
      await server.close();
    }
  });

  it("rotation cuts the prior cookie and moves access to the new one", async () => {
    const server = await startServer();
    try {
      const cookie = await pairSession(server);
      const response = await fetch(`${server.baseUrl}${APP_SESSION_PATHS.rotate}`, {
        method: "POST",
        headers: postHeaders(cookie),
      });
      const rotated = extractSessionCookie(response);
      if (rotated === undefined) throw new Error("rotation did not re-issue a cookie");
      await expectSessionRefused(server, APP_SESSION_PATHS.channel, cookie);
      expect(await snapshotContent(server, rotated)).toEqual(CANARY);
    } finally {
      await server.close();
    }
  });

  it("sign-out revokes the session", async () => {
    const server = await startServer();
    try {
      const cookie = await pairSession(server);
      await fetch(`${server.baseUrl}${APP_SESSION_PATHS.signOut}`, {
        method: "POST",
        headers: postHeaders(cookie),
      });
      await expectSessionRefused(server, APP_SESSION_PATHS.channel, cookie);
    } finally {
      await server.close();
    }
  });

  it("a session does not survive a server restart (restart expiry)", async () => {
    const first = await startServer();
    let cookie: string;
    try {
      cookie = await pairSession(first);
      expect(await snapshotContent(first, cookie)).toEqual(CANARY);
    } finally {
      await first.close();
    }
    const restarted = await startServer();
    try {
      await expectSessionRefused(restarted, APP_SESSION_PATHS.channel, cookie);
    } finally {
      await restarted.close();
    }
  });
});

function deniedPairingPort(): ReturnType<typeof createFakeSessionPairingPort> {
  return createFakeSessionPairingPort({ shouldApprove: () => false });
}

function capturingDiagnosticsSink(): {
  readonly sink: { record: (record: ServerDiagnosticRecord) => void };
  readonly records: ServerDiagnosticRecord[];
} {
  const records: ServerDiagnosticRecord[] = [];
  return { sink: { record: (record) => records.push(record) }, records };
}

async function attemptPair(server: AppSessionTestServer): Promise<Response> {
  return fetch(`${server.baseUrl}${APP_SESSION_PATHS.pair}`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify(fakePairingRequestBody()),
  });
}

describe("pairing denial-aggregate diagnostic (KEIKO-0838, #2906 round 3)", () => {
  it("threads UNKNOWN_CORRELATION_ID, never an empty string, once denials cross the threshold", async () => {
    const { sink, records } = capturingDiagnosticsSink();
    const server = await startAppSessionTestServer({
      sessionPairingPort: deniedPairingPort(),
      diagnostics: sink,
    });
    try {
      for (let attempt = 0; attempt < DENIAL_ALERT_THRESHOLD; attempt += 1) {
        // Denied pairing still acknowledges with a content-free 200 (fail-closed; never a 401/403
        // that would reveal whether protected content exists -- see this file's top comment).
        expect((await attemptPair(server)).status).toBe(200);
      }
      expect(records).toHaveLength(1);
      expect(records[0]?.correlationId).toBe(UNKNOWN_CORRELATION_ID);
      expect(records[0]?.correlationId).not.toBe("");
      expect(records[0]?.occurrenceCount).toBe(DENIAL_ALERT_THRESHOLD);
    } finally {
      await server.close();
    }
  });

  it("scopes denial windows to the composed graph: an independent server's count never merges into another's", async () => {
    const a = capturingDiagnosticsSink();
    const b = capturingDiagnosticsSink();
    const serverA = await startAppSessionTestServer({
      sessionPairingPort: deniedPairingPort(),
      diagnostics: a.sink,
    });
    const serverB = await startAppSessionTestServer({
      sessionPairingPort: deniedPairingPort(),
      diagnostics: b.sink,
    });
    try {
      // One below threshold on A: must not emit yet.
      for (let attempt = 0; attempt < DENIAL_ALERT_THRESHOLD - 1; attempt += 1) {
        await attemptPair(serverA);
      }
      expect(a.records).toHaveLength(0);

      // A single denial on B must not observe A's near-threshold count (a module-global counter
      // would combine them and cross the threshold here) and must not emit on its own either.
      await attemptPair(serverB);
      expect(b.records).toHaveLength(0);
      expect(a.records).toHaveLength(0);
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });
});
