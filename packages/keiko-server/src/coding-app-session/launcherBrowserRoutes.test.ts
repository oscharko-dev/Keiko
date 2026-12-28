import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { decodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session-pairing";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { BrowserOpenerError } from "@oscharko-dev/keiko-security";
import { createLauncherBrowser } from "./launcherBrowser.js";
import {
  createLauncherSessionPairingPort,
  mintLauncherPairingAttestation,
} from "./launcherSessionPairingPort.js";
import { createPairingHold } from "./pairingHold.js";
import { handleLauncherBrowserOpen } from "./launcherBrowserRoutes.js";
import {
  extractSessionCookie,
  postHeaders,
  startAppSessionTestServer,
  type AppSessionTestServer,
} from "./_support.js";

const servers: AppSessionTestServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

it("refuses a startup handoff made during a hold even after a backward clock correction", async () => {
  const secret = "synthetic-startup-handoff-secret-with-32-characters";
  let now = 1_000;
  const clock = (): number => now;
  const pairingHold = createPairingHold(clock);
  let opened = "";
  const server = await startAppSessionTestServer({
    sessionPairingPort: createLauncherSessionPairingPort({ secret, now: clock }),
    pairingHold,
    launcherBrowser: {
      open: (target, origin) =>
        createLauncherBrowser({
          secret,
          port: Number(new URL(origin).port),
          pairingHold,
          open: (_target, url): Promise<void> => {
            opened = url;
            return Promise.resolve();
          },
        }).open(target, origin),
    },
  });
  servers.push(server);
  pairingHold.hold("run-startup");
  now = 3_000;
  const handoff = mintLauncherPairingAttestation({
    secret,
    requestId: "req_launcher-initial",
    issuedAtMs: now,
  });
  now = 2_500;
  pairingHold.release("run-startup");
  now = 3_001;
  const paired = async (proof: unknown): Promise<boolean> => {
    const response = await fetch(`${server.baseUrl}/api/coding-workbench/app-session/pair`, {
      method: "POST",
      headers: postHeaders(),
      body: JSON.stringify(proof),
    });
    return extractSessionCookie(response) !== undefined;
  };
  expect(await paired(handoff)).toBe(false);
  expect(server.deps.codingAppSessionChannel?.sessionCount()).toBe(0);
  const laterStartupHandoff = mintLauncherPairingAttestation({
    secret,
    requestId: "req_launcher-after-recovery",
    issuedAtMs: now,
  });
  expect(await paired(laterStartupHandoff)).toBe(false);

  const response = await fetch(`${server.baseUrl}/api/coding-workbench/app-session/open-browser`, {
    method: "POST",
    headers: { ...postHeaders(), origin: server.baseUrl },
    body: JSON.stringify({ origin: server.baseUrl }),
  });
  expect(await response.json()).toEqual({ state: "opened" });
  const fresh = decodeCodingAppSessionPairingFragment(new URL(opened).hash);
  if (fresh === undefined) throw new Error("expected a fresh handoff");
  now = fresh.issuedAtMs;
  expect(await paired(fresh)).toBe(true);
  expect(await paired(fresh)).toBe(false);
});

it("opens the native browser without authenticating the HTTP requester, then redeems only in the opened browser", async () => {
  const secret = "synthetic-native-handoff-secret-with-32-characters";
  let opened = "";
  const server = await startAppSessionTestServer({
    sessionPairingPort: createLauncherSessionPairingPort({ secret }),
    launcherBrowser: {
      open: (target, origin) =>
        createLauncherBrowser({
          secret,
          port: Number(new URL(origin).port),
          pairingHold: createPairingHold(),
          open: (browser, url): Promise<void> => {
            expect(browser).toBe("firefox");
            opened = url;
            return Promise.resolve();
          },
        }).open(target, origin),
    },
  });
  servers.push(server);
  const response = await fetch(`${server.baseUrl}/api/coding-workbench/app-session/open-browser`, {
    method: "POST",
    headers: { ...postHeaders(), origin: server.baseUrl, "user-agent": "Mozilla Firefox/159.0" },
    body: JSON.stringify({ origin: server.baseUrl }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.json()).toEqual({ state: "opened" });
  expect(server.deps.codingAppSessionChannel?.sessionCount()).toBe(0);
  expect(
    await (await fetch(`${server.baseUrl}/api/coding-workbench/app-session/browser`)).json(),
  ).toEqual({ state: "unavailable" });
  const proof = decodeCodingAppSessionPairingFragment(new URL(opened).hash);
  const paired = await fetch(`${server.baseUrl}/api/coding-workbench/app-session/pair`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify(proof),
  });
  const cookie = extractSessionCookie(paired);
  expect(cookie).toBeDefined();
  if (cookie === undefined) throw new TypeError("missing paired cookie");
  expect(
    await (
      await fetch(`${server.baseUrl}/api/coding-workbench/app-session/browser`, {
        headers: { cookie },
      })
    ).json(),
  ).toMatchObject({ state: "active" });
});

it.each(["opened", "busy", "unavailable", "failed"] as const)(
  "records only the closed %s outcome",
  async (outcome) => {
    const server = await startAppSessionTestServer();
    servers.push(server);
    const events: ServerLogEvent[] = [];
    const req = new IncomingMessage(new Socket());
    req.headers = { host: "localhost:1983", origin: "http://localhost:1983" };
    const pending = handleLauncherBrowserOpen(
      {
        req,
        res: new ServerResponse(req),
        url: new URL("http://localhost:1983/api/coding-workbench/app-session/open-browser"),
        params: {},
        correlationId: "browser-open-proof",
      },
      {
        ...server.deps,
        launcherBrowser: { open: () => Promise.resolve(outcome) },
        activityLog: {
          write: (event) => {
            events.push(event);
          },
        },
      },
    );
    req.emit("data", Buffer.from(JSON.stringify({ origin: "http://localhost:1983" })));
    req.emit("end");
    const result = await pending;
    expect(result.body).toEqual({ state: outcome });
    expect(result.headers?.["Set-Cookie"]).toBeUndefined();
    expectActivityLogProof(
      "coding-app-session.browser-open.outcome",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(events[0]?.extra).toMatchObject({ outcome });
  },
);

it.each([undefined, "http://localhost:1984", "http://evil.invalid:1983"])(
  "refuses missing or foreign origin %s without an opener call",
  async (origin) => {
    const open = vi.fn();
    const server = await startAppSessionTestServer({ launcherBrowser: { open } });
    servers.push(server);
    const response = await fetch(
      `${server.baseUrl}/api/coding-workbench/app-session/open-browser`,
      {
        method: "POST",
        headers: { ...postHeaders(), ...(origin === undefined ? {} : { origin }) },
        body: JSON.stringify({ origin: server.baseUrl }),
      },
    );
    expect(open).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  },
);

it("logs and contains a rejected native opener without returning its error or issuing a cookie", async () => {
  const server = await startAppSessionTestServer({
    launcherBrowser: { open: () => Promise.reject(new Error("PRIVATE_NATIVE_PROOF")) },
  });
  servers.push(server);
  const response = await fetch(`${server.baseUrl}/api/coding-workbench/app-session/open-browser`, {
    method: "POST",
    headers: { ...postHeaders(), origin: server.baseUrl },
    body: JSON.stringify({ origin: server.baseUrl }),
  });
  expect(await response.json()).toEqual({ state: "failed" });
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(server.deps.codingAppSessionChannel?.sessionCount()).toBe(0);
});

it("names why the native opener failed, and never what the error said", async () => {
  const events: ServerLogEvent[] = [];
  const server = await startAppSessionTestServer({
    launcherBrowser: {
      open: (target, origin, correlationId) =>
        createLauncherBrowser({
          secret: "synthetic-native-handoff-secret-with-32-characters",
          port: Number(new URL(origin).port),
          pairingHold: createPairingHold(),
          open: (_target, _url, forwarded) => {
            expect(forwarded).toBe("browser-open-failed");
            return Promise.reject(new BrowserOpenerError("not-started", { code: "EPERM" }));
          },
        }).open(target, origin, correlationId),
    },
  });
  servers.push(server);
  const origin = "http://localhost:1983";
  const req = new IncomingMessage(new Socket());
  req.headers = { host: "localhost:1983", origin };
  const pending = handleLauncherBrowserOpen(
    {
      req,
      res: new ServerResponse(req),
      url: new URL(`${origin}/api/coding-workbench/app-session/open-browser`),
      params: {},
      correlationId: "browser-open-failed",
    },
    { ...server.deps, activityLog: { write: (event) => void events.push(event) } },
  );
  req.emit("data", Buffer.from(JSON.stringify({ origin })));
  req.emit("end");
  expect((await pending).body).toEqual({ state: "failed" });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    level: "warn",
    correlationId: "browser-open-failed",
    extra: { outcome: "failed", failureKind: "EPERM" },
  });
  expect(JSON.stringify(events)).not.toContain("keiko-app-session");
});

it("opens no browser and redeems no proof while a run without a sandbox lives", async () => {
  const secret = "synthetic-native-handoff-secret-with-32-characters";
  const open = vi.fn(() => Promise.resolve("opened" as const));
  const events: ServerLogEvent[] = [];
  const pairingHold = createPairingHold();
  const server = await startAppSessionTestServer({
    sessionPairingPort: createLauncherSessionPairingPort({ secret }),
    launcherBrowser: { open },
    pairingHold,
    activityLog: { write: (event): void => void events.push(event) },
  });
  servers.push(server);
  const minted = mintLauncherPairingAttestation({
    secret,
    requestId: "req_held-0001",
    issuedAtMs: Date.now(),
  });
  const pair = (): Promise<Response> =>
    fetch(`${server.baseUrl}/api/coding-workbench/app-session/pair`, {
      method: "POST",
      headers: postHeaders(),
      body: JSON.stringify(minted),
    });
  pairingHold.hold("run-0001");

  const response = await fetch(`${server.baseUrl}/api/coding-workbench/app-session/open-browser`, {
    method: "POST",
    headers: { ...postHeaders(), origin: server.baseUrl },
    body: JSON.stringify({ origin: server.baseUrl }),
  });
  expect(await response.json()).toEqual({ state: "held" });
  expect(open).not.toHaveBeenCalled();
  expect(
    events.find((event) => event.op === "coding-app-session.browser-open")?.extra,
  ).toMatchObject({
    outcome: "held",
  });
  expect(extractSessionCookie(await pair())).toBeUndefined();

  // Released: the proof that was minted during the run stays dead.
  pairingHold.release("run-0001");
  expect(extractSessionCookie(await pair())).toBeUndefined();
  expect(server.deps.codingAppSessionChannel?.sessionCount()).toBe(0);
});
