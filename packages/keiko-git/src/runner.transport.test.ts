// The governed proxy and CA of a connected transfer (ADR-0038, ADR-0128). The transfer runs with no
// global Git configuration, so Keiko's own egress settings reach Git only as explicit `-c` values.
// Real Git against loopback listeners on ephemeral ports; the person's configuration is never read.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyGitRemoteFailure } from "./classify.js";
import {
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

  it("sends nothing through the proxy for a host the NO_PROXY list names", async () => {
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
        noProxy: ["git.example.test"],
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

  // curl reads `*.domain` as text and never matches it, while Keiko's own requests exempt the domain
  // and its subdomains; a rule with a port and a leading dot names the subdomains on that port.
  it.each([
    ["*.corp.example", "https://git.corp.example/a.git", ".corp.example"],
    [".corp.example", "https://git.corp.example/a.git", ".corp.example"],
    ["*.corp.example:443", "https://git.corp.example/a.git", "git.corp.example"],
    [".corp.example:8443", "https://git.corp.example:8443/a.git", "git.corp.example"],
    [".corp.example:443", "https://corp.example/a.git", "corp.example"],
    [".corp.example:8443", "https://git.corp.example/a.git", ""],
    [".corp.example:443", "https://notcorp.example/a.git", ""],
    ["*:443", "https://git.corp.example/a.git", ""],
  ] as const)("gives the rule %s for %s to curl as '%s'", (rule, target, expected) => {
    const settings = gitConnectorTransportSettings({ noProxy: [rule], target });
    expect(settings?.env).toEqual(
      expected === "" ? {} : { NO_PROXY: expected, no_proxy: expected },
    );
  });

  // #4659 review: curl knows no port in a NO_PROXY entry. A `host:port` rule is kept (as `host`) only
  // for the target's own host and port: written bare it would bypass every port and subdomain.
  it.each([
    [
      ["internal.test:8443", ".corp.test", "[::1]:8080", "10.0.0.0/8", "[::2]", "::3"],
      "https://git.example.test/",
      ".corp.test,10.0.0.0/8,::2,::3",
    ],
    [["internal.test", "internal.test:443"], "https://internal.test/", "internal.test"],
    [["internal.test:443"], "https://internal.test/a/b.git", "internal.test"],
    [["Internal.Test:8443"], "https://internal.test:8443/a.git", "internal.test"],
    [["[::1]:8443"], "https://[::1]:8443/a.git", "::1"],
    [["0:0:0:0:0:0:0:1"], "https://[::1]/a.git", "::1"],
    [["[2001:0DB8:0:0::CAFE]"], "https://[2001:db8::cafe]/a.git", "2001:db8::cafe"],
    [["::1", "[::2]", "::1"], "https://[::1]/a.git", "::1,::2"],
    [["2001:db8::/32", "::1%lo0", ":::1"], undefined, "2001:db8::/32,::1%lo0,:::1"],
    [["[0:0:0:0:0:0:0:1]:8443"], "https://[::1]:8443/a.git", "::1"],
    [["internal.test:8443"], "https://internal.test/", ""],
    [["corp.example:8443"], "https://github.corp.example/", ""],
    [["internal.test:443"], undefined, ""],
    [["internal.test", "*"], "https://x.test/", "*"],
  ])("gives curl the bypass list %j for target %s as %j", (noProxy, target, expected) => {
    expect(gitConnectorTransportSettings({ noProxy, target })?.env).toEqual(
      expected === "" ? {} : { NO_PROXY: expected, no_proxy: expected },
    );
  });

  it("sets no bypass for an empty list and refuses a control character", () => {
    expect(gitConnectorTransportSettings({ noProxy: [" ", ""] })?.env).toEqual({});
    expect(gitConnectorTransportSettings({ noProxy: ["a\nb"] })).toBeUndefined();
  });
});
