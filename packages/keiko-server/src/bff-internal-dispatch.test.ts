import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  BFF_INTERNAL_DISPATCH_HEADER,
  BFF_INTERNAL_DISPATCH_ROUTES,
  bffInternalDispatchFetch,
  isBffInternalDispatch,
} from "./bff-internal-dispatch.js";
import { checkBffRouteAuthority } from "./bff-route-authority.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";

async function presentedCredential(): Promise<string> {
  let seen: Headers | undefined;
  const fetchFn: typeof fetch = (_input, init) => {
    seen = new Headers(init?.headers);
    return Promise.resolve(new Response("{}"));
  };
  await bffInternalDispatchFetch(fetchFn)("http://127.0.0.1:1/api/editor/agent/snapshot", {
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
});
