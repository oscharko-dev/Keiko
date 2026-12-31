// The coverage jobs our Mac proves: what it states is accepted for exactly that tree, job, scope and
// key, its files come back byte for byte, and whatever else happens GitHub measures itself.

import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix as posixPath } from "node:path";

import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { checkProperty } from "../../tests/support/property-testing.ts";

import {
  compare,
  main as compareMain,
  registeredShards,
  summarize,
} from "../compare-mac-coverage.mjs";
import { readOptions } from "../ci-local.mjs";
import { parseFlat, stringifyFlat, testOutcomes } from "../lib/mac-proof/blob.mjs";
import { pack, sha256, unpack } from "../lib/mac-proof/pack.mjs";
import { main as restoreMain } from "../restore-mac-coverage.mjs";
import {
  CONTROL_TESTS,
  localCiArguments,
  main as runMain,
  TOOLS,
} from "../run-mac-coverage-proof.mjs";
import { publicAddress } from "../run-mac-proof.mjs";
import { pushRefs, signText, storeCommit } from "../sign-mac-proof.mjs";
import {
  awaitProofs,
  CLAIM,
  COVERAGE_KEPT,
  COVERAGE_NAMESPACE,
  coverageChecks,
  coverageRef,
  main as verifyMain,
} from "../verify-mac-coverage.mjs";
import {
  definitionDigest,
  guardedChange,
  NAMESPACE,
  REGISTER_PATH,
  WORKFLOW_PATH,
} from "../verify-mac-proof.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const NOW = Date.parse("2026-12-23T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SCOPE = { packages: "", ui: "true", complement: "" };
const FIRST = "linux-coverage-unit-1";
const SECOND = "linux-coverage-unit-2";
const BLOB = "coverage-blob-packages-1";

const WORKFLOW = `name: CI
jobs:
  coverage:
    name: Coverage shard (unit \${{ matrix.shard }}/2)
    steps:
      - name: Measure
        run: echo measure
`;

const REGISTER = {
  maxAgeHours: 24,
  signers: [],
  checks: [],
  coverage: {
    processors: ["arm64"],
    history: [
      {
        calibration: {
          tree: "c".repeat(40),
          ourMac: "green",
          github: "green",
          redControls: ["a failing test in every suite"],
        },
      },
    ],
    jobs: [
      {
        id: "linux-coverage-unit-{shard}",
        job: "coverage",
        name: "Coverage shard (unit {shard}/2)",
        legs: [{ shard: 1 }, { shard: 2 }],
        steps: ["Measure"],
        files: [
          { artifact: "coverage-blob-packages-{shard}", name: "blob.json", to: ".vitest-reports" },
          {
            artifact: "ci-test-failures-unit-{shard}",
            name: "unit.json",
            to: "RUNNER_TEMP/failures",
            whenFull: true,
          },
        ],
      },
    ],
  },
};

const source = (path, hits) => ({
  path,
  statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: null } } },
  fnMap: {},
  branchMap: {},
  s: { 0: hits },
  f: {},
  b: { 0: [hits, 0] },
  meta: { lastBranch: 1 },
});

const WORKSPACE = "/home/runner/work/Keiko/Keiko";

/** A blob report in the shape Vitest 4 writes, with one test per outcome. */
function blob(hits = 1, tasks = [["passes", "pass"], ["left out"]]) {
  const inner = tasks.map(([name, state]) => ({
    type: "test",
    name,
    ...(state === undefined ? {} : { result: { state } }),
  }));
  const paths = [`${WORKSPACE}/packages/one/a.ts`, `${WORKSPACE}/scripts/b.mjs`];
  const report = [
    "4.1.12",
    [
      {
        filepath: `${WORKSPACE}/packages/one/a.test.ts`,
        tasks: [{ type: "suite", name: "a", tasks: inner }],
      },
    ],
    [],
    Object.fromEntries(paths.map((path) => [path, source(path, hits)])),
    12,
    [],
  ];
  return Buffer.from(stringifyFlat(report));
}

describe("the packed files", () => {
  it("bring a blob report back byte for byte, with its descriptions apart", () => {
    const [one, two] = [blob(1), blob(7)].map((bytes) => ({ bytes, packed: pack(bytes) }));
    for (const { bytes, packed } of [one, two]) {
      expect(packed.kind).toBe("report");
      expect(unpack(packed).equals(bytes)).toBe(true);
    }
    // Two shards that reached different lines share every description.
    expect(one.packed.shared).toEqual(two.packed.shared);
    expect(Object.keys(one.packed.shared)).toEqual(["one", "root"]);
    expect(one.packed.bytes.equals(two.packed.bytes)).toBe(false);
  });

  it.each([
    ["an LCOV file", "TN:\nSF:a.ts\nend_of_record\n"],
    ["an empty file", ""],
    ["other JSON", "[]"],
    ["a report written in another way", `[ ${blob().toString().slice(1)}`],
  ])("bring %s back unchanged", (_, text) => {
    const packed = pack(Buffer.from(text));
    expect(packed.kind).toBe("plain");
    expect(unpack(packed).toString()).toBe(text);
  });

  it("read what the format holds: shared strings, null, numbers and an own __proto__", () => {
    const text = '[{"a":"1","b":"1","c":null,"d":2,"__proto__":"2"},"same",["1",true]]';
    const value = parseFlat(text);
    expect([value.a, value.b, value.c, value.d]).toEqual(["same", "same", null, 2]);
    expect(Object.getOwnPropertyDescriptor(value, "__proto__").value).toEqual(["same", true]);
    expect(stringifyFlat(value)).toBe(text);
  });

  it("write and read what the flatted package does, for any report", async () => {
    // Vitest writes its blob reports with this package.
    const path = createRequire(import.meta.url).resolve("flatted");
    const { parse: read, stringify: write } = createRequire(import.meta.url)(path);
    const words = ["", "a", "1", '"', "\\", "\u2028", "__x", "same", "packages/one/a.ts"];
    const value = (random, depth) => {
      const kind = random.integer(0, depth > 3 ? 4 : 6);
      if (kind === 0) return null;
      if (kind === 1) return random.chance(0.5);
      if (kind === 2) return random.integer(-5, 1e9) / random.pick([1, 3]);
      if (kind < 5) return random.pick(words);
      const inner = Array.from({ length: random.integer(0, 4) }, () => value(random, depth + 1));
      return kind === 5 ? inner : Object.fromEntries(inner.map((own) => [random.pick(words), own]));
    };
    await checkProperty({
      name: "flatted text",
      generate: (random) => [value(random, 0), value(random, 0), value(random, 0)],
      property: (report) => {
        const text = write(report);
        expect(stringifyFlat(report)).toBe(text);
        expect(parseFlat(text)).toEqual(read(text));
        expect(unpack(pack(Buffer.from(text))).toString()).toBe(text);
      },
    });
  });

  it.each([
    ["an entry without counters", [["x"], [], [], { a: { path: "a" } }]],
    ["an entry that is no object", [["x"], [], [], { a: 1 }]],
  ])("carry what only resembles a report as it is: %s", (_, report) => {
    const bytes = Buffer.from(stringifyFlat(report));
    expect(pack(bytes).kind).toBe("plain");
    expect(unpack(pack(bytes)).equals(bytes)).toBe(true);
  });

  it("name every test once, equal names counted", () => {
    const report = parseFlat(blob(1, [["x", "pass"], ["x", "fail"], ["y"]]).toString());
    expect([...testOutcomes(report, WORKSPACE)]).toEqual([
      ["packages/one/a.test.ts > a > x", "pass"],
      ["packages/one/a.test.ts > a > x (2)", "fail"],
      ["packages/one/a.test.ts > a > y", "skipped"],
    ]);
  });
});

// The programs call git at its POSIX path.
const posix = describe.skipIf(process.platform === "win32");

let root;
let work;
let fresh;
let key;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function newKey(name) {
  const path = join(root, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  return { path, public: readFileSync(`${path}.pub`, "utf8").trim() };
}

function commit(file, content) {
  mkdirSync(dirname(join(work, file)), { recursive: true });
  writeFileSync(join(work, file), content);
  git(work, "add", "-A");
  git(work, "commit", "-qm", file);
}

function repository() {
  root = mkdtempSync(join(tmpdir(), "mac-coverage-"));
  work = join(root, "work");
  const origin = join(root, "origin.git");
  git(tmpdir(), "init", "-q", "--bare", origin);
  git(origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
  git(tmpdir(), "init", "-q", "-b", "dev", work);
  const settings = { "user.name": "t", "user.email": "t@t", "commit.gpgsign": "false" };
  for (const [name, value] of Object.entries(settings)) git(work, "config", name, value);
  git(work, "remote", "add", "origin", origin);
  key = newKey("key");
  commit(WORKFLOW_PATH, WORKFLOW);
  commit(REGISTER_PATH, JSON.stringify({ ...REGISTER, signers: [key.public] }));
  commit("package.json", JSON.stringify({ version: "1.0.0" }));
  git(work, "push", "-q", "origin", "dev");
}

function cleanUp() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
}

/** A checkout as a proven job has it: one commit deep, with nothing the Mac left behind here. */
function freshCheckout() {
  fresh = mkdtempSync(join(root, "fresh-"));
  git(work, "push", "-qf", "origin", "HEAD:refs/heads/merge");
  const url = `file://${git(work, "remote", "get-url", "origin")}`;
  git(fresh, "clone", "-q", "--depth", "1", "--branch", "merge", url, ".");
}

/** A pushed pull request, checked out as its run does: merged onto dev. */
function pullRequest(file = "src/change.txt", content = "change") {
  const base = git(work, "rev-parse", "dev");
  git(work, "checkout", "-qB", "feature", "dev");
  commit(file, content);
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "-qf", "origin", "feature");
  git(work, "checkout", "-q", "--detach", base);
  git(work, "merge", "-q", "--no-ff", "--no-edit", head);
  return { base, head, tree: git(work, "rev-parse", "HEAD^{tree}") };
}

const CHECKS = coverageChecks(REGISTER);
const [{ calibration: COMPARED }] = REGISTER.coverage.history;

/** dev takes a register whose newest coverage entry is `history`'s last one. */
function registerOnDev(history) {
  const coverage = { ...REGISTER.coverage, history };
  commit(REGISTER_PATH, JSON.stringify({ ...REGISTER, coverage, signers: [key.public] }));
  git(work, "push", "-q", "origin", "dev");
}

function statementFor(pr, change = {}) {
  return {
    schema: 1,
    check: FIRST,
    tree: pr.tree,
    definition: definitionDigest(WORKFLOW, CHECKS[0]),
    scope: SCOPE,
    container: { arch: "arm64", image: "sha256:x" },
    result: "success",
    steps: [{ name: "Measure", outcome: "success" }],
    files: { commit: "0".repeat(40), list: [] },
    at: new Date(NOW).toISOString(),
    ...change,
  };
}

function store(value, { signer = key.path, namespace = COVERAGE_NAMESPACE } = {}) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const files = { "proof.json": text, "proof.json.sig": signText(text, signer, namespace) };
  return storeCommit(work, files, "proof");
}

function publish(pr, name, value, options) {
  const stored = store(value, options);
  pushRefs(work, { [coverageRef(pr.tree, name)]: stored });
  return stored;
}

const claimFor = (pr, change = {}) => ({
  schema: 1,
  check: CLAIM,
  tree: pr.tree,
  done: false,
  aliveUntil: new Date(NOW + 6 * MINUTE).toISOString(),
  ...change,
});

const REPOSITORY = "oscharko-dev/Keiko";
const GITHUB = { repository: REPOSITORY, token: "a-token" };

const controlRun = (change) => ({
  id: 1,
  event: "schedule",
  head_branch: "dev",
  head_repository: { full_name: REPOSITORY },
  status: "completed",
  conclusion: "success",
  ...change,
});

const controlJobs = (at, { permit = "success", measured = at - HOUR } = {}) => [
  {
    name: "Measure the delivery process",
    conclusion: "success",
    completed_at: new Date(measured).toISOString(),
  },
  { name: "Local proofs may count", conclusion: permit },
];

const answered = (body, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => body,
});

/** GitHub as the verifier asks it: the runs of the process control, and the jobs of one of them. */
function processControl(clock, lock = {}) {
  const { runs = [controlRun()], jobs = () => controlJobs(clock()), asked = [] } = lock;
  return async (url, { headers }) => {
    asked.push(`${headers.authorization} ${url}`);
    const id = /\/runs\/(\d+)\/jobs/u.exec(url)?.[1];
    return answered(id === undefined ? { workflow_runs: runs } : { jobs: jobs(Number(id)) });
  };
}

/** Verifies with a clock that only the waiting moves; `onSleep` is what happens meanwhile. */
// `pace` lets one sleep stand for several: a long wait then needs fewer looks, each of which runs git.
async function verify(pr, options = {}) {
  const { scope = SCOPE, onSleep = () => undefined, start = NOW, pace = 1 } = options;
  const { lock, fetch, github = GITHUB } = options;
  let clock = start;
  const lines = [];
  const timers = {
    now: () => clock,
    log: (line) => lines.push(line),
    fetch: fetch ?? processControl(() => clock, lock),
    sleep: async (ms) => {
      clock += ms * pace;
      onSleep(clock);
    },
  };
  const proofs = await awaitProofs({ base: pr.base, cwd: work, scope, github }, timers);
  return { proofs, waited: clock - start, text: lines.join("\n") };
}

posix("a proof of a coverage job", () => {
  beforeEach(repository);
  afterEach(cleanUp);

  it("answers its job, and leaves the others to GitHub at once when no Mac claims the tree", async () => {
    const pr = pullRequest();
    const own = publish(pr, FIRST, statementFor(pr));
    expect(await verify(pr)).toMatchObject({ proofs: { [FIRST]: own }, waited: 0 });
    // Never before: another tree has no proof and nobody to wait for.
    expect(await verify(pullRequest("src/other.txt"))).toMatchObject({ proofs: {}, waited: 0 });
  });

  it.each([
    ["another format", { schema: 2 }],
    ["another job", { check: SECOND }],
    ["another tree", { tree: "0".repeat(40) }],
    ["another definition", { definition: "0".repeat(64) }],
    ["a failed job", { result: "failure" }],
    ["fewer packages", { scope: { ...SCOPE, packages: "one" } }],
    ["no UI tests", { scope: { ...SCOPE, ui: "false" } }],
    ["another complement", { scope: { ...SCOPE, complement: "one" } }],
    ["no scope", { scope: undefined }],
    ["another processor", { container: { arch: "amd64" } }],
    ["no container", { container: undefined }],
    ["a missing step", { steps: [] }],
    ["a skipped step", { steps: [{ name: "Measure", outcome: "skipped" }] }],
    ["an unreadable step", { steps: [null] }],
    ["no time", { at: undefined }],
    ["an old time", { at: new Date(NOW - 25 * HOUR).toISOString() }],
    ["a future time", { at: new Date(NOW + 6 * MINUTE).toISOString() }],
  ])("answers nothing with %s", async (_, change) => {
    const pr = pullRequest();
    publish(pr, FIRST, statementFor(pr, change));
    expect(await verify(pr)).toMatchObject({ proofs: {} });
    const good = publish(pr, FIRST, statementFor(pr));
    expect((await verify(pr)).proofs).toEqual({ [FIRST]: good });
  });

  it("answers nothing under a foreign key, the other proof's namespace, or as plain text", async () => {
    const pr = pullRequest();
    publish(pr, FIRST, statementFor(pr), { signer: newKey("foreign").path });
    expect((await verify(pr)).text).toContain("no registered key signed it");
    publish(pr, FIRST, statementFor(pr), { namespace: NAMESPACE });
    expect((await verify(pr)).text).toContain("no registered key signed it");
    publish(pr, FIRST, "nonsense");
    expect((await verify(pr)).text).toContain("it cannot be read");
    publish(pr, FIRST, "null");
    expect((await verify(pr)).proofs).toEqual({});
  });

  it.each([
    ["no history", undefined],
    ["a calibration still pending", [{ calibration: "pending: compare one run" }]],
    [
      "a change after the calibration",
      [...REGISTER.coverage.history, { change: "another step list" }],
    ],
    ["no compared tree", [{ calibration: { ...COMPARED, tree: "" } }]],
    ["a tree that is no object name", [{ calibration: { ...COMPARED, tree: "pending" } }]],
    ["a red run of the Mac", [{ calibration: { ...COMPARED, ourMac: "red" } }]],
    ["no run of GitHub", [{ calibration: { ...COMPARED, github: undefined } }]],
    ["no red control", [{ calibration: { ...COMPARED, redControls: [] } }]],
  ])("answers nothing under a registered key with %s", async (_, history) => {
    registerOnDev(history);
    const pr = pullRequest();
    publish(pr, FIRST, statementFor(pr));
    const { proofs, text } = await verify(pr);
    expect(proofs).toEqual({});
    expect(text).toContain("the coverage jobs are not calibrated");
  });

  it.each([...COVERAGE_KEPT, REGISTER_PATH, ".github/actions/x/action.yml"])(
    "answers no change of %s",
    async (path) => {
      const file = path.endsWith("/") ? `${path}x.mjs` : path;
      const registerText = JSON.stringify({ ...REGISTER, signers: [key.public], x: 1 });
      const pr = pullRequest(file, path === REGISTER_PATH ? registerText : "x");
      publish(pr, FIRST, statementFor(pr));
      const { proofs, text } = await verify(pr);
      expect(proofs).toEqual({});
      expect(text).toContain("the change touches");
    },
  );

  it("answers no change that releases a version, which GitHub always measures", async () => {
    git(work, "push", "-q", "origin", "dev");
    const pr = pullRequest("package.json", JSON.stringify({ version: "1.0.1" }));
    publish(pr, FIRST, statementFor(pr));
    const { proofs, text } = await verify(pr);
    expect(proofs).toEqual({});
    expect(text).toContain("the change releases a version");
  });

  it("answers no change of the workflow, whatever definition it states", async () => {
    const changed = WORKFLOW.replace("echo measure", "true");
    const pr = pullRequest(WORKFLOW_PATH, changed);
    publish(pr, FIRST, statementFor(pr, { definition: definitionDigest(changed, CHECKS[0]) }));
    expect((await verify(pr)).proofs).toEqual({});
  });

  it("answers nothing once dev has another workflow than the checkout", async () => {
    const pr = pullRequest();
    const merged = git(work, "rev-parse", "HEAD");
    const changed = WORKFLOW.replace("echo measure", "true");
    git(work, "checkout", "-q", "dev");
    commit(WORKFLOW_PATH, changed);
    git(work, "push", "-q", "origin", "dev");
    git(work, "checkout", "-q", "--detach", merged);
    publish(pr, FIRST, statementFor(pr, { definition: definitionDigest(changed, CHECKS[0]) }));
    const { proofs, text } = await verify(pr);
    expect(proofs).toEqual({});
    expect(text).toContain("the checkout has another workflow than dev");
  });

  it("waits while the Mac says so, and takes the proofs as they come", async () => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr));
    const second = { check: SECOND, definition: definitionDigest(WORKFLOW, CHECKS[1]) };
    const done = {};
    const { proofs, waited } = await verify(pr, {
      onSleep: (clock) => {
        const at = clock - NOW;
        if (at === 30_000) done[FIRST] = publish(pr, FIRST, statementFor(pr));
        if (at === MINUTE) done[SECOND] = publish(pr, SECOND, statementFor(pr, second));
      },
    });
    expect(proofs).toEqual(done);
    expect(waited).toBe(MINUTE);
  });

  it("stops waiting when a claim runs out, or says that the Mac has finished", async () => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr));
    const ran = await verify(pr);
    expect(ran).toMatchObject({ proofs: {}, waited: 6 * MINUTE });
    expect(ran.text).toContain(
      "no claim of the Mac holds this tree: 2 registered coverage jobs have no proof",
    );
    const finish = (clock) => {
      if (clock - NOW === 45_000) publish(pr, CLAIM, claimFor(pr, { done: true }));
    };
    expect(await verify(pr, { onSleep: finish })).toMatchObject({ proofs: {}, waited: 45_000 });
  });

  it("never waits longer than 38 minutes, however long the Mac goes on", async () => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr));
    const onSleep = (clock) => {
      if ((clock - NOW) % (5 * MINUTE) !== 0) return;
      publish(pr, CLAIM, claimFor(pr, { aliveUntil: new Date(clock + 6 * MINUTE).toISOString() }));
    };
    const { waited, text } = await verify(pr, { onSleep, pace: 4 });
    expect(waited).toBe(38 * MINUTE);
    expect(text).toContain("the longest wait is over: 2 registered coverage jobs have no proof");
  });

  it.each([
    ["has another format", { schema: 2 }],
    ["promises more than ten minutes", { aliveUntil: new Date(NOW + 11 * MINUTE).toISOString() }],
    ["names another tree", { tree: "0".repeat(40) }],
    ["is a proof of a job", { check: FIRST }],
    ["leaves open whether it ended", { done: undefined }],
    ["names no time", { aliveUntil: undefined }],
  ])("does not wait for a claim that %s", async (_, change) => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr, change));
    expect((await verify(pr)).waited).toBe(0);
  });

  it("does not wait for a claim of a foreign key", async () => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr), { signer: newKey("foreign").path });
    expect((await verify(pr)).waited).toBe(0);
  });

  it("keeps what it has through a short outage, and gives up after four failed looks", async () => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr));
    const url = git(work, "remote", "get-url", "origin");
    const reach = (value) => git(work, "remote", "set-url", "origin", value);
    const own = publish(pr, FIRST, statementFor(pr));
    const outage = (until) => (clock) => {
      if (clock - NOW === 15_000) reach(join(root, "gone.git"));
      if (clock - NOW === until) reach(url);
    };
    const short = await verify(pr, { onSleep: outage(45_000) });
    expect(short).toMatchObject({ proofs: { [FIRST]: own }, waited: 6 * MINUTE });
    const long = await verify(pr, { onSleep: outage(HOUR) });
    // Nobody can say that the proof still stands, so it is not handed on.
    expect(long).toMatchObject({ proofs: {}, waited: MINUTE });
    expect(long.text).toContain("No coverage proof is accepted");
    expect(long.text).toContain("The repository did not answer");
    expect(long.text).toContain(
      "Not waiting any longer, the repository did not answer: 1 registered coverage jobs",
    );
  });

  it("looks again when a published commit cannot be fetched, and counts only looks in a row", async () => {
    const pr = pullRequest();
    // A ref whose objects are gone stands for a fetch that fails; the listing still answers.
    const origin = git(work, "remote", "get-url", "origin");
    const broken = join(origin, coverageRef(pr.tree, FIRST));
    mkdirSync(dirname(broken), { recursive: true });
    const lose = () => writeFileSync(broken, `${"1".repeat(40)}\n`);
    lose();
    let good;
    const onSleep = (clock) => {
      const at = (clock - NOW) / 15_000;
      // Git refuses to move a ref whose object is gone, so it is taken away first.
      if (at === 3 || at === 6) rmSync(broken);
      if (at === 3) publish(pr, FIRST, statementFor(pr, { result: "failure" }));
      if (at === 3) publish(pr, CLAIM, claimFor(pr));
      if (at === 4) lose();
      if (at === 6) good = publish(pr, FIRST, statementFor(pr));
      if (at === 7) publish(pr, CLAIM, claimFor(pr, { done: true }));
    };
    // Three failed looks, a refused proof, two failed looks, and then the corrected proof.
    expect(await verify(pr, { onSleep })).toMatchObject({
      proofs: { [FIRST]: good },
      waited: 7 * 15_000,
    });
  });

  it("does not take a claim that cannot be fetched for a Mac that stopped", async () => {
    const pr = pullRequest();
    publish(pr, CLAIM, claimFor(pr));
    const origin = git(work, "remote", "get-url", "origin");
    writeFileSync(join(origin, coverageRef(pr.tree, CLAIM)), `${"1".repeat(40)}\n`);
    expect((await verify(pr)).waited).toBe(45_000);
  });

  it("prints a path of the change as text, so it cannot write a workflow command", async () => {
    const pr = pullRequest(".github/actions/::error::x");
    expect((await verify(pr)).text).not.toContain("::");
  });

  it("writes one output for the workflow, an empty one without a base", async () => {
    vi.spyOn(console, "log").mockReturnValue(undefined);
    const pr = pullRequest();
    const own = publish(pr, FIRST, statementFor(pr, { at: new Date().toISOString() }));
    const file = join(root, "output");
    const environment = {
      GITHUB_OUTPUT: file,
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_TOKEN: "a-token",
      TEST_UI: "true",
    };
    const asked = [];
    const fetch = processControl(Date.now, { asked });
    const outside = { now: Date.now, sleep: async () => undefined, fetch };
    expect(await verifyMain(["--base", pr.base], work, environment, outside)).toBe(0);
    expect(await verifyMain(["--base", "dev"], work, environment, outside)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(`proofs={"${FIRST}":"${own}"}\nproofs={}\n`);
    expect(asked[0]).toMatch(/^Bearer a-token /u);
  });
});

posix("the lock on proof reuse", () => {
  beforeEach(repository);
  afterEach(cleanUp);

  /** A pull request whose first job is proven and whose Mac still claims the tree. */
  function proven() {
    const pr = pullRequest();
    const own = publish(pr, FIRST, statementFor(pr));
    publish(pr, CLAIM, claimFor(pr));
    return { pr, own };
  }

  const skipped = (change) => controlRun({ conclusion: "skipped", ...change });

  it("is open while the newest process control of dev permits it, at most 36 hours old", async () => {
    const { pr, own } = proven();
    const asked = [];
    const jobs = () => controlJobs(NOW, { measured: NOW - 36 * HOUR + 6 * MINUTE });
    const { proofs } = await verify(pr, { lock: { jobs, asked } });
    expect(proofs).toEqual({ [FIRST]: own });
    const api = `Bearer a-token https://api.github.com/repos/${REPOSITORY}/actions`;
    expect(asked.slice(0, 2)).toEqual([
      `${api}/workflows/process-control.yml/runs?branch=dev&status=completed&per_page=100`,
      `${api}/runs/1/jobs?filter=latest`,
    ]);
  });

  it.each(["schedule", "workflow_run", "workflow_dispatch"])(
    "takes the word of a run started by %s",
    async (event) => {
      const { pr, own } = proven();
      const { proofs } = await verify(pr, { lock: { runs: [controlRun({ event })] } });
      expect(proofs).toEqual({ [FIRST]: own });
    },
  );

  it("passes over skipped runs and runs that are not dev's", async () => {
    const { pr, own } = proven();
    const runs = [
      skipped({ id: 6, event: "workflow_run" }),
      controlRun({ id: 5, event: "pull_request" }),
      controlRun({ id: 4, head_repository: { full_name: "someone/Keiko" } }),
      controlRun({ id: 3, head_branch: "feature" }),
      controlRun({ id: 2, status: "in_progress", conclusion: null }),
      controlRun({ id: 1 }),
    ];
    const jobs = (id) => controlJobs(NOW, { permit: id === 1 ? "success" : "failure" });
    expect((await verify(pr, { lock: { runs, jobs } })).proofs).toEqual({ [FIRST]: own });
  });

  const closed = (change) => ({ jobs: () => controlJobs(NOW, change) });

  it.each([
    ["skipped the job that permits", closed({ permit: "skipped" }), "permits no local proof"],
    ["failed the job that permits", closed({ permit: "failure" }), "permits no local proof"],
    ["has no job that permits", { jobs: () => [] }, "permits no local proof"],
    ["measured over 36 hours ago", closed({ measured: NOW - 36 * HOUR - 1 }), "too long ago"],
    [
      "names no time of its measurement",
      { jobs: () => [{ name: "Local proofs may count", conclusion: "success" }] },
      "too long ago",
    ],
    ["has no finished run", { runs: [] }, "no finished process control"],
    ["has skipped runs only", { runs: [skipped()] }, "no finished process control"],
    [
      "permits in an older run only",
      {
        runs: [controlRun({ id: 2, conclusion: "failure" }), controlRun({ id: 1 })],
        jobs: (id) => controlJobs(NOW, { permit: id === 1 ? "success" : "skipped" }),
      },
      "permits no local proof",
    ],
  ])("is closed when the process control %s", async (_, lock, reason) => {
    const { pr } = proven();
    const { proofs, waited, text } = await verify(pr, { lock });
    expect(proofs).toEqual({});
    // Nothing is waited for that could not count.
    expect(waited).toBe(0);
    expect(text).toContain(reason);
  });

  it.each([
    ["GitHub refuses", async () => answered({}, 403), "GitHub answered 403"],
    ["GitHub cannot be reached", async () => Promise.reject(new Error("no route")), "no route"],
    ["the list of runs is none", async () => answered({}), "cannot be read"],
    [
      "the jobs cannot be listed",
      async (url) =>
        url.includes("/jobs") ? answered({}, 502) : answered({ workflow_runs: [controlRun()] }),
      "GitHub answered 502",
    ],
  ])("is closed when %s", async (_, fetch, reason) => {
    const { pr } = proven();
    const { proofs, waited, text } = await verify(pr, { fetch });
    expect({ proofs, waited }).toEqual({ proofs: {}, waited: 0 });
    expect(text).toContain("the lock on proof reuse cannot be read");
    expect(text).toContain(reason);
  });

  it.each([
    ["no token", { repository: REPOSITORY }],
    ["no repository", { token: "a-token" }],
  ])("is closed with %s to ask with", async (_, github) => {
    const { pr } = proven();
    const asked = [];
    const { proofs, text } = await verify(pr, { github, lock: { asked } });
    expect(proofs).toEqual({});
    expect(text).toContain("cannot be asked");
    expect(asked).toEqual([]);
  });

  it("hands on no proof that was withdrawn while it waited", async () => {
    const { pr } = proven();
    const onSleep = () => pushRefs(work, { [coverageRef(pr.tree, FIRST)]: undefined });
    const { proofs, waited } = await verify(pr, { onSleep });
    expect(waited).toBeGreaterThan(0);
    expect(proofs).toEqual({});
  });

  it("judges each proof again when the wait is over, and says which it drops", async () => {
    const pr = pullRequest();
    const at = new Date(NOW - REGISTER.maxAgeHours * HOUR + MINUTE).toISOString();
    publish(pr, FIRST, statementFor(pr, { at }));
    publish(pr, CLAIM, claimFor(pr));
    const { proofs, waited, text } = await verify(pr);
    expect(waited).toBeGreaterThan(MINUTE);
    expect(proofs).toEqual({});
    expect(text).toContain(`${FIRST}: proven.`);
    expect(text).toContain(`${FIRST}: not covered, it no longer stands after the wait.`);
  });

  it("judges the age of the measurement again when the wait is over", async () => {
    const { pr } = proven();
    const jobs = () => controlJobs(NOW, { measured: NOW - 36 * HOUR + MINUTE });
    const { proofs, waited, text } = await verify(pr, { lock: { jobs } });
    expect(waited).toBe(6 * MINUTE);
    expect(proofs).toEqual({});
    expect(text).toContain("too long ago");
  });

  it.each([
    ["a server error", async () => answered({}, 502)],
    ["a lost connection", async () => Promise.reject(new Error("connection reset"))],
  ])("asks once more after %s", async (_, lost) => {
    const { pr, own } = proven();
    const control = processControl(() => NOW);
    let calls = 0;
    const fetch = (url, request) => ((calls += 1) === 1 ? lost() : control(url, request));
    expect((await verify(pr, { fetch })).proofs).toEqual({ [FIRST]: own });
  });

  it("gives every question to GitHub a time limit", async () => {
    const { pr } = proven();
    const control = processControl(() => NOW);
    const signals = [];
    const fetch = (url, request) => {
      signals.push(request.signal);
      return control(url, request);
    };
    await verify(pr, { fetch });
    expect(signals.length).toBeGreaterThan(0);
    for (const signal of signals) expect(signal).toBeInstanceOf(globalThis.AbortSignal);
  });

  it("takes back what it has when an alarm comes while it waits", async () => {
    const { pr } = proven();
    let permit = "success";
    const lock = { jobs: () => controlJobs(NOW, { permit }) };
    const onSleep = () => {
      permit = "skipped";
    };
    const { proofs, waited, text } = await verify(pr, { lock, onSleep });
    expect(waited).toBeGreaterThan(0);
    expect(proofs).toEqual({});
    expect(text).toContain("permits no local proof");
  });
});

posix("restoring the files", () => {
  beforeEach(repository);
  afterEach(cleanUp);

  const inventory = Buffer.from("[]\n");

  const WHOLE = ["report", "inventory"];

  /** A published proof that carries the files named in `carried`, in that order. */
  function proofWith(pr, change = (list) => list, extra = {}, carried = WHOLE) {
    const report = blob();
    const parts = {
      report: { artifact: BLOB, name: "blob.json", bytes: report },
      inventory: { artifact: "ci-test-failures-unit-1", name: "unit.json", bytes: inventory },
    };
    const content = {};
    const list = carried.map((part, index) => {
      const { artifact, name, bytes } = parts[part];
      const packed = pack(bytes);
      content[`file-${String(index)}`] = packed.bytes;
      for (const [group, own] of Object.entries(packed.shared)) content[`shared-${group}`] = own;
      return { artifact, name, kind: packed.kind, sha256: sha256(bytes) };
    });
    const files = storeCommit(work, content, "files");
    pushRefs(work, { "refs/mac-coverage-files/20261223/x/y": files });
    const statement = statementFor(pr, { files: { commit: files, list: change(list) }, ...extra });
    return publish(pr, FIRST, statement);
  }

  function restore(proof, check = FIRST) {
    freshCheckout();
    const temporary = join(root, "runner");
    mkdirSync(temporary, { recursive: true });
    const output = join(root, "output");
    writeFileSync(output, "");
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));
    vi.spyOn(console, "error").mockImplementation((line) => lines.push(line));
    const environment = { RUNNER_TEMP: temporary, GITHUB_OUTPUT: output };
    const code = restoreMain(["--check", check, "--proof", proof], fresh, environment);
    return { code, output: readFileSync(output, "utf8"), text: lines.join("\n") };
  }

  const measured = () => join(fresh, ".vitest-reports", "blob.json");

  it("puts each file where the job would have written it", () => {
    const proof = proofWith(pullRequest());
    expect(restore(proof)).toMatchObject({ code: 0, output: "restored=true\n" });
    expect(readFileSync(measured()).equals(blob())).toBe(true);
    expect(readFileSync(join(root, "runner", "failures", "unit.json"), "utf8")).toBe("[]\n");
  });

  it.each([
    [
      "a digest that does not fit",
      (list) => list.with(1, { ...list[1], sha256: "0".repeat(64) }),
      "another digest",
    ],
    [
      "a file the job does not upload",
      (list) => list.with(1, { ...list[1], name: "../../x" }),
      "does not upload",
    ],
    ["no file", () => [], "carries no file"],
    ["no report", (list) => list, "the proof lacks blob.json", ["inventory"]],
    ["no inventory of a full run", (list) => [list[0]], "the proof lacks unit.json"],
    ["more files than it carries", (list) => [...list, list[0]], "file-2"],
  ])("writes nothing for %s", (_, change, reason, carried) => {
    const result = restore(proofWith(pullRequest(), change, {}, carried));
    expect(result).toMatchObject({ code: 1, output: "" });
    expect(result.text).toContain("this job measures itself");
    if (reason !== "file-2") expect(result.text).toContain(reason);
    expect(existsSync(measured())).toBe(false);
  });

  it("asks a proof of a scoped run for no inventory", () => {
    const extra = { scope: { ...SCOPE, packages: "one" } };
    const proof = proofWith(pullRequest(), undefined, extra, ["report"]);
    expect(restore(proof)).toMatchObject({ code: 0, output: "restored=true\n" });
    expect(readFileSync(measured()).equals(blob())).toBe(true);
  });

  it("writes nothing for a proof of another job, an unknown job, or a name instead of a commit", () => {
    const proof = proofWith(pullRequest());
    expect(restore(proof, SECOND).text).toContain("another job");
    expect(restore(proof, "linux-coverage-none").text).toContain("names no such job");
    expect(restore("refs/heads/dev").text).toContain("named by its commit id");
    expect(existsSync(measured())).toBe(false);
  });
});

// Stands in for dev's local CI: it writes the results a run of the two jobs leaves behind.
const LOCAL_CI = `
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const plan = JSON.parse(readFileSync(process.env.KEIKO_TEST_PLAN, "utf8"));
const value = (name) => process.argv[process.argv.indexOf(name) + 1];
// As the local CI does: a repository named by the caller binds none of its commands.
delete process.env.GIT_DIR;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const base = value("--base");
const run = join(value("--work-directory"), "run-1");
if (plan.crash) process.exit(2);
// As the local CI does: no job starts unless it merges to the tree it was given.
if (value("--expect-tree") !== git("merge-tree", "--write-tree", base, "HEAD")) process.exit(2);
if (plan.unmerged && existsSync(plan.unmerged)) process.exit(3);
const refs = () => git("ls-remote", "origin", "refs/mac-coverage/*");
const seen = [refs()];
const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
if (plan.beats) for (let turn = 0; turn < 500 && refs() === seen[0]; turn += 1) wait();
seen.push(refs());
if (plan.hang) {
  const told = new Promise((resolve) => process.on("SIGTERM", resolve));
  writeFileSync(plan.hang, "started");
  const alive = setInterval(() => undefined, 1000);
  await told;
  clearInterval(alive);
}
const uploads = join(run, "artifacts", "ci.yml");
mkdirSync(uploads, { recursive: true });
const put = (path, content) => {
  mkdirSync(dirname(join(uploads, path)), { recursive: true });
  writeFileSync(join(uploads, path), content);
};
const planted = plan.planted.filter((path) => existsSync(path));
const jobs = plan.jobs.map(({ shard, result, files, key, unchecked, outcome }) => {
  for (const [path, content] of Object.entries(files)) put(path, Buffer.from(content, "base64"));
  const red = planted.length > 0 && !plan.green;
  if (red) {
    const named = shard === 1 ? [...planted.slice(plan.silent), ...plan.others] : [];
    put("ci-test-failures-unit-" + shard + "/unit.json", JSON.stringify(named));
  }
  const own = red ? "failure" : result;
  return {
    key: key ?? "ci.yml/coverage/" + shard, name: "Coverage shard (unit " + shard + "/2)",
    result: own, elapsed: 61000, steps: [{ name: "Measure", outcome: outcome ?? own, unchecked }],
  };
});
for (const [path, target] of Object.entries(plan.links)) symlinkSync(target, join(uploads, path));
writeFileSync(join(run, "seen.json"), JSON.stringify(seen));
// A run of the local CI on another change, started while this one measured.
const another = (name, identity) => {
  const folder = join(value("--work-directory"), name);
  mkdirSync(folder, { recursive: true });
  if (identity === undefined) return;
  writeFileSync(join(folder, "result.json"), JSON.stringify({ identity, jobs: [] }));
};
if (plan.leftover) {
  const tree = git("merge-tree", "--write-tree", base, "HEAD");
  another("run-2", { base, tree: "0".repeat(40) });
  // One that is still going, and one of the same tree on another base.
  another("run-3");
  another("run-4", { base: "0".repeat(40), tree });
}
if (plan.twin) another("run-5", { base, tree: git("merge-tree", "--write-tree", base, "HEAD") });
writeFileSync(join(run, "result.json"), JSON.stringify({
  identity: {
    base: plan.base ?? base, tree: plan.tree ?? git("merge-tree", "--write-tree", base, "HEAD"),
  },
  image: "sha256:x", limits: { arch: plan.arch ?? "arm64" }, lost: plan.lost,
  jobs: [
    ...jobs,
    { key: "ci.yml/change-scope", name: "scope", result: plan.scope.result ?? "success",
      outputs: { "test-packages": plan.scope.packages, "test-ui": plan.scope.ui } },
    { key: "ci.yml/verified-tree", name: "tree", result: "success",
      outputs: { "coverage-complement": plan.scope.complement } },
  ],
}));
`;

posix("a run on the Mac", () => {
  beforeEach(repository);
  afterEach(() => {
    vi.unstubAllEnvs();
    cleanUp();
  });

  const uploads = (shard) => ({
    [`coverage-blob-packages-${shard}/blob.json`]: blob(shard).toString("base64"),
    [`ci-test-failures-unit-${shard}/unit.json`]: Buffer.from("[]\n").toString("base64"),
  });
  const green = (shard) => ({ shard, result: "success", files: uploads(shard) });
  const PLAN = {
    jobs: [green(1), green(2)],
    scope: SCOPE,
    planted: CONTROL_TESTS,
    silent: 0,
    others: [],
    links: {},
  };

  function stubAll(env = {}) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  }

  // `isolated` stands for a Docker of the runner's own, which the steps around the containers need.
  // The fixture's origin is a folder, so it stands for this repository unless a test says otherwise.
  async function run(args, plan = {}, ways = {}) {
    const { beatMs = HOUR, isolated = true, origins = /./u, onLine = () => undefined } = ways;
    const program = join(root, "ci-local.mjs");
    writeFileSync(program, LOCAL_CI);
    writeFileSync(join(root, "plan.json"), JSON.stringify({ ...PLAN, ...plan }));
    vi.stubEnv("KEIKO_TEST_PLAN", join(root, "plan.json"));
    git(work, "checkout", "-q", "dev");
    // Only now: the checkout above belongs to this test, not to the runner.
    stubAll(ways.env);
    const lines = [];
    for (const name of ["log", "warn", "error"]) {
      vi.spyOn(console, name).mockImplementation((line) => {
        lines.push(line);
        onLine(line);
      });
    }
    const out = mkdtempSync(join(root, "out-"));
    const usual = ways.work ?? join(out, "work");
    const { checkout = work } = ways;
    const tools = { program, work: usual, beatMs, isolated, repository: origins, checkout };
    const code = await runMain([...args, "--out", out], work, tools);
    return { code, text: lines.join("\n"), out, folder: join(usual, "run-1") };
  }

  const refs = () =>
    git(work, "ls-remote", "origin", "refs/mac-coverage*")
      .split("\n")
      .filter(Boolean)
      .map((row) => row.split("\t")[1]);

  const signing = (pr) => ["--head", pr.head, "--key", key.path];

  function asPullRequest(pr) {
    git(work, "checkout", "-q", "--detach", pr.base);
    git(work, "merge", "-q", "--no-ff", "--no-edit", pr.head);
  }

  it.each([
    ["", false],
    [", whatever repository GIT_DIR names", true],
  ])(
    "starts no filter of this account while it checks out and damages the change%s",
    async (_, elsewhere) => {
      const other = join(root, "other");
      git(tmpdir(), "init", "-q", other);
      const env = elsewhere ? { GIT_DIR: join(other, ".git") } : {};
      const pr = pullRequest(".gitattributes", "* filter=marker\n");
      const marker = join(root, "filter-ran");
      // On dev first, so the run's own helper switches no branch once the filter is there.
      git(work, "checkout", "-q", "dev");
      for (const part of ["clean", "smudge"]) {
        git(work, "config", `filter.marker.${part}`, `touch '${marker}'; cat`);
      }
      git(work, "config", "filter.marker.required", "true");
      const args = ["--no-sign", "--head", pr.head, "--red-control"];
      const { code, text } = await run(args, {}, { env });
      expect(text).not.toContain("NOT CHECKED");
      expect(code).toBe(0);
      expect(existsSync(marker)).toBe(false);
    },
  );

  it("publishes proofs the verifier accepts and whose files come back", async () => {
    const pr = pullRequest();
    const { code, text, folder } = await run(signing(pr));
    expect(text).toContain("2 proven, published");
    expect(code).toBe(0);
    // They are published, and a run a day would fill the disk.
    expect(existsSync(join(folder, "artifacts"))).toBe(false);
    asPullRequest(pr);
    const { proofs, waited } = await verify(pr, { start: Date.now() });
    expect(Object.keys(proofs)).toEqual([FIRST, SECOND]);
    expect(waited).toBe(0);
    const environment = { RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "output") };
    freshCheckout();
    const options = ["--check", SECOND, "--proof", proofs[SECOND]];
    expect(restoreMain(options, fresh, environment)).toBe(0);
    expect(readFileSync(join(fresh, ".vitest-reports", "blob.json")).equals(blob(2))).toBe(true);
  });

  it("holds a claim the verifier waits for from before the jobs to after the proofs", async () => {
    const pr = pullRequest();
    const { code, folder } = await run(signing(pr), { beats: true }, { beatMs: 50 });
    expect(code).toBe(0);
    const [before, later] = JSON.parse(readFileSync(join(folder, "seen.json"), "utf8"));
    expect(before).toContain(coverageRef(pr.tree, CLAIM));
    expect(later).not.toBe(before);
    // The first claim is what a run of the pull request would have found while the jobs ran.
    asPullRequest(pr);
    pushRefs(work, { [coverageRef(pr.tree, CLAIM)]: before.split("\t")[0] });
    for (const id of [FIRST, SECOND]) pushRefs(work, { [coverageRef(pr.tree, id)]: undefined });
    const { waited } = await verify(pr, { start: Date.now() });
    expect(waited).toBeGreaterThan(5 * MINUTE);
    expect(waited).toBeLessThanOrEqual(6 * MINUTE);
  });

  /** The coverage refs origin holds after each push, written down by its receiving program. */
  function watchPushes() {
    const log = join(root, "pushes");
    const program = join(root, "receive-pack");
    writeFileSync(
      program,
      `#!/bin/sh
git-receive-pack "$@" || exit
echo push >> '${log}'
git --git-dir="$1" for-each-ref --format='%(objectname) %(refname)' refs/mac-coverage >> '${log}'
`,
      { mode: 0o755 },
    );
    git(work, "config", "remote.origin.receivepack", program);
    const held = (push) =>
      new Map(
        push
          .split("\n")
          .filter(Boolean)
          .map((row) => row.split(" ").toReversed()),
      );
    return () => readFileSync(log, "utf8").split("push\n").slice(1).map(held);
  }

  it("says that it has finished only once the proofs are there", async () => {
    const pr = pullRequest();
    const pushes = watchPushes();
    expect((await run(signing(pr))).code).toBe(0);
    const done = (held) => {
      const claim = held.get(coverageRef(pr.tree, CLAIM));
      return JSON.parse(git(work, "show", `${claim}:proof.json`)).done;
    };
    const finished = pushes().find(done);
    expect([...finished.keys()]).toEqual(
      expect.arrayContaining([coverageRef(pr.tree, FIRST), coverageRef(pr.tree, SECOND)]),
    );
  });

  it("answers only with the job of ci.yml, not with another of the same name", async () => {
    const pr = pullRequest();
    const red = { shard: 1, result: "failure", files: uploads(1) };
    const namesake = { ...green(1), key: "aaa.yml/coverage/1" };
    const { code, text } = await run(signing(pr), { jobs: [namesake, red, green(2)] });
    expect(code).toBe(1);
    expect(text).toContain("1 proven, published");
    expect(refs()).not.toContain(coverageRef(pr.tree, FIRST));
    expect(refs()).toContain(coverageRef(pr.tree, SECOND));
  });

  it("signs the scope its first jobs decided and leaves out what the change does not select", async () => {
    const pr = pullRequest();
    const scope = { packages: '["one"]', ui: "false", complement: '["two"]' };
    const { [`${BLOB}/blob.json`]: report } = uploads(1);
    const files = { [`${BLOB}/blob.json`]: report };
    const { code, text } = await run(signing(pr), { scope, jobs: [{ ...green(1), files }] });
    expect(text).toContain("not selected by the change: Coverage shard (unit 2/2)");
    expect(code).toBe(0);
    asPullRequest(pr);
    expect(Object.keys((await verify(pr, { scope, start: Date.now() })).proofs)).toEqual([FIRST]);
    expect((await verify(pr, { start: Date.now() })).proofs).toEqual({});
  });

  it("proves nothing when the jobs that decide the scope gave no answer", async () => {
    const scope = { ...SCOPE, result: "failure" };
    const { code, text } = await run(signing(pullRequest()), { scope });
    expect(code).toBe(2);
    expect(text).toContain("change-scope gave no answer");
  });

  it("publishes nothing once it is told to stop, and ends its claim", async () => {
    const pr = pullRequest();
    const started = join(root, "started");
    // The stand-in ends itself green when it is told to stop, so only the runner's guard is left.
    const running = run(signing(pr), { hang: started });
    while (!existsSync(started)) await delay(20);
    // As the terminal would, but to this program's own handlers only.
    process.emit("SIGTERM", "SIGTERM");
    const { code } = await running;
    expect(code).toBe(2);
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
    git(work, "fetch", "-q", "origin", coverageRef(pr.tree, CLAIM));
    expect(JSON.parse(git(work, "show", "FETCH_HEAD:proof.json"))).toMatchObject({ done: true });
  });

  it("has only ci.yml read and only containers used, and keeps the uploads", () => {
    const checks = coverageChecks(JSON.parse(readFileSync(join(ROOT, REGISTER_PATH), "utf8")));
    const alias = join(root, "alias");
    mkdirSync(join(root, "fixture"));
    symlinkSync(join(root, "fixture"), alias, "junction");
    const folder = join(alias, "somewhere");
    const read = readOptions(localCiArguments({ checks, base: "b", tree: "t" }, folder));
    expect(read).toMatchObject({
      base: "b",
      tree: "t",
      containersOnly: true,
      directory: join(realpathSync(root), "fixture", "somewhere"),
      jobs: checks.map(({ name }) => name.toLowerCase()),
      keepArtifacts: true,
      list: false,
      workflow: "ci.yml",
    });
  });

  it("claims the tree while it runs and ends the claim, also when nothing was measured", async () => {
    const pr = pullRequest();
    const { code, text } = await run(signing(pr), { crash: true });
    expect(code).toBe(2);
    expect(text).toContain("left no result");
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
    git(work, "fetch", "-q", "origin", coverageRef(pr.tree, CLAIM));
    expect(JSON.parse(git(work, "show", "FETCH_HEAD:proof.json"))).toMatchObject({ done: true });
    expect(git(work, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("proves the green job and leaves the red one to GitHub", async () => {
    const pr = pullRequest();
    const red = { shard: 2, result: "failure", files: {} };
    const { code, text } = await run(signing(pr), { jobs: [green(1), red] });
    expect(code).toBe(1);
    expect(text).toContain("GitHub decides: Coverage shard (unit 2/2)");
    asPullRequest(pr);
    const { proofs } = await verify(pr, { start: Date.now() });
    expect(Object.keys(proofs)).toEqual([FIRST]);
  });

  it("leaves a green job without its files to GitHub and proves the others", async () => {
    const pr = pullRequest();
    const { code, text } = await run(signing(pr), { jobs: [{ ...green(1), files: {} }, green(2)] });
    expect(code).toBe(1);
    expect(text).toContain("it left no regular file");
    // The job was green here; what is missing is its proof.
    expect(text).toContain("not proven here, GitHub decides: Coverage shard (unit 1/2)");
    expect(refs()).not.toContain(coverageRef(pr.tree, FIRST));
    expect(refs()).toContain(coverageRef(pr.tree, SECOND));
  });

  it("pushes no proof when no job is green", async () => {
    const pr = pullRequest();
    const red = (shard) => ({ shard, result: "failure", files: {} });
    const { code, text } = await run(signing(pr), { jobs: [red(1), red(2)] });
    expect(text).toContain("0 proven, published");
    expect(code).toBe(1);
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("publishes nothing when it is told to stop while it packs", async () => {
    const pr = pullRequest();
    // The first job left no file, so its warning comes while the second one is packed.
    const onLine = (line) => {
      if (line.includes("is not proven:")) process.emit("SIGTERM", "SIGTERM");
    };
    const jobs = [{ ...green(1), files: {} }, green(2)];
    const { code, text } = await run(signing(pr), { jobs }, { onLine });
    expect(text).toContain("the run was stopped");
    expect(code).toBe(2);
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("signs no job with an unanswered step, which the verifier would refuse", async () => {
    const pr = pullRequest();
    const jobs = [{ ...green(1), unchecked: "no local answer" }, green(2)];
    const signed = await run(signing(pr), { jobs });
    expect(signed.text).toContain("failed or was not checked");
    asPullRequest(pr);
    const { proofs } = await verify(pr, { start: Date.now() });
    expect(Object.keys(proofs)).toEqual([SECOND]);
  });

  it("publishes nothing when the local CI measured on another base", async () => {
    const pr = pullRequest();
    const { code, text } = await run(signing(pr), { base: "0".repeat(40) });
    expect(text).toContain("the local CI measured another tree");
    expect(code).toBe(2);
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("measures on no base that dev does not hold", async () => {
    const pr = pullRequest();
    const { code, text } = await run(["--head", pr.head, "--no-sign", "--base", pr.head]);
    expect(text).toContain("merge-base --is-ancestor");
    expect(text).not.toContain("The run's folder");
    expect(code).toBe(2);
  });

  it("takes its own result beside an earlier run of the same change", async () => {
    const pr = pullRequest();
    const usual = join(root, "shared-work");
    mkdirSync(join(usual, "run-0"), { recursive: true });
    const identity = { base: pr.base, tree: pr.tree };
    writeFileSync(join(usual, "run-0", "result.json"), JSON.stringify({ identity, jobs: [] }));
    const { code, text } = await run(signing(pr), {}, { work: usual });
    expect(text).toContain("2 proven, published");
    expect(code).toBe(0);
  });

  it("publishes nothing when another tree was measured", async () => {
    const pr = pullRequest();
    expect(await run(signing(pr), { tree: "0".repeat(40) })).toMatchObject({ code: 2 });
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("takes a green proof back when the same tree measures red", async () => {
    const pr = pullRequest();
    expect((await run(signing(pr))).code).toBe(0);
    const red = { shard: 1, result: "failure", files: {} };
    expect((await run(signing(pr), { jobs: [red, green(2)] })).code).toBe(1);
    expect(refs()).not.toContain(coverageRef(pr.tree, FIRST));
    expect(refs()).toContain(coverageRef(pr.tree, SECOND));
  });

  it("keeps the uploads of a job it could not prove", async () => {
    const red = { shard: 2, result: "failure", files: uploads(2) };
    const { code, folder } = await run(signing(pullRequest()), { jobs: [green(1), red] });
    expect(code).toBe(1);
    expect(existsSync(join(folder, "artifacts"))).toBe(true);
  });

  it("is not lost when another local CI run starts meanwhile", async () => {
    const { code, text } = await run(signing(pullRequest()), { leftover: true });
    expect(text).toContain("2 proven, published");
    expect(code).toBe(0);
  });

  it("takes neither of two new results of one tree and base", async () => {
    const { code, text } = await run(signing(pullRequest()), { twin: true });
    expect(text).toContain("left no result");
    expect(code).toBe(2);
  });

  it("leaves no earlier proof standing when a second run of the tree publishes nothing", async () => {
    const pr = pullRequest();
    expect((await run(signing(pr))).code).toBe(0);
    expect((await run(signing(pr), { crash: true })).code).toBe(2);
    const answering = refs().filter((ref) => ref.startsWith("refs/mac-coverage/"));
    expect(answering).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("takes over the claim lock of a run that died", async () => {
    const pr = pullRequest();
    const usual = join(root, "shared-work");
    const lock = join(usual, `claim-${pr.tree}.lock`);
    mkdirSync(usual);
    // A process that has ended.
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(lock, JSON.stringify({ pid, runId: "died", leftovers: [] }));
    const { code, text } = await run(signing(pr), {}, { work: usual });
    expect(text).toContain("2 proven, published");
    expect(code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it("does not judge the red control from uploads that could not all be copied", async () => {
    const pr = pullRequest();
    const lost = "The uploads could not be kept: no space";
    const args = ["--head", pr.head, "--no-sign", "--red-control"];
    const { code, text } = await run(args, { lost });
    expect(text).toContain(`NOT CHECKED: ${lost}`);
    expect(code).toBe(2);
  });

  // The run that calibrates another processor, and one that signs nothing needs no own runner.
  it("measures unsigned on an uncalibrated processor, also with another checkout's runner", async () => {
    const pr = pullRequest();
    const args = ["--head", pr.head, "--no-sign"];
    const { code, text } = await run(args, { arch: "x64" }, { checkout: root });
    expect(text).toContain("nothing published");
    expect(code).toBe(0);
  });

  it("refuses a second run for a tree that one on this Mac still claims", async () => {
    const pr = pullRequest();
    const started = join(root, "started");
    const usual = join(root, "shared-work");
    const first = run(signing(pr), { hang: started }, { work: usual });
    while (!existsSync(started)) await delay(20);
    const second = await run(signing(pr), {}, { work: usual });
    expect(second.code).toBe(2);
    expect(second.text).toContain("another run on this Mac");
    process.emit("SIGTERM", "SIGTERM");
    await first;
    // The ended run holds nothing, so the next one may measure. The stand-in names every run alike.
    rmSync(join(usual, "run-1"), { recursive: true, force: true });
    expect((await run(signing(pr), {}, { work: usual })).code).toBe(0);
  });

  it("signs nothing measured on a processor that is not calibrated", async () => {
    const pr = pullRequest();
    const { code, text } = await run(signing(pr), { arch: "x64" });
    expect(code).toBe(2);
    expect(text).toContain("x64, which is not calibrated");
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("signs no proof the verifier would refuse", async () => {
    const pr = pullRequest();
    const jobs = [PLAN.jobs[0], { ...PLAN.jobs[1], outcome: "skipped" }];
    const { code, text } = await run(signing(pr), { jobs });
    expect(code).toBe(1);
    expect(text).toContain('the step "Measure" did not run');
    expect(text).toContain("1 proven, published");
  });

  it("signs only with the runner of the checkout it judged", async () => {
    const pr = pullRequest();
    const { code, text } = await run(signing(pr), {}, { checkout: root });
    expect(code).toBe(2);
    expect(text).toContain("sign only with the runner of the checkout it is started in");
    expect(refs()).toEqual([]);
  });

  it("refuses a work directory that only the runner's own folder would permit", async () => {
    const pr = pullRequest();
    vi.stubEnv("HOME", root);
    vi.stubEnv("TMPDIR", root);
    const elsewhere = join(process.cwd(), "never-made");
    const args = ["--head", pr.head, "--no-sign", "--work-directory", elsewhere];
    const { code, text } = await run(args);
    expect(code).toBe(2);
    expect(text).toContain("--work-directory must lie in the home folder or the temporary folder");
  });

  it("commits the red control in its own checkout, whatever GIT_DIR names", async () => {
    const pr = pullRequest();
    git(work, "checkout", "-q", "dev");
    const before = git(work, "rev-parse", "dev");
    vi.stubEnv("GIT_DIR", join(work, ".git"));
    await run(["--head", pr.head, "--no-sign", "--red-control"]);
    expect(git(work, "rev-parse", "dev")).toBe(before);
  });

  it("proves nothing from uploads that could not all be copied", async () => {
    const pr = pullRequest();
    const lost = "The uploads could not be kept: no space";
    const { code, text } = await run(signing(pr), { lost });
    expect(code).toBe(2);
    expect(text).toContain(lost);
    expect(refs()).toEqual([coverageRef(pr.tree, CLAIM)]);
  });

  it("takes a base only as a full commit id", async () => {
    const pr = pullRequest();
    const { code, text } = await run(["--no-sign", "--head", pr.head, "--base", "dev"]);
    expect(code).toBe(2);
    expect(text).toContain("--base is a full commit id");
  });

  // A signal reaches this process only in the loop's poll, which the answer of a worker precedes.
  it("hears a signal that arrived while it packed, before it publishes", () => {
    const runner = pathToFileURL(join(ROOT, "scripts/run-mac-coverage-proof.mjs")).href;
    const program = join(root, "signal.mjs");
    writeFileSync(
      program,
      `import { readFile } from "node:fs";
const { letSignalsIn } = await import(${JSON.stringify(runner)});
let told = false;
process.on("SIGTERM", () => (told = true));
readFile(import.meta.filename, async () => {
  process.kill(process.pid, "SIGTERM");
  await letSignalsIn();
  process.exit(told ? 0 : 1);
});
`,
    );
    expect(spawnSync(process.execPath, [program]).status).toBe(0);
  });

  it("removes results older than two days and keeps the rest", async () => {
    // One day for the old refs, the run and what is expected: midnight may pass meanwhile.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const pr = pullRequest();
    const day = (age) => new Date(Date.now() - age * 24 * HOUR).toISOString().slice(0, 10);
    const filesOf = (age) => `refs/mac-coverage-files/${day(age).replaceAll("-", "")}/tree/check`;
    const kept = [coverageRef("0".repeat(40), FIRST), filesOf(2)];
    const stored = storeCommit(work, { x: "x" }, "old");
    pushRefs(work, Object.fromEntries([...kept, filesOf(3)].map((ref) => [ref, stored])));
    expect((await run(signing(pr))).code).toBe(0);
    const own = [FIRST, SECOND].map((id) => `refs/mac-coverage-files/20261223/${pr.tree}/${id}`);
    expect(refs()).toEqual(expect.arrayContaining([...kept, ...own]));
    expect(refs()).not.toContain(filesOf(3));
  });

  it("claims and publishes nothing with --no-sign, also for a head no branch carries", async () => {
    const pr = pullRequest();
    git(work, "push", "-qf", "origin", "dev:feature");
    git(work, "push", "-q", "origin", `${pr.head}:refs/heads/later`);
    const { code, text, out, folder } = await run([
      "--head",
      pr.head,
      "--no-sign",
      "--base",
      pr.base,
    ]);
    expect(existsSync(join(folder, "artifacts"))).toBe(true);
    expect(text).toContain("nothing published");
    expect(code).toBe(0);
    expect(refs()).toEqual([]);
    const statements = JSON.parse(readFileSync(join(out, "statements.json"), "utf8"));
    expect(statements.map(({ check }) => check).toSorted()).toEqual([FIRST, SECOND]);
  });

  it("judges the red control by the failures the suites named", async () => {
    const pr = pullRequest();
    const args = ["--head", pr.head, "--no-sign", "--red-control"];
    expect(await run(args)).toMatchObject({ code: 0 });
    const silent = await run(args, { silent: 1 });
    expect(silent.code).toBe(1);
    expect(silent.text).toContain(`not reported: ${CONTROL_TESTS[0]}`);
    const green = await run(args, { green: true });
    expect(green.code).toBe(1);
    const more = await run(args, { others: ["packages/x.test.ts"] });
    expect(more.code).toBe(0);
    expect(more.text).toContain("also red: packages/x.test.ts");
    expect(refs()).toEqual([]);
  });

  it.each([
    [["--no-sign"], "--head"],
    [["--head", "0".repeat(40)], "--key"],
    [["--head", "0".repeat(40), "--key", "/tmp/k", "--red-control"], "need --no-sign"],
    [["--head", "0".repeat(40), "--key", "/tmp/k", "--base", "x"], "need --no-sign"],
  ])("starts nothing with %j", async (args, reason) => {
    const { code, text } = await run(args);
    expect(code).toBe(2);
    expect(text).toContain(reason);
    expect(refs()).toEqual([]);
  });

  it("claims nothing for a change no proof may answer, or a head that is no branch tip", async () => {
    const guarded = pullRequest("scripts/ci-local.mjs");
    expect((await run(signing(guarded))).code).toBe(2);
    const pr = pullRequest();
    git(work, "push", "-qf", "origin", "dev:feature");
    expect((await run(signing(pr))).code).toBe(2);
    expect(refs()).toEqual([]);
  });

  const WAYS = {
    "a signed run": (pr) => signing(pr),
    "no signature": (pr) => ["--head", pr.head, "--no-sign"],
    "the red control": (pr) => ["--head", pr.head, "--no-sign", "--red-control"],
    "a base named by hand": (pr) => ["--head", pr.head, "--no-sign", "--base", pr.base],
    "a work directory named by hand": (pr) => {
      return ["--head", pr.head, "--no-sign", "--work-directory", join(root, "elsewhere")];
    },
  };

  it.each(Object.keys(WAYS))(
    "starts nothing of a tree dev does not hold while Docker is not apart: %s",
    async (way) => {
      const pr = pullRequest();
      const { code, text } = await run(WAYS[way](pr), {}, { isolated: false });
      expect(code).toBe(2);
      expect(text).toContain("unmerged code is not measured on this Mac");
      expect(text).not.toContain("The run's folder");
      expect(refs()).toEqual([]);
    },
  );

  const FORGED = {
    "a replaced commit": (pr) => {
      const tree = git(work, "merge-tree", "--write-tree", "dev", pr.head);
      const forged = git(work, "commit-tree", tree, "-p", "dev^", "-m", "passes for dev");
      git(work, "replace", "dev", forged);
    },
    "a graft": (pr) => {
      const [tip, parent] = git(work, "rev-parse", "dev", "dev^").split("\n");
      writeFileSync(join(work, ".git", "info", "grafts"), `${tip} ${parent} ${pr.head}\n`);
    },
  };

  it.each(Object.keys(FORGED))("is not fooled by %s in the operator's checkout", async (name) => {
    const pr = pullRequest();
    FORGED[name](pr);
    const { code, text } = await run(["--head", pr.head, "--no-sign"], {}, { isolated: false });
    expect(code).toBe(2);
    expect(text).toContain("unmerged code is not measured on this Mac");
  });

  it("checks out what dev really holds for the red control, also with a replaced commit", async () => {
    const tip = git(work, "rev-parse", "dev");
    const pr = pullRequest("src/unmerged.txt", "unmerged");
    const tree = git(work, "rev-parse", `${pr.head}^{tree}`);
    const forged = git(work, "commit-tree", tree, "-p", `${tip}^`, "-m", "passes for dev");
    git(work, "replace", tip, forged);
    const args = ["--head", tip, "--no-sign", "--red-control"];
    const plan = { unmerged: "src/unmerged.txt" };
    const { code, text } = await run(args, plan, { isolated: false });
    expect(text).not.toContain("NOT CHECKED");
    expect(code).toBe(0);
  });

  it("reports a git failure without advice about grafts", async () => {
    const pr = pullRequest();
    // A file where git keeps its worktrees lets the checkout of the candidate fail.
    rmSync(join(work, ".git", "worktrees"), { recursive: true, force: true });
    writeFileSync(join(work, ".git", "worktrees"), "");
    const { code, text } = await run(["--head", pr.head, "--no-sign"]);
    expect(code).toBe(2);
    expect(text).toContain("worktree add");
    expect(text).not.toContain("grafts");
  });

  it("takes dev's word only from this repository", async () => {
    const tip = git(work, "rev-parse", "dev");
    const ways = { isolated: false, origins: TOOLS.repository };
    const { code, text } = await run(["--head", tip, "--no-sign"], {}, ways);
    expect(code).toBe(2);
    expect(text).toContain("origin is not this repository");
  });

  it("knows this repository by its addresses only, and offers no way around the rule", () => {
    const known = (url) => TOOLS.repository.test(publicAddress(url));
    for (const url of [
      "https://github.com/oscharko-dev/Keiko.git",
      "https://github.com/oscharko-dev/keiko",
      "git@github.com:oscharko-dev/Keiko.git",
      "ssh://git@github.com/oscharko-dev/Keiko",
    ]) {
      expect(known(url), url).toBe(true);
    }
    for (const url of [
      "https://github.com/someone/Keiko.git",
      "https://github.com/oscharko-dev/keiko-lab",
      "https://github.com.example.invalid/oscharko-dev/keiko",
      "https://example.invalid/@github.com/oscharko-dev/keiko",
      "https://example.invalid?@github.com/oscharko-dev/keiko",
      "https://example.invalid#@github.com/oscharko-dev/keiko",
      "git@github.com/oscharko-dev/keiko",
      "/a/folder/oscharko-dev/keiko",
    ]) {
      expect(known(url), url).toBe(false);
    }
    expect(TOOLS.isolated).toBeUndefined();
  });

  it("measures a tree of dev, also one older than its tip", async () => {
    const older = git(work, "rev-parse", "dev");
    commit("src/later.txt", "later");
    git(work, "push", "-q", "origin", "dev");
    const args = ["--head", older, "--base", older, "--no-sign"];
    const { code, text } = await run(args, {}, { isolated: false });
    expect(code).toBe(0);
    expect(text).toContain("The run's folder");
  });

  it("signs nothing before the calibration, also with a registered key", async () => {
    registerOnDev([{ calibration: "pending: compare one run" }]);
    const pr = pullRequest();
    const { code, text } = await run(signing(pr));
    expect(code).toBe(2);
    expect(text).toContain("the coverage jobs are not calibrated: run with --no-sign");
    expect(refs()).toEqual([]);
  });

  // Calibrating needs exactly this run, so it must not ask for a calibration.
  it("measures before the calibration with --no-sign", async () => {
    registerOnDev([{ calibration: "pending: compare one run" }]);
    const pr = pullRequest();
    const { code, text } = await run(["--head", pr.head, "--no-sign"]);
    expect(code).toBe(0);
    expect(text).toContain("nothing published");
    expect(refs()).toEqual([]);
  });

  it.each(["release/1.9.0", "hotfix/urgent", "dependabot/npm"])(
    "signs nothing for a head that only %s carries",
    async (branch) => {
      const pr = pullRequest();
      git(work, "push", "-qf", "origin", "dev:feature");
      git(work, "push", "-q", "origin", `${pr.head}:refs/heads/${branch}`);
      const { code, text } = await run(signing(pr));
      expect(code).toBe(2);
      expect(text).toContain("are checked on GitHub only");
      expect(refs()).toEqual([]);
    },
  );

  it("signs nothing for a change that releases a version", async () => {
    git(work, "push", "-q", "origin", "dev");
    const pr = pullRequest("package.json", JSON.stringify({ version: "1.0.1" }));
    const { code, text } = await run(signing(pr));
    expect(code).toBe(2);
    expect(text).toContain("nightly control or the release gate measures the release on GitHub");
    expect(refs()).toEqual([]);
  });

  it.each([
    ["the file", { [`${BLOB}/blob.json`]: "secret/blob.json" }],
    ["its folder", { [BLOB]: "secret" }],
  ])("reads nothing through a link a job left in place of %s", async (_, links) => {
    const pr = pullRequest();
    mkdirSync(join(root, "secret"));
    writeFileSync(join(root, "secret", "blob.json"), "secret");
    const { [`${BLOB}/blob.json`]: _left, ...files } = uploads(1);
    if (Object.keys(links)[0] !== BLOB) files[`${BLOB}/other`] = "";
    const targets = Object.entries(links).map(([path, to]) => [path, join(root, to)]);
    const plan = { jobs: [{ ...green(1), files }, green(2)], links: Object.fromEntries(targets) };
    const { code, text } = await run(["--head", pr.head, "--no-sign"], plan);
    expect(code).toBe(1);
    expect(text).toContain("it left no regular file");
    expect(text).toContain("1 proven");
  });
});

posix("the comparison with GitHub", () => {
  let folder;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "mac-compare-"));
    root = folder;
  });
  afterEach(cleanUp);

  it("summarizes no folder that holds no report", () => {
    mkdirSync(join(folder, "empty"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const target = join(folder, "empty.json.gz");
    expect(compareMain(["summarize", join(folder, "empty"), target])).toBe(2);
    expect(existsSync(target)).toBe(false);
    vi.restoreAllMocks();
  });

  /** One upload per name: a report, or the UI job's summary. */
  function uploaded(name, reports, ui = { "a.tsx": [1, 2] }) {
    mkdirSync(join(folder, name), { recursive: true });
    for (const [artifact, bytes] of Object.entries(reports)) {
      mkdirSync(join(folder, name, artifact), { recursive: true });
      writeFileSync(join(folder, name, artifact, "blob.json"), bytes);
    }
    if (ui !== null) {
      const part = ([covered, total]) => ({ covered, total });
      const row = (own) => ({ statements: part(own), functions: part(own), branches: part(own) });
      const files = Object.entries(ui).map(([path, own]) => [`${WORKSPACE}/${path}`, row(own)]);
      mkdirSync(join(folder, name, "coverage-report-ui"));
      writeFileSync(
        join(folder, name, "coverage-report-ui", "coverage-summary.json"),
        JSON.stringify({ total: row([9, 9]), ...Object.fromEntries(files) }),
      );
    }
    return summarize(join(folder, name));
  }

  const OTHER = "coverage-blob-packages-2";
  const SHARDS = [BLOB, OTHER];
  const complete = { [BLOB]: blob(), [OTHER]: blob(0) };

  it("finds the same tests equal and lists every one that differs", () => {
    const github = uploaded("github", complete);
    // What one shard reached counts for the suite, whatever the others did.
    expect(github.coverage["coverage-blob-packages"]["packages/one/a.ts"][0]).toEqual([1, 1]);
    expect(github.coverage["coverage-report-ui"]).toEqual({
      "a.tsx": [
        [1, 2],
        [1, 2],
        [1, 2],
      ],
    });
    expect(compare(github, github, SHARDS).equal).toBe(true);
    const red = { ...complete, [BLOB]: blob(0, [["passes", "fail"], ["left out"]]) };
    const other = compare(uploaded("other", red, { "b.tsx": [1, 1] }), github, SHARDS);
    expect(other.equal).toBe(false);
    const text = other.lines.join("\n");
    expect(text).toContain("a > passes: ours fail, GitHub pass");
    expect(text).toContain("packages/one/a.ts: ours 0/1");
    expect(text).toContain("coverage-report-ui: 0 of 2 files equal");
    expect(text).toContain("b.tsx: ours 1/1 1/1 1/1, GitHub missing");
  });

  it("is never equal while a shard or the UI report is missing, on both sides too", () => {
    const github = uploaded("github", complete);
    const [first] = Object.entries(complete);
    const short = uploaded("short", Object.fromEntries([first]));
    const noUi = uploaded("no-ui", complete, null);
    expect(compare(short, github, SHARDS).equal).toBe(false);
    expect(compare(short, short, SHARDS).equal).toBe(false);
    expect(compare(noUi, noUi, SHARDS).equal).toBe(false);
    expect(compare(noUi, github, SHARDS).equal).toBe(false);
    expect(compare(github, noUi, SHARDS).equal).toBe(false);
    expect(compare(github, github).equal).toBe(false);
    expect(registeredShards()).toHaveLength(9);
  });

  it("reads nothing through a link", () => {
    uploaded("elsewhere", complete);
    mkdirSync(join(folder, "linked"));
    symlinkSync(join(folder, "elsewhere", BLOB), join(folder, "linked", BLOB));
    expect(summarize(join(folder, "linked")).tests).toEqual({});
  });

  it("works from the command line and tells an unreadable input from a difference", () => {
    vi.spyOn(console, "log").mockReturnValue(undefined);
    vi.spyOn(console, "error").mockReturnValue(undefined);
    uploaded("github", Object.fromEntries(registeredShards().map((name) => [name, blob()])));
    const summary = join(folder, "summary.json.gz");
    expect(compareMain(["summarize", join(folder, "github"), summary])).toBe(0);
    expect(compareMain(["compare", summary, summary])).toBe(0);
    const red = blob(1, [["passes", "fail"], ["left out"]]);
    uploaded("red", Object.fromEntries(registeredShards().map((name) => [name, red])));
    const differing = join(folder, "differing.json.gz");
    expect(compareMain(["summarize", join(folder, "red"), differing])).toBe(0);
    expect(compareMain(["compare", summary, differing])).toBe(1);
    writeFileSync(join(folder, "broken"), "x");
    expect(compareMain(["compare", summary, join(folder, "broken")])).toBe(2);
    expect(compareMain(["toString", summary, summary])).toBe(2);
    expect(compareMain(["compare", summary])).toBe(2);
  });
});

describe("the registered coverage jobs", () => {
  const register = JSON.parse(readFileSync(join(ROOT, REGISTER_PATH), "utf8"));
  const workflow = parse(readFileSync(join(ROOT, WORKFLOW_PATH), "utf8"));
  const checks = coverageChecks(register);
  const jobOf = ({ job }) => workflow.jobs[job];
  const labelOf = (step) => step.name ?? step.run ?? step.uses;

  it("are the legs of the three measuring jobs, each once", () => {
    const names = checks.map(({ name }) => name);
    const legs = Object.entries(workflow.jobs)
      .filter(([id]) => ["coverage-packages", "coverage-ui", "coverage-scripts"].includes(id))
      .flatMap(([, job]) =>
        (job.strategy?.matrix.shard ?? [""]).map((shard) =>
          job.name.replace("${{ matrix.shard }}", String(shard)),
        ),
      );
    expect(names).toEqual(legs);
    expect(new Set(checks.map(({ id }) => id)).size).toBe(10);
  });

  it("skip every measuring step after a restore, and nothing else", () => {
    for (const id of ["coverage-packages", "coverage-ui", "coverage-scripts"]) {
      const { steps } = workflow.jobs[id];
      const restoreAt = steps.findIndex((step) => step.id === "mac-proof");
      const uploads = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
      const measuring = steps
        .slice(restoreAt + 2)
        .filter((step) => !uploads.includes(step))
        .map((step) => [labelOf(step), step.if]);
      for (const [name, condition] of measuring) {
        expect(condition, name).toMatch(/^\$\{\{ steps\.mac-proof\.outputs\.restored != 'true'/u);
      }
      for (const step of uploads) expect(step.if ?? "", step.name).not.toContain("mac-proof");
      expect(steps[restoreAt]["continue-on-error"]).toBe(true);
    }
  });

  it("require every step that decides the measurement, under its present name", () => {
    // What a restore skips decides the measurement, but for caches and another base's fast path.
    const decides = ({ if: condition = "", uses = "" }) =>
      condition.startsWith("${{ steps.mac-proof.outputs.restored != 'true'") &&
      !condition.includes("github.base_ref == 'feat/keiko-editor'") &&
      !uses.startsWith("actions/cache");
    for (const check of checks) {
      const names = jobOf(check).steps.filter(decides).map(labelOf);
      expect(check.steps, check.id).toEqual(names);
      expect(check.steps.some((name) => name.startsWith("Measure "))).toBe(true);
    }
  });

  it("restore exactly the files the job uploads, to where it uploads them from", () => {
    const fill = (text, leg) =>
      text
        .replaceAll("${{ matrix.shard }}", String(leg.shard))
        .replaceAll("${{ runner.temp }}", "RUNNER_TEMP");
    for (const check of checks) {
      const uploads = jobOf(check).steps.filter((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      );
      const names = uploads.map((step) => fill(step.with.name, check.leg));
      expect([...new Set(check.files.map(({ artifact }) => artifact))].toSorted()).toEqual(
        names.toSorted(),
      );
      const listed = check.files.map(({ name, to }) => `${to}/${name}`);
      for (const { artifact, name, to, whenFull } of check.files) {
        const upload = uploads.find((step) => fill(step.with.name, check.leg) === artifact);
        const paths = fill(upload.with.path, check.leg).trim().split("\n");
        // A path that names a file, not a folder, is a file the proof has to carry.
        expect(listed).toEqual(expect.arrayContaining(paths.filter((path) => !path.endsWith("/"))));
        const onlyWhenFull = upload.if.includes("needs.change-scope.outputs.test-packages == ''");
        expect(whenFull === true, `${artifact}/${name}`).toBe(onlyWhenFull);
        const covering = paths.some(
          (path) => `${to}/${name}` === path || `${to}/`.startsWith(`${path.replace(/\/$/u, "")}/`),
        );
        expect(covering, `${artifact}/${name}: ${paths.join(", ")}`).toBe(true);
      }
    }
  });

  it("get their answer only for a pull request into dev, and only once it is switched on", () => {
    const job = workflow.jobs["mac-coverage"];
    for (const part of [
      "github.event_name == 'pull_request'",
      "head.repo.full_name == github.repository",
      "github.base_ref == 'dev'",
      "vars.KEIKO_MAC_COVERAGE == 'on'",
      "hotfix-lane != 'true'",
      "'release/'",
      "'hotfix/'",
      "'dependabot/'",
    ]) {
      expect(job.if).toContain(part);
    }
    // `actions: read` is what the verifier reads the lock on proof reuse with.
    expect(job.permissions).toEqual({ actions: "read", contents: "read" });
    // "Re-run failed jobs" keeps this job's answer, so the answer names the attempt it was given in.
    expect(job.outputs).toEqual({
      proofs: "${{ steps.verify.outputs.proofs }}",
      attempt: "${{ github.run_attempt }}",
    });
    // The verifier is dev's: what the change brings along never judges its own proof.
    expect(job.steps.at(-1).run).toBe(
      [
        "git fetch --quiet --no-tags origin refs/heads/dev",
        'mkdir "$RUNNER_TEMP/verifier"',
        "for file in verify-mac-coverage.mjs verify-mac-proof.mjs; do",
        '  git show "FETCH_HEAD:scripts/$file" > "$RUNNER_TEMP/verifier/$file"',
        "done",
        'node "$RUNNER_TEMP/verifier/verify-mac-coverage.mjs" --base "$BASE_SHA"',
        "",
      ].join("\n"),
    );
    expect(job["timeout-minutes"]).toBeGreaterThan(40);
  });

  it("ask for each job's own proof, restore it under that name and measure without one", () => {
    const shard = "matrix.shard";
    for (const [id, proofKey, checkId] of [
      [
        "coverage-packages",
        `[format('linux-coverage-packages-{0}', ${shard})]`,
        "linux-coverage-packages-$SHARD",
      ],
      ["coverage-ui", "['linux-coverage-ui']", "linux-coverage-ui"],
      [
        "coverage-scripts",
        `[format('linux-coverage-scripts-{0}', ${shard})]`,
        "linux-coverage-scripts-$SHARD",
      ],
    ]) {
      const job = workflow.jobs[id];
      expect(job.needs).toEqual(["change-scope", "verified-tree", "mac-coverage"]);
      expect(job.env.MAC_PROOF).toBe(
        `\${{ needs.mac-coverage.result == 'success' && needs.mac-coverage.outputs.attempt == github.run_attempt && fromJSON(needs.mac-coverage.outputs.proofs || '{}')${proofKey} || '' }}`,
      );
      const [checkout] = job.steps;
      expect(checkout.with["fetch-depth"]).toBe("${{ env.MAC_PROOF != '' && 1 || 0 }}");
      const restoreAt = job.steps.findIndex((step) => step.id === "mac-proof");
      const [restore, fetch] = job.steps.slice(restoreAt, restoreAt + 2);
      expect(restore.if).toBe("${{ env.MAC_PROOF != '' }}");
      expect(restore["continue-on-error"]).toBe(true);
      expect(restore["timeout-minutes"]).toBe(5);
      expect(restore.run).toBe(
        `node scripts/restore-mac-coverage.mjs --check "${checkId}" --proof "$MAC_PROOF"`,
      );
      expect(fetch.if).toBe(
        "${{ env.MAC_PROOF != '' && steps.mac-proof.outputs.restored != 'true' }}",
      );
      expect(fetch.run).toContain("for attempt in 1 2 3; do");
      expect(fetch.run).toContain("--is-shallow-repository");
      expect(fetch.run).toContain(
        'git fetch --quiet $depth --tags origin "+refs/heads/*:refs/remotes/origin/*" && exit 0',
      );
      expect(fetch.run).toContain("exit 1");
    }
  });

  it("are waited for by a job that cannot turn the run red", () => {
    const job = workflow.jobs["mac-coverage"];
    expect(job.needs).toEqual(["change-scope", "verified-tree"]);
    for (const step of job.steps) {
      expect(step["continue-on-error"]).toBe(true);
      expect(step["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]);
    }
    expect(job.if).toBe(
      "${{ !contains(needs.verified-tree.outputs.ci-out, ',mac-coverage,') && github.event_name == 'pull_request' && github.event.pull_request.state == 'open' && github.event.pull_request.head.repo.full_name == github.repository && github.base_ref == 'dev' && vars.KEIKO_MAC_COVERAGE == 'on' && needs.change-scope.outputs.hotfix-lane != 'true' && !startsWith(github.head_ref, 'release/') && !startsWith(github.head_ref, 'hotfix/') && !startsWith(github.head_ref, 'dependabot/') && needs.verified-tree.outputs.measurements-only != 'true' }}",
    );
    expect(job.steps.at(-1).env).toEqual({
      BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      GITHUB_TOKEN: "${{ github.token }}",
      TEST_PACKAGES: "${{ needs.change-scope.outputs.test-packages }}",
      TEST_UI: "${{ needs.change-scope.outputs.test-ui }}",
      TEST_COMPLEMENT: "${{ needs.verified-tree.outputs.coverage-complement }}",
    });
    // The job copies these two files and no other, so they import nothing else.
    for (const name of ["verify-mac-coverage", "verify-mac-proof"]) {
      const source = readFileSync(join(ROOT, `scripts/${name}.mjs`), "utf8");
      const imported = [...source.matchAll(/\bfrom\s+"([^"]+)"/gu)].map(([, from]) => from);
      for (const from of imported) {
        expect(from === "./verify-mac-proof.mjs" || from.startsWith("node:"), from).toBe(true);
      }
    }
  });

  it("read the lock under the names the process control gives its jobs", () => {
    const control = parse(
      readFileSync(join(ROOT, ".github/workflows/process-control.yml"), "utf8"),
    );
    const names = Object.values(control.jobs).map(({ name }) => name);
    const verifier = readFileSync(join(ROOT, "scripts/verify-mac-coverage.mjs"), "utf8");
    for (const name of names) expect(verifier).toContain(`"${name}"`);
    const events = Object.keys(control.on).toSorted();
    expect(events).toEqual(["schedule", "workflow_dispatch", "workflow_run"]);
  });

  it("are calibrated for the Mac's processor only", () => {
    expect(register.coverage.processors).toEqual(["arm64"]);
  });

  it("leave no change of a module that makes or judges a proof to a proof", () => {
    const seen = new Set();
    const walk = (path) => {
      if (seen.has(path)) return;
      seen.add(path);
      const text = readFileSync(join(ROOT, path), "utf8");
      const imports = /(?:\bfrom|\bimport|new URL\()\s*\(?\s*["']((?:\.|lib\/)[^"']+\.mjs)["']/gu;
      for (const [, name] of text.matchAll(imports)) {
        walk(posixPath.join(posixPath.dirname(path), name));
      }
    };
    for (const path of COVERAGE_KEPT) expect(existsSync(join(ROOT, path)), path).toBe(true);
    for (const name of ["run-mac-coverage-proof", "restore-mac-coverage", "ci-local"]) {
      walk(`scripts/${name}.mjs`);
    }
    expect(seen).toContain("scripts/lib/mac-proof/pack-worker.mjs");
    expect([...seen].filter((path) => guardedChange([path], COVERAGE_KEPT) === undefined)).toEqual(
      [],
    );
  });
});
