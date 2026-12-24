import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gitIn } from "../lib/ci-local/candidate.mjs";
import { judgeReview, recordFolder, reviewProblems } from "../lib/review-record/check.mjs";
import { gitOf } from "../lib/review-record/git.mjs";
import { DEFINITION } from "../lib/review-record/measure.mjs";
import { exportRecords, importRecords, plan } from "../lib/review-record/prepare.mjs";
import { kindOf, LIMITS, SMALL_CHANGE } from "../lib/review-record/rules.mjs";
import { main } from "../review-record.mjs";

const lines = (count, word = "line") =>
  Array.from({ length: count }, (_, index) => `${word} ${String(index)}\n`).join("");

let root;
let git;
let temporary;

function write(path, text, cwd = root) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

function commit(files, message = "change") {
  for (const [path, text] of Object.entries(files)) {
    if (text === undefined) git("rm", "--quiet", path);
    else write(path, text);
  }
  git("add", "-A");
  git("commit", "--quiet", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

/** A repository whose branch `work` starts at `dev`. */
function repository() {
  root = realpathSync(mkdtempSync(join(tmpdir(), "review-record-")));
  temporary = [root];
  git = gitIn(root);
  git("init", "--quiet", "--initial-branch=dev");
  git("config", "commit.gpgsign", "false");
  git("config", "user.email", "author@example.invalid");
  git("config", "user.name", "Author");
  commit({ "src/a.mjs": lines(20), "docs/a.md": "text\n" }, "base");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  git("switch", "--quiet", "-c", "work");
}

const folder = (cwd = root) => recordFolder(gitOf(cwd), {});
const recordFile = (cwd = root) => join(folder(cwd), "record.json");
const read = () => JSON.parse(readFileSync(recordFile(), "utf8"));
const save = (record) => writeFileSync(recordFile(), JSON.stringify(record));
const base = () => git("merge-base", "origin/dev", "HEAD");
const problems = () => reviewProblems({ cwd: root, base: base(), env: {} });

let readers = 0;

/** What the author and the readers would fill into the skeleton. */
function fill(record = read()) {
  record.author = "author-thread";
  for (const round of record.rounds) {
    for (const part of round.parts) {
      if (part.risk === null) part.risk = false;
      if (part.reader === "") part.reader = `reader-${String((readers += 1))}`;
      part.tokens ??= 1000;
      part.minutes ??= 2;
      write(part.report, `ledger\n${Object.keys(part.files).join("\n")}\n`, folder());
    }
  }
  for (const check of record.mergeChecks) {
    check.reader = "merge-reader";
    write(check.report, "checked against the merged tree\n", folder());
  }
  save(record);
}

function review() {
  plan({ cwd: root, env: {} });
  fill();
}

/** One changed code file, reviewed. */
function reviewed() {
  commit({ "src/a.mjs": lines(21) });
  review();
}

/** Applies `edit` to the complete record and returns the problems. */
function after(edit) {
  const record = read();
  edit(record, record.rounds[0]?.parts[0]);
  save(record);
  return problems().join("\n");
}

/** `dev` gets a commit of its own, which the branch then merges. */
function devMoves(files) {
  const branch = git("symbolic-ref", "--short", "HEAD");
  git("switch", "--quiet", "dev");
  commit(files, "dev");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  git("switch", "--quiet", branch);
}

beforeEach(() => {
  repository();
  // A person's own record folder must never be what these runs write to.
  vi.stubEnv("KEIKO_REVIEW_DIR", "");
  vi.stubEnv("KEIKO_REVIEW_RUNS", "");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

describe("a complete record", () => {
  it("covers the pushed content and lies outside the tree", () => {
    reviewed();
    expect(problems()).toEqual([]);
    expect(folder().startsWith(join(root, ".git"))).toBe(true);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("is not needed when nothing differs from dev", () => {
    expect(problems()).toEqual([]);
  });

  it("covers added, removed and generated files", () => {
    commit({ "src/a.mjs": undefined, "src/b.mjs": lines(3), "package-lock.json": "{}\n" });
    review();
    expect(Object.keys(read().rounds[0].generated)).toEqual(["package-lock.json"]);
    expect(problems()).toEqual([]);
  });
});

describe("red: the record is missing or stale", () => {
  it("without any record", () => {
    commit({ "src/a.mjs": lines(21) });
    expect(problems()[0]).toMatch(/there is no review record/u);
  });

  it("with a skeleton nobody filled in", () => {
    commit({ "src/a.mjs": lines(21) });
    plan({ cwd: root, env: {} });
    const found = problems().join("\n");
    expect(found).toMatch(/has no reader/u);
    expect(found).toMatch(/has no written report/u);
    expect(found).toMatch(/does not say whether it carries security/u);
    expect(found).toMatch(/does not name its "author"/u);
  });

  it("after a later commit, until that commit was read too", () => {
    reviewed();
    commit({ "src/a.mjs": lines(22) });
    expect(problems()).toContain("src/a.mjs: what is pushed was not read");
    review();
    expect(read().rounds).toHaveLength(2);
    expect(problems()).toEqual([]);
  });

  it("when the round that read an earlier step is gone", () => {
    reviewed();
    commit({ "src/a.mjs": lines(22) });
    review();
    after((record) => record.rounds.shift());
    expect(problems()).toContain("src/a.mjs: what is pushed was not read");
  });

  it("for a new file and for a removed one", () => {
    reviewed();
    commit({ "src/b.mjs": "b\n", "docs/a.md": undefined });
    expect(problems()).toEqual([
      "docs/a.md: what is pushed was not read",
      "src/b.mjs: what is pushed was not read",
    ]);
  });

  it("for a changed file mode", () => {
    reviewed();
    git("update-index", "--chmod=+x", "src/a.mjs");
    git("commit", "--quiet", "-m", "mode");
    expect(problems()).toContain("src/a.mjs: what is pushed was not read");
  });

  it("for a file left out of every part, also a generated one", () => {
    commit({ "src/a.mjs": lines(21), "package-lock.json": "{}\n" });
    review();
    expect(after((record) => (record.rounds[0].generated = {}))).toMatch(
      /package-lock\.json: what/u,
    );
  });

  it("for a record that cannot be read", () => {
    reviewed();
    write("broken.json", "{", folder());
    expect(problems()).toContain("broken.json is not a readable review record");
    write("broken.json", '{"rounds":[{"parts":[{"files":{"a":["x"]}}]}]}', folder());
    expect(problems()).toContain("broken.json is not a readable review record");
  });
});

describe("red: the record is incomplete", () => {
  beforeEach(reviewed);

  it.each([
    ["no reader", (_record, part) => (part.reader = ""), /has no reader/u],
    ["no report", (_record, part) => (part.report = ""), /has no report/u],
    ["no size", (_record, part) => delete part.lines, /does not name its size/u],
    ["a wrong size", (_record, part) => (part.lines += 1), /names \d+ changed lines, its files/u],
    ["no role", (_record, part) => (part.roles = []), /needs roles out of/u],
    ["an unknown role", (_record, part) => (part.roles = ["code", "all"]), /needs roles out of/u],
    ["no code role", (_record, part) => (part.roles = ["documents"]), /without the code role/u],
    ["no documents role", (_record, part) => (part.roles = ["code", "tests"]), /documents role/u],
    ["no tests role", (_record, part) => (part.roles = ["code", "documents"]), /tests role/u],
    ["no risk answer", (_record, part) => delete part.risk, /security or data risk/u],
    ["no second reader", (_record, part) => (part.risk = true), /has no reader/u],
    [
      "the author as reader",
      (_record, part) => (part.reader = "author-thread"),
      /author is named/u,
    ],
    ["no findings list", (record) => delete record.rounds[0].findings, /no list "findings"/u],
  ])("%s", (_name, edit, expected) => {
    expect(after(edit)).toMatch(expected);
  });

  it("a report that does not name each file, or lies outside the folder", () => {
    write(read().rounds[0].parts[0].report, "looks good\n", folder());
    expect(problems().join()).toMatch(/without a ledger line naming src\/a\.mjs/u);
    expect(after((_record, part) => (part.report = "../x.md"))).toMatch(/outside reports/u);
  });

  it("the same reader for two parts", () => {
    const found = after((record, part) => {
      record.rounds[0].parts.push({ ...part, files: {}, lines: 0 });
    });
    expect(found).toMatch(/took more than one part/u);
  });

  it("a file in two parts", () => {
    const found = after((record, part) => {
      record.rounds[0].parts.push({ ...part, reader: "another" });
    });
    expect(found).toMatch(/src\/a\.mjs is in more than one part/u);
  });
});

describe("parts and their size", () => {
  const big = (name, count) => ({ [name]: lines(count, name) });

  it("is one part with every role up to the small-change limit, and several above it", () => {
    commit(big("src/b.mjs", SMALL_CHANGE));
    review();
    expect(read().rounds[0].parts).toHaveLength(1);
    rmSync(folder(), { recursive: true });
    commit(big("src/c.mjs", 1));
    review();
    expect(read().rounds[0].parts.map((part) => part.roles.join())).toEqual([
      "code",
      "code",
      "documents",
      "tests",
    ]);
    expect(problems()).toEqual([]);
  });

  it("keeps a single large file in one part and refuses two files over the limit", () => {
    commit({ ...big("src/b.mjs", LIMITS.code + 1), ...big("src/c.mjs", 5) });
    review();
    expect(problems()).toEqual([]);
    const found = after((record) => {
      const [first, second] = record.rounds[0].parts;
      Object.assign(first.files, second.files);
      first.lines += second.lines;
      second.files = {};
      second.lines = 0;
    });
    expect(found).toMatch(/is too large: 406 changed lines, code allows 400/u);
    expect(found).not.toMatch(/names \d+ changed lines/u);
  });

  it("refuses one reader for all roles above the small-change limit", () => {
    commit(big("src/b.mjs", SMALL_CHANGE + 1));
    review();
    expect(after((_record, part) => part.roles.push("tests"))).toMatch(/only a small change/u);
  });

  it.each([
    ["src/a.ts", "code"],
    ["scripts/__tests__/a.mjs", "tests"],
    ["src/a.test.tsx", "tests"],
    ["tests/e2e/a.ts", "tests"],
    [".github/workflows/ci.yml", "code"],
    ["docs/qa/a.md", "documents"],
    ["design-system/messages.html", "documents"],
    ["docs/qa/a.json", "code"],
    ["package-lock.json", "generated"],
    ["src/x.generated.ts", "generated"],
  ])("reads %s as %s", (path, kind) => {
    expect(kindOf(path)).toBe(kind);
  });
});

describe("findings", () => {
  const finding = (extra) => ({
    part: "r1p1",
    severity: "low",
    class: "other",
    summary: "wrong at the limit",
    status: "confirmed",
    ...extra,
  });
  const fixed = finding({ fix: "src/a.mjs", cause: "off by one", proof: "red test" });
  const add = (value) =>
    after((record) => {
      record.rounds[0].findings = [value];
      record.rounds[0].verifier = "verifier";
    });

  beforeEach(reviewed);

  it.each([
    ["neither confirmed nor refuted", finding({ status: "unclear" }), /neither confirmed nor/u],
    ["refuted without a reason", finding({ status: "refuted" }), /without a reason/u],
    ["confirmed without a fix", finding({}), /no file that changed after it/u],
    ["fixed without a cause", { ...fixed, cause: "" }, /names no cause/u],
    ["fixed without a proof", { ...fixed, proof: "" }, /names no proof/u],
    ["fixed and not read again", fixed, /not fixed, or taken back/u],
    ["old and not noted", finding({ preExisting: true }), /names no follow-up/u],
    ["of no part", finding({ part: "r9p9", status: "refuted", reason: "x" }), /names no part/u],
    ["not an object", "bad", /not an object/u],
  ])("is red when it is %s", (_name, value, expected) => {
    expect(add(value)).toMatch(expected);
  });

  it("is red without a verifier of its own", () => {
    const refuted = finding({ status: "refuted", reason: "guarded" });
    add(refuted);
    const reader = read().rounds[0].parts[0].reader;
    for (const verifier of ["", reader]) {
      expect(after((record) => (record.rounds[0].verifier = verifier))).toMatch(/no verifier/u);
    }
    expect(add(refuted)).toBe("");
  });

  it("is green once the fix was read, and red when the fix is taken back", () => {
    add(fixed);
    commit({ "src/a.mjs": lines(22) });
    review();
    expect(problems()).toEqual([]);
    commit({ "src/a.mjs": lines(21) });
    review();
    expect(problems().join()).toMatch(/not fixed, or taken back/u);
  });
});

describe("dev moved", () => {
  beforeEach(() => {
    commit({ "src/a.mjs": lines(20).replace("line 1\n", "ours\n") });
    review();
  });

  it("needs a merge check after a clean merge, and no reader for what dev brought", () => {
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    expect(problems()).toEqual([expect.stringMatching(/no merge check/u)]);
    review();
    expect(read().rounds).toHaveLength(1);
    expect(problems()).toEqual([]);
    expect(after((record) => (record.mergeChecks[0].reader = ""))).toMatch(/has no reader/u);
  });

  it("accepts a file both sides changed only as Git merges it, and reads a fix on top", () => {
    devMoves({ "src/a.mjs": lines(20).replace("line 18\n", "theirs\n") });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(problems()).toEqual([]);
    const merged = readFileSync(join(root, "src/a.mjs"), "utf8");
    commit({ "src/a.mjs": `${merged}fix\n` });
    expect(problems()).toContain("src/a.mjs: what is pushed was not read");
    review();
    expect(problems()).toEqual([]);
  });

  it("is red when the merge dropped what dev brought, until a reader saw it", () => {
    devMoves({ "src/a.mjs": lines(20).replace("line 18\n", "theirs\n") });
    git("merge", "--quiet", "--no-commit", "dev");
    git("checkout", "HEAD", "--", "src/a.mjs");
    git("commit", "--quiet", "-m", "merge ours");
    expect(problems()).toContain("src/a.mjs: what is pushed was not read");
    review();
    expect(problems()).toEqual([]);
  });

  it("reads a conflict resolution", () => {
    devMoves({ "src/a.mjs": lines(20).replace("line 1\n", "theirs\n") });
    expect(() => git("merge", "--quiet", "dev")).toThrow();
    commit({ "src/a.mjs": lines(20).replace("line 1\n", "both\n") }, "merge");
    expect(problems()).toContain("src/a.mjs: what is pushed was not read");
    review();
    expect(problems()).toEqual([]);
  });
});

describe("a record that travels with a bundle", () => {
  function clone() {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "review-record-clone-")));
    temporary.push(other);
    gitIn(other)("clone", "--quiet", "--branch=work", root, ".");
    gitIn(other)("update-ref", "refs/remotes/origin/dev", "origin/dev");
    return other;
  }
  const there = (other) =>
    reviewProblems({ cwd: other, base: gitIn(other)("merge-base", "origin/dev", "HEAD"), env: {} });

  it("counts there for identical content only", () => {
    reviewed();
    const file = join(root, ".git", "export.json");
    expect(exportRecords({ cwd: root, target: file, env: {} })).toBe(1);
    const other = clone();
    const once = { taken: 1, kept: 0 };
    expect(importRecords({ cwd: other, source: file, env: {} })).toEqual(once);
    expect(importRecords({ cwd: other, source: file, env: {} })).toEqual(once);
    expect(there(other)).toEqual([]);
    const own = gitIn(other);
    own("config", "commit.gpgsign", "false");
    write("src/a.mjs", lines(22), other);
    own("-c", "user.email=o@example.invalid", "-c", "user.name=O", "commit", "-aqm", "changed");
    expect(there(other)).toContain("src/a.mjs: what is pushed was not read");
  });

  it("writes no report outside the folder, whatever the export says", () => {
    reviewed();
    const file = join(root, ".git", "export.json");
    exportRecords({ cwd: root, target: file, env: {} });
    const data = JSON.parse(readFileSync(file, "utf8"));
    const escaping = "reports/../../../escaped.md";
    data.reports[escaping] = "x";
    data.records[0].rounds[0].parts[0].report = escaping;
    writeFileSync(file, JSON.stringify(data));
    const other = clone();
    importRecords({ cwd: other, source: file, env: {} });
    expect(existsSync(join(folder(other), escaping))).toBe(false);
    expect(there(other).join()).toMatch(/outside reports/u);
  });

  it("refuses to export nothing and to import something else", () => {
    const file = join(root, ".git", "export.json");
    expect(() => exportRecords({ cwd: root, target: file, env: {} })).toThrow(/no review record/u);
    writeFileSync(file, '{"records":1}');
    expect(() => importRecords({ cwd: root, source: file, env: {} })).toThrow(/not an export/u);
  });
});

describe("a contributor's quick check", () => {
  const contributors = ["contributor@example.invalid"];
  const judge = () => judgeReview({ cwd: root, base: base(), env: {}, contributors });

  it("gets a hint and is never red", () => {
    commit({ "src/a.mjs": lines(21) });
    expect(judge().code).toBe(1);
    git("config", "user.email", contributors[0]);
    expect(judge()).toMatchObject({ code: 0, hint: expect.stringMatching(/^Hint: /u) });
  });
});

describe("npm run review:record", () => {
  it("plans, checks and says what the record does not prove", () => {
    commit({ "src/a.mjs": lines(21) });
    expect(main(["check"], root)).toBe(1);
    expect(main(["plan"], root)).toBe(0);
    fill();
    expect(main(["check"], root)).toBe(0);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/not that it was good/u));
    expect(main(["plan", "--wrong"], root)).toBe(2);
    expect(main(["export"], root)).toBe(2);
    expect(main(["other", "x"], root)).toBe(2);
  });
});

describe("what the first review found", () => {
  const refuted = {
    part: "r1p1",
    severity: "low",
    class: "other",
    summary: "s",
    status: "refuted",
    reason: "guarded",
  };

  it("refuses the author as verifier and as the reader of a merge", () => {
    reviewed();
    const found = after((record) => {
      record.rounds[0].findings = [refuted];
      record.rounds[0].verifier = record.author;
    });
    expect(found).toMatch(/nor the author|neither one of its readers nor the author/u);
    after((record) => (record.rounds[0].findings = []));
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(after((record) => (record.mergeChecks[0].reader = record.author))).toMatch(
      /read by the author/u,
    );
  });

  it("wants the merge check for the dev that is merged now, with its report", () => {
    reviewed();
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(problems()).toEqual([]);
    write(read().mergeChecks[0].report, "", folder());
    expect(problems().join()).toMatch(/merge check has no written report/u);
    review();
    devMoves({ "src/newer.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    expect(problems().join()).toMatch(/no merge check for dev/u);
  });

  it("does not let a ledger line for a longer path stand for a file", () => {
    commit({ "a.mjs": "x\n" });
    review();
    const [part] = read().rounds[0].parts;
    write(part.report, "read packages/a.mjs and a.mjsx\n", folder());
    expect(problems().join()).toMatch(/without a ledger line naming a\.mjs/u);
    write(part.report, "read a.mjs.\n", folder());
    expect(problems()).toEqual([]);
    mkdirSync(join(folder(), "reports", "folder"));
    expect(after((_record, first) => (first.report = "reports/folder"))).toMatch(/no written/u);
  });

  it("does not count code that stands under generated, or code in a tests part", () => {
    commit({ "src/evil.mjs": "x\n", "scripts/check-baseline.mjs": "y\n" });
    review();
    const found = after((record, part) => {
      record.rounds[0].generated["src/evil.mjs"] = part.files["src/evil.mjs"];
      delete part.files["src/evil.mjs"];
      part.roles = ["documents", "tests"];
    });
    expect(found).toMatch(/src\/evil\.mjs is not a generated file/u);
    expect(found).toMatch(/holds the code file scripts\/check-baseline\.mjs/u);
  });

  it("reads no record whose states could become options of Git", () => {
    reviewed();
    const target = join(root, "victim");
    writeFileSync(target, "kept\n");
    after((_record, part) => (part.files["src/a.mjs"][1] = `100644:--output=${target}`));
    expect(problems()).toContain("record.json is not a readable review record");
    expect(readFileSync(target, "utf8")).toBe("kept\n");
  });

  it.each([
    ["dev renamed a file the branch changed", () => git("mv", "src/a.mjs", "src/moved.mjs")],
    ["dev removed a file the branch keeps", () => git("rm", "--quiet", "src/a.mjs")],
  ])("offers a way out when %s", (_name, move) => {
    commit({ "src/a.mjs": lines(20).replace("line 1\n", "ours\n") });
    review();
    git("switch", "--quiet", "dev");
    move();
    git("commit", "--quiet", "-m", "dev");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("switch", "--quiet", "work");
    try {
      git("merge", "--quiet", "--no-edit", "dev");
    } catch {
      git("add", "-A");
      git("commit", "--quiet", "--no-edit");
    }
    review();
    expect(problems()).toEqual([]);
  });

  it("asks for nothing again after a reworded commit or a step back", () => {
    reviewed();
    git("commit", "--quiet", "--amend", "-m", "reworded");
    expect(plan({ cwd: root, env: {} })).toMatchObject({ files: 0, merge: false });
    commit({ "src/a.mjs": lines(22) });
    review();
    git("reset", "--quiet", "--hard", "HEAD~1");
    expect(plan({ cwd: root, env: {} })).toMatchObject({ files: 0 });
  });

  it("judges a file that became a folder", () => {
    commit({ "src/a.mjs": undefined });
    commit({ "src/a.mjs/b.mjs": "b\n" });
    review();
    expect(problems()).toEqual([]);
  });

  it("accepts a fix that was extended, taken back and read at every step", () => {
    reviewed();
    after((record) => {
      record.rounds[0].findings = [
        {
          part: "r1p1",
          severity: "low",
          class: "other",
          summary: "s",
          status: "confirmed",
          fix: "src/a.mjs",
          cause: "c",
          proof: "p",
        },
      ];
      record.rounds[0].verifier = "verifier";
    });
    for (const count of [22, 23, 22]) {
      commit({ "src/a.mjs": lines(count) });
      review();
    }
    expect(problems()).toEqual([]);
  });

  it("takes a fix in a lockfile", () => {
    commit({ "package-lock.json": "1\n", "src/a.mjs": lines(21) });
    review();
    after((record) => {
      record.rounds[0].findings = [
        {
          part: "r1p1",
          severity: "low",
          class: "other",
          summary: "s",
          status: "confirmed",
          cause: "c",
          proof: "p",
        },
      ];
      record.rounds[0].findings[0].fix = "package-lock.json";
      record.rounds[0].verifier = "verifier";
    });
    commit({ "package-lock.json": "2\n" });
    review();
    expect(problems()).toEqual([]);
  });

  it("answers in a sentence where Git or a file fails", () => {
    commit({ "src/a.mjs": lines(21) });
    expect(main(["export", join(root, "x.json")], root)).toBe(2);
    expect(main(["import", join(root, "missing.json")], root)).toBe(2);
    git("update-ref", "-d", "refs/remotes/origin/dev");
    expect(main(["check"], root)).toBe(2);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^The command failed: /u));
    const judged = judgeReview({ cwd: root, base: "nothing", env: {}, contributors: [] });
    expect(judged.output).toMatch(/cannot be judged/u);
  });

  it("keeps to its own repository inside a hook", () => {
    vi.stubEnv("GIT_DIR", join(root, "elsewhere"));
    expect(folder()).toBe(join(root, ".git", "keiko-review", "work"));
  });

  it("knows the listed contributor without being told, and honours another folder", () => {
    commit({ "src/a.mjs": lines(21) });
    git("config", "user.email", "144935017+HendrikD2005@users.noreply.github.com");
    expect(judgeReview({ cwd: root, base: base(), env: {} }).code).toBe(0);
    expect(recordFolder(gitOf(root), { KEIKO_REVIEW_DIR: "/x" })).toBe("/x");
  });
});

describe("records that come from another clone", () => {
  const exported = (name) => {
    const file = join(root, ".git", name);
    exportRecords({ cwd: root, target: file, env: {} });
    return file;
  };
  const imported = (source) => importRecords({ cwd: root, source, env: {} });
  const raise = () =>
    after((record) => {
      record.rounds[0].findings = [
        { part: "r1p1", severity: "low", class: "other", summary: "s", status: "confirmed" },
      ];
      record.rounds[0].verifier = "verifier";
    });

  it("never replace the record this clone wrote", () => {
    reviewed();
    const older = exported("older.json");
    raise();
    expect(imported(older)).toEqual({ taken: 0, kept: 1 });
    expect(problems().join()).toMatch(/names no file that changed after it/u);
  });

  it("replace another copy only when the person says so", () => {
    commit({ "src/a.mjs": lines(21) });
    plan({ cwd: root, env: {} });
    const unfinished = exported("unfinished.json");
    fill();
    const finished = exported("finished.json");
    git("switch", "--quiet", "-c", "other");
    expect(imported(unfinished)).toEqual({ taken: 1, kept: 0 });
    expect(imported(unfinished)).toEqual({ taken: 1, kept: 0 });
    expect(() => imported(finished)).toThrow(/import --replace/u);
    expect(problems().join()).toMatch(/has no reader/u);
    expect(main(["import", "--replace", finished], root)).toBe(0);
    expect(problems()).toEqual([]);
    expect(main(["import", "--replace"], root)).toBe(2);
  });

  it("are read together: a fix and a merge check of this clone count for them", () => {
    reviewed();
    after((record) => {
      record.rounds[0].findings = [
        {
          part: "r1p1",
          severity: "low",
          class: "other",
          summary: "s",
          status: "confirmed",
          fix: "src/a.mjs",
          cause: "c",
          proof: "p",
        },
      ];
      record.rounds[0].verifier = "verifier";
    });
    const file = join(root, ".git", "export.json");
    exportRecords({ cwd: root, target: file, env: {} });
    git("switch", "--quiet", "-c", "joined");
    importRecords({ cwd: root, source: file, env: {} });
    commit({ "src/a.mjs": lines(22) });
    devMoves({ "src/new.mjs": "dev\n" });
    git("switch", "--quiet", "joined");
    git("merge", "--quiet", "--no-edit", "dev");
    plan({ cwd: root, env: {} });
    fill();
    expect(problems()).toEqual([]);
  });
});

describe("what the second review found", () => {
  const confirmed = (fix) => (record) => {
    const finding = {
      part: "r1p1",
      severity: "low",
      class: "other",
      summary: "s",
      status: "confirmed",
      cause: "c",
      proof: "p",
    };
    record.rounds[0].findings = [{ ...finding, fix }];
    record.rounds[0].verifier = "verifier";
  };

  it.each([
    ["given back to dev", "src/a.mjs", lines(20)],
    ["removed again", "src/added.mjs", undefined],
  ])("accepts a fix where the file is %s", (_name, path, text) => {
    commit({ [path]: "wrong\n", "src/other.mjs": "kept\n" });
    review();
    after(confirmed(path));
    commit({ [path]: text });
    review();
    expect(problems()).toEqual([]);
  });

  it("starts the reader at dev where dev changed the file", () => {
    reviewed();
    devMoves({ "src/a.mjs": `${lines(20)}${lines(30, "dev")}` });
    expect(() => git("merge", "--quiet", "dev")).toThrow();
    write("src/a.mjs", `${lines(21)}one\n`);
    git("commit", "--quiet", "-am", "merge that drops dev");
    review();
    expect(read().rounds[1].parts[0].lines).toBeGreaterThan(29);
  });

  it("does not let a check from a bundle stand for this clone's own rounds", () => {
    reviewed();
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    const own = read();
    const imported = { ...own, id: "1".repeat(16) };
    write("imported-1111111111111111.json", JSON.stringify(imported), folder());
    expect(after((record) => (record.mergeChecks = []))).toMatch(/no merge check for dev/u);
  });

  it("writes no record when nothing is to add, and says when a round was added", () => {
    reviewed();
    expect(plan({ cwd: root, env: {} })).toMatchObject({ round: false });
    commit({ "package-lock.json": "{}\n" });
    expect(plan({ cwd: root, env: {} })).toMatchObject({ round: true, files: 0 });
    rmSync(folder(), { recursive: true });
    git("reset", "--quiet", "--hard", "origin/dev");
    plan({ cwd: root, env: {} });
    expect(existsSync(recordFile())).toBe(false);
  });

  it("refuses one report for two readers, and a record that names no commit", () => {
    reviewed();
    const found = after((record, part) => {
      record.rounds[0].parts.push({ ...part, reader: "another", files: {}, lines: 0 });
    });
    expect(found).toMatch(/is the report of two readers/u);
    expect(after((record) => (record.rounds[0].to = "--help"))).toMatch(/not a readable/u);
  });

  it("counts hand-made data in a tests part against its limit", () => {
    commit({ "a-baseline.json": lines(400), "b-baseline.json": lines(400) });
    review();
    const found = after((record) => {
      const files = {};
      for (const part of record.rounds[0].parts) Object.assign(files, part.files);
      record.rounds[0].parts = [
        { ...record.rounds[0].parts[0], roles: ["tests"], files, lines: 800 },
      ];
    });
    expect(found).toMatch(/is too large: 800 changed lines, tests allows 700/u);
  });
});

describe("what the third review found", () => {
  const confirmed = (fix) => (record) => {
    const finding = {
      part: "r1p1",
      severity: "low",
      class: "other",
      summary: "s",
      status: "confirmed",
      cause: "c",
      proof: "p",
    };
    record.rounds[0].findings = [{ ...finding, fix }];
    record.rounds[0].verifier = "verifier";
  };

  it.each(["src/nope.mjs", "/etc/x", "../x"])("takes no file nobody read as a fix: %s", (path) => {
    reviewed();
    expect(after(confirmed(path))).toMatch(/names no file that changed after it/u);
  });

  it("takes no read from before the finding as its fix", () => {
    commit({ "src/b.mjs": "b\n" });
    review();
    commit({ "src/a.mjs": lines(21) });
    review();
    const found = after((record) => {
      const finding = {
        part: "r2p1",
        severity: "low",
        class: "other",
        summary: "s",
        status: "confirmed",
        cause: "c",
      };
      record.rounds[1].findings = [{ ...finding, proof: "p", fix: "src/b.mjs" }];
      record.rounds[1].verifier = "verifier";
    });
    expect(found).toMatch(/names no file that changed after it/u);
  });

  it("wants an author for a record that holds only a merge check", () => {
    reviewed();
    const only = { id: "2".repeat(16), rounds: [], mergeChecks: [{ base: base(), reader: "x" }] };
    write("imported-2222222222222222.json", JSON.stringify(only), folder());
    expect(problems().join()).toMatch(/imported-2+\.json: the record does not name its "author"/u);
  });
});

describe("what the fifth review found", () => {
  it("accepts a fix that puts a file back to a state an earlier round read", () => {
    reviewed();
    commit({ "src/a.mjs": lines(22) });
    review();
    after((record) => {
      const finding = {
        part: "r2p1",
        severity: "low",
        class: "other",
        summary: "s",
        status: "confirmed",
        cause: "c",
      };
      record.rounds[1].findings = [{ ...finding, proof: "p", fix: "src/a.mjs" }];
      record.rounds[1].verifier = "verifier";
    });
    commit({ "src/a.mjs": lines(21) });
    review();
    expect(problems()).toEqual([]);
  });
});

describe("what the sixth review found", () => {
  it("accepts a file given back to dev that only an earlier round read", () => {
    commit({ "src/a.mjs": lines(21) });
    review();
    commit({ "src/b.mjs": "b\n" });
    review();
    after((record) => {
      const finding = {
        part: "r2p1",
        severity: "low",
        class: "other",
        summary: "s",
        status: "confirmed",
        cause: "c",
      };
      record.rounds[1].findings = [{ ...finding, proof: "p", fix: "src/a.mjs" }];
      record.rounds[1].verifier = "verifier";
    });
    expect(problems().join()).toMatch(/names no file that changed after it/u);
    commit({ "src/a.mjs": lines(20) });
    expect(problems()).toEqual([]);
  });
});

describe("the runs a later look is made of", () => {
  const file = () => {
    const name = `${git("rev-parse", "HEAD").slice(0, 12)}.json`;
    return join(root, ".git", "keiko-review-runs", name);
  };
  const run = () => JSON.parse(readFileSync(file(), "utf8"));

  it("is written by the check itself, complete or not, and keeps what escaped", () => {
    commit({ "src/a.mjs": lines(21), "docs/a.md": "more\n" });
    plan({ cwd: root, env: {} });
    problems();
    expect(run()).toMatchObject({ complete: false, escaped: [] });
    fill();
    writeFileSync(file(), JSON.stringify({ ...run(), escaped: [{ by: "CodeRabbit" }] }));
    expect(problems()).toEqual([]);
    expect(run()).toMatchObject({
      complete: true,
      definition: { id: "keiko-prepush-reviewer", version: 4, model: "claude-sonnet-5-6" },
      size: { code: { files: 1, lines: 1 }, documents: { files: 1 } },
      escaped: [{ by: "CodeRabbit" }],
    });
    expect(run().records[0].rounds[0].parts[0]).toMatchObject({ tokens: 1000, minutes: 2 });
  });

  it.each([
    ["tokens", (_record, part) => delete part.tokens, /does not name its tokens/u],
    ["minutes", (_record, part) => (part.minutes = 0), /does not name its minutes/u],
  ])("is red for a part without %s", (_name, edit, expected) => {
    reviewed();
    expect(after(edit)).toMatch(expected);
  });

  it.each(["severity", "class"])("is red for a finding without a %s", (key) => {
    reviewed();
    const finding = { part: "r1p1", summary: "s", status: "refuted", reason: "r" };
    const named = Object.entries({ severity: "low", class: "other" });
    Object.assign(finding, Object.fromEntries(named.filter(([name]) => name !== key)));
    expect(after((record) => (record.rounds[0].findings = [finding]))).toMatch(
      new RegExp(`needs a ${key} out of`, "u"),
    );
  });

  it.each([
    ["a run file cut short", () => writeFileSync(file(), "{")],
    ["a list of later findings that is no list", () => writeFileSync(file(), '{"escaped":{}}')],
    ["a run file that is a folder", () => (rmSync(file()), mkdirSync(file()))],
  ])("keeps the verdict and says so for %s", (_name, spoil) => {
    reviewed();
    expect(problems()).toEqual([]);
    spoil();
    const spoilt = statSync(file()).isFile() ? readFileSync(file(), "utf8") : undefined;
    expect(problems()).toEqual([]);
    expect(spoilt && readFileSync(file(), "utf8")).toBe(spoilt);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringMatching(/run of this check was not written/u),
    );
  });

  it("leaves the earlier run whole when the next one cannot be written", () => {
    reviewed();
    expect(problems()).toEqual([]);
    const before = readFileSync(file(), "utf8");
    // The name the next run is written to first is taken, so that writing it fails.
    mkdirSync(`${file()}.${String(process.pid)}.tmp`);
    expect(problems()).toEqual([]);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/was not written/u));
  });

  it("names the versions the rounds were planned with, none for a round without", () => {
    reviewed();
    problems();
    expect(run().readWith).toEqual([4]);
    after((record) => delete record.rounds[0].definition);
    expect(run().readWith).toEqual([null]);
  });

  it("pins the page of the procedure to the version that dev holds", () => {
    const page = resolve(import.meta.dirname, "..", "..", DEFINITION.page);
    const digest = createHash("sha256").update(readFileSync(page)).digest("hex");
    expect({ version: DEFINITION.version, digest }).toEqual({
      version: 4,
      digest: "11213e0ea04737057de7e80362be449d9b5cb54f4b65c12cea44526276a39bae",
    });
  });
});
