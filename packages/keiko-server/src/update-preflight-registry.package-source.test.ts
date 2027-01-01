import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import type { UiHandlerDeps } from "./deps.js";
import { fetchRegistryLatestVersion } from "./update-preflight-registry.js";
import { degradedRegistryReport, reportBase } from "./update-preflight-report.js";

// #4877: the update check reads Keiko's latest version from the npm registry the person's own npm
// would use (an artifact gateway such as Nexus), with its credential, never from a hardcoded
// public registry.
const TOKEN = ["gateway", "token", "0123456789"].join("-");

interface Seen {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeRegistry(
  answer: (url: string) => { readonly status: number; readonly body?: unknown },
): Promise<{ readonly base: string; readonly seen: Seen[] }> {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    const reply = answer(request.url ?? "");
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${String(port)}/repository/npm-group/`, seen };
}

function npmConfig(text: string): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "keiko-update-source-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "user-npmrc"), text);
  // Both files named explicitly: the test never reads the machine's own npm configuration.
  return {
    npm_config_userconfig: join(dir, "user-npmrc"),
    npm_config_globalconfig: join(dir, "absent-global-npmrc"),
  };
}

// Hermetic: a read that leaves the loopback fake (the public registry) fails instead of going out.
const loopbackOnlyFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== "127.0.0.1") return Promise.reject(new TypeError("fetch failed"));
  return fetch(input, init);
};

function deps(env: Record<string, string>): UiHandlerDeps {
  return {
    env,
    activityLog: createBufferedServerLogSink(),
    gatewayReadinessFetch: loopbackOnlyFetch,
  } as unknown as UiHandlerDeps;
}

describe("the update check's npm registry (#4877)", () => {
  it("refuses a public HTTP login before requesting the latest version", async () => {
    const env = npmConfig(`registry=http://192.0.2.5/
//192.0.2.5/:_authToken=${TOKEN}`);
    const result = await fetchRegistryLatestVersion(deps(env), "1.0.0");
    expect(result.status).toBe("unavailable");
    expect(result.warning).toContain("HTTPS");
  });

  it("uses the effective proxy route even for loopback and honours a matching exemption", async () => {
    const registry = await fakeRegistry(() => ({ status: 200, body: { latest: "9.9.9" } }));
    const host = new URL(registry.base).host;
    const env = npmConfig(
      `registry=${registry.base}\n//${host}/repository/npm-group/:_authToken=${TOKEN}`,
    );
    const proxied = { ...env, HTTP_PROXY: new URL(registry.base).origin };
    const refusal = await fetchRegistryLatestVersion(deps(proxied), "1.0.0");
    expect(refusal.warning).toContain("HTTPS");
    expect(registry.seen).toHaveLength(0);
    const allowed = await fetchRegistryLatestVersion(
      deps({ ...proxied, KEIKO_NO_PROXY: "127.0.0.1" }),
      "1.0.0",
    );
    expect(allowed.status).toBe("ok");
    expect(registry.seen).toHaveLength(1);
  });

  it("reads Keiko's latest version from the configured gateway with the person's token", async () => {
    const registry = await fakeRegistry((url) =>
      decodeURIComponent(url).endsWith("/-/package/@oscharko-dev/keiko/dist-tags")
        ? { status: 200, body: { latest: "9.8.7" } }
        : { status: 404 },
    );
    const host = new URL(registry.base).host;
    const env = npmConfig(
      [`registry=${registry.base}`, `//${host}/repository/npm-group/:_authToken=${TOKEN}`].join(
        "\n",
      ),
    );

    const outcome = await fetchRegistryLatestVersion(deps(env), "1.0.0", "check-4877");

    expect(outcome).toMatchObject({ status: "ok", latestVersion: "9.8.7", source: "configured" });
    expect(registry.seen).toHaveLength(1);
    expect(registry.seen[0]?.url).toBe(
      "/repository/npm-group/-/package/%40oscharko-dev%2Fkeiko/dist-tags",
    );
    expect(registry.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("prefers the @oscharko-dev scope registry and reads the packument when dist-tags are not served", async () => {
    const registry = await fakeRegistry((url) =>
      decodeURIComponent(url).endsWith("/npm-group/@oscharko-dev/keiko")
        ? { status: 200, body: { name: "@oscharko-dev/keiko", "dist-tags": { latest: "2.0.0" } } }
        : { status: 405 },
    );
    const env = npmConfig(
      ["registry=https://unused.example.test/", `@oscharko-dev:registry=${registry.base}`].join(
        "\n",
      ),
    );

    const outcome = await fetchRegistryLatestVersion(deps(env), "1.0.0", "check-4877");

    expect(outcome).toMatchObject({ status: "ok", latestVersion: "2.0.0", source: "configured" });
    expect(registry.seen.map((entry) => entry.url)).toEqual([
      "/repository/npm-group/-/package/%40oscharko-dev%2Fkeiko/dist-tags",
      "/repository/npm-group/%40oscharko-dev%2Fkeiko",
    ]);
    expect(registry.seen[1]?.headers.accept).toBe("application/vnd.npm.install-v1+json");
  });

  it("fails closed with a named reason when the configured registry cannot be used", async () => {
    const env = npmConfig("registry=https://${NEXUS_HOST}/npm/");
    const outcome = await fetchRegistryLatestVersion(deps(env), "1.0.0", "check-4877");
    expect(outcome).toMatchObject({
      status: "unavailable",
      source: "refused",
      failure: "registry-config-refused",
      warning: expect.stringContaining("in a terminal") as string,
    });
    const own = npmConfig("registry=https://u:p@nexus.example.test/npm/");
    const refused = await fetchRegistryLatestVersion(deps(own), "1.0.0", "check-4877");
    expect(refused).not.toHaveProperty("registryHost");
    expect(refused).toMatchObject({
      warning: "The configured npm registry for Keiko could not be used.",
    });
  });

  it("reports a gateway's refusal as its HTTP status, without falling back to the public registry", async () => {
    const registry = await fakeRegistry(() => ({ status: 401 }));
    const env = npmConfig(`registry=${registry.base}`);
    const outcome = await fetchRegistryLatestVersion(deps(env), "1.0.0", "check-4877");
    expect(outcome).toMatchObject({
      status: "unavailable",
      sourceCause: "login-missing",
      failure: "http-status",
      httpStatus: 401,
    });
    expect(registry.seen).toHaveLength(1);
  });

  it("carries the cause and status of a refusal into the report and the log (#4931)", async () => {
    const registry = await fakeRegistry(() => ({ status: 401 }));
    const host = new URL(registry.base).host;
    const env = npmConfig(
      `registry=${registry.base}\n//${host}/repository/npm-group/:_authToken=${TOKEN}`,
    );
    const outcome = await fetchRegistryLatestVersion(deps(env), "1.0.0", "check-4931");

    const report = degradedRegistryReport(reportBase("1.0.0", new Date(0).toISOString()), outcome);

    expect(registry.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(report)).not.toContain(TOKEN);
    expect(JSON.stringify(report)).not.toContain("/repository/npm-group/");
    expect(report).toMatchObject({
      packageSourceCause: "login-rejected",
      packageSourceHttpStatus: 401,
      registryHost: new URL(registry.base).host,
    });
  });

  it("names an unreachable source when the request throws (#4931)", async () => {
    const env = npmConfig("registry=http://127.0.0.1:1/");

    const outcome = await fetchRegistryLatestVersion(deps(env), "1.0.0", "check-4931");

    expect(outcome.registryHost).toBe("127.0.0.1:1");
    expect(outcome).toMatchObject({ status: "unavailable", sourceCause: "unreachable" });
  });
});
