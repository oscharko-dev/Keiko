import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  BFF_INTERNAL_DISPATCH_HEADER,
  BFF_INTERNAL_DISPATCH_ROUTES,
  bffInternalDispatchFetch,
  isBffInternalDispatch,
} from "./bff-internal-dispatch.js";
import { checkBffRouteAuthority } from "./bff-route-authority.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";

const ORIGIN = "http://127.0.0.1:1";

async function presentedCredential(): Promise<string> {
  let seen: Headers | undefined;
  const fetchFn: typeof fetch = (_input, init) => {
    seen = new Headers(init?.headers);
    return Promise.resolve(new Response("{}"));
  };
  await bffInternalDispatchFetch(ORIGIN, fetchFn)(`${ORIGIN}/api/editor/agent/snapshot`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  expect(seen?.get("accept")).toBe("application/json");
  return seen?.get(BFF_INTERNAL_DISPATCH_HEADER) ?? "";
}

function request(headers: IncomingMessage["headers"], method = "POST"): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  req.method = method;
  return req;
}

function unpairedDeps(): Parameters<typeof checkBffRouteAuthority>[0] {
  const { channel } = createPairedBrowserFixture();
  return { codingAppSessionChannel: channel, activityLog: createBufferedServerLogSink() };
}

describe("BFF internal dispatch", () => {
  it("opens exactly the BFF's own Editor agent routes without a browser", async () => {
    const credential = await presentedCredential();
    expect(credential.length).toBeGreaterThanOrEqual(43);
    for (const route of BFF_INTERNAL_DISPATCH_ROUTES) {
      const [method = "", pattern = ""] = route.split(" ");
      const req = request({ [BFF_INTERNAL_DISPATCH_HEADER]: credential }, method);
      expect(checkBffRouteAuthority(unpairedDeps(), req, { authority: "human", pattern })).toBe(
        true,
      );
    }
  });

  it("refuses the credential for a method the BFF's own client does not use", async () => {
    const credential = await presentedCredential();
    for (const [method, pattern] of [
      ["GET", "/api/editor/agent/actions"],
      ["DELETE", "/api/editor/agent/sessions"],
      ["PUT", "/api/editor/verification/agent-runs"],
    ] as const) {
      const req = request({ [BFF_INTERNAL_DISPATCH_HEADER]: credential }, method);
      expect(isBffInternalDispatch(req, pattern)).toBe(false);
    }
    const allowed = request({ [BFF_INTERNAL_DISPATCH_HEADER]: credential }, "post");
    expect(isBffInternalDispatch(allowed, "/api/editor/agent/actions")).toBe(true);
  });

  it("refuses the credential on any other human route", async () => {
    const credential = await presentedCredential();
    const deps = unpairedDeps();
    const req = request({ [BFF_INTERNAL_DISPATCH_HEADER]: credential });
    for (const pattern of ["/api/files/tree", "/api/editor/agent/producer/turn", "/api/chats"]) {
      expect(checkBffRouteAuthority(deps, req, { authority: "human", pattern })).toBe(false);
    }
  });

  it.each([
    { name: "a wrong credential", value: "x".repeat(43) },
    { name: "an empty credential", value: "" },
    { name: "a repeated header", value: ["a", "b"] },
  ])("refuses $name", ({ value }) => {
    const req = request({ [BFF_INTERNAL_DISPATCH_HEADER]: value });
    expect(isBffInternalDispatch(req, "/api/editor/agent/actions")).toBe(false);
    expect(
      checkBffRouteAuthority(unpairedDeps(), req, {
        authority: "human",
        pattern: "/api/editor/agent/actions",
      }),
    ).toBe(false);
  });

  it("still refuses an Authorization header beside a valid credential", async () => {
    const credential = await presentedCredential();
    const req = request({
      [BFF_INTERNAL_DISPATCH_HEADER]: credential,
      authorization: "Bearer fixture",
    });
    expect(
      checkBffRouteAuthority(unpairedDeps(), req, {
        authority: "human",
        pattern: "/api/editor/agent/actions",
      }),
    ).toBe(false);
  });

  it.each([
    { name: "another port", url: "http://127.0.0.1:2/api/editor/agent/actions", method: "POST" },
    { name: "another host", url: "http://192.0.2.1:1/api/editor/agent/actions", method: "POST" },
    { name: "HTTPS", url: "https://127.0.0.1:1/api/editor/agent/actions", method: "POST" },
    { name: "user info", url: "http://u:p@127.0.0.1:1/api/editor/agent/actions", method: "POST" },
    { name: "another route", url: `${ORIGIN}/api/files/tree`, method: "GET" },
    { name: "another method", url: `${ORIGIN}/api/editor/agent/actions`, method: "DELETE" },
    { name: "a default GET", url: `${ORIGIN}/api/editor/agent/actions`, method: undefined },
  ])("never sends the credential to $name", async ({ url, method }) => {
    let sent = 0;
    const fetchFn: typeof fetch = () => {
      sent += 1;
      return Promise.resolve(new Response("{}"));
    };
    await expect(
      bffInternalDispatchFetch(ORIGIN, fetchFn)(url, method === undefined ? {} : { method }),
    ).rejects.toThrow("bff-internal-dispatch-target-refused");
    expect(sent).toBe(0);
  });

  it("sends an allowed request on the bound origin without following a redirect", async () => {
    let seen: RequestInit | undefined;
    const fetchFn: typeof fetch = (_input, init) => {
      seen = init;
      return Promise.resolve(new Response("{}"));
    };
    await bffInternalDispatchFetch(
      ORIGIN,
      fetchFn,
    )(new Request(`${ORIGIN}/api/editor/agent/sessions?limit=1`));
    expect(seen?.method).toBe("GET");
    expect(seen?.redirect).toBe("manual");
    expect(new Headers(seen?.headers).has(BFF_INTERNAL_DISPATCH_HEADER)).toBe(true);
  });

  it("records an admitted internal dispatch apart from paired browser traffic", async () => {
    const credential = await presentedCredential();
    const activityLog = createBufferedServerLogSink();
    const { channel } = createPairedBrowserFixture();
    const req = request({ [BFF_INTERNAL_DISPATCH_HEADER]: credential }, "POST");
    expect(
      checkBffRouteAuthority({ codingAppSessionChannel: channel, activityLog }, req, {
        authority: "human",
        pattern: "/api/editor/agent/actions",
      }),
    ).toBe(true);
    const line = activityLog.events.find(
      (event) => event.op === "bff.route-authority.internal-dispatch",
    );
    expect(
      expectActivityLogProof(
        "bff.route-authority.internal-dispatch.line",
        formatActivityLogProofLine(line ?? {}),
      ),
    ).toMatchObject({
      op: "bff.route-authority.internal-dispatch",
      routeTemplate: "/api/editor/agent/actions",
      method: "POST",
    });
    expect(JSON.stringify(activityLog.events)).not.toContain(credential);
  });
});
