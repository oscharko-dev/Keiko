import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect, createServer, Socket, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  proxiedPlainForwarder,
  HTTPS_REQUIRED_SCOPE_REGISTRY,
  proxiedUpstreamConnector,
  type PlainForwarder,
  startRegistryEgressProxy,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import { writeRegistryEgressUserconfig } from "./registryEgressUserconfig.js";

const replies = vi.hoisted((): string[][] => []);
vi.mock("node:dns", async (original) => {
  const dns = await original<typeof import("node:dns")>();
  return {
    ...dns,
    lookup(
      hostname: string,
      _options: unknown,
      callback: (
        error: Error | null,
        answers?: readonly { address: string; family: number }[],
      ) => void,
    ): void {
      const answers = replies.shift();
      if (hostname !== "gateway.fixture.test" || answers === undefined)
        throw new Error("unexpected lookup");
      callback(
        null,
        answers.map((address) => ({ address, family: 4 })),
      );
    },
  };
});

// #4877: in a network that reaches packages only through a corporate forward proxy, the install's
// tunnel to the registry opens through that proxy. Everything runs on loopback: the fake corporate
// proxy answers a CONNECT and then echoes, standing for the registry behind it.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  return address.port;
}

/** A corporate proxy that answers CONNECT with `status` and then echoes the tunnel's bytes. */
async function corporateProxy(
  status: string,
  trailing = "",
): Promise<{ readonly port: number; readonly connects: string[] }> {
  const connects: string[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    let head = "";
    const onData = (chunk: Buffer): void => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      connects.push(head.slice(0, head.indexOf("\r\n")));
      socket.write(`${status}\r\n\r\n${trailing}`);
      const rest = head.slice(end + 4);
      if (rest !== "") socket.write(rest);
      socket.pipe(socket);
    };
    socket.on("data", onData);
  });
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
  });
  return { port: await listen(server), connects };
}

async function egress(
  connectUpstream: (host: string, port: number) => Socket,
): Promise<RegistryEgressProxy> {
  const proxy = await startRegistryEgressProxy({
    registry: "https://nexus.example.test/repository/npm-group/",
    connectUpstream,
  });
  cleanups.push(async () => {
    await proxy.close();
  });
  return proxy;
}

async function tunnel(
  proxy: RegistryEgressProxy,
  authority: string,
): Promise<{ status: string; first: string; socket: Socket }> {
  const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.url).port) });
  cleanups.push(() => {
    socket.destroy();
  });
  await once(socket, "connect");
  const authorization = `Basic ${Buffer.from(`keiko:${proxy.credential}`).toString("base64")}`;
  socket.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${authorization}\r\n\r\n`,
  );
  const [chunk] = (await once(socket, "data")) as [Buffer];
  const first = chunk.toString("latin1");
  return { status: first.split("\r\n")[0] ?? "", first, socket };
}

describe("the install's tunnel through a corporate proxy (#4877)", () => {
  it("opens the approved registry's tunnel through the proxy and relays both directions", async () => {
    const corporate = await corporateProxy("HTTP/1.1 200 Connection established");
    const proxy = await egress(
      proxiedUpstreamConnector(`http://127.0.0.1:${String(corporate.port)}`),
    );

    const { status, socket } = await tunnel(proxy, "nexus.example.test:443");
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    socket.write("client-hello");
    const [echoed] = (await once(socket, "data")) as [Buffer];

    expect(echoed.toString()).toBe("client-hello");
    expect(corporate.connects).toEqual(["CONNECT nexus.example.test:443 HTTP/1.1"]);
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 0 });
  });

  it("keeps bytes the proxy sent right behind its answer", async () => {
    const corporate = await corporateProxy("HTTP/1.0 200 OK", "server-hello");
    const proxy = await egress(
      proxiedUpstreamConnector(`http://127.0.0.1:${String(corporate.port)}`),
    );
    const { socket, first } = await tunnel(proxy, "nexus.example.test:443");
    let received = first;
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
    });
    await expect.poll(() => received).toContain("server-hello");
  });

  it("fails the tunnel when the proxy refuses the CONNECT", async () => {
    const corporate = await corporateProxy("HTTP/1.1 407 Proxy Authentication Required");
    const proxy = await egress(
      proxiedUpstreamConnector(`http://127.0.0.1:${String(corporate.port)}`),
    );
    const { status } = await tunnel(proxy, "nexus.example.test:443");
    expect(status).toBe("HTTP/1.1 502 Bad Gateway");
  });

  it("still refuses every destination but the approved registry before the proxy is dialled", async () => {
    const corporate = await corporateProxy("HTTP/1.1 200 Connection established");
    const proxy = await egress(
      proxiedUpstreamConnector(`http://127.0.0.1:${String(corporate.port)}`),
    );
    const { status } = await tunnel(proxy, "registry.npmjs.org:443");
    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(corporate.connects).toEqual([]);
  });

  it("asks for an IPv6 registry with one pair of brackets", async () => {
    const corporate = await corporateProxy("HTTP/1.1 200 OK");
    const connector = proxiedUpstreamConnector(`http://127.0.0.1:${String(corporate.port)}`);
    for (const host of ["[2001:db8::1]", "2001:db8::1"]) {
      const socket = connector(host, 443);
      await once(socket, "keiko-upstream-ready");
      socket.destroy();
    }
    const line = "CONNECT [2001:db8::1]:443 HTTP/1.1";
    expect(corporate.connects).toEqual([line, line]);
  });

  it.each([
    ["ECONNREFUSED", []],
    ["CERT_HAS_EXPIRED", ["registry-certificate-invalid"]],
  ])(
    "gives no verdict %s that a tunnel of npm's own disproved meanwhile, only one it cannot",
    async (code, expected) => {
      const port = await listen(
        createServer((socket) => cleanups.push(() => void socket.destroy())),
      );
      const check = new Socket();
      const failures: string[] = [];
      let dialled = 0;
      const proxy = await startRegistryEgressProxy({
        registry: "https://registry.example.test/",
        connectUpstream: () => {
          dialled += 1;
          return dialled === 1 ? check : connect({ host: "127.0.0.1", port });
        },
        onUnreachable: ({ reason }) => failures.push(reason),
      });
      cleanups.push(() => proxy.close());
      const { status } = await tunnel(proxy, "registry.example.test:443");
      expect(status).toBe("HTTP/1.1 200 Connection Established");
      const closed = new Promise((resolve) => check.once("close", resolve));
      check.destroy(Object.assign(new Error("refused"), { code }));
      await closed;
      await new Promise((resolve) => setImmediate(resolve));
      expect(failures).toEqual(expected);
    },
  );

  it("speaks only to a credential-free http or https proxy", () => {
    expect(() => proxiedUpstreamConnector("socks5://proxy.example.test:3128")).toThrow(TypeError);
    expect(() => proxiedUpstreamConnector("http://user:secret@proxy.example.test:3128")).toThrow(
      TypeError,
    );
  });
});

describe("the install's registry credential (#4877)", () => {
  const proxy = { url: "http://127.0.0.1:4873", credential: "c".repeat(64) };
  const parent = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-registry-auth-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    return dir;
  };
  const TOKEN = ["gateway", "token", "0123456789"].join("-");

  it("scopes a bearer token to the registry's own path in the owner-only file", () => {
    const path = writeRegistryEgressUserconfig(parent(), proxy, {
      registryAuth: {
        registry: "https://nexus.example.test/repository/npm-group/",
        credential: { kind: "bearer", token: TOKEN },
      },
    }).path;
    expect(readFileSync(path, "utf8")).toContain(
      `//nexus.example.test/repository/npm-group/:_authToken=${TOKEN}\n`,
    );
  });

  it("writes a basic login as npm's _auth for the registry's path", () => {
    const path = writeRegistryEgressUserconfig(parent(), proxy, {
      registryAuth: {
        registry: "https://nexus.example.test/npm/",
        credential: { kind: "basic", username: "builder", password: TOKEN },
      },
    }).path;
    expect(readFileSync(path, "utf8")).toContain(
      `//nexus.example.test/npm/:_auth=${Buffer.from(`builder:${TOKEN}`).toString("base64")}\n`,
    );
  });

  it("gives each scope its registry and its own login, quoted where npm would cut it", () => {
    const path = writeRegistryEgressUserconfig(parent(), proxy, {
      scopes: [
        {
          scope: "@corp",
          url: "https://corp.example.test/npm/",
          credential: { kind: "bearer", token: "to;ken#1" },
        },
        { scope: "@open", spellings: ["@Open"], url: "https://open.example.test/a;v/" },
      ],
    }).path;
    expect(readFileSync(path, "utf8")).toContain(
      "@corp:registry=https://corp.example.test/npm/\n" +
        '//corp.example.test/npm/:_authToken="to;ken#1"\n' +
        '@open:registry="https://open.example.test/a;v/"\n' +
        '@Open:registry="https://open.example.test/a;v/"\n',
    );
  });

  it("writes no registry line without a credential", () => {
    const path = writeRegistryEgressUserconfig(parent(), proxy).path;
    expect(readFileSync(path, "utf8")).not.toMatch(/:_auth(?:Token)?=/u);
  });
});

describe("an internal registry without TLS (#4877)", () => {
  interface Seen {
    readonly url: string;
    readonly host: string | undefined;
    readonly authorization: string | undefined;
    readonly proxyAuthorization: string | undefined;
    readonly nominated: string | string[] | undefined;
    readonly via: string | undefined;
    readonly forwarded: string | string[] | undefined;
    readonly expectation: string | undefined;
  }

  /** An http registry (or a forward proxy in front of one) that records what it was asked. */
  async function plainServer(): Promise<{ readonly port: number; readonly seen: Seen[] }> {
    const seen: Seen[] = [];
    const server = createHttpServer((request, response) => {
      seen.push({
        url: request.url ?? "",
        host: request.headers.host,
        authorization: request.headers.authorization,
        proxyAuthorization: request.headers["proxy-authorization"],
        nominated: request.headers["x-fixture"],
        via: request.headers.via,
        forwarded: request.headers["x-forwarded-for"],
        expectation: request.headers.expect,
      });
      response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no TCP address");
    return { port: address.port, seen };
  }

  async function plainEgress(
    registry: string,
    forwardUpstream?: PlainForwarder,
  ): Promise<RegistryEgressProxy> {
    const proxy = await startRegistryEgressProxy({ registry, forwardUpstream });
    cleanups.push(async () => {
      await proxy.close();
    });
    return proxy;
  }

  function viaProxy(
    proxy: RegistryEgressProxy,
    target: string,
    options: {
      method?: string;
      credential?: string;
      authorization?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; body: string }> {
    const credential = options.credential ?? proxy.credential;
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port: Number(new URL(proxy.url).port),
          agent: false,
          method: options.method ?? "GET",
          path: target,
          headers: {
            ...options.headers,
            "proxy-authorization": `Basic ${Buffer.from(`keiko:${credential}`).toString("base64")}`,
            ...(options.authorization === undefined
              ? {}
              : { authorization: options.authorization }),
          },
        },
        (response) => {
          let body = "";
          response.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
          });
          response.on("end", () => {
            resolve({ status: response.statusCode ?? 0, body });
          });
        },
      );
      request.on("error", reject);
      request.end(options.headers?.["content-length"] === "1" ? "x" : undefined);
    });
  }

  it("forwards a read of the approved http registry without the proxy credential", async () => {
    const registry = await plainServer();
    const base = `http://127.0.0.1:${String(registry.port)}/repository/npm-group/`;
    const proxy = await plainEgress(base);
    const reply = await viaProxy(proxy, `${base}left-pad`, { authorization: "Basic cmVnaXN0cnk=" });
    expect(reply).toEqual({ status: 200, body: '{"ok":true}' });
    expect(registry.seen).toEqual([
      {
        url: "/repository/npm-group/left-pad",
        host: `127.0.0.1:${String(registry.port)}`,
        authorization: "Basic cmVnaXN0cnk=",
        proxyAuthorization: undefined,
      },
    ]);
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 0 });
  });

  it("refuses a credential on a public scoped or default address before opening a socket", async () => {
    const registry = "http://192.0.2.5/npm/";
    const notices: string[] = [];
    const onLogin = (kind: string): void => {
      notices.push(kind);
    };
    const proxy = await startRegistryEgressProxy({
      registry,
      onLogin,
      scopedRoutes: [{ registry: "http://[2001:db8::1]/", onLogin }],
    });
    cleanups.push(() => proxy.close());
    for (const url of [registry, "http://[2001:db8::1]/"]) {
      expect((await viaProxy(proxy, url, { authorization: "Bearer fixture" })).status).toBe(403);
      expect((await viaProxy(proxy, url, { headers: { cookie: "fixture" } })).status).toBe(403);
    }
    expect(notices).toEqual(Array.from({ length: 4 }, () => "https-required"));
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 4 });
  });

  it("does not grant a raw tunnel to mixed schemes on the same authority", async () => {
    const authority = "192.0.2.5:4361";
    const proxy = await startRegistryEgressProxy({
      registry: `https://${authority}/`,
      scopedRoutes: [{ registry: `http://${authority}/npm/` }],
    });
    cleanups.push(() => proxy.close());
    expect((await tunnel(proxy, authority)).status).toBe("HTTP/1.1 403 Forbidden");
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 1 });
  });

  it("gives a login to the most specific scoped registry on one origin", async () => {
    const upstream = await plainServer();
    const registry = `http://127.0.0.1:${String(upstream.port)}/`;
    const notices: string[] = [];
    const proxy = await startRegistryEgressProxy({
      registry,
      onLogin: (): void => {
        notices.push("default");
      },
      scopedRoutes: [
        {
          registry: registry + "npm/",
          onLogin: (): void => {
            notices.push("scope");
          },
        },
      ],
    });
    cleanups.push(() => proxy.close());
    for (const path of ["npm/name", "name"]) {
      expect(
        (await viaProxy(proxy, registry + path, { authorization: "Bearer fixture" })).status,
      ).toBe(200);
    }
    expect(notices).toEqual(["scope", "default"]);
    expect(upstream.seen[0]?.authorization).toBe("Bearer fixture");
  });

  it("checks fresh answers and uses the admitted address on the same socket", async () => {
    const upstream = await plainServer();
    const base = `http://gateway.fixture.test:${String(upstream.port)}/`;
    const observed: string[] = [];
    const proxy = await startRegistryEgressProxy({
      registry: base,
      onLogin: (kind) => observed.push(kind),
    });
    cleanups.push(() => proxy.close());
    const auth = { authorization: "Bearer fixture" };
    const read = async (): Promise<number> => (await viaProxy(proxy, base, auth)).status;
    replies.push(["127.0.0.1", "192.0.2.42"], ["127.0.0.1"], ["192.0.2.42"]);
    expect(await read()).toBe(403);
    expect(await read()).toBe(200);
    expect(await read()).toBe(403);
    expect(observed).toEqual(["https-required", "internal-http", "https-required"]);
    expect(upstream.seen).toHaveLength(1);
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 2 });
  });

  it("drops forwarding metadata and bounds each bodyless registry read", async () => {
    const registry = await plainServer();
    const base = `http://127.0.0.1:${String(registry.port)}/npm/`;
    const proxy = await plainEgress(base);
    const headers = {
      Connection: "X-Fixture",
      "X-Fixture": "fixture",
      Via: "1.1 fixture",
      "X-Forwarded-For": "fixture",
      Expect: "100-continue",
    };
    expect((await viaProxy(proxy, base, { headers })).status).toBe(200);
    expect(registry.seen[0]).toMatchObject({
      nominated: undefined,
      via: undefined,
      forwarded: undefined,
      expectation: undefined,
    });
    for (const extra of [
      { "content-length": "1" },
      { "transfer-encoding": "chunked" },
      { "x-pad": "a".repeat(9000) },
    ]) {
      expect((await viaProxy(proxy, base, { headers: extra })).status).toBe(403);
    }
    expect((await viaProxy(proxy, base + "x".repeat(9000))).status).toBe(403);
    expect(registry.seen).toHaveLength(1);
    expect(proxy.counts()).toEqual({ allowed: 1, refused: 4 });
  });

  it("refuses another origin, a write, a missing credential and a CONNECT for an http registry", async () => {
    const registry = await plainServer();
    const base = `http://127.0.0.1:${String(registry.port)}/npm/`;
    const proxy = await plainEgress(base);
    expect((await viaProxy(proxy, "http://registry.npmjs.org/left-pad")).status).toBe(403);
    expect(
      (await viaProxy(proxy, `http://127.0.0.1:${String(registry.port + 1)}/npm/x`)).status,
    ).toBe(403);
    expect((await viaProxy(proxy, `${base}x`, { method: "PUT" })).status).toBe(403);
    expect((await viaProxy(proxy, `${base}x`, { credential: "wrong" })).status).toBe(403);
    const { status } = await tunnel(proxy, `127.0.0.1:${String(registry.port)}`);
    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(registry.seen).toEqual([]);
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 4 });
  });

  // One npm process that reads from an https and an http registry asks for a tunnel to both.
  it("refuses a scoped login inside a plaintext CONNECT tunnel", async () => {
    const authority = "192.0.2.9:4362";
    const proxy = await startRegistryEgressProxy({
      registry: "https://default.example.test/",
      scopedRoutes: [{ registry: `http://${authority}/npm/` }],
    });
    cleanups.push(() => proxy.close());
    const { socket } = await tunnel(proxy, authority);
    socket.write(
      "GET /npm/x HTTP/1.1\r\nHost: fixture\r\nAuthorization: Bearer fixture\r\nConnection: close\r\n\r\n",
    );
    const [answer] = (await once(socket, "data")) as [Buffer];
    expect(String(answer)).toContain("403 Registry sign-in requires HTTPS");
    expect(proxy.counts()).toEqual({ allowed: 0, refused: 1 });
  });

  it("serves only reads of the approved origin inside a tunnel to an http registry", async () => {
    const registry = await plainServer();
    const authority = `127.0.0.1:${String(registry.port)}`;
    const failures: string[] = [];
    let refusals = 0;
    const proxy = await startRegistryEgressProxy({
      registry: "https://registry.example.test/",
      scopedRoutes: [{ registry: `http://${authority}/npm/` }],
      onUnreachable: ({ reason }) => failures.push(reason),
      onRefused: () => (refusals += 1),
    });
    cleanups.push(() => proxy.close());
    const ask = async (line: string, extra = ""): Promise<string> => {
      const { socket, status } = await tunnel(proxy, authority);
      expect(status).toBe("HTTP/1.1 200 Connection Established");
      socket.write(`${line} HTTP/1.1\r\n${extra}Host: elsewhere\r\nConnection: close\r\n\r\n`);
      let reply = "";
      for await (const chunk of socket) {
        reply += String(chunk);
        if (reply.includes("\r\n")) break;
      }
      return reply.slice(0, reply.indexOf("\r\n"));
    };
    expect(await ask("GET /npm/left-pad", "Via: fixture\r\n")).toBe("HTTP/1.1 200 OK");
    // A second host in the path stays a path of the approved origin.
    expect(await ask("GET //elsewhere.example.test/x")).toBe("HTTP/1.1 200 OK");
    expect(refusals).toBe(0);
    expect(await ask("PUT /npm/left-pad")).toBe("HTTP/1.1 403 Forbidden");
    expect(await ask("GET http://elsewhere.example.test/x")).toBe("HTTP/1.1 403 Forbidden");
    expect(await ask("GET /npm/x", "Content-Length: 1\r\n")).toBe("HTTP/1.1 403 Forbidden");
    expect(refusals).toBe(3);
    expect(failures).toEqual([]);
    const reads = registry.seen.filter(({ url }) => url !== "/npm/");
    expect(reads[0]?.via).toBeUndefined();
    expect(reads.map(({ url, host }) => [url, host])).toEqual([
      ["/npm/left-pad", authority],
      ["//elsewhere.example.test/x", authority],
    ]);
    // The proxy's own look at this registry happened once, whatever number of reads came.
    expect(registry.seen.length - reads.length).toBe(1);
  });

  it("names the registry it cannot reach once, and whether it is a scope's", async () => {
    const closed = createServer();
    const port = await listen(closed);
    closed.close();
    await once(closed, "close");
    const base = `http://127.0.0.1:${String(port)}/`;
    const seen: unknown[] = [];
    const reported = new EventEmitter();
    const first = once(reported, "failure");
    const proxy = await startRegistryEgressProxy({
      registry: "https://registry.example.test/",
      scopedRoutes: [{ registry: base }],
      onUnreachable: ({ reason, scoped }) => {
        seen.push([reason, scoped]);
        reported.emit("failure");
      },
    });
    cleanups.push(() => proxy.close());
    expect((await viaProxy(proxy, `${base}x`)).status).toBe(502);
    expect((await viaProxy(proxy, `${base}y`)).status).toBe(502);
    await first;
    expect(seen).toEqual([["registry-unreachable", true]]);
  });

  it("tells a scope without a usable registry from any other refused destination", async () => {
    const decisions: string[] = [];
    const proxy = await startRegistryEgressProxy({
      registry: "https://default.example.test/",
      onUnusableLogin: (decision) => decisions.push(decision),
    });
    cleanups.push(() => proxy.close());
    await tunnel(proxy, "elsewhere.example.test:443");
    expect(proxy.refusedUnusableScope()).toBe(false);
    await tunnel(proxy, "unusable-scope-registry.invalid:443");
    expect(proxy.refusedUnusableScope()).toBe(true);
    expect(proxy.counts().refused).toBe(2);
    expect(decisions).toEqual([]);
    await tunnel(proxy, `${new URL(HTTPS_REQUIRED_SCOPE_REGISTRY).host}:443`);
    expect(decisions).toEqual(["https-required"]);
  });

  it("sends the read through Keiko's forward proxy in absolute form", async () => {
    const corporate = await plainServer();
    const base = "http://nexus.example.test:8081/repository/npm-group/";
    const proxy = await plainEgress(
      base,
      proxiedPlainForwarder(`http://127.0.0.1:${String(corporate.port)}`),
    );
    expect((await viaProxy(proxy, base, { authorization: "Bearer fixture" })).status).toBe(403);
    expect(corporate.seen).toEqual([]);
    // The proxy must see no part of the refused read.
    const reply = await viaProxy(proxy, `${base}left-pad`);
    expect(reply.status).toBe(200);
    expect(corporate.seen).toEqual([
      {
        url: `${base}left-pad`,
        host: "nexus.example.test:8081",
        authorization: undefined,
        proxyAuthorization: undefined,
      },
    ]);
    expect(() => proxiedPlainForwarder("http://user:secret@proxy.example.test:3128")).toThrow(
      TypeError,
    );
  });
});
