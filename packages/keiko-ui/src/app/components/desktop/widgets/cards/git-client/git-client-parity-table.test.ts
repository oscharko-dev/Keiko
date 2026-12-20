// Pins the #4615 parity table (docs/qa/github-connector-lab.md, "Git client window parity") to the
// Git client window's code. The operations are read from DEFAULT_GIT_CLIENT, so a function added to
// the window without a table row (or a row removed or emptied) turns this test red.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_GIT_CLIENT, type GitClientSeam } from "./git-client-seam";

const LAB_DOC_PATH = join("docs", "qa", "github-connector-lab.md");

/** The lab doc, found from the working directory upwards (the root or a workspace runs this). */
function labDocPath(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, LAB_DOC_PATH);
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir)
      throw new Error(`${LAB_DOC_PATH} not found above the working directory`);
  }
}

const REPOSITORY = "Select or reconnect the registered repository";
const STATUS = "Repository status and sync summary";
const DIFF = "Current changes and per-file diff";
const STAGE = "Stage selected files and stage all";
const UNSTAGE = "Unstage selected files and unstage all";
const COMMIT = "Commit preview, suggested message and commit";
const BRANCHES = "List and switch branches";
const CREATE = "Create a branch and switch to it";
const HISTORY = "History and more history";
const PULL = "Pull";
const PUSH = "Push or publish upstream";
const GITHUB = "Review or deliver a change on GitHub";
const INITIALIZE = "Initialize";
const CLONE = "Clone a repository or open a new local folder";

/** The table row each seam operation belongs to; the keys must cover the seam exactly. */
const ROW_OF_OPERATION: Readonly<Record<keyof GitClientSeam, string>> = {
  listRepositories: REPOSITORY,
  registerRepository: REPOSITORY,
  reconnectRepository: REPOSITORY,
  cloneRepository: CLONE,
  initializeRepository: INITIALIZE,
  listBranches: BRANCHES,
  getSummary: STATUS,
  getHistory: HISTORY,
  getRemotes: STATUS,
  getStatus: STATUS,
  getDiff: DIFF,
  getStructuredDiff: DIFF,
  branchCreate: CREATE,
  branchSwitch: BRANCHES,
  stage: STAGE,
  unstage: UNSTAGE,
  commitPreview: COMMIT,
  commitDraft: COMMIT,
  commitExecute: COMMIT,
  commitPropose: COMMIT,
  syncPreview: STATUS,
  syncExecute: PULL,
  pushPreview: PUSH,
  pushExecute: PUSH,
  pushPropose: PUSH,
  prPreview: GITHUB,
  prApprove: GITHUB,
  prExecute: GITHUB,
  prDescriptionPreview: GITHUB,
  prDescriptionApprove: GITHUB,
  prDescriptionApply: GITHUB,
  prDescriptionStatus: GITHUB,
  mergePreview: GITHUB,
  mergeApprove: GITHUB,
  mergeExecute: GITHUB,
};

/** Rows whose Chat path is another story's; the row must say which. */
const OWNED_BY_ANOTHER_STORY: Readonly<Record<string, string>> = { [CLONE]: "#4616" };

function parityRows(): ReadonlyMap<string, readonly string[]> {
  const doc = readFileSync(labDocPath(), "utf8");
  const start = doc.indexOf("## Git client window parity (#4615)");
  expect(start).toBeGreaterThanOrEqual(0);
  const rows = new Map<string, readonly string[]>();
  for (const line of doc.slice(start).split("\n")) {
    if (rows.size > 0 && !line.startsWith("|")) break;
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length === 3 && !/^-+$/.test(cells[0] ?? "")) rows.set(cells[0] ?? "", cells);
  }
  return rows;
}

describe("Git client window parity table (#4615)", () => {
  const rows = parityRows();

  it("maps every operation of the window's seam to a row", () => {
    expect(Object.keys(ROW_OF_OPERATION).sort()).toEqual(Object.keys(DEFAULT_GIT_CLIENT).sort());
  });

  it("holds a row with a Chat path and an observation for each operation", () => {
    for (const [operation, row] of Object.entries(ROW_OF_OPERATION)) {
      const cells = rows.get(row);
      expect(cells, `${operation} -> "${row}"`).toBeDefined();
      expect(cells?.[1]?.length ?? 0, `${row}: Chat path`).toBeGreaterThan(0);
      expect(cells?.[2]?.length ?? 0, `${row}: observation`).toBeGreaterThan(0);
    }
  });

  it("names the story that owns a row whose Chat path is not in this table", () => {
    for (const [row, story] of Object.entries(OWNED_BY_ANOTHER_STORY)) {
      expect(rows.get(row)?.join(" "), row).toContain(story);
    }
  });
});
