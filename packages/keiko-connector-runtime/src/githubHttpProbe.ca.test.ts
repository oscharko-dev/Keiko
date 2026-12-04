import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { expect, it, vi } from "vitest";
import { verifyGatewayGitHubConnection, type GitHubGatewayHttpOptions } from "./githubHttpProbe.js";

const LOOPBACK = "127.0.0.1";
const ADMITTED_ADDRESS = "192.168.10.2";
const ENTERPRISE_HOST = "enterprise.fixture.invalid";
const TOKEN = "synthetic-github-private-ca-token";

vi.mock("node:dns/promises", () => ({
  lookup: (hostname: string): Promise<readonly { address: string; family: number }[]> =>
    hostname === ENTERPRISE_HOST
      ? Promise.resolve([{ address: ADMITTED_ADDRESS, family: 4 }])
      : Promise.reject(new Error("Unexpected fixture DNS lookup")),
}));

interface CertificateFiles {
  readonly ca: string;
  readonly issuer: string;
  readonly leaf: string;
  readonly csr: string;
  readonly certificate: string;
  readonly config: string;
}

function issueFixtureCertificate(files: CertificateFiles): void {
  const request = ["req", "-newkey", "rsa:2048", "-nodes", "-config", files.config];
  const sign = ["-set_serial", "1", "-days", "1", "-extfile", files.config, "-extensions", "leaf"];
  execFileSync(
    "openssl",
    [...request, "-x509", "-days", "1", "-keyout", files.issuer, "-out", files.ca],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      ...request,
      "-new",
      "-subj",
      "/CN=Keiko synthetic server",
      "-keyout",
      files.leaf,
      "-out",
      files.csr,
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      files.csr,
      "-CA",
      files.ca,
      "-CAkey",
      files.issuer,
      ...sign,
      "-out",
      files.certificate,
    ],
    { stdio: "pipe" },
  );
}

function fixtureCertificate(directory: string): {
  caBundlePath: string;
  key: Buffer;
  cert: Buffer;
} {
  const files = {
    ca: join(directory, "ca.pem"),
    issuer: join(directory, "issuer.pem"),
    leaf: join(directory, "server.pem"),
    csr: join(directory, "server.csr"),
    certificate: join(directory, "server.crt"),
    config: join(directory, "extensions.cnf"),
  };
  writeFileSync(
    files.config,
    [
      "[req]",
      "distinguished_name=subject",
      "prompt=no",
      "x509_extensions=issuer",
      "[subject]",
      "CN=Keiko synthetic certificate fixture",
      "[issuer]",
      "basicConstraints=critical,CA:TRUE",
      "[leaf]",
      `subjectAltName=DNS:${ENTERPRISE_HOST}`,
      "basicConstraints=critical,CA:FALSE",
      "extendedKeyUsage=serverAuth",
      "",
    ].join("\n"),
  );
  issueFixtureCertificate(files);
  return {
    caBundlePath: files.ca,
    key: readFileSync(files.leaf),
    cert: readFileSync(files.certificate),
  };
}

async function listen(server: Server): Promise<number> {
  const ready = once(server, "listening");
  server.listen(0, LOOPBACK);
  await ready;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing fixture port");
  return address.port;
}

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

function track(sockets: Set<Duplex>, socket: Duplex): void {
  sockets.add(socket);
  socket.once("close", () => {
    sockets.delete(socket);
  });
}

function forwardToFixture(client: Duplex, head: Buffer, port: number, sockets: Set<Duplex>): void {
  const upstream = createConnection({ port, host: LOOPBACK });
  track(sockets, upstream);
  client.on("error", () => {
    upstream.destroy();
  });
  upstream.on("error", () => {
    client.destroy();
  });
  upstream.once("connect", () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
}

it("uses configured private CA trust for an Enterprise Server and withholds the token on failure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-github-ca-"));
  const sockets = new Set<Duplex>();
  const calls: { path: string | undefined; authorization: string | undefined }[] = [];
  const proxy = createServer();
  let origin: ReturnType<typeof createHttpsServer> | undefined;
  try {
    const { caBundlePath, ...identity } = fixtureCertificate(directory);
    origin = createHttpsServer(identity, (request, response) => {
      calls.push({ path: request.url, authorization: request.headers.authorization });
      const body = request.url?.endsWith("/meta")
        ? { installed_version: "3.23.1" }
        : { id: 101, login: "fixture" };
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(JSON.stringify(body));
    });
    origin.on("connection", (socket) => {
      track(sockets, socket);
    });
    proxy.on("connection", (socket) => {
      track(sockets, socket);
    });
    const originPort = await listen(origin);
    const authority = `${ADMITTED_ADDRESS}:${String(originPort)}`;
    proxy.on("connect", (request, client, head) => {
      if (request.url === authority) forwardToFixture(client, head, originPort, sockets);
      else client.destroy();
    });
    const httpsProxy = `http://${LOOPBACK}:${String(await listen(proxy))}`;
    const options = {
      baseUrl: `https://${ENTERPRISE_HOST}:${String(originPort)}/forge`,
      resolveToken: vi.fn(() => TOKEN),
      gatewayLog: (): ReturnType<GitHubGatewayHttpOptions["gatewayLog"]> => ({ write: vi.fn() }),
    };
    await expect(
      verifyGatewayGitHubConnection({ ...options, egress: { httpsProxy } }),
    ).resolves.toEqual({ status: "failed", reason: "tls-untrusted" });
    expect(options.resolveToken).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    const trusted = await verifyGatewayGitHubConnection({
      ...options,
      egress: { httpsProxy, caBundlePath },
    });
    expect(trusted.status, trusted.status === "failed" ? trusted.reason : undefined).toBe(
      "verified",
    );
    expect(trusted).toMatchObject({ status: "verified", target: { addressClass: "private" } });
    expect(calls).toEqual([
      { path: "/forge/api/v3/meta", authorization: undefined },
      { path: "/forge/api/v3/user", authorization: `Bearer ${TOKEN}` },
    ]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all([close(proxy), ...(origin === undefined ? [] : [close(origin)])]);
    rmSync(directory, { recursive: true, force: true });
  }
});
