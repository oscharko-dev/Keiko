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
import { join } from "node:path";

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
import type { OpenCodeV2FileDiff } from "./opencodeV2HttpClient.js";

const RUN_ID = "run-340282366920938463463374607431768211455";
const FILES = ["a.txt", "b.txt", "c.txt"] as const;
const BEFORE = "before\n";
const AFTER = "the turn's edit\n";

const roots: string[] = [];

afterEach(() => {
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
      openRecords: createOpenRevertRecords(state, log),
    }),
    restarted: () => createOpenRevertRecords(state, log),
    read: () => FILES.map((file) => readFileSync(join(root, file), "utf8")),
  };
}

/** Keiko dies inside the runtime's write: some files are back, and no answer ever comes. */
async function crash(
  made: Project,
  action: "undo" | "restore",
  written: readonly string[],
): Promise<void> {
  const request = action === "undo" ? made.client.stageRevert : made.client.clearRevert;
  request.mockImplementation(() => {
    made.write(action === "undo" ? BEFORE : AFTER, ...written);
    return never();
  });
  const calls = request.mock.calls.length;
  void made.port.revertTurn(RUN_ID, action);
  await vi.waitFor(() => {
    expect(request.mock.calls.length).toBe(calls + 1);
  });
}

const recordsOf = (state: string): readonly string[] => {
  const directory = join(state, "coding-runtime", "open-reverts");
  return existsSync(directory) ? readdirSync(directory) : [];
};

/** The crashed process held the gate; a new process starts with a free one. */
async function withFreshGate<Result>(
  use: (records: OpenRevertRecords) => Promise<Result>,
  state: string,
): Promise<{
  readonly result: Result;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
}> {
  vi.resetModules();
  const fresh = await import("./interruptedRevert.js");
  const log = createBufferedServerLogSink();
  return { result: await use(fresh.createOpenRevertRecords(state, log)), log };
}

describe("an undo Keiko's end cut off", () => {
  it("names the files that are back and the outstanding ones, and finishes them", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);

    await expect(made.restarted().state(RUN_ID)).resolves.toEqual({
      action: "undo",
      written: { count: 1, paths: ["a.txt"] },
      outstanding: { count: 2, paths: ["b.txt", "c.txt"] },
      unclear: { count: 0, paths: [] },
      canFinish: true,
    });

    const { result, log } = await withFreshGate(
      (records) => records.finish(RUN_ID, "undo", "corr-finish-0001"),
      made.state,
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
      canFinish: true,
    });
    const { result } = await withFreshGate(
      (records) => records.finish(RUN_ID, "restore"),
      made.state,
    );
    expect(result).toMatchObject({ ok: true, fileCount: 2 });
    expect(made.read()).toEqual([AFTER, AFTER, AFTER]);
  });

  it("never writes over a file that shows neither state, and goes on naming it", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    made.write("bef", "b.txt");

    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), made.state);

    expect(result).toMatchObject({ ok: true, fileCount: 1 });
    expect(made.read()).toEqual([BEFORE, "bef", BEFORE]);
    await expect(made.restarted().state(RUN_ID)).resolves.toEqual({
      action: "undo",
      written: { count: 2, paths: ["a.txt", "c.txt"] },
      outstanding: { count: 0, paths: [] },
      unclear: { count: 1, paths: ["b.txt"] },
      canFinish: false,
    });
  });

  it("still tells what is left when no patch proves a way to finish", async () => {
    const made = await project(false);
    await crash(made, "undo", ["a.txt"]);

    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({
      written: { paths: ["a.txt"] },
      outstanding: { paths: ["b.txt", "c.txt"] },
      canFinish: false,
    });
    const { result } = await withFreshGate((records) => records.finish(RUN_ID, "undo"), made.state);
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
    createOpenRevertRecords(made.state).open({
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
    await expect(made.restarted().state(RUN_ID)).resolves.toMatchObject({ canFinish: true });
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

  it("waits for no other revert of the folder", async () => {
    const made = await project();
    const release = beginNativeRunRevert({ workspaceRoot: made.root });
    createOpenRevertRecords(made.state).open({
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

  it("keeps the record and the other files when a patch does not fit", async () => {
    const made = await project();
    await crash(made, "undo", ["a.txt"]);
    const path = join(made.state, "coding-runtime", "open-reverts", `${RUN_ID}.json`);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("-the turn's edit", "-another line"));

    const { result, log } = await withFreshGate(
      (records) => records.finish(RUN_ID, "undo"),
      made.state,
    );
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

  it("finds nothing in a new state folder", () => {
    const log = createBufferedServerLogSink();
    createOpenRevertRecords(join(folder("new"), "state"), log).reconcile(() => true);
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
    await expect(createOpenRevertRecords(state, log).state(RUN_ID)).resolves.toBeUndefined();
    expect(log.events.at(-1)).toMatchObject({ extra: { step: "read" } });
  });
});
