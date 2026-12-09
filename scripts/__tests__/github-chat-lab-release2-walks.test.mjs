import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { LabError } from "../testing/github-chat-lab/lab-session.mjs";
import { toolShape } from "../testing/github-chat-lab/milestone2-workbench-observer.mjs";
import { has } from "../testing/github-chat-lab/release2-chat-git-rows.mjs";
import {
  COMPOSER_FLAGS,
  LOGGED_REFUSALS,
  composerFolders,
  composerHolds,
  firstHeading,
} from "../testing/github-chat-lab/release2-composer.mjs";
import {
  offersEveryBranch,
  startRequestedIn,
} from "../testing/github-chat-lab/release2-composer-ui.mjs";
import {
  credentialScanClean,
  filesHoldingCredential,
} from "../testing/github-chat-lab/release2-workbench-drive.mjs";
import {
  DEFAULT_MODEL,
  WALK_MODES,
  allChecksTrue,
  outcomeOf,
  parseWalkArguments,
  refusalLine,
  safeMessage,
  sealReceipt,
  sha256Json,
} from "../testing/github-chat-lab/release2-walk-support.mjs";

const LAB = "/private/synthetic-session";
const WALKS = [
  "release2-chat-git",
  "release2-pr-checkout",
  "release2-fetch-pull",
  "release2-workbench",
  "release2-composer",
  "milestone2-workbench-browser",
];

describe("Release 2 lab walks: arguments", () => {
  it("takes the session folder first and defaults the model", () => {
    const parsed = parseWalkArguments([LAB], { modes: "filter" }, {});
    expect(parsed.directory).toBe(LAB);
    expect(parsed.model).toBe(DEFAULT_MODEL);
    expect(parsed.modes).toEqual(WALK_MODES);
  });

  it("reads the model from the environment and lets --model win", () => {
    expect(parseWalkArguments([LAB], {}, { LAB_MODEL: "from-env" }).model).toBe("from-env");
    const parsed = parseWalkArguments([LAB, "--model=from-flag"], {}, { LAB_MODEL: "from-env" });
    expect(parsed.model).toBe("from-flag");
  });

  it("filters modes and flags in any order", () => {
    const shape = { modes: "filter", flags: ["--no-reads"] };
    const parsed = parseWalkArguments([LAB, "--no-reads", "supervised-coding"], shape, {});
    expect(parsed.modes).toEqual(["supervised-coding"]);
    expect(parsed.flags.has("--no-reads")).toBe(true);
  });

  it("requires exactly one mode where the walk runs one", () => {
    expect(parseWalkArguments([LAB, "governed-assist"], { modes: "one" }, {}).modes).toEqual([
      "governed-assist",
    ]);
    expect(() => parseWalkArguments([LAB], { modes: "one" }, {})).toThrow(LabError);
    expect(() =>
      parseWalkArguments([LAB, "governed-assist", "supervised-coding"], { modes: "one" }, {}),
    ).toThrow(LabError);
  });

  it("allows at most one optional mode", () => {
    expect(parseWalkArguments([LAB], { modes: "optional" }, {}).modes).toEqual([]);
    expect(() =>
      parseWalkArguments([LAB, "governed-assist", "supervised-coding"], { modes: "optional" }, {}),
    ).toThrow(LabError);
  });

  it.each([
    [[]],
    [[""]],
    [["--model=x"]],
    [[LAB, "unknown"]],
    [[LAB, "governed-assist"]],
    [[LAB, "--model="]],
    [[LAB, "--model=has space"]],
    [[LAB, "--no-reads"]],
  ])("refuses %j with the usage error", (argv) => {
    expect(() => parseWalkArguments(argv, {}, {})).toThrow(
      expect.objectContaining({ code: "walk-arguments" }),
    );
  });
});

describe("Release 2 lab walks: output", () => {
  it("replaces private values, the home folder and bounds the message", () => {
    const text = safeMessage(
      new Error(`failed at ${LAB}/x with secret-token-value`),
      [
        [LAB, "<lab>"],
        ["secret-token-value", "<token>"],
        [undefined, "<never>"],
      ],
      200,
    );
    expect(text).toBe("failed at <lab>/x with <token>");
    expect(safeMessage(new Error("a".repeat(900))).length).toBe(600);
    expect(safeMessage(new LabError("closed-code"))).toBe("closed-code");
  });

  it("keeps the failure line closed", () => {
    const line = refusalLine("launch", new LabError("closed-code"), { redact: [] });
    expect(line).toEqual({
      phase: "launch",
      outcome: "refused",
      reason: "closed-code",
      errorType: "Error",
      message: "closed-code",
    });
    const quiet = refusalLine("launch", new TypeError(`boom ${LAB}`), { message: false });
    expect(quiet).toEqual({
      phase: "launch",
      outcome: "refused",
      reason: "unexpected-lab-failure",
      errorType: "TypeError",
    });
  });

  it("reports the last write of a turn, or none", () => {
    expect(outcomeOf({ writes: [] })).toEqual({ outcome: "none", reason: "none" });
    const writes = [{ outcome: "completed" }, { outcome: "blocked", reason: "pull-conflicts" }];
    expect(outcomeOf({ writes })).toEqual({ outcome: "blocked", reason: "pull-conflicts" });
  });

  it("passes only when every check is exactly true", () => {
    expect(allChecksTrue({ a: true, b: true })).toBe(true);
    expect(allChecksTrue({ a: true, b: undefined })).toBe(false);
    expect(allChecksTrue({ a: true, b: 1 })).toBe(false);
  });

  it("digests the receipt without its digest and keeps the file private", () => {
    const directory = mkdtempSync(join(tmpdir(), "release2-receipt-"));
    try {
      const receipt = { issue: 1, rows: [{ row: "a", passed: true }], passed: true };
      const expected = sha256Json({ ...receipt });
      sealReceipt(directory, "evidence.json", receipt);
      const written = JSON.parse(readFileSync(join(directory, "evidence.json"), "utf8"));
      expect(written.digest).toBe(expected);
      expect(statSync(join(directory, "evidence.json")).mode & 0o077).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("matches every token in a reply", () => {
    expect(has("one two three", "one", "three")).toBe(true);
    expect(has("one two", "one", "three")).toBe(false);
  });

  it("describes a tool part by its closed shape, never an unknown name", () => {
    const known = toolShape({
      type: "tool",
      name: "github.stage-review",
      state: { status: "pending" },
    });
    expect(known).toMatchObject({ valid: true, kind: "github.stage-review", pending: true });
    const hostile = toolShape({ type: "tool", name: "x y/../secret" });
    expect(hostile).toMatchObject({ valid: false, kind: undefined, hasWhitespace: true });
    expect(JSON.stringify(hostile)).not.toContain("secret");
  });
});

describe("Release 2 lab walks: start", () => {
  it.each(WALKS)("%s prints one usage line and exits non-zero before touching anything", (name) => {
    const file = fileURLToPath(new URL(`../testing/github-chat-lab/${name}.mjs`, import.meta.url));
    const result = spawnSync(process.execPath, [file], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(`${name}.mjs <session>`);
  });
});

describe("Release 2 composer walk: verdict", () => {
  const run = () => ({
    admitted: true,
    boundToFolder: true,
    state: "succeeded",
    answerNamesHeading: true,
    unchanged: true,
  });
  const complete = () => ({
    ...Object.fromEntries(COMPOSER_FLAGS.map((flag) => [flag, true])),
    chooserOpened: 1,
    cloneCodingRun: run(),
    codingRun: run(),
    loggedRefusals: [...LOGGED_REFUSALS],
    credentialFiles: { files: 3, hits: 0, unreadable: 0 },
  });

  it("holds for a receipt with every observation", () => {
    expect(composerHolds(complete())).toBe(true);
  });

  it.each(["cloneCodingRun", "codingRun"])(
    "fails when the %s was started for another folder",
    (key) => {
      const receipt = complete();
      receipt[key] = { ...run(), boundToFolder: false };
      expect(composerHolds(receipt)).toBe(false);
    },
  );

  it("fails when the credential scan could not read a folder", () => {
    const receipt = complete();
    receipt.credentialFiles = { files: 3, hits: 0, unreadable: 1 };
    expect(composerHolds(receipt)).toBe(false);
  });
});

describe("Release 2 composer walk: folders", () => {
  it("gives each synthetic repository a heading no other folder carries", () => {
    const work = mkdtempSync(join(tmpdir(), "keiko-composer-folders-"));
    try {
      const folders = composerFolders(work);
      const existing = firstHeading(folders.existing);
      const notes = firstHeading(folders.notes);
      expect(existing).toMatch(/\S/u);
      expect(notes).toMatch(/\S/u);
      expect(notes).not.toBe(existing);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("accepts a branch menu only when it offers exactly the folder's local branches", () => {
    const work = mkdtempSync(join(tmpdir(), "keiko-composer-branches-"));
    try {
      const { notes } = composerFolders(work);
      expect(offersEveryBranch(["notes-draft", "main"], notes)).toBe(true);
      expect(offersEveryBranch(["main"], notes)).toBe(false);
      expect(offersEveryBranch(["main", "notes-draft", "other"], notes)).toBe(false);
      expect(offersEveryBranch(["main", "main"], notes)).toBe(false);
      expect(offersEveryBranch([], notes)).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("binds a start request only to the folder its expected workspace names", () => {
    const work = mkdtempSync(join(tmpdir(), "keiko-composer-start-"));
    try {
      const notes = join(work, "notes");
      const body = { requestId: "r", expectedWorkspace: { root: `${notes}/` } };
      expect(startRequestedIn(body, notes)).toBe(true);
      expect(startRequestedIn(body, join(work, "existing"))).toBe(false);
      expect(startRequestedIn({ expectedWorkspace: { root: "" } }, notes)).toBe(false);
      expect(startRequestedIn({ requestId: "r" }, notes)).toBe(false);
      expect(startRequestedIn(null, notes)).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("Release 2 lab walks: credential scan", () => {
  const entry = (name, kind) => ({
    name,
    isSymbolicLink: () => false,
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
  });

  it("counts a folder it may not read and never calls that scan clean", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-credential-scan-"));
    try {
      const denied = join(root, "denied");
      const readdir = (path) => {
        if (path === denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
        if (path === root) return [entry("denied", "dir")];
        throw Object.assign(new Error("absent"), { code: "ENOENT" });
      };
      const scan = filesHoldingCredential(["synthetic-secret"], [root], { readdir });
      expect(scan).toEqual({ files: 0, hits: 0, unreadable: 1 });
      expect(credentialScanClean({ ...scan, files: 2 })).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips a root that does not exist without calling it unreadable", () => {
    const missing = join(tmpdir(), "keiko-credential-scan-never-created");
    const readdir = () => {
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    };
    expect(filesHoldingCredential(["synthetic-secret"], [missing], { readdir })).toEqual({
      files: 0,
      hits: 0,
      unreadable: 0,
    });
  });
});
