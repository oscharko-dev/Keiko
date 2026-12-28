import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkProperty } from "../../tests/support/property-testing.ts";
import { gitIn } from "../lib/ci-local/candidate.mjs";
import { judgeReview, recordFolder, reviewProblems } from "../lib/review-record/check.mjs";
import { gitOf, linesBetween, stateIn } from "../lib/review-record/git.mjs";
import { DEFINITION, writeWhole } from "../lib/review-record/measure.mjs";
import { exportRecords, importRecords, plan } from "../lib/review-record/prepare.mjs";
import { kindOf, LIMITS, reportProblems, SMALL_CHANGE } from "../lib/review-record/rules.mjs";
import { main } from "../review-record.mjs";
import { stubGitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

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
  stubGitFixtureEnv(vi.stubEnv);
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
    expect(problems()).toEqual([]);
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

  it("takes one reader for all at exactly the limit, whichever role is named first", () => {
    commit({ ...big("src/b.mjs", SMALL_CHANGE - 1), "src/c.mjs": "c\n" });
    review();
    expect(after((_record, part) => (part.roles = ["documents", "code", "tests"]))).toBe("");
  });

  it.each([
    ["one part for two files that together reach the limit", "c\n", [["src/b.mjs", "src/c.mjs"]]],
    ["two parts one line above it", "c\nd\n", [["src/b.mjs"], ["src/c.mjs"]]],
  ])("cuts %s", (_name, second, expected) => {
    commit({ ...big("src/b.mjs", LIMITS.code - 1), "src/c.mjs": second, "docs/d.md": "d\n" });
    review();
    const code = read().rounds[0].parts.filter((part) => part.roles.includes("code"));
    expect(code.map((part) => Object.keys(part.files))).toEqual(expected);
    expect(problems()).toEqual([]);
  });

  it("adds a documents reader to a large change without code", () => {
    commit(big("src/x.test.mjs", SMALL_CHANGE + 1));
    review();
    expect(read().rounds[0].parts.map((part) => part.roles.join())).toEqual(["tests", "documents"]);
    expect(problems()).toEqual([]);
  });

  it("gives hand-made data to a tests part and refuses it in a code part", () => {
    commit({ "eslint-suppressions.json": lines(10), ...big("src/b.mjs", SMALL_CHANGE + 1) });
    review();
    const holder = () =>
      read().rounds[0].parts.find((part) => part.files["eslint-suppressions.json"]);
    expect(holder().roles).toEqual(["tests"]);
    expect(problems()).toEqual([]);
    const found = after((record) => {
      const code = record.rounds[0].parts.find((part) => part.files["src/b.mjs"]);
      const tests = record.rounds[0].parts.find((part) => part.files["eslint-suppressions.json"]);
      Object.assign(code.files, tests.files);
      code.lines += tests.lines;
      Object.assign(tests, { files: {}, lines: 0 });
    });
    expect(found).toMatch(/holds the tests file eslint-suppressions\.json without the tests role/u);
  });

  it("counts a binary file and a submodule as no lines", () => {
    commit({ "src/blob.bin": "\u0000\u0001\u0002", "src/a.mjs": lines(21) });
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`);
    git("commit", "--quiet", "-m", "submodule");
    review();
    expect(read().rounds[0].parts[0].lines).toBe(1);
    expect(problems()).toEqual([]);
  });

  it("has no count for a blob this clone lacks", () => {
    expect(linesBetween(gitOf(root), `100644:${"1".repeat(40)}`, "0")).toBeUndefined();
  });

  it.each([
    ["src/a.ts", "code"],
    ["scripts/__tests__/a.mjs", "tests"],
    ["src/a.test.tsx", "tests"],
    ["tests/e2e/a.ts", "tests"],
    [".github/workflows/ci.yml", "code"],
    ["docs/qa/a.md", "documents"],
    ["design-system/messages.html", "documents"],
    ["design-system/file-types.js", "code"],
    ["design-system/lift-icons.jsx", "code"],
    ["design-system/audit-palette.mjs", "code"],
    ["design-system/engines.test.js", "tests"],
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

  it("is green for one that was there before and names its follow-up", () => {
    expect(add(finding({ preExisting: true, followUp: "#1" }))).toBe("");
  });

  it("is not fixed by what dev brought into the file", () => {
    add(fixed);
    devMoves({ "src/a.mjs": lines(20).replace("line 1\n", "theirs\n") });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(problems()).toEqual([expect.stringMatching(/apart from what dev brought/u)]);
    commit({ "src/a.mjs": `${readFileSync(join(root, "src/a.mjs"), "utf8")}fix\n` });
    review();
    expect(problems()).toEqual([]);
  });

  it("is red for a fix named like a property every object has", () => {
    expect(add({ ...fixed, fix: "constructor" })).toMatch(/no file that changed after it/u);
  });

  it("refuses a verifier who read a part, however the name is written", () => {
    add(finding({ status: "refuted", reason: "guarded" }));
    const reader = read().rounds[0].parts[0].reader;
    const found = after((record) => (record.rounds[0].verifier = `${reader} `));
    expect(found).toMatch(/no verifier/u);
  });

  it("refuses the reader of an earlier round as the verifier of a later one", () => {
    const earlier = read().rounds[0].parts[0].reader;
    commit({ "src/a.mjs": lines(22) });
    review();
    const found = after((record) => {
      record.rounds[1].findings = [finding({ part: "r2p1", status: "refuted", reason: "x" })];
      record.rounds[1].verifier = earlier;
    });
    expect(found).toMatch(/round 2: has findings and no verifier/u);
    expect(after((record) => (record.rounds[1].verifier = "verifier"))).toBe("");
  });

  /** `dev` rewrites what the branch wrote in `path`; the merge keeps the branch's side. */
  const conflictKeptOurs = (path, theirs) => {
    devMoves({ [path]: theirs });
    git("merge", "--quiet", "--no-edit", "-X", "ours", "dev");
    review();
  };

  it("is not fixed by a conflict with dev that leaves the file as it was read", () => {
    add(fixed);
    conflictKeptOurs("src/a.mjs", `${lines(20)}theirs\n`);
    expect(readFileSync(join(root, "src/a.mjs"), "utf8")).toBe(lines(21));
    expect(problems()).toEqual([expect.stringMatching(/not fixed, or taken back/u)]);
  });

  it("is red when a later round's fix is taken back where dev conflicts with the file", () => {
    commit({ "docs/a.md": "draft\n" });
    review();
    commit({ "src/a.mjs": lines(22) });
    review();
    after((record) => {
      const found = finding({ ...fixed, part: record.rounds[2].parts[0].id, fix: "docs/a.md" });
      record.rounds[2].findings = [found];
      record.rounds[2].verifier = "verifier";
    });
    commit({ "docs/a.md": "fixed\n" });
    review();
    expect(problems()).toEqual([]);
    commit({ "docs/a.md": "draft\n" });
    review();
    conflictKeptOurs("docs/a.md", "theirs\n");
    expect(problems()).toEqual([
      expect.stringMatching(/as it was before the change a later round read/u),
    ]);
  });

  it("is red when a later round's fix is taken back while dev changed the same file", () => {
    add({ ...fixed, fix: "docs/a.md" });
    commit({ "docs/a.md": "fixed\n" });
    review();
    commit({ "docs/a.md": "text\n" });
    review();
    devMoves({ "docs/a.md": "theirs\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(problems()).toEqual([
      expect.stringMatching(/as it was before the change a later round read/u),
    ]);
  });

  it.each([
    ["a reader", (_record, part) => (part.reader = "x "), "x"],
    ["the author", (record) => (record.author = "author-thread "), "author-thread"],
  ])("refuses as verifier %s whose name is stored with a space", (_name, store, verifier) => {
    add(finding({ status: "refuted", reason: "guarded" }));
    const found = after((record, part) => {
      store(record, part);
      record.rounds[0].verifier = verifier;
    });
    expect(found).toMatch(/no verifier/u);
  });

  it("is red when a fix that only a later round read is taken back", () => {
    add({ ...fixed, fix: "docs/a.md" });
    commit({ "docs/a.md": "fixed\n" });
    review();
    expect(problems()).toEqual([]);
    commit({ "docs/a.md": "text\n" });
    review();
    expect(problems()).toEqual([
      expect.stringMatching(/as it was before the change a later round read/u),
    ]);
  });

  it("takes a change of a file its round did not read, once a later round read it", () => {
    expect(add({ ...fixed, fix: "src/b.mjs" })).toMatch(/no file that changed after it/u);
    commit({ "src/b.mjs": "b\n" });
    review();
    expect(problems()).toEqual([]);
    const unchanged = after((record) => {
      const files = record.rounds[1].parts[0].files;
      const [, to, under] = files["src/b.mjs"];
      files["src/b.mjs"] = [to, to, under];
    });
    expect(unchanged).toMatch(/names no file that changed after it/u);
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

describe("one person, however the name is written", () => {
  it.each([
    ["the reader", (record, part) => (part.reader = `${record.author} `)],
    ["the author", (record, part) => (record.author = `${part.reader} `)],
  ])("is red when %s carries a trailing space", (_name, edit) => {
    reviewed();
    expect(after(edit)).toContain("the author is named as a reader");
  });

  it("is red when the author checked the merge under a name with a space", () => {
    reviewed();
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(problems()).toEqual([]);
    expect(after((record) => (record.mergeChecks[0].reader = `${record.author} `))).toContain(
      "the merge check was read by the author",
    );
  });
});

describe("a part with security or data risk", () => {
  const risky = (extra) =>
    after((record, part) => {
      const second = { secondReader: "second", secondReport: "reports/second.md" };
      Object.assign(part, { risk: true, ...second }, extra(record, part));
    });

  beforeEach(() => {
    reviewed();
    write("reports/second.md", "ledger\nsrc/a.mjs\n", folder());
  });

  it("is green with a second reader and that reader's report", () => {
    expect(risky(() => ({}))).toBe("");
  });

  it.each([
    ["without that report", () => ({ secondReport: "reports/none.md" }), /at reports\/none\.md/u],
    ["naming no second report", () => ({ secondReport: "" }), /has no report/u],
    ["read twice by the author", () => ({ secondReader: "author-thread" }), /author is named/u],
    [
      "read twice by one reader",
      (_record, part) => ({ secondReader: part.reader }),
      /took more than one part/u,
    ],
    [
      "with one report under two spellings",
      (_record, part) => ({ secondReport: `./${part.report}` }),
      /is the report of two readers/u,
    ],
  ])("is red %s", (_name, extra, expected) => {
    expect(risky(extra)).toMatch(expected);
  });

  it("is red when the second reader verified the findings", () => {
    const finding = { part: "r1p1", severity: "low", class: "other", summary: "s" };
    const found = risky((record) => {
      record.rounds[0].findings = [{ ...finding, status: "refuted", reason: "r" }];
      record.rounds[0].verifier = "second";
      return {};
    });
    expect(found).toMatch(/no verifier/u);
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

  it("asks for one merge check only, while it is not filled in", () => {
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    expect(plan({ cwd: root, env: {} })).toMatchObject({ merge: true });
    expect(plan({ cwd: root, env: {} })).toMatchObject({ merge: false });
    expect(read().mergeChecks).toHaveLength(1);
  });

  function makeExecutable() {
    git("update-index", "--chmod=+x", "src/a.mjs");
    git("commit", "--quiet", "-m", "mode");
    git("checkout", "--", "src/a.mjs");
  }

  it("takes the file mode dev changed under a changed file", () => {
    git("switch", "--quiet", "dev");
    makeExecutable();
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("switch", "--quiet", "work");
    git("merge", "--quiet", "--no-edit", "dev");
    // Asked before `plan`, which would read the file again: only the merge check is missing.
    expect(problems()).toEqual([expect.stringMatching(/no merge check/u)]);
  });

  it("keeps the file mode the branch changed, where dev changed the content", () => {
    makeExecutable();
    review();
    devMoves({ "src/a.mjs": lines(20).replace("line 18\n", "theirs\n") });
    git("merge", "--quiet", "--no-edit", "dev");
    expect(problems()).toEqual([expect.stringMatching(/no merge check/u)]);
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
    expect(found).toMatch(/neither a reader of this record nor its author/u);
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
    expect(stateIn(gitOf(root), "HEAD", "src/a.mjs")).toBe("0");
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

  it("leaves no partial file behind when the finished one cannot take its name", () => {
    const taken = join(root, "taken");
    mkdirSync(taken);
    expect(() => writeWhole(taken, "text")).toThrow();
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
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
      digest: "1658f519f4d92d309446df865eb52e38969dd0e8ccfadc2d38224be8088b12da",
    });
  });
});

describe("what the review of the whole change found in the record tool", () => {
  const exported = (name = "export.json") => {
    const file = join(root, ".git", name);
    exportRecords({ cwd: root, target: file, env: {} });
    return file;
  };
  const imported = (source, replace = false) =>
    importRecords({ cwd: root, source, replace, env: {} });
  const bundle = (records) => {
    const file = join(root, ".git", "bundle.json");
    writeFileSync(file, JSON.stringify({ records, reports: {} }));
    return file;
  };

  it("never writes into the record it replaces", () => {
    reviewed();
    const kept = join(root, ".git", "kept.json");
    linkSync(recordFile(), kept);
    const before = readFileSync(kept, "utf8");
    commit({ "src/a.mjs": lines(22) });
    plan({ cwd: root, env: {} });
    expect(read().rounds).toHaveLength(2);
    expect(readFileSync(kept, "utf8")).toBe(before);
    expect(readdirSync(folder()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("never writes into a record or report an import replaces", () => {
    reviewed();
    const file = exported();
    git("switch", "--quiet", "-c", "other");
    imported(file);
    const [name] = readdirSync(folder()).filter((entry) => entry.startsWith("imported-"));
    const report = JSON.parse(readFileSync(file, "utf8")).records[0].rounds[0].parts[0].report;
    const links = [name, report].map((path, index) => {
      const link = join(root, ".git", `kept-${String(index)}`);
      writeFileSync(join(folder(), path), "earlier\n");
      linkSync(join(folder(), path), link);
      return link;
    });
    writeFileSync(join(folder(), name), JSON.stringify({ id: "3".repeat(16), rounds: [] }));
    const source = JSON.parse(readFileSync(file, "utf8"));
    source.records[0].id = "3".repeat(16);
    writeFileSync(file, JSON.stringify(source));
    imported(file, true);
    expect(links.map((link) => readFileSync(link, "utf8"))).toEqual([
      JSON.stringify({ id: "3".repeat(16), rounds: [] }),
      "earlier\n",
    ]);
  });

  it.each([
    ["plan", () => plan({ cwd: root, env: {} })],
    ["export", () => exported("again.json")],
    ["import", () => imported(join(root, ".git", "export.json"))],
  ])("lets %s leave a damaged record as it is", (_name, command) => {
    reviewed();
    exported();
    writeFileSync(recordFile(), "{");
    expect(command).toThrow(/record\.json is not a readable review record/u);
    expect(readFileSync(recordFile(), "utf8")).toBe("{");
  });

  it("reads a file from dev when the earlier state of it was never read", () => {
    commit({ "src/a.mjs": lines(21), "src/b.mjs": "b\n" });
    review();
    after((_record, part) => {
      delete part.files["src/a.mjs"];
      part.lines -= 1;
    });
    commit({ "src/a.mjs": lines(22) });
    review();
    expect(problems()).toEqual([]);
    expect(read().rounds[1].parts[0].lines).toBe(2);
  });

  it("carries every report, and a merge check that counts for its own record", () => {
    reviewed();
    write("reports/second.md", "ledger\nsrc/a.mjs\n", folder());
    after((_record, part) => {
      Object.assign(part, { risk: true, secondReader: "second" });
      part.secondReport = "reports/second.md";
    });
    devMoves({ "src/new.mjs": "dev\n" });
    git("merge", "--quiet", "--no-edit", "dev");
    review();
    expect(problems()).toEqual([]);
    const file = exported();
    git("switch", "--quiet", "-c", "other");
    imported(file);
    expect(problems()).toEqual([]);
  });

  it("writes no report of a record it does not take", () => {
    reviewed();
    const file = exported();
    const [part] = read().rounds[0].parts;
    write(part.report, "newer\nsrc/a.mjs\n", folder());
    expect(imported(file)).toEqual({ taken: 0, kept: 1 });
    expect(readFileSync(join(folder(), part.report), "utf8")).toBe("newer\nsrc/a.mjs\n");
  });

  it.each([
    ["an id that leads out of the folder", { id: "a/../../../../escaped" }],
    ["a record of another shape", { id: "4".repeat(16), rounds: [{}] }],
  ])("imports nothing from a bundle with %s", (_name, spoilt) => {
    const good = { id: "5".repeat(16), author: "a", rounds: [] };
    const file = bundle([good, { ...good, ...spoilt }]);
    expect(() => imported(file)).toThrow(/not an export/u);
    expect(existsSync(folder())).toBe(false);
    expect(existsSync(join(root, "escaped.json"))).toBe(false);
  });

  it("writes nothing from a bundle whose second record is refused", () => {
    const held = { id: "6".repeat(16), author: "a", rounds: [] };
    imported(bundle([held]));
    const fresh = { ...held, id: "7".repeat(16) };
    const file = bundle([fresh, { ...held, author: "b" }]);
    expect(() => imported(file)).toThrow(/import --replace/u);
    expect(readdirSync(folder())).toEqual([`imported-${held.id}.json`]);
  });

  it("names the digest of the page this checkout holds, in the folder the environment says", () => {
    write(DEFINITION.page, "page\n");
    reviewed();
    const runs = realpathSync(mkdtempSync(join(tmpdir(), "review-record-runs-")));
    temporary.push(runs);
    const env = { KEIKO_REVIEW_RUNS: runs };
    expect(reviewProblems({ cwd: root, base: base(), env })).toEqual([]);
    const name = `${git("rev-parse", "HEAD").slice(0, 12)}.json`;
    const run = JSON.parse(readFileSync(join(runs, name), "utf8"));
    const digest = createHash("sha256").update("page\n").digest("hex");
    expect(run.definition.digest).toBe(digest);
    expect(run.records[0].rounds[0].definition.digest).toBe(digest);
  });

  it("keeps the records of a detached head in a folder of their own", () => {
    git("checkout", "--quiet", "--detach");
    expect(folder()).toBe(join(root, ".git", "keiko-review", "detached"));
  });

  it("lists twenty problems and counts the others", () => {
    reviewed();
    const names = Array.from({ length: 25 }, (_, index) => [`src/n${String(index)}.mjs`, "n\n"]);
    commit(Object.fromEntries(names));
    const { output } = judgeReview({ cwd: root, base: base(), env: {}, contributors: [] });
    expect(output.match(/what is pushed was not read/gu)).toHaveLength(20);
    expect(output).toContain("\n  and 5 more\n");
  });
});

describe("a ledger line that names a file", () => {
  const SEGMENT = ["a", "b", "x", ".", "-", "_", "[", "]", "(", ")", "{", "}", "+", "*", "?", "^"];
  const segment = (random) =>
    `s${Array.from({ length: random.integer(0, 5) }, () => random.pick([...SEGMENT, "$", "|"])).join("")}s`;
  const path = (random) =>
    Array.from({ length: random.integer(1, 3) }, () => segment(random)).join("/");
  const unnamed = (ledger, file) => {
    write("reports/ledger.md", ledger);
    return reportProblems(root, "reports/ledger.md", [file]).length;
  };

  it("takes a path with brackets as it is written", () => {
    const file = "src/[capsuleId]/route.ts";
    expect(unnamed(`- ${file}: read\n`, file)).toBe(0);
    expect(unnamed("- src/c/route.ts: read\n", file)).toBe(1);
  });

  it("names exactly the path it spells, whatever characters that path has", async () => {
    await checkProperty({
      name: "review record ledger line",
      generate: path,
      property: (file) => {
        expect(unnamed(`read ${file}.\n`, file)).toBe(0);
        const joined = [`x-${file}`, `x.${file}`, `${file}-x`];
        for (const other of [`p/${file}`, `${file}x`, `${file}/x`, `${file}.md`, ...joined]) {
          expect(unnamed(`read ${other}\n`, file)).toBe(1);
        }
        const near = file.replace(/[^\w/]/u, "q");
        if (near !== file) expect(unnamed(`read ${near}\n`, file)).toBe(1);
      },
    });
  });
});
