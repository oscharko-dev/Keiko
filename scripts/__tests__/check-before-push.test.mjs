import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LEFT_OUT,
  OTHER_STEPS,
  otherSteps,
  otherStepReasons,
  gitIn as checkGit,
  main as beforePush,
  scanGroup,
  plan,
  PREPARATION,
  runsAlone,
  serviceCommands,
  workflowCommands,
  suitesOf,
} from "../check-before-push.mjs";
import { gitIn } from "../lib/ci-local/candidate.mjs";
import { rebuildsPackages } from "../lib/package-rebuilds.mjs";
import { judgeReview } from "../lib/review-record/check.mjs";
import {
  dataFlowUnchecked,
  lintHeadroomGate,
  shellRuleGate,
  designReferenceGate,
  sonarGate,
} from "../lib/push-gates.mjs";
import { coverageGate, dropCoverageReports } from "../lib/push-coverage.mjs";
import { secretScan } from "../lib/secret-scan.mjs";
import { workflowScan } from "../lib/workflow-scan.mjs";
import { checkProperty } from "../../tests/support/property-testing.ts";

// Every script the quick check starts, and when it ended.
const spawned = vi.hoisted(() => []);
vi.mock("node:child_process", async (load) => {
  const real = await load();
  const spawn = (file, args, options) => {
    const child = real.spawn(file, args, options);
    spawned.push(`start ${String(args.at(-1))}`);
    child.on("close", () => spawned.push(`end ${String(args.at(-1))}`));
    return child;
  };
  return { ...real, spawn };
});

// review-record.test.mjs covers the check itself; these fixtures carry no review.
vi.mock("../lib/review-record/check.mjs", async (load) => ({
  ...(await load()),
  judgeReview: vi.fn(() => ({ code: 0, output: "", ms: 0 })),
}));

// A test may claim to be on Windows; npm is still started as this machine starts it.
vi.mock("../lib/host-npm-invocation.mjs", async (load) => {
  const real = await load();
  const platform = process.platform;
  return {
    hostNpmInvocation: (executable, options) =>
      real.hostNpmInvocation(executable, { ...options, platform }),
  };
});

// The scan downloads its scanner; secret-scan.test.mjs covers it. Without a job there is none.
vi.mock("../lib/secret-scan.mjs", () => ({ secretScan: vi.fn(() => undefined) }));
// The same for the workflow scan, which workflow-scan.test.mjs covers.
vi.mock("../lib/workflow-scan.mjs", () => ({ workflowScan: vi.fn(() => undefined) }));

// push-gates.test.mjs covers what they judge. Nothing to judge by default.
vi.mock("../lib/push-coverage.mjs", () => ({
  COVERAGE_GATE: "coverage on new code (npm run check:coverage:new-code)",
  coverageGate: vi.fn(() => undefined),
  coverageNotMeasured: vi.fn(() => undefined),
  dropCoverageReports: vi.fn(),
  scriptCoverageRuns: vi.fn(() => []),
}));
vi.mock("../lib/push-gates.mjs", () => ({
  LINT_BUDGET_PERCENT: 95,
  sonarGate: vi.fn(() => undefined),
  lintHeadroomGate: vi.fn(() => undefined),
  shellRuleGate: vi.fn(() => undefined),
  designReferenceGate: vi.fn(() => undefined),
  dataFlowUnchecked: vi.fn(() => undefined),
}));

// These synthetic workflows have no hygiene or CodeQL jobs. push-analysis.test.mjs exercises both.
function main(args, cwd, options) {
  return beforePush(args, cwd, { analyze: () => ({}), ...options });
}

const WORKFLOWS = resolve(import.meta.dirname, "..", "..", ".github", "workflows");
const REPOSITORY = resolve(WORKFLOWS, "..", "..");
const FILES = readdirSync(WORKFLOWS).map((name) => readFileSync(join(WORKFLOWS, name), "utf8"));

function workflow(run, { on = { pull_request: {} }, runsOn = "ubuntu-latest" } = {}) {
  return JSON.stringify({ on, jobs: { a: { "runs-on": runsOn, steps: [{ run }] } } });
}

describe("the commands read from the workflows", () => {
  it("finds a check inside a longer script, once", () => {
    const script = 'if npm run check:a -- --base "$BASE"; then\n  npm run check:b\nfi';
    expect(workflowCommands([workflow(script), workflow("npm run check:b")])).toEqual([
      "npm run check:a -- --base $BASE",
      "npm run check:b",
    ]);
  });

  it("reads continued lines whole and comments not at all", () => {
    const script = "# npm run check:old\nnpm run check:a -- \\\n  --strict # why";
    expect(workflowCommands([workflow(script)])).toEqual(["npm run check:a -- --strict"]);
  });

  it("loses no command behind a quoted # or a redirection", () => {
    const script = "echo \"PR #1\"; npm run check:a 2>&1 | tee log\necho 'no #2'; npm run check:b";
    const files =
      "npm run check:c 2>/dev/null\nnpm run check:d -- --x > out.txt && npm run check:e";
    expect(workflowCommands([workflow(`${script}\n${files}`)])).toEqual([
      "npm run check:a",
      "npm run check:b",
      "npm run check:c",
      "npm run check:d -- --x",
      "npm run check:e",
    ]);
  });

  it("reads commands, not messages that name one", () => {
    const script = [
      'echo "run npm run check:x"',
      "echo use npm run check:y",
      'A=1 B="$(mktemp -d)" npm run check:a',
      'found="$(node scripts/check-b.mjs --list)"',
      "if ! npm run check:c; then exit 1; fi",
      "(cd x && npm run check:d)",
      "test -f a || npm run check:e",
      "node -p 'require(\"./package.json\").version; npm run check:z'",
      "echo 'ready $(npm run check:z) now'",
      "for x in 1; do npm run check:f; done",
      "if a; then npm run check:g; elif b; then c; else npm run check:h; fi",
      "timeout 60 npm run check:i",
      "env A=1 npm run check:j",
      "{ npm run check:k; }",
      "found=`node scripts/check-l.mjs`",
    ].join("\n");
    const checks = workflowCommands([workflow(script)]).filter((name) => name.includes("check"));
    expect(checks).toEqual([
      "npm run check:a",
      "node scripts/check-b.mjs --list",
      "npm run check:c",
      "npm run check:d",
      "npm run check:e",
      "npm run check:f",
      "npm run check:g",
      "npm run check:h",
      "npm run check:i",
      "npm run check:j",
      "npm run check:k",
      "node scripts/check-l.mjs",
    ]);
  });

  it("finds each command between random other parts of a script", async () => {
    const around = ["echo done", "x=1", 'echo "npm run check:no"', "# npm run check:no", "cd ."];
    const ways = [
      (command) => command,
      (command) => `if ${command}; then true; fi`,
      (command) => `A=b ${command} 2>&1 | tee log`,
      (command) => `true && ${command}`,
      (command) => `out="$(${command})"`,
    ];
    await checkProperty({
      name: "commands of a script",
      generate: (random) =>
        Array.from({ length: random.integer(1, 5) }, (_, index) => ({
          before: random.pick(around),
          command: `npm run check:c${String(index)} -- --n ${String(random.integer(0, 9))}`,
          way: random.integer(0, ways.length - 1),
        })),
      property: (parts) => {
        const rows = parts.flatMap(({ before, command, way }) => [before, ways[way](command)]);
        expect(workflowCommands([workflow(rows.join("\n"))])).toEqual(
          parts.map(({ command }) => command),
        );
      },
    });
  });

  it("reads only Linux jobs of pull-request workflows, in every trigger form", () => {
    const run = "npm run check:a";
    expect(workflowCommands([workflow(run, { on: { schedule: [] } })])).toEqual([]);
    expect(workflowCommands([workflow(run, { runsOn: "windows-2025" })])).toEqual([]);
    expect(workflowCommands([workflow(run, { on: ["pull_request"] })])).toEqual([run]);
    const matrix = JSON.parse(workflow(run, { runsOn: "${{ matrix.runner }}" }));
    expect(workflowCommands([JSON.stringify(matrix)])).toEqual([]);
    matrix.jobs.a.strategy = { matrix: { include: [{ runner: "ubuntu-latest" }] } };
    expect(workflowCommands([JSON.stringify(matrix)])).toEqual([run]);
  });

  it.each([
    "npm run -s check:a",
    "npm --workspace @x/y run typecheck",
    "node --disable-warning=A scripts/check-a.mjs",
    "node scripts/run-npm-audit-with-retry.mjs --omit=dev",
    "node dist/cli/index.js evaluate --suite all",
  ])("runs %s", (command) => {
    expect(plan(workflowCommands([workflow(command)])).run).toEqual([command]);
  });

  it("leaves the Windows compiler check to Windows", () => {
    const command = "npm run check:native:windows";
    const commands = workflowCommands([workflow(command)]);
    expect(plan(commands, "x64", [], "linux")).toEqual({
      run: [],
      leftOut: [{ command, reason: "it needs Windows" }],
      based: [],
    });
    expect(plan(commands, "x64", [], "win32").run).toEqual([command]);
  });

  it("covers the evidence only a fresh UI build can judge, after that build", () => {
    const { run } = plan(workflowCommands(FILES), "x64");
    expect(run).toContain("npm run check:editor-release-evidence");
    expect(run).toContain("npm run check:update-ui-evidence");
    const elsewhere = plan(workflowCommands(FILES), "arm64");
    expect(elsewhere.run).toContain("node scripts/check-editor-evidence-origin.mjs");
    expect(elsewhere.leftOut).toContainEqual({
      command: "npm run check:editor-release-evidence",
      reason: "it needs an x64 processor",
      partly: true,
    });
    expect(PREPARATION.indexOf("npm run build:ui")).toBeGreaterThan(0);
  });

  it("runs the quality checks, and leaves out only those that measure time", () => {
    const { run, leftOut } = plan(workflowCommands(FILES), "x64");
    for (const name of [
      "retrieval-quality",
      "grounded-retrieval-quality",
      "grounded-faithfulness",
      "grounded-entailment",
      "context-quality",
      "knowledge-m2-closeout",
    ]) {
      expect(run).toContain(`npm run check:${name}`);
    }
    const timed = leftOut.filter(({ reason }) => reason === "it measures time on this machine");
    expect(timed.map(({ command }) => command).sort()).toEqual([
      "npm run check:grounded-retrieval-latency",
      "npm run check:retrieval-latency",
      "npm run check:retrieval-scale",
    ]);
    // Its own limits are milliseconds: nothing may run beside it.
    expect(runsAlone("npm run check:context-quality", REPOSITORY)).toBe(true);
    expect(runsAlone("npm run check:adr-index", REPOSITORY)).toBe(false);
  });

  it("finds every check that builds the packages again, however deep the build is hidden", () => {
    const { run } = plan(workflowCommands(FILES), "x64");
    const rebuilding = run.filter((command) => rebuildsPackages(command, REPOSITORY));
    for (const command of [
      "npm run typecheck",
      "npm --workspace @oscharko-dev/keiko-editor run typecheck",
      "npm run check:activity-log",
    ]) {
      expect(rebuilding).toContain(command);
    }
    expect(rebuilding.length).toBeLessThan(6);
  });

  it("leaves out only a check that no step runs without a token", () => {
    const GH_TOKEN = "${{ github.token }}";
    const steps = [
      { run: "npm run check:a", env: { GH_TOKEN } },
      { run: "npm run check:b", env: { GH_TOKEN } },
      { run: "npm run check:b", env: { NAME: "x" } },
    ];
    const job = (more) => ({ "runs-on": "ubuntu-latest", ...more });
    const jobs = {
      a: job({ steps }),
      b: job({ env: { GH_TOKEN }, steps: [{ run: "npm run check:c" }] }),
    };
    const files = [JSON.stringify({ on: { pull_request: {} }, jobs })];
    const env = { KEY: "${{ secrets.KEY }}" };
    const only = { a: job({ steps: [{ run: "npm run check:d" }] }) };
    files.push(JSON.stringify({ on: { pull_request: {} }, env, jobs: only }));
    const online = serviceCommands(files);
    expect(online).toEqual(["npm run check:a", "npm run check:c", "npm run check:d"]);
    const { run, leftOut } = plan(workflowCommands(files), "x64", online);
    expect(run).toEqual(["npm run check:b"]);
    expect(new Set(leftOut.map(({ reason }) => reason))).toEqual(
      new Set(["it asks GitHub about the pull request"]),
    );
  });

  it("runs the checks that otherwise first fail on the release pull request", () => {
    const { run } = plan(workflowCommands(FILES), "x64");
    expect(run).toContain("node scripts/check-release-pr-evidence.mjs");
    const derived = join(REPOSITORY, "scripts", "generate-support-registry-history.mjs");
    expect(existsSync(derived)).toBe(true);
  });

  it("names every command it does not run, and holds no unused exception", () => {
    const commands = workflowCommands(FILES);
    for (const command of ["npm ci --ignore-scripts", "npm run lint", "npm run smoke:install"]) {
      expect(commands).toContain(command);
    }
    const { run, leftOut, based } = plan(commands, "x64");
    const named = [...run, ...based, ...leftOut.map(({ command }) => command), ...PREPARATION];
    expect(commands.filter((command) => !named.includes(command))).toEqual([]);
    const used = new Set(leftOut.map(({ reason }) => reason));
    expect(LEFT_OUT.filter(({ reason }) => !used.has(reason))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("npm run check:before-push", () => {
  let root;
  let printed;
  let git;

  /** A checkout whose npm scripts are small programs; `scripts` replaces some of them. */
  function checkout(scripts = {}) {
    const pass = 'node -e ""';
    const names = ["provision:usearch", "build", "prepare:bin", "build:ui", "verify:generated"];
    names.push("check:a");
    const all = { ...Object.fromEntries(names.map((name) => [name, pass])), ...scripts };
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    const run = 'npm run check:a -- "$QUALITY_BASE_SHA" "${QUALITY_BASE_SHA}"\nnpm run lint';
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(run));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: all }));
    writeFileSync(join(root, "generated.txt"), "old\n");
    git = gitIn(root);
    git("init", "--quiet", "--initial-branch=dev");
    // A machine that signs every commit or tag must not fail a fixture that has no signing key.
    git("config", "commit.gpgsign", "false");
    git("config", "tag.gpgsign", "false");
    git("config", "tag.forceSignAnnotated", "false");
    // The identity of this fixture's commits; the committer check compares with it.
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "check-before-push-")));
    printed = "";
    vi.spyOn(console, "log").mockImplementation((line) => {
      printed += `${line}\n`;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("passes, hands over the base and says how much it did not run", async () => {
    checkout({ "check:a": 'node -e "process.exit(process.argv[1].length === 40 ? 0 : 1)"' });
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("✔ npm run check:a");
    expect(printed).toContain("NOT RUN here:");
    expect(printed).toContain("1 other commands of the Linux jobs");
    // Neither is a workflow command, so no list of those would name it.
    expect(printed).toContain("the browser journeys, keiko-ui's lint and the lint parts");
  }, 30_000);

  it("lists each other step once, with its reason or as unlisted, and says so under NOT RUN", async () => {
    checkout();
    const step = { name: "Scan", run: "scanner ." };
    const listed = {
      "runs-on": "ubuntu-latest",
      steps: [{ name: "Download Sonar Scanner CLI", run: "true" }],
    };
    const jobs = {
      b: { "runs-on": "ubuntu-latest", steps: [step, step] },
      "coverage-sonar": listed,
    };
    const added = JSON.stringify({ on: { pull_request: {} }, jobs });
    writeFileSync(join(root, ".github", "workflows", "more.yml"), added);
    git("add", ".");
    commitSigned();
    await main(["--list"], root);
    expect(printed.match(/^step {6}b\/Scan: not listed in scripts/gmu)).toHaveLength(1);
    expect(printed).toMatch(
      /^step {6}coverage-sonar\/Download Sonar Scanner CLI: prepares the runner or fetches its tools; it judges nothing$/mu,
    );
    printed = "";
    await main([], root);
    expect(printed).toContain(
      "the run steps in which no npm or node command was found, except the secret scan",
    );
  }, 30_000);

  it("is red without a review record, and only hints for a contributor", async () => {
    checkout();
    const dev = git("rev-parse", "HEAD");
    writeFileSync(join(root, "generated.txt"), "new\n");
    git("add", ".");
    commitSigned();
    const missing = "  there is no review record";
    judgeReview.mockReturnValueOnce({ code: 1, output: missing, ms: 0 });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("✘ the record of the local review");
    expect(printed).toContain(missing);
    expect(printed).toContain("not that it was good");
    expect(judgeReview).toHaveBeenLastCalledWith({ cwd: root, base: dev });

    judgeReview.mockReturnValueOnce({ code: 0, hint: "Hint: no record", output: "", ms: 0 });
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("Hint: no record");
  }, 30_000);

  it("is red for a value it does not know and for a check that was killed", async () => {
    checkout({ "check:a": 'node -e ""', "check:b": 'node -e ""' });
    const run = 'npm run check:a -- --base="${OTHER}"\nnpm run check:b -- "two words"';
    const kill = "node scripts/check-killed.mjs";
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(`${run}\n${kill}`));
    mkdirSync(join(root, "scripts"));
    const script = 'process.kill(process.pid, "SIGKILL");\n';
    writeFileSync(join(root, "scripts", "check-killed.mjs"), script);
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(1);
    expect(printed.match(/It reads a value unknown here/gu)).toHaveLength(2);
    expect(printed).toContain(`✘ ${kill}`);
  }, 30_000);

  it("keeps the evaluation's evidence out of the checkout and removes it", async () => {
    const seen = join(root, "seen");
    const write = `require('node:fs').writeFileSync('${seen}', process.env.KEIKO_EVIDENCE_DIR)`;
    checkout({ "check:a": `node -e "${write}"` });
    writeFileSync(join(root, ".gitignore"), "seen\n");
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(0);
    const folder = readFileSync(seen, "utf8");
    expect(folder.startsWith(root)).toBe(false);
    expect(existsSync(folder)).toBe(false);
  }, 30_000);

  it("removes its evidence folder on Ctrl-C as well", async () => {
    const seen = join(root, "seen");
    const note = `require('node:fs').writeFileSync('${seen}', process.env.KEIKO_EVIDENCE_DIR)`;
    checkout({ build: `node -e "${note}; setTimeout(() => {}, 20000)"` });
    const script = join(REPOSITORY, "scripts", "check-before-push.mjs");
    const command = `import { main } from ${JSON.stringify(script)};
      process.exitCode = await main([], process.cwd(), { analyze: () => ({}) });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", command], {
      cwd: root,
      detached: true,
    });
    const ended = once(child, "exit");
    await vi.waitUntil(() => existsSync(seen) && readFileSync(seen, "utf8") !== "", {
      timeout: 15_000,
    });
    const folder = readFileSync(seen, "utf8");
    expect(existsSync(folder)).toBe(true);
    // As a terminal does it: to the command and everything it started.
    process.kill(-child.pid, "SIGINT");
    await ended;
    expect(existsSync(folder)).toBe(false);
  }, 30_000);

  it("prepares in order, one command at a time", async () => {
    const step = (name) =>
      `node -e "const f = require('node:fs'); f.appendFileSync('order', '<${name}'); setTimeout(() => f.appendFileSync('order', '>'), 50)"`;
    checkout(
      Object.fromEntries(["build", "prepare:bin", "build:ui"].map((name) => [name, step(name)])),
    );
    writeFileSync(join(root, ".gitignore"), "order\n");
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(0);
    expect(readFileSync(join(root, "order"), "utf8")).toBe("<build><prepare:bin><build:ui>");
  }, 30_000);

  it("says which check it could only answer in part", async () => {
    checkout({ "check:editor-release-evidence": 'node -e ""' });
    const run = "npm run check:editor-release-evidence";
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(run));
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "check-editor-evidence-origin.mjs"), "");
    git("add", ".");
    commitSigned();
    vi.spyOn(process, "arch", "get").mockReturnValue("arm64");
    expect(await main([], root)).toBe(3);
    expect(printed).toContain(`INCOMPLETE, so not green. Could not be checked here:`);
    expect(printed).toContain(`${run}, in full (it needs an x64 processor)`);
    expect(printed).not.toContain("passed");
  }, 30_000);

  it("prints the end of a long failure", async () => {
    const lines = "for (let n = 0; n < 60; n += 1) console.log('line ' + n); process.exit(1)";
    checkout({ "check:a": `node -e "${lines}"` });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("line 59");
    expect(printed).not.toContain("line 9\n");
  }, 30_000);

  it("runs every check although one fails, and prints the end of the failed one", async () => {
    checkout({ build: "node -e \"console.error('broken build'); process.exit(1)\"" });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("broken build");
    expect(printed).toContain("✔ npm run check:a");
    expect(printed).toContain("RED:\n  npm run build");
  }, 30_000);

  it("is red when a commit arrives while it runs, which no earlier step judged", async () => {
    // With an identity of its own: a runner has none configured.
    const late =
      "git -c user.name=t -c user.email=t@example.invalid commit --quiet --allow-empty -m late";
    checkout({ "verify:generated": late });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("the branch moved while this ran");
  }, 40_000);

  // The machine is judged after the range was read and before the first check starts.
  it("is red when a commit arrives between the range being read and the first check", async () => {
    checkout();
    const machine = () => {
      git("commit", "--quiet", "--allow-empty", "-m", "late");
      return [];
    };
    expect(await main([], root, { machine })).toBe(1);
    expect(printed).toContain("the branch moved while this ran");
  }, 40_000);

  it("is red while a regenerated file is not committed, also when it runs again", async () => {
    const write = "require('node:fs').writeFileSync('generated.txt', 'new')";
    checkout({ "verify:generated": `node -e "${write}"` });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("review and commit");
    expect(await main([], root)).toBe(2);
    git("add", "--update");
    commitSigned();
    expect(await main([], root)).toBe(0);
  }, 40_000);

  it("refuses a folder that is no Git checkout", async () => {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("This is not a Git checkout.");
  });

  it("refuses new files nobody committed and an unknown base", async () => {
    checkout();
    writeFileSync(join(root, "new.ts"), "");
    expect(await main([], root)).toBe(2);
    rmSync(join(root, "new.ts"));
    git("update-ref", "-d", "refs/remotes/origin/dev");
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("git fetch origin dev");
  });

  /** A commit as Git stores it, on the current one; Git itself never judges the signature here. */
  function commitWith(signature, tree = git("rev-parse", "HEAD^{tree}"), committer = "test") {
    const who = "Test <test@example.invalid> 1700000000 +0000";
    const mail = committer === "test" ? "test@example.invalid" : committer;
    const header = [`tree ${tree}`, `parent ${git("rev-parse", "HEAD")}`];
    const raw = [
      ...header,
      `author ${who}`,
      `committer Test <${mail}> 1700000000 +0000`,
      ...signature,
      "",
      "gpgsig in the text",
    ];
    const file = join(root, ".git", "raw-commit");
    writeFileSync(file, `${raw.join("\n")}\n`);
    git("reset", "--quiet", "--hard", git("hash-object", "-t", "commit", "-w", file));
    return git("rev-parse", "HEAD");
  }
  const SIGNATURE = [
    "gpgsig -----BEGIN SSH SIGNATURE-----",
    " AAAA",
    " -----END SSH SIGNATURE-----",
  ];
  /** The staged files as a signed commit, on a machine with and without a signing key. */
  function commitSigned() {
    commitWith(SIGNATURE, git("write-tree"));
  }

  it("hands the design-system gate the files the branch deletes, too", async () => {
    checkout();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    git("rm", "--quiet", "generated.txt");
    commitSigned();
    await main([], root);
    const { paths } = designReferenceGate.mock.calls.at(-1)[0];
    expect(paths).toContain("generated.txt");
  }, 60_000);

  it("refuses a branch that holds an unsigned commit, also below signed ones", async () => {
    checkout();
    const unsigned = commitWith([]);
    const signed = commitWith(SIGNATURE);
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("1 of the commits this branch adds to dev have no signature");
    expect(printed).toContain(unsigned.slice(0, 12));
    expect(printed).not.toContain(signed.slice(0, 12));
  });

  it("accepts signed commits, and unsigned ones that dev already has", async () => {
    checkout();
    commitWith([]);
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    commitWith(SIGNATURE);
    expect(await main([], root)).toBe(0);
  }, 30_000);

  // #5058: GitHub checks a signature against the committer's address, so a commit signed here
  // under another address arrives unverified and dev refuses it.
  it("refuses a signed commit whose committer is not this checkout's identity", async () => {
    checkout();
    const other = commitWith(SIGNATURE, undefined, "someone@example.invalid");
    commitWith(SIGNATURE);
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("1 of the commits this branch adds to dev");
    expect(printed).toContain(`${other.slice(0, 12)} someone@example.invalid`);
    expect(printed).toContain("committed as test@example.invalid and signed");
    expect(printed).toContain("test@example.invalid");
  });

  it("compares the addresses without regard to their case", async () => {
    checkout();
    commitWith(SIGNATURE, undefined, "Test@Example.invalid");
    expect(await main([], root)).toBe(0);
  }, 30_000);

  it("refuses when the checkout names no address to compare with", async () => {
    checkout();
    commitWith(SIGNATURE);
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "none"));
    vi.stubEnv("GIT_CONFIG_SYSTEM", join(root, "none"));
    git("config", "--unset", "user.email");
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("git config user.email is not set");
  });

  it("accepts a commit that GitHub itself made and signed", async () => {
    checkout();
    commitWith(SIGNATURE, undefined, "noreply@github.com");
    expect(await main([], root)).toBe(0);
  }, 30_000);

  it("warns when dev has commits the branch lacks", async () => {
    checkout();
    const behind = git("rev-parse", "HEAD");
    appendFileSync(join(root, "generated.txt"), "x\n");
    git("commit", "--quiet", "-am", "dev moved");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("reset", "--quiet", "--hard", behind);
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("Warning: origin/dev has commits");
  }, 30_000);

  it("starts no program from the checked worktree, wherever the script itself lies", async () => {
    const planted = join(root, "bin");
    mkdirSync(planted);
    writeFileSync(join(planted, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    checkout();
    vi.stubEnv("PATH", [planted, process.env.PATH].join(delimiter));
    expect(await main([], root)).toBe(0);
  }, 30_000);

  it("lets no check read the packages while another one builds them again", async () => {
    const write = "require('node:fs').writeFileSync('dist.txt', '')";
    // Long enough for the other check to read the empty file, were it to start meanwhile.
    const finish = "setTimeout(() => require('node:fs').writeFileSync('dist.txt', 'whole'), 1500)";
    const read = "process.exit(require('node:fs').readFileSync('dist.txt', 'utf8') ? 0 : 1)";
    checkout({
      "build:packages": `node -e "${write}; ${finish}"`,
      typecheck: "node scripts/types.mjs",
      "check:a": `node -e "${read}"`,
    });
    mkdirSync(join(root, "scripts", "lib"), { recursive: true });
    writeFileSync(join(root, "scripts", "types.mjs"), 'import "./lib/build.mjs";\n');
    const spawned = 'spawnSync("npm", ["run", "build:packages"], { stdio: "inherit" });\n';
    const source = `import { spawnSync } from "node:child_process";\n${spawned}`;
    writeFileSync(join(root, "scripts", "lib", "build.mjs"), source);
    const script = "npm run check:a\nnpm run typecheck";
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(script));
    writeFileSync(join(root, ".gitignore"), "dist.txt\n");
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(0);
  }, 30_000);

  /** A test runner that records how it was started and answers as the environment says. */
  function fakeVitest() {
    const runner = join(root, "node_modules", "vitest");
    mkdirSync(runner, { recursive: true });
    const script = [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      "const told = [process.env.KEIKO_VITEST_MAX_WORKERS, ...process.argv.slice(2)];",
      'writeFileSync("started", told.join("\\n"));',
      'const { QUALITY_BASE_SHA: base = "", KEIKO_EVIDENCE_DIR: evidence = "" } = process.env;',
      'appendFileSync("environment", `[${base}${evidence}]`);',
      'appendFileSync("runs", told.slice(1).join(" ") + "\\n");',
      'console.log("\\u001B[41m FAIL \\u001B[49m scripts/__tests__/a.test.mjs > breaks");',
      'console.log("more\\n".repeat(60));',
      "const red = process.env.FAKE_RED_IN;",
      "process.exit(process.env.FAKE_RED || (red && told.join().includes(red)) ? 1 : 0);",
    ];
    writeFileSync(join(runner, "vitest.mjs"), script.join("\n"));
  }

  it("runs the tests that only read the repository, and names the one that fails", async () => {
    checkout();
    const folder = join(root, "scripts", "__tests__");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.test.mjs"), 'import "node:fs";\n');
    writeFileSync(join(folder, "b.test.mjs"), 'import http from "node:http";\n');
    fakeVitest();
    writeFileSync(join(root, ".gitignore"), "started\nruns\nenvironment\n");
    git("add", ".");
    commitSigned();
    vi.stubEnv("KEIKO_VITEST_MAX_WORKERS", "3");
    expect(await main([], root)).toBe(0);
    const [workers, ...args] = readFileSync(join(root, "started"), "utf8").split("\n");
    expect(workers).toBe("3");
    expect(args).toEqual(expect.arrayContaining(["run", "scripts/__tests__"]));
    expect(args).toContain("--exclude=scripts/__tests__/b.test.mjs");
    expect(printed).toContain("✔ the 1 test files that only read the repository");
    vi.stubEnv("FAKE_RED", "1");
    printed = "";
    expect(await main([], root)).toBe(1);
    // Sixty lines follow it, so only the search for failed tests can have printed it.
    expect(printed).toContain("FAIL  scripts/__tests__/a.test.mjs > breaks");
    expect(printed).toContain("RED:\n  the 1 test files");
  }, 30_000);

  // Contracts, an interface that depends on them, a server test that reads the interface's sources
  // without depending on it, a package that loads a script, and one that nothing of this reaches.
  function packages() {
    checkout();
    const file = (path, text) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const manifest = (name, rest = {}) => {
      const json = JSON.stringify({ name: `@oscharko-dev/${name}`, ...rest });
      file(`packages/${name}/package.json`, json);
    };
    const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    file("package.json", JSON.stringify({ workspaces: ["packages/*"], scripts }));
    manifest("keiko-contracts");
    manifest("keiko-ui", { dependencies: { "@oscharko-dev/keiko-contracts": "*" } });
    manifest("keiko-server");
    file("packages/keiko-server/src/reads.test.ts", 'const at = "../../keiko-ui/src/app";\n');
    manifest("keiko-mcp");
    manifest("keiko-cli");
    file("packages/keiko-cli/src/pack.test.ts", 'import "../../../scripts/pack.mjs";\n');
    file("scripts/pack.mjs", 'import "./lib/sizes.mjs";\n');
    manifest("keiko-git");
    fakeVitest();
    file(".gitignore", "started\nruns\nenvironment\n");
    git("add", ".");
    commitSigned();
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    return (path) => {
      file(path, "export {};\n");
      git("add", ".");
      commitSigned();
    };
  }

  const runs = () => readFileSync(join(root, "runs"), "utf8").trim().split("\n");
  const CAPABLE = { machine: () => [] };

  it("checks nothing and says why when the machine could not judge the tests", async () => {
    packages()("packages/keiko-contracts/src/codes.ts");
    const asked = [];
    const machine = (needs) => {
      asked.push(needs);
      return ["Docker is not running: start it."];
    };
    expect(await main([], root, { machine })).toBe(2);
    expect(asked).toEqual([{ git: true, linuxTools: false, sandbox: true }]);
    expect(printed).toContain("Nothing was checked:\n  Docker is not running: start it.");
    expect(existsSync(join(root, "runs"))).toBe(false);
  }, 60_000);

  /** Records what the check asks of the machine, and answers that nothing is missing. */
  function recorder() {
    const asked = [];
    return { asked, options: { machine: (needs) => (asked.push(needs), []) } };
  }

  it("asks for no sandbox and no Git when only keiko-ui's tests run", async () => {
    const change = packages();
    git("rm", "--quiet", "packages/keiko-server/src/reads.test.ts");
    commitSigned();
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    change("packages/keiko-ui/src/app/page.ts");
    const { asked, options } = recorder();
    expect(await main([], root, options)).toBe(0);
    expect(asked).toEqual([{ git: false, linuxTools: false, sandbox: false }]);
  }, 60_000);

  it("asks for the Linux sandbox tools when the sandbox's tests run", async () => {
    const change = packages();
    const folder = join(root, "packages", "keiko-sandbox");
    mkdirSync(folder, { recursive: true });
    const json = JSON.stringify({ name: "@oscharko-dev/keiko-sandbox" });
    writeFileSync(join(folder, "package.json"), json);
    git("add", ".");
    commitSigned();
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    change("packages/keiko-sandbox/src/select.ts");
    const { asked, options } = recorder();
    expect(await main([], root, options)).toBe(0);
    expect(asked).toEqual([{ git: true, linuxTools: true, sandbox: true }]);
    asked.length = 0;
    expect(await main(["--without-suites"], root, options)).toBe(0);
    expect(asked).toEqual([{ git: false, linuxTools: false, sandbox: false }]);
  }, 60_000);

  it("asks for a sandbox for an evaluation alone", async () => {
    checkout();
    const run = "node dist/cli/index.js evaluate --suite all";
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(run));
    git("add", ".");
    commitSigned();
    const asked = [];
    const machine = (needs) => (asked.push(needs), ["no sandbox"]);
    expect(await main([], root, { machine })).toBe(2);
    expect(asked).toEqual([{ git: false, linuxTools: false, sandbox: true }]);
  }, 30_000);

  it("asks the machine for nothing that only the left-out tests would use", async () => {
    packages()("packages/keiko-contracts/src/codes.ts");
    const { asked, options } = recorder();
    expect(await main(["--without-suites"], root, options)).toBe(0);
    expect(asked).toEqual([{ git: false, linuxTools: false, sandbox: false }]);
  }, 60_000);

  // The red control: what only a dependent package's tests see must turn the check red.
  it.each([
    ["the interface's", "packages/keiko-ui/vitest.coverage.config.ts", "the tests of keiko-ui"],
    [
      "the others'",
      "vitest.coverage.packages.config.ts",
      "reaches (keiko-contracts, keiko-server)",
    ],
  ])(
    "is red when %s package tests are",
    async (_name, config, named) => {
      packages()("packages/keiko-contracts/src/codes.ts");
      vi.stubEnv("FAKE_RED_IN", config);
      expect(await main([], root, CAPABLE)).toBe(1);
      // A red run does not keep the next one from running.
      expect(runs()).toHaveLength(2);
      expect(printed.slice(printed.indexOf("RED:"))).toContain(named);
      expect(printed).toContain("the tests of the other packages (3 of 6)");
    },
    60_000,
  );

  it("runs the tests of a package that only reads the changed one, and lists the runs", async () => {
    packages()("packages/keiko-ui/src/app/page.ts");
    // The package runs inherit this shell's environment, so it must not carry either of the two.
    vi.stubEnv("QUALITY_BASE_SHA", "");
    vi.stubEnv("KEIKO_EVIDENCE_DIR", "");
    expect(await main([], root, CAPABLE)).toBe(0);
    expect(runs()).toEqual([
      "run --config vitest.coverage.packages.config.ts packages/keiko-server/src/ tests/ --coverage --coverage.reporter=lcovonly",
      "run --config packages/keiko-ui/vitest.coverage.config.ts --coverage --coverage.reporter=lcovonly",
    ]);
    // Their jobs set neither the base nor the folder for evidence.
    expect(readFileSync(join(root, "environment"), "utf8")).toBe("[][]");
    printed = "";
    expect(await main(["--list"], root)).toBe(0);
    expect(printed).toContain("run       the tests of keiko-ui");
    printed = "";
    expect(await main(["--list", "--without-suites"], root)).toBe(0);
    expect(printed).toContain("left out  the tests of the packages the change reaches (2 of 6;");
    expect(printed).not.toContain("run       the tests of keiko-ui");
    printed = "";
    git("update-ref", "-d", "refs/remotes/origin/dev");
    expect(await main(["--list"], root)).toBe(0);
    expect(printed).toContain("unknown   the package tests");
  }, 60_000);

  it("selects the package a file is moved out of, and all that depend on it", async () => {
    const change = packages();
    change("packages/keiko-contracts/src/moved.ts");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    mkdirSync(join(root, "packages", "keiko-git", "src"), { recursive: true });
    git("mv", "packages/keiko-contracts/src/moved.ts", "packages/keiko-git/src/moved.ts");
    commitSigned();
    expect(await main([], root, CAPABLE)).toBe(0);
    expect(runs()[0]).toContain("packages/keiko-contracts/src/");
    expect(runs()).toContain(
      `run --config packages/keiko-ui/vitest.coverage.config.ts --coverage --coverage.reporter=lcovonly`,
    );
  }, 60_000);

  // PR 5057 was red on SonarCloud for coverage that no local step had measured.
  it("is red when the measured new code is under the bar, and judges it after the suites", async () => {
    packages()("packages/keiko-ui/src/app/page.ts");
    const output = "new-code-coverage: 71.9% covered";
    vi.mocked(coverageGate).mockReturnValueOnce({ code: 1, output, ms: 1 });
    expect(await main([], root, CAPABLE)).toBe(1);
    expect(dropCoverageReports).toHaveBeenCalledWith(root);
    expect(printed).toContain(output);
    expect(printed.slice(printed.indexOf("RED:"))).toContain("coverage on new code");
  }, 60_000);

  it("stops where Git cannot say what changed, instead of running no tests", async () => {
    packages()("packages/keiko-contracts/src/codes.ts");
    // The comparison needs the tree of the base; the common commit is found without it.
    const tree = git("rev-parse", "origin/dev^{tree}");
    rmSync(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    await expect(main(["--list"], root)).rejects.toThrow("git diff --name-only");
  }, 30_000);

  it("leaves the package tests to a caller that asks for it, and names them as not run", async () => {
    packages()("packages/keiko-ui/src/app/page.ts");
    // The red control of the same change: without the option a red package run turns the check red.
    vi.stubEnv("FAKE_RED_IN", "vitest.coverage.packages.config.ts");
    expect(await main(["--without-suites"], root, CAPABLE)).toBe(0);
    expect(existsSync(join(root, "runs"))).toBe(false);
    expect(printed.slice(printed.indexOf("NOT RUN here:"))).toContain(
      "reaches (2 of 6; left to the caller by --without-suites)",
    );
    expect(await main([], root, CAPABLE)).toBe(1);
    expect(runs().length).toBeGreaterThan(0);
  }, 60_000);

  it("runs no package tests on Windows and says for how many packages", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const affected = { packages: ["keiko-contracts", "keiko-ui"], total: 4 };
    expect(suitesOf(affected).untested).toContain("(2 of 4;");
    expect(suitesOf(affected)).toEqual({
      suites: [],
      untested: expect.stringContaining("the tests of the packages the change reaches"),
    });
    expect(suitesOf({ packages: [], total: 4 })).toEqual({ suites: [] });
  });

  it("follows a script to the package that loads the script importing it", async () => {
    packages()("scripts/lib/sizes.mjs");
    expect(await main([], root, CAPABLE)).toBe(0);
    expect(runs()).toEqual([
      "run --config vitest.coverage.packages.config.ts packages/keiko-cli/src/ tests/ --coverage --coverage.reporter=lcovonly",
    ]);
  }, 60_000);

  it("runs every package's tests for a change to a script the test configurations load", async () => {
    packages()("scripts/lib/vitest-workers.mjs");
    expect(await main([], root, CAPABLE)).toBe(0);
    const folders = ["cli", "contracts", "git", "mcp", "server"].map(
      (n) => `packages/keiko-${n}/src/`,
    );
    expect(runs()).toEqual([
      `run --config vitest.coverage.packages.config.ts ${folders.join(" ")} tests/ --coverage --coverage.reporter=lcovonly`,
      "run --config packages/keiko-ui/vitest.coverage.config.ts --coverage --coverage.reporter=lcovonly",
    ]);
  }, 60_000);

  it("lists the package tests as left out on Windows", async () => {
    packages()("packages/keiko-ui/src/app/page.ts");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(await main(["--list"], root)).toBe(0);
    expect(printed).toContain("left out  the tests of the packages the change reaches (2 of 6;");
  }, 60_000);

  it("names the folders of tests/ it never runs", async () => {
    checkout();
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("the tests under tests/ outside scripts/__tests__");
  }, 30_000);

  it("names the reading tests as not checked on Windows", async () => {
    checkout();
    const folder = join(root, "scripts", "__tests__");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.test.mjs"), 'import "node:fs";\n');
    git("add", ".");
    commitSigned();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(await main(["--list"], root)).toBe(0);
    expect(printed).toContain("left out  1 test files that only read the repository");
  }, 30_000);

  it("answers when it is started through a link", () => {
    checkout();
    const link = join(root, "link.mjs");
    symlinkSync(join(REPOSITORY, "scripts", "check-before-push.mjs"), link);
    const out = execFileSync(process.execPath, [link, "--list"], { cwd: root, encoding: "utf8" });
    expect(out).toContain("run       npm run check:a");
  }, 30_000);

  it("answers through a link that Node is told to keep", () => {
    checkout();
    const folder = mkdtempSync(join(tmpdir(), "linked-checkout-"));
    const link = join(folder, "checkout");
    symlinkSync(REPOSITORY, link, "dir");
    const script = join(link, "scripts", "check-before-push.mjs");
    const flags = ["--preserve-symlinks-main", script, "--list"];
    try {
      const out = execFileSync(process.execPath, flags, { cwd: root, encoding: "utf8" });
      expect(out).toContain("run       npm run check:a");
    } finally {
      unlinkSync(link);
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports the first stage before it runs the slow checks", async () => {
    checkout({ "format:check": 'node -e ""' });
    writeFileSync(
      join(root, ".github", "workflows", "ci.yml"),
      workflow("npm run format:check\nnpm run check:a"),
    );
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(0);
    const stage = printed.indexOf("Stage 1 of 2 finished");
    expect(printed).toContain("Not checked yet, running now: npm run format:check.");
    expect(printed.indexOf("✔ npm run check:a")).toBeLessThan(stage);
    expect(printed.indexOf("✔ npm run format:check")).toBeGreaterThan(stage);
  }, 60_000);

  it("runs a slow check that builds the packages after the first stage, once", async () => {
    checkout({ "check:workspace-supply-chain": 'node -e "" # build:packages' });
    writeFileSync(
      join(root, ".github", "workflows", "ci.yml"),
      workflow("npm run check:workspace-supply-chain\nnpm run check:a"),
    );
    git("add", ".");
    commitSigned();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(await main([], root)).toBe(0);
    const stage = printed.indexOf("Stage 1 of 2 finished");
    expect(printed.indexOf("✔ npm run check:workspace-supply-chain")).toBeGreaterThan(stage);
    expect(printed.split("✔ npm run check:workspace-supply-chain")).toHaveLength(2);
  }, 60_000);

  it("runs the Activity Log check before the first stage ends", async () => {
    checkout({ "check:activity-log": 'node -e "" # build:packages', "format:check": 'node -e ""' });
    writeFileSync(
      join(root, ".github", "workflows", "ci.yml"),
      workflow("npm run check:activity-log\nnpm run format:check"),
    );
    git("add", ".");
    commitSigned();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(await main([], root)).toBe(0);
    const stage = printed.indexOf("Stage 1 of 2 finished");
    expect(stage).toBeGreaterThan(printed.indexOf("✔ npm run check:activity-log"));
    expect(printed.indexOf("✔ npm run check:activity-log")).toBeGreaterThan(0);
  }, 60_000);

  it("runs the context quality check before the others, alone", async () => {
    // check:a comes first in ci.yml. The order of starts and ends is read from the spawns, so a
    // parallel run cannot pass by chance: it starts both before either has ended.
    checkout({ "check:context-quality": 'node -e ""' });
    spawned.length = 0;
    writeFileSync(
      join(root, ".github", "workflows", "ci.yml"),
      workflow("npm run check:a\nnpm run check:context-quality"),
    );
    git("add", ".");
    commitSigned();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(await main([], root)).toBe(0);
    const ended = spawned.indexOf("end check:context-quality");
    expect(spawned.indexOf("start check:context-quality")).toBeGreaterThanOrEqual(0);
    expect(spawned.indexOf("start check:a")).toBeGreaterThan(ended);
    expect(ended).toBeGreaterThan(0);
  }, 60_000);

  it("is red for a step with no npm or node command that is not listed", async () => {
    checkout();
    const added =
      "on: [pull_request]\njobs:\n  scan:\n    runs-on: windows-2025\n    steps: [{ name: New, run: newscanner . }]\n";
    writeFileSync(join(root, ".github", "workflows", "new-scan.yml"), added);
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("scan/New: not listed");
  }, 30_000);

  it("is red when the secret scan is red, and says when ci.yml has none", async () => {
    checkout();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("Not checked here: the pull request's secret scan");
    printed = "";
    secretScan.mockReturnValueOnce({ code: 1, output: "leaks found: 1", ms: 0 });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("leaks found: 1");
    expect(printed).toContain("RED:\n  the pull request's secret scan");
  }, 60_000);

  it("is red when the workflow scan is red, and not green when it cannot run", async () => {
    checkout();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    workflowScan.mockReturnValueOnce({ code: 1, output: "error[dangerous-triggers]", ms: 0 });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("error[dangerous-triggers]");
    expect(printed).toContain("RED:\n  the pull request's workflow scan (zizmor)");
    printed = "";
    workflowScan.mockReturnValueOnce({ unavailable: "install uv" });
    expect(await main([], root)).toBe(3);
    expect(printed).toContain("the pull request's workflow scan (zizmor): install uv");
  }, 60_000);

  it.each([
    ["SonarSource's analyzer on every changed file", sonarGate, "css:S4666 on an old line"],
    ["the repository lint below 95 % of its memory budget", lintHeadroomGate, "above 95 %"],
    ["shell rules SonarCloud applies", shellRuleGate, "shelldre:S7688 a.sh:2"],
    ["the design-system reference tests", designReferenceGate, "--chip-cover is missing"],
  ])(
    "is red when %s is, and not green when it cannot run",
    async (name, gate, output) => {
      checkout();
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      gate.mockReturnValueOnce({ code: 1, output, ms: 0 });
      expect(await main([], root)).toBe(1);
      expect(printed).toContain(output);
      expect(printed).toMatch(new RegExp(`RED:\\n {2}${name}`, "u"));
      printed = "";
      gate.mockReturnValueOnce({ unavailable: "no Docker daemon answers" });
      expect(await main([], root)).toBe(3);
      expect(printed).toContain("no Docker daemon answers");
    },
    60_000,
  );

  it("names a changed script's unmeasured taint rules without turning red", async () => {
    checkout();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    dataFlowUnchecked.mockReturnValueOnce("data-flow rules: unchecked for scripts/a.mjs");
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("⚠ data-flow rules: unchecked for scripts/a.mjs");
  }, 60_000);

  it("says on a red run too that no reading test was found", async () => {
    checkout({ "check:a": 'node -e "process.exit(1)"' });
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("Not checked here: the tests that only read the repository (none");
  }, 60_000);

  it("says so when it found no test that only reads the repository", async () => {
    checkout();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(await main([], root)).toBe(0);
    expect(printed).toContain("Not checked here: the tests that only read the repository (none");
  }, 60_000);

  it("is not green when it found no check to run", async () => {
    checkout();
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow("npm run lint"));
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("Nothing was checked");
    expect(printed).not.toContain("passed");
  }, 30_000);

  it("is red when ci.yml names the scanner and no scan is found in it", async () => {
    checkout();
    const renamed = workflow("npm run check:a\necho gitleaks");
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), renamed);
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("RED:\n  the pull request's secret scan");
  }, 30_000);

  /** A clone of a repository that derives a file from its release tags, with `origin` beside it. */
  function withReleases() {
    checkout();
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "generate-support-registry-history.mjs"), "");
    git("add", ".");
    commitSigned();
    git("tag", "v1.0.0", "HEAD~1");
    git("tag", "--annotate", "--message", "release", "v1.1.0", "HEAD");
    const origin = `${root}-origin`;
    execFileSync("git", ["clone", "--quiet", "--mirror", root, origin]);
    git("remote", "add", "origin", origin);
    return origin;
  }

  it("goes on when the release tags of the clone equal origin's", async () => {
    const origin = withReleases();
    try {
      expect(await main([], root)).toBe(0);
    } finally {
      rmSync(origin, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([
    ["misses a release", ["tag", "--delete", "v1.1.0"], "missing here: v1.1.0"],
    ["has a release of its own", ["tag", "v1.2.0"], "only here: v1.2.0"],
    [
      "has a release on another commit",
      ["tag", "--force", "v1.0.0"],
      "another commit here: v1.0.0",
    ],
  ])(
    "checks nothing when the clone %s",
    async (_name, change, line) => {
      const origin = withReleases();
      try {
        git(...change);
        expect(await main([], root)).toBe(2);
        expect(printed).toContain(line);
        expect(printed).not.toContain("✔");
      } finally {
        rmSync(origin, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it("checks nothing when origin cannot be asked for its tags", async () => {
    rmSync(withReleases(), { recursive: true, force: true });
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("The release tags cannot be compared");
    expect(printed).not.toContain("✔");
  }, 60_000);

  it("compares with the repository the manifest names, not with a fork that lacks the release", async () => {
    const published = withReleases();
    const fork = `${root}-fork`;
    try {
      git("tag", "--delete", "v1.1.0");
      execFileSync("git", ["clone", "--quiet", "--mirror", root, fork]);
      git("remote", "set-url", "origin", fork);
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const repository = { url: `git+${published}` };
      writeFileSync(join(root, "package.json"), JSON.stringify({ ...manifest, repository }));
      git("add", ".");
      commitSigned();
      expect(await main([], root)).toBe(2);
      expect(printed).toContain("missing here: v1.1.0");
      expect(printed).toContain(`git fetch ${published} --tags --force`);
    } finally {
      rmSync(published, { recursive: true, force: true });
      rmSync(fork, { recursive: true, force: true });
    }
  }, 60_000);

  it("is not green on Windows, where it cannot run the tests it should", async () => {
    packages()("packages/keiko-contracts/src/codes.ts");
    mkdirSync(join(root, "scripts", "__tests__"), { recursive: true });
    writeFileSync(join(root, "scripts", "__tests__", "a.test.mjs"), "");
    git("add", ".");
    commitSigned();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(await main([], root, CAPABLE)).toBe(3);
    const [, missed] = printed.split("Could not be checked here:");
    expect(missed).toContain("the tests that only read the repository (they are not proven");
    expect(missed).toContain("the tests of the packages the change reaches (");
  }, 60_000);

  it("runs the release-only checks and hands them the base", async () => {
    checkout();
    const release = "node scripts/check-release-pr-evidence.mjs";
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(release));
    mkdirSync(join(root, "scripts"));
    const base = git("rev-parse", "refs/remotes/origin/dev").trim();
    const script = `process.exit(process.env.KEIKO_PR_BASE_SHA === "${base}" ? 1 : 0);`;
    writeFileSync(join(root, "scripts", "check-release-pr-evidence.mjs"), script);
    git("add", ".");
    commitSigned();
    expect(await main([], root)).toBe(1);
    expect(printed).toContain(`✘ ${release}`);
  }, 30_000);

  it.each(["check:perf-evidence", "check:perf-evidence:coding-runtime"])(
    "runs %s against the base, which dev would otherwise be the first to judge",
    async (name) => {
      checkout({
        [name]:
          'node -e "process.exit(process.env.KEIKO_PERF_EVIDENCE_BASE_REF?.length === 40 ? 1 : 0)"',
      });
      const file = join(root, ".github", "workflows", "ci.yml");
      writeFileSync(file, workflow(`npm run ${name}`));
      git("add", ".");
      commitSigned();
      expect(await main([], root)).toBe(1);
      expect(printed).toContain(`✘ npm run ${name}`);
    },
    30_000,
  );

  it("gives the evaluation its own state, so folders left in the checkout cannot stop it", async () => {
    checkout();
    const evaluate = "node dist/cli/index.js evaluate --suite all";
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(evaluate));
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    writeFileSync(
      join(root, "dist", "cli", "index.js"),
      "const { KEIKO_STATE_DIR: a, KEIKO_EVIDENCE_DIR: b } = process.env;\n" +
        "process.exit(a && b && !a.startsWith(process.cwd()) ? 0 : 1);\n",
    );
    git("add", "-f", ".");
    commitSigned();
    await main([], root, CAPABLE);
    expect(printed).toContain(`✔ ${evaluate}`);
  }, 30_000);

  it("shows the warning of a check that passed", async () => {
    checkout({
      "check:a": "node -e \"console.log('quiet'); console.log('::warning::stale soon')\"",
    });
    expect(await main([], root, CAPABLE)).not.toBe(1);
    expect(printed).toContain("::warning::stale soon");
    expect(printed).not.toContain("quiet");
  }, 30_000);

  it("is incomplete when the only reading tests are ones it leaves to the full runs", async () => {
    checkout();
    mkdirSync(join(root, "scripts", "__tests__"), { recursive: true });
    writeFileSync(join(root, "scripts", "__tests__", "s.test.mjs"), 'import "node:net";\n');
    git("add", ".");
    commitSigned();
    expect(await main([], root, CAPABLE)).toBe(3);
  }, 30_000);

  it("asks Git without a prompt and with a time limit", () => {
    // A machine that already sets it must not hide that the runner stopped setting it.
    vi.stubEnv("GIT_TERMINAL_PROMPT", "1");
    const calls = [];
    const spawn = (_executable, _args, options) => (calls.push(options), { status: 0, stdout: "" });
    checkGit(process.cwd(), spawn)("ls-remote");
    expect(calls[0].env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(calls[0].timeout).toBe(120_000);
  });

  it("lists the plan without running anything", async () => {
    checkout();
    expect(await main(["--list"], root)).toBe(0);
    expect(printed).toContain("run       npm run check:a");
    expect(printed).toContain("left out  npm run lint");
  });
});

describe("the workflow steps with no npm or node command", () => {
  it("lists exactly those of this repository", () => {
    const folder = join(process.cwd(), ".github", "workflows");
    const files = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"));
    const steps = otherSteps(files);
    expect(otherStepReasons(steps).filter(({ reason }) => reason === undefined)).toEqual([]);
    const listed = Object.values(OTHER_STEPS).flat();
    expect(listed.filter((step) => !steps.includes(step))).toEqual([]);
  });

  it("finds each listed key in one workflow only", () => {
    const folder = join(process.cwd(), ".github", "workflows");
    const found = readdirSync(folder).flatMap((name) =>
      otherSteps([readFileSync(join(folder, name), "utf8")]),
    );
    expect(found.filter((step, index) => found.indexOf(step) !== index)).toEqual([]);
  });
});

describe("standalone preflight groups", () => {
  it("refuses an unknown group, a dirty index and an unresolved base before scanning", () => {
    const git = vi.fn(() => "untracked");
    expect(() => scanGroup(["--group", "other"], ".", git)).toThrow(/Expected/u);
    expect(() => scanGroup(["--group", "analysis"], ".", git)).toThrow(/Commit/u);
    git.mockReturnValueOnce("").mockReturnValueOnce(undefined);
    expect(() => scanGroup(["--group", "workflows"], ".", git)).toThrow(/range/u);
  });
});
