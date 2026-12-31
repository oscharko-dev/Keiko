import { describe, expect, it } from "vitest";
import {
  parseGitStagedRows,
  selectGitStagedRows,
  takesUnselectedEntry,
  takesUnnamedEntry,
  withGitStagedRenameSources,
  type GitStagedRows,
} from "./git-staged-rows.js";

const ID = "a".repeat(40);
const NONE = "0".repeat(40);

const changed = (state: string, path: string, headMode = "100644"): string =>
  `1 ${state} N... ${headMode} 100644 100644 ${headMode === "000000" ? NONE : ID} ${ID} ${path}\0`;
const moved = (state: string, path: string, source: string): string =>
  `2 ${state} N... 100644 100644 100644 ${ID} ${ID} R100 ${path}\0${source}\0`;
const unmerged = (path: string): string =>
  `u UU N... 100644 100644 100644 100644 ${ID} ${ID} ${ID} ${path}\0`;

function parsed(output: string, prefix = ""): GitStagedRows {
  const staged = parseGitStagedRows(output, prefix);
  if (staged === undefined) throw new Error("Expected a readable listing");
  return staged;
}

describe("parseGitStagedRows", () => {
  it("reads each kind of staged change with what HEAD holds for it", () => {
    const { rows } = parsed(
      changed("M.", "a b.txt") +
        changed("A.", "new.txt", "000000") +
        changed("D.", "gone.txt") +
        moved("R.", "to.txt", "from.txt") +
        moved("C.", "copy.txt", "kept.txt") +
        changed(".M", "worktree.txt"),
    );
    expect(rows).toEqual([
      { path: "a b.txt", headMode: "100644", headId: ID, returns: false },
      { path: "new.txt", headMode: "000000", headId: NONE, returns: false },
      { path: "gone.txt", headMode: "100644", headId: ID, returns: true },
      { path: "to.txt", source: "from.txt", headMode: "100644", headId: ID, returns: true },
      { path: "copy.txt", headMode: "000000", headId: ID, returns: false },
    ]);
  });

  it("keeps apart what it cannot take back", () => {
    const staged = parsed(
      changed(".A", "marked.txt", "000000") +
        unmerged("both.txt") +
        unmerged("x/[REDACTED]") +
        changed("M.", "docs/caf\uFFFD.txt") +
        moved("R.", "plain.txt", "[REDACTED].txt"),
    );
    expect(staged).toEqual({
      prefix: "",
      rows: [],
      reserved: ["marked.txt", "both.txt"],
      illegible: ["x/", "docs/caf", ""],
    });
  });

  it.each([
    ["a listing cut off in the middle", "1 M. N... 100644"],
    ["a malformed change", "1 M. nonsense\0"],
    ["a malformed conflict", "u UU nonsense\0"],
  ])("refuses %s", (_label, output) => {
    expect(parseGitStagedRows(output, "")).toBeUndefined();
  });
});

describe("a selection of staged rows", () => {
  const listing = moved("R.", "sub/to.txt", "from.txt") + changed("M.", "sub/x.txt");

  it("resolves files and folders below the opened folder", () => {
    const staged = parsed(listing, "sub/");
    const paths = (...names: string[]): readonly string[] | undefined =>
      selectGitStagedRows(staged, names)?.map(({ path }) => path);
    expect(paths("to.txt")).toEqual(["sub/to.txt"]);
    expect(paths(".", "x.txt")).toEqual(["sub/to.txt", "sub/x.txt"]);
    expect(paths("to.txt", "missing.txt")).toBeUndefined();
  });

  it("refuses a folder while a changed name is illegible, not a named file", () => {
    const staged = parsed(listing + changed("M.", "sub/[REDACTED]"));
    expect(selectGitStagedRows(staged, ["sub"])).toBeUndefined();
    expect(selectGitStagedRows(staged, ["sub/x.txt"])).toHaveLength(1);
  });

  it("names the old name of each rename relative to the opened folder", () => {
    expect(withGitStagedRenameSources(parsed(listing, "sub/"), ["to.txt"])).toEqual([
      "to.txt",
      "../from.txt",
    ]);
    expect(withGitStagedRenameSources(parsed(listing), ["sub/x.txt", "other"])).toEqual([
      "sub/x.txt",
      "other",
    ]);
  });

  it.each([
    ["a staged file below the old name", changed("A.", "from.txt/c", "000000"), true],
    ["a marked file below the old name", changed(".A", "from.txt/c", "000000"), true],
    ["a marked file whose copy on disk is gone", changed(".D", "from.txt/c"), true],
    ["a conflict below the old name", unmerged("from.txt/c"), true],
    ["an illegible name below the old name", changed("A.", "from.txt/[REDACTED]", "000000"), true],
    ["an illegible name that may be anywhere", changed("A.", "[REDACTED]", "000000"), true],
    ["an illegible name elsewhere", changed("A.", "docs/[REDACTED]", "000000"), false],
    ["an illegible name that is only edited", changed(".M", "[REDACTED]"), false],
    ["an old name that moved below itself", moved("R.", "from.txt/c", "x.txt"), true],
    ["a marked name with an illegible old one", moved(".R", "from.txt/c", "[REDACTED]"), true],
    ["a file whose name only starts alike", changed("A.", "from.txt.bak", "000000"), false],
  ])("sees %s", (_label, other, takes) => {
    const staged = parsed(moved("R.", "to.txt", "from.txt") + other);
    const selected = selectGitStagedRows(staged, ["to.txt"]) ?? [];
    expect(takesUnselectedEntry(staged, selected)).toBe(takes);
    expect(takesUnnamedEntry(staged, ["to.txt", "from.txt"])).toBe(takes);
  });

  it("sees a file that now stands where the restored file's folder was", () => {
    const staged = parsed(changed("D.", "a/b") + changed("A.", "a", "000000"));
    const deletion = selectGitStagedRows(staged, ["a/b"]) ?? [];
    expect(takesUnselectedEntry(staged, deletion)).toBe(true);
    expect(takesUnselectedEntry(staged, staged.rows)).toBe(false);
  });

  it("counts the files a pathspec matches below its name, below the opened folder too", () => {
    const staged = parsed(changed("A.", "sub/a", "000000") + changed("D.", "sub/a/b"), "sub/");
    expect(takesUnnamedEntry(staged, ["a"])).toBe(true);
    expect(takesUnnamedEntry(staged, ["a", "a/b"])).toBe(false);
  });

  it("sees the new name when only the old one is handed over", () => {
    const staged = parsed(moved("R.", "a/b", "a"));
    expect(takesUnnamedEntry(staged, ["a"])).toBe(true);
    expect(takesUnnamedEntry(staged, ["a", "a/b"])).toBe(false);
  });

  it("never stops a change that puts no name back", () => {
    const staged = parsed(changed("M.", "x.txt") + changed("A.", "[REDACTED]", "000000"));
    expect(takesUnselectedEntry(staged, staged.rows)).toBe(false);
  });
});
