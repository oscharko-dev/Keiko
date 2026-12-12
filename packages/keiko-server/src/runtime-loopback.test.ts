import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCspHeader } from "./csp.js";
import {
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
    expect(runtime.server.requestTimeout).toBe(RUNTIME_LOOPBACK_REQUEST_TIMEOUT_MS);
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
