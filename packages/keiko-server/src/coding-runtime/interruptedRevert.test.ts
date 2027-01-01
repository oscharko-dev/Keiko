import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createOpenRevertRecords, type OpenRevertRecords } from "./interruptedRevert.js";
import { beginNativeRunRevert } from "./nativeWriteGate.js";
import { resetGovernedIndexPaths } from "./governedIndexPaths.js";
import {
  beginOpenCodeTurnImages,
  createOpenCodeRevertRunPort,
  endOpenCodeTurn,
  noteOpenCodeEditTargets,
  openCodeNativeCallKey,
  recordOpenCodeEditSettled,
  recordOpenCodeTurnImage,
  settleUncertainRevertOnTurn,
  type OpenCodeRevertRun,
} from "./opencodeRevert.js";
import { fileRevertPlans, finishingPatch } from "./opencodeSelectiveRevert.js";
import type { OpenCodeV2FileDiff } from "./opencodeV2HttpClient.js";

const RUN_ID = "run-340282366920938463463374607431768211455";
const FILES = ["a.txt", "b.txt", "c.txt"] as const;
const BEFORE = "before\n";
const AFTER = "the turn's edit\n";

const roots: string[] = [];

/** Files another program holds open: Windows refuses to read them until it lets go. */
const heldOpen = vi.hoisted(() => new Set<string>());

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>): ReturnType<typeof actual.open> =>
      heldOpen.has(String(args[0]))
        ? Promise.reject(Object.assign(new Error("held open"), { code: "EBUSY" }))
        : actual.open(...args),
  };
});

afterEach(() => {
  heldOpen.clear();
  resetGovernedIndexPaths(RUN_ID);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function folder(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `keiko-open-revert-${name}-`));
  roots.push(root);
  return root;
}

function diffOf(file: string, patch = true): OpenCodeV2FileDiff {
  const text = `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-before\n+the turn's edit\n`;
  return {
    file,
    status: "modified",
    additions: 1,
    deletions: 1,
    ...(patch ? { patch: text } : {}),
  };
}

const START = `sha256:${createHash("sha256").update(BEFORE).digest("hex")}`;

const never = (): Promise<never> => new Promise<never>(() => undefined);

interface Project {
  readonly root: string;
  readonly state: string;
  readonly run: OpenCodeRevertRun;
  readonly client: {
    readonly [Name in keyof OpenCodeRevertRun["client"]]: ReturnType<
      typeof vi.fn<OpenCodeRevertRun["client"][Name]>
    >;
  };
  readonly port: ReturnType<typeof createOpenCodeRevertRunPort>;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  /** What a Keiko started after the crash knows: nothing but the disk. */
  readonly restarted: () => OpenRevertRecords;
  readonly read: () => readonly string[];
  readonly write: (content: string, ...files: readonly string[]) => void;
}

/** A settled turn that edited every file, as the composition records it. */
async function project(patches = true): Promise<Project> {
  const root = folder("project");
  const state = folder("state");
  const log = createBufferedServerLogSink();
  const write = (content: string, ...files: readonly string[]): void => {
    for (const file of files) writeFileSync(join(root, file), content);
  };
  write(BEFORE, ...FILES);
  const diffs = FILES.map((file) => diffOf(file, patches));
  const client = {
    active: vi.fn(() => Promise.resolve({})),
    messages: vi.fn(() =>
      Promise.resolve([
        { id: "msg_user", type: "user" },
        { id: "msg_reply", type: "assistant" },
        { id: "msg_idle", type: "idle" },
      ]),
    ),
    sessionDiff: vi.fn(() => Promise.resolve(diffs)),
    stageRevert: vi.fn((_session: string, messageId: string) => {
      write(BEFORE, ...FILES);
      return Promise.resolve({ messageId, files: diffs });
    }),
    clearRevert: vi.fn(() => {
      write(AFTER, ...FILES);
      return Promise.resolve();
    }),
    commitRevert: vi.fn(() => Promise.resolve()),
  };
  const run: OpenCodeRevertRun = { runId: RUN_ID, workspaceRoot: root, sessionId: "ses_1", client };
  beginOpenCodeTurnImages(run);
  const key = openCodeNativeCallKey("msg_reply", "call_edit");
  noteOpenCodeEditTargets(run, key, FILES);
  write(AFTER, ...FILES);
  recordOpenCodeEditSettled(run, key, undefined);
  endOpenCodeTurn(run);
  recordOpenCodeTurnImage(run, log);
  await run.turnImage;
  return {
    root,
    state,
    run,
    client,
    log,
    write,
    port: createOpenCodeRevertRunPort({
      readyRun: () => run,
      abortTask: () => Promise.resolve(true),
      activityLog: log,
      openRecords: createOpenRevertRecords(state, log, noRoot),
    }),
    restarted: () => createOpenRevertRecords(state, log, () => root),
    read: () => FILES.map((file) => readFileSync(join(root, file), "utf8")),
  };
}

/** A side that knows no folder of a run: it may note a write, never finish one. */
const noRoot = (): undefined => undefined;

/** Keiko dies inside the runtime's write: some files are back, and no answer ever comes. */
async function crash(
  made: Project,
  action: "undo" | "restore",
  written: readonly string[],
  include?: readonly string[],
): Promise<void> {
  const request = action === "undo" ? made.client.stageRevert : made.client.clearRevert;
  request.mockImplementation(() => {
    made.write(action === "undo" ? BEFORE : AFTER, ...written);
    return never();
  });
  const calls = request.mock.calls.length;
  void made.port.revertTurn(RUN_ID, action, undefined, include);
  await vi.waitFor(() => {
    expect(request.mock.calls).toHaveLength(calls + 1);
  });
}

const recordFile = (state: string): string =>
  join(state, "coding-runtime", "open-reverts", `${RUN_ID}.json`);

const recordsOf = (state: string): readonly string[] => {
  const directory = join(state, "coding-runtime", "open-reverts");
  return existsSync(directory) ? readdirSync(directory) : [];
};

/** The crashed process held the gate; a new process starts with a free one. */
async function withFreshGate<Result>(
  use: (records: OpenRevertRecords) => Promise<Result>,
  made: Pick<Project, "state" | "root">,
): Promise<{
  readonly result: Result;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
}> {
  vi.resetModules();
  const fresh = await import("./interruptedRevert.js");
  const log = createBufferedServerLogSink();
  return {
    result: await use(fresh.createOpenRevertRecords(made.state, log, () => made.root)),
    log,
  };
}

describe("an undo Keiko's end cut off", () => {
  it("holds the same checkout until the person dismisses the interrupted write", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const records = made.restarted();
    await expect(records.blocksStart(() => false)).resolves.toBe(false);
    await expect(records.blocksStart((id) => id === RUN_ID)).resolves.toBe(true);
    expect(records.dismiss(RUN_ID).ok).toBe(true);
    await expect(records.blocksStart(() => true)).resolves.toBe(false);
  });

  it("names the files that are back and the outstanding ones, and finishes them", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);

    await expect(made.restarted().state(RUN_ID)).resolves.toEqual({
      action: "undo",
      written: { count: 1, paths: ["a.txt"] },
      outstanding: { count: 2, paths: ["b.txt", "c.txt"] },
      byHand: { count: 0, paths: [] },
      unclear: { count: 0, paths: [] },
    });

    const { result, log } = await withFreshGate(
      (records) => records.finish(RUN_ID, "undo", "corr-finish-0001"),
      made,
    );

    expect(result).toEqual({ ok: true, fileCount: 2, additions: 0, deletions: 0 });
    expect(made.read()).toEqual([BEFORE, BEFORE, BEFORE]);
    expect(recordsOf(made.state)).toEqual([]);
    await expect(made.restarted().state(RUN_ID)).resolves.toBeUndefined();
    const [line] = log.events;
    if (line === undefined) throw new Error("expected the finished line");
    expect(
      expectActivityLogProof(
        "coding-runtime.revert.interrupted.emitted-line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({ runId: RUN_ID, action: "undo", stage: "finished", fileCount: 2 });
    expect(JSON.stringify(log.events)).not.toContain("a.txt");
  });

  it("finishes a cut-off Restore towards the turn's content", async () => {
    const made = await project();
    await made.port.revertTurn(RUN_ID, "undo");
    await crash(made, "restore", ["c.txt"]);

    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({
      action: "restore",
      written: { paths: ["c.txt"] },
      outstanding: { paths: ["a.txt", "b.txt"] },
    });
    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "restore"), made);
    expect(result).toMatchObject({ ok: true, fileCount: 2 });
    expect(made.read()).toEqual([AFTER, AFTER, AFTER]);
  });

  it("never writes over a file that shows neither state, and goes on naming it", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    made.write("bef", "b.txt");

    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), made);

    expect(result).toMatchObject({ ok: true, fileCount: 1 });
    expect(made.read()).toEqual([BEFORE, "bef", BEFORE]);
    await expect(made.restarted().state(RUN_ID)).resolves.toEqual({
      action: "undo",
      written: { count: 2, paths: ["a.txt", "c.txt"] },
      outstanding: { count: 0, paths: [] },
      byHand: { count: 0, paths: [] },
      unclear: { count: 1, paths: ["b.txt"] },
    });
  });

  it("still tells what is left when no patch proves a way to finish", async () => {
    const made = await project(false);
    await crash(made, "undo", ["a.txt"]);

    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({
      written: { paths: ["a.txt"] },
      outstanding: { count: 0 },
      byHand: { paths: ["b.txt", "c.txt"] },
    });
    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), made);
    expect(result).toEqual({ ok: false, reason: "workspace-changed" });
    expect(made.read()).toEqual([BEFORE, AFTER, AFTER]);
  });

  it("goes on with the undo when the runtime cannot name the patches", async () => {
    const made = await project();
    made.client.sessionDiff
      .mockResolvedValueOnce(FILES.map((file) => diffOf(file)))
      .mockRejectedValueOnce(new Error("diff unavailable"));

    await expect(made.port.revertTurn(RUN_ID, "undo")).resolves.toMatchObject({ ok: true });

    const line = made.log.events.find(
      ({ op }) => op === "coding-runtime.revert.interrupted-failed",
    );
    if (line === undefined) throw new Error("expected the failure line");
    expect(
      expectActivityLogProof(
        "coding-runtime.revert.interrupted-failed.emitted-line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({ runId: RUN_ID, step: "plan" });
  });

  it("says that Git's staged paths stay as they are", async () => {
    const made = await project();
    createOpenRevertRecords(made.state, undefined, noRoot).open({
      runId: RUN_ID,
      workspaceRoot: made.root,
      action: "undo",
      files: [{ path: "a.txt", before: "absent" }],
      staged: true,
    });
    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({
      unclear: { paths: ["a.txt"] },
      staged: true,
    });
  });
});

describe("what Keiko leaves to the person", () => {
  /** One file, still as it was before the write, with the patch the runtime named for it. */
  async function leftOver(patch: string, before: string): Promise<unknown> {
    const made = await project();
    if (before === "absent") rmSync(join(made.root, "a.txt"));
    const diff = { file: "a.txt", status: "modified" as const, additions: 1, deletions: 1, patch };
    const proven = new Map([["a.txt", before]]);
    const plan = fileRevertPlans(made.root, [diff], proven, new Map([["a.txt", START]])).get(
      "a.txt",
    );
    return finishingPatch(plan, "undo", before);
  }

  const DELETED = "--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n";

  it("finishes a deletion only when the patch says the file was a regular one", async () => {
    await expect(leftOver(DELETED, "absent")).resolves.toBeUndefined();
    await expect(
      leftOver(`diff --git a/a.txt b/a.txt\ndeleted file mode 100644\n${DELETED}`, "absent"),
    ).resolves.toContain("+before");
  });

  it.each(["100755", "120000"])("never finishes a file of mode %s", async (mode) => {
    await expect(
      leftOver(`diff --git a/a.txt b/a.txt\ndeleted file mode ${mode}\n${DELETED}`, "absent"),
    ).resolves.toBeUndefined();
  });

  it("names a file whose start nobody saw instead of finishing it", async () => {
    const made = await project();
    made.run.agentImages?.turnStart.set("b.txt", "unverifiable");
    await crash(made, "undo", ["a.txt"], ["b.txt"]);
    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({
      outstanding: { paths: ["c.txt"] },
      byHand: { paths: ["b.txt"] },
    });
  });

  it("writes nothing when the patch would leave anything but the recorded content", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt", "b.txt"]);
    const path = recordFile(made.state);
    const other = `sha256:${"0".repeat(64)}`;
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(START, other));
    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), made);
    expect(result).toEqual({ ok: false, reason: "revert-failed" });
    expect(made.read()).toEqual([BEFORE, BEFORE, AFTER]);
  });

  it("only ever writes in the folder Keiko itself knows for the run", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const elsewhere = { state: made.state, root: folder("elsewhere") };
    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), elsewhere);
    expect(result).toEqual({ ok: false, reason: "workspace-changed" });
    expect(made.read()).toEqual([BEFORE, AFTER, AFTER]);
    await expect(
      createOpenRevertRecords(made.state, undefined, noRoot).state(RUN_ID),
    ).resolves.toMatchObject({
      outstanding: { count: 0 },
      byHand: { paths: ["b.txt", "c.txt"] },
    });
  });

  it("goes on naming staged Git paths when every file is written, until it is dismissed", async () => {
    const made = await project();
    createOpenRevertRecords(made.state, undefined, noRoot).open({
      runId: RUN_ID,
      workspaceRoot: made.root,
      action: "undo",
      files: [],
      staged: true,
    });
    const records = made.restarted();
    await expect(records.blocksStart(() => true)).resolves.toBe(false);
    await expect(records.state(RUN_ID)).resolves.toMatchObject({ staged: true });
    expect(records.dismiss(RUN_ID)).toMatchObject({ ok: true });
    expect(made.log.events.at(-1)).toMatchObject({ extra: { stage: "dismissed" } });
    await expect(records.state(RUN_ID)).resolves.toBeUndefined();
    expect(records.dismiss(RUN_ID)).toEqual({ ok: false, reason: "nothing-to-undo" });
  });
});

describe("the record of a write", () => {
  it("is on disk before the first file changes and gone once the write settled", async () => {
    const made = await project();
    const during: (readonly string[])[] = [];
    made.client.stageRevert.mockImplementation((_session, messageId) => {
      during.push(recordsOf(made.state), made.read());
      made.write(BEFORE, ...FILES);
      return Promise.resolve({ messageId, files: FILES.map((file) => diffOf(file)) });
    });

    await made.port.revertTurn(RUN_ID, "undo");
    expect(during).toEqual([[`${RUN_ID}.json`], [AFTER, AFTER, AFTER]]);
    expect(recordsOf(made.state)).toEqual([]);

    await made.port.revertTurn(RUN_ID, "restore");
    expect(made.read()).toEqual([AFTER, AFTER, AFTER]);
    expect(recordsOf(made.state)).toEqual([]);
  });

  it("is written before the last proof, so an edit made meanwhile is never overwritten", async () => {
    const made = await project();
    const open = vi.fn((): (() => boolean) => {
      made.write("a person's edit\n", "a.txt");
      return () => true;
    });
    const port = createOpenCodeRevertRunPort({
      readyRun: () => made.run,
      abortTask: () => Promise.resolve(true),
      activityLog: made.log,
      openRecords: { open },
    });
    await expect(port.revertTurn(RUN_ID, "undo")).resolves.toEqual({
      ok: false,
      reason: "workspace-changed",
    });
    expect(open).toHaveBeenCalledOnce();
    expect(made.client.stageRevert).not.toHaveBeenCalled();
    expect(made.read()).toEqual(["a person's edit\n", AFTER, AFTER]);
  });

  it("notes before a restore that Git's index still has to be put back", async () => {
    const made = await project();
    const open = vi.fn((): (() => boolean) => () => true);
    const port = createOpenCodeRevertRunPort({
      readyRun: () => made.run,
      abortTask: () => Promise.resolve(true),
      activityLog: made.log,
      openRecords: { open },
    });
    await port.revertTurn(RUN_ID, "undo");
    const staged = made.run.revert;
    if (staged === undefined) throw new Error("expected a staged undo");
    made.run.revert = {
      ...staged,
      indexMoves: {
        headSha: "none",
        entries: [{ path: "a.txt", from: "none", to: "none" }],
      },
    };
    await port.revertTurn(RUN_ID, "restore");
    expect(open).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "restore", staged: true }),
    );
  });

  it("admits a settled Windows marker and refuses an unreadable directory", async () => {
    const made = await project();
    const records = made.restarted();
    mkdirSync(dirname(recordFile(made.state)), { recursive: true });
    writeFileSync(recordFile(made.state), JSON.stringify({ version: 1, settled: true }));
    await expect(records.blocksStart(() => true)).resolves.toBe(false);
    writeFileSync(join(made.state, "coding-runtime", "open-reverts", "other.json"), "{");
    await expect(
      records.blocksStart(() => {
        throw new Error("ledger unreadable");
      }),
    ).resolves.toBe(true);
  });

  it("offers a manual check for an unavailable recorded folder while the bound folder is present", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const file = recordFile(made.state);
    const record: Readonly<Record<string, unknown>> = JSON.parse(
      readFileSync(file, "utf8"),
    ) as Readonly<Record<string, unknown>>;
    writeFileSync(file, JSON.stringify({ ...record, workspaceRoot: join(made.root, "gone") }));
    const records = made.restarted();
    await expect(records.blocksStart(() => true)).resolves.toBe(true);
    await expect(records.state(RUN_ID)).resolves.toBe("damaged");
    expect(records.dismiss(RUN_ID).ok).toBe(true);
    expect(made.read()).toEqual([BEFORE, AFTER, AFTER]);
  });

  it("holds the folder on a read failure and keeps the repair record", async () => {
    const made = await project();
    const records = made.restarted();
    mkdirSync(recordFile(made.state), { recursive: true });
    await expect(records.blocksStart(() => true)).resolves.toBe(true);
    await expect(records.state(RUN_ID)).resolves.toBe("damaged");
    expect(records.dismiss(RUN_ID).ok).toBe(false);
  });

  it("names a file it cannot read, says so once and keeps the intact record", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const records = made.restarted();
    const lines = made.log.events.length;
    heldOpen.add(join(made.root, "b.txt"));
    await expect(records.state(RUN_ID)).resolves.toMatchObject({
      outstanding: { paths: ["c.txt"] },
      unclear: { paths: ["b.txt"] },
    });
    expect(made.log.events.slice(lines)).toMatchObject([
      { op: "coding-runtime.revert.interrupted-failed", extra: { runId: RUN_ID, step: "read" } },
    ]);
    await expect(records.blocksStart(() => true)).resolves.toBe(true);
    expect(recordsOf(made.state)).toEqual([`${RUN_ID}.json`]);
    heldOpen.clear();
    await expect(records.state(RUN_ID)).resolves.toMatchObject({
      outstanding: { paths: ["b.txt", "c.txt"] },
      unclear: { count: 0 },
    });
  });

  it("reads a record again that was held open for a moment", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const file = recordFile(made.state);
    const content = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file);
    const lines = made.log.events.length;
    const state = made.restarted().state(RUN_ID);
    rmSync(file, { recursive: true });
    writeFileSync(file, content);
    await expect(state).resolves.toMatchObject({ outstanding: { count: 2 } });
    expect(made.log.events).toHaveLength(lines);
  });

  it("ends at a start what a crash after the last file left, so a later edit holds nothing", async () => {
    const made = await project();
    await crash(made, "undo", FILES);
    const { log } = await withFreshGate(async (records) => {
      await expect(records.blocksStart(() => true)).resolves.toBe(false);
      made.write("the next run's edit\n", "a.txt");
      await expect(records.blocksStart(() => true)).resolves.toBe(false);
    }, made);
    expect(recordsOf(made.state)).toEqual([]);
    expect(log.events).toMatchObject([{ extra: { stage: "complete" } }]);
  });

  it.each([
    [
      "another, unfinished write",
      (text: string): string =>
        text.replaceAll(/"before": (".*"),(\s*)"after": (".*")/gu, '"before": $3,$2"after": $1'),
    ],
    ["a damaged record", (): string => "{"],
  ])("holds a start that finds %s behind the gate", async (_case, next) => {
    const made = await project();
    await crash(made, "undo", FILES);
    const record = recordFile(made.state);
    const { result } = await withFreshGate((records) => {
      const start = records.blocksStart(() => true);
      writeFileSync(record, next(readFileSync(record, "utf8")));
      return start;
    }, made);
    expect(result).toBe(true);
    expect(recordsOf(made.state)).toHaveLength(1);
  });

  it("leaves the record of a running undo to its owner when another start looks", async () => {
    const made = await project();
    // The crashed write never answered, so it still holds the folder in this process.
    await crash(made, "undo", FILES);
    await expect(made.restarted().blocksStart(() => true)).resolves.toBe(false);
    expect(recordsOf(made.state)).toEqual([`${RUN_ID}.json`]);
  });

  it("tries again to end a settled record that could not be taken away", async () => {
    const made = await project();
    const close = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const port = createOpenCodeRevertRunPort({
      readyRun: () => made.run,
      abortTask: () => Promise.resolve(true),
      activityLog: made.log,
      openRecords: { open: () => close },
    });
    await port.revertTurn(RUN_ID, "undo");
    await settleUncertainRevertOnTurn(made.log, made.run, RUN_ID);
    await settleUncertainRevertOnTurn(made.log, made.run, RUN_ID);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("refuses the undo with every file untouched when it cannot be written", async () => {
    const made = await project();
    writeFileSync(join(made.state, "coding-runtime"), "a file where the folder belongs");

    await expect(made.port.revertTurn(RUN_ID, "undo")).resolves.toEqual({
      ok: false,
      reason: "revert-failed",
    });
    expect(made.client.stageRevert).not.toHaveBeenCalled();
    expect(made.read()).toEqual([AFTER, AFTER, AFTER]);
  });

  it("stays while the outcome is uncertain and goes when the files settle it", async () => {
    const made = await project();
    made.client.stageRevert.mockImplementation(() => {
      made.write(BEFORE, "a.txt");
      return Promise.reject(new Error("connection lost"));
    });

    await expect(made.port.revertTurn(RUN_ID, "undo")).resolves.toMatchObject({
      reason: "outcome-uncertain",
    });
    expect(recordsOf(made.state)).toHaveLength(1);
    await settleUncertainRevertOnTurn(made.log, made.run, RUN_ID);
    expect(recordsOf(made.state)).toHaveLength(1);

    made.write(AFTER, "a.txt");
    await settleUncertainRevertOnTurn(made.log, made.run, RUN_ID);
    expect(recordsOf(made.state)).toEqual([]);
  });

  it("ends by itself when the files show a whole write", async () => {
    const made = await project();
    await crash(made, "undo", FILES);

    await expect(made.restarted().state(RUN_ID)).resolves.toBeUndefined();
    expect(recordsOf(made.state)).toEqual([]);
    expect(made.log.events.at(-1)).toMatchObject({
      op: "coding-runtime.revert.interrupted",
      extra: { stage: "complete" },
    });
  });

  it("says nothing and keeps the record while the project folder is away", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const away = `${made.root}-away`;
    roots.push(away);
    renameSync(made.root, away);
    await expect(made.restarted().state(RUN_ID)).resolves.toBeUndefined();
    renameSync(away, made.root);
    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({
      outstanding: { count: 2 },
    });
  });
});

describe("finishing", () => {
  it("refuses another action, an unknown run and a name that is no run", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const records = made.restarted();
    const nothing = { ok: false, reason: "nothing-to-undo" };
    await expect(records.finish(RUN_ID, "restore")).resolves.toEqual(nothing);
    await expect(records.finish("run-1", "undo")).resolves.toEqual(nothing);
    await expect(records.finish("../escape", "undo")).resolves.toEqual(nothing);
    await expect(records.state("../escape")).resolves.toBeUndefined();
  });

  it("answers and says so when the folder of the records cannot be read", async () => {
    const log = createBufferedServerLogSink();
    const state = join(folder("blocked"), "state");
    writeFileSync(state, "a file where the folder belongs");
    await expect(
      createOpenRevertRecords(state, log, noRoot).finish(RUN_ID, "undo"),
    ).resolves.toEqual({ ok: false, reason: "nothing-to-undo" });
    expect(log.events).toMatchObject([{ extra: { runId: RUN_ID, step: "read" } }]);
  });

  it("waits for no other revert of the folder", async () => {
    const made = await project();
    const release = beginNativeRunRevert({ workspaceRoot: made.root });
    createOpenRevertRecords(made.state, undefined, noRoot).open({
      runId: RUN_ID,
      workspaceRoot: made.root,
      action: "undo",
      files: [],
      staged: false,
    });
    await expect(made.restarted().finish(RUN_ID, "undo")).resolves.toEqual({
      ok: false,
      reason: "workspace-changed",
    });
    release?.();
  });

  it("leaves a file alone while another run writes it", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    vi.resetModules();
    const fresh = await import("./interruptedRevert.js");
    const gate = await import("./nativeWriteGate.js");
    const peer = { workspaceRoot: made.root };
    expect(gate.reserveNativeToolWrite(peer, ["b.txt"], () => true)).toBe("admitted");
    const records = fresh.createOpenRevertRecords(made.state, made.log, () => made.root);
    await expect(records.finish(RUN_ID, "undo")).resolves.toEqual({
      ok: false,
      reason: "workspace-changed",
    });
    expect(made.read()).toEqual([BEFORE, AFTER, AFTER]);
    gate.releaseNativeToolWrites(peer);
  });

  it("keeps the record and the other files when a patch does not fit", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const path = recordFile(made.state);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("-the turn's edit", "-another line"));

    const { result, log } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), made);
    expect(result).toEqual({ ok: false, reason: "revert-failed" });
    expect(made.read()).toEqual([BEFORE, AFTER, AFTER]);
    expect(recordsOf(made.state)).toHaveLength(1);
    expect(log.events.at(-1)).toMatchObject({ extra: { step: "finish" } });
  });
});

describe("the look at a start", () => {
  it("names a known run's record and drops the one no run owns", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const records = made.restarted();
    records.reconcile(() => true);
    expect(made.log.events.at(-1)).toMatchObject({ extra: { stage: "found", fileCount: 3 } });
    expect(recordsOf(made.state)).toHaveLength(1);
    records.reconcile(() => false);
    expect(made.log.events.at(-1)).toMatchObject({ extra: { stage: "dropped" } });
    expect(recordsOf(made.state)).toEqual([]);
  });

  it("leaves no record, damaged or not, of a run that went with its project", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const records = made.restarted();
    const directory = join(made.state, "coding-runtime", "open-reverts");
    for (const runId of ["run-damaged", "run-told"])
      writeFileSync(join(directory, `${runId}.json`), "{");
    await records.state("run-told");
    expect(records.dismiss("run-told").ok).toBe(true);
    writeFileSync(join(directory, "run-unread.json.dismissed"), "{");
    records.prune(() => true);
    expect(readdirSync(directory).sort()).toEqual([
      `${RUN_ID}.json`,
      "run-damaged.json.corrupt",
      "run-told.json.corrupt.dismissed",
      "run-unread.json.dismissed",
    ]);
    expect(made.log.events.some(({ extra }) => extra?.stage === "found")).toBe(false);
    records.prune(() => false);
    expect(readdirSync(directory)).toEqual([]);
    expect(made.log.events.at(-1)).toMatchObject({ extra: { stage: "dropped" } });
  });

  it("keeps a record whose run cannot be looked up, and clears what never became one", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const staging = join(made.state, "coding-runtime", "open-reverts", ".open-revert.1.a.b.tmp");
    writeFileSync(staging, "half");
    made.restarted().reconcile(() => {
      throw new Error("row corrupt");
    });
    expect(recordsOf(made.state)).toEqual([`${RUN_ID}.json`]);
    expect(made.log.events.at(-1)).toMatchObject({ extra: { stage: "found" } });
  });

  it("finds nothing in a new state folder", () => {
    const log = createBufferedServerLogSink();
    createOpenRevertRecords(join(folder("new"), "state"), log, noRoot).reconcile(() => true);
    expect(log.events).toEqual([]);
  });

  it.each([
    ["no JSON", "{"],
    ["another shape", "null"],
    ["another version", JSON.stringify({ version: 2 })],
    [
      "a fingerprint of another kind",
      JSON.stringify({
        version: 1,
        runId: RUN_ID,
        workspaceRoot: "/",
        action: "undo",
        staged: false,
        files: [{ path: "a.txt", before: "x" }],
      }),
    ],
  ])("reports a record it cannot read: %s", async (_name, content) => {
    const state = folder("state");
    const directory = join(state, "coding-runtime", "open-reverts");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${RUN_ID}.json`), content);
    const log = createBufferedServerLogSink();
    await expect(createOpenRevertRecords(state, log, noRoot).state(RUN_ID)).resolves.toBe(
      "damaged",
    );
    expect(log.events.at(-1)).toMatchObject({ extra: { step: "read" } });
    // Kept aside and reported once, not at every look.
    await createOpenRevertRecords(state, log, noRoot).state(RUN_ID);
    expect(log.events).toHaveLength(1);
    expect(readdirSync(directory)).toEqual([`${RUN_ID}.json.corrupt`]);
    const records = createOpenRevertRecords(state, log, noRoot);
    await expect(records.state(RUN_ID)).resolves.toBe("damaged");
    await expect(records.blocksStart(() => true)).resolves.toBe(true);
    expect(records.dismiss(RUN_ID).ok).toBe(true);
    expect(log.events.at(-1)).toMatchObject({
      extra: { runId: RUN_ID, stage: "damage-acknowledged" },
    });
    await expect(records.blocksStart(() => true)).resolves.toBe(false);
    await expect(records.state(RUN_ID)).resolves.toBeUndefined();
    expect(records.dismiss(RUN_ID).ok).toBe(false);
  });
});
