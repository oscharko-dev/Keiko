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
import { checkProperty } from "../../tests/support/property-testing.ts";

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
function planAll(workflow, environment = ENVIRONMENT, outputs = SCOPE_OUTPUTS) {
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
        if (leg.reason === undefined) Object.assign(leg, { result: "success", outputs });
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

  it("reads one name where a list is usual", () => {
    const on = { pull_request: { branches: "dev", paths: "docs/**", types: "synchronize" } };
    const run = (change) =>
      triggeredWorkflows({ "w.yml": JSON.stringify({ on, jobs: {} }) }, { ...CHANGE, ...change });
    expect(run({ paths: ["docs/a.md"] })).toHaveLength(1);
    expect(run({ paths: ["a.md"] })).toHaveLength(0);
    expect(run({ paths: ["docs/a.md"], baseRef: "main" })).toHaveLength(0);
    // Part of the configured text, but another type.
    expect(run({ paths: ["docs/a.md"], action: "synchro" })).toHaveLength(0);
  });

  it("decides path filters as a segment-by-segment reading does", async () => {
    const segments = ["a", "b", ".c", "d.ts"];
    const path = (random) =>
      Array.from({ length: random.integer(1, 4) }, () => random.pick(segments)).join("/");
    /** The same rule written without a regular expression. */
    const reads = ([part, ...rest], [segment, ...left]) => {
      if (part === undefined) return segment === undefined;
      if (part === "**")
        return rest.length === 0
          ? segment !== undefined
          : reads(
              rest,
              [segment, ...left].filter((one) => one !== undefined),
            ) ||
              (segment !== undefined && reads([part, ...rest], left));
      return segment !== undefined && (part === "*" || part === segment) && reads(rest, left);
    };
    await checkProperty({
      name: "path filter",
      runs: 500,
      generate: (random) => ({
        path: path(random),
        pattern: Array.from({ length: random.integer(1, 4) }, () =>
          random.pick([...segments, "*", "**"]),
        ).join("/"),
      }),
      property: ({ path: file, pattern }) => {
        const on = { pull_request: { paths: [pattern] } };
        const files = { "w.yml": JSON.stringify({ on, jobs: {} }) };
        const started = triggeredWorkflows(files, { ...CHANGE, paths: [file] }).length === 1;
        expect(started).toBe(reads(pattern.split("/"), file.split("/")));
      },
    });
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

  it("uses the Linux summary on a hosted dev PR and an actual Mac on a local run", () => {
    const contexts = { ...ENVIRONMENT.contexts, github: { ...GITHUB, run_id: "5028" } };
    const hosted = planAll(workflow("ci.yml"), { ...ENVIRONMENT, contexts });
    for (const job of [
      "Cross-platform smoke (macos-latest)",
      "Portable secure-read smoke (macos-arm64)",
    ]) {
      expect(hosted.find((leg) => leg.name === job)).toMatchObject({ lane: "linux" });
      expect(named(job)).toMatchObject({ lane: "macos" });
    }
  });

  it("names what it cannot answer, the final gate included", () => {
    expect(named("Cross-platform smoke (windows-latest)").reason).toBe("needs Windows");
    expect(named("Portable secure-read smoke (macos-x64)")).toBeUndefined();
    expect(named("Portable secure-read smoke (linux-x64)").reason).toBe("needs an x64 processor");
    expect(legs.find((leg) => leg.key === "ci.yml/ci").reason).toContain("not checked here");
  });

  it("leaves no job of the workflow without an answer", () => {
    const planned = new Set(legs.map(({ key }) => key.split("/")[1]));
    const absent = Object.keys(workflow("ci.yml").definition.jobs).filter((id) => !planned.has(id));
    // Their own `if` excludes these on a pull request that is measured in full.
    expect(absent).toEqual([
      "measurement-records",
      "mac-coverage",
      "hotfix-lane",
      "plan-checks",
      "sbom-provenance",
    ]);
    expect(workflow("ci.yml").definition.jobs["plan-checks"].if).toContain(
      "needs.change-scope.outputs.ci-plan != ''",
    );
  });

  it("plans the reader and mandatory controls alone for measurement records", () => {
    const records = planAll(workflow("ci.yml"), ENVIRONMENT, {
      ...SCOPE_OUTPUTS,
      "measurements-only": "true",
    });
    expect(records.map((leg) => leg.id).sort()).toEqual([
      "change-scope",
      "ci",
      "measurement-records",
      "protected-branch-gate",
      "secret-scan",
      "verified-tree",
    ]);
    expect(records.find((leg) => leg.id === "measurement-records")).toMatchObject({
      lane: "linux",
    });
  });

  it("lifts Docker's restrictions only for the jobs that prepare the sandbox", () => {
    const sandboxed = [...new Set(legs.filter(({ sandbox }) => sandbox).map(({ id }) => id))];
    const { jobs } = workflow("ci.yml").definition;
    const preparing = Object.keys(jobs).filter((id) =>
      jobs[id].steps?.some(({ uses }) => uses?.endsWith("/setup-sandbox-isolation")),
    );
    const planned = preparing.filter((id) => legs.some((leg) => leg.id === id));
    expect(sandboxed.toSorted()).toEqual(planned.toSorted());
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

  it("answers every question ci.yml puts to the verifier of dev, so no local leg waits", () => {
    const asking = Object.entries(workflow("ci.yml").definition.jobs).filter(([, job]) =>
      job.steps?.some(({ id, run }) => id === "decide" && run?.includes("verify-mac-proof.mjs")),
    );
    expect(asking.map(([id]) => id).sort()).toEqual(["mac-proof", "mac-smoke-proof"]);
    for (const [id] of asking) {
      expect(DECLARED_STEPS.find(({ job }) => job === id)?.outputs).toEqual({
        covered: "[]",
        open: "[]",
      });
    }
  });

  it.each(X64_ONLY_LEGS)("$workflow $job still has the leg $value", (entry) => {
    const { strategy } = workflow(entry.workflow).definition.jobs[entry.job];
    const scope = expressionScope({
      ...ENVIRONMENT.contexts,
      needs: { "verified-tree": { outputs: {} } },
    });
    expect(expandMatrix(strategy, scope).map((leg) => leg[entry.key])).toContain(entry.value);
  });

  it("does not answer the check of a title and text that do not exist yet", () => {
    const steps = planAll(workflow("workflow-hygiene.yml")).flatMap((leg) => leg.steps ?? []);
    const step = steps.find(({ run }) => run?.includes("check-review-bot-suppression"));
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
      unavailable: "an x64 processor",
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

describe("a planned job", () => {
  const plan = (job, environment = ENVIRONMENT, finished = new Map(), jobs = {}, top = {}) => {
    const definition = {
      ...top,
      jobs: { ...jobs, a: { "runs-on": "ubuntu-latest", steps: [], ...job } },
    };
    return planJob({ file: "w.yml", definition }, "a", finished, environment);
  };
  const strategy = { matrix: { os: ["x", "y"], n: [1] } };

  it("carries the matrix values in its name unless the name uses the matrix", () => {
    const names = (job) => plan({ strategy, ...job }).map(({ name }) => name);
    expect(names({})).toEqual(["a (x, 1)", "a (y, 1)"]);
    expect(names({ name: "Suite" })).toEqual(["Suite (x, 1)", "Suite (y, 1)"]);
    expect(names({ name: "On ${{ matrix.os }}" })).toEqual(["On x", "On y"]);
    expect(names({ name: "${{ format('{0}!', matrix.os) }}" })).toEqual(["x!", "y!"]);
    expect(names({ name: "matrix" })).toEqual(["matrix (x, 1)", "matrix (y, 1)"]);
    expect(plan({ name: "Suite" })[0].name).toBe("Suite");
  });

  it("lets the job's variables win over the workflow's", () => {
    const [job] = plan({ env: { B: "job" } }, ENVIRONMENT, new Map(), {}, { env: { A: 1, B: 2 } });
    expect(job.env).toEqual({ A: 1, B: "job" });
  });

  it("does not answer when its matrix or name needs the workflow token", () => {
    const github = { ...GITHUB, token: "hidden" };
    const environment = { ...ENVIRONMENT, contexts: { ...ENVIRONMENT.contexts, github } };
    const [job] = plan({ name: "x ${{ github.token }}" }, environment);
    expect(job).toMatchObject({ name: "a" });
    expect(job.reason).toContain("workflow token");
    expect(job.result).toBeUndefined();
  });

  it("does not answer a condition outside the grammar it knows", () => {
    const [job] = plan({ if: "contains(needs.*.result, 'failure')" });
    expect(job.reason).toContain("Unsupported expression");
    expect(job.result).toBeUndefined();
  });

  it("does not answer a step with a setting it does not know", () => {
    const [job] = plan({ steps: [{ run: "true", "a-future-one": 1 }, { run: "true" }] });
    expect(job.steps[0].unavailable).toContain("a-future-one");
    expect(job.steps[1].unavailable).toBeUndefined();
  });

  it("fails alone when a failed job left its matrix empty", () => {
    const finished = new Map([["scope", combineLegs([{ result: "failure", outputs: {} }])]]);
    const job = {
      needs: "scope",
      if: "!cancelled()",
      strategy: { matrix: { os: "${{ fromJSON(needs.scope.outputs.list) }}" } },
    };
    const [leg] = plan(job, ENVIRONMENT, finished, { scope: { steps: [] } });
    expect(leg).toMatchObject({ key: "w.yml/a", result: "failure", steps: [] });
    expect(leg.crashed).toContain("JSON");
  });

  it("does not read a published action as one of this repository", () => {
    const step = { uses: "./.github/actions/x" };
    const docker = JSON.stringify({ runs: { using: "node24", main: "a.js" } });
    const [job] = plan({ steps: [step] }, { ...ENVIRONMENT, readAction: () => docker });
    expect(job.steps[0]).toMatchObject({ uses: "./.github/actions/x" });
    expect(job.steps[0].steps).toBeUndefined();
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

  it.each(["macos-latest", "macos-15", "macos-26"])("runs %s on the Mac", (runner) => {
    expect(placement(job(runner), null, MAC)).toEqual({ lane: "macos" });
  });

  it.each(["macos-15-intel", "macos-26-intel", "macos-26-large"])(
    "needs an Intel Mac: %s",
    (label) => {
      expect(placement(job(label), null, MAC).reason).toBe("needs an Intel Mac");
    },
  );

  it("does not call an xlarge runner, which is Apple silicon, an Intel Mac", () => {
    expect(placement(job("macos-26-xlarge"), null, MAC).reason).toBe(
      "needs the runner macos-26-xlarge",
    );
  });

  it("refuses runners, containers and hosts it cannot reproduce", () => {
    expect(placement(job(["self-hosted"]), null, MAC).reason).toContain("does not offer");
    expect(placement(job("gpu-large"), null, MAC).reason).toContain("gpu-large");
    const unknown = ["container", "services", "defaults", "continue-on-error", "a-future-one"];
    for (const setting of unknown) {
      const { reason } = placement(job("ubuntu-latest", [], { [setting]: {} }), null, MAC);
      expect(reason).toContain(setting);
    }
    const linuxHost = { platform: "linux", arch: "x64", containerArch: "x64" };
    expect(placement(job("macos-15"), null, linuxHost).reason).toContain("Apple silicon");
    const intel = { ...MAC, arch: "x64" };
    expect(placement(job("macos-15"), null, intel).reason).toContain("Apple silicon");
    // On an Apple silicon Mac too: the reason is the option, not the machine.
    const without = { ...MAC, platform: "containers" };
    expect(placement(job("macos-15"), null, without).reason).toBe("left out by --containers-only");
  });

  it("runs the x64 leg only where containers are x64", () => {
    const [{ workflow: file, job: id, key, value }] = X64_ONLY_LEGS;
    const found = { ...job("ubuntu-latest"), workflow: file, id };
    expect(placement(found, { [key]: value }, MAC).reason).toBe("needs an x64 processor");
    expect(placement(found, { [key]: value }, { ...MAC, containerArch: "x64" })).toEqual({
      lane: "linux",
    });
  });

  it.each(["out=$(sudo id)", "true;sudo id", "sudo"])(
    "sees that %s needs an administrator",
    (run) => {
      expect(placement(job("macos-15", [{ run }]), null, MAC).reason).toContain("administrator");
    },
  );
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

  it("skips a job behind one skipped further up, unless its condition says otherwise", () => {
    const jobs = {
      first: { if: "false", steps: [] },
      second: { needs: "first", if: "!cancelled()", steps: [] },
      plain: { "runs-on": "ubuntu-latest", needs: "second", steps: [] },
      open: { "runs-on": "ubuntu-latest", needs: "second", if: "!cancelled()", steps: [] },
    };
    const chain = { file: "w.yml", definition: { jobs } };
    const finished = new Map([
      ["first", combineLegs([])],
      ["second", combineLegs([{ result: "success", outputs: {} }])],
    ]);
    expect(planJob(chain, "plain", finished, ENVIRONMENT)).toEqual([]);
    expect(planJob(chain, "open", finished, ENVIRONMENT)).toHaveLength(1);
  });

  it.each(["failure()", "Failure()", "!success()", "needs.windows.outputs.x == 'y'"])(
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
    [{ if: "true &&\nneeds.probe.outputs.relevant == 'true'" }, true],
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
    const later = [
      { result: "success", outputs: { a: "1", b: "" } },
      { result: "success", outputs: { a: "", b: "2" } },
    ];
    expect(combineLegs(later).outputs).toEqual({ a: "1", b: "2" });
    expect(combineLegs([{ result: "success", outputs: { a: "" } }]).outputs).toEqual({ a: "" });
  });
});
