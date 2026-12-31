import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  copyVerifiedCapture,
  scratch,
} from "../../../../scripts/testing/release-lab/qualification/installed.mjs";
import {
  allPassed,
  approvedCheckoutRun,
  critical,
  distinguish,
  gateState,
  judgment,
  rehearsal,
  requiredCheckoutSteps,
  runGate,
  smokeUsearch,
} from "../../../../scripts/testing/release-lab/qualification/rehearsal.mjs";

const register = JSON.parse(readFileSync("docs/qa/instruments/register.json", "utf8")) as {
  instruments: { id: string; releaseCritical: boolean }[];
};

it("runs the qualification inside scratch and removes the scratch on both outcomes", async () => {
  const root = await scratch((temporary) => {
    expect(existsSync(temporary)).toBe(true);
    writeFileSync(join(temporary, "witness"), "started\n", { flag: "wx" });
    return temporary;
  });
  expect(existsSync(root)).toBe(false);
  let rejected = "";
  await expect(
    scratch((temporary) => {
      rejected = temporary;
      throw new Error("fixture-failed");
    }),
  ).rejects.toThrow("fixture-failed");
  expect(existsSync(rejected)).toBe(false);
});

it("retains the approved bytes independently of a later capture edit", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-capture-custody-"));
  try {
    const file = join(root, "capture");
    const saved = join(root, "approved");
    const refused = join(root, "refused");
    const approved = "release-1\n";
    const sha256 = createHash("sha256").update(approved).digest("hex");
    const input = { file, sha256, size: Buffer.byteLength(approved) };
    const options = { maximum: 1024, code: "fixture-digest" };
    writeFileSync(file, approved);
    expect(copyVerifiedCapture(input, saved, options)).toEqual({ file: saved, size: input.size });
    const tarball = join(root, "approved-tarball");
    const sha512 = createHash("sha512").update(approved).digest("hex");
    expect(copyVerifiedCapture({ file, sha512 }, tarball, options).file).toBe(tarball);
    writeFileSync(file, "release-2\n");
    expect(readFileSync(saved, "utf8")).toBe(approved);
    expect(readFileSync(tarball, "utf8")).toBe(approved);
    expect(() => copyVerifiedCapture(input, refused, options)).toThrow("fixture-digest");
    expect(() => copyVerifiedCapture({ file, sha512 }, refused, options)).toThrow("fixture-digest");
    expect(existsSync(refused)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("LAB-0081 keeps a successful automated run separate from instrument verification", async () => {
  const entries = critical(register);
  expect(entries).toHaveLength(4);
  for (const entry of entries) {
    await distinguish(entry);
    const recent = {
      ...entry,
      status: "released",
      verification: { lastVerified: "2026-02-28", intervalDays: 1 },
    };
    const day = "2026-03-01";
    expect(judgment(recent, true, day).passed).toBe(true);
    for (const status of ["provisional", "blocked"]) {
      expect(judgment({ ...recent, status }, true, day)).toMatchObject({
        automated: true,
        current: false,
        passed: false,
      });
    }
    expect(judgment(recent, true, "2026-02-27").passed).toBe(false);
    expect(judgment(recent, true, "2026-03-02").passed).toBe(false);
    expect(judgment(recent, false, day).passed).toBe(false);
  }
});
it("withholds the verdict if any release-critical instrument disappears", () => {
  const selected = register.instruments.filter((entry) => entry.releaseCritical);
  for (const dropped of selected)
    expect(() =>
      critical({
        ...register,
        instruments: register.instruments.filter((item) => item !== dropped),
      }),
    ).toThrow();
});

it("names the failed check when the rehearsal is unavailable", () => {
  const cli = "scripts/testing/release-lab/qualification/rehearsal.mjs";
  const run = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  expect(run.status).toBe(2);
  expect(run.stderr).toBe("FAIL measurement rehearsal unavailable rehearsal-output\n");
});

it("ends a measurement gate that hangs and does not pass it", () => {
  expect(runGate(["-e", "setInterval(() => {}, 1000)"], 200)).toBe(false);
  expect(runGate(["-e", ""])).toBe(true);
});

it("judges a gate without the pull-request base that would skip its ruler check", () => {
  const probe =
    "process.exit(Object.keys(process.env).some((name) => /^keiko_perf_evidence_base_ref$/i.test(name)) ? 1 : 0)";
  // Windows can hand the variable down in another case. One spelling only: there both are one
  // variable, and undoing two stubs of it would leave the first one's value behind.
  vi.stubEnv("Keiko_Perf_Evidence_Base_Ref", "HEAD");
  try {
    expect(runGate(["-e", probe])).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Windows refuses to delete a mapped addon, so the runner must never map the scratch copy.
it("smokes the addon in a process that ends before the scratch is removed", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-addon-process-"));
  try {
    const addon = join(root, "addon.cjs");
    const witness = join(root, "pid");
    writeFileSync(
      addon,
      `require("node:fs").writeFileSync(${JSON.stringify(witness)}, String(process.pid));
exports.CompiledIndex = class {
  add() {}
  search() {
    return [[0n], null, [1n]];
  }
};
`,
    );
    smokeUsearch(addon, "1.0.0");
    expect(Number(readFileSync(witness, "utf8"))).not.toBe(process.pid);
    writeFileSync(join(root, "broken.cjs"), "");
    expect(() => {
      smokeUsearch(join(root, "broken.cjs"), "1.0.0");
    }).toThrow("checkout-usearch-smoke");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("runs only the measurement command the package declares", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const ran: (readonly string[])[] = [];
  const run = (args: readonly string[]): boolean => ran.push(args) > 0;
  expect(gateState("perf-tool-catalog", scripts, run)).toBe(true);
  expect(ran).toEqual([["scripts/check-tool-catalog-performance.mjs"]]);
  const drifted = { ...scripts, "check:tool-catalog-performance": "true" };
  expect(() => gateState("perf-tool-catalog", drifted, run)).toThrow("measurement-command-drift");
  expect(ran).toHaveLength(1);
  expect(runGate(["-e", "process.exit(1)"])).toBe(false);
});

it("LAB-0081 carries each gate's own outcome into a verdict that needs every row", async () => {
  const oneFails = (args: readonly string[]): boolean => !args.includes("workspace");
  // Released and verified today, so that only the gates' own outcomes decide each row.
  const verification = { lastVerified: new Date().toISOString().slice(0, 10), intervalDays: 1 };
  const calibrate = (entry: object): object => ({ ...entry, status: "released", verification });
  const rowsPassed = (result: Awaited<ReturnType<typeof rehearsal>>): unknown[] =>
    result.rows.map((row) => [row.id, row.passed]);
  const ids = critical(register).map((entry) => entry.id);

  const green = await rehearsal(() => true, calibrate);
  expect(rowsPassed(green)).toEqual(ids.map((id) => [id, true]));
  expect(green.passed).toBe(true);
  const result = await rehearsal(oneFails, calibrate);
  expect(rowsPassed(result)).toEqual(ids.map((id) => [id, id !== "perf-workspace"]));
  expect(result.passed).toBe(false);
  expect(allPassed([{ passed: true }, { passed: true }])).toBe(true);
  expect(allPassed([{ passed: false }, { passed: true }])).toBe(false);
  expect(allPassed([{ passed: true }, { passed: false }])).toBe(false);
});

it("accepts only the pinned first attempt of a successful hosted run", () => {
  const sha = "a".repeat(40);
  const repository = { full_name: "oscharko-dev/Keiko" };
  const target = { id: 7, sha, path: "ci.yml" };
  const run = {
    id: 7,
    run_attempt: 1,
    head_sha: sha,
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "success",
    repository,
    head_repository: repository,
  };
  const commit = { sha, tree: { sha: "055dabef81916472970f57d6e2e25f5af4b8fd88" } };
  expect(() => {
    approvedCheckoutRun(run, target, commit);
  }).not.toThrow();
  const other = { full_name: "someone/Keiko" };
  for (const change of [
    { id: 8 },
    { run_attempt: 2 },
    { conclusion: "failure" },
    { status: "in_progress" },
    { path: ".github/workflows/release.yml" },
    { repository: other, head_repository: other },
  ])
    expect(() => {
      approvedCheckoutRun({ ...run, ...change }, target, commit);
    }).toThrow("checkout-hosted-run");
  expect(() => {
    approvedCheckoutRun(run, target, { ...commit, tree: { sha: "0".repeat(40) } });
  }).toThrow("checkout-hosted-tree");
});

it("requires each hosted step once, successful and in order", () => {
  const step = (name: string, number: number, conclusion = "success"): object => ({
    name,
    number,
    status: "completed",
    conclusion,
  });
  const job = (...steps: object[]): object => ({
    status: "completed",
    conclusion: "success",
    started_at: "2026-01-01T00:00:00Z",
    completed_at: "2026-01-01T00:01:00Z",
    steps,
  });
  const requireSteps = (...steps: object[]): void => {
    requiredCheckoutSteps(job(...steps), ["install", "build"]);
  };
  expect(() => {
    requireSteps(step("install", 1), step("build", 2));
  }).not.toThrow();
  for (const steps of [
    [step("install", 1)],
    [step("install", 2), step("build", 1)],
    [step("install", 1), step("build", 2), step("build", 3)],
    [step("install", 1), step("build", 2, "skipped")],
  ])
    expect(() => {
      requireSteps(...steps);
    }).toThrow("checkout-hosted-step-missing");
});
