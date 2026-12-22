import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { localAction } from "../lib/ci-local/actions.mjs";
import {
  combineLegs,
  DECLARED_STEPS,
  expandMatrix,
  placement,
  planJob,
  readyJobs,
  STAND_INS,
  triggeredWorkflows,
  X64_ONLY_LEGS,
} from "../lib/ci-local/plan.mjs";
import { githubContext } from "../lib/ci-local/candidate.mjs";
import { expressionScope } from "../lib/ci-local/expressions.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const FILES = Object.fromEntries(
  readdirSync(WORKFLOWS).map((file) => [file, readFileSync(join(WORKFLOWS, file), "utf8")]),
);
const CHANGE = { action: "synchronize", baseRef: "dev", paths: ["package.json"] };
const IDENTITY = {
  base: "a".repeat(40),
  head: "b".repeat(40),
  candidate: "c".repeat(40),
  headRef: "fix/x",
  title: "t",
};
const GITHUB = githubContext(IDENTITY, {
  repository: "oscharko-dev/Keiko",
  baseRef: "dev",
  pullNumber: 1,
  body: "",
});
const MAC = { platform: "darwin", arch: "arm64", containerArch: "arm64" };
const ENVIRONMENT = {
  contexts: { github: GITHUB, inputs: {}, vars: {} },
  host: MAC,
  readAction: (path) => readFileSync(join(ROOT, path, "action.yml"), "utf8"),
};
const SCOPE_OUTPUTS = {
  "documentation-only": "false",
  "cross-platform-os": '["macos-latest","windows-latest"]',
  "cross-platform-exclude":
    '[{"os":"macos-latest","leg":"install"},{"os":"macos-latest","leg":"install-optional"}]',
};

/** Plans a whole workflow, answering every runnable job with success. */
function planAll(workflow, environment = ENVIRONMENT) {
  const finished = new Map();
  const planned = new Set();
  const legs = [];
  for (;;) {
    const ready = readyJobs(workflow, finished, planned);
    if (ready.length === 0) return legs;
    for (const id of ready) {
      planned.add(id);
      const own = planJob(workflow, id, finished, environment);
      for (const leg of own) {
        if (leg.reason === undefined)
          Object.assign(leg, { result: "success", outputs: SCOPE_OUTPUTS });
      }
      finished.set(id, combineLegs(own));
      legs.push(...own);
    }
  }
}

function workflow(file) {
  return { file, definition: parse(FILES[file]) };
}

describe("which workflows a pull request starts", () => {
  it("takes every workflow with a matching pull_request trigger from the repository", () => {
    const names = triggeredWorkflows(FILES, CHANGE).map(({ file }) => file);
    expect(names).toContain("ci.yml");
    expect(names).toContain("workflow-hygiene.yml");
    expect(names).not.toContain("main-promotion.yml");
    expect(names).not.toContain("release.yml");
  });

  it("applies path, branch and type filters", () => {
    const on = (filter) => ({
      "w.yml": JSON.stringify({ on: { pull_request: filter }, jobs: {} }),
    });
    const runs = (filter, change = {}) =>
      triggeredWorkflows(on(filter), { ...CHANGE, ...change }).length === 1;
    expect(runs(null)).toBe(true);
    expect(runs({ paths: ["packages/**"] }, { paths: ["packages/a/b.ts"] })).toBe(true);
    expect(runs({ paths: ["packages/*"] }, { paths: ["packages/a/b.ts"] })).toBe(false);
    expect(runs({ paths: ["docs/**", "!docs/a.md"] }, { paths: ["docs/a.md"] })).toBe(false);
    expect(runs({ branches: ["main"] })).toBe(false);
    expect(runs({ types: ["closed"] })).toBe(false);
    expect(() => runs({ "paths-ignore": ["docs/**"] })).toThrow("paths-ignore");
    expect(runs({ paths: ["packages/**"] }, { paths: ["packages/ui/.stylelintrc.json"] })).toBe(
      true,
    );
    expect(runs({ paths: ["**/a.md"] }, { paths: ["a.md"] })).toBe(true);
    expect(runs({ paths: ["a.ts"] }, { paths: ["axts"] })).toBe(false);
    expect(() => runs({ paths: ["docs/?.md"] })).toThrow("docs/?.md");
  });

  it("reads the short trigger forms", () => {
    const only = (on) => triggeredWorkflows({ "w.yml": JSON.stringify({ on, jobs: {} }) }, CHANGE);
    expect(only("pull_request")).toHaveLength(1);
    expect(only(["push", "pull_request"])).toHaveLength(1);
    expect(only("push")).toHaveLength(0);
  });
});

describe("matrix expansion", () => {
  const scope = expressionScope({ needs: { a: { outputs: { list: "[1,2]" } } } });

  it("combines axes, honours exclude and extends or adds include entries", () => {
    const strategy = {
      matrix: {
        shard: "${{ fromJSON(needs.a.outputs.list) }}",
        os: ["x", "y"],
        exclude: [{ shard: 2, os: "y" }],
        include: [{ os: "x", extra: true }, { os: "z" }],
      },
    };
    expect(expandMatrix(strategy, scope)).toEqual([
      { shard: 1, os: "x", extra: true },
      { shard: 1, os: "y" },
      { shard: 2, os: "x", extra: true },
      { os: "z" },
    ]);
  });

  it("adds an include entry without an axis to every leg, as GitHub does", () => {
    const strategy = { matrix: { a: [1, 2], include: [{ extra: true }] } };
    expect(expandMatrix(strategy, scope)).toEqual([
      { a: 1, extra: true },
      { a: 2, extra: true },
    ]);
  });

  it("uses include alone as the list of legs and one empty leg without a matrix", () => {
    expect(expandMatrix({ matrix: { include: [{ a: 1 }, { a: 2 }] } }, scope)).toHaveLength(2);
    expect(expandMatrix(undefined, scope)).toEqual([null]);
  });
});

describe("the plan for ci.yml", () => {
  const legs = planAll(workflow("ci.yml"));
  const named = (name) => legs.find((leg) => leg.name === name);

  it("runs every Linux job in a container and every arm64 macOS job on the Mac", () => {
    for (const name of ["Core quality", "Coverage shard (packages 6/6)", "ui", "Secret scan"]) {
      expect(named(name)).toMatchObject({ lane: "linux" });
    }
    expect(named("Cross-platform smoke (macos-latest)")).toMatchObject({ lane: "macos" });
    expect(named("Portable secure-read smoke (macos-arm64)")).toMatchObject({ lane: "macos" });
  });

  it("names what it cannot answer, the final gate included", () => {
    expect(named("Cross-platform smoke (windows-latest)").reason).toBe("needs Windows");
    expect(named("Portable secure-read smoke (macos-x64)").reason).toBe("needs an Intel Mac");
    expect(named("Portable secure-read smoke (linux-x64)").reason).toBe("needs an x64 processor");
    expect(legs.find((leg) => leg.key === "ci.yml/ci").reason).toContain("not checked here");
  });

  it("leaves no job of the workflow without an answer", () => {
    const planned = new Set(legs.map(({ key }) => key.split("/")[1]));
    const absent = Object.keys(workflow("ci.yml").definition.jobs).filter((id) => !planned.has(id));
    // Their own `if` excludes these on a pull request that is measured in full.
    expect(absent).toEqual(["hotfix-lane", "reused-required-checks", "sbom-provenance"]);
  });

  it("lifts Docker's restrictions only for the jobs that prepare the sandbox", () => {
    const sandboxed = [...new Set(legs.filter(({ sandbox }) => sandbox).map(({ id }) => id))];
    const { jobs } = workflow("ci.yml").definition;
    const preparing = Object.keys(jobs).filter((id) =>
      jobs[id].steps?.some(({ uses }) => uses?.endsWith("/setup-sandbox-isolation")),
    );
    expect(sandboxed).toEqual(preparing.filter((id) => legs.some((leg) => leg.id === id)));
    expect(sandboxed).toContain("core-quality");
    expect(named("Secret scan").sandbox).toBe(false);
  });

  it("starts no container job from the prepared install unless the job installs itself", () => {
    expect(named("Core quality").prepared).toBe(true);
    expect(named("Secret scan").prepared).toBe(false);
  });
});

describe("the register of local answers", () => {
  it.each([...DECLARED_STEPS, ...STAND_INS])("$workflow $job still has the step $step", (entry) => {
    const { steps } = workflow(entry.workflow).definition.jobs[entry.job];
    expect(steps.map(({ id }) => id)).toContain(entry.step);
  });

  it.each(X64_ONLY_LEGS)("$workflow $job still has the leg $value", (entry) => {
    const { strategy } = workflow(entry.workflow).definition.jobs[entry.job];
    expect(strategy.matrix.include.map((leg) => leg[entry.key])).toContain(entry.value);
  });

  it("does not answer the check of a title and text that do not exist yet", () => {
    const leg = planAll(workflow("ci.yml")).find(({ id }) => id === "verified-tree");
    const step = leg.steps.find(({ run }) => run?.includes("check-review-bot-suppression"));
    expect(step.unavailable).toContain("title and text");
  });

  it("answers the editor evidence only in part where the processor changes the sizes", () => {
    const step = (containerArch) => {
      const host = { ...MAC, containerArch };
      const legs = planAll(workflow("ci.yml"), { ...ENVIRONMENT, host });
      const { steps } = legs.find(({ id }) => id === "build-scan-sbom-smoke");
      return steps.find(({ run }) => run?.trim() === "npm run check:editor-release-evidence");
    };
    expect(step("x64").unavailable).toBeUndefined();
    expect(step("arm64")).toMatchObject({
      unavailable: "it needs an x64 processor",
      standIn: { run: "node scripts/check-editor-evidence-origin.mjs" },
    });
  });

  it("knows every action of the Linux jobs or lists it as answered only by GitHub", () => {
    const onlyOnGitHub = new Set();
    for (const found of triggeredWorkflows(FILES, CHANGE)) {
      for (const leg of planAll(found).filter(({ lane }) => lane === "linux")) {
        for (const { uses } of leg.steps.filter((step) => step.uses !== undefined)) {
          try {
            localAction(uses);
          } catch {
            onlyOnGitHub.add(uses.split("@")[0]);
          }
        }
      }
    }
    expect([...onlyOnGitHub].toSorted()).toEqual([
      "actions/dependency-review-action",
      "github/codeql-action/analyze",
      "github/codeql-action/init",
      "google/osv-scanner-action/osv-scanner-action",
      "zizmorcore/zizmor-action",
    ]);
  });
});

describe("a repository action", () => {
  const planWith = (action, step = {}) => {
    const steps = [{ uses: "./.github/actions/x", ...step }];
    const definition = { jobs: { a: { "runs-on": "ubuntu-latest", steps } } };
    const environment = { ...ENVIRONMENT, readAction: () => JSON.stringify(action) };
    return planJob({ file: "w.yml", definition }, "a", new Map(), environment)[0].steps[0];
  };
  const runs = { using: "composite", steps: [{ run: "true" }] };

  it("gets the defaults of its inputs", () => {
    const inputs = { mode: { default: "fast" }, level: { default: 1 }, name: {} };
    expect(planWith({ inputs, runs }, { with: { level: 2 } }).with).toEqual({
      mode: "fast",
      level: 2,
      name: "",
    });
  });

  it("is not answered when it has outputs or its step sets variables", () => {
    expect(planWith({ outputs: { a: {} }, runs }).unavailable).toContain("outputs");
    expect(planWith({ runs }, { env: { A: "1" } }).unavailable).toContain("variables");
  });
});

describe("placement", () => {
  const job = (runsOn, steps = [], definition = {}) => ({
    workflow: "w",
    id: "j",
    runsOn,
    steps,
    definition,
  });

  it("refuses a macOS job that needs administrator rights, also inside an action", () => {
    expect(placement(job("macos-15", [{ run: "sudo -u x true" }]), null, MAC).reason).toContain(
      "administrator",
    );
    const nested = [{ steps: [{ run: "  sudo dscl ." }] }];
    expect(placement(job("macos-15", nested), null, MAC).reason).toContain("administrator");
    expect(placement(job("macos-15", [{ run: "npm test" }]), null, MAC)).toEqual({ lane: "macos" });
  });

  it("refuses runners, containers and hosts it cannot reproduce", () => {
    expect(placement(job(["self-hosted"]), null, MAC).reason).toContain("does not offer");
    expect(placement(job("gpu-large"), null, MAC).reason).toContain("gpu-large");
    for (const setting of ["container", "services", "defaults", "continue-on-error"]) {
      const { reason } = placement(job("ubuntu-latest", [], { [setting]: {} }), null, MAC);
      expect(reason).toContain(setting);
    }
    const linuxHost = { platform: "linux", arch: "x64", containerArch: "x64" };
    expect(placement(job("macos-15"), null, linuxHost).reason).toContain("Apple silicon");
  });
});

describe("jobs that depend on others", () => {
  const definition = {
    jobs: {
      first: { "runs-on": "ubuntu-latest", steps: [] },
      windows: { "runs-on": "windows-latest", steps: [] },
      second: { "runs-on": "ubuntu-latest", needs: "first", steps: [] },
      gate: { "runs-on": "ubuntu-latest", if: "always()", needs: ["windows"], steps: [] },
      reused: { uses: "./.github/workflows/x.yml" },
    },
  };
  const found = { file: "w.yml", definition };

  it("skips a job after a failed need, as GitHub does", () => {
    const finished = new Map([["first", { result: "failure", outputs: {}, unchecked: false }]]);
    expect(planJob(found, "second", finished, ENVIRONMENT)).toEqual([]);
  });

  it("lets a failure further up decide success() and failure(), as GitHub does", () => {
    const chain = {
      file: "w.yml",
      definition: {
        jobs: {
          first: { steps: [] },
          always: { needs: "first", steps: [] },
          plain: { "runs-on": "ubuntu-latest", needs: "always", steps: [] },
          alarm: { "runs-on": "ubuntu-latest", needs: "always", if: "failure()", steps: [] },
        },
      },
    };
    const finished = new Map([
      ["first", { result: "failure", outputs: {}, unchecked: false }],
      ["always", { result: "success", outputs: {}, unchecked: false }],
    ]);
    expect(planJob(chain, "plain", finished, ENVIRONMENT)).toEqual([]);
    expect(planJob(chain, "alarm", finished, ENVIRONMENT)).toHaveLength(1);
  });

  it.each(["failure()", "needs.windows.outputs.x == 'y'"])(
    "keeps a job in the report whose condition %s reads an unchecked job",
    (condition) => {
      const jobs = { ...definition.jobs, reader: { needs: "windows", if: condition, steps: [] } };
      const workflowFile = { file: "w.yml", definition: { jobs } };
      const finished = new Map([
        ["windows", combineLegs(planJob(found, "windows", new Map(), ENVIRONMENT))],
      ]);
      const [leg] = planJob(workflowFile, "reader", finished, ENVIRONMENT);
      expect(leg.reason).toContain("waits for windows");
    },
  );

  it.each([
    [{ if: "needs.probe.outputs.relevant == 'true'" }, true],
    [{ if: "needs['probe'].outputs.relevant == 'true'" }, true],
    [{ if: "contains(needs.*.outputs.relevant, 'true')" }, true],
    [{ if: "always()", env: { ALL: "${{ toJSON(needs) }}" } }, true],
    [{ strategy: { matrix: { a: "${{ fromJSON(needs.probe.outputs.relevant) }}" } } }, true],
    [{ if: "needs.probe.outputs.known == 'yes'" }, false],
    [{ if: "needs.probe.result == 'success'" }, false],
  ])("keeps %j in the report when it reads an unanswered output: %s", (settings, held) => {
    const reader = { "runs-on": "ubuntu-latest", needs: "probe", steps: [], ...settings };
    const file = { file: "w.yml", definition: { jobs: { probe: { steps: [] }, reader } } };
    const probe = combineLegs([
      { result: "success", outputs: { known: "yes", relevant: "" }, openOutputs: ["relevant"] },
    ]);
    const [leg] = planJob(file, "reader", new Map([["probe", probe]]), ENVIRONMENT);
    expect(leg.reason).toBe(held ? "reads what probe could not answer here" : undefined);
  });

  it("does not run a workflow whose defaults change its steps", () => {
    const changed = { file: "w.yml", definition: { ...definition, defaults: { run: {} } } };
    expect(planJob(changed, "first", new Map(), ENVIRONMENT)[0].reason).toContain("defaults");
  });

  it("does not judge a gate over jobs that were not checked, nor a called workflow", () => {
    const finished = new Map([
      ["windows", combineLegs(planJob(found, "windows", new Map(), ENVIRONMENT))],
    ]);
    expect(planJob(found, "gate", finished, ENVIRONMENT)[0].reason).toContain("waits for windows");
    expect(planJob(found, "reused", finished, ENVIRONMENT)[0].reason).toContain("another workflow");
  });

  it("reports a job as failed when one of its legs failed", () => {
    const legs = [{ result: "success", outputs: { a: "1" } }, { result: "failure" }];
    expect(combineLegs(legs)).toMatchObject({
      result: "failure",
      outputs: { a: "1" },
      unchecked: false,
    });
    expect(combineLegs([]).result).toBe("skipped");
  });
});
