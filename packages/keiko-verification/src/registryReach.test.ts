import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer, Socket, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  proxiedPlainForwarder,
  proxiedUpstreamConnector,
  checkRegistryRoute,
  type RegistryEgressOptions,
} from "./registryEgress.js";

// #4885: with npm's first request, one connection over npm's own route says whether the registry can
// be reached. Everything runs on loopback with a throwaway certificate for "localhost".

let folder: string;
let certificate: { readonly key: string; readonly cert: string };
let caFile: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "keiko-registry-reach-"));
  const key = join(folder, "server.key");
  caFile = join(folder, "server.crt");
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", key, "-out", caFile], { stdio: "ignore" });
  certificate = { key: readFileSync(key, "utf8"), cert: readFileSync(caFile, "utf8") };
});
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  return address.port;
}

/** A port nobody listens on: it was just given back. */
async function closedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  return address.port;
}

const dial = (port: number) => (): Socket => connect({ host: "127.0.0.1", port });

type Route = Pick<RegistryEgressOptions, "connectUpstream" | "forwardUpstream" | "extraCaFile"> & {
  readonly registry: string;
};

/** What the proxy's own check of the route concludes. */
async function reach(route: Route, signal?: AbortSignal): Promise<string | undefined> {
  const { registry, connectUpstream, forwardUpstream, extraCaFile } = route;
  const asked = { registry, connectUpstream, forwardUpstream, extraCaFile };
  return (await checkRegistryRoute(asked, signal))?.reason;
}

const REGISTRY = "https://localhost/npm/";

/** The answer of a forward proxy to a CONNECT, then a relay to `target` when it accepted. */
function connectAnswer(status: string, target?: number): (socket: Socket) => void {
  return (socket) => {
    socket.once("data", () => {
      socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
      if (target === undefined) return;
      const onward = dial(target)();
      onward.on("error", () => socket.destroy());
      onward.pipe(socket);
      socket.pipe(onward);
    });
  };
}

describe("the check of the way to the registry (#4885)", () => {
  it("accepts the registry's certificate only with the authority that npm is given", async () => {
    const port = await listen(createHttpsServer(certificate));
    const options = { registry: REGISTRY, connectUpstream: dial(port) };
    expect(await reach({ ...options, extraCaFile: caFile })).toBeUndefined();
    expect(await reach(options)).toBe("registry-certificate-untrusted");
    // A file that cannot be read adds nothing, as in Node: the certificate is then the reason.
    const gone = join(folder, "gone.crt");
    expect(await reach({ ...options, extraCaFile: gone })).toBe("registry-certificate-untrusted");
  });

  it("refuses a trusted certificate that names another host", async () => {
    const port = await listen(createHttpsServer(certificate));
    const options = { registry: "https://nexus.example.test/", connectUpstream: dial(port) };
    expect(await reach({ ...options, extraCaFile: caFile })).toBe("registry-certificate-invalid");
  });

  it("names a registry nobody answers for, over https and over http", async () => {
    const port = await closedPort();
    expect(await reach({ registry: REGISTRY, connectUpstream: dial(port) })).toBe(
      "registry-unreachable",
    );
    expect(await reach({ registry: `http://127.0.0.1:${String(port)}/npm/` })).toBe(
      "registry-unreachable",
    );
  });

  it("leaves a connection that merely broke to npm's own retries", async () => {
    const port = await listen(
      createServer((socket) => socket.once("data", () => socket.destroy())),
    );
    expect(await reach({ registry: REGISTRY, connectUpstream: dial(port) })).toBeUndefined();
  });

  it("gives no verdict once the run is stopped, before and while it connects", async () => {
    const server = createServer();
    const port = await listen(server);
    const connected = once(server, "connection");
    const options = { registry: REGISTRY, connectUpstream: dial(port) };
    expect(await reach(options, AbortSignal.abort())).toBeUndefined();
    const stop = new AbortController();
    const verdict = reach(options, stop.signal);
    await connected;
    stop.abort();
    expect(await verdict).toBeUndefined();
  });

  it.each([
    ["407 Proxy Authentication Required", "registry-proxy-refused"],
    ["403 Forbidden", "registry-proxy-refused"],
    ["502 Bad Gateway", undefined],
    ["503 Service Unavailable", undefined],
    ["504 Gateway Timeout", undefined],
  ])("takes a forward proxy's answer %s as %s", async (status, expected) => {
    const port = await listen(createServer(connectAnswer(status)));
    const connectUpstream = proxiedUpstreamConnector(`http://127.0.0.1:${String(port)}`);
    expect(await reach({ registry: REGISTRY, connectUpstream })).toBe(expected);
  });

  it("names a server, or a proxy, that does not speak TLS at its https address", async () => {
    const plain = createHttpServer((_request, response) => response.end());
    const port = await listen(plain);
    expect(await reach({ registry: REGISTRY, connectUpstream: dial(port) })).toBe(
      "registry-tls-mismatch",
    );
    const connectUpstream = proxiedUpstreamConnector(`https://127.0.0.1:${String(port)}`);
    expect(await reach({ registry: REGISTRY, connectUpstream })).toBe("registry-tls-mismatch");
  });

  it.each([
    ["CERT_HAS_EXPIRED", "registry-certificate-invalid"],
    ["UNSPECIFIED", "registry-certificate-invalid"],
    ["EAI_AGAIN", undefined],
    ["ETIMEDOUT", undefined],
    ["ENOTFOUND", "registry-unreachable"],
  ])("takes the failure %s as %s and hands it on for the log", async (code, expected) => {
    const failure = Object.assign(new Error("failed"), { code });
    const connectUpstream = (): Socket => {
      const socket = new Socket();
      setImmediate(() => socket.destroy(failure));
      return socket;
    };
    const verdict = await checkRegistryRoute({ registry: REGISTRY, connectUpstream });
    expect(verdict).toEqual(
      expected === undefined ? undefined : { reason: expected, error: failure },
    );
  });

  it("calls only a connection nobody took unreachable, never one that is slow to answer", async () => {
    // The connection's own timer, fired by hand: `connecting` is what tells the two apart.
    const silent = (connecting: boolean): Promise<string | undefined> => {
      const socket = new Socket();
      Object.defineProperty(socket, "connecting", { value: connecting });
      setImmediate(() => socket.emit("timeout"));
      return reach({ registry: REGISTRY, connectUpstream: () => socket });
    };
    expect(await silent(true)).toBe("registry-unreachable");
    expect(await silent(false)).toBeUndefined();
  });

  it("names a forward proxy that does not answer, over https and over http", async () => {
    const proxy = `http://127.0.0.1:${String(await closedPort())}`;
    const connectUpstream = proxiedUpstreamConnector(proxy);
    const forwardUpstream = proxiedPlainForwarder(proxy);
    expect(await reach({ registry: REGISTRY, connectUpstream })).toBe("registry-proxy-unreachable");
    expect(await reach({ registry: "http://nexus.example.test/", forwardUpstream })).toBe(
      "registry-proxy-unreachable",
    );
  });

  it("asks an http registry without a credential and takes any answer but a proxy's sign-in", async () => {
    const seen: (string | undefined)[] = [];
    let status = 401;
    const server = createHttpServer((request, response) => {
      seen.push(request.method, request.url, request.headers.authorization);
      response.writeHead(status).end();
    });
    const forwardUpstream = proxiedPlainForwarder(
      `http://127.0.0.1:${String(await listen(server))}`,
    );
    const options = { registry: "http://nexus.example.test/npm/", forwardUpstream };
    expect(await reach(options)).toBeUndefined();
    status = 407;
    expect(await reach(options)).toBe("registry-proxy-refused");
    const request = ["HEAD", "http://nexus.example.test/npm/", undefined];
    expect(seen).toEqual([...request, ...request]);
  });
});

describe("an https forward proxy (#4885)", () => {
  it("reaches the registry through it, trusting its certificate as npm's", async () => {
    const registry = await listen(createHttpsServer(certificate));
    const port = await listen(createTlsServer(certificate, connectAnswer("200 OK", registry)));
    const proxy = `https://localhost:${String(port)}`;
    const trusted = proxiedUpstreamConnector(proxy, caFile);
    expect(
      await reach({ registry: REGISTRY, connectUpstream: trusted, extraCaFile: caFile }),
    ).toBeUndefined();
    const untrusted = proxiedUpstreamConnector(proxy);
    expect(await reach({ registry: REGISTRY, connectUpstream: untrusted })).toBe(
      "registry-certificate-untrusted",
    );
  });

  it("holds a proxy named by its address against its own certificate, not the registry's name", async () => {
    const key = join(folder, "address.key");
    const cert = join(folder, "address.crt");
    const subject = ["-subj", "/CN=proxy", "-addext", "subjectAltName=IP:127.0.0.1"];
    const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
    execFileSync("openssl", [...request, "-keyout", key, "-out", cert], { stdio: "ignore" });
    const options = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
    const port = await listen(createHttpsServer(options, (_request, response) => response.end()));
    const forwardUpstream = proxiedPlainForwarder(`https://127.0.0.1:${String(port)}`, cert);
    expect(
      await reach({ registry: "http://nexus.example.test/", forwardUpstream }),
    ).toBeUndefined();
  });

  it("forwards a plain read over TLS", async () => {
    const seen: (string | undefined)[] = [];
    const server = createHttpsServer(certificate, (request, response) => {
      seen.push(request.url);
      response.end();
    });
    const proxy = `https://localhost:${String(await listen(server))}`;
    const forwardUpstream = proxiedPlainForwarder(proxy, caFile);
    expect(
      await reach({ registry: "http://nexus.example.test/", forwardUpstream }),
    ).toBeUndefined();
    expect(seen).toEqual(["http://nexus.example.test/"]);
  });
});
