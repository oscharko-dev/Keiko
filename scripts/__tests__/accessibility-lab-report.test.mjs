// Accessibility lab (#4958): result file, exit codes, report, command line, the hand-over between
// runner and suite, and the condition plan.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRAST_MODES,
  LANGUAGES,
  THEMES,
  ZOOMS,
  conditionsOf,
  runPlan,
} from "../testing/accessibility-lab/conditions.mjs";
import { LAB_ENV, readLabEnv } from "../testing/accessibility-lab/lab-env.mjs";
import { criterionOfRule } from "../testing/accessibility-lab/measure-axe.mjs";
import {
  EXIT,
  benchFailures,
  buildResult,
  criterionText,
  exitCodeOf,
  renderReport,
} from "../testing/accessibility-lab/report.mjs";
import {
  missingBuild,
  parseArgs,
  runId,
  runtimeConfig,
} from "../testing/accessibility-lab/run.mjs";

const passedControl = {
  verdict: {
    passed: true,
    cases: [{ id: "motion", measurement: "reduced-motion", found: true }],
    missed: [],
    falseFindings: [],
  },
  errors: [],
};
const coverage = {
  rows: [{ id: "launcher", label: "desktop launcher shell", surface: "shell" }],
  missing: [],
};
const surfaces = [
  {
    key: "shell",
    name: "Workspace shell",
    kind: "shell",
    path: [],
    languages: ["de", "en"],
    emptyState: true,
  },
];
const editor = {
  key: "window:editor",
  name: "Editor — D:\\lab\\fixtures\\project",
  kind: "window",
  windowType: "editor",
  languages: ["en"],
  emptyState: false,
  path: [{ action: "click", role: "button", name: "Editor", opens: "surface" }],
};
const condition = { theme: "dark", contrast: "baseline", lang: "en", zoom: 100 };
const observation = {
  measurement: "focus-visible",
  criterion: "2.4.7",
  outcome: "finding",
  signature: { role: "button", tag: "button", classes: ["x"], parentClasses: [], anchor: "" },
  label: "Close",
  detail: "identical",
  surface: "window:editor",
  condition,
  screenshot: { file: "screenshots/k.png", sha256: "0".repeat(64) },
};
const meta = {
  runId: "r1",
  mode: "standard",
  keikoVersion: "1.7.2",
  commit: "abc",
  durationMs: 120_000,
  playwrightExit: 0,
};
const plan = runPlan("standard");

function result(raw) {
  return buildResult({
    raw,
    meta,
    plan,
    conditions: conditionsOf(plan),
    paths: ["D:\\lab\\fixtures"],
  });
}

describe("accessibility lab exit codes", () => {
  it("exits 0 when complete and clean, 1 with findings, 2 when the bench failed", () => {
    expect(exitCodeOf([], [])).toBe(EXIT.clean);
    expect(exitCodeOf([], [{}])).toBe(EXIT.findings);
    expect(exitCodeOf(["x"], [])).toBe(EXIT.benchFailed);
  });

  it("names every reason a run does not count", () => {
    const failed = { passed: false, missed: ["motion"], falseFindings: ["axe:label"] };
    const reasons = benchFailures({
      control: failed,
      coverage: { missing: ["editor"] },
      errors: [{}],
      raw: { control: {}, keiko: undefined },
    });
    expect(reasons).toEqual([
      "the negative control missed: motion",
      "the clean control page has findings: axe:label",
      "the Keiko measurement produced no result",
      "discovery missed contract surfaces: editor",
      "1 measurement or replay errors",
    ]);
    expect(benchFailures({ control: undefined, coverage: undefined, errors: [], raw: {} })).toEqual(
      ["the negative control produced no result", "the Keiko measurement produced no result"],
    );
  });
});

describe("accessibility lab result and report", () => {
  it("builds a complete result with findings and exit 1", () => {
    const out = result({
      control: passedControl,
      keiko: { surfaces: [...surfaces, editor], coverage, observations: [observation], errors: [] },
    });
    expect(out.exitCode).toBe(EXIT.findings);
    expect(out.complete).toBe(true);
    expect(out.counts).toEqual({ surfaces: 2, findings: 1, review: 0 });
    expect(out.surfaces[1].name).toBe("Editor — <fixture>\\project");
    expect(JSON.stringify(out)).not.toContain("D:\\lab");
  });

  it("does not count a run without the control, the Keiko part or with errors", () => {
    expect(result({}).exitCode).toBe(EXIT.benchFailed);
    const withErrors = result({
      control: passedControl,
      keiko: {
        surfaces,
        coverage,
        observations: [],
        errors: [{ surface: "shell", measurement: "axe", message: "at C:\\x\\y" }],
      },
    });
    expect(withErrors.exitCode).toBe(EXIT.benchFailed);
    expect(withErrors.complete).toBe(false);
    expect(withErrors.errors[0].message).toBe("at <path>");
  });

  it("marks a quick run as not complete even when it is clean", () => {
    const quick = runPlan("quick");
    const out = buildResult({
      raw: { control: passedControl, keiko: { surfaces, coverage, observations: [], errors: [] } },
      meta: { ...meta, mode: "quick" },
      plan: quick,
      conditions: conditionsOf(quick),
      paths: [],
    });
    expect(out.exitCode).toBe(EXIT.clean);
    expect(out.complete).toBe(false);
    expect(renderReport(out)).toContain("**Not a complete run.**");
  });

  it("renders the table by window and criterion, each finding with its clause and the review list", () => {
    const review = {
      ...observation,
      outcome: "review",
      measurement: "reflow",
      criterion: "1.4.10",
      detail: "exemption | candidate",
    };
    const out = result({
      control: passedControl,
      keiko: {
        surfaces: [...surfaces, editor],
        coverage,
        observations: [observation, review],
        errors: [],
        skipped: [{ parent: "shell", control: "Light mode", reason: "changes a preference" }],
      },
    });
    const report = renderReport(out);
    expect(report).toContain("| Window | 2.4.7 |");
    expect(report).toContain("| Editor — <fixture>\\project | 1 |");
    expect(report).toContain("### F1 · 2.4.7 Focus Visible (AA) · Focus not visible");
    expect(report).toContain("- EN 301 549: 9.2.4.7");
    expect(report).toContain("screenshots/k.png");
    expect(report).toContain("exemption \\| candidate");
    expect(report).toContain("Light mode in Workspace shell: changes a preference");
    expect(report).toContain("never claims conformity");
    expect(report).toContain("## What a machine cannot judge");
  });

  it("says plainly when nothing was found and when the run does not count", () => {
    const clean = renderReport(
      result({
        control: passedControl,
        keiko: { surfaces, coverage, observations: [], errors: [] },
      }),
    );
    expect(clean).toContain("Complete, no findings.");
    expect(clean).toContain("No findings.");
    const failed = renderReport(
      result({
        control: {
          verdict: { passed: false, cases: [], missed: ["motion"], falseFindings: [] },
          errors: [],
        },
        keiko: { surfaces, coverage, observations: [], errors: [] },
      }),
    );
    expect(failed).toContain("**The run does not count**");
    expect(failed).toContain("- the negative control missed: motion");
  });

  it("writes criteria with title and level for the console", () => {
    expect(criterionText("2.5.8")).toBe("2.5.8 Target Size (Minimum) (AA)");
    expect(criterionText("x")).toBe("x");
  });
});

describe("accessibility lab command line", () => {
  it("parses the modes, compare and keep, and refuses the rest", () => {
    expect(parseArgs([])).toEqual({
      mode: "standard",
      compare: undefined,
      keep: false,
      help: false,
    });
    expect(parseArgs(["--quick", "--keep"])).toMatchObject({ mode: "quick", keep: true });
    expect(parseArgs(["--full", "--compare", "a/result.json"])).toMatchObject({
      mode: "full",
      compare: "a/result.json",
    });
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(() => parseArgs(["--quick", "--full"])).toThrow(/exclude/u);
    expect(() => parseArgs(["--compare"])).toThrow(/needs the path/u);
    expect(() => parseArgs(["--compare", "--keep"])).toThrow(/needs the path/u);
    expect(() => parseArgs(["--fast"])).toThrow(/Unknown option/u);
  });

  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("names the build outputs a run needs", () => {
    const root = mkdtempSync(join(tmpdir(), "a11y-lab-build-"));
    dirs.push(root);
    expect(missingBuild(root)).toHaveLength(3);
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "");
    expect(missingBuild(root)).toEqual([
      join("packages", "keiko-server", "dist", "index.js"),
      join("packages", "keiko-contracts", "dist", "index.js"),
    ]);
  });

  it("points the only provider at the loopback mock and names runs by time", () => {
    const config = runtimeConfig(40123);
    expect(config.providers).toEqual([
      expect.objectContaining({ baseUrl: "http://127.0.0.1:40123/v1", maxRetries: 0 }),
    ]);
    expect(config.capabilities[0].id).toBe(config.providers[0].modelId);
    expect(runId(new Date("2026-12-23T14:05:06.789Z"), "abcdef")).toBe("20261223T140506Z-abcdef");
  });
});

describe("accessibility lab hand-over to the suite", () => {
  const env = {
    [LAB_ENV.uiPort]: "40001",
    [LAB_ENV.bffPort]: "40002",
    [LAB_ENV.nextPort]: "40003",
    [LAB_ENV.modelPort]: "40004",
    [LAB_ENV.secret]: "s".repeat(43),
    [LAB_ENV.stateDir]: join(tmpdir(), "state"),
    [LAB_ENV.fixtureDir]: join(tmpdir(), "fixtures"),
    [LAB_ENV.runtimeConfig]: join(tmpdir(), "state", "c.json"),
    [LAB_ENV.outDir]: join(tmpdir(), "out"),
  };

  it("reads a valid run and defaults to the standard mode", () => {
    expect(readLabEnv(env)).toMatchObject({ ports: { ui: 40001, model: 40004 }, mode: "standard" });
  });

  it("refuses missing, malformed or shared values", () => {
    expect(() => readLabEnv({})).toThrow(/SECRET/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.secret]: "short" })).toThrow(/too short/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.uiPort]: "80" })).toThrow(/UI_PORT/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.uiPort]: "4x001" })).toThrow(/UI_PORT/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.bffPort]: "40001" })).toThrow(
      /four different ports/u,
    );
    expect(() => readLabEnv({ ...env, [LAB_ENV.stateDir]: "relative/state" })).toThrow(/absolute/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.mode]: "turbo" })).toThrow(/MODE/u);
  });
});

describe("accessibility lab condition plan", () => {
  it("measures both themes and languages, three contrast modes and three zoom levels in a standard run", () => {
    expect(plan.complete).toBe(true);
    expect(plan.sessions).toHaveLength(THEMES.length * LANGUAGES.length);
    const conditions = conditionsOf(plan);
    for (const mode of CONTRAST_MODES)
      expect(conditions.some((entry) => entry.includes(`/${mode}/`))).toBe(true);
    for (const zoom of Object.keys(ZOOMS))
      expect(conditions.some((entry) => entry.endsWith(`/${zoom}%`))).toBe(true);
    expect(conditions).toContain("light/baseline/en/100%/reduced-motion");
  });

  it("runs theme-independent measurements once per language", () => {
    const steps = (theme, lang) =>
      plan.sessions
        .find((session) => session.theme === theme && session.lang === lang)
        .steps.flatMap((step) => step.measurements);
    expect(steps("dark", "de")).toContain("target-size");
    expect(steps("light", "de")).not.toContain("target-size");
  });

  it("covers the full product of conditions in a full run and one condition in a quick run", () => {
    const full = runPlan("full");
    expect(conditionsOf(full).filter((entry) => !entry.endsWith("reduced-motion"))).toHaveLength(
      36,
    );
    const quick = runPlan("quick");
    expect(quick.complete).toBe(false);
    expect(conditionsOf(quick)).toEqual([
      "dark/baseline/en/100%",
      "dark/baseline/en/100%/reduced-motion",
    ]);
  });
});

describe("accessibility lab axe mapping", () => {
  it("takes the first success-criterion tag of a rule", () => {
    expect(criterionOfRule(["cat.forms", "wcag2a", "wcag412", "wcag131"])).toBe("4.1.2");
    expect(criterionOfRule(["best-practice"])).toBeUndefined();
    expect(criterionOfRule([])).toBeUndefined();
  });
});
