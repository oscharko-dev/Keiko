import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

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

describe("macOS native boundary lane (#4521)", () => {
  it("runs the boundary nightly, on demand and for releases without a PR runner", () => {
    expect(Object.keys(boundary.on).sort()).toEqual(
      ["schedule", "workflow_call", "workflow_dispatch"].sort(),
    );
    expect(boundary.on.schedule).toHaveLength(1);
    expect(boundary.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/u);
    expect(boundary.jobs["native-boundary"].if).toContain(
      "needs.nightly-need.outputs.proven != 'true'",
    );
    expect(boundary.jobs["native-boundary"]["runs-on"]).toBe("macos-26");
  });

  it("grants no publishing permissions or deployment to a native Mac", () => {
    // The hosted route calls the same workflow, with nothing but read access.
    expect(release.jobs["native-boundary"].permissions).toStrictEqual({ contents: "read" });
    expect(release.jobs["native-boundary"].uses).toBe(
      "./.github/workflows/macos-native-boundary.yml",
    );
    expect(release.jobs["native-boundary"].if).toContain(
      "needs.authorize.outputs.mac-evidence == 'hosted'",
    );
    expect(release.jobs["mac-admission"].permissions).toStrictEqual({
      contents: "read",
      actions: "read",
    });
    for (const job of Object.values(boundary.jobs)) {
      expect(job.permissions).toStrictEqual({ contents: "read" });
      expect(job.environment).toBeUndefined();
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

  // Read from the source: collecting this suite in a child process needed a time limit, and a loaded
  // runner broke it. What running it also showed is checked where the suite really runs: that it
  // loads and that an ordinary case is selected and passes, by the boundary lane's report check; that
  // the candidate runs exactly once, by qualify-opencode-windows-candidate.mjs, which refuses a skip.
  it("declares the Windows candidate only for a runner that supplies its input", () => {
    const source = read(FUNCTIONAL_SUITE);
    expect(source).toContain(
      "const windowsQualificationInput = process.env.KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT;",
    );
    expect(source.split(WINDOWS_CANDIDATE)).toHaveLength(2);
    expect(source).toMatch(
      new RegExp(
        // Under the unskipped outer describe, before it closes.
        `\\ndescribe\\("production OpenCode backend functional pipeline", \\(\\) => \\{\\n` +
          `(?:(?!\\n\\}\\);)[\\s\\S])*?` +
          `\\n  if \\(windowsQualificationInput !== undefined\\) \\{\\n    it\\("${WINDOWS_CANDIDATE}",`,
        "u",
      ),
    );
  });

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

  it("requires the boundary of the exact reviewed tree before publishing", () => {
    const job = release.jobs["mac-admission"];
    expect(job.needs).toBe("authorize");
    expect(job.steps.at(-1).run).toContain("scripts/collect-release-mac-proofs.mjs");
    expect(job.steps.at(-1)["continue-on-error"]).toBeUndefined();
    expect(release.jobs.publish.needs).toContain("mac-admission");
    expect(release.jobs.publish.if).toContain("needs.mac-admission.result == 'success'");
    const register = parse(read("docs/qa/mac-proof.json"));
    const entry = register.releaseChecks.find((check) => check.purpose === "native-boundary");
    expect(entry.product).toBe("checkout");
    expect(entry.workflow).toBe(".github/workflows/macos-native-boundary.yml");
    expect(entry.steps).toContain(proofStep().name);
  });
});
