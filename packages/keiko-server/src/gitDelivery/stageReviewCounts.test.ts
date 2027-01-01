import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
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
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodingRuntimeSnapshotStore } from "../coding-runtime/codingRuntimeSnapshotStore.js";
import { runMigrations } from "../store/schema.js";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";
import { runtimeGitDiff } from "./runtimeGitRead.js";
import { RuntimeGitService } from "./runtimeGitService.js";
import type { VerifiedCommitRunContext } from "./verifiedCommitTypes.js";

// FU-1231-01.4: the staging approval showed +468/-468 for a change Git records as 1/1. The committed
// side was compared as the redacted text of the governed Git read, the working side as it is, so every
// masked line of an unchanged file counted as deleted and added. The numbers on the card are checked
// here against what Git records when a copy of the same repository stages the same path.

const DIGEST = "a".repeat(64);
let base: string;
let root: string;
let db: DatabaseSync;
let events: ServerLogEvent[];

function git(args: readonly string[], cwd = root): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function context(): VerifiedCommitRunContext {
  return {
    runId: "run-counts",
    envelopeDigest: DIGEST,
    runtimeAuthorityDigest: DIGEST,
    workspaceDigest: DIGEST,
    repositoryDigest: DIGEST,
    workspace: {
      root,
      selectedRoot: root,
      name: "test",
      version: undefined,
      testFramework: "vitest",
      sourceDirs: [],
      testDirs: [],
      languages: [],
      ignoreLines: [],
    },
    baseRef: "dev",
    headRef: "codex/task",
    correlationId: "stage-review-counts",
    buffersClean: () => true,
    stillAuthorized: () => true,
  };
}

const activityLog = {
  write: (event: ServerLogEvent): void => {
    events.push(event);
  },
};

function service(): RuntimeGitService {
  return new RuntimeGitService({
    context,
    snapshots: createCodingRuntimeSnapshotStore(db),
    mutationDeps: {
      env: {},
      redactor: (value): unknown => value,
      evidenceStore: {
        put: (id): string => id,
        get: (): undefined => undefined,
        list: (): readonly string[] => [],
        delete: (): void => undefined,
      },
    },
    messageAllowed: (): Promise<boolean> => Promise.resolve(true),
    execution: {
      processEnv: { PATH: process.env.PATH, HOME: base },
      approvalStore: createInMemoryGitDeliveryApprovalStore(),
      activityLog,
    },
    mode: (): "governed-assist" => "governed-assist",
    invalidateVerification: (): void => undefined,
  });
}

interface Card {
  readonly added: number;
  readonly deleted: number;
  readonly unavailable: boolean;
}

// The numbers the approval card of a `stage` or `unstage` proposal shows.
async function card(path: string, operation: "stage" | "unstage" = "stage"): Promise<Card> {
  const gitService = service();
  const proposal = await gitService.execute(
    {
      action: "git",
      actionId: "counts",
      idempotencyKey: "counts",
      operation,
      phase: "propose",
      paths: [path],
    },
    { check: () => true },
  );
  expect(proposal).toMatchObject({ kind: operation, status: "approval-required" });
  if (!("proposalId" in proposal)) throw new Error("proposal unavailable");
  const review = gitService.review(proposal.proposalId)?.review;
  if (review === undefined) throw new Error("review unavailable");
  return {
    added: review.addedLines,
    deleted: review.deletedLines,
    unavailable: review.countsUnavailable === true,
  };
}

// What Git records: a copy of the repository stages the path, and Git compares its two index trees.
function recordedByGit(path: string): Card {
  const copy = join(base, "copy");
  cpSync(root, copy, { recursive: true, verbatimSymlinks: true });
  const before = git(["write-tree"], copy);
  git(["add", "--", path], copy);
  const [added, deleted] = git(
    ["diff", "--numstat", before, git(["write-tree"], copy)],
    copy,
  ).split("\t");
  return { added: Number(added), deleted: Number(deleted), unavailable: false };
}

function write(path: string, content: string | Uint8Array): void {
  writeFileSync(join(root, path), content);
}

function commitAll(): void {
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  git(["checkout", "-qb", "codex/task"]);
}

// Every file of the repository, its Git directory included, with its bytes.
function repositoryBytes(): ReadonlyMap<string, string> {
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path, readFileSync(path, "latin1")]),
  );
}

function lines(options: { edited?: boolean; end?: string; count?: number } = {}): string {
  const { edited = false, end = "\n", count = 463 } = options;
  return Array.from(
    { length: count },
    (_, index) => (edited && index === 200 ? "changed;" : `line ${String(index)};`) + end,
  ).join("");
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-stage-counts-")));
  root = join(base, "work");
  mkdirSync(root);
  isolateGitConfiguration(base);
  git(["init", "-qb", "dev"]);
  git(["config", "core.autocrlf", "false"]);
  events = [];
  db = new DatabaseSync(":memory:");
  runMigrations(db);
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const JAVA_HEAD = 'class A {\n  String password = """\n  x\n  """;\n';
const ENV_VALUE = "an ordinary environment value";

interface Variant {
  readonly name: string;
  readonly path: string;
  readonly before: string | Uint8Array;
  readonly after: string | Uint8Array;
}

function edit(name: string, path: string, wrap: (body: string) => string | Uint8Array): Variant {
  return { name, path, before: wrap(lines()), after: wrap(lines({ edited: true })) };
}

describe("the line counts of a staging approval", () => {
  it.each<Variant>([
    // Content the redactor masks: the committed side differed from the working side on each such line.
    edit("source the redactor masks to its end", "A.java", (body) => `${JAVA_HEAD}${body}}\n`),
    edit(
      "a credential-like literal",
      "a.ts",
      (body) => `const password = "hunter2hunter2";\n${body}`,
    ),
    edit("a value of the environment", "a.txt", (body) => `${ENV_VALUE}\n${body}`),
    edit("a masked multi-line block", "a.txt", (body) => `-----BEGIN PRIVATE KEY-----\n${body}`),
    // Encodings: content that is not UTF-8 was counted as 0/0.
    edit("a file that is not UTF-8", "a.txt", (body) => Buffer.from(`\u00e4\n${body}`, "latin1")),
    edit("a replacement character in the text", "a.txt", (body) => `\ufffd\n${body}`),
    edit("a NUL past the bytes Git probes", "a.txt", (body) => `${"x".repeat(9000)}\n${body}\0\n`),
    edit("a byte order mark", "a.txt", (body) => `\ufeff${body}`),
    // Line ends without a conversion.
    edit("committed CRLF", "a.txt", (body) => body.replaceAll("\n", "\r\n")),
    edit("CR-only line ends", "a.txt", (body) => body.replaceAll("\n", "\r")),
    // Past the bound of the rendered diff, which counted the whole region as replaced.
    {
      name: "a scattered rewrite past the search bound",
      path: "a.txt",
      before: lines({ count: 3000 }),
      after: lines({ count: 3000 }).replaceAll(/^line (\d*[05]);$/gmu, "new $1;"),
    },
    {
      name: "many edits far apart",
      path: "a.txt",
      before: lines({ count: 3000 }),
      after: lines({ count: 3000 }).replaceAll(/^line (\d*[1-6]);$/gmu, "new $1;"),
    },
  ])("equal what Git records for $name", async ({ path, before, after }) => {
    vi.stubEnv("SOME_ORDINARY_VARIABLE", ENV_VALUE);
    write(path, before);
    commitAll();
    write(path, after);
    const expected = recordedByGit(path);
    expect(expected.added).toBeGreaterThan(0);
    await expect(card(path)).resolves.toEqual(expected);
  });

  it.each([
    ["core.autocrlf=true", "\n", "\r\n", (): void => void git(["config", "core.autocrlf", "true"])],
    [
      "core.autocrlf=true over a committed CRLF",
      "\r\n",
      "\r\n",
      (): void => void git(["config", "core.autocrlf", "true"]),
    ],
    [
      "core.autocrlf=input over a committed CRLF",
      "\r\n",
      "\r\n",
      (): void => void git(["config", "core.autocrlf", "input"]),
    ],
    [
      "text eol=crlf",
      "\n",
      "\r\n",
      (): void => {
        write(".gitattributes", "* text eol=crlf\n");
      },
    ],
    [
      "text eol=crlf over a committed CRLF, which staging rewrites whole",
      "\r\n",
      "\r\n",
      (): void => {
        write(".gitattributes", "* text eol=crlf\n");
      },
    ],
    [
      "-text",
      "\r\n",
      "\r\n",
      (): void => {
        write(".gitattributes", "* -text\n");
      },
    ],
  ])("equal what Git records under %s, whatever the encoding", async (_name, was, is, declare) => {
    for (const encoding of ["utf8", "latin1"] as const) {
      const path = `${encoding}.txt`;
      write(path, Buffer.from(`\u00e4${was}${lines({ end: was })}`, encoding));
    }
    commitAll();
    declare();
    for (const encoding of ["utf8", "latin1"] as const) {
      const path = `${encoding}.txt`;
      write(path, Buffer.from(`\u00e4${is}${lines({ end: is, edited: true })}`, encoding));
      const expected = recordedByGit(path);
      rmSync(join(base, "copy"), { recursive: true });
      await expect(card(path)).resolves.toEqual(expected);
    }
  });

  it.each<readonly [string, () => void]>([
    [
      "an edit with a mode change",
      (): void => {
        write("a.txt", JAVA_HEAD + lines({ edited: true }));
        chmodSync(join(root, "a.txt"), 0o755);
      },
    ],
    [
      "a file replaced by a link",
      (): void => {
        rmSync(join(root, "a.txt"));
        symlinkSync("target", join(root, "a.txt"));
      },
    ],
    [
      "a deleted file",
      (): void => {
        rmSync(join(root, "a.txt"));
      },
    ],
    [
      "a partly staged file, against the index and not HEAD",
      (): void => {
        write("a.txt", JAVA_HEAD + lines({ count: 600 }));
        git(["add", "a.txt"]);
        write("a.txt", JAVA_HEAD + lines({ count: 600, edited: true }));
      },
    ],
  ])("equal what Git records for %s", async (_name, change) => {
    write("a.txt", JAVA_HEAD + lines());
    commitAll();
    change();
    await expect(card("a.txt")).resolves.toEqual(recordedByGit("a.txt"));
  });

  it("equal what Git records for an unstaging, where both sides are committed content", async () => {
    write("A.java", `${JAVA_HEAD}${lines()}`);
    commitAll();
    write("A.java", `${JAVA_HEAD}${lines({ edited: true })}`);
    git(["add", "A.java"]);
    const [added, deleted] = git(["diff", "--cached", "--numstat"]).split("\t");
    await expect(card("A.java", "unstage")).resolves.toEqual({
      added: Number(added),
      deleted: Number(deleted),
      unavailable: false,
    });
  });

  it("are withheld and logged when the count search stops at its bound", async () => {
    // Every line occurs on both sides, in opposite order: no line can be told apart cheaply.
    const all = Array.from({ length: 1500 }, (_, index) => `line ${String(index)};`);
    write("a.txt", `${all.join("\n")}\n`);
    commitAll();
    write("a.txt", `${[...all].reverse().join("\n")}\n`);
    await expect(card("a.txt")).resolves.toEqual({ added: 0, deleted: 0, unavailable: true });
    expect(events.filter((event) => event.op === "git.runtime-diff.search-bounded")).toEqual([
      expect.objectContaining({
        correlationId: "stage-review-counts",
        extra: expect.objectContaining({
          bound: "distance",
          oldLines: 1500,
          newLines: 1500,
        }) as unknown,
      }),
    ]);
  });

  it("are read without writing to the repository, its index or its objects", async () => {
    write("a.txt", lines());
    commitAll();
    write("a.txt", lines({ edited: true }));
    const before = repositoryBytes();
    await expect(card("a.txt")).resolves.toMatchObject({ added: 1, deleted: 1 });
    expect(repositoryBytes()).toEqual(before);
  });
});

describe("the runtime diff of a file with masked content", () => {
  it.each(["unstaged", "staged"] as const)(
    "shows the one %s change in place and keeps committed credentials masked",
    async (scope) => {
      const head = `${JAVA_HEAD}  String token = "hunter2hunter2";\n`;
      write("A.java", `${lines()}${head}`);
      commitAll();
      write("A.java", `${lines()}${head.replace("  x\n", "  y\n")}`);
      if (scope === "staged") git(["add", "A.java"]);
      const diff = await runtimeGitDiff(context(), { activityLog }, scope, ["A.java"]);
      expect(diff.files).toEqual([
        expect.objectContaining({ addedLines: 1, removedLines: 1, truncated: false }),
      ]);
      expect(diff.files[0]?.hunks).toHaveLength(1);
      expect(diff.files[0]?.hunks[0]).toMatchObject({ oldStart: 463 });
      expect(JSON.stringify(diff)).not.toContain("hunter2hunter2");
    },
  );

  it.each(["unstaged", "staged"] as const)(
    "keeps the %s change of a file that ends in a masked block without a final newline",
    async (scope) => {
      const block = ["BEGIN", "MIIBVgIBADANBgkqhkiG9w0BAQ", "END"].map((part) =>
        part.startsWith("MII") ? part : `-----${part} PRIVATE KEY-----`,
      );
      const body = (word: string): string => `alpha\n${word}\nomega\n${block.join("\n")}`;
      write("notes.txt", body("one"));
      commitAll();
      write("notes.txt", body("two"));
      if (scope === "staged") git(["add", "notes.txt"]);
      const diff = await runtimeGitDiff(context(), { activityLog }, scope, ["notes.txt"]);
      expect(diff.files).toEqual([
        expect.objectContaining({ addedLines: 1, removedLines: 1, truncated: false }),
      ]);
      expect(diff.files[0]?.hunks).toHaveLength(1);
      expect(JSON.stringify(diff)).not.toContain("MIIBVgIBADANBgkqhkiG9w0BAQ");
    },
  );
});
