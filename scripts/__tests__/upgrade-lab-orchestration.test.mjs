// Unit tests for the upgrade lab's scenario order and run orchestration (scripts/testing/
// upgrade-lab/scenario.mjs and run.mjs, #4956). Keiko, the browser, the model mock and the installs
// are replaced by fakes; the sandboxes, snapshots and result files are real files in a temp folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  label: "",
  started: [],
  stops: [],
  seedError: undefined,
  closeError: undefined,
  screenshotError: undefined,
  shots: [],
  runError: undefined,
  leftServers: 0,
  realDigests: [],
  sections: [],
}));

vi.mock("../testing/upgrade-lab/session/keiko-process.mjs", () => ({
  killLiveServers: () => {
    fakes.killCalls += 1;
    if (fakes.killError !== undefined) throw fakes.killError;
    return fakes.leftServers;
  },
  startKeiko: async ({ artifact, port }) => {
    fakes.started.push(`${artifact.productVersion}@${String(port)}`);
    const failing = fakes.startFailure?.[artifact.productVersion];
    if (failing !== undefined) {
      const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
      throw new BenchError(failing, "no answer");
    }
    return {
      origin: `http://127.0.0.1:${String(port)}`,
      stopClean: async () => {
        fakes.stops.push("clean");
        const failing = fakes.stopCleanFailure?.[artifact.productVersion];
        if (failing !== undefined) {
          const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
          throw new BenchError(failing, "the server ended with code 1");
        }
        return { code: 0, signal: null };
      },
      stopUnclean: async () => {
        fakes.stops.push("unclean");
        return { code: 1, signal: null };
      },
    };
  },
}));

vi.mock("../testing/upgrade-lab/session/browser.mjs", () => ({
  openPairedBrowser: async ({ beforeFirstNavigation }) => {
    await beforeFirstNavigation({}, { route: async () => undefined });
    return {
      page: {
        screenshot: async ({ path }) => {
          if (fakes.screenshotError !== undefined) throw fakes.screenshotError;
          const name = path.split(/[\\/]/u).at(-1);
          if (name === "failure.png") fakes.stops.push("screenshot");
          else fakes.shots.push(name);
        },
      },
      pairedVia: "launcher-attestation",
      blockedRequests: () => 0,
      close: async () => {
        if (fakes.closeError !== undefined) throw fakes.closeError;
      },
    };
  },
}));

vi.mock("../testing/upgrade-lab/seed.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  writeFixtures: () => ({ attachment: "a", repositoryPath: "/w/repo", podFiles: [] }),
  seedThroughUi: async () => {
    fakes.beforeSeed?.();
    if (fakes.seedError !== undefined) throw fakes.seedError;
  },
  readExpected: async () => ({ chat: { turns: ["a"] } }),
}));

vi.mock("../testing/upgrade-lab/verify.mjs", async (importOriginal) => {
  const original = await importOriginal();
  const { CHECK_IDS } = await import("../testing/upgrade-lab/seed.mjs");
  return {
    ...original,
    // The damaged check of a damage start is lost, everything else kept; the label comes from the
    // scenario's own progress line.
    verifyThroughUi: async ({ report }) => {
      await report("chat", "read", new Error("seen"));
      await report("model-connection", "before-recovery", "the model is not active");
      await report("chat", "lost", "missing");
      const damaged = /damage-(.+)$/u.exec(fakes.label)?.[1];
      return {
        checks: CHECK_IDS.map((id) => ({
          id,
          status: id === damaged ? "lost" : "kept",
          part: id === damaged ? "missing" : null,
        })),
        nextExpected: { chat: { turns: ["a", "b"] } },
      };
    },
  };
});

vi.mock("../testing/upgrade-lab/session/prepare.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  prepareKeiko: ({ target }) => ({
    from: target.from,
    productVersion: target.label === "checkout" ? "1.7.2" : target.label,
    bin: "/k",
    installDir: "/k",
  }),
}));

const PROVEN = Object.freeze({ kind: "pod", outcome: "red-at-the-right-place", checks: [] });

vi.mock("../testing/upgrade-lab/scenario.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runStartVersion: async (context) => {
    if (fakes.runError !== undefined) throw fakes.runError;
    context.progress(`${context.from.label} ran`);
    return (
      fakes.sections.shift() ?? {
        from: context.from.label,
        scenarios: { clean: [{ id: "chat", status: "kept", part: null }] },
        negativeControl: [PROVEN],
      }
    );
  },
}));

vi.mock("../testing/upgrade-lab/session/model-mock.mjs", () => ({
  killMockProcesses: () => 0,
  startModelMock: async () => ({
    baseUrl: "http://127.0.0.1:1/v1",
    readinessRequests: () => 0,
    stop: async () => {
      fakes.mockStops += 1;
      if (fakes.mockStopHangs) await new Promise(() => undefined);
      if (fakes.mockStopError !== undefined) throw fakes.mockStopError;
    },
  }),
}));

vi.mock("../testing/upgrade-lab/session/deny-proxy.mjs", () => ({
  startDenyProxy: async () => ({
    url: "http://127.0.0.1:9",
    attempts: () => 0,
    close: async () => {
      fakes.proxyCloses += 1;
    },
  }),
}));

vi.mock("../testing/upgrade-lab/session/real-folders.mjs", () => ({
  realKeikoFolders: () => [],
  listingDigest: () => ({
    digest: fakes.realDigests.shift() ?? "same",
    present: 1,
    truncated: false,
  }),
}));

const { DAMAGE_KINDS } = await import("../testing/upgrade-lab/damage.mjs");
const { runStartVersion } = await vi.importActual("../testing/upgrade-lab/scenario.mjs");
const { main } = await import("../testing/upgrade-lab/run.mjs");

const roots = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "upgrade-lab-orchestration-"));
  roots.push(root);
  return root;
}
beforeEach(() => {
  Object.assign(fakes, {
    label: "",
    started: [],
    stops: [],
    seedError: undefined,
    closeError: undefined,
    screenshotError: undefined,
    shots: [],
    runError: undefined,
    leftServers: 0,
    killError: undefined,
    startFailure: undefined,
    stopCleanFailure: undefined,
    killCalls: 0,
    mockStops: 0,
    mockStopHangs: false,
    proxyCloses: 0,
    mockStopError: undefined,
    beforeSeed: undefined,
    realDigests: [],
    sections: [],
  });
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function side(version) {
  const damage = Object.fromEntries(Object.keys(DAMAGE_KINDS).map((kind) => [kind, () => 1]));
  return {
    label: version,
    artifact: { productVersion: version },
    adapter: {
      id: "fake",
      secretChannel: "stdin",
      pairingRequired: true,
      missing: {},
      ui: { installNativeDialog: async () => undefined },
      damage,
    },
  };
}

function scenarioContext(negativeControl = true) {
  const lines = [];
  const ports = [4100, 4200];
  const picks = [];
  return {
    lines,
    picks,
    context: {
      from: side("1.6.0"),
      to: side("1.7.2"),
      root: tempRoot(),
      mock: { baseUrl: "http://127.0.0.1:1/v1", readinessRequests: () => 0 },
      proxyUrl: "http://127.0.0.1:9",
      reservePort: async () => {
        // When each port is picked: after how many starts.
        picks.push(fakes.started.length);
        return ports.shift();
      },
      negativeControl,
      progress: (line) => {
        lines.push(line);
        fakes.label = line;
      },
    },
  };
}

describe("runStartVersion", () => {
  it("runs clean, second start, every damage and the unclean scenario on the right ports", async () => {
    const { context, lines, picks } = scenarioContext();
    const section = await runStartVersion(context);
    // The unclean port is picked only after the clean, second and six damage starts.
    expect(picks).toEqual([0, 3 + Object.keys(DAMAGE_KINDS).length]);
    expect(lines).toEqual([
      "1.6.0: seed (clean stop)",
      "1.6.0 -> 1.7.2: clean",
      "1.6.0 -> 1.7.2: second-start",
      ...Object.keys(DAMAGE_KINDS).map((kind) => `1.6.0 -> 1.7.2: damage-${kind}`),
      "1.6.0: seed (unclean stop)",
      "1.6.0 -> 1.7.2: unclean",
    ]);
    expect(fakes.started.slice(0, 3)).toEqual(["1.6.0@4100", "1.7.2@4100", "1.7.2@4100"]);
    expect(fakes.started.slice(-2)).toEqual(["1.6.0@4200", "1.7.2@4200"]);
    expect(fakes.stops.filter((stop) => stop === "unclean")).toHaveLength(1);
    expect(section.negativeControl.map((entry) => entry.outcome)).toEqual(
      Array(6).fill("red-at-the-right-place"),
    );
    expect(section.starts.map((start) => start.stop)).toEqual([
      { stop: "clean", code: 0 },
      { stop: "clean", code: 0 },
      { stop: "clean", code: 0 },
      { stop: "unclean", code: 1 },
      { stop: "clean", code: 0 },
    ]);
    expect(existsSync(join(context.root, "1.6.0-snapshot", "data"))).toBe(true);
    expect(
      readFileSync(join(context.root, "1.6.0-clean", "logs", "verify-clean.log"), "utf8"),
    ).toContain("chat read");
    expect(fakes.shots).toContain("verify-clean-chat.png");
    expect(fakes.shots).toContain("verify-clean-model-connection-before-recovery.png");
  });

  it("skips the damage starts without the negative control", async () => {
    const { context, lines } = scenarioContext(false);
    const section = await runStartVersion(context);
    expect(section.negativeControl).toEqual([]);
    expect(lines.some((line) => line.includes("damage-"))).toBe(false);
  });

  it("turns a failed seed into a seed failure, keeps a screenshot and kills the old version", async () => {
    fakes.seedError = new Error("button not found");
    const { context } = scenarioContext();
    await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "seed" });
    expect(fakes.stops).toEqual(["screenshot", "unclean"]);
  });

  it("writes every failed cleanup step to failure.log and still stops the server", async () => {
    fakes.seedError = new Error("button not found");
    fakes.screenshotError = new Error("page crashed");
    fakes.closeError = new Error("profile locked");
    const { context } = scenarioContext();
    await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "seed" });
    expect(fakes.stops).toEqual(["unclean"]);
    const log = readFileSync(join(context.root, "1.6.0-clean", "logs", "failure.log"), "utf8");
    expect(log).toContain("screenshot: Error: page crashed");
    expect(log).toContain("browser close: Error: profile locked");
  });

  it("writes a cleanup failure to stderr when failure.log cannot be written, and goes on", async () => {
    fakes.seedError = new Error("button not found");
    fakes.screenshotError = new Error("page crashed");
    const { context } = scenarioContext();
    // A folder in the place of the log file makes every append fail.
    fakes.beforeSeed = () =>
      mkdirSync(join(context.root, "1.6.0-clean", "logs", "failure.log"), { recursive: true });
    const written = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      written.push(String(line));
      return true;
    });
    try {
      await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "seed" });
    } finally {
      spy.mockRestore();
    }
    expect(written.some((line) => line.includes("screenshot: Error: page crashed"))).toBe(true);
    expect(fakes.stops).toEqual(["unclean"]);
  });

  it("names a new version that cannot start on the old data, and keeps an old version's failure", async () => {
    fakes.startFailure = { "1.7.2": "readiness" };
    await expect(runStartVersion(scenarioContext().context)).rejects.toMatchObject({
      reason: "target-start",
      message: "1.7.2 did not start in the clean start after 1.6.0: no answer",
    });
    fakes.startFailure = { "1.6.0": "start" };
    await expect(runStartVersion(scenarioContext().context)).rejects.toMatchObject({
      reason: "start",
    });
  });

  it("damages no item the start version never had", async () => {
    const { context, lines } = scenarioContext();
    context.from.adapter.missing = { "knowledge-pod": "no pods yet" };
    const section = await runStartVersion(context);
    expect(lines.some((line) => line.endsWith("damage-knowledge-pod"))).toBe(false);
    expect(section.negativeControl.find((entry) => entry.kind === "knowledge-pod")).toEqual({
      kind: "knowledge-pod",
      outcome: "not-applicable",
      removedRecords: 0,
      checks: [],
    });
  });

  it("turns a damage that cannot be planted into a negative-control failure", async () => {
    const { context } = scenarioContext();
    context.from.adapter.damage.chat = () => {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    };
    await expect(runStartVersion(context)).rejects.toMatchObject({
      reason: "negative-control",
      message: "the chat damage could not be planted",
    });
  });

  it("voids the run when the model mock stopped during a start", async () => {
    const { context } = scenarioContext();
    // Alive through the seed, gone during the first new start.
    let alive = true;
    context.mock.alive = () => alive;
    const original = context.progress;
    context.progress = (line) => {
      original(line);
      if (line.endsWith(": clean")) alive = false;
    };
    await expect(runStartVersion(context)).rejects.toMatchObject({
      reason: "service-lost",
      message: "the model mock stopped during clean",
    });
  });

  it("names a lost mock, not a target start, when the new start failed because the mock stopped", async () => {
    fakes.startFailure = { "1.7.2": "readiness" };
    const { context } = scenarioContext();
    let alive = true;
    context.mock.alive = () => alive;
    const original = context.progress;
    context.progress = (line) => {
      original(line);
      if (line.endsWith(": clean")) alive = false;
    };
    await expect(runStartVersion(context)).rejects.toMatchObject({
      reason: "service-lost",
      message: "the model mock stopped during clean",
      cause: { reason: "readiness" },
    });
  });

  it("names a lost mock, not the seed, when the mock stopped during the old version's seed", async () => {
    fakes.seedError = new Error("model did not answer");
    const { context } = scenarioContext();
    context.mock.alive = () => false;
    await expect(runStartVersion(context)).rejects.toMatchObject({
      reason: "service-lost",
      message: "the model mock stopped during the clean seed of 1.6.0",
    });
  });

  it("names a new version that crashes on its way down on the old data", async () => {
    fakes.stopCleanFailure = { "1.7.2": "stop-clean" };
    await expect(runStartVersion(scenarioContext().context)).rejects.toMatchObject({
      reason: "target-stop",
      message:
        "1.7.2 did not stop cleanly in the clean start after 1.6.0: the server ended with code 1",
    });
  });

  it("stops the server when the browser does not close after a good step", async () => {
    fakes.closeError = new Error("profile locked");
    const { context } = scenarioContext();
    await expect(runStartVersion(context)).rejects.toThrow("profile locked");
    expect(fakes.stops).toEqual(["unclean"]);
  });
});

describe("main", () => {
  it("writes a body-free result and exits 0 when everything was kept", async () => {
    const out = join(tempRoot(), "out");
    const log = [];
    const code = await main(["--from", "1.6.0", "--to", "checkout", "--out", out], {
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result).toMatchObject({
      bench: "upgrade-lab",
      exitCode: 0,
      to: { label: "checkout", productVersion: "1.7.2", adapter: "v1.7" },
    });
    expect(result.isolation).toEqual({
      keychain: "off",
      realKeikoFolders: { present: 1, unchanged: true, truncated: false },
    });
    expect(log).toContain("[upgrade-lab] 1.6.0 ran");
    expect(readFileSync(join(out, "summary.md"), "utf8")).toContain("Exit code: 0");
  });

  it("exits 1 for a lost item and 2 when a real Keiko folder changed", async () => {
    fakes.sections.push({
      from: "1.6.0",
      scenarios: { clean: [{ id: "chat", status: "lost", part: "missing" }] },
      negativeControl: [PROVEN],
    });
    const lost = await main(
      ["--from", "1.6.0", "--to", "checkout", "--out", join(tempRoot(), "o1")],
      {
        log: () => undefined,
      },
    );
    expect(lost).toBe(1);
    fakes.realDigests.push("before", "after");
    const touched = join(tempRoot(), "o2");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", touched], {
        log: () => undefined,
      }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(touched, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "real-folder-touched",
    });
  });

  it("does not count a run without the negative control, nor one with an unreadable check", async () => {
    const skipped = join(tempRoot(), "skipped");
    expect(
      await main(
        ["--from", "1.6.0", "--to", "checkout", "--out", skipped, "--no-negative-control"],
        {
          log: () => undefined,
        },
      ),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(skipped, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "negative-control-skipped",
    });
    fakes.sections.push({
      from: "1.6.0",
      scenarios: { clean: [{ id: "chat", status: "lost", part: "unreadable" }] },
      negativeControl: [PROVEN],
    });
    const unreadable = join(tempRoot(), "unreadable");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", unreadable], {
        log: () => undefined,
      }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(unreadable, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "unreadable",
    });
  });

  it("does not count a run whose negative control is required but missing", async () => {
    fakes.sections.push({
      from: "1.6.0",
      scenarios: { clean: [{ id: "chat", status: "kept", part: null }] },
      negativeControl: [],
    });
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "negative-control",
    });
  });

  it("still writes the result when a lab service does not stop, and names that", async () => {
    fakes.mockStopError = new Error("mock refused to stop");
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "service-stop",
    });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("model mock did not stop");
    // The proxy is still closed after the mock's stop failed.
    expect(fakes.proxyCloses).toBe(1);
  });

  it("bounds a service stop that never answers, and still writes the result", async () => {
    fakes.mockStopHangs = true;
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], {
        log: () => undefined,
        serviceStopMs: 20,
      }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "service-stop",
    });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("no answer within 20 ms");
    expect(fakes.proxyCloses).toBe(1);
  });

  it("still stops the services when killing a leftover server failed", async () => {
    fakes.killError = Object.assign(
      new AggregateError([new Error("access denied")], "1 kill(s) failed"),
      {
        live: 3,
      },
    );
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "process-left",
    });
    const log = readFileSync(join(out, "bench-error.log"), "utf8");
    expect(log).toContain("access denied");
    expect(log).toContain("3 Keiko server(s) still ran after the run; 1 could not be killed");
    expect([fakes.mockStops, fakes.proxyCloses]).toEqual([1, 1]);
  });

  it("drops an earlier run's error when the output folder is used again", async () => {
    fakes.runError = new Error("window did not open");
    const out = join(tempRoot(), "out");
    const run = () =>
      main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined });
    expect(await run()).toBe(2);
    expect(existsSync(join(out, "bench-error.log"))).toBe(true);
    fakes.runError = undefined;
    expect(await run()).toBe(0);
    expect(existsSync(join(out, "bench-error.log"))).toBe(false);
  });

  it("stops every service and kills leftover servers also after a failed run", async () => {
    fakes.runError = new Error("window did not open");
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect([fakes.killCalls, fakes.mockStops, fakes.proxyCloses]).toEqual([1, 1, 1]);
  });

  it("kills a server still running after the run and fails the run with process-left", async () => {
    fakes.leftServers = 1;
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "process-left",
    });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("1 Keiko server(s)");
  });

  it("refuses a target whose adapter cannot verify, before any start version runs", async () => {
    const out = join(tempRoot(), "out");
    const log = [];
    expect(
      await main(["--from", "1.5.15", "--to", "1.6.0", "--out", out], {
        log: (line) => log.push(line),
      }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "unsupported-target",
    });
    expect(log.some((line) => line.endsWith(" ran"))).toBe(false);
  });

  it("refuses a step back, before any start version runs", async () => {
    const out = join(tempRoot(), "out");
    const log = [];
    expect(
      await main(["--from", "1.7.2", "--to", "1.7.0", "--out", out], {
        log: (line) => log.push(line),
      }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "unsupported-target",
    });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("a step back");
    expect(log.some((line) => line.endsWith(" ran"))).toBe(false);
  });

  it("keeps the error for a person and still writes a result when a start version fails", async () => {
    fakes.runError = new Error("window did not open");
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("window did not open");
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "internal",
    });
  });

  it("refuses a version no adapter covers before anything starts", async () => {
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.5.14", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.benchFailure).toEqual({ reason: "unknown-version-range" });
    expect(fakes.started).toEqual([]);
  });

  it("refuses an output folder Keiko would not accept as a repository location", async () => {
    await expect(
      main(["--from", "1.6.0", "--to", "checkout", "--out", join(tempRoot(), ".claude", "x")], {
        log: () => undefined,
      }),
    ).rejects.toMatchObject({
      reason: "output-folder",
    });
  });
});
