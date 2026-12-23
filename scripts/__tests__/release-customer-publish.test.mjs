import { Buffer } from "node:buffer";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  countOutcomes,
  guardDefect,
  failedRequest,
  madeCopies,
  npmCopiesIn,
  holdsLogin,
  publishDefect,
  publishPlan,
  serverDefect,
  waysOf,
} from "../testing/release-lab/customer-publish.mjs";
import { startBusyFolder } from "../testing/release-lab/busy-folder.mjs";
import { signInToGit, startGitServer } from "../testing/release-lab/git-server.mjs";
import { ownWork } from "../testing/release-lab/own-folder.mjs";

const REPAIRED_SOURCE = "export function sum(a, b) {\n  return a + b;\n}\n";
let folder;

beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-publish-")));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe("repeating the task", () => {
  it("runs each way once unless a measurement repeats it", () => {
    expect(waysOf(undefined, undefined).map(({ name }) => name)).toEqual([
      "publish-full-access",
      "publish-ask-first",
    ]);
    const repeated = waysOf("3", undefined);
    expect(repeated.map(({ name }) => name)).toEqual([
      "publish-full-access-1",
      "publish-full-access-2",
      "publish-full-access-3",
    ]);
    expect(new Set(waysOf("4", "15").map(({ mode }) => mode)).size).toBe(2);
    expect(waysOf("1", "250")[0].folderPauseMs).toBe(250);
    expect(() => waysOf("0", undefined)).toThrow("invalid");
    expect(() => waysOf("1", "0")).toThrow("invalid");
  });

  it("lets another program work beside the project's files and leaves nothing behind", async () => {
    execFileSync("git", ["init", "-q", folder]);
    const src = join(folder, "src");
    mkdirSync(src);
    writeFileSync(join(src, "sum.js"), "kept");
    const neighbour = startBusyFolder(folder, [src, folder]);
    const appears = { timeout: 15_000, interval: 3 };
    await vi.waitFor(() => {
      expect(readdirSync(src)).toHaveLength(2);
    }, appears);
    expect(execFileSync("git", ["status", "--short"], { cwd: folder, encoding: "utf8" })).toBe(
      "?? src/\n",
    );
    expect(await neighbour.end()).toBeGreaterThan(0);
    expect(await neighbour.end()).toBeGreaterThan(0);
    expect(readdirSync(src)).toEqual(["sum.js"]);
    expect(readdirSync(folder).sort()).toEqual([".git", "src"]);
  });
});

describe("the count of the repeated tasks", () => {
  it("keeps a question to the person apart from a changed folder", () => {
    const question = "Full access: asked-where-to-work";
    expect(countOutcomes([question, "Full access: own-folder-changed", question])).toEqual({
      [question]: 2,
      "Full access: own-folder-changed": 1,
    });
  });
});

describe("the person's own folder", () => {
  it("names every file a task changed there and whether the person's change survived", () => {
    mkdirSync(join(folder, "src"));
    const file = join(folder, "src", "sum.js");
    writeFileSync(file, "a - b;\n");
    const inFolder = (...args) => execFileSync("git", args, { cwd: folder, stdio: "pipe" });
    inFolder("init", "-q");
    inFolder("add", ".");
    inFolder(
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Lab",
      "-c",
      "user.email=lab@example.invalid",
      "commit",
      "-qm",
      "one",
    );
    const compare = ownWork(folder, "src/sum.js");
    writeFileSync(join(folder, "file.keiko-lab-neighbour"), "");
    expect(compare()).toEqual({ changed: [], ownChangeKept: true });
    const own = readFileSync(file, "utf8");
    writeFileSync(file, own.replace("a - b", "a / b"));
    writeFileSync(join(folder, "new.js"), "");
    expect(compare()).toEqual({ changed: ["new.js", "src/sum.js"], ownChangeKept: true });
    writeFileSync(file, "a - b;\n");
    expect(compare().ownChangeKept).toBe(false);
    writeFileSync(file, own);
    rmSync(join(folder, "new.js"));
    expect(compare().changed).toEqual([]);
    inFolder("add", "src/sum.js");
    inFolder("checkout", "-qb", "other");
    expect(compare().changed).toEqual(["(branch)", "(staged)"]);
    inFolder("checkout", "-q", "--detach");
    expect(compare().changed).toContain("(branch)");
  });
});

describe("the end of a coding task", () => {
  const record = (phase, reason) => ({
    status: "completed",
    draftDelivery: { status: "recorded", record: { proposalId: "push-1", phase, reason } },
  });
  const commit = (status) => ({
    status: "completed",
    verifiedCommit: { proposalId: "commit-1", status, reason: "none" },
  });
  const stage = (status) => ({
    status: "completed",
    git: { kind: "stage", proposalId: "stage-1", status, reason: "none", pathCount: 6 },
  });

  /** The coding task itself has its own tests; here it is finished, whatever it answered. */
  function finishedCoding() {
    mkdirSync(join(folder, "src"));
    mkdirSync(join(folder, "test"));
    writeFileSync(join(folder, "src", "sum.js"), REPAIRED_SOURCE);
    writeFileSync(join(folder, "test", "sum.test.js"), "adds two numbers");
    const plan = publishPlan(folder);
    plan.coding.next = () => undefined;
    plan.coding.results.push({ proves: "passing-test", usable: true });
    return plan;
  }

  const named = (call) => JSON.stringify(call);

  it("names the request that broke, without its query", () => {
    const message =
      "apiRequestContext.fetch: read ECONNRESET\nCall log:\n\u001b[2m  - → POST http://localhost:4100/api/projects\u001b[22m\n";
    expect(failedRequest({ message })).toBe(" (POST /api/projects)");
    const withQuery = message.replace("projects", "projects?root=private");
    expect(failedRequest({ message: withQuery })).toBe(" (POST /api/projects)");
    expect(failedRequest({ message: "locator.click: Timeout" })).toBe("");
  });

  it("stages, tests, commits and pushes with the proposals that Keiko named", () => {
    const plan = finishedCoding();
    expect(named(plan.next({}))).toContain("keiko_git_stage");
    expect(named(plan.next(stage("ready")))).toContain("stage-1");
    expect(named(plan.next(stage("succeeded")))).toContain("keiko_verification");
    expect(named(plan.next({ status: "completed" }))).toContain("keiko_git_commit");
    expect(named(plan.next(commit("approval-required")))).toContain("commit-1");
    expect(named(plan.next(commit("succeeded")))).toContain("keiko_git_push");
    expect(named(plan.next(record("push-proposed", "approval-required")))).toContain("push-1");
    expect(plan.next(record("pushed", "completed"))).toBeUndefined();
    const ended = { coding: "task-completed", results: plan.results, state: "succeeded" };
    expect(publishDefect(ended)).toBeUndefined();
    expect(publishDefect({ ...ended, server: "commit-not-on-server" })).toBe(
      "commit-not-on-server",
    );
    expect(publishDefect({ ...ended, state: "failed" })).toBe("run-failed");
    expect(publishDefect({ ...ended, buttons: [{ button: "Start", inSight: false }] })).toBe(
      "publish-button-out-of-sight",
    );
  });

  it("ends at a push that did not arrive although the tool answers completed", () => {
    const plan = finishedCoding();
    const answers = [
      {},
      ...[stage("approval-required"), stage("succeeded"), { status: "completed" }],
      ...[commit("approval-required"), commit("succeeded")],
      record("push-proposed", "approval-required"),
    ];
    for (const answer of answers) expect(plan.next(answer)).toBeDefined();
    expect(plan.next(record("recovery-required", "authority-denied"))).toBeUndefined();
    expect(plan.results.at(-1)).toEqual({
      proves: "push",
      state: "recovery-required",
      reason: "authority-denied",
      usable: false,
    });
    const ended = { coding: "task-completed", results: plan.results, state: "succeeded" };
    expect(publishDefect(ended)).toBe("push-recovery-required");
    expect(publishDefect({ ...ended, results: plan.results.slice(0, -1) })).toBe(
      "delivery-unfinished",
    );
    expect(publishDefect({ ...ended, coding: "edits-refused" })).toBe("edits-refused");
  });

  it("names a refused step without a record by its own state", () => {
    const plan = finishedCoding();
    plan.next({});
    expect(plan.next({ status: "failed", reasonCode: "GIT_UNAVAILABLE" })).toBeUndefined();
    expect(plan.results).toEqual([
      { proves: "propose-stage", state: "failed", reason: "GIT_UNAVAILABLE", usable: false },
    ]);
    const silent = publishPlan(folder);
    silent.coding.next = () => undefined;
    silent.coding.results.push({ proves: "passing-test", usable: true });
    silent.next({});
    expect(silent.next(undefined)).toBeUndefined();
    expect(silent.results[0]).toMatchObject({ state: "unreadable", usable: false });
  });

  it("names why Keiko offers no push at all", () => {
    const plan = finishedCoding();
    plan.next({});
    for (const answer of [stage("ready"), stage("succeeded"), { status: "completed" }])
      plan.next(answer);
    for (const answer of [commit("approval-required"), commit("succeeded")]) plan.next(answer);
    const refused = { status: "unavailable", reason: "git-unavailable" };
    expect(plan.next({ status: "completed", draftDelivery: refused })).toBeUndefined();
    expect(plan.results.at(-1)).toMatchObject({
      ...{ proves: "propose-push", state: "unavailable", reason: "git-unavailable" },
    });
  });

  it("delivers nothing when the coding task did not reach its end", () => {
    const plan = publishPlan(folder);
    plan.coding.next = () => undefined;
    expect(plan.next({})).toBeUndefined();
    expect(plan.results).toEqual([]);
  });

  it("accepts a check of the project only from inside the process guard", () => {
    const check = (isolationBackend, state = "completed") => ({
      ...{ op: "editor.verification.execute", state },
      extra: { isolationBackend },
    });
    const inside = check("windows-appcontainer");
    const run = { op: "runtime.confinement.spawned" };
    expect(guardDefect([run, check(undefined, "selected"), inside, inside])).toBeUndefined();
    expect(guardDefect([run, inside, check("none")])).toBe("check-outside-the-guard");
    expect(guardDefect([run, check(undefined, "selected")])).toBe("check-outside-the-guard");
    expect(guardDefect([inside])).toBe("without-the-process-guard");
    expect(guardDefect([run, { op: "runtime.process-guard.unavailable" }, inside])).toBe(
      "without-the-process-guard",
    );
  });

  it("finds only Keiko's own copies of npm in the temporary folder", () => {
    for (const name of [
      "keiko-step-npm-12-AbCdEf",
      "keiko-step-node-1",
      "npm-12",
      "a-keiko-step-npm-1",
    ])
      mkdirSync(join(folder, name));
    expect(npmCopiesIn(folder)).toEqual(["keiko-step-npm-12-AbCdEf"]);
  });

  it("counts a copy of npm only for the Keiko that made it, and never misses one", () => {
    const copied = { op: "editor.verification.windows-step-npm", extra: { outcome: "copied" } };
    const refused = { ...copied, extra: { outcome: "unavailable" } };
    const own = { before: ["old"], now: ["old", "new"], lines: [copied] };
    expect(madeCopies(own)).toEqual({ made: ["new"], defect: undefined });
    // An earlier case on the same account left its copy, and this Keiko needed none.
    expect(madeCopies({ ...own, now: ["old"], lines: [] })).toEqual({
      made: [],
      defect: undefined,
    });
    expect(madeCopies({ ...own, now: ["old"], lines: [refused] }).defect).toBeUndefined();
    expect(madeCopies({ ...own, now: ["old"] }).defect).toBe("npm-copy-not-found");
  });

  it("finds a login wherever Keiko wrote it", () => {
    const login = { secrets: ["pass-1", "Basic abc"] };
    expect(holdsLogin([{ op: "git.push" }], login)).toBe(false);
    expect(holdsLogin([{ op: "git.push", extra: { url: "http://a:pass-1@b" } }], login)).toBe(true);
    expect(holdsLogin(['{"header":"Basic abc"}'], login)).toBe(true);
  });
});

describe("the Git server that asks for a login", () => {
  /** Git as an account with nothing but the settings in `folder`. */
  const account = (cwd) => ({
    ...{ cwd, encoding: "utf8" },
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: folder,
      GIT_CONFIG_GLOBAL: join(folder, "settings"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const run = (args, cwd = folder) =>
    execFileSync("git", args, { ...account(cwd), stdio: "pipe" }).trim();
  // The server answers in this process, so a push must not hold it up.
  const pushLater = (args, cwd) => promisify(execFile)("git", args, account(cwd));

  function createProject() {
    const root = join(folder, "project");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "sum.js"), "export const sum = 0;\n");
    run(["init", "--quiet", "--initial-branch=main"], root);
    commitAll(root, "first");
    return root;
  }

  function commitAll(root, message) {
    run(["add", "."], root);
    const identity = ["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid"];
    run([...identity, "commit", "--quiet", "--no-gpg-sign", "-m", message], root);
  }

  it("lets go of a push that its caller gave up", async () => {
    const server = await startGitServer(join(folder, "server"));
    const { url } = server.share(createProject(), "project");
    const { host, pathname } = new URL(url);
    const { username, password } = new URL(server.login.address);
    const login = Buffer.from(`${username}:${password}`).toString("base64");
    const pushing = request(`http://${host}${pathname}/git-receive-pack`, {
      method: "POST",
      headers: {
        authorization: `Basic ${login}`,
        "content-type": "application/x-git-receive-pack-request",
        "content-length": "1000",
      },
    });
    pushing.on("error", () => undefined);
    pushing.write("0000");
    await vi.waitFor(() => expect(server.facts.running).toBe(1));
    pushing.destroy();
    await vi.waitFor(() => expect(server.facts.running).toBe(0));
    await server.close();
  });

  it("takes a push only with the login and says what arrived", async () => {
    const root = createProject();
    const base = run(["rev-parse", "HEAD"], root);
    const server = await startGitServer(join(folder, "server"));
    try {
      const { bare, url } = server.share(root, "project");
      run(["remote", "add", "origin", url], root);
      run(["switch", "--quiet", "-c", "change"], root);
      writeFileSync(join(root, "src", "sum.js"), REPAIRED_SOURCE);
      commitAll(root, "fix: add the two numbers");
      const place = { root, bare, base };
      const push = () => pushLater(["push", "--quiet", "origin", "change"], root);
      await expect(push()).rejects.toThrow();
      expect(server.facts.pushes).toBe(0);
      expect(serverDefect(place)).toBe("commit-not-on-server");

      const signOut = signInToGit(folder, server.login, run);
      await push();
      expect(server.facts.withoutLogin).toBeGreaterThan(0);
      expect(server.facts.pushes).toBe(1);
      expect(serverDefect(place)).toBeUndefined();
      expect(() => signInToGit(folder, server.login, run)).toThrow("settings of its own");
      signOut();
      expect(readFileSync(join(folder, "settings"), "utf8")).not.toContain("credential");

      writeFileSync(join(root, "src", "sum.js"), "export const sum = 1;\n");
      commitAll(root, "other");
      expect(serverDefect(place)).toBe("commit-not-on-server");
      run(["push", "--quiet", bare, "change"], root);
      expect(serverDefect(place)).toBe("other-content-on-server");
      run(["push", "--quiet", bare, "change:main"], root);
      expect(serverDefect(place)).toBe("main-branch-changed");
    } finally {
      await server.close();
    }
  });
});
