// Unit tests for the upgrade lab's command line, adapter choice, negative-control evaluation and
// result rendering (scripts/testing/upgrade-lab, #4956). The real runs against published versions
// are evidence in the pull request; these tests pin the decisions those runs depend on.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ADAPTERS,
  adapterFor,
  compareVersions,
  inRange,
  parseVersion,
} from "../testing/upgrade-lab/adapters/index.mjs";
import { CASE_OUTCOMES, DAMAGE_KINDS, evaluateCase } from "../testing/upgrade-lab/damage.mjs";
import {
  flatChecks,
  negativeControlFailure,
  unreadableFailure,
  realLosses,
  renderSummary,
} from "../testing/upgrade-lab/result.mjs";
import {
  INTERRUPT_SIGNALS,
  SHARED_SOURCES,
  deniedOutputSegment,
  installExitHandlers,
  interruptHandler,
  parseArgs,
  stopAndExit,
} from "../testing/upgrade-lab/run.mjs";
import { CHECK_IDS } from "../testing/upgrade-lab/seed.mjs";
import { BenchError } from "../testing/upgrade-lab/session/bench-error.mjs";

function usage(argv) {
  try {
    parseArgs(argv);
  } catch (error) {
    return error instanceof BenchError ? error.reason : "other";
  }
  return "accepted";
}

describe("parseArgs", () => {
  it("takes repeated --from, one --to and an output folder", () => {
    const options = parseArgs([
      "--from",
      "1.5.15",
      "--from",
      "1.7.2",
      "--to",
      "checkout",
      "--out",
      "lab-out",
    ]);
    expect(options.from.map((target) => target.label)).toEqual(["1.5.15", "1.7.2"]);
    expect(options.to).toEqual({ from: "checkout", source: undefined, label: "checkout" });
    expect(options.out).toBe(resolve("lab-out"));
    expect(options.negativeControl).toBe(true);
  });

  it("defaults the output folder to the ignored .keiko-lab folder", () => {
    expect(
      parseArgs(["--from", "1.6.0", "--to", "1.7.2"]).out.endsWith(`${sep}.keiko-lab${sep}upgrade`),
    ).toBe(true);
  });

  it("switches the negative control off only when asked", () => {
    expect(
      parseArgs(["--no-negative-control", "--from", "1.6.0", "--to", "checkout"]).negativeControl,
    ).toBe(false);
  });

  it.each([
    [[]],
    [["--from", "1.6.0"]],
    [["--to", "checkout"]],
    [["--from"]],
    [["--from", "--to", "checkout"]],
    [["--from", "1.6.0", "--to", "checkout", "--to", "1.7.2"]],
    [["--from", "checkout", "--to", "1.7.2"]],
    [["--from", "1.6.0", "--from", "1.6.0", "--to", "checkout"]],
    [["--from", "1.6", "--to", "checkout"]],
    [["--from", "../../etc", "--to", "checkout"]],
    [["--from", "1.6.0", "--to", "checkout", "--keychain", "on"]],
    [["--from", "1.6.0", "--to", ""]],
    [["--__proto__", "x", "--from", "1.6.0", "--to", "checkout"]],
    [["--from", "1.7.2", "--to", "1.7.2"]],
    [["--from", "1.6.0", "--from", "1.7.2", "--to", "1.7.2"]],
  ])("refuses %j as a usage failure", (argv) => {
    expect(usage(argv)).toBe("usage");
  });
});

describe("deniedOutputSegment", () => {
  const patterns = [
    ".claude",
    ".keiko",
    ".git",
    "node_modules",
    ".env.*",
    "*.key",
    "id_rsa?",
    "**/*.pem",
    "secrets/**",
  ];

  it("names the segment Keiko would refuse, case-insensitively", () => {
    expect(deniedOutputSegment(resolve("/work", ".Claude", "worktrees", "x"), patterns)).toBe(
      ".Claude",
    );
    expect(deniedOutputSegment(resolve("/a", "node_modules", "b"), patterns)).toBe("node_modules");
  });

  it("matches a one-segment glob against a whole segment, case-insensitively", () => {
    expect(deniedOutputSegment(resolve("/bench", ".ENV.local", "run"), patterns)).toBe(
      ".ENV.local",
    );
    expect(deniedOutputSegment(resolve("/bench", "lab.key"), patterns)).toBe("lab.key");
    expect(deniedOutputSegment(resolve("/bench", "id_rsa2"), patterns)).toBe("id_rsa2");
    // A glob matches the whole segment, never a part of it, and regex characters stay literal.
    expect(deniedOutputSegment(resolve("/bench", "lab.keys"), patterns)).toBeUndefined();
    expect(deniedOutputSegment(resolve("/bench", "xenv.local"), patterns)).toBeUndefined();
    expect(deniedOutputSegment(resolve("/bench", "id_rsa"), patterns)).toBeUndefined();
  });

  it("accepts a folder without such a segment and ignores patterns over several segments", () => {
    expect(deniedOutputSegment(resolve("/bench", "run1"), patterns)).toBeUndefined();
    expect(deniedOutputSegment(resolve("/bench", "secrets", "x.pem"), patterns)).toBeUndefined();
  });
});

describe("adapter ranges", () => {
  it.each(["01.0.0", "1.05.0", "2.0.0-rc..1", "2.0.0-rc.01", "2.0.0-."])(
    "refuses %s for adapter selection as the command line does",
    (version) => {
      expect(() => compareVersions(version, "1.0.0")).toThrow(/not an exact product version/u);
      expect(usage(["--from", version, "--to", "checkout"])).toBe("usage");
    },
  );

  it("parses exact versions and refuses anything else", () => {
    expect(parseVersion("1.7.2")).toEqual([1n, 7n, 2n, undefined]);
    expect(parseVersion("2.0.0-rc.1")).toEqual([2n, 0n, 0n, "rc.1"]);
    for (const value of ["1.7", "v1.7.2", "", undefined, 172, "1.7.2 "]) {
      expect(() => parseVersion(value)).toThrow(BenchError);
    }
  });

  it("orders versions with a prerelease before its release", () => {
    expect(compareVersions("1.5.15", "1.5.16")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("2.0.0-rc.1", "2.0.0")).toBe(-1);
    expect(compareVersions("2.0.0", "2.0.0-rc.1")).toBe(1);
    expect(compareVersions("2.0.0-rc.1", "2.0.0-rc.2")).toBe(-1);
    expect(compareVersions("2.0.0-rc.2", "2.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.6.0", "1.6.0")).toBe(0);
    // SemVer 11.4: numbers by value, numbers before text, a longer list after its own start.
    expect(compareVersions("2.0.0-rc.2", "2.0.0-rc.10")).toBe(-1);
    expect(compareVersions("2.0.0-rc.10", "2.0.0-rc.2")).toBe(1);
    expect(compareVersions("2.0.0-1", "2.0.0-alpha")).toBe(-1);
    expect(compareVersions("2.0.0-alpha", "2.0.0-1")).toBe(1);
    expect(compareVersions("2.0.0-alpha", "2.0.0-alpha.1")).toBe(-1);
    expect(compareVersions("2.0.0-alpha.1", "2.0.0-alpha")).toBe(1);
    expect(compareVersions("2.0.0-alpha.beta", "2.0.0-beta")).toBe(-1);
    expect(compareVersions("2.0.0-rc.1", "2.0.0-rc.1")).toBe(0);
    // 2^53 and 2^53 + 1 round to one Number; a lab that reads them as equal allows a step back.
    const [low, high] = ["9007199254740992", "9007199254740993"];
    expect(compareVersions(`2.0.0-rc.${low}`, `2.0.0-rc.${high}`)).toBe(-1);
    expect(compareVersions(`2.0.0-rc.${high}`, `2.0.0-rc.${low}`)).toBe(1);
    expect(compareVersions(`${low}.0.0`, `${high}.0.0`)).toBe(-1);
  });

  it("covers the edges of each half-open range", () => {
    expect(adapterFor("1.5.15").id).toBe("v1.5-unpaired");
    expect(adapterFor("1.5.16").id).toBe("v1.5-paired");
    expect(adapterFor("1.5.19").id).toBe("v1.5-paired");
    expect(adapterFor("1.6.0").id).toBe("v1.6");
    expect(adapterFor("1.6.0").secretChannel).toBe("stdin");
    expect(adapterFor("1.6.99").id).toBe("v1.6");
    expect(adapterFor("1.7.0").id).toBe("v1.7");
    expect(adapterFor("1.99.99").id).toBe("v1.7");
    expect(inRange("1.6.0", ADAPTERS[1].range)).toBe(false);
    expect(inRange("1.7.0", ADAPTERS[2].range)).toBe(false);
    expect(inRange("2.0.0", ADAPTERS[3].range)).toBe(false);
  });

  it("refuses a version no adapter covers, and an overlap", () => {
    // A prerelease of a range's edge may already have the next range's interface: never a guess.
    for (const version of ["1.5.14", "1.7.0-rc.1", "2.0.0", "0.9.0", "2.0.0-rc.1x"]) {
      expect(() => adapterFor(version)).toThrow(
        expect.objectContaining({ reason: "unknown-version-range" }),
      );
    }
    const twice = [ADAPTERS[1], { ...ADAPTERS[1], id: "copy" }];
    expect(() => adapterFor("1.5.16", twice)).toThrow(
      expect.objectContaining({ reason: "unknown-version-range" }),
    );
  });

  it("gives every adapter a damage for every kind and a UI function for every check", () => {
    for (const adapter of ADAPTERS) {
      expect(Object.keys(adapter.damage).sort()).toEqual(Object.keys(DAMAGE_KINDS).sort());
      for (const name of [
        "readChat",
        "readPod",
        "readRepository",
        "readModelConnection",
        "seedChat",
        "seedPod",
        "usePod",
      ]) {
        expect(typeof adapter.ui[name]).toBe("function");
      }
    }
  });

  it("drives Knowledge Pods through the window each range has", async () => {
    const localKnowledge = await import("../testing/upgrade-lab/adapters/local-knowledge-ui.mjs");
    const workspace = await import("../testing/upgrade-lab/adapters/workspace-ui.mjs");
    for (const version of ["1.5.15", "1.6.0"]) {
      expect(adapterFor(version).ui.seedPod).toBe(localKnowledge.seedPod);
      expect(adapterFor(version).ui.readPod).toBe(localKnowledge.readPod);
    }
    expect(adapterFor("1.7.2").ui.seedPod).toBe(workspace.seedPod);
    expect(adapterFor("1.7.2").ui.readPod).toBe(workspace.readPod);
  });
});

const kept = (id) => ({ id, status: "kept", part: null });
const lost = (id, part = "missing") => ({ id, status: "lost", part });
const clean = CHECK_IDS.map(kept);

describe("evaluateCase", () => {
  it("is red at the right place when only the damaged check is lost", () => {
    const damaged = CHECK_IDS.map((id) => (id === "chat" ? lost(id) : kept(id)));
    expect(evaluateCase({ kind: "chat", clean, damaged })).toBe("red-at-the-right-place");
  });

  it("is wrong when the damaged check could not be read", () => {
    expect(
      evaluateCase({ kind: "chat", clean: [kept("chat")], damaged: [lost("chat", "unreadable")] }),
    ).toBe("wrong");
  });

  it("is wrong when the damage was not seen", () => {
    expect(evaluateCase({ kind: "repository", clean, damaged: clean })).toBe("wrong");
  });

  it("is wrong when the damage also reddened another check", () => {
    const damaged = CHECK_IDS.map((id) =>
      id === "chat" || id === "knowledge-pod" ? lost(id) : kept(id),
    );
    expect(evaluateCase({ kind: "chat", clean, damaged })).toBe("wrong");
  });

  it("is wrong when another check is missing from the damaged start", () => {
    expect(evaluateCase({ kind: "chat", clean, damaged: [lost("chat")] })).toBe("wrong");
  });

  it("ignores another check that was already lost in the clean scenario", () => {
    const withLoss = CHECK_IDS.map((id) => (id === "chat" ? lost(id) : kept(id)));
    const cameBack = CHECK_IDS.map((id) => (id === "repository" ? lost(id) : kept(id)));
    const stillLost = CHECK_IDS.map((id) =>
      id === "repository" || id === "chat" ? lost(id) : kept(id),
    );
    for (const damaged of [cameBack, stillLost]) {
      expect(evaluateCase({ kind: "repository", clean: withLoss, damaged })).toBe(
        "red-at-the-right-place",
      );
    }
  });

  it("stays strict about the other checks when one was already lost", () => {
    const withLoss = CHECK_IDS.map((id) => (id === "chat" ? lost(id) : kept(id)));
    const secondLoss = CHECK_IDS.map((id) =>
      id === "repository" || id === "knowledge-pod" ? lost(id) : kept(id),
    );
    expect(evaluateCase({ kind: "repository", clean: withLoss, damaged: secondLoss })).toBe(
      "wrong",
    );
    expect(evaluateCase({ kind: "repository", clean: withLoss, damaged: withLoss })).toBe("wrong");
  });

  it("looks at the other checks also when the damaged check was already lost", () => {
    const withLoss = CHECK_IDS.map((id) => (id === "chat" ? lost(id) : kept(id)));
    const secondLoss = CHECK_IDS.map((id) =>
      id === "chat" || id === "repository" ? lost(id) : kept(id),
    );
    expect(evaluateCase({ kind: "chat", clean: withLoss, damaged: secondLoss })).toBe("wrong");
    const cameBack = CHECK_IDS.map((id) => kept(id));
    expect(evaluateCase({ kind: "chat", clean: withLoss, damaged: cameBack })).toBe("already-lost");
  });

  it("reports a check that was already lost or never applied", () => {
    const withLoss = CHECK_IDS.map((id) => (id === "chat" ? lost(id) : kept(id)));
    expect(evaluateCase({ kind: "chat", clean: withLoss, damaged: withLoss })).toBe("already-lost");
    const missing = CHECK_IDS.map((id) =>
      id === "chat" ? { id, status: "not-applicable", part: null } : kept(id),
    );
    expect(evaluateCase({ kind: "chat", clean: missing, damaged: missing })).toBe("not-applicable");
    expect(evaluateCase({ kind: "chat", clean: [], damaged: [] })).toBe("not-applicable");
  });

  it("maps every damage kind to a check the bench verifies", () => {
    expect(Object.values(DAMAGE_KINDS).sort()).toEqual([...CHECK_IDS].sort());
    expect(CASE_OUTCOMES).toContain("wrong");
  });
});

function section(overrides = {}) {
  return {
    from: "1.6.0",
    scenarios: {
      clean,
      "second-start": clean,
      unclean: CHECK_IDS.map((id) => (id === "chat" ? lost(id, "changed") : kept(id))),
    },
    negativeControl: [{ kind: "chat", outcome: "red-at-the-right-place", checks: [] }],
    ...overrides,
  };
}

describe("result", () => {
  it("flattens every scenario into unique check ids", () => {
    const checks = flatChecks([section()]);
    expect(checks).toHaveLength(CHECK_IDS.length * 3);
    expect(new Set(checks.map((check) => check.id)).size).toBe(checks.length);
    expect(checks[0].id).toBe("1.6.0/clean/model-connection");
  });

  it("lists real losses with their part", () => {
    expect(realLosses([section()])).toEqual([{ check: "1.6.0/unclean/chat", part: "changed" }]);
    const reason = section({
      scenarios: {
        clean: [{ ...lost("model-connection", "changed"), reason: "model-asked-again" }],
      },
    });
    expect(realLosses([reason])[0].reason).toBe("model-asked-again");
    // A check the lab could not read is no loss: it voids the run and shows as unreadable.
    const unreadable = section({ scenarios: { clean: [lost("chat", "unreadable")] } });
    expect(realLosses([unreadable])).toEqual([]);
    const text = renderSummary({
      to: { label: "checkout", productVersion: "1.7.2" },
      exitCode: 2,
      benchFailure: { reason: "unreadable" },
      verdictDigest: "abc",
      startVersions: [unreadable],
      losses: [],
    });
    expect(text).toContain("| 1.6.0 | clean | unreadable |");
    expect(text).not.toContain("lost (unreadable)");
  });

  it("fails the run when a negative control is wrong, unproven or did not run", () => {
    expect(negativeControlFailure([section()], true)).toBeUndefined();
    const wrong = section({ negativeControl: [{ kind: "pod", outcome: "wrong", checks: [] }] });
    expect(negativeControlFailure([wrong], true)).toMatchObject({ reason: "negative-control" });
    // One damage seen at its place does not make up for another one the bench missed.
    const wrongBesideRed = section({
      negativeControl: [
        { kind: "chat", outcome: "red-at-the-right-place", checks: [] },
        { kind: "pod", outcome: "wrong", checks: [] },
      ],
    });
    expect(negativeControlFailure([wrongBesideRed], true)).toMatchObject({
      reason: "negative-control",
      message: "the negative control missed its damage: 1.6.0/pod",
    });
    expect(negativeControlFailure([section({ negativeControl: [] })], true)).toMatchObject({
      reason: "negative-control",
    });
    // A start version whose cases are all "not-applicable" proves nothing either.
    const unproven = section({
      negativeControl: [{ kind: "pod", outcome: "not-applicable", checks: [] }],
    });
    expect(negativeControlFailure([section(), unproven], true)).toMatchObject({
      reason: "negative-control",
    });
    expect(negativeControlFailure([section()], false)).toMatchObject({
      reason: "negative-control-skipped",
    });
  });

  it("does not count a run with a check the bench could not read", () => {
    expect(unreadableFailure([section()])).toBeUndefined();
    const inScenario = section({ scenarios: { clean: [lost("chat", "unreadable")] } });
    expect(unreadableFailure([inScenario])).toMatchObject({
      reason: "unreadable",
      message: expect.stringContaining("1.6.0/clean/chat"),
    });
    const inCase = section({
      negativeControl: [
        { kind: "pod", outcome: "red-at-the-right-place", checks: [lost("chat", "unreadable")] },
      ],
    });
    expect(unreadableFailure([inCase])).toMatchObject({
      message: expect.stringContaining("1.6.0/damage-pod/chat"),
    });
  });

  it("renders a summary with the verdict, the table and the losses", () => {
    const document = {
      to: { label: "checkout", productVersion: "1.7.2" },
      exitCode: 1,
      benchFailure: null,
      verdictDigest: "abc",
      startVersions: [section()],
      losses: realLosses([section()]),
    };
    const text = renderSummary(document);
    expect(text).toContain("# Upgrade lab — checkout (1.7.2)");
    expect(text).toContain(
      "| 1.6.0 | unclean | kept | kept | kept | lost (changed) | kept | kept |",
    );
    expect(text).toContain("| 1.6.0 | chat | red-at-the-right-place |");
    expect(text).toContain("- 1.6.0/unclean/chat: changed");
    const failed = renderSummary({
      ...document,
      to: null,
      exitCode: 2,
      benchFailure: { reason: "start" },
      startVersions: [],
      losses: [],
    });
    expect(failed).toContain("# Upgrade lab\n");
    expect(failed).toContain("(bench failure: start)");
    expect(failed).not.toContain("None.");
    expect(failed).toContain("Losses were not determined.");
    expect(failed).not.toMatch(/^\|/mu);
    // The table is named by the first scenario there is, also behind a version that verified none.
    const beside = renderSummary({
      ...document,
      startVersions: [section({ from: "1.5.15", scenarios: {}, negativeControl: [] }), section()],
    });
    expect(beside.split("\n").find((line) => line.startsWith("| From | Scenario"))).toBe(
      text.split("\n").find((line) => line.startsWith("| From | Scenario")),
    );
  });
});

describe("the lab's source digest", () => {
  it("covers every file the shared scripts import statically, built ones by their source", () => {
    const missing = [];
    for (const file of SHARED_SOURCES.filter((path) => path.endsWith(".mjs"))) {
      const text = readFileSync(file, "utf8");
      for (const [, specifier] of text.matchAll(/\bfrom "(\.[^"]+)"/gu)) {
        const imported = join(dirname(file), specifier);
        const source = imported
          .replace(`${sep}dist${sep}`, `${sep}src${sep}`)
          .replace(/\.js$/u, ".ts");
        if (!SHARED_SOURCES.includes(source)) missing.push(`${file} -> ${specifier}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("covers the file that defines the prompt the model mock answers", () => {
    const defining = SHARED_SOURCES.filter((path) =>
      /export const SALIENCE_SYSTEM_PROMPT\b/u.test(readFileSync(path, "utf8")),
    );
    expect(defining).toHaveLength(1);
  });
});

describe("stopAndExit", () => {
  it("refuses new servers, kills again after the services stopped and exits 2", async () => {
    const events = [];
    const live = [];
    const services = {
      // A server that was spawning while the mock stopped registers itself during the wait.
      mock: {
        stop: async () => {
          live.push("late");
          events.push("mock stopped");
        },
      },
      proxy: { close: async () => events.push("proxy closed") },
    };
    await stopAndExit("bench failure (interrupted by SIGINT)", {
      refuse: () => events.push("refuse"),
      kill: () => events.push(`kill ${live.splice(0).join(",") || "none"}`),
      killMocks: () => events.push("kill mocks"),
      release: () => events.push("release mark"),
      services,
      exit: (code) => events.push(`exit ${String(code)}`),
      write: (line) => events.push(line.trim()),
      waitMs: 1000,
    });
    expect(events).toEqual([
      "[upgrade-lab] bench failure (interrupted by SIGINT)",
      "refuse",
      "kill none",
      "mock stopped",
      "proxy closed",
      "kill late",
      "kill mocks",
      "release mark",
      "exit 2",
    ]);
  });

  it("writes a failed kill down and still stops everything, also without services or a stop", async () => {
    const lines = [];
    const codes = [];
    await stopAndExit("bench failure (internal): boom", {
      refuse: () => undefined,
      kill: () => {
        throw new Error("taskkill status 5");
      },
      killMocks: () => 0,
      services: { mock: { stop: () => new Promise(() => undefined) } },
      exit: (code) => codes.push(code),
      write: (line) => lines.push(line),
      waitMs: 10,
    });
    expect(lines.filter((line) => line.includes("taskkill status 5"))).toHaveLength(2);
    expect(codes).toEqual([2]);
  });
});

describe("installExitHandlers", () => {
  it("ends the run on a crash and on Ctrl+C, a stop request and a closed terminal", () => {
    const proc = new EventEmitter();
    const signals = [];
    installExitHandlers(proc, (signal) => signals.push(signal));
    expect(INTERRUPT_SIGNALS).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    for (const event of ["unhandledRejection", "uncaughtException", ...INTERRUPT_SIGNALS]) {
      expect(proc.listenerCount(event)).toBe(1);
    }
    // Every signal reaches the one handler, also after the first one.
    proc.emit("SIGINT", "SIGINT");
    proc.emit("SIGINT", "SIGINT");
    proc.emit("SIGHUP", "SIGHUP");
    expect(signals).toEqual(["SIGINT", "SIGINT", "SIGHUP"]);
  });

  it("stops the run on the first signal and ends it at once on the next one", async () => {
    const events = [];
    let release;
    const deps = {
      refuse: () => events.push("refuse"),
      kill: () => events.push("kill"),
      killMocks: () => events.push("kill mocks"),
      release: () => events.push("release mark"),
      services: { mock: { stop: () => new Promise((resolveStop) => (release = resolveStop)) } },
      exit: (code) => events.push(`exit ${String(code)}`),
      write: (line) => events.push(line.trim()),
      waitMs: 60_000,
    };
    const handle = interruptHandler(deps);
    const first = handle("SIGINT");
    // The mock's stop hangs: a second Ctrl+C must not wait for it.
    handle("SIGINT");
    expect(events).toEqual([
      "[upgrade-lab] bench failure (interrupted by SIGINT)",
      "refuse",
      "kill",
      "[upgrade-lab] interrupted again by SIGINT: ending now",
      "kill",
      "kill mocks",
      "release mark",
      "exit 2",
    ]);
    release();
    await first;
  });
});
