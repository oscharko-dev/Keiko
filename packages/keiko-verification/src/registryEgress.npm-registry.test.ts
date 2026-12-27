// The positive control of the registry egress suite (#4673): the real npm, with the install's own
// argv and egress configuration, installs one ordinary registry package through the authenticated
// proxy. The approved registry is served by a local TLS fixture behind the proxy's tunnel, so the
// test stays hermetic while npm still has to send the proxy credential for its manifest and tarball
// requests. A change to npm's configuration or to the proxy authentication that breaks ordinary
// dependency installs fails here, while the refusal suite stays green.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  DEPENDENCY_APPROVED_REGISTRY,
  DEPENDENCY_INSTALL_ARGS,
  runDependencyBootstrap,
  type DependencyBootstrapDeps,
  type DependencyBootstrapOutcome,
  type DependencyRegistry,
} from "./dependencies.js";
import {
  registryEgressEnv,
  startRegistryEgressProxy,
  UNUSABLE_SCOPE_REGISTRY,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import { writeRegistryEgressUserconfig } from "./registryEgressUserconfig.js";

const PACKAGE = "keiko-egress-fixture";
const SCOPED_PACKAGE = "@corp/egress-fixture";
const VERSION = "1.0.0";
const REGISTRY_HOST = new URL(DEPENDENCY_APPROVED_REGISTRY).hostname;

interface Fixture {
  readonly root: string;
  readonly server: Server;
  readonly proxy: RegistryEgressProxy;
  readonly env: NodeJS.ProcessEnv;
  readonly requests: string[];
  readonly port: number;
  readonly cafile: string;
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
      ...[
        "-subj",
        `/CN=${REGISTRY_HOST}`,
        "-addext",
        `subjectAltName=DNS:${REGISTRY_HOST},IP:127.0.0.1`,
      ],
      ...["-keyout", key, "-out", cert],
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

// The package's tarball, packed by the same npm from a one-file package.
function packedTarball(root: string, name = PACKAGE): Buffer {
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "package.json"), JSON.stringify({ name, version: VERSION }));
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

function packument(
  tarball: Buffer,
  name = PACKAGE,
  url = new URL(`${PACKAGE}/-/${PACKAGE}-${VERSION}.tgz`, DEPENDENCY_APPROVED_REGISTRY).href,
): string {
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  return JSON.stringify({
    name,
    "dist-tags": { latest: VERSION },
    versions: { [VERSION]: { name, version: VERSION, dist: { tarball: url, integrity } } },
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
    ...registryEgressEnv(
      writeRegistryEgressUserconfig(root, proxy).path,
      DEPENDENCY_APPROVED_REGISTRY,
      cafile,
    ),
  };
  return { root, server, proxy, env, requests, port: address.port, cafile, dialled: () => dialled };
}

function workspaceWith(parent: string, dependencies: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(parent, "bootstrap-")));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "trust", version: "1.0.0", dependencies }),
  );
  return root;
}

function installDepsFor(root: string, registry: DependencyRegistry): DependencyBootstrapDeps {
  return {
    workspace: { root } as WorkspaceInfo,
    fs: nodeWorkspaceFs,
    spawn: nodeSpawnFn,
    processEnv: process.env,
    now: Date.now,
    registry,
  };
}

/** A plain-http registry that serves the one scoped package. */
async function startScopeRegistry(parent: string): Promise<{
  readonly server: Server;
  readonly port: number;
  readonly requests: string[];
  readonly logins: Set<string | undefined>;
}> {
  const tarball = packedTarball(mkdtempSync(join(parent, "scope-")), SCOPED_PACKAGE);
  const requests: string[] = [];
  const logins = new Set<string | undefined>();
  const server = createHttpServer((request, response) => {
    requests.push(request.url ?? "");
    // The proxy's own look at the registry carries no login; npm's reads do.
    if (request.method === "GET") logins.add(request.headers.authorization);
    const base = `http://${request.headers.host ?? ""}/`;
    response.end(
      request.url?.endsWith(".tgz") === true
        ? tarball
        : packument(tarball, SCOPED_PACKAGE, `${base}corp.tgz`),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  return { server, port: address.port, requests, logins };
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
  // Its own cache: what an earlier case fetched would keep this install from asking the registry.
  const cache = mkdtempSync(join(fixture.root, "cache-"));
  const child = spawn("npm", [...DEPENDENCY_INSTALL_ARGS], {
    cwd: workspace,
    env: { ...env, npm_config_cache: cache },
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

    // One registry serves every case: each one judges only what it did itself, in any order.
    beforeEach(() => {
      fixture.requests.length = 0;
    });

    afterAll(async () => {
      await releaseAll(releases);
    });

    it("fetches the manifest and the tarball through accepted tunnels and installs the package", async () => {
      const before = { ...fixture.proxy.counts(), dialled: fixture.dialled() };
      const code = await npmInstall(fixture, fixture.env);

      expect(code).toBe(0);
      expect(fixture.requests).toEqual([`/${PACKAGE}`, `/${PACKAGE}/-/${PACKAGE}-${VERSION}.tgz`]);
      const allowed = fixture.proxy.counts().allowed - before.allowed;
      expect(allowed).toBeGreaterThanOrEqual(1);
      expect(fixture.proxy.counts().refused).toBe(before.refused);
      expect(fixture.dialled() - before.dialled).toBe(allowed);
    }, 120_000);

    // #4885: the same registry, first without its certificate authority. npm alone retried in silence
    // for minutes; the wall time of this test proves that nothing waits for those retries.
    it("ends the install at once when npm does not trust the registry's certificate", async () => {
      const bootstrap = (extraCaFile?: string): Promise<DependencyBootstrapOutcome> => {
        const registry = { url: DEPENDENCY_APPROVED_REGISTRY, extraCaFile };
        const root = workspaceWith(fixture.root, { [PACKAGE]: VERSION });
        return runDependencyBootstrap(
          { kind: "install", lockfile: "absent" },
          {
            ...installDepsFor(root, registry),
            startEgressProxy: (watch) =>
              startRegistryEgressProxy({
                registry: registry.url,
                extraCaFile,
                ...watch,
                connectUpstream: () => connect({ host: "127.0.0.1", port: fixture.port }),
              }),
          },
        );
      };
      const untrusted = await bootstrap();
      expect(untrusted.summary).toMatchObject({
        state: "refused",
        refusalReason: "registry-certificate-untrusted",
      });
      expect((await bootstrap(fixture.cafile)).summary).toMatchObject({ state: "installed" });
    }, 60_000);

    // #4885: `@corp:registry` names a host of its own; the install refused it as unapproved. Both
    // registries are read in one install, one over https and one over http.
    it.each([
      ["usable", (port: number): string => `http://127.0.0.1:${String(port)}/`, "installed"],
      ["unusable", (): string => UNUSABLE_SCOPE_REGISTRY, "refused"],
    ] as const)(
      "reads a scope from its own %s registry",
      async (_name, address, state) => {
        const scoped = await startScopeRegistry(fixture.root);
        releases.push(() => closeServer(scoped.server));
        const dependencies = { [PACKAGE]: VERSION, [SCOPED_PACKAGE]: VERSION };
        const url = address(scoped.port);
        const outcome = await runDependencyBootstrap(
          { kind: "install", lockfile: "absent" },
          {
            ...installDepsFor(workspaceWith(fixture.root, dependencies), {
              url: DEPENDENCY_APPROVED_REGISTRY,
              extraCaFile: fixture.cafile,
              scopes: [{ scope: "@corp", url }],
            }),
            startEgressProxy: (watch) =>
              startRegistryEgressProxy({
                ...watch,
                registry: DEPENDENCY_APPROVED_REGISTRY,
                extraCaFile: fixture.cafile,
                connectUpstream: () => connect({ host: "127.0.0.1", port: fixture.port }),
                scopedRoutes: state === "installed" ? [{ registry: url }] : [],
              }),
          },
        );
        expect(outcome.summary.state).toBe(state);
        expect(scoped.requests.length > 0).toBe(state === "installed");
      },
      60_000,
    );

    // Nothing of the way is injected: the install itself builds it from its configuration.
    it("builds the ways from the configuration: proxy, authorities, scopes and logins", async () => {
      const scoped = await startScopeRegistry(fixture.root);
      releases.push(() => closeServer(scoped.server));
      const token = ["scope;token", "0123456789"].join("#");
      const dependencies = { [PACKAGE]: VERSION, [SCOPED_PACKAGE]: VERSION };
      const outcome = await runDependencyBootstrap(
        { kind: "install", lockfile: "absent" },
        installDepsFor(workspaceWith(fixture.root, dependencies), {
          // The https fixture stands for the company proxy and answers for the registry behind it.
          url: "http://npm.example.test/",
          upstreamProxy: `https://127.0.0.1:${String(fixture.port)}`,
          extraCaFile: fixture.cafile,
          scopes: [
            {
              scope: "@corp",
              url: `http://127.0.0.1:${String(scoped.port)}/`,
              credential: { kind: "bearer", token },
            },
            { scope: "@gone", url: UNUSABLE_SCOPE_REGISTRY },
          ],
        }),
      );
      expect(outcome.summary).toMatchObject({ state: "installed", egress: { refused: 0 } });
      expect(fixture.requests.length).toBeGreaterThan(0);
      expect([...scoped.logins]).toEqual([`Bearer ${token}`]);
    }, 60_000);

    // The negative twin: the same install without the proxy credential reaches nothing.
    it("reaches the registry with nothing when the proxy credential is missing", async () => {
      const before = { allowed: fixture.proxy.counts().allowed };
      const proxy = new URL(fixture.proxy.url).href;
      const unauthenticated = mkdtempSync(join(fixture.root, ".npm-anon-"));
      const userconfig = join(unauthenticated, ".npmrc");
      writeFileSync(userconfig, `proxy=${proxy}\nhttps-proxy=${proxy}\n`, { mode: 0o600 });

      const code = await npmInstall(fixture, {
        ...fixture.env,
        npm_config_userconfig: userconfig,
      });

      expect(code).not.toBe(0);
      expect(fixture.proxy.counts().allowed).toBe(before.allowed);
      expect(fixture.requests).toEqual([]);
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
