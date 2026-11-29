import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { registryInstallSmokeInternalsForTest } from "../registry-install-smoke.mjs";

// 2026-11-29 (1.5.11): npm served the new version's packument and its latest tag at 08:03 UTC but
// answered the tarball URL with 404 until 08:07, so the post-publish Yarn install failed although
// the package was fine. The smoke now waits, bounded, until the tarball the packument names is
// served.

const { waitForServedTarball } = registryInstallSmokeInternalsForTest;
const TARBALL = "https://registry.example.test/@scope/pkg/-/pkg-1.2.3.tgz";

function packument(tarball) {
  return { versions: { "1.2.3": { dist: tarball === undefined ? {} : { tarball } } } };
}

function clock() {
  let at = 0;
  return {
    now: () => at,
    sleep: vi.fn((ms) => {
      at += ms;
      return Promise.resolve();
    }),
  };
}

function subject(statuses, overrides = {}) {
  const time = clock();
  const status = vi.fn(() => Promise.resolve(statuses.shift() ?? 404));
  const readJson = vi.fn(() => Promise.resolve(packument(TARBALL)));
  const run = waitForServedTarball({
    registryUrl: "https://registry.example.test",
    spec: "@scope/pkg@1.2.3",
    readJson,
    status,
    sleep: time.sleep,
    now: time.now,
    maxWaitMs: 90_000,
    pollMs: 30_000,
    ...overrides,
  });
  return { run, status, readJson, sleep: time.sleep };
}

describe("registry install smoke waits for the served tarball", () => {
  it("starts at once when the tarball is already served", async () => {
    const { run, status, readJson, sleep } = subject([200]);
    await expect(run).resolves.toBeUndefined();
    expect(readJson).toHaveBeenCalledWith("https://registry.example.test/%40scope%2Fpkg");
    expect(status).toHaveBeenCalledWith(TARBALL);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("waits through a 404 until the tarball the packument names is served", async () => {
    const { run, status, sleep } = subject([404, 404, 200]);
    await expect(run).resolves.toBeUndefined();
    expect(status).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("fails closed with the last observed status once the bound is spent", async () => {
    const { run, status } = subject([404, 404, 404, 404, 404]);
    await expect(run).rejects.toThrow(
      "registry tarball for @scope/pkg@1.2.3 is not served (last 404) after 90 s.",
    );
    // Reads at 0, 30, 60 and 90 s: the last one still falls inside the bound.
    expect(status).toHaveBeenCalledTimes(4);
  });

  it("treats a version the packument does not yet list as pending, never as served", async () => {
    const listings = [packument(undefined), packument(undefined), packument(TARBALL)];
    const { run, status } = subject([200], {
      readJson: () => Promise.resolve(listings.shift()),
    });
    await expect(run).resolves.toBeUndefined();
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("leaves an unreachable registry or another status to the installs, without waiting", async () => {
    const unreachable = subject([200], { readJson: () => Promise.resolve(undefined) });
    await expect(unreachable.run).resolves.toBeUndefined();
    expect(unreachable.status).not.toHaveBeenCalled();
    expect(unreachable.sleep).not.toHaveBeenCalled();
    const refused = subject([403]);
    await expect(refused.run).resolves.toBeUndefined();
    expect(refused.sleep).not.toHaveBeenCalled();
  });

  it("treats a packument the registry does not serve yet (404) as pending", async () => {
    const listings = [null, packument(TARBALL)];
    const { run, sleep } = subject([200], { readJson: () => Promise.resolve(listings.shift()) });
    await expect(run).resolves.toBeUndefined();
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("leaves a tag or range, which has no single tarball, to the installs", async () => {
    const { run, readJson, sleep } = subject([404], { spec: "@scope/pkg@latest" });
    await expect(run).resolves.toBeUndefined();
    expect(readJson).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never polls a tarball URL outside HTTPS or loopback HTTP", async () => {
    const { run, status, sleep } = subject([404], {
      readJson: () => Promise.resolve(packument("http://registry.example.test/pkg-1.2.3.tgz")),
    });
    await expect(run).resolves.toBeUndefined();
    expect(status).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reads a real loopback registry: a 404 tarball is waited for until it is served", async () => {
    let tarballHeads = 0;
    const server = createServer((request, response) => {
      const origin = `http://127.0.0.1:${String(server.address().port)}`;
      if (request.url === "/%40scope%2Fpkg") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(packument(`${origin}/@scope/pkg/-/pkg-1.2.3.tgz`)));
        return;
      }
      if (request.url === "/@scope/pkg/-/pkg-1.2.3.tgz" && request.method === "HEAD") {
        tarballHeads += 1;
        response.statusCode = tarballHeads === 1 ? 404 : 200;
        response.end();
        return;
      }
      response.statusCode = 500;
      response.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const time = clock();
      await expect(
        waitForServedTarball({
          registryUrl: `http://127.0.0.1:${String(server.address().port)}/`,
          spec: "@scope/pkg@1.2.3",
          sleep: time.sleep,
          now: time.now,
          maxWaitMs: 90_000,
          pollMs: 30_000,
        }),
      ).resolves.toBeUndefined();
      expect(tarballHeads).toBe(2);
      expect(time.sleep).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses a spec without a version", async () => {
    const { run } = subject([200], { spec: "@scope/pkg" });
    await expect(run).rejects.toThrow("package spec names no version");
  });
});
