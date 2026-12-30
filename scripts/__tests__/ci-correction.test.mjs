import { execFileSync } from "node:child_process";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  resolveCorrection,
  windowsResults,
  bindReports,
  outputs,
  samePull,
} from "../resolve-ci-correction.mjs";
import {
  correctionEntries,
  conclusionsOf,
  proofOf,
  CROSS_PLATFORM,
  restoreCorrections,
  PLAN_CHECKS_JOB_NAME,
} from "../resolve-verified-tree-evidence.mjs";
import { inheritMeasurements, receipt } from "../lib/ci-correction.mjs";
import { parse } from "yaml";
import { affected, policy, selectCorrections } from "../lib/ci-correction.mjs";

vi.mock("node:child_process", { spy: true });

const jobs = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs;
const [browser, helper, windows] = [
  [
    "packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts",
    "scripts/__tests__/compile-c.test.mjs",
    "scripts/__tests__/coordinator-child-cleanup.test.mjs",
    "scripts/__tests__/coordinator-owned-wait.test.mjs",
    "scripts/__tests__/macos-native-boundary-workflow.test.mjs",
    "scripts/__tests__/macos-runtime-monitor-event-stream.test.mjs",
    "scripts/__tests__/macos-supervisor-cleanup.test.mjs",
    "scripts/__tests__/macos-supervisor-owned-wait.test.mjs",
    "scripts/__tests__/macos-system-extension-manager.test.mjs",
    "scripts/__tests__/support/compile-c.mjs",
    "scripts/__tests__/support/macos-owned-wait-fixture.mjs",
    "scripts/__tests__/windows-resume-deadline.test.mjs",
    "tests/e2e/coding-workbench-work-in-busy.spec.ts",
  ],
  ["scripts/__tests__/support/compile-c.mjs"],
  [
    "packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional.test.ts",
    "scripts/__tests__/opencode-runtime-approval.test.mjs",
    "scripts/lib/customer-shape-evidence.mjs",
    "scripts/testing/qualify-opencode-windows-candidate.mjs",
  ],
];
const engines = ["firefox-smoke", "webkit-smoke", "ui", "ui-journeys"];
const native = ["portable-secure-read", "cross-platform-smoke"];
const reusable = [...engines, ...native, "coverage-ui"];
const safe = (paths) =>
  Object.keys(policy)
    .filter((job) => !affected(job, paths))
    .sort();

describe("correction inputs", () => {
  it("accounts for every workflow job, including jobs that always run", () => {
    expect(Object.keys(policy).sort()).toEqual(Object.keys(jobs).sort());
    expect(affected("future-job", helper)).toBe(true);
  });
  it.each([
    ["55cf16d9 to 7eb00b1b", browser, ["portable-secure-read", "coverage-ui"]],
    ["7eb00b1b to 43af5772", helper, [...reusable, "coverage-packages"]],
    ["43af5772 to e82d639f", windows, [...engines, "portable-secure-read", "coverage-ui"]],
  ])("%s", (_, paths, expected) => expect(safe(paths)).toEqual([...expected].sort()));
  it.each([
    "packages/keiko-server/src/server.ts",
    "package.json",
    "package-lock.json",
    "packages/keiko-server/package.json",
    ".node-version",
    ".github/actions/local/action.yml",
    ".github/workflows/ci.yml",
    "scripts/lib/ci-correction.mjs",
    "scripts/lib/ci-test-selection.mjs",
    "scripts/__tests__/new-helper.mjs",
    "other",
    "",
  ])("runs everything for %s", (path) => {
    expect(safe([...helper, path])).toEqual([]);
  });
  it("catches an incorrect declaration even if all jobs have entries", () => {
    const verifyBrowser = (table) => expect(affected("ui", browser, table)).toBe(true);
    expect(() => verifyBrowser({ ...policy, ui: policy["portable-secure-read"] })).toThrow();
    expect(affected("ui", browser)).toBe(true);
    const correction = outputs(selectCorrections(entries, [{ ...candidate, paths: browser }]));
    const omitted = JSON.parse(correction["proven-legs"])["cross-platform-smoke"];
    expect(omitted.filter((row) => row.os === "windows-latest").map((row) => row.leg)).toEqual([
      "install",
      "install-optional",
    ]);
    expect(correction["proven-gates"]).not.toContain(",cross-platform-smoke,");
  });
});
const entries = correctionEntries();
const run = {
  id: 1,
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  display_title: "PR 5028 into dev: correction",
  repository: { full_name: "owner/project" },
  head_repository: { full_name: "owner/project" },
  head_sha: "a".repeat(40),
};
const pull = { repo: "owner/project", number: 5028 };
const success = new Map(entries.map(({ name }) => [name, "success"]));
const candidate = { run, paths: helper, results: success };

describe("original measurements", () => {
  it.each([
    ["event", "push"],
    ["path", "other.yml"],
    ["display_title", "PR 3 into dev: correction"],
    ["head_repository", { full_name: "fork/project" }],
    ["repository", {}],
    ["head_sha", "bad"],
  ])("refuses different %s", (key, value) => {
    expect(samePull(run, pull)).toBe(true);
    expect(samePull({ ...run, [key]: value }, pull)).toBe(false);
  });
  it.each(["cancelled", "failure", "skipped", "in_progress", null])("rejects a %s job", (state) => {
    const results = new Map([["ui", state]]);
    expect(selectCorrections(entries, [{ ...candidate, results }]).has("ui")).toBe(false);
  });
  it("follows a skip back through all changes and never overrides a failure", () => {
    const latest = {
      run: { id: 2 },
      paths: helper,
      results: new Map([
        ["ui", "skipped"],
        ["ui journeys", "failure"],
      ]),
    };
    const evidence = selectCorrections(entries, [
      latest,
      { ...candidate, paths: [...helper, ...browser] },
    ]);
    expect(evidence.has("ui")).toBe(false);
    expect(evidence.get("Coverage suite (keiko-ui)")).toEqual(run);
    const unchanged = selectCorrections(entries, [latest, candidate]);
    expect(unchanged.get("ui")).toBe(run);
    expect(unchanged.has("ui journeys")).toBe(false);
  });
  it("dev only restores skipped legs that the recorded source actually measured", () => {
    const sources = new Map([
      ["ui", run],
      ["ui journeys", run],
    ]);
    const ids = receipt(entries, sources).split(".").slice(1).map(Number);
    const current = new Map([
      ["ui", "skipped"],
      ["ui journeys", "skipped"],
    ]);
    inheritMeasurements(
      entries,
      current,
      new Map([
        ["ui", "success"],
        ["ui journeys", "cancelled"],
      ]),
      ids,
    );
    expect(proofOf(current).gates).toEqual(["ui"]);
    current.set("ui", "failure");
    inheritMeasurements(entries, current, success, ids);
    expect(current.get("ui")).toBe("failure");
  });
  it("never relends a receipt-only success", () => {
    const steps = [{ name: "Proven for this exact tree", conclusion: "success" }];
    expect(
      conclusionsOf(new Map([["ui", { name: "ui", steps, conclusion: "success" }]])).get("ui"),
    ).toBe("skipped");
  });
  it("retains the Mac and measures changed Windows qualification in the full leg only", () => {
    const result = outputs(selectCorrections(entries, [{ ...candidate, paths: windows }]));
    expect(
      JSON.parse(result["proven-legs"])["cross-platform-smoke"].filter(
        (row) => row.os === "windows-latest",
      ),
    ).toEqual([
      { os: "windows-latest", leg: "install" },
      { os: "windows-latest", leg: "install-optional" },
    ]);
    expect(result["proven-gates"]).not.toContain(",cross-platform-smoke,");
    expect(result["proven-gates"]).not.toContain("macos-arm64");
    expect(JSON.parse(result["secure-rows"]).map((row) => row.platform_target)).toEqual([
      "macos-arm64",
    ]);
  });
  it("reruns a missing shard and keeps available reports for a full-plan merge", async () => {
    const sources = selectCorrections(entries, [candidate]);
    const artifacts = [
      "ci-test-plan-full",
      "coverage-report-ui",
      "coverage-blob-packages-2",
      "ci-test-failures-packages-2",
      "ci-test-failures-ui",
    ].map((name) => ({ name, expired: false }));
    await bindReports(sources, async () => ({ total_count: artifacts.length, artifacts }));
    const result = outputs(sources);
    expect(result["package-blobs"]).toBe("coverage-blob-packages-[2]");
    expect(result["coverage-pr-ui"]).toBe("true");
    expect(result["proven-gates"]).not.toContain(",coverage-packages,");
    expect(result["proven-gates"]).not.toContain(",coverage-sonar,");
  });
});
describe("correction workflow", () => {
  it("binds the base to the immutable event, checks out the selector there and aggregates the exact runs", () => {
    const resolve = jobs["verified-tree"];
    expect(resolve.steps[0].with.ref).toContain("github.event.pull_request.base.sha");
    expect(resolve.steps.find((step) => step.id === "baseline").name).toBe(
      "CI base ${{ github.event.pull_request.base.sha }}",
    );
    expect(resolve.steps.find((step) => step.id === "correction").if).toContain(
      "steps.baseline.outputs.eligible",
    );
    expect(jobs.ci.steps[0].run).toContain("$CORRECTION_SUMMARY");
    expect(
      jobs["coverage-sonar"].steps.find(
        (step) => step.name === "Download keiko-ui coverage evidence from the proving run",
      ).with["run-id"],
    ).toContain("evidence-run-id");
  });
  it("treats a refused artifact lookup as a fresh run", async () => {
    const sources = selectCorrections(entries, [candidate]);
    await expect(
      bindReports(sources, async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
  });
  it("binds a latest resolver receipt to actual source jobs over a squash merge", async () => {
    const names = new Map([["ui", run]]);
    const ids = receipt(entries, names);
    const current = new Map([["ui", "skipped"]]);
    const records = new Map([
      [
        "Verified tree",
        {
          conclusion: "success",
          steps: [
            { name: "CI base " + "a".repeat(40), conclusion: "success" },
            { name: "CI producers " + ids, conclusion: "success" },
          ],
        },
      ],
    ]);
    const read = async () => run;
    const producer = async () =>
      new Map([...records, ["ui", { name: "ui", conclusion: "success" }]]);
    const merged = { base: "dev", number: 5028, headSha: "b".repeat(40) };
    await restoreCorrections(pull.repo, merged, records, current, "token", {
      parent: "a".repeat(40),
      read,
      list: producer,
    });
    expect(current.get("ui")).toBe("success");
    current.set("ui", "skipped");
    await restoreCorrections(pull.repo, merged, records, current, "token", {
      parent: "c".repeat(40),
      read,
      list: producer,
    });
    expect(current.get("ui")).toBe("skipped");
  });
});
describe("coverage reports of corrections", () => {
  it.each([1, 6])(
    "retains six blobs and all failure inventories after restoring %i shards",
    async (count) => {
      const sources = selectCorrections(entries, [candidate]);
      const names = ["ci-test-plan-full", "coverage-report-ui", "ci-test-failures-ui"];
      for (let index = 1; index <= count; index += 1)
        names.push("coverage-blob-packages-" + index, "ci-test-failures-packages-" + index);
      const artifacts = names.map((name) => ({ name, expired: false }));
      await bindReports(sources, async () => ({ total_count: artifacts.length, artifacts }));
      const proof = outputs(sources);
      expect(proof["coverage-complement"]).not.toBe("[]");
      expect(proof["failure-reports"]).toBe(
        "ci-test-failures-packages-[" +
          Array.from({ length: count }, (_, i) => i + 1).join("") +
          "]",
      );
      expect(proof["coverage-pr-ui"]).toBe("true");
      const verify = jobs["coverage-sonar"].steps.find((step) => step.run?.includes("expected=6"));
      expect(verify.run).toContain("expected=6");
      const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import("node:fs");
      const directory = mkdtempSync((await import("node:os")).tmpdir() + "/merge-");
      try {
        mkdirSync(directory + "/.vitest-reports");
        for (let i = 1; i <= 6; i += 1)
          writeFileSync(directory + "/.vitest-reports/blob-" + i + ".json", "{}");
        const run = () =>
          execFileSync("bash", ["-c", verify.run], {
            cwd: directory,
            env: { ...process.env, TEST_PACKAGE_COMPLEMENT: proof["coverage-complement"] },
          });
        expect(run().toString()).toContain("6");
        rmSync(directory + "/.vitest-reports/blob-2.json");
        expect(run).toThrow();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
      expect(
        jobs["coverage-sonar"].steps.some((step) =>
          step.with?.pattern?.includes("failure-reports"),
        ),
      ).toBe(true);
    },
  );
});
it("reruns the Windows full leg for every test file named in that job", () => {
  const files = jobs["cross-platform-smoke"].steps.flatMap(
    (step) => step.run?.match(/(?:scripts|packages)\/[\w./-]+\.test\.(?:mjs|ts)/gu) ?? [],
  );
  expect(files.length).toBeGreaterThan(0);
  for (const path of files) expect(affected("cross-platform-smoke", [path])).toBe(true);
});
it("reruns full Windows for server tests if the candidate invokes them indirectly", () => {
  const file = windows.find((path) => path.includes("/testing/"));
  const called = windows.filter((path) => path.startsWith("packages/"));
  expect(readFileSync(file, "utf8")).toContain(called[0].split("/").at(-1));
  expect(called.length).toBeGreaterThan(0);
  for (const test of called) expect(affected("cross-platform-smoke", [test])).toBe(true);
});
it("invalidates both Windows and Linux when a previously unseen path is present", () => {
  expect(
    selectCorrections(entries, [{ ...candidate, paths: [...helper, "scripts/new.mjs"] }]).size,
  ).toBe(0);
});
it.each(["failure", "cancelled", "skipped", "success"])(
  "keeps the latest Windows status when native quality is %s",
  (state) => {
    const { name } = entries.find((entry) => entry.leg?.platform_target === "windows-x64");
    const jobs = new Map([
      [
        name,
        {
          name,
          conclusion: state,
          steps: [{ name: "Verify productive native sources on Windows", conclusion: state }],
        },
      ],
    ]);
    const latest = { ...candidate, results: windowsResults(jobs, true) };
    const selected = selectCorrections(entries, [latest, candidate]);
    if (state === "failure" || state === "cancelled") expect(selected.has(name)).toBe(false);
    else expect(selected.get(name)).toBe(run);
  },
);

// A script-test path can itself be the input of another test suite.
it("keeps every unknown helper in the full plan even under a known directory", () => {
  expect(safe(["scripts/__tests__/support/unreviewed-helper.mjs"])).toEqual([]);
});

describe("omitted Windows legs on dev", () => {
  const [mac, full, install, optional] = CROSS_PLATFORM.legs;
  const base = "c".repeat(40);
  const merged = { base: "dev", number: pull.number, headSha: "b".repeat(40) };
  const resolver = (claim) => [
    "Verified tree",
    {
      conclusion: "success",
      steps: [
        { name: "CI base " + base, conclusion: "success" },
        { name: "CI producers " + claim, conclusion: "success" },
      ],
    },
  ];
  const claim = receipt(entries, new Map([full, install, optional].map(({ name }) => [name, run])));
  it.each(["failure", "cancelled", "skipped", "pending", undefined])(
    "cannot turn a %s job into a scope omission",
    async (result) => {
      const states = new Map([[mac.name, "rests-on-mac-proof"]]);
      const list = async () =>
        new Map([
          resolver(""),
          [install.name, { conclusion: "success" }],
          [optional.name, { conclusion: "success" }],
          [full.name, { conclusion: result }],
        ]);
      await restoreCorrections(pull.repo, merged, new Map([resolver(claim)]), states, "test", {
        parent: base,
        read: async () => run,
        list,
      });
      const proof = proofOf(states);
      expect(proof.unproven).toContain(full.name);
      expect(proof.unproven).toContain(mac.name);
      expect(proof.legs[CROSS_PLATFORM.gate]).toEqual([install.leg, optional.leg]);
    },
  );
  it("inherits nothing from a producer that ran a base plan", async () => {
    const states = new Map();
    const list = async () =>
      new Map([
        resolver(""),
        [PLAN_CHECKS_JOB_NAME, { conclusion: "success" }],
        ...[full, install, optional].map(({ name }) => [name, { conclusion: "success" }]),
      ]);
    await restoreCorrections(pull.repo, merged, new Map([resolver(claim)]), states, "test", {
      parent: base,
      read: async () => run,
      list,
    });
    expect([...states.values()]).not.toContain("success");
  });
  it("runs every claimed leg again on a different parent", async () => {
    const states = new Map([[mac.name, "rests-on-mac-proof"]]);
    await restoreCorrections(pull.repo, merged, new Map([resolver(claim)]), states, "test", {
      parent: "d".repeat(40),
    });
    expect(proofOf(states).unproven).toEqual(
      expect.arrayContaining(CROSS_PLATFORM.legs.map(({ name }) => name)),
    );
  });
});

describe("correction history", () => {
  const pr = { ...pull, id: 2, headSha: "f".repeat(40), base: "e".repeat(40) };
  const source = { ...run, conclusion: "failure" };
  const measured = (name, steps = []) => ({ name, steps, conclusion: "success", run_attempt: 1 });
  const read = (producer = source, base = pr.base) =>
    vi.fn(async (url) => {
      const jobs = [
        measured("Verified tree", [{ name: "CI base " + base, conclusion: "success" }]),
        measured("ui"),
      ];
      const body = url.includes("/actions/workflows/") ? { workflow_runs: [producer] } : { jobs };
      return { ok: true, status: 200, json: async () => body };
    });
  afterEach(() => {
    vi.unstubAllGlobals();
    // restoreAllMocks only restores spies, not the module mock shared with the Bash checks.
    vi.mocked(execFileSync).mockReset();
  });
  function repository(paths) {
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      expect(cmd).toBe(resolveHostExecutable("git"));
      if (args[0] === "diff") expect(args).toContain(".github/workflows/ci.yml");
      if (args[0] === "log") {
        expect(args).toContain(source.head_sha + ".." + pr.headSha);
        expect(args).toContain("--no-renames");
        expect(args).toContain("--diff-merges=first-parent");
        return paths.join("\0") + "\0";
      }
      return "";
    });
  }
  it("uses the last real measurement from a failed sibling run and names it", async () => {
    repository(helper);
    vi.stubGlobal("fetch", read());
    const result = await resolveCorrection(pr);
    expect(result.summary).toContain("ui");
    expect(result.summary).toContain(source.head_sha);
    expect(result["proven-gates"]).toContain(",ui,");
  });
  it.each([[[]], [[...helper, "package.json"]], [[...helper, ...browser]]])(
    "refuses UI after an intervening change %j",
    async (paths) => {
      repository(paths);
      vi.stubGlobal("fetch", read());
      expect((await resolveCorrection(pr))["proven-gates"]).not.toContain(",ui,");
    },
  );
  it("refuses a marker from a moved base", async () => {
    repository(helper);
    vi.stubGlobal("fetch", read(source, "a".repeat(40)));
    expect((await resolveCorrection(pr)).summary).toBe("");
  });
  it.each([[null], [[{ ...source, conclusion: null }]]])(
    "requires a complete settled answer %j",
    async (runs) => {
      repository(helper);
      vi.stubGlobal("fetch", async () => ({
        ok: true,
        status: 200,
        json: async () => ({ workflow_runs: runs }),
      }));
      await expect(resolveCorrection(pr)).rejects.toThrow();
    },
  );
  it("stops at missing ancestry or an edited workflow", async () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error("unavailable history");
    });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(resolveCorrection(pr)).rejects.toThrow("unavailable history");
    expect(fetch).not.toHaveBeenCalled();
  });
});
