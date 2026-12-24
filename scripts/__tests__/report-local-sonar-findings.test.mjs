import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  componentPath,
  executeLocalSonarCli,
  parseIssuePayload,
  renderFindings,
  runLocalSonarReport,
  isTruncated,
  leftOutRules,
  RULES_SONARCLOUD_DOES_NOT_ACTIVATE,
  sanitizeField,
  selectFindings,
  parseAddedLines,
  annotations,
} from "../report-local-sonar-findings.mjs";

function issue(component, rule, line, message = "something", severity = "MINOR") {
  return { component, rule, line, message, severity };
}

const payload = {
  total: 3,
  issues: [
    issue("keiko-local:scripts/report-settlement-latency.mjs", "javascript:S7786", 172),
    issue("keiko-local:scripts/report-settlement-latency.mjs", "javascript:S7755", 179),
    issue("keiko-local:packages/keiko-server/src/untouched.ts", "typescript:S1234", 4),
  ],
};

// The report reads its settings from the environment when a caller names none. A test names what it
// needs, so none depends on the machine it runs on.
const SETTINGS = [
  "GITHUB_ACTIONS",
  "KEIKO_SONAR_SCOPE",
  "KEIKO_SONAR_NEW_SINCE",
  "KEIKO_SONAR_CHANGED",
  "KEIKO_SONAR_CHANGED_JSON",
];
beforeEach(() => {
  for (const name of SETTINGS) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// The report is printed differently on a GitHub runner.
const PLACES = [
  ["in a terminal", "false"],
  ["on a GitHub runner", "true"],
];
const printed = (log) => log.mock.calls.flat().join("\n");

describe("payload handling", () => {
  it("fails loud on an empty or shapeless payload rather than reporting a clean scan", () => {
    expect(() => parseIssuePayload("")).toThrow(TypeError);
    expect(() => parseIssuePayload("   ")).toThrow(TypeError);
    expect(() => parseIssuePayload(undefined)).toThrow(TypeError);
    expect(() => parseIssuePayload("{}")).toThrow(/no issue list/u);
    expect(() => parseIssuePayload("not json")).toThrow();
  });

  it("strips the project key from a component and tolerates one without", () => {
    expect(componentPath("keiko-local:scripts/a.mjs")).toBe("scripts/a.mjs");
    expect(componentPath("scripts/a.mjs")).toBe("scripts/a.mjs");
    expect(componentPath(undefined)).toBe("");
  });
});

describe("scoping to the diff", () => {
  it("keeps only findings on files this branch changed", () => {
    const findings = selectFindings(payload, {
      scope: "changed",
      changed: ["scripts/report-settlement-latency.mjs"],
    });

    expect(findings).toHaveLength(2);
    expect(findings.map((finding) => finding.rule)).toEqual([
      "javascript:S7786",
      "javascript:S7755",
    ]);
  });

  it("keeps everything when the scope is the whole project", () => {
    expect(selectFindings(payload, { scope: "all", changed: [] })).toHaveLength(3);
  });

  it("reports nothing when the diff touches no file the analyzer flagged", () => {
    expect(selectFindings(payload, { scope: "changed", changed: ["README.md"] })).toEqual([]);
  });

  it("matches dynamic routes and newline paths before sanitizing their report fields", () => {
    const unusual = {
      total: 2,
      issues: [
        issue(
          "keiko-local:packages/keiko-ui/src/app/api/capsules/[capsuleId]/route.ts",
          "typescript:S1",
          4,
        ),
        issue("keiko-local:scripts/line\nbreak.sh", "shell:S2", 8),
      ],
    };

    const findings = selectFindings(unusual, {
      scope: "changed",
      changed: [
        "packages/keiko-ui/src/app/api/capsules/[capsuleId]/route.ts",
        "scripts/line\nbreak.sh",
      ],
    });

    expect(findings).toHaveLength(2);
    expect(findings[0].path).toContain("[capsuleId]");
    expect(findings[1].path).toBe("scripts/line break.sh");
  });

  it("substitutes a placeholder rather than dropping a finding with missing fields", () => {
    const sparse = { total: 1, issues: [{ component: "keiko-local:a.mjs" }] };

    expect(selectFindings(sparse, { scope: "all", changed: [] })[0]).toEqual({
      rule: "unknown",
      severity: "UNKNOWN",
      path: "a.mjs",
      line: 0,
      message: "",
    });
  });
});

describe("reporting", () => {
  it("names every finding it selected, with rule, place and message", () => {
    const findings = selectFindings(payload, { scope: "all", changed: [] });
    const rendered = renderFindings(findings, payload, "all");

    expect(rendered).toContain("local-sonar: 3 finding(s)");
    expect(rendered).toContain("javascript:S7786  scripts/report-settlement-latency.mjs:172");
  });

  it("says so plainly when the diff is clean", () => {
    const rendered = renderFindings([], payload, "changed");

    expect(rendered).toContain("local-sonar: PASS");
    // A PASS must never read as SonarCloud's answer: the report names what stayed unmeasured.
    expect(rendered).toContain("not measured here: PowerShell, GitHub Actions");
    expect(rendered).toContain("taint analysis");
    expect(rendered).toContain("the files you changed");
  });

  it("never presents a capped list as a complete one", () => {
    const capped = { total: 900, issues: payload.issues };

    expect(renderFindings([], capped, "all")).toContain("the server holds 900 finding(s)");
    expect(renderFindings([], payload, "all")).not.toContain("NOTE");
  });
});

describe("rules SonarCloud's profile does not activate", () => {
  const stylesheet = "packages/keiko-ui/src/app/globals.css";
  const cssPayload = {
    total: 3,
    issues: [
      issue(`keiko-local:${stylesheet}`, "css:S9423", 64, 'Remove this "!important"', "MAJOR"),
      issue(`keiko-local:${stylesheet}`, "css:S9423", 74, 'Remove this "!important"', "MAJOR"),
      issue(`keiko-local:${stylesheet}`, "css:S4666", 90, "Unexpected duplicate selector"),
    ],
  };

  it.each(PLACES)(
    "leaves out css:S9423 and counts it, but still reports the stylesheet's other rules %s",
    async (_place, githubActions) => {
      const setExitCode = vi.fn();
      const log = vi.fn();

      await executeLocalSonarCli({
        input: JSON.stringify(cssPayload),
        scope: "changed",
        changed: stylesheet,
        log,
        githubActions,
        setExitCode,
      });

      expect(setExitCode).toHaveBeenCalledWith(1);
      const report = printed(log);
      expect(report).toContain("1 finding(s) SonarCloud would likely report.");
      expect(report).toContain(`css:S4666  ${stylesheet}:90`);
      expect(report).not.toContain(`css:S9423  ${stylesheet}`);
      expect(report).toContain(
        "left out 2 finding(s) of css:S9423, a rule SonarCloud's profile does not activate.",
      );
    },
  );

  it.each(PLACES)(
    "passes a stylesheet whose only findings are of a rule SonarCloud does not activate %s",
    async (_place, githubActions) => {
      const setExitCode = vi.fn();
      const log = vi.fn();
      const onlyImportant = { total: 2, issues: cssPayload.issues.slice(0, 2) };

      await executeLocalSonarCli({
        input: JSON.stringify(onlyImportant),
        scope: "changed",
        changed: stylesheet,
        log,
        githubActions,
        setExitCode,
      });

      expect(setExitCode).toHaveBeenCalledWith(0);
      expect(printed(log)).toContain("local-sonar: PASS");
      expect(printed(log)).toContain("left out 2 finding(s) of css:S9423");
    },
  );

  it("counts only the left-out findings inside the scope", () => {
    expect(leftOutRules(cssPayload, { scope: "changed", changed: ["README.md"] }).size).toBe(0);
    expect([...leftOutRules(cssPayload, { scope: "all", changed: [] })]).toEqual([
      ["css:S9423", 2],
    ]);
  });

  it("lists only rules SonarCloud's profile API showed inactive", () => {
    expect(RULES_SONARCLOUD_DOES_NOT_ACTIVATE).toEqual(["css:S9423"]);
  });
});

describe("command line surface", () => {
  it.each(PLACES)(
    "exits non-zero when a finding lands on a changed file %s",
    async (_place, githubActions) => {
      const setExitCode = vi.fn();
      const log = vi.fn();

      await executeLocalSonarCli({
        input: JSON.stringify(payload),
        scope: "changed",
        changed: "scripts/report-settlement-latency.mjs",
        log,
        githubActions,
        setExitCode,
      });

      expect(setExitCode).toHaveBeenCalledWith(1);
      expect(printed(log)).toContain("2 finding(s)");
    },
  );

  it("exits zero on a clean diff", async () => {
    const setExitCode = vi.fn();

    await executeLocalSonarCli({
      input: JSON.stringify(payload),
      scope: "changed",
      changed: "README.md",
      log: vi.fn(),
      setExitCode,
    });

    expect(setExitCode).toHaveBeenCalledWith(0);
  });

  it("reads the payload from stdin when none is supplied", async () => {
    const read = vi.fn().mockResolvedValue(JSON.stringify(payload));
    const setExitCode = vi.fn();

    await executeLocalSonarCli({ read, scope: "all", log: vi.fn(), setExitCode });

    expect(read).toHaveBeenCalled();
    expect(setExitCode).toHaveBeenCalledWith(1);
  });

  it("fails loud and non-zero when the payload cannot be read", async () => {
    const error = vi.fn();
    const setExitCode = vi.fn();

    await executeLocalSonarCli({ input: "{}", log: vi.fn(), error, setExitCode });

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(error.mock.calls[0][0]).toContain("local-sonar: FAIL");
  });

  it("splits the changed-file list the shell hands over", () => {
    const { findings } = runLocalSonarReport({
      input: JSON.stringify(payload),
      scope: "changed",
      changed:
        "scripts/report-settlement-latency.mjs\n\n  packages/keiko-server/src/untouched.ts  ",
      log: vi.fn(),
    });

    expect(findings).toHaveLength(3);
  });

  it("prefers the lossless changed-file JSON supplied by the shell gate", () => {
    const unusual = {
      total: 1,
      issues: [issue("keiko-local:scripts/line\nbreak.sh", "shell:S2", 8)],
    };
    const { findings } = runLocalSonarReport({
      input: JSON.stringify(unusual),
      scope: "changed",
      changed: "README.md",
      changedJson: JSON.stringify(["scripts/line\nbreak.sh"]),
      log: vi.fn(),
    });

    expect(findings).toHaveLength(1);
  });

  it("fails loud when the lossless changed-file payload is malformed", async () => {
    const error = vi.fn();
    const setExitCode = vi.fn();

    await executeLocalSonarCli({
      input: JSON.stringify(payload),
      changedJson: JSON.stringify(["README.md", 42]),
      log: vi.fn(),
      error,
      setExitCode,
    });

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(error.mock.calls[0][0]).toContain("changed-file JSON");
  });
});

describe("the analyzer payload is untrusted text", () => {
  it("strips control characters so a finding cannot forge the report around it", () => {
    const forged = "real finding\n  MAJOR javascript:S0000  forged.ts:1\n    invented";

    expect(sanitizeField(forged, "")).toBe(
      "real finding   MAJOR javascript:S0000  forged.ts:1     invented",
    );
    expect(sanitizeField("\u001b[31mred\u001b[0m", "")).not.toContain("\u001b");
  });

  it("bounds the length instead of letting one message flood the report", () => {
    const long = "x".repeat(5000);

    expect(sanitizeField(long, "").length).toBeLessThan(320);
    expect(sanitizeField(long, "").endsWith("…")).toBe(true);
  });

  it("falls back when a field is absent, empty or the wrong type", () => {
    expect(sanitizeField(undefined, "unknown")).toBe("unknown");
    expect(sanitizeField(42, "unknown")).toBe("unknown");
    expect(sanitizeField("   ", "unknown")).toBe("unknown");
  });

  it("sanitizes every rendered field, not only the message", () => {
    const hostile = {
      total: 1,
      issues: [
        {
          component: "keiko-local:a\nb.mjs",
          rule: "javascript:S1\n2",
          severity: "MINOR\nX",
          line: 1.5,
          message: "m\ne",
        },
      ],
    };

    const [finding] = selectFindings(hostile, { scope: "all", changed: [] });

    for (const value of [finding.path, finding.rule, finding.severity, finding.message]) {
      expect(value).not.toContain("\n");
    }
    expect(finding.line).toBe(0);
  });

  it("refuses to call a truncated payload clean", async () => {
    const capped = { total: 900, issues: [] };
    const error = vi.fn();
    const setExitCode = vi.fn();

    expect(isTruncated(capped)).toBe(true);
    await executeLocalSonarCli({
      input: JSON.stringify(capped),
      scope: "all",
      log: vi.fn(),
      error,
      setExitCode,
    });

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(error.mock.calls[0][0]).toContain("truncated");
  });

  it("does not let an unrelated truncated full scan overturn a known-empty diff", async () => {
    const capped = { total: 900, issues: [] };
    const log = vi.fn();
    const error = vi.fn();
    const setExitCode = vi.fn();

    await executeLocalSonarCli({
      input: JSON.stringify(capped),
      scope: "changed",
      changedJson: "[]",
      log,
      error,
      setExitCode,
    });

    // The printed verdict agrees with the exit status.
    expect(log.mock.calls.flat().join("\n")).toContain("local-sonar: PASS");
    expect(setExitCode).toHaveBeenCalledWith(0);
    expect(error).not.toHaveBeenCalled();
  });

  it("still fails closed when a truncated scan covers a non-empty changed set", async () => {
    const capped = { total: 900, issues: [] };
    const error = vi.fn();
    const setExitCode = vi.fn();

    await executeLocalSonarCli({
      input: JSON.stringify(capped),
      scope: "changed",
      changedJson: JSON.stringify(["packages/keiko-ui/src/app/page.tsx"]),
      log: vi.fn(),
      error,
      setExitCode,
    });

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(error.mock.calls[0][0]).toContain("truncated");
  });

  it("calls a complete payload with no finding clean", () => {
    expect(isTruncated({ total: 2, issues: [{}, {}] })).toBe(false);
    expect(isTruncated({ issues: [] })).toBe(false);
  });
});

describe("new code only (--new-lines)", () => {
  const diff = [
    "diff --git a/scripts/a.mjs b/scripts/a.mjs",
    "--- a/scripts/a.mjs",
    "+++ b/scripts/a.mjs",
    "@@ -3,0 +4,2 @@",
    "+const x = 1;",
    "+++ b/not-a-header.mjs",
    "@@ -9 +11 @@",
    "+const y = 2;",
    "diff --git a/scripts/b.mjs b/scripts/b.mjs",
    "+++ b/scripts/b.mjs",
    "@@ -1,2 +0,0 @@",
  ].join("\n");
  const issue = (component, startLine, endLine = startLine) => ({
    rule: "javascript:S1",
    component: `keiko-local:${component}`,
    line: startLine,
    textRange: { startLine, endLine },
    message: "m",
  });

  it("reads the added ranges of each file and no header out of added content", () => {
    expect([...parseAddedLines(diff)]).toEqual([
      [
        "scripts/a.mjs",
        [
          [4, 5],
          [11, 11],
        ],
      ],
      ["scripts/b.mjs", []],
    ]);
  });

  it("keeps a finding that touches an added line and drops an older one", () => {
    const payload = {
      issues: [
        issue("scripts/a.mjs", 5),
        issue("scripts/a.mjs", 2, 4),
        issue("scripts/a.mjs", 8),
        issue("scripts/b.mjs", 1),
        { rule: "javascript:S2", component: "keiko-local:scripts/a.mjs", message: "whole file" },
      ],
    };
    const changed = ["scripts/a.mjs", "scripts/b.mjs"];

    const findings = selectFindings(payload, {
      scope: "changed",
      changed,
      added: parseAddedLines(diff),
    });

    expect(findings.map((finding) => [finding.rule, finding.line])).toEqual([
      ["javascript:S1", 5],
      ["javascript:S1", 2],
      ["javascript:S2", 0],
    ]);
  });

  it("keeps what it cannot place and follows secondary locations", () => {
    const flows = [{ locations: [{ textRange: { startLine: 5, endLine: 5 } }] }];
    const payload = {
      issues: [
        { ...issue("scripts/a.mjs", 90), rule: "javascript:S3776", flows },
        issue("scripts/untracked.mjs", 1),
      ],
    };
    const changed = ["scripts/a.mjs", "scripts/untracked.mjs"];

    const findings = selectFindings(payload, {
      scope: "changed",
      changed,
      added: parseAddedLines(diff),
    });

    expect(findings).toHaveLength(2);
  });

  it("reads the header of a path with a space", () => {
    const spaced = "diff --git a/d/a b.ts b/d/a b.ts\n+++ b/d/a b.ts\t\n@@ -0,0 +1 @@\n+x";
    expect([...parseAddedLines(spaced)]).toEqual([["d/a b.ts", [[1, 1]]]]);
  });

  it("escapes what an annotation command would read as syntax", () => {
    const finding = { rule: "r", path: "a:b,100%.ts", line: 2, message: "50% done" };
    expect(annotations([finding])).toEqual(["::error file=a%3Ab%2C100%25.ts,line=2::r 50%25 done"]);
  });

  it("filters only when a new-code base is named, and annotates on a GitHub runner", async () => {
    const readAdded = vi.fn(() => parseAddedLines(diff));
    const log = vi.fn();
    const setExitCode = vi.fn();
    const input = JSON.stringify({ issues: [issue("scripts/a.mjs", 8)] });
    const io = { input, scope: "changed", changed: "scripts/a.mjs", log, setExitCode, readAdded };

    await executeLocalSonarCli({ ...io, newSince: "", githubActions: "true" });
    await executeLocalSonarCli({ ...io, newSince: "a".repeat(40), githubActions: "false" });

    expect(setExitCode.mock.calls).toEqual([[1], [0]]);
    expect(readAdded.mock.calls).toEqual([["a".repeat(40)]]);
    const lines = log.mock.calls.map(([line]) => line);
    const commands = lines.filter((line) => line.startsWith("::"));
    const token = commands[0].slice("::stop-commands::".length);
    expect(commands).toEqual([
      `::stop-commands::${token}`,
      `::${token}::`,
      "::error file=scripts/a.mjs,line=8::javascript:S1 m",
    ]);
    // The quoted report sits inside the window in which the runner reads no command.
    const report = lines.findIndex((line) => line.startsWith("local-sonar: 1 finding"));
    expect(report).toBeGreaterThan(lines.indexOf(commands[0]));
    expect(report).toBeLessThan(lines.indexOf(commands[1]));
  });
});

describe("a capped issue list", () => {
  it("is never called a pass", () => {
    const report = renderFindings([], { total: 501, issues: [{}] }, "changed");

    expect(report).toContain("local-sonar: NOT MEASURED");
    expect(report).not.toContain("PASS");
  });
});
