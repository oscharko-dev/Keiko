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
    expect(readJson).toHaveBeenCalledWith(
      "https://registry.example.test/%40scope%2Fpkg",
      expect.any(Number),
    );
    expect(status).toHaveBeenCalledWith(TARBALL, expect.any(Number));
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
    // Reads at 0, 30 and 60 s: one at 90 s would have no time left inside the bound.
    expect(status).toHaveBeenCalledTimes(3);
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

  // Review 2026-11-29: the requests count against the bound, not only the sleeps between them.
  it("charges the time of every request to the bound and caps each read by what is left", async () => {
    let at = 0;
    // A request takes 19.5 s unless its cap is shorter; an uncapped read takes the full time.
    const read = (ms) => {
      at += Math.min(19_500, ms ?? 19_500);
    };
    const caps = [];
    const run = waitForServedTarball({
      registryUrl: "https://registry.example.test",
      spec: "@scope/pkg@1.2.3",
      readJson: (_url, timeoutMs) => {
        caps.push(timeoutMs);
        read(timeoutMs);
        return Promise.resolve(packument(TARBALL));
      },
      status: (_url, timeoutMs) => {
        caps.push(timeoutMs);
        read(timeoutMs);
        return Promise.resolve(404);
      },
      sleep: (ms) => {
        at += ms;
        return Promise.resolve();
      },
      now: () => at,
      maxWaitMs: 900_000,
      pollMs: 30_000,
    });
    await expect(run).rejects.toThrow("is not served (last 404) after 900 s.");
    expect(at).toBeLessThanOrEqual(900_000);
    expect(caps.every((cap) => typeof cap === "number" && cap > 0 && cap <= 20_000)).toBe(true);
  });

  it("hands every read a whole-millisecond timeout on a fractional clock, none under one", async () => {
    // performance.now() is fractional; AbortSignal.timeout throws ERR_OUT_OF_RANGE on a fraction,
    // which would read as an unreachable registry and end the wait before its last request.
    let at = 0.25;
    const deadline = at + 2_001.7;
    const caps = [];
    const capped = (timeoutMs) => {
      // Each read is bounded by what is left of the wait, never by a fresh budget.
      expect(timeoutMs).toBeLessThanOrEqual(deadline - at);
      caps.push(timeoutMs);
      globalThis.AbortSignal.timeout(timeoutMs);
      at += 0.5;
    };
    const run = waitForServedTarball({
      registryUrl: "https://registry.example.test",
      spec: "@scope/pkg@1.2.3",
      readJson: (_url, timeoutMs) => {
        capped(timeoutMs);
        return Promise.resolve(packument(TARBALL));
      },
      status: (_url, timeoutMs) => {
        capped(timeoutMs);
        return Promise.resolve(404);
      },
      sleep: (ms) => {
        at += ms - 0.4;
        return Promise.resolve();
      },
      now: () => at,
      maxWaitMs: 2_001.7,
      pollMs: 1_000,
    });
    await expect(run).rejects.toThrow("is not served (last 404)");
    expect(caps.length).toBeGreaterThan(2);
    expect(caps.every((cap) => Number.isInteger(cap) && cap >= 1)).toBe(true);
  });

  // Review 2026-11-29: a redirect is checked against the transport rule before it is requested.
  describe("following a redirect", () => {
    const { httpStatus } = registryInstallSmokeInternalsForTest;
    const redirect = (location) =>
      new globalThis.Response(null, { status: 302, headers: { location } });

    it("never requests a hop outside HTTPS or loopback HTTP", async () => {
      const fetch = vi.fn(() => Promise.resolve(redirect("http://registry.example.test/pkg.tgz")));
      vi.stubGlobal("fetch", fetch);
      try {
        await expect(httpStatus(TARBALL, "HEAD")).resolves.toBe(0);
        expect(fetch).toHaveBeenCalledOnce();
        expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    // Review 2026-11-29: a hop that starts late must not get a fresh read budget of its own.
    it("bounds the whole chain by one read deadline", async () => {
      const served = vi.fn((url) =>
        Promise.resolve(
          url === TARBALL
            ? redirect("https://cdn.example.test/pkg.tgz")
            : new globalThis.Response(null, { status: 200 }),
        ),
      );
      vi.stubGlobal("fetch", served);
      try {
        await expect(httpStatus(TARBALL, "HEAD", 5_000)).resolves.toBe(200);
        const [first, second] = served.mock.calls.map(([, init]) => init.signal);
        expect(first).toBeInstanceOf(globalThis.AbortSignal);
        expect(second).toBe(first);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("follows an admitted hop, and gives up after a bounded chain", async () => {
      const served = vi.fn((url) =>
        Promise.resolve(
          url === TARBALL
            ? redirect("https://cdn.example.test/pkg.tgz")
            : new globalThis.Response(null, { status: 200 }),
        ),
      );
      vi.stubGlobal("fetch", served);
      try {
        await expect(httpStatus(TARBALL, "HEAD")).resolves.toBe(200);
        expect(served.mock.calls.map(([url]) => url)).toEqual([
          TARBALL,
          "https://cdn.example.test/pkg.tgz",
        ]);
        const loop = vi.fn(() => Promise.resolve(redirect(TARBALL)));
        vi.stubGlobal("fetch", loop);
        await expect(httpStatus(TARBALL, "HEAD")).resolves.toBe(0);
        expect(loop.mock.calls.length).toBeLessThanOrEqual(6);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  // Review 2026-11-29: a wall-clock step on the host must not stretch or cut the bound.
  it("measures the wait on a monotonic clock, never on the wall clock", async () => {
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("the wall clock was read");
    });
    try {
      await expect(
        waitForServedTarball({
          registryUrl: "https://registry.example.test",
          spec: "@scope/pkg@1.2.3",
          readJson: () => Promise.resolve(packument(TARBALL)),
          status: () => Promise.resolve(200),
          sleep: () => Promise.resolve(),
        }),
      ).resolves.toBeUndefined();
    } finally {
      wallClock.mockRestore();
    }
  });

  it("refuses a spec without a version", async () => {
    const { run } = subject([200], { spec: "@scope/pkg" });
    await expect(run).rejects.toThrow("package spec names no version");
  });
});
