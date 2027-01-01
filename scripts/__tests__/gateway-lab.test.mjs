// Gateway-only lab (#4877, #4857): its own instruments. The deny proxy must refuse and record every
// destination, the tap must forward unchanged and count only what the gateway served, and the
// verdict must fail a run in which a public package host was tried.
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CaseFailure, closedCode } from "../testing/gateway-lab/cases.mjs";
import { startDenyProxy } from "../testing/gateway-lab/deny-proxy.mjs";
import {
  isDirectStart,
  parseArgs,
  runCase,
  selectedCases,
  verdictText,
} from "../testing/gateway-lab/run.mjs";
import { startGatewayTap } from "../testing/gateway-lab/tap.mjs";

import { checkUpdatePair } from "../testing/gateway-lab/negative-control.mjs";

const closers = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function fakeGateway() {
  const server = createServer((incoming, outgoing) => {
    const status = incoming.url?.endsWith(".tgz") ? 200 : 403;
    outgoing.writeHead(status, { "x-seen-host": incoming.headers.host ?? "" }).end("body");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${String(server.address().port)}/`;
}

function get(url) {
  return new Promise((resolve, reject) => {
    request(url, (response) => {
      response.resume();
      response.once("end", () =>
        resolve({ status: response.statusCode, seenHost: response.headers["x-seen-host"] }),
      );
    })
      .once("error", reject)
      .end();
  });
}

describe("gateway lab instruments", () => {
  it("accepts only a regressed update check and a clean positive control", () => {
    const good = {
      lab: "gateway-only",
      labVersion: "same",
      passed: true,
      publicEgressAttempted: false,
      egressAttempts: [],
      cases: [{ id: "update-check", status: "passed", details: { latestVersion: "2.0.0" } }],
    };
    const bad = {
      ...good,
      passed: false,
      publicEgressAttempted: false,
      egressAttempts: [],
      cases: [{ id: "update-check", status: "failed", reason: "update-host-blocked-before-proxy" }],
    };
    expect(() => checkUpdatePair(0, good, 1, bad)).not.toThrow();
    for (const exit of [0, 2, null]) expect(() => checkUpdatePair(0, good, exit, bad)).toThrow();
    expect(() => checkUpdatePair(0, good, 1, good)).toThrow();
    expect(() => checkUpdatePair(0, good, 1, { ...bad, cases: [] })).toThrow();
    expect(() =>
      checkUpdatePair(0, good, 1, { ...bad, egressAttempts: ["other.invalid"] }),
    ).toThrow();
    expect(() => checkUpdatePair(0, good, 1, { ...bad, labVersion: "other" })).toThrow();
    expect(() =>
      checkUpdatePair(0, good, 1, {
        ...bad,
        cases: [{ ...bad.cases[0], reason: "module-missing" }],
      }),
    ).toThrow();
    expect(() => checkUpdatePair(1, bad, 1, bad)).toThrow();
  });

  it("the deny proxy refuses and records a CONNECT and a plain request", async () => {
    const proxy = await startDenyProxy();
    closers.push(() => proxy.close());
    const { port } = new URL(proxy.url);
    const socket = connect(Number(port), "127.0.0.1");
    socket.write("CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n");
    const [answer] = await once(socket, "data");
    socket.destroy();
    expect(answer.toString("latin1")).toMatch(/^HTTP\/1\.1 403/u);
    const plain = await new Promise((resolve) => {
      request(
        { host: "127.0.0.1", port: Number(port), path: "http://pypi.org/simple/" },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      ).end();
    });
    expect(plain).toBe(403);
    expect(proxy.attempts().map((attempt) => attempt.target)).toEqual([
      "registry.npmjs.org",
      "pypi.org",
    ]);
  });

  it("the tap forwards with the client's Host and counts only successful reads since a time", async () => {
    const tap = await startGatewayTap(await fakeGateway());
    closers.push(() => tap.close());
    const before = Date.now();
    const served = await get(new URL("repository/npm/left-pad-1.3.0.tgz", tap.url));
    const refused = await get(new URL("repository/npm/left-pad", tap.url));
    expect(served.status).toBe(200);
    expect(served.seenHost).toBe(new URL(tap.url).host);
    expect(refused.status).toBe(403);
    expect(tap.served("left-pad-1.3.0.tgz", before)).toBe(1);
    expect(tap.served("left-pad", Date.now() + 1_000)).toBe(0);
    expect(tap.refusals(before)).toEqual({ 403: 1 });
  });

  it("the tap refuses a gateway it cannot tap without TLS termination", async () => {
    await expect(startGatewayTap("https://gateway.example.test/")).rejects.toThrow(
      "gateway-tap-needs-http",
    );
  });

  it("distinguishes a failed case from an interrupted measurement", async () => {
    const context = { tap: { refusals: () => ({}) } };
    const entry = {
      id: "fixture",
      title: "fixture",
      run: async () => {
        throw new CaseFailure("missing dependency");
      },
    };
    await expect(runCase(entry, context)).resolves.toMatchObject({
      status: "failed",
      reason: "missing dependency",
    });
    const broken = {
      ...entry,
      run: async () => {
        throw new Error("private client output");
      },
    };
    await expect(runCase(broken, context)).rejects.toThrow(/^case interrupted: fixture$/u);
  });

  it("a tried public host fails a run whose cases all passed", () => {
    expect(verdictText(0, 6, 0)).toBe("passed");
    expect(verdictText(0, 6, 1)).toBe("failed: a public package host was tried");
    expect(verdictText(2, 6, 1)).toBe("2 of 6 failed");
  });

  it("never passes a run in which no case ran", () => {
    expect(verdictText(0, 0, 0)).toBe("failed: no case ran");
    expect(() => selectedCases("no-such-case")).toThrow("no-cases-selected");
    expect(selectedCases("coding-run").map((entry) => entry.id)).toEqual([
      "coding-run-npm",
      "coding-run-pip",
      "coding-run-uv",
      "coding-run-gradle",
      "coding-run-maven-wrapper",
      "coding-run-maven-unusable-login",
      "coding-run-gradle-unusable-login",
    ]);
  });

  // macOS reaches its temp folder through a symbolic link; a lexical comparison made a direct
  // start exit 0 without running a case.
  it("recognises a direct start through a symbolically linked folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-lab-start-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, "run.mjs");
    writeFileSync(script, "");
    symlinkSync(dir, join(dir, "linked"));
    const moduleUrl = pathToFileURL(script).href;
    expect(isDirectStart(join(dir, "linked", "run.mjs"), moduleUrl)).toBe(true);
    expect(isDirectStart(join(dir, "other.mjs"), moduleUrl)).toBe(false);
    expect(isDirectStart(undefined, moduleUrl)).toBe(false);
  });

  it("requires the gateway and refuses an unknown or valueless flag", () => {
    expect(() => parseArgs([])).toThrow("--nexus <url> is required");
    expect(() => parseArgs(["--nexus"])).toThrow("--nexus needs a value");
    expect(() => parseArgs(["--nexus", "http://127.0.0.1:8081", "--bogus"])).toThrow(
      "unknown argument --bogus",
    );
    expect(parseArgs(["--nexus", "http://127.0.0.1:8081", "--setup"])).toMatchObject({
      nexus: "http://127.0.0.1:8081",
      setup: true,
    });
  });
});

describe("gateway lab failure reasons", () => {
  it("admits a plain code and replaces free text", () => {
    expect(closedCode("integrity-mismatch")).toBe("integrity-mismatch");
    expect(closedCode(undefined)).toBe("none");
    expect(closedCode(undefined, "not-covered")).toBe("not-covered");
    for (const text of ["GET https://host/x failed", "/home/me/pkg", "Line\nbreak", 7]) {
      expect(closedCode(text)).toBe("unrecognized");
    }
  });
});
