import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  proxiedPlainForwarder,
  proxiedUpstreamConnector,
  type PlainForwarder,
  startRegistryEgressProxy,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import { writeRegistryEgressUserconfig } from "./registryEgressUserconfig.js";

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

  it("speaks only to a credential-free http proxy", () => {
    expect(() => proxiedUpstreamConnector("https://proxy.example.test:3128")).toThrow(TypeError);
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
    options: { method?: string; credential?: string; authorization?: string } = {},
  ): Promise<{ status: number; body: string }> {
    const credential = options.credential ?? proxy.credential;
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port: Number(new URL(proxy.url).port),
          method: options.method ?? "GET",
          path: target,
          headers: {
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
      request.end();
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

  it("sends the read through Keiko's forward proxy in absolute form", async () => {
    const corporate = await plainServer();
    const base = "http://nexus.example.test:8081/repository/npm-group/";
    const proxy = await plainEgress(
      base,
      proxiedPlainForwarder(`http://127.0.0.1:${String(corporate.port)}`),
    );
    // Review of the combined #4878/#4877 PR: the registry credential must not cross the proxy.
    const reply = await viaProxy(proxy, `${base}left-pad`, { authorization: "Basic cmVnaXN0cnk=" });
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
