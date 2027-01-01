import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { checkBffRouteAuthority } from "./bff-route-authority.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createRunRegistry } from "./runs.js";
import { UI_HOST } from "./server.js";
import { createInMemoryUiStore } from "./store/index.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";
import { API_ROUTES } from "./routes.js";
import {
  isRequestAuthorityEnded,
  requestAuthorityRanOut,
  shareRequestStreamAuthority,
} from "./sse-write.js";

const CORRELATION_ID = "bff-session-refusal";

describe("BFF route authority", () => {
  it.each([
    { method: "GET", path: "/api/files/tree", status: 200 },
    { method: "POST", path: "/api/files/create", status: 201 },
    { method: "GET", path: "/api/chats", status: 200 },
    // A send refused here stored nothing, and says so: the window keeps the text (lab find D6).
    { method: "POST", path: "/api/desktop/chat", status: 400, refusedAtTheDoor: true },
  ])(
    "requires a paired browser before dispatching $method $path",
    async ({ method, path, status, refusedAtTheDoor }) => {
      const { channel, cookie } = createPairedBrowserFixture();
      const activityLog = createBufferedServerLogSink();
      const handlerDeps: UiHandlerDeps = {
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        env: {},
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: () => undefined,
        store: createInMemoryUiStore(),
        codingAppSessionChannel: channel,
        activityLog,
      };
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-bff-session-")));
      const { server, port } = await startUiTestServer({
        staticRoot: root,
        csp: "default-src 'none'",
        handlerDeps,
      });
      try {
        const base = `http://${UI_HOST}:${String(port)}`;
        const headers = {
          Origin: base,
          "X-Keiko-CSRF": "1",
          "Content-Type": "application/json",
          "X-Keiko-Correlation-Id": CORRELATION_ID,
        };
        const url = new URL(path, base);
        if (path === "/api/files/tree") url.searchParams.set("root", root);
        if (path === "/api/chats") url.searchParams.set("projectPath", root);
        const entry = join(root, "fixture.txt");
        const body =
          method === "POST"
            ? JSON.stringify({ root, path: "fixture.txt", kind: "file" })
            : undefined;
        const request = { method, ...(body === undefined ? {} : { body }) };
        const refused = await fetch(url, { ...request, headers });
        expect(refused.status).toBe(401);
        const answer: unknown = await refused.json();
        expect(answer).toMatchObject({ error: { code: "BROWSER_SESSION_REQUIRED" } });
        expect((answer as { preBodySessionDenied?: true }).preBodySessionDenied).toBe(
          refusedAtTheDoor,
        );
        const refusal = activityLog.events.find(
          (event) => event.op === "bff.route-authority.refused",
        );
        expect(refusal).toBeDefined();
        if (refusal !== undefined) {
          expect(
            expectActivityLogProof(
              "bff.route-authority.refused.line",
              formatActivityLogProofLine(refusal),
            ),
          ).toMatchObject({
            op: "bff.route-authority.refused",
            correlationId: CORRELATION_ID,
            errorKind: "authority-denied",
            routeTemplate: path,
            reason: "missing-human-authority",
          });
        }
        if (method === "POST") await expect(stat(entry)).rejects.toMatchObject({ code: "ENOENT" });
        const paired = await fetch(url, {
          ...request,
          headers: { ...headers, Cookie: cookie },
        });
        expect(paired.status).toBe(status);
        await paired.arrayBuffer();
        if (path === "/api/files/create") expect((await stat(entry)).isFile()).toBe(true);
      } finally {
        await closeUiTestServer(server);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("observes browser authority without renewing idle expiry", () => {
    let now = 1_000;
    const { channel, cookie } = createPairedBrowserFixture({ now: () => now, idleTtlMs: 1_000 });
    const deps = { codingAppSessionChannel: channel, activityLog: createBufferedServerLogSink() };
    const req = new IncomingMessage(new Socket());
    req.headers = { cookie };
    const route = { authority: "human", pattern: "/api/test" } as const;

    now = 1_999;
    expect(checkBffRouteAuthority(deps, req, route)).toBe(true);
    now = 2_000;
    expect(checkBffRouteAuthority(deps, req, route)).toBe(false);
  });

  it.each(["its time ran out", "a sign-out"])(
    "lets an admitted request, and its double, know when %s ended its session",
    (end) => {
      let now = 1_000;
      const { channel, cookie } = createPairedBrowserFixture({ now: () => now, idleTtlMs: 1_000 });
      const deps = { codingAppSessionChannel: channel, activityLog: createBufferedServerLogSink() };
      const req = new IncomingMessage(new Socket());
      req.headers = { cookie };
      const double = new IncomingMessage(new Socket());
      expect(checkBffRouteAuthority(deps, req, { authority: "human", pattern: "/api/test" })).toBe(
        true,
      );
      shareRequestStreamAuthority(req, double);
      expect(requestAuthorityRanOut(double)).toBe(false);
      if (end === "a sign-out") channel.signOut(cookie.split("=")[1]);
      else now = 2_000;
      for (const request of [req, double]) {
        expect(isRequestAuthorityEnded(request)).toBe(true);
        expect(requestAuthorityRanOut(request)).toBe(end !== "a sign-out");
      }
    },
  );

  it.each([
    { authority: "human", reason: "authorization-header-on-human-route" },
    { authority: undefined, reason: "unclassified-route" },
  ] as const)("refuses $reason even with a paired session", ({ authority, reason }) => {
    const { channel, cookie } = createPairedBrowserFixture();
    const activityLog = createBufferedServerLogSink();
    const req = new IncomingMessage(new Socket());
    req.headers = {
      cookie,
      authorization: "Bearer fixture",
      "x-keiko-correlation-id": CORRELATION_ID,
    };
    const pattern = "/api/test";
    expect(
      checkBffRouteAuthority({ codingAppSessionChannel: channel, activityLog }, req, {
        authority,
        pattern,
      }),
    ).toBe(false);
    expect(activityLog.events).toContainEqual(
      expect.objectContaining({
        op: "bff.route-authority.refused",
        correlationId: CORRELATION_ID,
        errorKind: "authority-denied",
        extra: { routeTemplate: pattern, reason, completeness: "complete", loss: "none" },
      }),
    );
  });

  // A run holds only its capabilities. None of them answers an approval or changes a mode: every
  // route of that kind is a human route, and a human route refuses any Authorization header.
  it("admits no run capability on any route a person decides, paired or not", () => {
    const { channel, cookie } = createPairedBrowserFixture();
    const deps = { codingAppSessionChannel: channel, activityLog: createBufferedServerLogSink() };
    const admits = (
      route: (typeof API_ROUTES)[number],
      headers: Readonly<Record<string, string>>,
    ): boolean => {
      const req = new IncomingMessage(new Socket());
      req.method = route.method;
      req.headers = { ...headers };
      return checkBffRouteAuthority(deps, req, route);
    };
    const human = API_ROUTES.filter((route) => route.authority === "human");
    const decisions = human.filter((route) =>
      /\/(approvals?|approve|reject|approval-review|autonomy-policy|resume|follow-up)\b/u.test(
        route.pattern,
      ),
    );
    expect(decisions.length).toBeGreaterThanOrEqual(8);
    for (const route of human) {
      const capability = { authorization: "Bearer run-capability" };
      expect([route.pattern, admits(route, capability)]).toEqual([route.pattern, false]);
      expect([route.pattern, admits(route, { ...capability, cookie })]).toEqual([
        route.pattern,
        false,
      ]);
    }
    // Negative control: the same routes answer the paired window.
    for (const route of decisions) expect(admits(route, { cookie })).toBe(true);
  });
});

describe("what restarts an open window's quiet time (ADR-0141 D5)", () => {
  it.each([
    { headers: {}, uses: 0 },
    { headers: { "x-keiko-person-action": "1" }, uses: 1 },
  ])("counts $uses use for an admitted write with these headers", ({ headers, uses }) => {
    const { channel, cookie } = createPairedBrowserFixture();
    const noteUse = vi.fn();
    const req = new IncomingMessage(new Socket());
    req.method = "POST";
    req.headers = { cookie, ...headers };
    const deps = {
      codingAppSessionChannel: { ...channel, browserApproval: { noteUse } as never },
      activityLog: createBufferedServerLogSink(),
    };
    expect(checkBffRouteAuthority(deps, req, { authority: "human", pattern: "/api/test" })).toBe(
      true,
    );
    expect(noteUse).toHaveBeenCalledTimes(uses);
  });
});
