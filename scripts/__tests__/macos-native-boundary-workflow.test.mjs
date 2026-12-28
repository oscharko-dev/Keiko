import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { selectedReportVerdict } from "../check-vitest-report-ran.mjs";

// #4521: the macOS native boundary lane proves the published sandbox statements from the shell of
// real runs. These pins keep it a lane that can fail: as the standard account, over the suites below,
// refusing a run that skipped anything, and in front of every npm publish.
const root = resolve(import.meta.dirname, "..", "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");
const boundary = parse(read(".github/workflows/macos-native-boundary.yml"));
const release = parse(read(".github/workflows/release.yml"));
const account = parse(read(".github/actions/macos-standard-account/action.yml"));
const acceptance = parse(read(".github/workflows/coding-workbench-customer-shape.yml"));

const FUNCTIONAL_SUITE =
  "packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional.test.ts";
const WINDOWS_CANDIDATE =
  "completes the exact Windows candidate turn through the shipping supervisor";
const BOUNDARY_SUITES = [
  "packages/keiko-sandbox/src/runtime-gateway.test.ts",
  "packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts",
  "packages/keiko-server/src/coding-runtime/opencodeNativeDelivery.real.test.ts",
  FUNCTIONAL_SUITE,
  // #4878: a governed check step on the real kernel (C in the doc).
  "packages/keiko-tools/src/exec.darwin-custody.test.ts",
  // ADR-0141: the browser opener against the system's own osascript.
  "packages/keiko-security/src/macos-url-opener.darwin.real.test.ts",
];

// The acceptance suite runs as the same account in the repository-relay job (A in the doc).
const ACCEPTANCE_SUITE =
  "packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.acceptance.test.ts";

// The test and describe titles the published statements name as their proofs.
function documentedProofTitles() {
  const text = read("docs/coding-runtime/macos-native-boundary.md").replace(/\s+/gu, " ");
  return [...text.matchAll(/"([^"]{20,})"/gu)].map((match) => match[1] ?? "");
}

function proofStep() {
  const step = boundary.jobs["native-boundary"].steps.find(
    (entry) => entry.name === "Run the boundary proofs as the standard account",
  );
  if (step === undefined) throw new Error("the boundary lane has no proof step");
  return step;
}

function proofSelection(run = proofStep().run) {
  const pattern = /^\s*selected='([^']+)'$/mu.exec(run)?.[1];
  if (pattern === undefined) throw new Error("the boundary lane has no selection");
  return pattern;
}

function functionalVitest(args, env) {
  return execFileSync(
    process.execPath,
    [resolve(root, "node_modules/vitest/vitest.mjs"), ...args, "--maxWorkers=4", "--no-cache"],
    { cwd: root, env, encoding: "utf8", timeout: 45_000, maxBuffer: 1024 * 1024 },
  );
}

describe("macOS native boundary lane (#4521)", () => {
  it("runs on a boundary pull request, every night, on demand and when the release calls it", () => {
    expect(Object.keys(boundary.on).sort()).toEqual(
      ["pull_request", "schedule", "workflow_call", "workflow_dispatch"].sort(),
    );
    expect(boundary.on.pull_request.paths).toEqual(
      expect.arrayContaining([
        "packages/keiko-sandbox/**",
        "packages/keiko-security/src/browser-handoff-page.ts",
        "packages/keiko-security/src/loopback-browser-url.ts",
        "packages/keiko-security/src/macos-url-opener*.ts",
        "packages/keiko-server/src/coding-runtime/**",
        ".github/workflows/macos-native-boundary.yml",
      ]),
    );
    expect(boundary.jobs["native-boundary"]["runs-on"]).toBe("macos-26");
  });

  it("is granted by the release call everything any of its jobs asks for", () => {
    const granted = release.jobs["native-boundary"].permissions;
    for (const job of Object.values(boundary.jobs)) {
      expect(granted).toMatchObject(job.permissions);
    }
  });

  it("runs every boundary suite as the standard account and fails on a skipped test", () => {
    const run = proofStep().run;
    expect(run).toContain("sudo -u keikoqa -H /usr/bin/env -i");
    for (const suite of BOUNDARY_SUITES) expect(run).toContain(suite);
    expect(run).toContain("KEIKO_OPENCODE_REAL_BINARY=");
    expect(run).toContain("KEIKO_OPENCODE_DEV_LANE_FUNCTIONAL=1");
    expect(run).toContain("KEIKO_NATIVE_ACCOUNT_CANARIES=1");
    // The name filter and the report check select the same tests, so a skip among them fails.
    expect(run).toContain('npx vitest run -t "$selected"');
    expect(run).toContain(
      'node scripts/check-vitest-report-ran.mjs "$HOME/boundary-report/boundary.json" --select "$selected"',
    );
    // #4878: the journeys whose verification needs a governed check run here too; a Mac without a
    // container runtime no longer refuses them, so none is left out by name.
    const pattern = new RegExp(proofSelection(run), "u");
    expect(pattern.test("suite > drives the managed OpenCode composition end to end with x")).toBe(
      true,
    );
    expect(pattern.test("suite > [functional-only] drives the staged real OpenCode artifact")).toBe(
      true,
    );
    expect(pattern.test("suite > keeps the person's clipboard out of a shell's reach")).toBe(true);
    expect(run).toContain('[ "$tests" -eq 0 ] && [ "$ran" -eq 0 ]');
    const steps = boundary.jobs["native-boundary"].steps;
    const created = steps.findIndex(
      (step) => step.uses === "./.github/actions/macos-standard-account",
    );
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(steps.indexOf(proofStep()));
  });

  // A test the job's Mac can never run is a skip in its report. Such a case is declared only where it
  // can run (`if (WINDOWS)`, an operator's input), as the Windows candidate assertion is.
  it("declares no case in a boundary suite that the job can only skip", () => {
    const unmeetable = /skipIf\([^\n]*(?:!WINDOWS\b|!== "win32"|LAB_REPORT)/u;
    const offenders = BOUNDARY_SUITES.filter((suite) => unmeetable.test(read(suite)));
    expect(offenders).toEqual([]);
  });

  it("keeps the Windows candidate out of the selected report without its input", () => {
    const ordinary = "leaves no available feed when backend construction fails";
    const selected = new RegExp(
      proofSelection() + ".*(?:" + ordinary + "|" + WINDOWS_CANDIDATE + ")$",
      "u",
    );
    const env = { ...process.env };
    delete env.KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT;
    const scratch = mkdtempSync(join(tmpdir(), "keiko-mac-boundary-report-"));
    try {
      const report = join(scratch, "report.json");
      functionalVitest(
        ["run", FUNCTIONAL_SUITE, "-t", selected.source, "--reporter=json", "--outputFile", report],
        env,
      );
      expect(selectedReportVerdict(JSON.parse(readFileSync(report, "utf8")), selected)).toEqual({
        ok: true,
        reason: "1 selected passed, none skipped",
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 50_000);

  it("registers exactly the named Windows candidate assertion when its runner supplies input", () => {
    // Listing collects the real file without executing the Windows journey or reading the input.
    const listed = functionalVitest(["list", FUNCTIONAL_SUITE, "-t", WINDOWS_CANDIDATE, "--json"], {
      ...process.env,
      KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT: "synthetic-qualification-input",
    });
    expect(JSON.parse(listed)).toEqual([
      {
        name: "production OpenCode backend functional pipeline > " + WINDOWS_CANDIDATE,
        file: expect.stringMatching(/[/\\]productionOpenCodeBackend\.functional\.test\.ts$/u),
      },
    ]);
  }, 50_000);

  it("names, for every published statement, a proof that exists in a suite the lanes run", () => {
    const sources = [...BOUNDARY_SUITES, ACCEPTANCE_SUITE].map((suite) => read(suite));
    expect(proofStep().run).not.toContain(ACCEPTANCE_SUITE);
    expect(JSON.stringify(acceptance.jobs["repository-relay"])).toContain(
      "productionOpenCodeBackend.acceptance.test.ts",
    );
    const titles = documentedProofTitles();
    // A renamed or deleted proof leaves its statement without one; the lanes would not notice.
    expect(titles.length).toBeGreaterThanOrEqual(18);
    const missing = titles.filter((title) => !sources.some((source) => source.includes(title)));
    expect(missing).toEqual([]);
  });

  it("creates one standard account for both macOS lanes and refuses an administrator", () => {
    const script = account.runs.steps.map((step) => step.run).join("\n");
    expect(script).toContain("sudo sysadminctl -addUser keikoqa");
    expect(script).toContain("dseditgroup -o checkmember -m keikoqa admin");
    expect(script).toMatch(
      /admin[^\n]*\n\s*echo "::error::the standard account is an administrator"\n\s*exit 1/u,
    );
    const relay = acceptance.jobs["repository-relay"].steps.find(
      (step) => step.uses === "./.github/actions/macos-standard-account",
    );
    expect(relay?.with).toEqual({ jdk: "true" });
  });

  it("holds the npm publish until the boundary lane succeeded on the release commit", () => {
    const job = release.jobs["native-boundary"];
    expect(job.uses).toBe("./.github/workflows/macos-native-boundary.yml");
    expect(job.needs).toBe("authorize");
    expect(job.permissions).toEqual({ contents: "read" });
    expect(release.jobs.publish.needs).toContain("native-boundary");
    expect(release.jobs.publish.if).toContain("needs.native-boundary.result == 'success'");
  });
});
