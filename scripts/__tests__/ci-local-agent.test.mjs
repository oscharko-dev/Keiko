import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hashFiles, parseCommandFile, runJob } from "../lib/ci-local/job-agent.mjs";
import { createCandidate, currentBase, gitIn, sealOrigin } from "../lib/ci-local/candidate.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";

let root;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ci-local-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function specOf(steps, overrides = {}) {
  const at = (name) => join(root, name);
  for (const name of ["workspace", "artifacts", "cache"]) {
    mkdirSync(at(name), { recursive: true });
  }
  const base = { sha: "a".repeat(40) };
  return {
    id: "job-1",
    sha: "b".repeat(40),
    pullNumber: 7,
    installCommand: "npm ci --ignore-scripts",
    prepared: false,
    git: resolveHostExecutable("git"),
    node: process.execPath,
    job: { steps: steps.map((step) => ({ label: step.name ?? "step", ...step })) },
    contexts: {
      github: { event: { pull_request: { base } } },
      needs: {},
      inputs: {},
      matrix: null,
    },
    environment: { CI: "true" },
    env: {},
    declared: {},
    standIns: {},
    timeoutMinutes: 1,
    paths: {
      workspace: at("workspace"),
      temp: at("temp"),
      artifacts: at("artifacts"),
      cache: at("cache"),
      origin: `file://${at("origin.git")}`,
    },
    ...overrides,
  };
}

function outcomes(result) {
  return result.steps.map(({ outcome }) => outcome);
}

describe.skipIf(process.platform === "win32")("the job agent", () => {
  it("passes outputs, environment and path from one step to the next", async () => {
    const result = await runJob(
      specOf([
        {
          id: "first",
          run: [
            "echo plain=one >> $GITHUB_OUTPUT",
            "printf 'multi<<END\\na\\nb\\nEND\\n' >> $GITHUB_OUTPUT",
            "echo SHARED=two >> $GITHUB_ENV",
            "mkdir -p bin; printf '#!/bin/sh\\nexit 0\\n' > bin/own-tool; chmod +x bin/own-tool",
            'echo "$PWD/bin" >> $GITHUB_PATH',
          ].join("\n"),
        },
        {
          env: { GIVEN: "${{ steps.first.outputs.multi }}" },
          run: 'own-tool; test "$SHARED" = two; test "$GIVEN" = "$(printf \'a\\nb\')"',
        },
      ]),
    );
    expect(outcomes(result)).toEqual(["success", "success"]);
  });

  it("skips later steps after a failure, but runs always() and failure() steps", async () => {
    const steps = [
      { run: "exit 3" },
      { run: "true" },
      { if: "${{ failure() }}", run: "true" },
      { if: "always()", run: "true" },
    ];
    const result = await runJob(specOf(steps));
    expect(result.result).toBe("failure");
    expect(outcomes(result)).toEqual(["failure", "skipped", "success", "success"]);
  });

  it("keeps the outcome of a tolerated failure visible to later conditions", async () => {
    const steps = [
      { id: "soft", run: "exit 1", "continue-on-error": true },
      { if: "steps.soft.outcome == 'failure'", run: "true" },
    ];
    const result = await runJob(specOf(steps));
    expect(result.result).toBe("success");
    expect(outcomes(result)).toEqual(["success", "success"]);
  });

  it("uses the shell flags GitHub uses", async () => {
    const pipeline = "false | true";
    const plain = await runJob(specOf([{ run: pipeline }]));
    const strict = await runJob(specOf([{ shell: "bash", run: pipeline }]));
    expect([plain.result, strict.result]).toEqual(["success", "failure"]);
  });

  it("reports a step that needs a secret as not checked and runs its stand-in", async () => {
    const steps = [{ id: "sonar", name: "Sonar", env: { T: "${{ secrets.T }}" }, run: "exit 1" }];
    const standIns = { sonar: { name: "Local", run: 'test "$KEIKO_NEW_CODE_BASE_REF" = "$WANT"' } };
    const environment = { WANT: "a".repeat(40) };
    const result = await runJob(specOf(steps, { standIns, environment }));
    expect(result.steps[0]).toMatchObject({ outcome: "skipped" });
    expect(result.steps[0].unchecked).toContain("repository secret");
    expect(result.steps[1]).toMatchObject({ outcome: "success", standIn: true });
  });

  it("fails the job when the stand-in fails", async () => {
    const steps = [{ id: "sonar", run: "echo ${{ secrets.T }}" }];
    const standIns = { sonar: { name: "Local", run: "exit 1" } };
    expect((await runJob(specOf(steps, { standIns }))).result).toBe("failure");
  });

  it("does not run or skip a step that reads the answer of an unchecked step", async () => {
    const result = await runJob(
      specOf([
        { id: "ask", run: "true", env: { TOKEN: "${{ secrets.X }}" } },
        { if: "${{ steps.ask.outputs.scan == 'yes' }}", run: "true" },
        { run: "echo ${{ steps.ask.outputs.file }}" },
        { run: "true" },
      ]),
    );
    expect(result.steps.map(({ unchecked }) => unchecked !== undefined)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("names the job outputs an unchecked step leaves empty", async () => {
    const steps = [
      { id: "ask", run: "true", env: { TOKEN: "${{ secrets.X }}" } },
      { id: "known", run: "echo a=1 >> $GITHUB_OUTPUT" },
    ];
    const spec = specOf(steps);
    spec.job.outputs = {
      open: "${{ steps.ask.outputs.a }}",
      quoted: "${{ steps['ask'].outputs.a }}",
      known: "${{ steps.known.outputs.a }}",
    };
    const { outputs, openOutputs } = await runJob(spec);
    expect(openOutputs).toEqual(["open", "quoted"]);
    expect(outputs.known).toBe("1");
  });

  it("answers no step of a job whose variables are unknown here", async () => {
    const result = await runJob(specOf([{ run: "true" }], { env: { A: "${{ secrets.X }}" } }));
    expect(result.steps[0].unchecked).toContain("secret");
  });

  it("evaluates the directory and the time limit of a step", async () => {
    const steps = [
      { run: "mkdir below" },
      { run: 'test "$(basename "$PWD")" = below', "working-directory": "${{ 'below' }}" },
      { run: "sleep 30", "timeout-minutes": "${{ fromJSON('0.005') }}" },
    ];
    expect(outcomes(await runJob(specOf(steps)))).toEqual(["success", "success", "failure"]);
  });

  it("lets the condition of an unavailable step decide first, as GitHub does", async () => {
    const standIn = { name: "part", run: "exit 1" };
    const step = { run: "true", unavailable: "x64", standIn };
    const { steps } = await runJob(specOf([{ run: "exit 1" }, step]));
    expect(steps.map(({ outcome, unchecked }) => [outcome, unchecked])).toEqual([
      ["failure", undefined],
      ["skipped", undefined],
    ]);
  });

  it("tells a step that answers something from one that only prepares the job", async () => {
    const setup = { uses: "actions/upload-artifact@x", with: { name: "a", path: "none" } };
    const action = { uses: undefined, action: "./setup", steps: [{ run: "true" }] };
    const install = { run: "true # install" };
    const spec = {
      ...specOf([setup, action, install, { run: "true" }]),
      installCommand: install.run,
    };
    const { steps } = await runJob(spec);
    expect(steps.map(({ command }) => command)).toEqual([false, false, false, false, true]);
  });

  it.each([
    ["an expression nobody can parse", "echo ${{ unknownFunction() }}"],
    ["a command file nobody can parse", 'echo "a<<END" >> "$GITHUB_OUTPUT"'],
  ])("ends what earlier steps left running after %s", async (_name, run) => {
    const pid = join(root, "pid");
    const background = { run: `sleep 60 & echo $! > "${pid}"` };
    await expect(runJob(specOf([background, { run }]))).rejects.toThrow();
    const left = Number(readFileSync(pid, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(left, 0)).toThrow("ESRCH"), { timeout: 5000 });
  });

  it("does not answer a step the plan marks as unavailable", async () => {
    const result = await runJob(specOf([{ run: "true", unavailable: "the title" }]));
    expect(result.steps[0].unchecked).toContain("the title");
  });

  it("does not turn an unknown action or shell into a pass", async () => {
    const steps = [{ uses: "some/action@v1" }, { shell: "pwsh", run: "exit 0" }];
    const result = await runJob(specOf(steps));
    expect(result.steps.map(({ unchecked }) => unchecked !== undefined)).toEqual([true, true]);
  });

  it("answers a declared step without running it", async () => {
    const declared = { resolve: { outputs: { verified: "false" } } };
    const spec = specOf([{ id: "resolve", run: "exit 1" }], { declared });
    spec.job.outputs = { answer: "${{ steps.resolve.outputs.verified }}" };
    expect(await runJob(spec)).toMatchObject({ result: "success", outputs: { answer: "false" } });
  });

  it("runs the steps of a composite action with its inputs and carries its failure", async () => {
    const action = (run) => ({ with: { word: "hi" }, steps: [{ label: "inner", run }] });
    const good = await runJob(specOf([action('test "${{ inputs.word }}" = hi')]));
    const bad = await runJob(specOf([action("exit 1"), { run: "true" }]));
    expect(good.result).toBe("success");
    expect(bad.result).toBe("failure");
    expect(outcomes(bad)).toEqual(["failure", "failure", "skipped"]);
  });

  it("stops a step at its time limit", async () => {
    const result = await runJob(specOf([{ run: "sleep 30", "timeout-minutes": 0.005 }]));
    expect(result.result).toBe("failure");
  });

  it("counts the job's time limit over all its steps", async () => {
    const steps = [{ run: "sleep 0.3" }, { run: "sleep 30", "timeout-minutes": 5 }];
    const result = await runJob(specOf(steps, { timeoutMinutes: 0.01 }));
    expect(outcomes(result)).toEqual(["success", "failure"]);
  });

  it("takes the prepared install once, and only on the manifests it was made from", async () => {
    const commit = {
      run: `git init -q . && echo {} > package.json && git add package.json &&
        git -c user.name=a -c user.email=a@b.invalid commit -qm a`,
    };
    const install = { run: "exit 9\n" };
    const manifests = "100644 blob 0967ef424bce6791893e9a57bb952f80fd536e93\tpackage.json";
    const prepared = { prepared: true, installCommand: "exit 9", manifests };
    const spec = specOf([commit, install, install], prepared);
    expect(outcomes(await runJob(spec))).toEqual(["success", "success", "failure"]);
    const other = { run: `echo '{ }' > package.json && git add . && git commit -qm b --amend` };
    const identity = { GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b.invalid" };
    const changed = specOf([{ ...other, env: identity }, install], prepared);
    expect(outcomes(await runJob(changed))).toEqual(["success", "failure"]);
  });

  it("stores and fetches artifacts with GitHub's file layout", async () => {
    const upload = (name, path, extra) => ({
      uses: "actions/upload-artifact@x",
      with: { name, path, ...extra },
    });
    const steps = [
      { run: "mkdir -p out/deep .hid; echo 1 > out/deep/a; echo 2 > out/b; echo 3 > .hid/c" },
      upload("shard-1", "out/"),
      upload("shard-2", ".hid/", { "include-hidden-files": true }),
      upload("single", "out/b"),
      {
        uses: "actions/download-artifact@x",
        with: { pattern: "shard-*", "merge-multiple": true, path: "in" },
      },
      { uses: "actions/download-artifact@x", with: { name: "single", path: "one" } },
      { run: "test -f in/deep/a && test -f in/b && test -f in/c && test -f one/b" },
      { uses: "actions/download-artifact@x", with: { name: "absent" } },
    ];
    const result = await runJob(specOf(steps));
    expect(outcomes(result)).toEqual([...Array.from({ length: 7 }, () => "success"), "failure"]);
  });

  it("fails an upload that finds nothing, unless an unchecked step would have written it", async () => {
    const upload = {
      uses: "actions/upload-artifact@x",
      with: { name: "a", path: "none.json", "if-no-files-found": "error" },
    };
    const secret = { run: "echo ${{ secrets.T }} > none.json" };
    expect((await runJob(specOf([upload]))).result).toBe("failure");
    const excused = await runJob(specOf([secret, upload]));
    expect(excused.result).toBe("success");
    expect(excused.steps[1].unchecked).toContain("unchecked step");
  });

  it("does not fail a job whose cache could not be stored", async () => {
    const cache = { uses: "actions/cache@x", with: { path: "tool", key: "k-2" } };
    const fill = { run: `mkdir tool && rmdir "${join(root, "cache")}"` };
    expect((await runJob(specOf([cache, fill]))).result).toBe("success");
  });

  it("restores a cache only after a green job stored it", async () => {
    const cache = { id: "c", uses: "actions/cache@x", with: { path: "tool", key: "k-1" } };
    const fill = { run: "mkdir -p tool; echo x > tool/f" };
    await runJob(specOf([cache, fill, { run: "exit 1" }]));
    expect(existsSync(join(root, "cache", "k-1"))).toBe(false);
    await runJob(specOf([cache, fill]));
    rmSync(join(root, "workspace"), { recursive: true });
    const hit = { if: "steps.c.outputs.cache-hit == 'true'", run: "test -f tool/f" };
    expect(outcomes(await runJob(specOf([cache, hit])))).toEqual(["success", "success"]);
  });

  it("refuses another Node.js version than the workflow names", async () => {
    const step = (version) => ({
      uses: "actions/setup-node@x",
      with: { "node-version": version, "package-manager-cache": false },
    });
    expect((await runJob(specOf([step(process.versions.node)]))).result).toBe("success");
    expect((await runJob(specOf([step("1.0.0")]))).result).toBe("failure");
  });
});

describe("command files and hashes", () => {
  it("rejects an unterminated value and ignores blank lines", () => {
    expect(parseCommandFile("a=1\n\nb=x=y\n")).toEqual({ a: "1", b: "x=y" });
    expect(() => parseCommandFile("a<<END\nvalue\n")).toThrow("Unterminated");
  });

  it("hashes the same files to the same value and answers nothing for no match", () => {
    writeFileSync(join(root, "a.json"), "1");
    const first = hashFiles(root, "*.json");
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    writeFileSync(join(root, "a.json"), "2");
    expect(hashFiles(root, "*.json")).not.toBe(first);
    expect(hashFiles(root, "*.none")).toBe("");
  });
});

describe.skipIf(process.platform === "win32")("the merge candidate", () => {
  function repository() {
    const directory = join(root, "source");
    mkdirSync(directory);
    const git = gitIn(directory);
    const commit = (name, text) => {
      writeFileSync(join(directory, name), text);
      git("add", ".");
      git("commit", "--quiet", "-m", `add ${name}`);
    };
    git("init", "--quiet", "--initial-branch=dev");
    git("config", "commit.gpgsign", "false");
    commit("base.txt", "1");
    git("tag", "v1");
    git("checkout", "--quiet", "-b", "fix/x");
    commit("change.txt", "2");
    git("checkout", "--quiet", "dev");
    commit("later.txt", "3");
    git("checkout", "--quiet", "fix/x");
    return { directory, git };
  }

  function create(directory) {
    return createCandidate({
      repository: directory,
      directory: join(root, "origin.git"),
      baseRef: "dev",
      baseRevision: "dev",
      pullNumber: 7,
    });
  }

  it("merges the head into the moved base, as GitHub does, and touches no local ref", () => {
    const { directory, git } = repository();
    const before = git("for-each-ref");
    const identity = create(directory);
    const origin = gitIn(join(root, "origin.git"));
    expect(origin("show", "-s", "--format=%P", identity.candidate)).toBe(
      `${identity.base} ${identity.head}`,
    );
    expect(origin("ls-tree", "--name-only", identity.candidate).split("\n")).toEqual([
      "base.txt",
      "change.txt",
      "later.txt",
    ]);
    expect(identity.paths).toEqual(["change.txt"]);
    expect(git("for-each-ref")).toBe(before);
  });

  it.each([["0"], [undefined]])("checks the candidate out with fetch-depth %s", async (depth) => {
    const { directory } = repository();
    const identity = create(directory);
    sealOrigin(join(root, "origin.git"));
    rmSync(directory, { recursive: true });
    const steps = [
      { uses: "actions/checkout@x", with: { "fetch-depth": depth ?? "1" } },
      { run: `test "$(git rev-parse HEAD)" = ${identity.candidate}; test -f later.txt` },
      { run: `test "$(git rev-list --count HEAD)" -eq ${depth === "0" ? "4" : "1"}` },
    ];
    const result = await runJob(specOf(steps, { sha: identity.candidate }));
    expect(outcomes(result)).toEqual(["success", "success", "success"]);
  });

  it("empties the workspace first, but keeps a prepared install", async () => {
    const { directory } = repository();
    const { candidate } = create(directory);
    const left = join(root, "workspace", "node_modules", "left");
    const spec = specOf([{ uses: "actions/checkout@x" }], { sha: candidate });
    mkdirSync(left, { recursive: true });
    await runJob({ ...spec, prepared: true });
    expect(existsSync(left)).toBe(true);
    rmSync(join(root, "workspace", ".git"), { recursive: true });
    await runJob(spec);
    expect(existsSync(left)).toBe(false);
  });

  it("leaves the developer's repository alone when git runs it as a hook", () => {
    const { directory, git } = repository();
    const before = [git("config", "--list", "--local"), git("show-ref")];
    process.env.GIT_DIR = join(directory, ".git");
    try {
      create(directory);
    } finally {
      delete process.env.GIT_DIR;
    }
    expect([git("config", "--list", "--local"), git("show-ref")]).toEqual(before);
    expect(git("rev-parse", "--is-bare-repository")).toBe("false");
  });

  it("refuses a base that GitHub has already left behind", () => {
    const { directory, git } = repository();
    const clone = join(root, "clone");
    execFileSync(resolveHostExecutable("git"), ["clone", "--quiet", directory, clone]);
    expect(currentBase(clone, "dev")).toBe(git("rev-parse", "dev"));
    git("checkout", "--quiet", "dev");
    git("commit", "--quiet", "--allow-empty", "-m", "moved");
    expect(() => currentBase(clone, "dev")).toThrow("git fetch origin dev");
  });

  it("refuses uncommitted changes, a conflict and a shallow clone with a clear instruction", () => {
    const { directory, git } = repository();
    writeFileSync(join(directory, "open.txt"), "x");
    expect(() => create(directory)).toThrow("uncommitted changes");
    rmSync(join(directory, "open.txt"));
    writeFileSync(join(directory, "later.txt"), "other");
    git("add", ".");
    git("commit", "--quiet", "-m", "conflict");
    expect(() => create(directory)).toThrow("conflicts with its base");
    const shallow = join(root, "shallow");
    execFileSync(resolveHostExecutable("git"), [
      "clone",
      "--quiet",
      "--depth=1",
      `file://${directory}`,
      shallow,
    ]);
    expect(() => create(shallow)).toThrow("shallow");
    expect(readFileSync(join(directory, "later.txt"), "utf8")).toBe("other");
  });
});
