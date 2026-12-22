import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LEFT_OUT,
  main,
  plan,
  PREPARATION,
  serviceCommands,
  workflowCommands,
} from "../check-before-push.mjs";
import { gitIn } from "../lib/ci-local/candidate.mjs";
import { rebuildsPackages } from "../lib/package-rebuilds.mjs";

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

  it("names every command it does not run, and holds no unused exception", () => {
    const commands = workflowCommands(FILES);
    for (const command of ["npm ci --ignore-scripts", "npm run lint", "npm run smoke:install"]) {
      expect(commands).toContain(command);
    }
    const { run, leftOut } = plan(commands, "x64");
    const named = [...run, ...leftOut.map(({ command }) => command), ...PREPARATION];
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
    const names = ["build", "prepare:bin", "build:ui", "verify:generated", "check:a"];
    const all = { ...Object.fromEntries(names.map((name) => [name, pass])), ...scripts };
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    const run = 'npm run check:a -- "$QUALITY_BASE_SHA"\nnpm run lint';
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow(run));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: all }));
    writeFileSync(join(root, "generated.txt"), "old\n");
    git = gitIn(root);
    git("init", "--quiet", "--initial-branch=dev");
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
    expect(printed).toContain("Not run: 1 other commands");
  }, 30_000);

  it("runs every check although one fails, and prints the end of the failed one", async () => {
    checkout({ build: "node -e \"console.error('broken build'); process.exit(1)\"" });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("broken build");
    expect(printed).toContain("✔ npm run check:a");
    expect(printed).toContain("RED:\n  npm run build");
  }, 30_000);

  it("is red while a regenerated file is not committed, also when it runs again", async () => {
    const write = "require('node:fs').writeFileSync('generated.txt', 'new')";
    checkout({ "verify:generated": `node -e "${write}"` });
    expect(await main([], root)).toBe(1);
    expect(printed).toContain("review and commit");
    expect(await main([], root)).toBe(2);
    git("commit", "--quiet", "-am", "regenerated");
    expect(await main([], root)).toBe(0);
  }, 40_000);

  it("refuses new files nobody committed and an unknown base", async () => {
    checkout();
    writeFileSync(join(root, "new.ts"), "");
    expect(await main([], root)).toBe(2);
    rmSync(join(root, "new.ts"));
    git("update-ref", "-d", "refs/remotes/origin/dev");
    expect(await main([], root)).toBe(2);
    expect(printed).toContain("git fetch origin dev");
  });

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
    git("commit", "--quiet", "-m", "typecheck");
    expect(await main([], root)).toBe(0);
  }, 30_000);

  it("lists the plan without running anything", async () => {
    checkout();
    expect(await main(["--list"], root)).toBe(0);
    expect(printed).toContain("run       npm run check:a");
    expect(printed).toContain("left out  npm run lint");
  });
});
