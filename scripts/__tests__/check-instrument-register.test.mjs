import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  cli,
  formatRegister,
  REGISTER_PATH,
  readInstrumentRegister,
  registerProblems,
  releaseBlockers,
  THIS_REPOSITORY,
} from "../check-instrument-register.mjs";

// #4858 stage 1: the register is the one place that says which quality instrument may decide what.
// These cases pin that the gate fails each defect class it exists to catch (a released instrument
// without proof, a half-trusted one without a reason, a dangling path, a duplicate id, a release
// decided on an unproven or overdue instrument) and that the REAL register holds the contract.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
let root;

function released(overrides = {}) {
  return {
    id: "probe-lab",
    title: "Probe lab",
    kind: "release-lab",
    repository: THIS_REPOSITORY,
    entryPoints: ["lab.mjs"],
    versionSource: "lab.mjs commit",
    releaseCritical: true,
    judgedByModel: false,
    status: "released",
    statusReason: null,
    trackingIssue: null,
    reference: { knownGood: "current build", knownBad: "build with defect", evidence: "proof.md" },
    msa: {
      repeatability: "10 runs, 0 changes",
      minimalDetectableEffect: "one case",
      stability: null,
      agreement: null,
      evidence: "docs/qa/instruments/msa/proof.md",
    },
    verification: { lastVerified: "2026-12-01", intervalDays: 30 },
    ...overrides,
  };
}

function register(...instruments) {
  return { schemaVersion: 1, instruments };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "instrument-register-"));
  writeFileSync(join(root, "lab.mjs"), "");
  writeFileSync(join(root, "proof.md"), "");
  mkdirSync(join(root, "docs/qa/instruments/msa"), { recursive: true });
  writeFileSync(join(root, "docs/qa/instruments/msa/proof.md"), "");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("register shape", () => {
  it("accepts a fully proven released instrument", () => {
    expect(registerProblems(register(released()), root)).toEqual([]);
  });

  it("rejects a register without the versioned envelope or without instruments", () => {
    expect(registerProblems(null, root)).toEqual([expect.stringMatching(/schemaVersion: 1/u)]);
    expect(registerProblems({ schemaVersion: 2, instruments: [] }, root)).toHaveLength(1);
    expect(registerProblems(register(), root)).toEqual(["register lists no instrument"]);
  });

  it("names missing and unknown fields", () => {
    const { title: _title, ...withoutTitle } = released();
    expect(registerProblems(register({ ...withoutTitle, extra: 1 }), root)).toEqual([
      'instrument "probe-lab" lacks "title"',
      'instrument "probe-lab" has unknown field "extra"',
    ]);
    expect(registerProblems(register("text"), root)).toEqual(["instrument #1 must be an object"]);
  });

  it("names a malformed nested block", () => {
    const problems = registerProblems(register(released({ msa: { repeatability: null } })), root);
    expect(problems).toContain('instrument "probe-lab" msa lacks "evidence"');
  });

  it("rejects bad values field by field", () => {
    const problems = registerProblems(
      register(
        released({
          id: "Bad Id",
          title: " ",
          kind: "gauge",
          status: "trusted",
          repository: "no-slash",
          entryPoints: [],
          versionSource: "",
          releaseCritical: "yes",
          judgedByModel: 0,
          statusReason: 5,
          trackingIssue: -1,
          reference: { knownGood: 1, knownBad: null, evidence: null },
          verification: { lastVerified: "2026-02-30", intervalDays: 0 },
        }),
      ),
      root,
    );
    for (const fragment of [
      "id must be kebab-case",
      "needs a title",
      "unknown kind",
      "unknown status",
      "not owner/name",
      "at least one entry point",
      "version source",
      "releaseCritical must be boolean",
      "judgedByModel must be boolean",
      "statusReason must be text or null",
      "trackingIssue must be an issue number or null",
      "knownGood must be text or null",
      "lastVerified must be a YYYY-MM-DD date or null",
      "intervalDays must be a positive integer",
    ]) {
      expect(problems.join("\n")).toContain(fragment);
    }
  });

  it("rejects an id listed twice", () => {
    expect(registerProblems(register(released(), released()), root)).toEqual([
      'instrument id "probe-lab" is listed twice',
    ]);
  });
});

describe("status promises", () => {
  it("refuses a released instrument without each piece of proof", () => {
    const problems = registerProblems(
      register(
        released({
          judgedByModel: true,
          reference: { knownGood: "x", knownBad: null, evidence: null },
          msa: {
            repeatability: null,
            minimalDetectableEffect: null,
            stability: null,
            agreement: null,
            evidence: null,
          },
          verification: { lastVerified: null, intervalDays: 30 },
        }),
      ),
      root,
    );
    expect(problems).toEqual([
      'instrument "probe-lab" is released without a known-bad reference',
      'instrument "probe-lab" is released without negative-control evidence',
      'instrument "probe-lab" is released without a repeatability result',
      'instrument "probe-lab" is released without a minimal detectable effect',
      'instrument "probe-lab" is released without MSA evidence',
      'instrument "probe-lab" is released without a verification date',
      'instrument "probe-lab" is released without a judge agreement study',
    ]);
  });

  it("requires a provisional or blocked instrument to name its reason and tracking issue", () => {
    for (const status of ["provisional", "blocked"]) {
      expect(registerProblems(register(released({ status })), root)).toEqual([
        `instrument "probe-lab" is ${status} and must name its reason and a tracking issue`,
      ]);
      expect(
        registerProblems(
          register(released({ status, statusReason: "why", trackingIssue: 1 })),
          root,
        ),
      ).toEqual([]);
    }
  });
});

describe("paths", () => {
  it("names a missing path of this repository and ignores URLs and other repositories", () => {
    const dangling = released({ entryPoints: ["lab.mjs", "gone.mjs"] });
    expect(registerProblems(register(dangling), root)).toEqual([
      'instrument "probe-lab" names a missing path: gone.mjs',
    ]);
    const remote = released({ repository: "oscharko-dev/keiko-lab", entryPoints: ["runner"] });
    expect(registerProblems(register(remote), root)).toEqual([]);
    const escape = released({ entryPoints: ["../outside.mjs", "/etc/hosts"] });
    expect(registerProblems(register(escape), root)).toEqual([
      'instrument "probe-lab" names a path outside the repository: ../outside.mjs',
      'instrument "probe-lab" names a path outside the repository: /etc/hosts',
    ]);
    const url = released({
      reference: { knownGood: "a", knownBad: "b", evidence: "https://example.org/x" },
    });
    expect(registerProblems(register(url), root)).toEqual([]);
  });
});

describe("release blockers", () => {
  const provisional = released({
    id: "fresh-lab",
    status: "provisional",
    statusReason: "no MSA",
    trackingIssue: 9,
  });

  it("blocks a release on an unproven or overdue release-critical instrument", () => {
    expect(releaseBlockers(register(released(), provisional), "2026-12-31")).toEqual([
      "fresh-lab is provisional: no MSA",
    ]);
    expect(releaseBlockers(register(released()), "2027-01-01")).toEqual([
      "probe-lab is overdue for verification since 2026-12-31",
    ]);
  });

  it("ignores instruments that decide no release", () => {
    expect(
      releaseBlockers(register({ ...provisional, releaseCritical: false }), "2026-12-01"),
    ).toEqual([]);
  });

  it("refuses an invalid date", () => {
    expect(() => releaseBlockers(register(released()), "tomorrow")).toThrow(/YYYY-MM-DD/u);
  });
});

describe("cli", () => {
  const labEntries = "docs/qa/instruments/release-lab/entries.json";

  function writeLab(value) {
    mkdirSync(join(root, dirname(labEntries)), { recursive: true });
    writeFileSync(join(root, labEntries), JSON.stringify(value));
  }

  function writeRegister(value) {
    writeLab(register(released({ id: "installed-lab", releaseCritical: false })));
    mkdirSync(join(root, dirname(REGISTER_PATH)), { recursive: true });
    writeFileSync(
      join(root, REGISTER_PATH),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  }

  function run(args) {
    const out = [];
    const err = [];
    const code = cli(args, {
      root,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("passes a valid register and prints its overview", () => {
    writeRegister(register(released()));
    const result = run([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("| probe-lab | release-lab | released | yes | 2026-12-01 |");
  });

  it("checks paths and duplicate IDs across both parts of the register", () => {
    writeRegister(register(released()));
    expect(run([]).out).toContain("| installed-lab |");
    writeLab(register(released()));
    expect(run([])).toMatchObject({ code: 1, err: expect.stringContaining("listed twice") });
    writeLab(register(released({ id: "installed-lab", entryPoints: ["gone.mjs"] })));
    expect(run([])).toMatchObject({ code: 1, err: expect.stringContaining("gone.mjs") });
  });

  it("refuses a missing or malformed extension and an empty parent", () => {
    writeRegister(register(released()));
    rmSync(join(root, labEntries));
    expect(run([]).code).toBe(2);
    writeLab({ schemaVersion: 2, instruments: [] });
    expect(run([]).code).toBe(1);
    writeRegister(register());
    expect(run([]).code).toBe(1);
  });

  it("uses the combined register for the release decision", () => {
    writeRegister(register(released({ releaseCritical: false })));
    writeLab(register(released({ id: "installed-lab" })));
    expect(run(["--release", "--today", "2027-02-01"])).toMatchObject({
      code: 1,
      err: expect.stringContaining("installed-lab"),
    });
  });

  it("fails a broken register and a release on an overdue instrument", () => {
    writeRegister(register(released({ kind: "gauge" })));
    expect(run([])).toMatchObject({ code: 1, err: expect.stringContaining("unknown kind") });
    writeRegister(register(released()));
    expect(run(["--release", "--today", "2027-02-01"])).toMatchObject({
      code: 1,
      err: expect.stringContaining("overdue"),
    });
    expect(run(["--release", "--today", "2026-12-02"]).code).toBe(0);
  });

  it("exits 2 on a missing or invalid --today, in any flag order", () => {
    writeRegister(register(released()));
    expect(run(["--release", "--today", "tomorrow"])).toMatchObject({
      code: 2,
      err: expect.stringContaining("YYYY-MM-DD"),
    });
    expect(run(["--today"]).code).toBe(2);
    expect(run(["--today", "--release"]).code).toBe(2);
    expect(run(["--today", "2026-12-02", "--release"]).code).toBe(0);
  });

  it("exits 2 on an unreadable register or an unknown argument", () => {
    writeRegister("{ not json");
    expect(run([]).code).toBe(2);
    writeRegister(register(released()));
    expect(run(["--fast"])).toMatchObject({ code: 2, err: expect.stringContaining("--fast") });
  });
});

describe("the real register", () => {
  const { register: real, problems } = readInstrumentRegister(repoRoot);

  it("lists both release lab launchers in the ordinary command", () => {
    const out = [];
    const code = cli([], { root: repoRoot, log: (line) => out.push(line) });
    expect(code).toBe(0);
    const overview = out.join("\n");
    expect(overview).toContain("| release-lab-tier1 |");
    expect(overview).toContain("| release-lab-selected-controls |");
    const routes = new Set(real.instruments.flatMap((instrument) => instrument.entryPoints));
    expect(routes.has("scripts/testing/release-lab/run.mjs")).toBe(true);
    expect(routes.has("scripts/testing/release-lab/qualify.mjs")).toBe(true);
  });

  it("holds the contract", () => {
    expect(problems).toEqual([]);
  });

  it("keeps every release-critical instrument in the release decision", () => {
    const critical = real.instruments.filter((entry) => entry.releaseCritical);
    expect(critical.map((entry) => entry.id).sort()).toEqual([
      "perf-coding-runtime",
      "perf-editor-d12",
      "perf-tool-catalog",
      "perf-workspace",
    ]);
  });

  it("lists one row per instrument", () => {
    expect(formatRegister(real).split("\n")).toHaveLength(real.instruments.length + 2);
  });
});

describe("released measurement studies", () => {
  it.each([
    "proof.md",
    "docs/qa/instruments/msa/../../../../proof.md",
    "https://example.org/study",
    "docs/qa/instruments/msa/",
    "docs/qa/instruments/msa-copy/report.md",
  ])("requires a study file under the MSA directory: %s", (evidence) => {
    const entry = released();
    entry.msa.evidence = evidence;
    expect(registerProblems(register(entry), root)).toContain(
      'instrument "probe-lab" needs an MSA study under docs/qa/instruments/msa/',
    );
  });

  it("requires a real local study and reports missing files once", () => {
    const entry = released();
    entry.msa.evidence = "docs/qa/instruments/msa/missing.md";
    expect(registerProblems(register(entry), root)).toEqual([
      expect.stringContaining("missing path"),
    ]);
    entry.msa.evidence = "docs/qa/instruments/msa";
    expect(registerProblems(register(entry), root)).toEqual([expect.stringContaining("MSA study")]);
    entry.msa.evidence = "docs/qa/instruments/msa/link/proof.md";
    symlinkSync(root, join(root, "docs/qa/instruments/msa/link"), "junction");
    expect(registerProblems(register(entry), root)).toEqual([expect.stringContaining("MSA study")]);
  });

  it("allows provisional study records elsewhere", () => {
    const entry = released({ status: "provisional", statusReason: "pending", trackingIssue: 1 });
    entry.msa.evidence = "proof.md";
    expect(registerProblems(register(entry), root)).toEqual([]);
  });
});

describe("instrument prerequisites", () => {
  it.each([null, 12, ["probe-lab"], { toString: "id" }])(
    "requires a string id before matching %j",
    (id) => {
      expect(registerProblems(register(released({ id })), root)).toEqual([
        "instrument #1 id must be kebab-case",
      ]);
    },
  );

  it("reports shape errors together and skips all checks that rely on those fields", () => {
    const entry = released({ repository: [THIS_REPOSITORY], entryPoints: 123 });
    entry.reference.knownGood = 7;
    expect(registerProblems(register(entry), root)).toEqual([
      expect.stringContaining("owner/name"),
      expect.stringContaining("entry point"),
      expect.stringContaining("knownGood must be text"),
    ]);
    expect(registerProblems(register(released({ entryPoints: [false] })), root)).toEqual([
      expect.stringContaining("entry point"),
    ]);
  });

  it("requires a positive control on a released instrument", () => {
    const entry = released();
    entry.reference.knownGood = null;
    expect(registerProblems(register(entry), root)).toEqual([
      'instrument "probe-lab" is released without a known-good reference',
    ]);
  });
});

it("recognises parent components without rejecting two-dot filenames", () => {
  writeFileSync(join(root, "..local"), "entry");
  expect(registerProblems(register(released({ entryPoints: ["..local"] })), root)).toEqual([]);
  for (const path of ["..", "../outside", "nested/../../outside", join(root, "lab.mjs")]) {
    expect(registerProblems(register(released({ entryPoints: [path] })), root)).toEqual([
      expect.stringContaining("outside the repository"),
    ]);
  }
});

it("rejects a two-dot child that resolves outside the repository", () => {
  const outside = mkdtempSync(join(tmpdir(), "instrument-sibling-"));
  try {
    writeFileSync(join(outside, "proof.md"), "");
    symlinkSync(outside, join(root, "..local"), "junction");
    expect(
      registerProblems(register(released({ entryPoints: ["..local/proof.md"] })), root),
    ).toEqual([expect.stringContaining("outside the repository")]);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
