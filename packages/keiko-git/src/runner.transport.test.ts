// The governed proxy and CA of a connected transfer (ADR-0038, ADR-0128). The transfer runs with no
// global Git configuration, so Keiko's own egress settings reach Git only as explicit `-c` values.
// Real Git against loopback listeners on ephemeral ports; the person's configuration is never read.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { writeFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyGitRemoteFailure } from "./classify.js";
import {
  defaultGitNetworkProcessRunner,
  createGitConnectorCloneRunner,
  createGitConnectorFetchRunner,
  gitConnectorTransportSettings,
} from "./runner.js";
import type { GitProcessResult } from "./types.js";

let root: string;
const servers: (HttpServer | HttpsServer)[] = [];

type Dispatch = Parameters<typeof createGitConnectorCloneRunner>[1];

const realDispatch: Dispatch = (command, args, cwd, env): ChildProcess =>
  spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });

function makeCertificate(): { readonly cert: string; readonly key: string } {
  const key = join(root, "server.key");
  const cert = join(root, "server.crt");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...["-keyout", key, "-out", cert, "-subj", "/CN=127.0.0.1"],
      ...["-addext", "subjectAltName=IP:127.0.0.1"],
    ],
    { stdio: "ignore" },
  );
  return { cert, key };
}

async function listen(server: HttpServer | HttpsServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function pktLine(text: string): string {
  return `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
}

// A repository with no refs: a smart-HTTP clone of it succeeds, which proves the TLS handshake.
function emptyRepositoryHandler(): Parameters<typeof createHttpsServer>[1] {
  const advertisement = `${pktLine("# service=git-upload-pack\n")}0000${pktLine(
    `${"0".repeat(40)} capabilities^{}\0agent=test\n`,
  )}0000`;
  return (request, response) => {
    if (request.url?.includes("info/refs") !== true) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    response.end(advertisement);
  };
}

async function clone(
  run: ReturnType<typeof createGitConnectorCloneRunner>,
  url: string,
): Promise<GitProcessResult> {
  return await run(["clone", "--", url, join(root, "dest")], {
    cwd: root,
    maxBytes: 64 * 1024,
    timeoutMs: 30_000,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-connector-transport-"));
  const home = join(root, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
  rmSync(root, { recursive: true, force: true });
});

it("trusts a scoped corporate CA through a recording CONNECT proxy on a machine fetch", async () => {
  const { cert, key } = makeCertificate();
  const server = createHttpsServer(
    { cert: readFileSync(cert), key: readFileSync(key) },
    emptyRepositoryHandler(),
  );
  const proxy = createHttpServer();
  const onConnect = vi.fn();
  proxy.on("connect", (request, socket) => {
    onConnect(request.method);
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    server.emit("connection", socket);
  });
  const port = await listen(proxy);
  const url = "https://127.0.0.1/app.git";
  const config = join(root, "home", ".gitconfig");
  const session = {
    cwd: root,
    timeoutMs: 10000,
    maxBytes: 65536,
    transport: { systemFile: join(root, "empty-system") },
  };
  const args = ["ls-remote", url];
  writeFileSync(config, `[http "${url}"]\nproxy = http://127.0.0.1:${String(port)}\n`);
  const refused = await defaultGitNetworkProcessRunner(args, session);
  expect(refused.exitCode).not.toBe(0);
  writeFileSync(
    config,
    `[http "${url}"]\nproxy = http://127.0.0.1:${String(port)}\nsslCAInfo = "${cert.replaceAll("\\", "/")}"\nschannelUseSSLCAInfo = true\n`,
  );
  const trusted = await defaultGitNetworkProcessRunner(args, session);
  expect(trusted.exitCode, trusted.stderr).toBe(0);
  expect(onConnect).toHaveBeenCalledTimes(2);
});

describe("connected transfer transport", () => {
  it("names a certificate it does not trust, and trusts the governed CA", async () => {
    const { cert, key } = makeCertificate();
    const port = await listen(
      createHttpsServer(
        { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") },
        emptyRepositoryHandler(),
      ),
    );
    const url = `https://127.0.0.1:${String(port)}/team/app.git`;

    const without = await clone(createGitConnectorCloneRunner([], realDispatch), url);
    expect(without.exitCode).not.toBe(0);
    // Git's own words go into the failure message, so a platform whose TLS library words the refusal
    // differently shows them in CI instead of a bare reason.
    expect(classifyGitRemoteFailure(without), without.stderr.slice(0, 600)).toBe(
      "certificate-not-trusted",
    );

    rmSync(join(root, "dest"), { recursive: true, force: true });
    const withCa = await clone(
      createGitConnectorCloneRunner([], realDispatch, { caBundlePath: cert }),
      url,
    );
    expect(withCa.exitCode).toBe(0);
  });

  it("hands the governed proxy to the clone and to the fetch", async () => {
    const connects: string[] = [];
    const proxy = createHttpServer();
    proxy.on("connect", (request, socket) => {
      connects.push(request.url ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    const port = await listen(proxy);
    const transport = { httpsProxy: `http://127.0.0.1:${String(port)}` };
    const remote = "https://git.example.test/team/app.git";

    const cloned = await clone(createGitConnectorCloneRunner([], realDispatch, transport), remote);
    expect(cloned.exitCode).not.toBe(0);
    expect(connects).toEqual(["git.example.test:443"]);

    const repository = join(root, "repo");
    execFileSync("git", ["init", "-q", repository], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "remote", "add", "origin", remote]);
    const fetched = await createGitConnectorFetchRunner(
      [],
      realDispatch,
      transport,
    )(["-C", repository, "fetch", "origin"], { cwd: root, maxBytes: 64 * 1024, timeoutMs: 30_000 });
    expect(fetched.exitCode).not.toBe(0);
    expect(connects).toEqual(["git.example.test:443", "git.example.test:443"]);
  });

  it("sends nothing through the proxy for a target the configuration exempts from it", async () => {
    const connects: string[] = [];
    const proxy = createHttpServer();
    proxy.on("connect", (request, socket) => {
      connects.push(request.url ?? "");
      socket.destroy();
    });
    const port = await listen(proxy);
    await clone(
      createGitConnectorCloneRunner([], realDispatch, {
        httpsProxy: `http://127.0.0.1:${String(port)}`,
        direct: true,
      }),
      "https://git.example.test/team/app.git",
    );
    expect(connects).toEqual([]);
  });

  it("refuses a proxy that embeds credentials or is not http(s), before any process starts", async () => {
    let spawned = 0;
    const counting: Dispatch = (...args) => {
      spawned += 1;
      return realDispatch(...args);
    };
    for (const httpsProxy of ["http://user:pw@127.0.0.1:1", "socks5://127.0.0.1:1", "not a url"]) {
      const result = await clone(
        createGitConnectorCloneRunner([], counting, { httpsProxy }),
        "https://git.example.test/team/app.git",
      );
      expect(result).toMatchObject({ exitCode: 128, refusal: "config-override" });
    }
    expect(spawned).toBe(0);
  });
});

describe("the transport settings Git is given", () => {
  // #4659 review: Git checks an HTTPS proxy's own certificate against `http.proxySSLCAInfo`, so a
  // proxy signed by the company CA failed with "SSL certificate problem" and received nothing.
  it("trusts the governed CA for an HTTPS proxy's own certificate, and only for an HTTPS proxy", () => {
    const ca = join(tmpdir(), "governed-ca.pem");
    const https = gitConnectorTransportSettings({
      httpsProxy: "https://proxy.corp.test:3129",
      caBundlePath: ca,
    });
    expect(https?.configArgs).toEqual([
      ...["-c", "http.proxy=https://proxy.corp.test:3129"],
      ...["-c", `http.proxySSLCAInfo=${ca}`],
      ...["-c", `http.sslCAInfo=${ca}`],
    ]);
    const http = gitConnectorTransportSettings({
      httpsProxy: "http://proxy.corp.test:3128",
      caBundlePath: ca,
    });
    expect(http?.configArgs).not.toContain(`http.proxySSLCAInfo=${ca}`);
  });

  it("sets a bypass only for a target the configuration exempts from the proxy", () => {
    expect(gitConnectorTransportSettings({ direct: true })).toEqual({
      configArgs: [],
      env: { NO_PROXY: "*", no_proxy: "*" },
    });
    expect(gitConnectorTransportSettings({ httpsProxy: "http://proxy.corp.test:3128" })).toEqual({
      configArgs: ["-c", "http.proxy=http://proxy.corp.test:3128"],
      env: {},
    });
  });
});
