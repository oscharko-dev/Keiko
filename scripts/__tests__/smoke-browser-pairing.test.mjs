// The installed smokes present the app-session cookie the way a browser does (RFC 6265 5.1.4): only
// where an issued, live projection's Path covers the request. The issued set comes from the
// server's own serializer, so a narrowed projection that stops covering a smoke route fails here.
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";

import {
  APP_SESSION_ACTIVE_COOKIE_COUNT,
  serializeSessionCookies,
} from "../../packages/keiko-server/dist/coding-app-session/sessionCookie.js";
import {
  cookieForPath,
  liveSessionCookies,
  pairedSmokeFetch,
  pairSmokeBrowser,
  prepareSmokeUiLaunch,
  reserveLoopbackPort,
  transportFailureCode,
} from "../lib/smoke-browser-pairing.mjs";

const issued = liveSessionCookies(
  serializeSessionCookies("token-a", { secure: false, maxAgeSeconds: 3600 }),
);

describe("smoke browser cookie scoping", () => {
  it("keeps only the live projections, never an expired retirement", () => {
    expect(issued).toHaveLength(APP_SESSION_ACTIVE_COOKIE_COUNT);
    expect(issued.map(({ path }) => path)).not.toContain("/api");
  });

  it("covers the routes the installed smokes exercise", () => {
    for (const route of ["/api/memory", "/api/projects", "/api/coding-workbench/runs"]) {
      expect(cookieForPath(issued, route)).toBe("keiko_coding_app_session=token-a");
    }
  });

  it("sends nothing where no projection's Path covers the request", () => {
    const narrow = liveSessionCookies([
      "keiko_coding_app_session=token-b; Path=/api/coding-workbench; HttpOnly; Max-Age=60",
    ]);
    expect(cookieForPath(narrow, "/api/memory")).toBeUndefined();
    expect(cookieForPath(narrow, "/api/coding-workbenchx")).toBeUndefined();
    expect(cookieForPath(narrow, "/api/coding-workbench/runs")).toBe(
      "keiko_coding_app_session=token-b",
    );
  });

  it("drops cookies without a path, with an empty value or with no remaining lifetime", () => {
    expect(
      liveSessionCookies([
        "keiko_coding_app_session=token-c; HttpOnly",
        "keiko_coding_app_session=; Path=/api; Max-Age=0",
        "keiko_coding_app_session=token-d; Path=/api/memory; Max-Age=0",
        "other=token-e; Path=/api",
      ]),
    ).toEqual([]);
  });
});

describe("smoke browser session origin binding", () => {
  async function listen(handler) {
    const seen = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url, cookie: req.headers.cookie });
      handler(req, res);
    });
    await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
    const origin = `http://127.0.0.1:${String(server.address().port)}`;
    return { server, origin, seen };
  }

  it("sends the cookie to the paired origin and refuses any other before sending", async () => {
    const paired = await listen((_req, res) => res.end("{}"));
    const other = await listen((_req, res) => res.end("{}"));
    try {
      const smokeFetch = pairedSmokeFetch(issued, paired.origin);
      expect((await smokeFetch(`${paired.origin}/api/projects`)).status).toBe(200);
      expect(paired.seen[0]?.cookie).toMatch(/^keiko_coding_app_session=/u);
      await expect(smokeFetch(`${other.origin}/api/projects`)).rejects.toThrow(/bound to/u);
      expect(other.seen).toEqual([]);
    } finally {
      paired.server.close();
      other.server.close();
    }
  });

  it("never follows a redirect with the session cookie", async () => {
    const other = await listen((_req, res) => res.end("{}"));
    const paired = await listen((_req, res) => {
      res.writeHead(302, { Location: `${other.origin}/api/projects` });
      res.end();
    });
    try {
      const smokeFetch = pairedSmokeFetch(issued, paired.origin);
      await expect(smokeFetch(`${paired.origin}/api/projects`)).rejects.toThrow();
      expect(other.seen).toEqual([]);
    } finally {
      paired.server.close();
      other.server.close();
    }
  });

  it("pairs with the injected minter and presents the issued session", async () => {
    // The minter is passed in, loaded before any request to the UI, so no module evaluation sits
    // between the unpaired probe and the pairing request (#4673).
    const attestations = [];
    const paired = await listen((req, res) => {
      if (req.url === "/api/coding-workbench/app-session/pair") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          attestations.push(JSON.parse(body));
          res.writeHead(200, {
            "Set-Cookie": serializeSessionCookies("token-b", { secure: false, maxAgeSeconds: 60 }),
          });
          res.end("{}");
        });
        return;
      }
      res.end("{}");
    });
    try {
      const fakeMint = (input) => ({ minted: true, requestId: input.requestId });
      const smokeFetch = await pairSmokeBrowser(paired.origin, "secret", fakeMint);
      expect(attestations).toEqual([
        { minted: true, requestId: expect.stringMatching(/^installable-smoke-/u) },
      ]);
      expect((await smokeFetch(`${paired.origin}/api/projects`)).status).toBe(200);
      expect(paired.seen.at(-1)?.cookie).toMatch(/^keiko_coding_app_session=token-b/u);
    } finally {
      paired.server.close();
    }
  });
});

describe("smoke browser pairing transport failure", () => {
  it("names the closed transport code of the failed pair request", () => {
    const reset = new TypeError("fetch failed", {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
    expect(transportFailureCode(reset)).toBe("UND_ERR_SOCKET");
    expect(transportFailureCode(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(
      "ECONNRESET",
    );
  });

  it("never echoes a free-form code and falls back to unknown", () => {
    expect(transportFailureCode(new Error("no code"))).toBe("unknown");
    expect(transportFailureCode({ code: "secret value with spaces" })).toBe("unknown");
    expect(transportFailureCode(undefined)).toBe("unknown");
    expect(transportFailureCode({ code: "SECRETTOKENABC" })).toBe("unknown");
    expect(transportFailureCode({ cause: "ECONNRESET" })).toBe("unknown");
    expect(transportFailureCode({ code: "ESECRETTOKEN" })).toBe("unknown");
  });

  it("reads past an unrecognised outer code to the nested transport code", () => {
    const wrapped = Object.assign(new Error("wrapped"), {
      code: "ERR_SMOKE_WRAPPER",
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    });
    expect(transportFailureCode(wrapped)).toBe("ECONNRESET");
  });

  it("stops on a cyclic or deep cause chain", () => {
    const cyclic = new Error("loop");
    cyclic.cause = cyclic;
    expect(transportFailureCode(cyclic)).toBe("unknown");
    const deep = { cause: { cause: { cause: { cause: { code: "ECONNRESET" } } } } };
    expect(transportFailureCode(deep)).toBe("unknown");
    expect(transportFailureCode(deep.cause)).toBe("ECONNRESET");
  });
});

describe("smoke UI launch preparation", () => {
  it("reserves no port when the minter fails to load", async () => {
    const reserved = [];
    const failure = new Error("server bundle missing");
    await expect(
      prepareSmokeUiLaunch("/repo", {
        loadMinter: () => Promise.reject(failure),
        reservePort: () => {
          reserved.push("port");
          return Promise.resolve(1);
        },
      }),
    ).rejects.toBe(failure);
    expect(reserved).toEqual([]);
  });

  it("loads the minter before it reserves the port", async () => {
    const order = [];
    const mint = () => undefined;
    const launch = await prepareSmokeUiLaunch("/repo", {
      loadMinter: (root) => {
        order.push(`minter:${root}`);
        return Promise.resolve(mint);
      },
      reservePort: () => {
        order.push("port");
        return Promise.resolve(4242);
      },
    });
    expect(order).toEqual(["minter:/repo", "port"]);
    expect(launch).toEqual({ mintAttestation: mint, port: 4242 });
  });

  // The close callback is held until the test releases it, so a promise that settles before its
  // listener's close callback runs is reported as settled, not pending.
  function controlledListener(address) {
    const held = { closes: 0, release: undefined };
    const createListener = () => ({
      once: () => undefined,
      listen: (_port, _host, ready) => ready(),
      address: () => address,
      close: (closed) => {
        held.closes += 1;
        held.release = closed;
      },
    });
    return { held, createListener };
  }

  async function settlement(promise) {
    const marker = Symbol("pending");
    return await Promise.race([
      promise.then(
        (value) => ({ value }),
        (error) => ({ error }),
      ),
      new Promise((resolveNext) => globalThis.setImmediate(() => resolveNext(marker))),
    ]).then((outcome) => (outcome === marker ? "pending" : outcome));
  }

  it("resolves the reserved port only after its listener's own close callback", async () => {
    const { held, createListener } = controlledListener({ port: 4242, address: "127.0.0.1" });
    const reserved = reserveLoopbackPort({ createListener });
    expect(await settlement(reserved)).toBe("pending");
    expect(held.closes).toBe(1);
    held.release();
    expect(await settlement(reserved)).toEqual({ value: 4242 });
  });

  it("closes the listener before it fails when no IPv4 port was bound", async () => {
    const { held, createListener } = controlledListener("/tmp/socket");
    const reserved = reserveLoopbackPort({ createListener });
    expect(await settlement(reserved)).toBe("pending");
    expect(held.closes).toBe(1);
    held.release();
    const outcome = await settlement(reserved);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.error.message).toMatch(/could not reserve a loopback TCP port/u);
  });
});
