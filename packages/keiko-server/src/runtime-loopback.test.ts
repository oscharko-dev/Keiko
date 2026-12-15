import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { connect } from "node:net";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCspHeader } from "./csp.js";
import {
  applyRequestReceiveDeadline,
  holdRequestReceiveDeadline,
  listenRuntimeLoopback,
  RUNTIME_LOOPBACK_HEADERS_TIMEOUT_MS,
  RUNTIME_LOOPBACK_REQUEST_TIMEOUT_MS,
  type RuntimeLoopbackListener,
} from "./runtime-loopback.js";
import { API_ROUTES } from "./routes.js";
import { createUiServer, UI_HOST } from "./server.js";

let staticRoot: string;
let runtime: RuntimeLoopbackListener;
let server: Server | undefined;

function at(port: number, path: string): string {
  return `http://${UI_HOST}:${String(port)}${path}`;
}

// Sends `method` with the guards a state-changing request needs, so only the listener decides.
function send(port: number, method: string, path: string): Promise<Response> {
  if (method === "GET" || method === "HEAD") return fetch(at(port, path), { method });
  return fetch(at(port, path), {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-CSRF": "1",
      Origin: `http://${UI_HOST}:${String(port)}`,
    },
    body: "{}",
  });
}

function post(port: number, path: string): Promise<Response> {
  return send(port, "POST", path);
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((ready) => {
    probe.listen(0, UI_HOST, ready);
  });
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((closed) => {
    probe.close(() => {
      closed();
    });
  });
  return port;
}

async function startServer(): Promise<number> {
  const port = await freePort();
  server = createUiServer({ staticRoot, csp: buildCspHeader([]), port, runtimeLoopback: runtime });
  const bound = server;
  await new Promise<void>((ready) => {
    bound.listen(port, UI_HOST, ready);
  });
  return port;
}

beforeEach(async () => {
  staticRoot = mkdtempSync(join(tmpdir(), "keiko-runtime-loopback-"));
  writeFileSync(join(staticRoot, "index.html"), "<!doctype html><title>Keiko</title>\n");
  runtime = await listenRuntimeLoopback();
});

afterEach(async () => {
  const open = server;
  server = undefined;
  if (open?.listening === true) {
    await new Promise<void>((closed) => {
      open.close(() => {
        closed();
      });
    });
  }
  await runtime.close();
  rmSync(staticRoot, { recursive: true, force: true });
});

describe("runtime loopback listener", () => {
  it("binds its own loopback port and answers not-ready until a server attaches", async () => {
    expect(runtime.port).toBeGreaterThan(0);
    const response = await fetch(at(runtime.port, "/api/health"));
    expect(response.status).toBe(503);
  });

  it("serves the runtime routes and nothing a browser or a public route reaches", async () => {
    const humanPort = await startServer();
    expect(runtime.port).not.toBe(humanPort);
    // The human port still serves the shell and the public routes.
    expect((await fetch(at(humanPort, "/api/health"))).status).toBe(200);
    expect((await fetch(at(humanPort, "/"))).status).toBe(200);
    // The runtime port serves no static asset, no public route, no human route.
    expect((await fetch(at(runtime.port, "/"))).status).toBe(404);
    expect((await fetch(at(runtime.port, "/api/health"))).status).toBe(404);
    for (const route of API_ROUTES.filter((entry) => entry.authority !== "runtime")) {
      const path = route.pattern.replaceAll(/:[A-Za-z]+/gu, "x");
      const response = await send(runtime.port, route.method, path);
      expect([route.method, route.pattern, response.status]).toEqual([
        route.method,
        route.pattern,
        404,
      ]);
    }
    // A runtime route is reached and judged by its own credential check, not refused as absent.
    const sidecar = await post(runtime.port, "/api/coding-sidecar/tool");
    expect(sidecar.status).not.toBe(404);
    expect(sidecar.status).toBe((await post(humanPort, "/api/coding-sidecar/tool")).status);
  });

  it("checks the Host against its own port", async () => {
    const humanPort = await startServer();
    const response = await fetch(at(runtime.port, "/api/coding-sidecar/tool"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Keiko-CSRF": "1",
        Origin: `http://${UI_HOST}:${String(humanPort)}`,
      },
      body: "{}",
    });
    expect(response.status).toBe(403);
  });

  it("closes with the server it serves", async () => {
    await startServer();
    const open = server;
    if (open === undefined) throw new Error("expected a server");
    await new Promise<void>((closed) => {
      open.close(() => {
        closed();
      });
    });
    await expect(fetch(at(runtime.port, "/api/coding-sidecar/tool"))).rejects.toThrow();
  });

  it("cuts slow clients with the BFF's ingress budgets", () => {
    expect(RUNTIME_LOOPBACK_HEADERS_TIMEOUT_MS).toBe(10_000);
    expect(RUNTIME_LOOPBACK_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(runtime.server.headersTimeout).toBe(RUNTIME_LOOPBACK_HEADERS_TIMEOUT_MS);
    // The request budget is the listener's own receive deadline (pinned below), which the pause
    // gate can hold for an authenticated call; Node's own one could not be held, so it is off.
    expect(runtime.server.requestTimeout).toBe(0);
    expect(runtime.server.listeners("request").length).toBeGreaterThan(0);
  });

  it("hands a listener fault to its owner, and one raised before attach as soon as it attaches", () => {
    const early = new Error("synthetic-early-fault");
    runtime.server.emit("error", early);
    const seen: Error[] = [];
    runtime.attach(
      () => undefined,
      (error) => seen.push(error),
    );
    const late = new Error("synthetic-late-fault");
    runtime.server.emit("error", late);
    expect(seen).toEqual([early, late]);
  });

  it("raises a runtime-listener fault on the server that owns it, which then closes both", async () => {
    await startServer();
    const open = server;
    if (open === undefined) throw new Error("expected a server");
    const faults: Error[] = [];
    open.on("error", (error: Error) => {
      faults.push(error);
      open.close();
    });
    const fault = new Error("synthetic-post-bind-fault");
    runtime.server.emit("error", fault);
    expect(faults).toEqual([fault]);
    await new Promise<void>((closed) => {
      if (!open.listening) closed();
      else open.once("close", closed);
    });
    await expect(fetch(at(runtime.port, "/api/coding-sidecar/tool"))).rejects.toThrow();
  });

  it("raises a fault held from before the server existed only once its owner could handle it", async () => {
    const early = new Error("synthetic-pre-attach-fault");
    runtime.server.emit("error", early);
    let open: Server | undefined;
    expect(() => {
      open = createUiServer({
        staticRoot,
        csp: buildCspHeader([]),
        port: 0,
        runtimeLoopback: runtime,
      });
    }).not.toThrow();
    if (open === undefined) throw new Error("expected a server");
    const owned = open;
    const faults: Error[] = [];
    owned.on("error", (error: Error) => {
      faults.push(error);
      owned.close();
    });
    await new Promise<void>((settled) => setImmediate(settled));
    expect(faults).toEqual([early]);
    await expect(fetch(at(runtime.port, "/api/coding-sidecar/tool"))).rejects.toThrow();
  });
});

// #4698 review: the ONE receive deadline of the loopback listeners, in place of Node's
// requestTimeout. Measured with a short deadline; the listeners use 30 s.
describe("the request receive deadline", () => {
  const RECEIVE_MS = 300;
  let listener: Server | undefined;

  afterEach(async () => {
    const open = listener;
    listener = undefined;
    if (open === undefined) return;
    open.closeAllConnections();
    await new Promise<void>((closed) => {
      open.close(() => {
        closed();
      });
    });
  });

  async function serving(
    handler: (
      req: import("node:http").IncomingMessage,
      res: import("node:http").ServerResponse,
    ) => void,
  ): Promise<number> {
    const created = createHttpServer(handler);
    applyRequestReceiveDeadline(created, RECEIVE_MS);
    listener = created;
    await new Promise<void>((listening) => {
      created.listen(0, UI_HOST, () => {
        listening();
      });
    });
    return (created.address() as AddressInfo).port;
  }

  // Sends the headers and `sent` of `declared` body bytes, then waits for the server's answer.
  function slowRequest(port: number, declared: number, sent: number): Promise<string> {
    return new Promise<string>((answered) => {
      const socket = connect(port, UI_HOST);
      let reply = "";
      socket.on("data", (chunk: Buffer) => {
        reply += chunk.toString("latin1");
      });
      socket.on("close", () => {
        answered(reply);
      });
      socket.on("error", () => undefined);
      socket.write(
        `POST /slow HTTP/1.1\r\nHost: ${UI_HOST}\r\nContent-Length: ${String(declared)}\r\n\r\n` +
          "x".repeat(sent),
      );
    });
  }

  it("keeps Node's header budget and turns Node's request budget off for its own", async () => {
    await serving(() => undefined);
    expect(listener?.headersTimeout).toBe(RUNTIME_LOOPBACK_HEADERS_TIMEOUT_MS);
    expect(listener?.requestTimeout).toBe(0);
  });

  it("answers 408 and ends a request whose body does not arrive in time", async () => {
    const port = await serving(() => undefined);
    const reply = await slowRequest(port, 100, 10);
    expect(reply).toMatch(/^HTTP\/1\.1 408 /u);
  });

  // #4698 review: like Node, the 408 also answers a later request on a kept-alive socket.
  it("answers 408 to a stalled second request on a kept-alive socket", async () => {
    const port = await serving((req, res) => {
      if (req.url === "/first") res.end("first");
    });
    const reply = await new Promise<string>((answered) => {
      const socket = connect(port, UI_HOST);
      let text = "";
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
      });
      socket.on("close", () => {
        answered(text);
      });
      socket.on("error", () => undefined);
      socket.write(
        `GET /first HTTP/1.1\r\nHost: ${UI_HOST}\r\n\r\n` +
          `POST /second HTTP/1.1\r\nHost: ${UI_HOST}\r\nContent-Length: 100\r\n\r\nxx`,
      );
    });
    expect(reply).toMatch(/^HTTP\/1\.1 200 [\s\S]*HTTP\/1\.1 408 /u);
  });

  it("leaves a request alone once it was received whole, however long it is served", async () => {
    const port = await serving((_req, res) => {
      setTimeout(() => {
        res.end("served");
      }, RECEIVE_MS * 3);
    });
    const response = await fetch(`http://${UI_HOST}:${String(port)}/ok`, {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("served");
  });

  it("lets a held request with a large unread body outlast the deadline, then be read whole", async () => {
    const bytes = 8 * 1024 * 1024;
    const port = await serving((req, res) => {
      const resume = holdRequestReceiveDeadline(req);
      setTimeout(() => {
        resume();
        let received = 0;
        req.on("data", (chunk: Buffer) => {
          received += chunk.length;
        });
        req.on("end", () => {
          res.end(String(received));
        });
      }, RECEIVE_MS * 4);
    });
    const response = await fetch(`http://${UI_HOST}:${String(port)}/held`, {
      method: "POST",
      body: "x".repeat(bytes),
    });
    await expect(response.text()).resolves.toBe(String(bytes));
  });

  it("gives a held request a fresh, whole deadline once the hold ends", async () => {
    let resumed = false;
    const port = await serving((req) => {
      const resume = holdRequestReceiveDeadline(req);
      setTimeout(() => {
        resumed = true;
        resume();
      }, RECEIVE_MS * 2);
    });
    const reply = await slowRequest(port, 100, 10);
    // Cut only after the hold ended: the deadline ran out while held never.
    expect(resumed).toBe(true);
    expect(reply).toMatch(/^HTTP\/1\.1 408 /u);
  });
});
