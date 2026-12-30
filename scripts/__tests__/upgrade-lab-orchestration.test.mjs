// Unit tests for the upgrade lab's scenario order and run orchestration (scripts/testing/
// upgrade-lab/scenario.mjs and run.mjs, #4956). Keiko, the browser, the model mock and the installs
// are replaced by fakes; the sandboxes, snapshots and result files are real files in a temp folder.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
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
  startedIn: [],
  profiles: [],
  seedArgs: [],
  verified: [],
  lostIn: {},
}));

vi.mock("../testing/upgrade-lab/session/keiko-process.mjs", () => ({
  killLiveServers: () => {
    fakes.killCalls += 1;
    if (fakes.killError !== undefined) throw fakes.killError;
    return fakes.leftServers;
  },
  refuseNewServers: () => undefined,
  startKeiko: async ({ artifact, port, sandbox, secretChannel }) => {
    fakes.started.push(`${artifact.productVersion}@${String(port)}`);
    fakes.startedIn.push({
      version: artifact.productVersion,
      dataDir: sandbox.dataDir,
      secretChannel,
    });
    const failing = fakes.startFailure?.[artifact.productVersion];
    if (failing !== undefined) {
      const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
      throw new BenchError(failing, "no answer");
    }
    return {
      origin: `http://127.0.0.1:${String(port)}`,
      stopClean: async () => {
        fakes.stops.push("clean");
        fakes.duringCleanStop?.();
        const failing = fakes.stopCleanFailure?.[artifact.productVersion];
        if (failing !== undefined && fakes.label.endsWith(fakes.stopCleanFailsIn)) {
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
  openPairedBrowser: async ({ beforeFirstNavigation, profileDir, origin, launcherSecret }) => {
    fakes.profiles.push({ profileDir, origin, launcherSecret });
    if (fakes.profiles.length === fakes.pairFailAt) {
      const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
      throw new BenchError("pairing", "the page did not load");
    }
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
        const failing = fakes.closeFailure;
        if (failing !== undefined && fakes.label.endsWith(failing))
          throw new Error("profile locked");
      },
    };
  },
}));

vi.mock("../testing/upgrade-lab/seed.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  writeFixtures: () => ({ attachment: "a", repositoryPath: "/w/repo", podFiles: [] }),
  seedThroughUi: async (args) => {
    fakes.seedArgs.push(args);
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
    verifyThroughUi: async ({ report, ...args }) => {
      fakes.verified.push({ label: fakes.label, ...args });
      await report("chat", "read", new Error("seen"));
      await report("model-connection", "before-recovery", "the model is not active");
      await report("chat", "lost", "missing");
      const damaged = /damage-(.+)$/u.exec(fakes.label)?.[1];
      const lost = [damaged, fakes.lostIn[fakes.label.split(": ").at(-1)]];
      fakes.afterVerify?.();
      return {
        checks: CHECK_IDS.map((id) => ({
          id,
          status: lost.includes(id) ? "lost" : "kept",
          part: lost.includes(id) ? "missing" : null,
        })),
        nextExpected: { chat: { turns: ["a", "b"] } },
      };
    },
  };
});

// Real copies without the Windows access lists: each list copy starts a PowerShell, which would make
// a scenario run here depend on the machine's load. upgrade-lab-verify.test.mjs covers that copy;
// here a scenario that passes options of its own, and so could switch it off, is refused.
vi.mock("../testing/upgrade-lab/damage.mjs", async (importOriginal) => {
  const original = await importOriginal();
  const treesOnly =
    (copy) =>
    (...args) => {
      if (args.length !== 2) throw new Error("a scenario leaves the copy options alone");
      return copy(...args, { platform: "linux" });
    };
  return {
    ...original,
    takeSnapshot: treesOnly(original.takeSnapshot),
    restoreSnapshot: treesOnly(original.restoreSnapshot),
  };
});

vi.mock("../testing/upgrade-lab/session/prepare.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  prepareKeiko: async ({ target, signal }) => {
    await fakes.prepare?.(target, signal);
    return {
      from: target.from,
      productVersion: target.label === "checkout" ? "1.7.2" : target.label,
      bin: "/k",
      installDir: "/k",
      build:
        target.label === "checkout"
          ? { from: "checkout", commit: "c0ffee", dirty: false }
          : { from: "npm", version: target.label },
    };
  },
}));

const PROVEN = Object.freeze({ kind: "pod", outcome: "red-at-the-right-place", checks: [] });

vi.mock("../testing/upgrade-lab/scenario.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  // Publishes its section first, as the real one does, so a failure after it keeps the section.
  runStartVersion: async (context) => {
    if (fakes.realScenarios) {
      const real = await vi.importActual("../testing/upgrade-lab/scenario.mjs");
      const progress = (line) => {
        context.progress(line);
        fakes.label = line;
      };
      return real.runStartVersion({ ...context, progress });
    }
    await fakes.duringRun?.(context);
    const section = fakes.sections.shift() ?? {
      from: context.from.label,
      scenarios: { clean: [{ id: "chat", status: "kept", part: null }] },
      negativeControl: [PROVEN],
    };
    if (fakes.runError === undefined || fakes.publishBeforeError) context.publish(section);
    if (fakes.runError !== undefined) throw fakes.runError;
    context.progress(`${context.from.label} ran`);
    return section;
  },
}));

vi.mock("../testing/upgrade-lab/session/model-mock.mjs", () => ({
  killMockProcesses: () => 0,
  startModelMock: async (options) => ({
    options: (fakes.mockOptions = options),
    baseUrl: "http://127.0.0.1:1/v1",
    readinessRequests: () => 0,
    chatRequests: () => 0,
    markedRequests: () => 0,
    stop: async () => {
      fakes.mockStops += 1;
      if (fakes.mockStopHangs) await new Promise(() => undefined);
      if (fakes.mockStopError !== undefined) throw fakes.mockStopError;
    },
  }),
}));

vi.mock("../testing/upgrade-lab/session/deny-proxy.mjs", () => ({
  startDenyProxy: async () => {
    if (fakes.proxyStartError !== undefined) throw fakes.proxyStartError;
    return {
      url: "http://127.0.0.1:9",
      attempts: () => 0,
      close: async () => {
        fakes.proxyCloses += 1;
      },
    };
  },
}));

vi.mock("../testing/upgrade-lab/session/real-folders.mjs", () => ({
  realKeikoFolders: () => ["/real/keiko"],
  realFolderHolding: (_path, folders) => (fakes.insideReal ? folders[0] : undefined),
  listingDigest: () => ({
    digest: fakes.realDigests.shift() ?? "same",
    present: 1,
    truncated: fakes.realTruncated,
    unreadable: fakes.realUnreadable,
  }),
}));

const { DAMAGE_KINDS } = await import("../testing/upgrade-lab/damage.mjs");
const { runStartVersion } = await vi.importActual("../testing/upgrade-lab/scenario.mjs");
const { main, stopAndExit } = await import("../testing/upgrade-lab/run.mjs");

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
    closeFailure: undefined,
    screenshotError: undefined,
    shots: [],
    runError: undefined,
    leftServers: 0,
    killError: undefined,
    startFailure: undefined,
    stopCleanFailure: undefined,
    stopCleanFailsIn: "",
    killCalls: 0,
    mockStops: 0,
    mockStopHangs: false,
    proxyCloses: 0,
    proxyStartError: undefined,
    mockStopError: undefined,
    prepare: undefined,
    beforeSeed: undefined,
    realDigests: [],
    sections: [],
    startedIn: [],
    profiles: [],
    seedArgs: [],
    verified: [],
    lostIn: {},
    afterVerify: undefined,
    duringCleanStop: undefined,
    realScenarios: false,
    publishBeforeError: false,
    pairFailAt: 0,
    duringRun: undefined,
    insideReal: false,
    realTruncated: false,
    realUnreadable: false,
  });
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Each fake damage leaves a mark in the data folder and refuses to run beside an earlier one: only a
 * snapshot restored before every damage lets the next one run.
 */
function plantedMarks(kind) {
  return ({ dataDir }) => {
    const earlier = readdirSync(dataDir).filter((name) => name.startsWith("planted-"));
    if (earlier.length > 0) throw new Error(`${kind} planted beside ${earlier.join(", ")}`);
    writeFileSync(join(dataDir, `planted-${kind}`), "");
    return 1;
  };
}

function side(version) {
  const damage = Object.fromEntries(
    Object.keys(DAMAGE_KINDS).map((kind) => [kind, plantedMarks(kind)]),
  );
  return {
    label: version,
    artifact: { productVersion: version, build: { from: "npm", version } },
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
      mock: {
        baseUrl: "http://127.0.0.1:1/v1",
        readinessRequests: () => 3,
        chatRequests: () => 4,
        markedRequests: () => 0,
      },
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
    expect(section).toMatchObject({ from: "1.6.0", adapter: "fake", build: { version: "1.6.0" } });
  });

  it("starts old and new on one sandbox, one profile and one port, the unclean pair on its own", async () => {
    const { context } = scenarioContext();
    await runStartVersion(context);
    const data = (label) => join(context.root, label, "home", ".keiko");
    const dirs = fakes.startedIn.map((start) => start.dataDir);
    expect(dirs.slice(0, -2).every((dir) => dir === data("1.6.0-clean"))).toBe(true);
    expect(dirs.slice(-2)).toEqual([data("1.6.0-unclean"), data("1.6.0-unclean")]);
    const profiles = fakes.profiles.map((browser) => browser.profileDir);
    expect(new Set(profiles.slice(0, -2))).toEqual(
      new Set([join(context.root, "1.6.0-clean", "browser-profile")]),
    );
    expect(new Set(profiles.slice(-2))).toEqual(
      new Set([join(context.root, "1.6.0-unclean", "browser-profile")]),
    );
    // Each version gets the secret channel of its own adapter, and the origin of its own server.
    expect(fakes.startedIn.every((start) => start.secretChannel === "stdin")).toBe(true);
    expect(fakes.profiles[0].origin).toBe("http://127.0.0.1:4100");
    expect(fakes.profiles.at(-1).origin).toBe("http://127.0.0.1:4200");
  });

  it("hands each start the expectation it must meet, and the mock's counters", async () => {
    const { context } = scenarioContext();
    await runStartVersion(context);
    const expectedOf = (suffix) =>
      fakes.verified.filter((call) => call.label.endsWith(suffix)).map((call) => call.expected);
    // The second start must show what the first one left; every other start what the seed left.
    expect(expectedOf(": clean")).toEqual([{ chat: { turns: ["a"] } }]);
    expect(expectedOf(": second-start")).toEqual([{ chat: { turns: ["a", "b"] } }]);
    expect(expectedOf(": unclean")).toEqual([{ chat: { turns: ["a"] } }]);
    for (const kind of Object.keys(DAMAGE_KINDS))
      expect(expectedOf(`: damage-${kind}`)).toEqual([{ chat: { turns: ["a"] } }]);
    expect(fakes.verified[0]).toMatchObject({
      readinessAtStart: 3,
      chatAtStart: 4,
      mockBaseUrl: "http://127.0.0.1:1/v1",
      missing: {},
      readinessRequests: context.mock.readinessRequests,
      chatRequests: context.mock.chatRequests,
      markedRequests: context.mock.markedRequests,
    });
    expect(fakes.seedArgs.map((args) => args.markedRequests)).toEqual([
      context.mock.markedRequests,
      context.mock.markedRequests,
    ]);
    expect(fakes.seedArgs[0]).toMatchObject({
      mockBaseUrl: "http://127.0.0.1:1/v1",
      adapter: context.from.adapter,
    });
  });

  it("publishes its section first, so a later failure keeps every scenario already verified", async () => {
    const { context } = scenarioContext();
    const published = [];
    context.publish = (section) => published.push(section);
    let seeds = 0;
    fakes.beforeSeed = () => {
      seeds += 1;
      if (seeds === 2) throw new Error("the unclean seed broke");
    };
    await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "seed" });
    expect(published).toHaveLength(1);
    expect(Object.keys(published[0].scenarios)).toEqual(["clean", "second-start"]);
    expect(published[0].negativeControl).toHaveLength(Object.keys(DAMAGE_KINDS).length);
    // The seed, clean and second starts; the damage starts are cases, not starts of their own.
    expect(published[0].starts).toHaveLength(3);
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

  it("names a new version whose page does not load as a target start, and an old one's as pairing", async () => {
    // The first browser is the old version's seed, the second the new version's clean start.
    fakes.pairFailAt = 2;
    await expect(runStartVersion(scenarioContext().context)).rejects.toMatchObject({
      reason: "target-start",
      message: "1.7.2 did not start in the clean start after 1.6.0: the page did not load",
    });
    fakes.profiles = [];
    fakes.pairFailAt = 1;
    await expect(runStartVersion(scenarioContext().context)).rejects.toMatchObject({
      reason: "pairing",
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

  // A new version that loses data and also crashes on its way down is the case the lab exists for:
  // the checks are published before the browser closes and the server stops.
  it.each([
    ["clean", "chat"],
    ["second-start", "repository"],
    ["unclean", "knowledge-pod"],
  ])("keeps the %s start's checks when that start does not stop", async (scenario, lost) => {
    const failures = [
      { stopCleanFailure: { "1.7.2": "stop-clean" }, stopCleanFailsIn: `: ${scenario}` },
      { stopCleanFailure: undefined, closeFailure: `: ${scenario}` },
    ];
    const outcomes = [];
    for (const failure of failures) {
      Object.assign(fakes, { lostIn: { [scenario]: lost } }, failure);
      const { context } = scenarioContext(false);
      const published = [];
      context.publish = (section) => published.push(section);
      const error = await runStartVersion(context).then(
        () => undefined,
        (thrown) => thrown,
      );
      outcomes.push(error?.reason ?? error?.message);
      const checks = published[0].scenarios[scenario];
      expect(checks?.filter((check) => check.status === "lost")).toEqual([
        { id: lost, status: "lost", part: "missing" },
      ]);
    }
    expect(outcomes).toEqual(["target-stop", "profile locked"]);
  });

  it("keeps a damage case whose start does not stop", async () => {
    Object.assign(fakes, {
      stopCleanFailure: { "1.7.2": "stop-clean" },
      stopCleanFailsIn: ": damage-settings-server",
    });
    const { context } = scenarioContext();
    const published = [];
    context.publish = (section) => published.push(section);
    await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "target-stop" });
    const cases = published[0].negativeControl.map(({ checks, ...entry }) => ({
      ...entry,
      lost: checks.filter((check) => check.status === "lost").map((check) => check.id),
    }));
    expect(cases).toEqual(
      ["chat", "settings-server"].map((kind) => ({
        kind,
        outcome: "red-at-the-right-place",
        removedRecords: 1,
        lost: [kind],
      })),
    );
  });

  it("keeps the checks of a start whose model mock stopped only after them", async () => {
    const { context } = scenarioContext(false);
    let alive = true;
    context.mock.alive = () => alive;
    fakes.lostIn = { clean: "chat" };
    fakes.duringCleanStop = () => {
      if (fakes.label.endsWith(": clean")) alive = false;
    };
    const published = [];
    context.publish = (section) => published.push(section);
    await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "service-lost" });
    expect(published[0].scenarios.clean.filter((check) => check.status === "lost")).toHaveLength(1);
  });

  it("keeps the checks when a verify log cannot be written, and shows its lines", async () => {
    const { context } = scenarioContext(false);
    // A folder in the place of the log file makes every append fail.
    fakes.beforeSeed = () =>
      mkdirSync(join(context.root, "1.6.0-clean", "logs", "verify-clean.log"), { recursive: true });
    const written = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      written.push(String(line));
      return true;
    });
    try {
      const section = await runStartVersion(context);
      expect(section.scenarios.clean).toHaveLength(Object.keys(DAMAGE_KINDS).length);
    } finally {
      spy.mockRestore();
    }
    expect(written).toContain("[upgrade-lab] chat lost: 'missing'\n");
  });

  it("publishes no checks of a start during which the model mock stopped", async () => {
    const { context } = scenarioContext();
    let alive = true;
    context.mock.alive = () => alive;
    fakes.lostIn = { clean: "knowledge-pod" };
    fakes.afterVerify = () => {
      alive = false;
    };
    const published = [];
    context.publish = (section) => published.push(section);
    await expect(runStartVersion(context)).rejects.toMatchObject({ reason: "service-lost" });
    expect(published[0].scenarios).toEqual({});
  });

  it("stops the server when the browser does not close after a good step", async () => {
    fakes.closeError = new Error("profile locked");
    const { context } = scenarioContext();
    await expect(runStartVersion(context)).rejects.toThrow("profile locked");
    expect(fakes.stops).toEqual(["unclean"]);
  });
});

describe("main", () => {
  it("keeps the losses of a start version whose later step failed, beside exit 2", async () => {
    const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
    fakes.sections.push({
      from: "1.6.0",
      scenarios: {
        clean: [
          { id: "model-connection", status: "lost", part: "changed", reason: "model-asked-again" },
        ],
      },
      negativeControl: [],
    });
    fakes.publishBeforeError = true;
    fakes.runError = new BenchError("seed", "the unclean seed broke");
    const out = join(tempRoot(), "partial");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.benchFailure).toEqual({ reason: "seed" });
    expect(result.losses).toEqual([
      { check: "1.6.0/clean/model-connection", part: "changed", reason: "model-asked-again" },
    ]);
    const summary = readFileSync(join(out, "summary.md"), "utf8");
    expect(summary).toContain("- 1.6.0/clean/model-connection: changed (model-asked-again)");
    expect(summary).not.toContain("None.");
  });

  it("reports the losses of a new version that also crashes on its way down", async () => {
    Object.assign(fakes, {
      realScenarios: true,
      lostIn: { clean: "chat" },
      stopCleanFailure: { "1.7.2": "stop-clean" },
      stopCleanFailsIn: ": clean",
    });
    const out = join(tempRoot(), "lost-and-crashed");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.benchFailure).toEqual({ reason: "target-stop" });
    expect(result.losses).toEqual([{ check: "1.6.0/clean/chat", part: "missing" }]);
    const summary = readFileSync(join(out, "summary.md"), "utf8");
    expect(summary).toContain("- 1.6.0/clean/chat: missing");
    expect(summary).not.toContain("None.");
  });

  it("lets a touched real folder win over an earlier failure, and logs both", async () => {
    const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
    fakes.runError = new BenchError("seed", "the seed broke");
    fakes.realDigests.push("before", "after");
    const out = join(tempRoot(), "touched");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "real-folder-touched",
    });
    const log = readFileSync(join(out, "bench-error.log"), "utf8");
    expect(log).toContain("the seed broke");
    expect(log).toContain("a real Keiko folder changed during the run");
  });

  it("logs every failure behind the reported one, the negative control included", async () => {
    const { BenchError } = await import("../testing/upgrade-lab/session/bench-error.mjs");
    fakes.sections.push({
      from: "1.6.0",
      scenarios: { clean: [{ id: "chat", status: "kept", part: null }] },
      negativeControl: [{ kind: "pod", outcome: "wrong", checks: [] }],
    });
    fakes.publishBeforeError = true;
    fakes.runError = new BenchError("seed", "the unclean seed broke");
    const out = join(tempRoot(), "behind");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "seed",
    });
    const log = readFileSync(join(out, "bench-error.log"), "utf8");
    expect(log).toContain("the unclean seed broke");
    expect(log).toContain("the negative control missed its damage: 1.6.0/pod");
  });

  it("removes the run's own output-folder mark when the run is interrupted", async () => {
    const out = join(tempRoot(), "interrupted");
    const mark = join(out, ".keiko-lab-upgrade-lab-running");
    const seen = [];
    fakes.duringRun = async () => {
      fakes.duringRun = undefined;
      seen.push(existsSync(mark));
      // Only the exit and the console are replaced: the mark comes from the running run itself.
      await stopAndExit("bench failure (interrupted by SIGINT)", {
        exit: (code) => seen.push(code),
        write: () => undefined,
        waitMs: 10,
      });
      seen.push(existsSync(mark));
    };
    await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined });
    expect(seen).toEqual([true, 2, false]);
  });

  it("interrupts a pending install before it can lead to another install or a verdict", async () => {
    const out = join(tempRoot(), "interrupted-install");
    const mark = join(out, ".keiko-lab-upgrade-lab-running");
    const installing = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const installerStopped = Promise.withResolvers();
    const installed = [];
    fakes.prepare = (target, signal) => {
      installed.push(target.label);
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      installing.resolve();
      return installerStopped.promise;
    };
    const run = main(["--from", "1.6.0", "--to", "checkout", "--out", out], {
      log: () => undefined,
    });
    await installing.promise;
    const exit = vi.fn();
    const interrupted = stopAndExit("bench failure (interrupted by SIGTERM)", {
      exit,
      write: () => undefined,
    });
    try {
      await cancelled.promise;
      // The service stops have settled, but the installer is still being reaped.
      await nextTurn();
      expect(fakes.proxyCloses).toBe(1);
      expect(existsSync(mark)).toBe(true);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      installerStopped.resolve();
      expect(await run).toBe(2);
      await interrupted;
    }
    expect(installed).toEqual(["checkout"]);
    expect(existsSync(join(out, "result.json"))).toBe(false);
    expect(exit).toHaveBeenCalledWith(2);
    expect(existsSync(mark)).toBe(false);
  });

  it("voids a run whose real Keiko folders could not be listed whole", async () => {
    fakes.realTruncated = true;
    fakes.realDigests.push("before", "after");
    const out = join(tempRoot(), "unlisted");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.benchFailure).toEqual({ reason: "real-folder-unlisted" });
    expect(result.isolation.realKeikoFolders).toMatchObject({ unchanged: null, truncated: true });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("too large to list whole");
  });

  it("voids a run whose real Keiko folders could not be read whole", async () => {
    fakes.realUnreadable = true;
    const out = join(tempRoot(), "unreadable-real");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.benchFailure).toEqual({ reason: "real-folder-unlisted" });
    expect(result.isolation.realKeikoFolders).toMatchObject({ unchanged: null, unreadable: true });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain("could not be read");
  });

  it("refuses an output folder inside a real Keiko folder, and one another run uses", async () => {
    fakes.insideReal = true;
    const inside = join(tempRoot(), "inside");
    await expect(
      main(["--from", "1.6.0", "--to", "checkout", "--out", inside], { log: () => undefined }),
    ).rejects.toMatchObject({
      reason: "output-folder",
      message: "the output folder lies inside a real Keiko folder",
    });
    expect(existsSync(inside)).toBe(false);
    fakes.insideReal = false;
    const shared = join(tempRoot(), "shared");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", shared], {
        log: () => undefined,
      }),
    ).toBe(0);
    // The parent of this test process runs: its mark makes the folder another run's.
    writeFileSync(join(shared, ".keiko-lab-upgrade-lab-running"), `${String(process.ppid)}\n`);
    await expect(
      main(["--from", "1.6.0", "--to", "checkout", "--out", shared], { log: () => undefined }),
    ).rejects.toMatchObject({ reason: "output-folder" });
    expect(existsSync(join(shared, "result.json"))).toBe(true);
  });

  it("refuses a second invocation while the first uses the same output folder", async () => {
    const out = join(tempRoot(), "shared");
    const argv = ["--from", "1.6.0", "--to", "checkout", "--out", out];
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    fakes.duringRun = async () => {
      fakes.duringRun = undefined;
      started.resolve();
      await finish.promise;
    };
    const first = main(argv, { log: () => undefined });
    await started.promise;
    try {
      await expect(main(argv, { log: () => undefined })).rejects.toMatchObject({
        reason: "output-folder",
      });
      expect(existsSync(join(out, "result.json"))).toBe(false);
    } finally {
      finish.resolve();
      await expect(first).resolves.toBe(0);
    }
  });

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
      to: {
        label: "checkout",
        productVersion: "1.7.2",
        adapter: "v1.7",
        build: { from: "checkout", commit: "c0ffee", dirty: false },
      },
    });
    // The front answers only the seeded token and counts the requests that carry the attachment.
    expect(fakes.mockOptions).toEqual({
      token: "upgrade-lab-token",
      marker: "UPGRADE_LAB_ATTACHMENT_7F3A",
    });
    expect(existsSync(join(out, ".keiko-lab-upgrade-lab-running"))).toBe(false);
    expect(result.isolation).toEqual({
      keychain: "off",
      realKeikoFolders: { present: 1, unchanged: true, truncated: false, unreadable: false },
    });
    expect(result.volatile.refusedOutboundRequests).toBe(0);
    expect(log).toContain("[upgrade-lab] 1.6.0 ran");
    expect(readFileSync(join(out, "summary.md"), "utf8")).toContain("Exit code: 0");
    // Body-free: no path, address, token or seeded text reaches the result.
    const text = readFileSync(join(out, "result.json"), "utf8");
    for (const body of [
      out,
      tmpdir(),
      "127.0.0.1",
      "upgrade-lab-token",
      "UPGRADE_LAB_ATTACHMENT_7F3A",
      "/k",
    ]) {
      expect(text).not.toContain(JSON.stringify(body).slice(1, -1));
    }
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

  it("has no refused request count when the proxy could not start", async () => {
    fakes.proxyStartError = new Error("could not open proxy");
    const out = join(tempRoot(), "proxy-failed");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.volatile.refusedOutboundRequests).toBeNull();
    expect(fakes.proxyCloses).toBe(0);
  });

  it("clears stale sandboxes when using a previous run's output folder", async () => {
    const out = join(tempRoot(), "reused");
    const run = () =>
      main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined });
    expect(await run()).toBe(0);
    const stale = join(out, "sandboxes", "stale.log");
    writeFileSync(stale, "old sandbox log");
    expect(await run()).toBe(0);
    expect(existsSync(stale)).toBe(false);

    writeFileSync(stale, "old sandbox log");
    fakes.proxyStartError = new Error("could not open proxy");
    expect(await run()).toBe(2);
    expect(existsSync(stale)).toBe(false);
  });

  it("stops every service and kills leftover servers also after a failed run", async () => {
    fakes.runError = new Error("window did not open");
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect([fakes.killCalls, fakes.mockStops, fakes.proxyCloses]).toEqual([1, 1, 1]);
  });

  it("requests termination of a leftover server and fails the run with process-left", async () => {
    fakes.leftServers = 1;
    const out = join(tempRoot(), "out");
    expect(
      await main(["--from", "1.6.0", "--to", "checkout", "--out", out], { log: () => undefined }),
    ).toBe(2);
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8")).benchFailure).toEqual({
      reason: "process-left",
    });
    expect(readFileSync(join(out, "bench-error.log"), "utf8")).toContain(
      "1 Keiko server(s) still ran after the run; termination requested",
    );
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
