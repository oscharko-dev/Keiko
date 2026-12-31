// A proof from our Mac is made only from what the host observed, and accepted only for exactly what
// it says; everything else covers nothing.

import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, posix as posixPath } from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { expressionScope, interpolate } from "../lib/ci-local/expressions.mjs";
import { CLONE, Guest, leaseAddress, macAddress } from "../lib/mac-proof/guest.mjs";
import { jobPlan } from "../lib/mac-proof/job.mjs";
import { pinnedParser } from "../lib/mac-proof/yaml.mjs";
import { main as runProof, publicAddress, stepScript, running } from "../run-mac-proof.mjs";
import { publish, pushRefs, signText, storeCommit } from "../sign-mac-proof.mjs";
import {
  git as verifierGit,
  inspect,
  definitionDigest,
  judge,
  main,
  NAMESPACE,
  proofRef,
  REGISTER_PATH,
  WORKFLOW_PATH,
  guardedChange,
  releasesVersion,
} from "../verify-mac-proof.mjs";

// Counted, not replaced: a log that is opened and never closed is seen only here.
vi.mock("node:child_process", async (original) => {
  const childProcess = await original();
  return { ...childProcess, execFileSync: vi.fn(childProcess.execFileSync) };
});
vi.mock("node:fs", async (original) => {
  const fs = await original();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});

const ROOT = resolve(import.meta.dirname, "..", "..");
const CHECK = "mac-arm64-secure-read";
const OTHER = "mac-arm64-second";
const JOB = "portable-secure-read";
const GUEST = { macos: "27.3.1", clt: "clang 21" };
const NOW = Date.parse("2026-12-22T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PASSED = [{ name: "compile", outcome: "success" }];

const WORKFLOW = `name: CI
env:
  WORKFLOW_WIDE: one
jobs:
  other:
    runs-on: ubuntu-latest
    steps:
      - run: echo other
  mac-proof:
    runs-on: ubuntu-latest
    steps:
      - run: echo verify
  portable-secure-read:
    needs: [mac-proof]
    strategy:
      matrix:
        include:
          - platform_target: linux-x64
            runner: ubuntu-latest
          - platform_target: macos-arm64
            runner: macos-26
    runs-on: \${{ matrix.runner }}
    timeout-minutes: 10
    env:
      PROVEN: \${{ matrix.platform_target == 'macos-arm64' && contains(needs.mac-proof.outputs.covered, '"mac-arm64-secure-read"') }}
    steps:
      - uses: actions/checkout@0000000
      - uses: actions/setup-node@0000000
        with:
          node-version: "26.13.1"
      - name: Proven on our Mac
        if: env.PROVEN == 'true'
        run: exit 1
      - name: windows only
        if: runner.os == 'Windows'
        run: exit 1
      - name: candidate
        if: env.PROVEN != 'true'
        run: test -z "$(git status --porcelain --untracked-files=all)"
      - name: compile
        if: env.PROVEN != 'true'
        env:
          TARGET: \${{ matrix.platform_target }}
        run: |
          test "$TARGET" = macos-arm64
          test "$(cat src/result.txt)" = green || { echo "result is not green"; exit 1; }
      - name: after
        if: env.PROVEN != 'true'
        run: |
          node -e 'process.exit(process.env.GITHUB_SHA.length === 40 ? 0 : 1)'

  # The comment of the next job.
  last:
    runs-on: ubuntu-latest
    steps:
      - run: echo last
`;

// The verifier calls git at its POSIX path, and shell scripts stand in for the Mac's commands.
const posix = describe.skipIf(process.platform === "win32");

let root;
let work;
let key;
let register;

const raw = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const git = (cwd, ...args) => raw(cwd, ...args).trim();

function write(file, content) {
  mkdirSync(dirname(join(work, file)), { recursive: true });
  writeFileSync(join(work, file), content);
}

function commit(file, content) {
  write(file, content);
  git(work, "add", "-A");
  git(work, "commit", "-qm", file);
  return git(work, "rev-parse", "HEAD");
}

const PARSER_URL = "https://registry.npmjs.org/yaml/-/yaml-0.0.0-test.tgz";

/** A release of the parser as the registry would serve it, standing in front of the real one. */
function parserArchive() {
  const archive = join(root, "parser.tgz");
  if (existsSync(archive)) return archive;
  const dist = join(root, "parser", "package", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "..", "package.json"), "{}");
  const real = createRequire(import.meta.url).resolve("yaml");
  writeFileSync(join(dist, "index.js"), `exports.parse = require(${JSON.stringify(real)}).parse;`);
  execFileSync("tar", ["-czf", archive, "-C", join(root, "parser"), "package"]);
  return archive;
}

function parserLock(archive, url = PARSER_URL) {
  const integrity = `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}`;
  return JSON.stringify({ packages: { "node_modules/yaml": { resolved: url, integrity } } });
}

function newKey(name) {
  const path = join(root, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  return { path, public: readFileSync(`${path}.pub`, "utf8").trim() };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mac-proof-")));
  work = join(root, "work");
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git(origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
  execFileSync("git", ["init", "-q", "-b", "dev", work]);
  for (const [name, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
  ]) {
    git(work, "config", name, value);
  }
  git(work, "remote", "add", "origin", origin);
  key = newKey("key");
  const entry = { job: JOB, leg: { platform_target: "macos-arm64" }, macos: "27." };
  register = {
    maxAgeHours: 24,
    signers: [key.public],
    checks: [
      { id: CHECK, ...entry, steps: ["compile"] },
      { id: OTHER, ...entry, steps: ["compile"] },
    ],
  };
  write(WORKFLOW_PATH, WORKFLOW);
  write("src/result.txt", "green\n");
  write("package-lock.json", parserLock(parserArchive()));
  commit(REGISTER_PATH, JSON.stringify(register));
  git(work, "push", "-q", "origin", "dev");
});

afterEach(() => {
  vi.restoreAllMocks();
  // Restoring leaves the history of this stand-alone mock: a test must see only its own streams.
  createWriteStream.mockClear();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Checks out the merge of `head` onto `base`, as a pull request run does. */
function mergeOnto(base, head) {
  git(work, "checkout", "-q", "--detach", base);
  git(work, "merge", "-q", "--no-ff", "--no-edit", head);
}

/** A pull request commit on its own branch, pushed and merged onto dev. */
function pullRequest(change = () => commit("src/change.txt", "change"), target = "dev") {
  git(work, "checkout", "-q", target);
  const base = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-qB", "feature");
  change();
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "-qf", "origin", "feature");
  mergeOnto(base, head);
  return { base, head, tree: git(work, "rev-parse", "HEAD^{tree}") };
}

const touching = (file, content = "x") => pullRequest(() => commit(file, content));
const changingWorkflow = (from, to) => touching(WORKFLOW_PATH, WORKFLOW.replace(from, to));

const coveredChecks = (options) => inspect(options).covered;

const covered = (pr, now = NOW + HOUR) =>
  coveredChecks({ base: pr.base, cwd: work, now, log: () => undefined });

/** What an honest run of the merge commit would state. */
function statementFor(pr, change = {}) {
  const workflow = raw(work, "show", `${pr.tree}:${WORKFLOW_PATH}`);
  return {
    schema: 2,
    check: CHECK,
    tree: pr.tree,
    definition: definitionDigest(workflow, register.checks[0]),
    guest: GUEST,
    result: "success",
    steps: PASSED,
    at: new Date(NOW).toISOString(),
    ...change,
  };
}

function publishText(pr, text, { check = CHECK, signature = signText(text, key.path) } = {}) {
  publish(work, { tree: pr.tree, check, text, signature });
}

const sign = (pr, change = {}, options = {}) =>
  publishText(pr, JSON.stringify(statementFor(pr, change)), options);

function moveDev(file, content) {
  git(work, "checkout", "-q", "dev");
  commit(file, content);
  git(work, "push", "-q", "origin", "dev");
}

posix("a proof that answers", () => {
  it("covers the named check for the tree it was made for", () => {
    const pr = pullRequest();
    sign(pr);
    expect(covered(pr)).toEqual([CHECK]);
    sign(pr, { check: OTHER }, { check: OTHER });
    expect(covered(pr)).toEqual([CHECK, OTHER]);
  });

  it("covers a change of the code under test, the scripts it runs included", () => {
    const pr = touching("scripts/qualify-portable-secure-read.mjs");
    sign(pr);
    expect(covered(pr)).toEqual([CHECK]);
  });

  it("allows the clocks to differ by five minutes and no more", () => {
    const pr = pullRequest();
    sign(pr);
    expect(covered(pr, NOW - 4 * MINUTE)).toEqual([CHECK]);
    expect(covered(pr, NOW - 6 * MINUTE)).toEqual([]);
    expect(covered(pr, NOW + 23 * HOUR)).toEqual([CHECK]);
    expect(covered(pr, NOW + 25 * HOUR)).toEqual([]);
  });

  it("asks no git and no ssh-keygen found on the PATH", () => {
    const pr = pullRequest();
    sign(pr);
    sign(pr, { check: OTHER }, { check: OTHER, signature: "forged" });
    for (const name of ["git", "ssh-keygen"]) {
      const file = join(root, "bin", name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, 0o755);
    }
    vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH}`);
    expect(covered(pr)).toEqual([CHECK]);
  });

  it("is published although a pre-push hook refuses everything", () => {
    const pr = pullRequest();
    const hook = join(root, "hooks", "pre-push");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    git(work, "config", "core.hooksPath", dirname(hook));
    sign(pr);
    expect(covered(pr)).toEqual([CHECK]);
  });
});

posix("several refs in one push", () => {
  it("are all taken or none", () => {
    // A lock left in the repository refuses exactly one of the two refs.
    const locked = join(root, "origin.git", "refs", "mac-proofs", "no", "b.lock");
    mkdirSync(dirname(locked), { recursive: true });
    writeFileSync(locked, "");
    const stored = storeCommit(work, { x: "x" }, "two refs");
    const refs = { "refs/mac-proofs/yes/a": stored, "refs/mac-proofs/no/b": stored };
    expect(() => pushRefs(work, refs)).toThrow();
    expect(git(work, "ls-remote", "origin", "refs/mac-proofs/*")).toBe("");
  });

  it("go to the origin of the folder, whatever repository GIT_DIR names", () => {
    const other = join(root, "other.git");
    execFileSync("git", ["init", "-q", "--bare", other]);
    vi.stubEnv("GIT_DIR", other);
    pushRefs(work, { "refs/mac-proofs/own/a": storeCommit(work, { x: "x" }, "own folder") });
    vi.unstubAllEnvs();
    expect(git(work, "ls-remote", "origin", "refs/mac-proofs/*")).toContain(
      "refs/mac-proofs/own/a",
    );
  });
});

posix("the signer's git", () => {
  it("stores a proof without advice on the operator's screen", () => {
    // Its stderr is the operator's terminal, so a process of its own shows what would be read there.
    const script = `
      const [work, signer] = process.argv.slice(1);
      const { pushRefs, storeCommit } = await import(signer);
      pushRefs(work, { "refs/mac-proofs/quiet/a": storeCommit(work, { x: "x" }, "quiet") });`;
    const signer = pathToFileURL(join(ROOT, "scripts", "sign-mac-proof.mjs")).href;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, work, signer], {
      encoding: "utf8",
      // A developer's own setting that hides the advice would hide the failure too.
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(run.status).toBe(0);
    expect(run.stderr).not.toMatch(/graft/iu);
  });
});

posix("the verifier's git", () => {
  it("ends a fetch that hangs, and no other command", () => {
    vi.mocked(execFileSync).mockClear();
    verifierGit(["rev-parse", "HEAD"], work);
    verifierGit(["fetch", "--quiet", "origin", "dev"], work);
    const timeouts = vi.mocked(execFileSync).mock.calls.map(([, , options]) => options.timeout);
    expect(timeouts).toEqual([undefined, 60_000]);
  });
});

posix("what covers nothing", () => {
  it("no proof, a proof of another tree, and one copied to the ref of this tree", () => {
    const first = pullRequest();
    expect(covered(first)).toEqual([]);
    sign(first);
    git(work, "fetch", "-q", "origin", proofRef(first.tree, CHECK));
    const copy = git(work, "rev-parse", "FETCH_HEAD");
    const pr = touching("src/more.txt");
    expect(covered(pr)).toEqual([]);
    git(work, "push", "-q", "origin", `${copy}:${proofRef(pr.tree, CHECK)}`);
    expect(covered(pr)).toEqual([]);
  });

  it("a foreign key, and a signature made for another purpose", () => {
    const pr = pullRequest();
    const text = JSON.stringify(statementFor(pr));
    publishText(pr, text, { signature: signText(text, newKey("foreign").path) });
    expect(covered(pr)).toEqual([]);
    const file = join(root, "other.json");
    writeFileSync(file, text);
    expect(NAMESPACE).not.toBe("file");
    execFileSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key.path, "-n", "file", file]);
    publishText(pr, text, { signature: readFileSync(`${file}.sig`, "utf8") });
    expect(covered(pr)).toEqual([]);
    publishText(pr, text);
    expect(covered(pr)).toEqual([CHECK]);
  });

  it.each([
    ["a registered step that did not run", { steps: [{ name: "other", outcome: "success" }] }],
    ["a registered step that was skipped", { steps: [{ name: "compile", outcome: "skipped" }] }],
    ["a failed step", { steps: [...PASSED, { name: "x", outcome: "failure" }] }],
    ["a step without outcome", { steps: [...PASSED, { name: "x" }] }],
    ["no steps", { steps: undefined }],
    ["another format", { schema: 1 }],
    ["a result that is not success", { result: "partial" }],
    ["another check", { check: OTHER }],
    ["no time", { at: undefined }],
    ["another definition of the job", { definition: "0".repeat(64) }],
    ["another macOS", { guest: { macos: "26.7.3" } }],
  ])("a signed statement with %s", (_, change) => {
    const pr = pullRequest();
    sign(pr);
    expect(covered(pr)).toEqual([CHECK]);
    sign(pr, change);
    expect(covered(pr)).toEqual([]);
  });

  it("a text that is not JSON, although signed", () => {
    const pr = pullRequest();
    publishText(pr, "nonsense");
    expect(covered(pr)).toEqual([]);
  });

  it("a register that names no step, no macOS, no signer, or not the check", () => {
    const text = JSON.stringify(statementFor(pullRequest()));
    const proof = { text, signature: signText(text, key.path) };
    const { tree, definition } = JSON.parse(text);
    const judgedWith = (change, check, given) => {
      const changed = { ...register, checks: [{ ...register.checks[0], ...change }] };
      return judge({ register: changed, check, proof: given, tree, definition, now: NOW }).reason;
    };
    const reason = (change, check = CHECK) => judgedWith(change, check, proof);
    // What can never count is named before the proof is looked at, so nothing waits for it.
    const unsigned = (change) => judgedWith(change, CHECK, undefined);
    const absent = { steps: [] };
    expect([unsigned(absent), unsigned({ macos: undefined })]).toEqual([
      reason(absent),
      reason({ macos: undefined }),
    ]);
    expect(reason({})).toBeUndefined();
    expect(reason({ steps: [] })).toContain("no step");
    expect(reason({ macos: undefined })).toContain("no macOS");
    // Every version starts with the empty text, so it would name no macOS at all.
    expect(reason({ macos: "" })).toContain("no macOS");
    expect(reason({}, "nothing")).toContain("not registered");
    const none = { ...register, signers: [] };
    // Nothing to wait for either: no proof can ever count without a key.
    expect(
      judge({ register: none, check: CHECK, proof: undefined, tree, definition, now: NOW }).reason,
    ).toContain("key");
    const judged = judge({ register: none, check: CHECK, proof, tree, definition, now: NOW });
    expect(judged.reason).toContain("key");
  });
});

// What the deciding job writes for the checkout in `work`, by the verifier's own entry point.
function decidedBy(pr, event) {
  const output = join(root, "decided");
  rmSync(output, { force: true });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const environment = { GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: event };
  const clock = { now: () => NOW + HOUR, pause: () => undefined };
  main(["--base", pr.base], work, environment, clock);
  const lines = readFileSync(output, "utf8").trim().split("\n");
  return Object.fromEntries(lines.map((line) => line.split("=")));
}

// Who answers the Apple Silicon leg, computed by the expressions of the real ci.yml.
function answeringMachine(event, outputs = {}) {
  const { jobs } = parse(readFileSync(join(ROOT, WORKFLOW_PATH), "utf8"));
  const scope = expressionScope({ github: { event_name: event }, steps: { decide: { outputs } } });
  // The register of the real check carries its own ID; the test repository uses the same one.
  const ours = String(interpolate(jobs["mac-proof"].outputs.ours, scope));
  const leg = expressionScope({
    matrix: { platform_target: "macos-arm64", runner: "macos-26" },
    github: { event_name: event, base_ref: "dev", ref: "refs/heads/dev" },
    needs: {
      "mac-proof": { result: "success", outputs: { ours } },
      "verified-tree": { outputs: {} },
    },
  });
  return interpolate(jobs["portable-secure-read"]["runs-on"], leg);
}

posix("after a merge, a proof answers only while it counts", () => {
  const squashed = (pr) => {
    git(work, "checkout", "-q", "--detach", pr.base);
    git(work, "merge", "-q", "--squash", pr.head);
    git(work, "commit", "-qm", "squash");
  };
  const ofDev = (pr) => answeringMachine("push", decidedBy(pr, "push"));
  const merged = () => {
    const pr = touching("src/change.txt");
    sign(pr);
    return pr;
  };
  const registered = (signers) => moveDev(REGISTER_PATH, JSON.stringify({ ...register, signers }));

  it("lets our Mac answer while key and signer stand", () => {
    const pr = merged();
    squashed(pr);
    expect(ofDev(pr)).toBe("ubuntu-latest");
  });

  it.each([
    ["its key was removed", () => []],
    ["another signer is registered", () => [newKey("other").public]],
  ])("routes a refused proof to the nightly control once %s", (_, signers) => {
    const pr = merged();
    registered(signers());
    squashed(pr);
    expect(decidedBy(pr, "push").covered).toBe("[]");
    expect(ofDev(pr)).toBe("ubuntu-latest");
  });

  it("defers to nightly control without a proof and after the switch is off", () => {
    const pr = touching("src/change.txt");
    squashed(pr);
    expect(ofDev(pr)).toBe("ubuntu-latest");
    // `mac-proof` is skipped by the switch, so it says nothing.
    expect(answeringMachine("push")).toBe("ubuntu-latest");
  });

  const ofPullRequest = (pr) => answeringMachine("pull_request", decidedBy(pr, "pull_request"));

  it("checks a signed measurement when present and routes a pending proof to the Linux summary", () => {
    const pr = pullRequest();
    expect(ofPullRequest(pr)).toBe("ubuntu-latest");
    sign(pr);
    expect(ofPullRequest(pr)).toBe("ubuntu-latest");
  });

  it.each([
    ["its proof is refused", () => ({ signature: signText("another text", key.path) })],
    [
      "dev no longer registers the check",
      () => {
        const checks = register.checks.slice(1);
        moveDev(REGISTER_PATH, JSON.stringify({ ...register, checks }));
        return {};
      },
    ],
  ])("defers the measurement to nightly control once %s", (_, spoil) => {
    const pr = pullRequest();
    const options = spoil();
    git(work, "checkout", "-q", "--detach", pr.base);
    git(work, "merge", "-q", "--no-ff", pr.head, "-m", "merge");
    if (options.signature !== undefined) sign(pr, {}, options);
    expect(ofPullRequest(pr)).toBe("ubuntu-latest");
  });
});

posix("a release", () => {
  const release = () => {
    commit("package.json", JSON.stringify({ version: "1.0.0" }));
    git(work, "push", "-q", "origin", "dev");
    return pullRequest(() => commit("package.json", JSON.stringify({ version: "1.1.0" })));
  };

  it("is answered like any change, so that it waits for no hosted Mac", () => {
    const pr = release();
    sign(pr);
    expect(covered(pr)).toEqual([CHECK]);
  });

  it("is signed", async () => {
    const { code } = await prove(release());
    expect(code).toBe(0);
    expect(proofRefs()).not.toBe("");
  });
});

posix("a check that a release runs on a hosted Mac", () => {
  const release = () => {
    register.checks[1].hostedRelease = true;
    commit(REGISTER_PATH, JSON.stringify(register));
    commit("package.json", JSON.stringify({ version: "1.0.0" }));
    git(work, "push", "-q", "origin", "dev");
    return pullRequest(() => commit("package.json", JSON.stringify({ version: "1.1.0" })));
  };

  it("is not waited for on a release without a proof, while another check still is", () => {
    expect(decidedBy(release(), "pull_request").open).toBe(JSON.stringify([CHECK]));
  });

  it("is not covered for a release, while another check still is", () => {
    const pr = release();
    sign(pr);
    sign(pr, { check: OTHER }, { check: OTHER });
    expect(covered(pr)).toEqual([CHECK]);
  });

  it("is covered for any other change", () => {
    register.checks[1].hostedRelease = true;
    commit(REGISTER_PATH, JSON.stringify(register));
    commit("package.json", JSON.stringify({ version: "1.0.0" }));
    git(work, "push", "-q", "origin", "dev");
    const pr = pullRequest();
    sign(pr, { check: OTHER }, { check: OTHER });
    expect(covered(pr)).toEqual([OTHER]);
  });

  it("reserves release smoke for nightly control and the release gate", async () => {
    const pr = release();
    const { code, text } = await prove(pr, machine(), ["--key", key.path, "--check", OTHER]);
    expect(code).toBe(2);
    expect(text).toContain("nightly control or the release gate measures the release on GitHub");
    expect(proofRefs()).toBe("");
  });
});

posix("the wait for a proof", () => {
  const WAIT = ["--await", CHECK, "--wait-minutes", "5"];

  /** Runs the verifier as the deciding job does, on a clock that only its pauses move. */
  function waiting(pr, args = WAIT, arrive = () => undefined) {
    let time = Date.now();
    let pauses = 0;
    const clock = {
      now: () => time,
      pause: (ms) => {
        time += ms;
        pauses += 1;
        arrive(pauses);
      },
    };
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));
    const output = join(root, "output");
    rmSync(output, { force: true });
    const environment = { GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "pull_request" };
    const code = main(["--base", pr.base, ...args], work, environment, clock);
    return { code, pauses, output: readFileSync(output, "utf8"), text: lines.join("\n") };
  }

  const now = () => ({ at: new Date().toISOString() });

  it("ends as soon as the proof arrives", () => {
    const pr = pullRequest();
    const late = (pause) => {
      if (pause === 3) publishText(pr, JSON.stringify(statementFor(pr, now())));
    };
    const { code, pauses, output, text } = waiting(pr, WAIT, late);
    expect([code, pauses]).toEqual([0, 3]);
    expect(output).toBe(`covered=["${CHECK}"]\nopen=["${CHECK}","${OTHER}"]\n`);
    // Each question is logged once, not every half minute.
    expect(text.match(/proven on our Mac/gu)).toHaveLength(1);
  });

  it("gives up after the minutes it was given", () => {
    const { code, pauses, output } = waiting(pullRequest());
    expect([code, pauses]).toEqual([0, 10]);
    expect(output).toBe(`covered=[]\nopen=["${CHECK}","${OTHER}"]\n`);
  });

  it.each([
    ["no minutes", ["--await", CHECK, "--wait-minutes", "0"]],
    ["no check to wait for", ["--wait-minutes", "5"]],
    ["minutes that are no number", ["--await", CHECK, "--wait-minutes", "soon"]],
    ["a check the register does not have", ["--await", "other", "--wait-minutes", "5"]],
  ])("does not wait with %s", (_, args) => {
    expect(waiting(pullRequest(), args).pauses).toBe(0);
  });

  it("waits on when the repository cannot be reached for a moment", () => {
    const pr = pullRequest();
    const address = git(work, "remote", "get-url", "origin");
    const late = (pause) => {
      if (pause === 1) git(work, "remote", "set-url", "origin", join(root, "nowhere"));
      if (pause === 3) {
        git(work, "remote", "set-url", "origin", address);
        publishText(pr, JSON.stringify(statementFor(pr, now())));
      }
    };
    expect(waiting(pr, WAIT, late)).toMatchObject({
      pauses: 3,
      output: `covered=["${CHECK}"]\nopen=["${CHECK}","${OTHER}"]\n`,
    });
  });

  it("does not wait where no proof could count", () => {
    const pr = changingWorkflow("echo other", "echo changed");
    expect(waiting(pr)).toMatchObject({
      pauses: 0,
      output: "covered=[]\nopen=[]\n",
    });
  });

  it("waits for a fresh proof in place of one that is too old", () => {
    const pr = pullRequest();
    publishText(
      pr,
      JSON.stringify(statementFor(pr, { at: new Date(NOW - 48 * HOUR).toISOString() })),
    );
    const late = (pause) => {
      if (pause === 2) publishText(pr, JSON.stringify(statementFor(pr, now())));
    };
    expect(waiting(pr, WAIT, late)).toMatchObject({
      pauses: 2,
      output: `covered=["${CHECK}"]\nopen=["${CHECK}","${OTHER}"]\n`,
    });
  });

  it("reopens the full question when dev changes while the proof is absent", () => {
    const pr = pullRequest();
    const revoke = (pause) => {
      if (pause === 2)
        moveDev(WORKFLOW_PATH, WORKFLOW.replace("timeout-minutes: 10", "timeout-minutes: 11"));
    };
    expect(waiting(pr, WAIT, revoke)).toMatchObject({ pauses: 2, output: "covered=[]\nopen=[]\n" });
  });

  it("waits one hour at most, whatever minutes it was given", () => {
    const args = ["--await", CHECK, "--wait-minutes", "Infinity"];
    expect(waiting(pullRequest(), args).pauses).toBe(120);
  });

  it("leaves open only what a proof answers or can still come for", () => {
    const pr = pullRequest();
    publishText(pr, JSON.stringify(statementFor(pr, now())), {
      signature: signText("another text", key.path),
    });
    // The refused check is not open; the other one is still without a proof.
    expect(waiting(pr).output).toBe(`covered=[]\nopen=["${OTHER}"]\n`);
  });

  it("does not wait for a proof that is there and refused", () => {
    const pr = pullRequest();
    publishText(pr, JSON.stringify(statementFor(pr, now())), {
      signature: signText("another text", key.path),
    });
    expect(waiting(pr).pauses).toBe(0);
  });
});

posix("the version of a change", () => {
  const versioned = (version) => {
    commit("package.json", JSON.stringify({ version }));
    return git(work, "rev-parse", "HEAD");
  };

  it("counts as another one when it cannot be read", () => {
    expect(releasesVersion("HEAD", "HEAD", work)).toBe(true);
  });

  it.each([
    ["the commit", "HEAD"],
    ["the package.json blob", "HEAD:package.json"],
  ])("is read as stored, although git replace hides %s", (_name, object) => {
    const base = versioned("1.0.0");
    const head = versioned("1.1.0");
    const before = object.replace("HEAD", base);
    git(work, "replace", git(work, "rev-parse", object), git(work, "rev-parse", before));
    expect(git(work, "show", `${head}:package.json`)).toContain("1.0.0");
    expect(releasesVersion(base, head, work)).toBe(true);
  });
});

posix("a change to the check itself", () => {
  // The first three keep dev's text of the job where a reader of single blocks would look for it.
  it.each([
    ["a quoted key that adds variables", "jobs:\n", '"env":\n  NODE_OPTIONS: "--x"\njobs:\n'],
    ["a renamed job behind a copy", "  portable-secure-read:\n", '  "portable-secure-read":\n'],
    ["a step hidden behind a carriage return", "  # The comment", "  # note\r      - run: x\n  #"],
    ["another job", "echo other", "echo changed"],
    ["a step of the job", 'test "$TARGET" = macos-arm64', "true"],
    ["the job that accepts proofs", "echo verify", "echo covered"],
  ])("is never covered: %s", (_, from, to) => {
    const pr = changingWorkflow(from, to);
    // Signed for the definition the change itself states.
    sign(pr);
    mergeOnto(pr.base, pr.head);
    expect(covered(pr)).toEqual([]);
  });

  it.each([
    REGISTER_PATH,
    "Docs/QA/mac-proof.json",
    "scripts/verify-mac-proof.mjs",
    "scripts/sign-mac-proof.mjs",
    "scripts/Run-Mac-Proof.mjs",
    "scripts/lib/mac-proof/guest.mjs",
    "scripts/lib/ci-local/expressions.mjs",
    "scripts/lib/ci-local/node-release.mjs",
    ".github/actions/x/action.yml",
  ])("is never covered: %s", (file) => {
    const content = file === REGISTER_PATH ? JSON.stringify({ ...register, x: 1 }) : "x";
    const pr = touching(file, content);
    sign(pr);
    expect(covered(pr)).toEqual([]);
  });

  it("prints a path as text, so it cannot write a workflow command", () => {
    const pr = touching(".github/actions/x\n::warning ::from a file name");
    const lines = [];
    coveredChecks({ base: pr.base, cwd: work, log: (line) => lines.push(line) });
    expect(lines.join("\n")).not.toMatch(/^::/mu);
  });
});

posix("what dev has now counts", () => {
  const changed = (own, part) => ({
    ...own,
    checks: [{ ...own.checks[0], ...part }, ...own.checks.slice(1)],
  });

  it.each([
    ["the key", (own) => ({ ...own, signers: [] })],
    ["the check", (own) => ({ ...own, checks: own.checks.slice(1) })],
    ["a required step", (own) => changed(own, { steps: ["compile", "One more"] })],
    ["the macOS version", (own) => changed(own, { macos: "99." })],
    ["the age it allows", (own) => ({ ...own, maxAgeHours: 1e-9 })],
    ["any age", (own) => ({ ...own, maxAgeHours: undefined })],
  ])("dev has since taken %s from the register", (_, change) => {
    const pr = pullRequest();
    sign(pr);
    expect(covered(pr)).toEqual([CHECK]);
    moveDev(REGISTER_PATH, JSON.stringify(change(register)));
    mergeOnto(pr.base, pr.head);
    expect(covered(pr)).toEqual([]);
  });

  it("not a register the pull request's base still had", () => {
    const pr = pullRequest();
    sign(pr);
    moveDev(WORKFLOW_PATH, WORKFLOW.replace("timeout-minutes: 10", "timeout-minutes: 11"));
    mergeOnto(pr.base, pr.head);
    expect(covered(pr)).toEqual([]);
  });

  it("the head itself instead of its merge, or a base it was not merged onto", () => {
    const stale = git(work, "rev-parse", "HEAD");
    moveDev("src/other.txt", "dev moves on");
    const pr = touching("src/change.txt");
    sign(pr);
    const lines = [];
    const log = (line) => lines.push(line);
    expect(coveredChecks({ base: stale, cwd: work, now: NOW + HOUR, log })).toEqual([]);
    expect(lines).toEqual(["No proof is accepted: HEAD is not a merge onto that base."]);
    git(work, "checkout", "-q", "--detach", pr.head);
    expect(covered(pr)).toEqual([]);
  });

  it("in a push run of dev, one commit on the previous dev answers like its merge did", () => {
    const pr = touching("src/change.txt");
    sign(pr);
    git(work, "checkout", "-q", "--detach", pr.base);
    git(work, "merge", "-q", "--squash", pr.head);
    git(work, "commit", "-qm", "squash");
    const squashed = { base: pr.base, cwd: work, now: NOW + HOUR, log: () => undefined };
    expect(coveredChecks({ ...squashed, pushed: true })).toEqual([CHECK]);
    // A pull request run never accepts it, and a push run accepts no merge and no other parent.
    expect(coveredChecks(squashed)).toEqual([]);
    mergeOnto(pr.base, pr.head);
    expect(coveredChecks({ ...squashed, pushed: true })).toEqual([]);
    git(work, "checkout", "-q", "--detach", pr.head);
    commit("src/more.txt", "more");
    expect(coveredChecks({ ...squashed, pushed: true })).toEqual([]);
  });

  it("in a push run of dev, a merged change to the verification is answered under its own rules", () => {
    const pr = touching("scripts/verify-mac-proof.mjs");
    sign(pr);
    expect(inspect({ base: pr.base, cwd: work, now: NOW + HOUR, log: () => undefined })).toEqual({
      covered: [],
      pending: [],
    });
    git(work, "checkout", "-q", "--detach", pr.base);
    git(work, "merge", "-q", "--squash", pr.head);
    git(work, "commit", "-qm", "squash");
    const squashed = { base: pr.base, cwd: work, now: NOW + HOUR, log: () => undefined };
    expect(inspect({ ...squashed, pushed: true })).toEqual({
      covered: [CHECK],
      pending: [OTHER],
    });
  });

  it("says that a proof can count before there is one", () => {
    const pr = pullRequest();
    expect(inspect({ base: pr.base, cwd: work, now: NOW, log: () => undefined })).toEqual({
      covered: [],
      pending: [CHECK, OTHER],
    });
  });

  it("a base that does not belong to dev", () => {
    git(work, "checkout", "-qb", "release/own");
    commit("release.txt", "own branch");
    git(work, "push", "-q", "origin", "release/own");
    const pr = pullRequest(() => commit("src/change.txt", "change"), "release/own");
    sign(pr);
    expect(covered(pr)).toEqual([]);
    git(work, "push", "-qf", "origin", "release/own:dev");
    expect(covered(pr)).toEqual([CHECK]);
    expect(git(work, "rev-parse", "--is-shallow-repository")).toBe("false");
  });
});

posix("the verifier as the workflow runs it", () => {
  it("writes the covered checks, run as one copied file through a link", () => {
    const pr = pullRequest();
    publishText(pr, JSON.stringify(statementFor(pr, { at: new Date().toISOString() })));
    const copy = join(root, "copy.mjs");
    writeFileSync(copy, readFileSync(join(ROOT, "scripts", "verify-mac-proof.mjs")));
    symlinkSync(copy, join(root, "link.mjs"));
    const output = join(root, "output");
    execFileSync(process.execPath, [join(root, "link.mjs"), "--base", pr.base], {
      cwd: work,
      // Named, or the event of the run that tests this file would decide.
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "pull_request" },
    });
    expect(readFileSync(output, "utf8")).toBe(
      `covered=["${CHECK}"]\nopen=["${CHECK}","${OTHER}"]\n`,
    );
  });

  it.each([
    ["proven", true, 0],
    ["not proven", false, 1],
  ])("answers --require for a tree that is %s", (_, proven, status) => {
    const pr = pullRequest();
    if (proven) publishText(pr, JSON.stringify(statementFor(pr, { at: new Date().toISOString() })));
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));
    const args = ["--base", pr.base, "--require", CHECK];
    expect(main(args, work, { GITHUB_OUTPUT: join(root, "output") })).toBe(status);
    expect(
      lines.join("\n").includes("run the decision jobs again after signing the current tree"),
    ).toBe(!proven);
  });

  it("takes one pushed commit for a merge only when the run says it is a push", () => {
    const pr = pullRequest();
    publishText(pr, JSON.stringify(statementFor(pr, { at: new Date().toISOString() })));
    git(work, "checkout", "-q", "--detach", pr.base);
    git(work, "merge", "-q", "--squash", pr.head);
    git(work, "commit", "-qm", "squash");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const output = join(root, "output");
    for (const event of ["push", "pull_request"]) {
      main(["--base", pr.base], work, { GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: event });
    }
    expect(readFileSync(output, "utf8")).toBe(
      `covered=["${CHECK}"]\nopen=["${CHECK}","${OTHER}"]\ncovered=[]\nopen=[]\n`,
    );
  });

  it.each([[[]], [["--base", "abc1234"]]])("covers nothing with the arguments %j", (args) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const output = join(root, "output");
    expect(main(args, work, { GITHUB_OUTPUT: output })).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("covered=[]\nopen=[]\n");
  });
});

function program(name, script) {
  const file = join(root, "fake", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A stand-in for the Mac: the guest is a folder of its own, reached through a fake ssh. */
function machine({ ssh, vmtool = "exec sleep 600", release = {}, boot = "" } = {}) {
  const guest = join(root, "guest");
  mkdirSync(guest, { recursive: true });
  const node = join(root, "dist", "node-v26.13.1-test", "bin", "node");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, `#!/bin/sh\nexec ${process.execPath} "$@"\n`);
  chmodSync(node, 0o755);
  const archive = join(root, "node.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", join(root, "dist"), "node-v26.13.1-test"]);
  program("sw_vers", "echo 27.3.1");
  program("xcrun", "echo 'clang 21'");
  program("curl", `while [ "$1" != -o ]; do shift; done\ncp ${archive} "$2"`);
  const vm = join(root, "base");
  mkdirSync(vm, { recursive: true });
  writeFileSync(join(vm, "disk.img"), "disk");
  // The DHCP server of the Mac writes every byte of the address without its leading zero.
  const address = "$(printf %s \"$VM_MAC\" | sed -E 's/(^|:)0([0-9a-f])/\\1\\2/g')";
  const lease = `printf '{\\n\\tip_address=192.168.64.3\\n\\thw_address=1,%s\\n\\tlease=0x10\\n}\\n' "${address}" > ${join(root, "leases")}`;
  const shell = `HOME=${guest} PATH=${join(root, "fake")}:/usr/bin:/bin exec /bin/bash -s`;
  const tools = {
    ssh: program("ssh", ssh?.(shell) ?? shell),
    cp: "/bin/cp",
    cloneFlags: ["-R"],
    leases: join(root, "leases"),
    pollMs: 20,
    readyWithinMs: 5_000,
    running: () => false,
    fetch: (_url, target) => writeFileSync(target, readFileSync(parserArchive())),
    release: () => ({
      url: "https://nodejs.org/dist/v26.13.1/node.tar.gz",
      sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
      ...release,
    }),
  };
  return { tools, vm, vmtool: program("vmtool", `${boot}\n${lease}\n${vmtool}`) };
}

async function prove(
  pr,
  mac = machine(),
  extra = ["--key", key.path],
  checkout = "dev",
  folder = "",
) {
  if (checkout) git(work, "checkout", "-q", checkout);
  const lines = [];
  vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));
  vi.spyOn(console, "error").mockImplementation((line) => lines.push(line));
  const out = join(root, "out");
  const args = ["--head", pr.head, "--vm", mac.vm, "--vmtool", mac.vmtool, "--out", out];
  const argv = [...args, "--ssh-key", key.path, ...extra];
  const code = await runProof(argv, join(work, folder), mac.tools);
  const file = join(out, "result.json");
  const report = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  return { code, report, out, text: lines.join("\n") };
}

const proofRefs = () => git(work, "ls-remote", "origin", "refs/mac-proofs/*");

posix("one call for several checks", () => {
  const all = ["--key", "", "--check", "all"];
  const withKey = () => all.with(1, key.path);
  const reportOf = (out, id) => JSON.parse(readFileSync(join(out, id, "result.json"), "utf8"));
  // Every boot is a fresh clone of the base VM: nothing an earlier check left in the guest.
  const cloned = () => machine({ boot: `rm -rf ${join(root, "guest", "keiko-proof")}` });

  it("proves every registered check, each in a VM and a folder of its own", async () => {
    const { code, out, text } = await prove(pullRequest(), cloned(), withKey());
    expect(code, text).toBe(0);
    for (const id of [CHECK, OTHER]) {
      expect(reportOf(out, id)).toMatchObject({ check: id, result: "success", published: true });
    }
    expect(proofRefs()).toContain(`/${CHECK}`);
    expect(proofRefs()).toContain(`/${OTHER}`);
  });

  it("goes on after a check it cannot make, and says so with its exit status", async () => {
    register.checks[0].job = "missing";
    commit(REGISTER_PATH, JSON.stringify(register));
    git(work, "push", "-q", "origin", "dev");
    const { code, out, text } = await prove(pullRequest(), cloned(), withKey());
    expect(code).toBe(2);
    expect(text).toContain(`${CHECK}: NOT CHECKED: the workflow lacks the job of this check`);
    expect(reportOf(out, OTHER)).toMatchObject({ published: true });
  });

  it.each([
    ["the checkout", ""],
    ["a folder of it", "src"],
  ])(
    "signs nothing for several checks that would write into it, run from %s",
    async (_, folder) => {
      const mac = cloned();
      const running = vi.spyOn(mac.tools, "running");
      const extra = [...withKey(), "--out", join(work, "proof-out")];
      const pr = pullRequest();
      mkdirSync(join(work, folder), { recursive: true });
      const { code, text } = await prove(pr, mac, extra, "dev", folder);
      expect(code).toBe(2);
      expect(text).toContain("--out lies outside the checkout when several checks are signed");
      expect(running).not.toHaveBeenCalled();
      expect(proofRefs()).toBe("");
    },
  );

  it("takes all from the register of the checkout without a signature", async () => {
    const pr = pullRequest();
    git(work, "checkout", "-q", "-b", "own-register", "dev");
    const checks = register.checks.filter(({ id }) => id === CHECK);
    commit(REGISTER_PATH, JSON.stringify({ ...register, checks }));
    const extra = ["--no-sign", "--check", "all"];
    const { text } = await prove(pr, cloned(), extra, "own-register");
    expect(text).toContain(`${CHECK}: success for tree`);
    expect(text).not.toContain(OTHER);
  });

  it.each([
    ["a check outside --out", "../elsewhere"],
    ["a check without an id", undefined],
  ])("starts nothing when the register of the checkout names %s", async (_, id) => {
    const pr = pullRequest();
    git(work, "checkout", "-q", "-b", "strange-register", "dev");
    const checks = [...register.checks, { ...register.checks[0], id }];
    commit(REGISTER_PATH, JSON.stringify({ ...register, checks }));
    const mac = cloned();
    const running = vi.spyOn(mac.tools, "running");
    const extra = ["--no-sign", "--check", "all"];
    const { code, out, text } = await prove(pr, mac, extra, "strange-register");
    expect(code).toBe(2);
    expect(text).toContain("the register names a check whose id is not made of a-z, 0-9 and -");
    expect(running).not.toHaveBeenCalled();
    expect(existsSync(join(out, "..", "elsewhere"))).toBe(false);
  });

  it("answers 1 when one of the checks failed", async () => {
    const { code } = await prove(touching("src/result.txt", "red\n"), cloned(), withKey());
    expect(code).toBe(1);
    expect(proofRefs()).toBe("");
  });

  it("starts nothing for a name that is no check's", async () => {
    const extra = ["--no-sign", "--check", `${CHECK},../../elsewhere`];
    const { code, out, text } = await prove(pullRequest(), cloned(), extra);
    expect(code).toBe(2);
    expect(text).toContain("--check takes the ids of checks");
    expect(existsSync(join(out, CHECK))).toBe(false);
  });

  it("takes a list, and a red control for one check only", async () => {
    const pr = pullRequest();
    const list = ["--no-sign", "--check", `${CHECK},${OTHER}`];
    const listed = await prove(pr, cloned(), list);
    expect(listed.code).toBe(0);
    expect(reportOf(listed.out, OTHER)).toMatchObject({ result: "success", published: false });
    for (const named of [list, ["--no-sign", "--check", "all"]]) {
      const controlled = await prove(pr, cloned(), [...named, "--red-control"]);
      expect(controlled.code).toBe(2);
      expect(controlled.text).toContain("--red-control takes one check");
    }
  });
});

posix("a run in the VM", () => {
  it.each(["out", "vm", "vmtool", "ssh-key", "key"])(
    "starts nothing when --%s points outside the working, home and temporary folders",
    async (flag) => {
      const pr = pullRequest();
      const mac = machine();
      const running = vi.spyOn(mac.tools, "running");
      const sign = flag === "key" ? ["--key", key.path] : ["--no-sign"];
      const { code, text } = await prove(pr, mac, [...sign, `--${flag}`, "/proc/keiko-proof"]);
      expect(code).toBe(2);
      expect(text).toContain(`NOT CHECKED: --${flag} must lie in`);
      expect(running).not.toHaveBeenCalled();
      expect(proofRefs()).toBe("");
    },
  );

  it("publishes a green check that the verifier then accepts, and removes the VM", async () => {
    const pr = pullRequest();
    const log = join(root, "ssh.args");
    const mac = machine({ ssh: (shell) => `echo "$@" >> ${log}\n${shell}` });
    const { code, report, out } = await prove(pr, mac);
    expect(code).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("-F /dev/null -a -x -o IdentitiesOnly=yes");
    expect(report).toMatchObject({ result: "success", published: true, tree: pr.tree });
    expect(report.steps.map(({ name, outcome }) => `${name} ${outcome}`)).toEqual([
      "actions/checkout success",
      "actions/setup-node success",
      "Proven on our Mac skipped",
      "windows only skipped",
      "candidate success",
      "compile success",
      "after success",
    ]);
    mergeOnto(pr.base, pr.head);
    expect(covered(pr, Date.now())).toEqual([CHECK]);
    git(work, "fetch", "-q", "origin", proofRef(pr.tree, CHECK));
    expect(git(work, "log", "-1", "--format=%an %ae %cn", "FETCH_HEAD")).toBe(
      "keiko-mac-proof mac-proof@keiko.invalid keiko-mac-proof",
    );
    expect(readdirSync(out)).not.toContain(CLONE);
    expect(existsSync(`${mac.vm}.lock`)).toBe(false);
    // Every log of a VM is closed once the VM's pipes are.
    const logs = createWriteStream.mock.results
      .filter((_result, index) => String(createWriteStream.mock.calls[index][0]).endsWith("vm.log"))
      .map(({ value }) => value);
    expect(logs.length).toBeGreaterThan(0);
    await Promise.all(logs.map((log) => finished(log)));
  });

  it("never reads an exit 0 that comes after the time was up as success", async () => {
    // The program ends at once; its child holds the output open until after the time is up.
    const tools = { ssh: program("late-ssh", "sleep 2 &\nexit 0") };
    const guest = new Guest({ tools, base: root, directory: root, sshKey: key.path });
    const answer = await guest.run("true", { timeoutMs: 500 });
    expect(answer).toMatchObject({ expired: true, code: 255 });
  });

  it("waits for the VM's end although writing its process id failed", async () => {
    const mac = machine();
    const guest = new Guest({
      tools: { ...mac.tools, vmtool: mac.vmtool },
      base: mac.vm,
      directory: root,
      sshKey: key.path,
    });
    const lock = guest.takeLock.bind(guest);
    guest.takeLock = () => {
      lock();
      mkdirSync(join(guest.lock, "vm.pid"));
    };
    await expect(guest.start()).rejects.toThrow("EISDIR");
    await guest.stop();
    expect(guest.ran()).toBe(true);
  });

  it("ends after a VM tool that never started, although writing its process id failed", async () => {
    const mac = machine();
    const guest = new Guest({
      tools: { ...mac.tools, vmtool: join(root, "no-such-vmtool") },
      base: mac.vm,
      directory: root,
      sshKey: key.path,
    });
    const lock = guest.takeLock.bind(guest);
    guest.takeLock = () => {
      lock();
      mkdirSync(join(guest.lock, "vm.pid"));
    };
    await expect(guest.start()).rejects.toThrow("EISDIR");
    await guest.stop();
    expect(existsSync(guest.lock)).toBe(false);
    // Its file would be created some time later, also into a folder that is being removed.
    expect(createWriteStream).not.toHaveBeenCalledWith(join(root, "vm.log"));
  });

  it("signs nothing for a macOS the register does not name, and says so", async () => {
    const pr = pullRequest();
    const mac = machine();
    program("sw_vers", "echo 26.7.3");
    const { code, report, text } = await prove(pr, mac);
    expect(code).toBe(2);
    expect(text).toContain("the VM runs macOS 26.7.3, the register wants 27.");
    expect(report).toMatchObject({ result: "success", published: false });
    expect(proofRefs()).toBe("");
  });

  it("signs nothing when a step the register names did not run", async () => {
    register.checks[0].steps = ["compile", "a step the job lacks"];
    commit(REGISTER_PATH, JSON.stringify(register));
    git(work, "push", "-q", "origin", "dev");
    const { code, report, text } = await prove(pullRequest());
    expect(code).toBe(2);
    expect(text).toContain('the step "a step the job lacks" did not run; nothing was signed');
    expect(report).toMatchObject({ result: "success", published: false });
    expect(proofRefs()).toBe("");
  });

  it("still calibrates unsigned on another macOS", async () => {
    const pr = pullRequest();
    const mac = machine();
    program("sw_vers", "echo 26.7.3");
    const { code, report } = await prove(pr, mac, ["--no-sign"]);
    expect(code).toBe(0);
    expect(report).toMatchObject({ result: "success", published: false });
  });

  it("publishes nothing for a failed step, and skips what comes after it", async () => {
    const pr = touching("src/result.txt", "red\n");
    const { code, report } = await prove(pr);
    expect(code).toBe(1);
    expect(report.steps.slice(-2).map(({ outcome }) => outcome)).toEqual(["failure", "skipped"]);
    expect(proofRefs()).toBe("");
  });

  it("publishes nothing with --no-sign, also against an older base of dev", async () => {
    const older = git(work, "rev-parse", "HEAD");
    moveDev("src/newer.txt", "newer");
    const pr = pullRequest();
    const { code, report } = await prove(pr, machine(), ["--no-sign", "--base", older]);
    expect(code).toBe(0);
    expect(report).toMatchObject({ published: false, base: older });
    expect(proofRefs()).toBe("");
  });

  /** Registers a red control on dev whose patch changes `file` from `before` to `after`. */
  function registerControl(file, after, reason = "result is not green", step = "compile") {
    git(work, "checkout", "-q", "dev");
    const before = existsSync(join(work, file))
      ? readFileSync(join(work, file), "utf8")
      : undefined;
    write(file, after);
    git(work, "add", "-N", "-f", file);
    const patch = raw(work, "diff", "--", file);
    git(work, "reset", "-q", "--", file);
    if (before === undefined) rmSync(join(work, file));
    else writeFileSync(join(work, file), before);
    register.checks[0].redControl = { step, reason };
    write(REGISTER_PATH, JSON.stringify(register));
    commit(`docs/qa/mac-proof-controls/${CHECK}.patch`, patch);
    git(work, "push", "-q", "origin", "dev");
  }

  const CONTROL = ["--no-sign", "--red-control"];
  const outcomes = (report) => report.steps.slice(-3).map(({ outcome }) => outcome);

  it("damages the guest before its step only, and answers that the check went red", async () => {
    registerControl("src/result.txt", "red\n");
    const { code, report, text } = await prove(pullRequest(), machine(), CONTROL);
    expect([code, report.result, report.published]).toEqual([0, "control-red", false]);
    expect(outcomes(report)).toEqual(["success", "failure", "skipped"]);
    expect(report.redControl).toMatchObject({ step: "compile" });
    expect(text).toContain("went red as registered");
    expect(proofRefs()).toBe("");
  });

  it("reads the control of its own checkout, whatever repository GIT_DIR names", async () => {
    registerControl("src/result.txt", "red\n");
    const pr = pullRequest();
    // A real VM sees none of this machine's variables.
    const mac = machine({ ssh: (shell) => `unset GIT_DIR\n${shell}` });
    const other = join(root, "other.git");
    execFileSync("git", ["init", "-q", "--bare", other]);
    // Before the variable is set: this checkout belongs to the test, not to the runner.
    git(work, "checkout", "-q", "dev");
    vi.stubEnv("GIT_DIR", other);
    const { code, report } = await prove(pr, mac, CONTROL, "");
    expect([code, report?.result]).toEqual([0, "control-red"]);
  });

  it.each([
    ["the check stays green", "src/other.txt", "x\n", "result is not green"],
    ["it is red for another reason", "src/result.txt", "red\n", "another reason"],
  ])("fails the control when %s", async (_, file, after, reason) => {
    registerControl(file, after, reason);
    const { code, report, text } = await prove(pullRequest(), machine(), CONTROL);
    expect([code, report.result]).toEqual([1, "control-failed"]);
    expect(text).toContain("red control FAILED");
  });

  it("fails the control when the step prints the reason and then runs out of time", async () => {
    // Six seconds: the earlier steps answer at once, and `compile` prints its reason before it hangs.
    moveDev(WORKFLOW_PATH, WORKFLOW.replace("timeout-minutes: 10", "timeout-minutes: 0.1"));
    registerControl("src/result.txt", "red\n");
    const slow = (shell) =>
      `text=$(cat)\ncase "$text" in *TARGET*) echo "result is not green"; exec sleep 30;; esac\nprintf '%s' "$text" | { ${shell}; }`;
    const { code, report, out } = await prove(pullRequest(), machine({ ssh: slow }), CONTROL);
    const printed = readdirSync(out).filter((name) => /^step-\d+\.log$/u.test(name));
    expect(printed.map((name) => readFileSync(join(out, name), "utf8")).join("")).toContain(
      "result is not green",
    );
    expect([code, report.result]).toEqual([1, "control-failed"]);
  });

  it.each([
    ["no longer fits", () => registerControl("src/result.txt", "red\n"), "src/result.txt"],
    ["touches an ignored file only", () => registerControl("ignored.txt", "x\n"), ".gitignore"],
  ])("checks nothing when the red control %s", async (name, arrange, file) => {
    commit(".gitignore", "ignored.txt\n");
    git(work, "push", "-q", "origin", "dev");
    arrange();
    const pr = name === "no longer fits" ? touching(file, "blue\n") : pullRequest();
    const { code, text } = await prove(pr, machine(), CONTROL);
    expect(code).toBe(2);
    expect(text).toContain("the red control could not be applied");
  });

  it("checks nothing when the run fails before the step the control is for", async () => {
    registerControl("src/other.txt", "x\n", "result is not green", "after");
    const pr = touching("src/result.txt", "red\n");
    const { code, text } = await prove(pr, machine(), CONTROL);
    expect([code, text.includes("never reached the step")]).toEqual([2, true]);
  });

  it("signs nothing with a red control, and runs none that is not registered", async () => {
    const pr = pullRequest();
    expect((await prove(pr, machine(), ["--no-sign", "--red-control"])).text).toContain(
      "registers no red control",
    );
    registerControl("src/result.txt", "red\n");
    const signed = await prove(pr, machine(), ["--key", key.path, "--red-control"]);
    expect([signed.code, signed.report]).toEqual([2, undefined]);
    expect(signed.text).toContain("--red-control needs --no-sign");
    expect(proofRefs()).toBe("");
  });

  it.each([
    [
      "the head is no branch tip",
      (pr) => git(work, "push", "-q", "origin", `${pr.head}:refs/pull/1/head`, ":feature"),
      "not the tip of a branch",
    ],
    [
      "dev registers no such check",
      () => moveDev(REGISTER_PATH, JSON.stringify({ ...register, checks: [] })),
      "no such check",
    ],
  ])("checks nothing when %s", async (_, arrange, reason) => {
    const pr = pullRequest();
    arrange(pr);
    const { code, text } = await prove(pr);
    expect(code).toBe(2);
    expect(text).toContain(reason);
    expect(proofRefs()).toBe("");
  });

  it("tries a check dev does not register yet, only without a signature", async () => {
    const pr = pullRequest();
    git(work, "checkout", "-q", "dev");
    git(work, "rm", "-q", REGISTER_PATH);
    git(work, "commit", "-qm", "no register on dev");
    git(work, "push", "-q", "origin", "dev");
    git(work, "checkout", "-qb", "tool", "HEAD~1");
    expect((await prove(pr, machine(), ["--key", key.path], "tool")).code).toBe(2);
    const { code, report } = await prove(pr, machine(), ["--no-sign"], "tool");
    expect(code).toBe(0);
    expect(report.published).toBe(false);
    expect(proofRefs()).toBe("");
  });

  it("signs only from a clean checkout of dev, and boots no VM that a run left behind", async () => {
    const pr = pullRequest();
    expect((await prove(pr, machine(), ["--key", key.path], "feature")).text).toContain(
      "clean checkout of the current dev",
    );
    git(work, "checkout", "-q", "dev");
    write("untracked.txt", "x");
    expect((await prove(pr)).text).toContain("clean checkout of the current dev");
    rmSync(join(work, "untracked.txt"));
    mkdirSync(join(root, "out", CLONE), { recursive: true });
    expect((await prove(pr)).text).toContain("exists already");
    expect(proofRefs()).toBe("");
  });

  it("refuses a VM that already ran a proof", async () => {
    mkdirSync(join(root, "guest", "keiko-proof"), { recursive: true });
    const { code, text } = await prove(pullRequest());
    expect(code).toBe(2);
    expect(text).toContain("could not be prepared");
    expect(proofRefs()).toBe("");
  });

  it("takes only a full commit id for --base, never a text Git could read as an option", async () => {
    const pr = pullRequest();
    const answer = await prove(pr, machine(), ["--no-sign", "--base=--all"]);

    expect(answer.code).toBe(2);
    expect(answer.text).toContain("--base is a full commit id");
  });

  it("checks nothing that would not be accepted, or a --base that would be signed", async () => {
    const pr = changingWorkflow("timeout-minutes: 10", "timeout-minutes: 11");
    expect((await prove(pr)).text).toContain("touches the check itself");
    const plain = pullRequest();
    const signed = ["--key", key.path, "--base", plain.base];
    expect((await prove(plain, machine(), signed)).text).toContain("--base needs --no-sign");
    expect(proofRefs()).toBe("");
  });

  it.each([
    [
      "a step writes without end",
      {
        ssh: (shell) =>
          `text=$(cat)\ncase "$text" in *result.txt*) head -c 40000000 /dev/zero; exit 0;; esac\nprintf '%s' "$text" | { ${shell}; }`,
      },
      "too much output",
    ],
    [
      "the connection is lost at a step",
      {
        ssh: (shell) =>
          `text=$(cat)\ncase "$text" in *result.txt*) exit 255;; esac\nprintf '%s' "$text" | { ${shell}; }`,
      },
      "connection to the VM failed",
    ],
    ["the Node.js archive is another one", { release: { sha256: "0".repeat(64) } }, "prepared"],
    [
      "the repository approves another Node.js",
      { release: { url: "https://nodejs.org/dist/v1.0.0/node.tar.gz" } },
      "Node.js",
    ],
    ["the VM ends while it starts", { vmtool: "exit 1", ssh: () => "exit 255" }, "ended"],
  ])("checks nothing when %s", async (_, faults, reason) => {
    const mac = machine(faults);
    const { code, text } = await prove(pullRequest(), mac);
    expect(code).toBe(2);
    expect(text).toContain(reason);
    expect(proofRefs()).toBe("");
    expect(existsSync(`${mac.vm}.lock`)).toBe(false);
  });

  it("starts the VM on a folder by whose name a later run finds it", async () => {
    const started = join(root, "started");
    const mac = machine({ vmtool: `echo "$2" > ${started}\nexec sleep 600` });
    expect((await prove(pullRequest(), mac)).code).toBe(0);
    expect(readFileSync(started, "utf8").trim()).toBe(join(root, "out", CLONE));
  });

  it("boots no VM while one of an earlier run is still running", async () => {
    const mac = machine();
    mac.tools.running = () => true;
    const { code, text } = await prove(pullRequest(), mac);
    expect(code).toBe(2);
    expect(text).toContain("still running");
    expect(existsSync(`${mac.vm}.lock`)).toBe(false);
  });

  it.each(["dependabot/npm/x", "Dependabot/pip/y"])(
    "boots no VM for a head only %s carries",
    async (branch) => {
      const pr = pullRequest();
      git(work, "push", "-q", "origin", `${pr.head}:refs/heads/${branch}`, ":feature");
      const { code, text } = await prove(pr);
      expect(code).toBe(2);
      expect(text).toContain("on GitHub only");
    },
  );

  it.each([
    ["the tip of dev", "src/change.txt", false],
    ["a commit dev has moved past", "src/change.txt", true],
    ["a merged change to the verification", "scripts/verify-mac-proof.mjs", false],
  ])("proves %s for the push run of dev", async (_, path, movedOn) => {
    const pr = touching(path);
    git(work, "checkout", "-q", "dev");
    git(work, "merge", "-q", "--squash", pr.head);
    git(work, "commit", "-qm", "squash");
    const landed = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", "origin", "dev");
    if (movedOn) moveDev("src/later.txt", "dev moves on");
    expect((await prove({ head: landed })).code).toBe(0);
    git(work, "checkout", "-q", "--detach", landed);
    const push = { base: pr.base, cwd: work, pushed: true, log: () => undefined };
    expect(coveredChecks(push)).toEqual([CHECK]);
  });

  it("signs nothing for a commit of dev whose workflow dev has changed since", async () => {
    const pr = touching("src/change.txt");
    git(work, "checkout", "-q", "dev");
    git(work, "merge", "-q", "--squash", pr.head);
    git(work, "commit", "-qm", "squash");
    const landed = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", "origin", "dev");
    moveDev(WORKFLOW_PATH, WORKFLOW.replace("timeout-minutes: 10", "timeout-minutes: 11"));
    const { code, text } = await prove({ head: landed });
    expect(code).toBe(2);
    expect(text).toContain("no longer the one of this commit");
    expect(proofRefs()).toBe("");
  });

  it.each(["release/1.0", "Hotfix/urgent"])(
    "proves a head that only %s carries",
    async (branch) => {
      const pr = pullRequest();
      git(work, "push", "-q", "origin", `${pr.head}:refs/heads/${branch}`, ":feature");
      expect((await prove(pr)).code).toBe(0);
    },
  );

  it("lets no path of the change reach the runner", () => {
    const pr = touching('scripts/lib/mac-proof/##[set-output name=covered]"x"::y');
    const lines = [];
    coveredChecks({ base: pr.base, cwd: work, now: NOW, log: (line) => lines.push(line) });
    expect(lines.join("\n")).toContain("the change touches");
    expect(lines.join("\n")).not.toMatch(/#|::/u);
  });

  it("checks nothing with another parser than the one dev's lockfile pins", async () => {
    const mac = machine();
    mac.tools.fetch = (_url, target) => writeFileSync(target, "another archive");
    const { code, text } = await prove(pullRequest(), mac);
    expect(code).toBe(2);
    expect(text).toContain("does not match the digest");
    expect(proofRefs()).toBe("");
  });

  it("checks nothing when the VM never answers, or another proof holds it", async () => {
    const mac = machine({ ssh: () => "exit 255" });
    mac.tools.readyWithinMs = 100;
    expect((await prove(pullRequest(), mac)).text).toContain("did not answer");
    mkdirSync(`${mac.vm}.lock`);
    expect((await prove(pullRequest(), mac)).text).toContain("another proof");
    expect(existsSync(`${mac.vm}.lock`)).toBe(true);
  });

  it("fails a check that runs past the job's time limit", async () => {
    moveDev(WORKFLOW_PATH, WORKFLOW.replace("timeout-minutes: 10", "timeout-minutes: 0.005"));
    moveDev("src/result.txt", "green\n# later\n");
    const pr = pullRequest();
    const slow = (shell) =>
      `text=$(cat)\ncase "$text" in *result.txt*) exec sleep 30;; esac\nprintf '%s' "$text" | { ${shell}; }`;
    const { code } = await prove(pr, machine({ ssh: slow }));
    expect(code).toBe(1);
    expect(proofRefs()).toBe("");
  });

  it.each([[["--no-sign"]], [["--key", "k", "--head", "abc"]]])(
    "needs its options: %j",
    async (extra) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      expect(await runProof(extra, work, machine().tools)).toBe(2);
    },
  );
});

describe("the parts of a run", () => {
  const onPosix = it.skipIf(process.platform === "win32");

  onPosix("sees the VM of a proof, however its program was started, and no other", async () => {
    const stub = program("some-vm-program", "read line\nexit 0");
    // A name of this test's own: the check looks at the whole machine.
    const folder = `${CLONE}-test-${String(process.pid)}`;
    const starting = (name) => {
      const args = ["run", join(root, "a folder", name)];
      const vm = spawn(`./${basename(stub)}`, args, { cwd: dirname(stub), stdio: "pipe" });
      const ended = new Promise((resolve) => vm.once("exit", resolve));
      return async () => {
        vm.stdin.end("\n");
        await ended;
      };
    };
    expect(running(folder)).toBe(false);
    const another = starting("another-vm");
    expect(running(folder)).toBe(false);
    const proof = starting(folder);
    expect(running(folder)).toBe(true);
    await Promise.all([another(), proof()]);
  });

  it.each([
    ["another registry", "https://example.invalid/yaml/-/yaml-1.tgz"],
    ["another package", "https://registry.npmjs.org/other/-/other-1.tgz"],
  ])("loads no parser from %s", (_, url) => {
    const lockfile = parserLock(parserArchive(), url);
    const fetch = () => expect.unreachable();
    expect(() => pinnedParser({ lockfile, directory: root, fetch })).toThrow("pins no YAML parser");
  });

  onPosix("loads the parser of the pinned release and reads YAML with it", () => {
    const archive = parserArchive();
    const directory = join(root, "unpacked");
    mkdirSync(directory);
    const fetch = (_url, target) => writeFileSync(target, readFileSync(archive));
    const own = pinnedParser({ lockfile: parserLock(archive), directory, fetch });
    expect(own("a: [1]")).toEqual({ a: [1] });
  });

  it("finds the newest address of the VM in the lease file, by an address of its own", () => {
    const lease = (ip, at, mac = "5a:3c:10:4e:1b:7") =>
      `{\n\tip_address=${ip}\n\thw_address=1,${mac}\n\tlease=0x${at}\n}\n`;
    const other = lease("10.0.0.4", "f", "1:2:3:4:5:6");
    const text = lease("10.0.0.2", "1") + lease("10.0.0.3", "a") + other;
    expect(leaseAddress(text, "5a:3c:10:4e:1b:07")).toBe("10.0.0.3");
    expect(leaseAddress("", "5a:3c:10:4e:1b:07")).toBeUndefined();
    expect(macAddress(Buffer.from([0, 1, 2, 3, 255]))).toBe("5a:00:01:02:03:ff");
    expect(macAddress()).not.toBe(macAddress());
  });

  it("lets the VM fetch without a key", () => {
    expect(publicAddress("git@github.com:o/r.git")).toBe("https://github.com/o/r.git");
    expect(publicAddress("https://github.com/o/r.git")).toBe("https://github.com/o/r.git");
  });

  it("keeps a value or a script from breaking out of a step", () => {
    const step = { name: "s", script: "echo", env: { X: "a'; echo broken; '" } };
    expect(stepScript(step, {})).toContain(`'X=a'\\''; echo broken; '\\'''`);
    expect(() => stepScript({ ...step, script: "KEIKO_STEP_END" }, {})).toThrow("unusable");
  });

  const identity = { base: "b", head: "h", merge: "m", pull: 0 };
  const MATRIX_WORKFLOW = `name: CI
jobs:
  smoke:
    strategy:
      matrix:
        os: \${{ fromJSON(needs.change-scope.outputs.os) }}
        leg: [full, install]
        exclude: \${{ fromJSON(needs.change-scope.outputs.exclude) }}
    runs-on: \${{ matrix.os }}
    env:
      OURS: \${{ matrix.os == 'macos-latest' && needs.mac-smoke-proof.outputs.ours == 'true' }}
    steps:
      - name: corepack
        if: env.OURS != 'true'
        shell: bash
        run: echo "$HOME/bin" >> "$GITHUB_PATH"
      - name: windows
        if: runner.os == 'Windows'
        shell: pwsh
        run: exit 1
`;
  const smoke = { job: "smoke", leg: { os: "macos-latest", leg: "full" } };

  it("plans a leg of a matrix of plain axes, with a bash step and a skipped PowerShell one", () => {
    const { steps } = jobPlan(MATRIX_WORKFLOW, smoke, identity, parse);
    expect(steps.map(({ name, kind, shell }) => [name, kind, shell])).toEqual([
      ["corepack", "run", "bash"],
      ["windows", "skip", undefined],
    ]);
  });

  it.each([
    ["a value its axis does not list", { os: "macos-latest", leg: "other" }],
    ["an axis the check does not name", { os: "macos-latest" }],
    ["a value for no axis", { os: "macos-latest", leg: "full", shard: 1 }],
    ["another key in place of an axis whose values it computes", { leg: "full", shard: 1 }],
  ])("finds no leg for %s", (_, leg) => {
    expect(() => jobPlan(MATRIX_WORKFLOW, { job: "smoke", leg }, identity, parse)).toThrow(
      "no single leg",
    );
  });

  onPosix("runs a bash step as a runner does, and hands GITHUB_PATH to the next step", () => {
    const home = join(root, "guest");
    mkdirSync(join(home, "keiko-proof", "src"), { recursive: true });
    mkdirSync(join(home, "keiko-proof", "tmp"));
    const inGuest = (step) =>
      spawnSync("/bin/bash", ["-s"], {
        input: stepScript({ name: "s", env: {}, ...step }, {}),
        env: { HOME: home, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
    // `shell: bash` fails a pipeline whose first command failed; the default shell does not.
    expect(inGuest({ script: "false | true", shell: "bash" }).status).toBe(1);
    expect(inGuest({ script: "false | true" }).status).toBe(0);
    const tools = join(root, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "from-an-earlier-step"), "#!/bin/sh\necho found\n", { mode: 0o755 });
    expect(inGuest({ script: `echo '${tools}' >> "$GITHUB_PATH"` }).status).toBe(0);
    // In front of the system's programs: an installed tool replaces the one of the machine.
    writeFileSync(join(tools, "uname"), "#!/bin/sh\necho of-the-step\n", { mode: 0o755 });
    const next = inGuest({ script: 'from-an-earlier-step; uname; echo "temp=$RUNNER_TEMP"' });
    expect(next.stdout).toBe(`found\nof-the-step\ntemp=${join(home, "keiko-proof", "tmp")}\n`);
  });

  it.each([
    ["an unknown action", "- uses: actions/checkout@0000000", "- uses: other/action@1"],
    ["another shell", "- name: after", "- name: after\n        shell: pwsh"],
    ["an unknown step setting", "- name: after", "- name: after\n        working-directory: x"],
    ["an unknown job setting", "    timeout-minutes: 10", "    container: x"],
    ["no leg for the check", "platform_target: macos-arm64", "platform_target: macos-x64"],
    ["workflow defaults", "jobs:\n", "defaults:\n  run:\n    shell: sh\njobs:\n"],
  ])("refuses a job with %s", (_, from, to) => {
    const identity = { base: "b", head: "h", merge: "m", pull: 0 };
    expect(() => jobPlan(WORKFLOW, register.checks[0], identity, parse)).not.toThrow();
    const changed = WORKFLOW.replace(from, to);
    expect(() => jobPlan(changed, register.checks[0], identity, parse)).toThrow();
  });
});

describe("this repository", () => {
  it("leaves no pull request that changes a module of the verification to a proof", () => {
    const root = join(import.meta.dirname, "..", "..");
    const seen = new Set();
    const walk = (path) => {
      if (seen.has(path)) return;
      seen.add(path);
      const source = readFileSync(join(root, path), "utf8");
      const imports = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](\.[^"']+)["']/gu;
      for (const [, specifier] of source.matchAll(imports)) {
        walk(posixPath.join(posixPath.dirname(path), specifier));
      }
    };
    for (const entry of ["run", "sign", "verify"]) walk(`scripts/${entry}-mac-proof.mjs`);
    expect(seen.size).toBeGreaterThan(8);
    expect([...seen].filter((path) => guardedChange([path]) === undefined)).toEqual([]);
  });

  it("registers no signing key while a check's latest calibration is still pending", () => {
    const root = join(import.meta.dirname, "..", "..");
    const { signers, checks } = JSON.parse(readFileSync(join(root, REGISTER_PATH), "utf8"));
    const pending = checks.filter(
      ({ history }) => typeof history.at(-1).calibration?.tree !== "string",
    );
    expect(signers.length === 0 ? [] : pending.map(({ id }) => id)).toEqual([]);
  });

  it("keeps every registered red control applicable to the current source", () => {
    const root = join(import.meta.dirname, "..", "..");
    const { checks } = JSON.parse(readFileSync(join(root, REGISTER_PATH), "utf8"));
    for (const { id, steps, redControl } of checks) {
      expect(steps, id).toContain(redControl?.step);
      expect(redControl.reason, id).toBeTruthy();
      const patch = join(root, "docs", "qa", "mac-proof-controls", `${id}.patch`);
      execFileSync("git", ["apply", "--check", patch], { cwd: root, stdio: "pipe" });
    }
  });

  const own = JSON.parse(readFileSync(join(ROOT, REGISTER_PATH), "utf8"));
  const workflow = readFileSync(join(ROOT, WORKFLOW_PATH), "utf8");

  it.each(own.checks)("$id runs its registered steps in the VM", (check) => {
    const identity = { base: "b", head: "h", merge: "m", pull: 0 };
    const plan = jobPlan(workflow, check, identity, parse);
    const run = plan.steps.filter(({ kind }) => kind === "run").map(({ name }) => name);
    expect(run).toEqual(check.steps);
    expect(definitionDigest(workflow, check)).not.toBe(definitionDigest(workflow, { leg: {} }));
  });

  // Whether a condition holds only where every time one of `guards` holds too: a guard is one of the
  // conditions joined by `&&`, and nothing outside parentheses offers a way around it.
  const onlyWhere = (condition, guards) => {
    let depth = 0;
    let top = "";
    for (const character of String(condition).replace(/^\$\{\{\s*|\s*\}\}$/gu, "")) {
      if (character === "(") depth += 1;
      top += depth === 0 ? character : "_";
      if (character === ")") depth -= 1;
    }
    let at = 0;
    const conjuncts = top.split("&&").map((part) => {
      const conjunct = String(condition)
        .replace(/^\$\{\{\s*|\s*\}\}$/gu, "")
        .slice(at, at + part.length)
        .trim();
      at += part.length + 2;
      return conjunct;
    });
    return !top.includes("||") && conjuncts.some((conjunct) => guards.includes(conjunct));
  };

  it.each([
    ["env.OURS != 'true'", true],
    ["env.OURS != 'true' && (a || b)", true],
    ["${{ env.OURS != 'true' && always() }}", true],
    ["env.OURS != 'true' || always()", false],
    ["always() || env.OURS != 'true'", false],
    ["(env.OURS != 'true' || x) && y", false],
    [undefined, false],
  ])("reads %j as guarded: %s", (condition, guarded) => {
    expect(onlyWhere(condition, ["env.OURS != 'true'"])).toBe(guarded);
  });

  const leg = () => parse(workflow).jobs["portable-secure-read"];
  const require = "Require the signed proof of our Mac";

  it("lets dev's verifier say who answers the Apple Silicon leg, for dev and its pull requests", () => {
    const job = parse(workflow).jobs["mac-proof"];
    // Without it the condition on `proven-gates` would always read as nothing proven.
    expect(job.needs).toBe("verified-tree");
    expect(job.if).toBe(
      "${{ !contains(needs.verified-tree.outputs.ci-out, ',mac-proof,') && !contains(needs.verified-tree.outputs.proven-gates, ',portable-secure-read,') && " +
        "!contains(needs.verified-tree.outputs.proven-gates, ',portable-secure-read/macos-arm64,') && " +
        "vars.KEIKO_MAC_PROOF != 'off' && ((github.event_name == 'push' && " +
        "github.ref == 'refs/heads/dev') || (github.event_name == 'pull_request' && " +
        "github.event.pull_request.state == 'open' && " +
        "github.event.pull_request.head.repo.full_name == github.repository && " +
        "github.base_ref == 'dev' && !startsWith(github.head_ref, 'dependabot/'))) && needs.verified-tree.outputs.measurements-only != 'true' }}",
    );
    expect(job.outputs).toEqual({
      ours: "${{ " + "contains(steps.decide.outputs.covered, '\"mac-arm64-secure-read\"') }}",
    });
    // The verifier reads the parents of the checked-out commit: a shallow checkout would hide them.
    expect(job.steps[0].with["fetch-depth"]).toBe(0);
    expect(
      leg().steps.find(({ uses }) => uses?.startsWith("actions/checkout@")).with,
    ).toMatchObject({ "fetch-depth": "${{ env.OURS == 'true' && '0' || '1' }}" });
    // Nothing of the pull request can run in this job: no setup action that starts tools inside
    // the checkout (a package manager reads its configuration there) and no script of its tree.
    expect(job.steps.map(({ uses, id }) => uses?.split("@")[0] ?? id)).toEqual([
      "actions/checkout",
      "decide",
    ]);
  });

  it("plans the registered Apple Silicon VM check and refuses an Intel leg for a PR", () => {
    const identity = { base: "b", head: "h", merge: "m", pull: 1 };
    const check = { job: "portable-secure-read", leg: { platform_target: "macos-arm64" } };
    expect(jobPlan(workflow, check, identity, parse).steps).toContainEqual(
      expect.objectContaining({
        script: "node scripts/qualify-portable-secure-read.mjs macos-arm64",
      }),
    );
    const intel = { ...check, leg: { platform_target: "macos-x64" } };
    expect(() => jobPlan(workflow, intel, identity, parse)).toThrow(
      "the job has no single leg for this check",
    );
  });

  it.each([
    ["${{ needs.mac-proof.outputs.legs }}", "Unknown expression context needs"],
    ["${{ 'not rows' }}", "the job has no readable matrix include"],
  ])("refuses an unsafe or unreadable matrix include %s in the Mac proof", (include, reason) => {
    const identity = { base: "b", head: "h", merge: "m", pull: 1 };
    const check = { job: "portable-secure-read", leg: { platform_target: "macos-arm64" } };
    const withUncheckedMatrix = (source) => {
      const definition = parse(source);
      definition.jobs[check.job].strategy.matrix.include = include;
      return definition;
    };
    expect(() => jobPlan(workflow, check, identity, withUncheckedMatrix)).toThrow(reason);
  });

  it("asks dev's verifier in both places, with the same base", () => {
    const decide = parse(workflow).jobs["mac-proof"].steps.at(-1);
    const required = leg().steps.find((step) => step.name === require);
    const base = { BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}" };
    expect(decide.env).toEqual(base);
    expect(required.env).toEqual({
      ...base,
      WAIT_MINUTES: "${{ github.event_name == 'pull_request' && '20' || '0' }}",
    });
    for (const step of [decide, required]) {
      expect(step.run).toContain("git fetch --quiet --no-tags origin refs/heads/dev");
      expect(step.run).toContain("git show FETCH_HEAD:scripts/verify-mac-proof.mjs");
      expect(step.run).toContain('node "$RUNNER_TEMP/verify-mac-proof.mjs" --base "$BASE_SHA"');
    }
    expect(required.if).toBe("env.OURS == 'true' && needs.mac-proof.outputs.ours == 'true'");
    expect(required.run).toContain(`--require ${own.checks[0].id}`);
    // A pipe would swallow the verdict: the runner's shell has no pipefail.
    expect(required.run).not.toContain("|");
    expect(required.run.trim().split("\n").at(-1)).toBe(
      `grep -q '^covered=.*"${own.checks[0].id}"' "$GITHUB_OUTPUT"`,
    );
  });

  it.skipIf(process.platform === "win32").each([
    ["names the check", `covered=["${CHECK}"]`, 0],
    ["is older and knows no --require", "covered=[]", 1],
  ])("passes the leg only when the verifier %s", (_, line, status) => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-leg-"));
    const verifier = `require("node:fs").appendFileSync(process.env.GITHUB_OUTPUT, ${JSON.stringify(`${line}\n`)});`;
    const run = leg().steps.find((step) => step.name === require).run;
    // Git is a stand-in that hands out the stub as dev's verifier.
    const script = `git() { if [ "$1" = show ]; then printf '%s' "$STUB"; fi; }\n${run}`;
    const env = {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      RUNNER_TEMP: directory,
      GITHUB_OUTPUT: join(directory, "output"),
      BASE_SHA: "0".repeat(40),
      STUB: `import { createRequire } from "node:module"; const require = createRequire(import.meta.url); ${verifier}`,
    };
    let code = 0;
    try {
      execFileSync("/bin/bash", ["-e", "-c", script], { env, stdio: "ignore" });
    } catch (error) {
      code = error.status;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    expect(code).toBe(status);
  });

  it("runs nothing of the change where our Mac answers", () => {
    const rest = leg().steps.filter(
      (step) =>
        // A leg `dev` reuses asks nothing: that step only says so.
        step.if !== "env.PROVEN == 'true'" &&
        step.name !== "Mac measurement deferred" &&
        step.name !== require &&
        !step.uses?.startsWith("actions/checkout@"),
    );
    const elsewhere = ["env.OURS != 'true'", "runner.os == 'Windows'"];
    for (const step of rest) {
      expect(onlyWhere(step.if, elsewhere), step.name ?? step.uses).toBe(true);
    }
  });

  describe("the macOS smoke leg", () => {
    const smoke = () => parse(workflow).jobs["cross-platform-smoke"];
    const deciding = () => parse(workflow).jobs["mac-smoke-proof"];
    const scopeFor = (os, ours) =>
      expressionScope({
        github: { event_name: "schedule", base_ref: "", ref: "refs/heads/dev" },
        matrix: { os, leg: "full" },
        needs: {
          "mac-smoke-proof": { result: "success", outputs: ours === undefined ? {} : { ours } },
        },
      });

    it.each([
      ["macos-latest", "true", "ubuntu-latest"],
      ["macos-latest", "false", "macos-latest"],
      // The switch is off, the job failed, or a fork: nothing was said.
      ["macos-latest", undefined, "macos-latest"],
      ["windows-latest", "true", "windows-latest"],
    ])("runs %s on the right machine when ours is %s", (os, ours, runner) => {
      expect(interpolate(smoke()["runs-on"], scopeFor(os, ours))).toBe(runner);
      expect(interpolate(smoke().env.OURS, scopeFor(os, ours))).toBe(
        os === "macos-latest" && ours === "true",
      );
    });

    it("runs nothing of the change where our Mac answers", () => {
      const rest = smoke().steps.filter(
        (step) =>
          step.name !== "Mac measurement deferred" &&
          step.name !== require &&
          !step.uses?.startsWith("actions/checkout@"),
      );
      // A step for Windows or macOS does not start on the Linux runner that asks for the proof.
      const elsewhere = ["env.OURS != 'true'", "runner.os == 'Windows'", "runner.os == 'macOS'"];
      for (const step of rest) {
        expect(onlyWhere(step.if, elsewhere), step.name ?? step.uses).toBe(true);
      }
    });

    it("decides at once, so no Windows leg waits for our Mac", () => {
      const decide = deciding().steps.at(-1);
      expect(decide.run).not.toContain("--await");
      expect(deciding()["timeout-minutes"]).toBeLessThanOrEqual(5);
      expect(deciding().steps.map(({ uses, id }) => uses?.split("@")[0] ?? id)).toEqual([
        "actions/checkout",
        "decide",
      ]);
      // An absent decision defers to the scheduled full control.
      expect(smoke().if).toContain("!cancelled()");
      expect(smoke().needs).toContain("mac-smoke-proof");
    });

    it("lets dev's verifier decide, for dev and its pull requests only", () => {
      const job = deciding();
      expect(job.needs).toEqual(["change-scope", "verified-tree"]);
      expect(job.if).toBe(
        "${{ !contains(needs.verified-tree.outputs.ci-out, ',mac-smoke-proof,') && needs.change-scope.outputs.documentation-only != 'true' && " +
          "!contains(needs.verified-tree.outputs.proven-gates, ',cross-platform-smoke,') && " +
          "vars.KEIKO_MAC_PROOF != 'off' && ((github.event_name == 'push' && " +
          "github.ref == 'refs/heads/dev') || (github.event_name == 'pull_request' && " +
          "github.event.pull_request.state == 'open' && " +
          "github.event.pull_request.head.repo.full_name == github.repository && " +
          "github.base_ref == 'dev' && !startsWith(github.head_ref, 'dependabot/'))) && needs.verified-tree.outputs.measurements-only != 'true' }}",
      );
      // The verifier reads the parents of the checked-out commit: a shallow checkout would hide them.
      expect(job.steps[0].with["fetch-depth"]).toBe(0);
      const checkout = smoke().steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
      expect(checkout.with).toMatchObject({
        "fetch-depth":
          "${{ (env.OURS == 'true' || needs.verified-tree.outputs.ci-plan == 'Version cut') && '0' || '1' }}",
      });
      const decide = job.steps.at(-1);
      expect(decide.env).toEqual({
        BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
      });
      expect(decide.run).toContain("git fetch --quiet --no-tags origin refs/heads/dev");
      expect(decide.run).toContain("git show FETCH_HEAD:scripts/verify-mac-proof.mjs");
      expect(decide.run).toContain('node "$RUNNER_TEMP/verify-mac-proof.mjs" --base "$BASE_SHA"');
    });

    const decided = (event, outputs) =>
      interpolate(
        deciding().outputs.ours,
        expressionScope({
          github: { event_name: event },
          steps: { decide: { outputs } },
        }),
      );
    const SMOKE = '["mac-arm64-smoke"]';

    it.each([
      ["a pull request still awaiting a proof", "pull_request", "[]", SMOKE, false],
      ["a pull request no proof can answer", "pull_request", "[]", "[]", false],
      ["a push of dev with a proof that counts", "push", SMOKE, SMOKE, true],
      // `dev` does not wait, so the chance of a proof is not enough there.
      ["a push of dev without one", "push", "[]", SMOKE, false],
    ])("answers for %s", (_, event, covered, open, ours) => {
      expect(String(decided(event, { covered, open }))).toBe(String(ours));
    });

    it.each([
      ["the macOS leg of a pull request", "require", "mac-arm64-smoke", smoke, "30"],
      ["the secure-read leg of a pull request", "require", "mac-arm64-secure-read", leg, "20"],
    ])("waits inside %s for the signed proof", (_, __, check, job, minutes) => {
      const required = job().steps.find((step) => step.name === require);
      const decision = job === smoke ? "mac-smoke-proof" : "mac-proof";
      expect(required.if).toBe(
        "env.OURS == 'true' && needs." + decision + ".outputs.ours == 'true'",
      );
      expect(required.env.BASE_SHA).toBe(
        "${{ github.event.pull_request.base.sha || github.event.before }}",
      );
      expect(required.env.WAIT_MINUTES).toBe(
        `\${{ github.event_name == 'pull_request' && '${minutes}' || '0' }}`,
      );
      expect(required.run).toContain("git show FETCH_HEAD:scripts/verify-mac-proof.mjs");
      expect(required.run).toContain(
        `--require ${check} --await ${check} --wait-minutes "$WAIT_MINUTES"`,
      );
      expect(required.run).not.toContain("|");
      expect(required.run.trim().split("\n").at(-1)).toBe(
        `grep -q '^covered=.*"${check}"' "$GITHUB_OUTPUT"`,
      );
    });

    it("leaves the waiting legs time to end by themselves", () => {
      expect(
        interpolate(smoke()["timeout-minutes"], scopeFor("macos-latest", "true")),
      ).toBeGreaterThan(30);
      const scope = expressionScope({ matrix: { platform_target: "macos-arm64" } });
      expect(interpolate(leg()["timeout-minutes"], scope)).toBeGreaterThan(20);
    });

    it("is the only job that can carry the check's name", () => {
      const named = Object.entries(parse(workflow).jobs).filter(([, job]) =>
        /^Cross-platform smoke|macos-latest/u.test(String(job.name)),
      );
      expect(named.map(([id]) => id)).toEqual(["cross-platform-smoke"]);
    });

    it("registers a release as checked on a hosted Mac", () => {
      expect(own.checks.find(({ id }) => id === "mac-arm64-smoke")).toMatchObject({
        job: "cross-platform-smoke",
        leg: { os: "macos-latest", leg: "full" },
        hostedRelease: true,
      });
    });
  });

  it.each([
    ["true", "ubuntu-latest", true],
    ["false", "macos-26", false],
    [undefined, "macos-26", false],
  ])("routes Apple Silicon outside dev when ours is %s", (ours, runner, expected) => {
    const outputs = ours === undefined ? {} : { ours };
    const scope = expressionScope({
      github: { event_name: "pull_request", base_ref: "release" },
      matrix: { platform_target: "macos-arm64", runner: "macos-26" },
      needs: { "mac-proof": { result: "success", outputs }, "verified-tree": { outputs: {} } },
    });
    expect(interpolate(leg()["runs-on"], scope)).toBe(runner);
    expect(interpolate(leg().env.OURS, scope)).toBe(expected);
  });
});
