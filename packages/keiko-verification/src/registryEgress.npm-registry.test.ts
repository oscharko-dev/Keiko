// The positive control of the registry egress suite (#4673): the real npm, with the install's own
// argv and egress configuration, installs one ordinary registry package through the authenticated
// proxy. The approved registry is served by a local TLS fixture behind the proxy's tunnel, so the
// test stays hermetic while npm still has to send the proxy credential for its manifest and tarball
// requests. A change to npm's configuration or to the proxy authentication that breaks ordinary
// dependency installs fails here, while the refusal suite stays green.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEPENDENCY_APPROVED_REGISTRY, DEPENDENCY_INSTALL_ARGS } from "./dependencies.js";
import {
  registryEgressEnv,
  startRegistryEgressProxy,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import { writeRegistryEgressUserconfig } from "./registryEgressUserconfig.js";

const PACKAGE = "keiko-egress-fixture";
const VERSION = "1.0.0";
const REGISTRY_HOST = new URL(DEPENDENCY_APPROVED_REGISTRY).hostname;

interface Fixture {
  readonly root: string;
  readonly server: Server;
  readonly proxy: RegistryEgressProxy;
  readonly env: NodeJS.ProcessEnv;
  readonly requests: string[];
  readonly dialled: () => number;
}

// A throwaway self-signed certificate for the registry's name, trusted by this npm alone.
function registryCertificate(root: string): { readonly key: string; readonly cert: string } {
  const key = join(root, "registry.key");
  const cert = join(root, "registry.crt");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
      ...["-subj", `/CN=${REGISTRY_HOST}`, "-addext", `subjectAltName=DNS:${REGISTRY_HOST}`],
      ...["-keyout", key, "-out", cert],
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

// The package's tarball, packed by the same npm from a one-file package.
function packedTarball(root: string): Buffer {
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION }));
  const packed = join(root, "packed");
  mkdirSync(packed);
  execFileSync("npm", ["pack", "--silent", "--pack-destination", packed], {
    cwd: source,
    env: { PATH: process.env.PATH, npm_config_cache: join(root, "pack-cache") },
    stdio: "ignore",
  });
  const [file] = readdirSync(packed);
  if (file === undefined) throw new Error("npm pack produced no tarball");
  return readFileSync(join(packed, file));
}

function packument(tarball: Buffer): string {
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  const url = new URL(`${PACKAGE}/-/${PACKAGE}-${VERSION}.tgz`, DEPENDENCY_APPROVED_REGISTRY).href;
  return JSON.stringify({
    name: PACKAGE,
    "dist-tags": { latest: VERSION },
    versions: { [VERSION]: { name: PACKAGE, version: VERSION, dist: { tarball: url, integrity } } },
  });
}

type Release = () => Promise<void> | void;

/** Releases every acquired resource in reverse order, also after a partial setup. */
async function releaseAll(releases: Release[]): Promise<void> {
  const results = await Promise.allSettled(
    releases
      .splice(0)
      .reverse()
      .map(async (release): Promise<void> => {
        await release();
      }),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure !== undefined) throw failure.reason;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

// Each resource is owned by `releases` as soon as it is acquired, so a setup that fails part-way
// still releases what it already holds.
async function startFixture(releases: Release[]): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "keiko-registry-positive-"));
  releases.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "home");
  mkdirSync(home);
  const tls = registryCertificate(root);
  const tarball = packedTarball(root);
  const manifest = packument(tarball);
  const requests: string[] = [];
  const server = createServer(tls, (request, response) => {
    const path = new URL(request.url ?? "/", DEPENDENCY_APPROVED_REGISTRY).pathname;
    requests.push(path);
    if (path === `/${PACKAGE}`) {
      response.setHeader("Content-Type", "application/json");
      response.end(manifest);
    } else if (path === `/${PACKAGE}/-/${PACKAGE}-${VERSION}.tgz`) {
      response.setHeader("Content-Type", "application/octet-stream");
      response.end(tarball);
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  releases.push(() => closeServer(server));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  let dialled = 0;
  const proxy = await startRegistryEgressProxy({
    registry: DEPENDENCY_APPROVED_REGISTRY,
    connectUpstream: () => {
      dialled += 1;
      return connect({ host: "127.0.0.1", port: address.port });
    },
  });
  releases.push(() => proxy.close());
  const cafile = join(root, "registry-ca.crt");
  writeFileSync(cafile, tls.cert);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    npm_config_cache: join(root, "cache"),
    npm_config_update_notifier: "false",
    npm_config_fetch_retries: "0",
    npm_config_cafile: cafile,
    ...registryEgressEnv(
      writeRegistryEgressUserconfig(root, proxy).path,
      DEPENDENCY_APPROVED_REGISTRY,
    ),
  };
  return { root, server, proxy, env, requests, dialled: () => dialled };
}

async function npmInstall(fixture: Fixture, env: NodeJS.ProcessEnv): Promise<number> {
  const workspace = mkdtempSync(join(fixture.root, "workspace-"));
  writeFileSync(
    join(workspace, "package.json"),
    JSON.stringify({
      name: "egress-positive",
      version: "1.0.0",
      dependencies: { [PACKAGE]: VERSION },
    }),
  );
  const child = spawn("npm", [...DEPENDENCY_INSTALL_ARGS], {
    cwd: workspace,
    env,
    stdio: "ignore",
  });
  const [code] = (await once(child, "close")) as [number | null];
  return code ?? -1;
}

// npm is `npm.cmd` on Windows and cannot be spawned without a shell; the Linux and macOS lanes run it.
describe.skipIf(process.platform === "win32")(
  "npm installs a registry package through the proxy",
  () => {
    const releases: Release[] = [];
    let fixture: Fixture;

    beforeAll(async () => {
      fixture = await startFixture(releases);
    }, 60_000);

    afterAll(async () => {
      await releaseAll(releases);
    });

    it("fetches the manifest and the tarball through accepted tunnels and installs the package", async () => {
      const code = await npmInstall(fixture, fixture.env);

      expect(code).toBe(0);
      expect(fixture.requests).toEqual([`/${PACKAGE}`, `/${PACKAGE}/-/${PACKAGE}-${VERSION}.tgz`]);
      expect(fixture.proxy.counts().allowed).toBeGreaterThanOrEqual(1);
      expect(fixture.proxy.counts().refused).toBe(0);
      expect(fixture.dialled()).toBe(fixture.proxy.counts().allowed);
    }, 120_000);

    // The negative twin: the same install without the proxy credential reaches nothing.
    it("reaches the registry with nothing when the proxy credential is missing", async () => {
      const before = { allowed: fixture.proxy.counts().allowed, requests: fixture.requests.length };
      const proxy = new URL(fixture.proxy.url).href;
      const unauthenticated = mkdtempSync(join(fixture.root, ".npm-anon-"));
      const userconfig = join(unauthenticated, ".npmrc");
      writeFileSync(userconfig, `proxy=${proxy}\nhttps-proxy=${proxy}\n`, { mode: 0o600 });

      const code = await npmInstall(fixture, {
        ...fixture.env,
        npm_config_userconfig: userconfig,
        npm_config_cache: join(unauthenticated, "cache"),
      });

      expect(code).not.toBe(0);
      expect(fixture.proxy.counts().allowed).toBe(before.allowed);
      expect(fixture.requests).toHaveLength(before.requests);
    }, 120_000);
  },
);

describe("registry fixture release", () => {
  it("releases every acquired resource in reverse order even when one release fails", async () => {
    const order: string[] = [];
    const releases: Release[] = [
      (): void => {
        order.push("root");
      },
      (): void => {
        order.push("server");
        throw new Error("close failed");
      },
      (): void => {
        order.push("proxy");
      },
    ];

    await expect(releaseAll(releases)).rejects.toThrow("close failed");

    expect(order).toEqual(["proxy", "server", "root"]);
    expect(releases).toHaveLength(0);
  });
});
