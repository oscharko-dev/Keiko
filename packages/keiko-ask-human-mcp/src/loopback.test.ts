import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { newLocalProof } from "./capabilities.js";
import { listenOnLoopback } from "./loopback.js";
import { SERVING_PROOF_PATH, verifyServing } from "./serving-proof.js";

type Options = Parameters<typeof listenOnLoopback>[0];

type Endpoint = Awaited<ReturnType<typeof listenOnLoopback>> & {
  readonly origin: string;
  readonly instance: string;
  readonly secret: string;
  readonly failure: ReturnType<typeof vi.fn>;
  readonly refused: ReturnType<typeof vi.fn>;
  readonly page: ReturnType<typeof vi.fn>;
};

const localPage: Options["page"] = (_request, response) => {
  response.end("Local answer page");
  return Promise.resolve();
};

async function serve(overrides: Partial<Options> = {}): Promise<Endpoint> {
  const instance = newLocalProof();
  const secret = randomUUID();
  const failure = vi.fn();
  const refused = vi.fn();
  const page = vi.fn(localPage);
  const listener = await listenOnLoopback({
    port: 0,
    instance,
    page,
    readSecret: () => secret,
    onFailure: failure,
    refuse: refused,
    ...overrides,
  });
  const origin = "http://127.0.0.1:" + String(listener.port);
  return { ...listener, origin, instance, secret, failure, refused, page };
}

it("only accepts a serving proof from the instance owning the port", async ({ onTestFinished }) => {
  const app = await serve();
  onTestFinished(app.close);
  expect(await verifyServing(app)).toBe(true);
  expect(await verifyServing({ ...app, instance: newLocalProof() })).toBe(false);
  const challenge = await fetch(app.origin + SERVING_PROOF_PATH);
  expect(challenge.status).toBe(404);
  expect(challenge.headers.get("cache-control")).toBe("no-store");
  expect(app.page).not.toHaveBeenCalled();
  expect(app.failure).not.toHaveBeenCalled();
});

it("keeps a foreign page and a different bearer away from both channels", async ({
  onTestFinished,
}) => {
  const mcp = { fetch: vi.fn(), close: vi.fn(() => Promise.resolve()) };
  const app = await serve({ mcp });
  onTestFinished(app.close);
  const foreign = await fetch(app.origin, { headers: { origin: "https://example.invalid" } });
  const missing = await fetch(app.origin, { method: "POST" });
  const stale = await fetch(app.origin + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + randomUUID() },
  });
  expect([foreign.status, missing.status, stale.status]).toEqual([403, 403, 401]);
  expect(app.refused.mock.calls).toEqual([
    ["foreign-origin"],
    ["foreign-origin"],
    ["wrong-secret"],
  ]);
  expect(mcp.fetch).not.toHaveBeenCalled();
  expect(app.page).not.toHaveBeenCalled();
  expect(app.failure).not.toHaveBeenCalled();
});

it("forwards the protocol and the body without ambient browser credentials", async ({
  onTestFinished,
}) => {
  const receive = vi.fn(async (request: Request, bearer: string): Promise<Response> => {
    expect(bearer).toBe(app.secret);
    expect(request.headers.get("mcp-method")).toBe("tools/list");
    for (const name of ["authorization", "cookie", "referer"]) {
      expect(request.headers.has(name)).toBe(false);
    }
    expect(await request.text()).toBe("fixture body");
    return new Response("tool list", { status: 200 });
  });
  const close = vi.fn(() => Promise.resolve());
  const app = await serve({ mcp: { fetch: receive, close } });
  onTestFinished(app.close);
  const response = await fetch(app.origin + "/mcp", {
    method: "POST",
    headers: {
      "mcp-method": "tools/list",
      authorization: "Bearer " + app.secret,
      cookie: "theme=fixture",
      referer: app.origin + "/",
    },
    body: "fixture body",
  });
  expect(await response.text()).toBe("tool list");
  expect(receive).toHaveBeenCalledOnce();
  expect(app.failure).not.toHaveBeenCalled();
  await app.close();
  await app.close();
  expect(close).toHaveBeenCalledOnce();
});

it("does not reflect handler failures to the person or stop later page reads", async ({
  onTestFinished,
}) => {
  const problem = new Error("local renderer failed");
  const page = vi
    .fn<Options["page"]>()
    .mockRejectedValueOnce(problem)
    .mockImplementation(localPage);
  const app = await serve({ page });
  onTestFinished(app.close);
  const failure = await fetch(app.origin);
  expect(failure.status).toBe(500);
  expect(await failure.text()).toBe("");
  expect(app.failure).toHaveBeenCalledExactlyOnceWith(problem, false);
  expect(await (await fetch(app.origin)).text()).toBe("Local answer page");
});
