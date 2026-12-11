import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { checkBffRouteAuthority } from "./bff-route-authority.js";
import { createPairedBrowserFixture } from "./coding-app-session/_support.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createRunRegistry } from "./runs.js";
import { UI_HOST } from "./server.js";
import { createInMemoryUiStore } from "./store/index.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";

const CORRELATION_ID = "bff-session-refusal";

describe("BFF route authority", () => {
  it.each([
    { method: "GET", path: "/api/files/tree" },
    { method: "POST", path: "/api/files/create" },
    { method: "GET", path: "/api/chats" },
  ])("requires a paired browser before dispatching $method $path", async ({ method, path }) => {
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
    const { server, port } = await startUiTestServer({
      staticRoot: tmpdir(),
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
      const request = { method, ...(method === "POST" ? { body: "{}" } : {}) };
      const refused = await fetch(`${base}${path}`, { ...request, headers });
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ error: { code: "BROWSER_SESSION_REQUIRED" } });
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
      const paired = await fetch(`${base}${path}`, {
        ...request,
        headers: { ...headers, Cookie: cookie },
      });
      expect(paired.status).not.toBe(401);
      await paired.arrayBuffer();
    } finally {
      await closeUiTestServer(server);
    }
  });

  it("observes browser authority without renewing idle expiry", () => {
    let now = 1_000;
    const { channel, cookie } = createPairedBrowserFixture({ now: () => now, idleTtlMs: 1_000 });
    const deps = { codingAppSessionChannel: channel, activityLog: createBufferedServerLogSink() };
    const req = { headers: { cookie } } as IncomingMessage;
    const route = { authority: "human", pattern: "/api/test" } as const;

    now = 1_999;
    expect(checkBffRouteAuthority(deps, req, route)).toBe(true);
    now = 2_000;
    expect(checkBffRouteAuthority(deps, req, route)).toBe(false);
  });

  it.each([
    { authority: "human", reason: "authorization-header-on-human-route" },
    { authority: undefined, reason: "unclassified-route" },
  ] as const)("refuses $reason even with a paired session", ({ authority, reason }) => {
    const { channel, cookie } = createPairedBrowserFixture();
    const activityLog = createBufferedServerLogSink();
    const req = {
      headers: {
        cookie,
        authorization: "Bearer fixture",
        "x-keiko-correlation-id": CORRELATION_ID,
      },
    } as IncomingMessage;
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
});
