import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  existsSync,
  fstatSync,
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
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";

import { OPENCODE_PERSISTENCE_SCHEMAS } from "./opencodePersistenceContract.js";
import {
  controlRetainedSchedule,
  hasActiveRetainedSchedule,
  listLiveSchedules,
  listRetainedSchedules,
  retainedScheduleCount,
} from "./opencodeRetainedSchedules.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import {
  RETAINED_SCHEDULE_ACTION_MAX_CHARS,
  RETAINED_SCHEDULE_MAX,
  RETAINED_SCHEDULE_NAME_MAX_CHARS,
} from "./opencodeAutomationRows.js";
import {
  createRetainedSessionStore,
  retainedSessionKey,
  type RetainedSessionStore,
  type RetainedWakePredecessor,
} from "./opencodeSessionRetention.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

/**
 * #4271, #4546 (ADR-0137 D10): the scheduled wakes a retained session carries, as rows of the
 * producer's `automation` table — what retention admits, the consent ledger it records, and the
 * pause/resume/delete edits made through the store.
 */

const SESSION_ID = "ses_retained_1";
const WORKSPACE = "/work/space";
const VERSION = OPENCODE_PINNED_VERSION;
const NOW = 1_800_000_000_000;
const WORKSPACE_KEY = createHash("sha256").update("workspace").digest("hex");
const TASK = "task-1";
const directorySyncAvailable = process.platform !== "win32";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface ScheduleRow {
  readonly id: string;
  readonly session_id?: string | null;
  readonly status?: string;
  readonly name?: string | null;
  readonly trigger?: string;
  readonly action?: string;
  readonly next_due_at?: number | null;
  readonly retry_at?: number | null;
  readonly run_count?: number;
  readonly failures?: number;
  readonly expires_at?: number | null;
  readonly state?: string | null;
  readonly event_position?: string | null;
  readonly last_output?: string | null;
}

const PROMPT = "SECRET-SCHEDULED-PROMPT";

/** The action the runtime stores for a prompt automation: into the creating session. */
function promptAction(prompt: string = PROMPT, session: string = SESSION_ID): string {
  return JSON.stringify({ type: "prompt", prompt, to: { session } });
}

function schedule(id: string, overrides: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    id,
    session_id: SESSION_ID,
    status: "active",
    name: "Check the build",
    trigger: JSON.stringify({ type: "every", every: "30 minutes" }),
    action: promptAction(),
    next_due_at: NOW + 60_000,
    retry_at: null,
    run_count: 0,
    failures: 0,
    expires_at: null,
    state: null,
    event_position: null,
    last_output: null,
    ...overrides,
  };
}

function writeDatabase(
  path: string,
  rows: readonly ScheduleRow[],
  kv: readonly string[] = [],
): void {
  const database = new DatabaseSync(path);
  try {
    for (const [table, columns] of Object.entries(OPENCODE_PERSISTENCE_SCHEMAS[VERSION] ?? {})) {
      database.exec(`CREATE TABLE "${table}" (${columns.map((name) => `"${name}"`).join(", ")})`);
    }
    database
      .prepare("INSERT INTO session_v2 (id, directory, version, doorbell) VALUES (?, ?, ?, 0)")
      .run(SESSION_ID, WORKSPACE, VERSION);
    database
      .prepare("INSERT INTO session_message (id, session_id, data) VALUES (?, ?, ?)")
      .run("msg_1", SESSION_ID, "SECRET-CONVERSATION");
    for (const [index, row] of rows.entries()) insertSchedule(database, row, index);
    for (const key of kv) {
      database
        .prepare("INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, 1, 1)")
        .run(key, JSON.stringify({ owner: "keiko.schedule-hold", until: 1 }));
    }
  } finally {
    database.close();
  }
}

function insertSchedule(database: DatabaseSync, row: ScheduleRow, index: number): void {
  database
    .prepare(
      `INSERT INTO automation (id, session_id, status, name, trigger, action, next_due_at,
         retry_at, run_count, failures, expires_at, state, event_position, last_output,
         time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      ...[row.session_id, row.status, row.name, row.trigger, row.action].map((value) =>
        orNull(value),
      ),
      ...[row.next_due_at, row.retry_at].map((value) => orNull(value)),
      row.run_count ?? 0,
      row.failures ?? 0,
      ...[row.expires_at, row.state, row.event_position, row.last_output].map((value) =>
        orNull(value),
      ),
      index,
      index,
    );
}

function orNull(value: string | number | null | undefined): string | number | null {
  return value ?? null;
}

interface Fixture {
  readonly root: string;
  readonly store: RetainedSessionStore;
  readonly clock: { value: number };
  source(rows: readonly ScheduleRow[], kv?: readonly string[]): string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "keiko-retained-schedules-"));
  roots.push(root);
  mkdirSync(join(root, "run"), { recursive: true });
  const clock = { value: NOW };
  let sources = 0;
  return {
    root,
    clock,
    store: createRetainedSessionStore({
      root: join(root, "retained"),
      now: (): number => clock.value,
    }),
    source(rows, kv = []): string {
      sources += 1;
      const path = join(root, "run", `opencode-${String(sources)}.db`);
      writeDatabase(path, rows, kv);
      return path;
    },
  };
}

function retain(
  f: Fixture,
  sourceDatabase: string,
  scheduleConsentMode?: CodingWorkbenchMode,
  wakePredecessor?: RetainedWakePredecessor,
  taskId = TASK,
): ReturnType<RetainedSessionStore["retain"]> {
  return f.store.retain({
    binding: {
      taskId,
      workspaceKey: WORKSPACE_KEY,
      runtimeVersion: VERSION,
      maxInputTokens: 24_000,
    },
    sessionId: SESSION_ID,
    directory: WORKSPACE,
    sourceDatabase,
    ...(scheduleConsentMode === undefined ? {} : { scheduleConsentMode }),
    ...(wakePredecessor === undefined ? {} : { wakePredecessor }),
  });
}

function wakeCopy(
  f: Fixture,
  destination = "wake-copy.db",
  taskId = TASK,
): {
  readonly path: string;
  readonly fence: () => RetainedWakePredecessor;
} {
  const path = join(f.root, destination);
  const checkout = f.store.checkout({
    binding: {
      taskId,
      workspaceKey: WORKSPACE_KEY,
      runtimeVersion: VERSION,
      maxInputTokens: 24_000,
    },
    directory: WORKSPACE,
    destinationDatabase: path,
    purpose: "schedule-wake",
  });
  if (!checkout.ok || checkout.fenceWakePredecessor === undefined)
    throw new Error("scheduled checkout did not supply the predecessor guard");
  return { path, fence: checkout.fenceWakePredecessor };
}

function manifest(f: Fixture): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(f.root, "retained", retainedSessionKey(TASK), "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
}

function retainedRows(f: Fixture, sql: string): readonly Record<string, unknown>[] {
  const database = new DatabaseSync(
    join(f.root, "retained", retainedSessionKey(TASK), "opencode.db"),
    {
      readOnly: true,
    },
  );
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
}

it("keeps a task on its branch until active retained schedules are paused", () => {
  const f = fixture();
  expect(hasActiveRetainedSchedule(f.store, TASK)).toBe(false);
  expect(retain(f, f.source([schedule("aut_wake")]))).toMatchObject({ ok: true });
  expect(hasActiveRetainedSchedule(f.store, TASK)).toBe(true);
  expect(controlRetainedSchedule(f.store, TASK, "aut_wake", "pause", NOW, VERSION)).toEqual({
    ok: true,
    status: "paused",
  });
  expect(hasActiveRetainedSchedule(f.store, TASK)).toBe(false);
  expect(controlRetainedSchedule(f.store, TASK, "aut_wake", "resume", NOW, VERSION)).toEqual({
    ok: true,
    status: "active",
  });
  expect(hasActiveRetainedSchedule(f.store, TASK)).toBe(true);
  const database = join(f.root, "retained", retainedSessionKey(TASK), "opencode.db");
  writeFileSync(database, "unverified");
  expect(() => hasActiveRetainedSchedule(f.store, TASK)).toThrow(/verified/u);
});

describe("fencing a scheduled wake's exact predecessor", () => {
  function hiddenPredecessor(root: string): string {
    const name = readdirSync(root).find(
      (dir) => dir.startsWith(".wake-fenced-") || dir.startsWith(".replaced-"),
    );
    if (name === undefined) throw new Error("a wake did not move its predecessor aside");
    return join(root, name);
  }

  it("keeps a predecessor ineligible after the directory move is rolled back", () => {
    const f = fixture();
    const root = join(f.root, "retained");
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    const copy = wakeCopy(f);

    copy.fence();
    // Model a crash that leaves the synced manifest and loses the directory rename.
    renameSync(hiddenPredecessor(root), join(root, retainedSessionKey(TASK)));
    // A prior checkout's stale guard must not compensate a marker written by another handoff.
    expect(copy.fence).toThrow("retained-wake-manifest-changed");

    const reopened = createRetainedSessionStore({ root, now: () => NOW });
    expect(reopened.listTaskIds()).toEqual([]);
    expect(listRetainedSchedules(reopened, TASK, VERSION)).toBeUndefined();
    expect(reopened.editEntry(TASK, () => undefined)).toEqual({
      ok: false,
      reason: "integrity-failed",
    });
    expect(() => wakeCopy({ ...f, store: reopened }, "after-rollback.db")).toThrow(
      "scheduled checkout did not supply the predecessor guard",
    );
    reopened.remove(TASK, { preserveFencedWake: true });
    expect(reopened.prune().entryCount).toBe(1);
    expect(existsSync(join(root, retainedSessionKey(TASK), "opencode.db"))).toBe(true);
  });

  it("restores the original when the marker cannot be synced before moving the directory", () => {
    const f = fixture();
    const root = join(f.root, "retained");
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    const original = manifest(f);
    const copy = wakeCopy(f);
    const sync = vi
      .spyOn(fs, "fsyncSync")
      .mockClear()
      .mockImplementationOnce(() => {
        expect(listRetainedSchedules(f.store, TASK, VERSION)).toBeUndefined();
        throw new Error("test manifest sync failure");
      });
    try {
      expect(copy.fence).toThrow("test manifest sync failure");
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      sync.mockRestore();
    }
    expect(readdirSync(root)).toEqual([retainedSessionKey(TASK)]);
    expect(manifest(f)).toEqual(original);
  });

  it("prunes only the fenced copy with a verified successor, including on repeated pruning", () => {
    const f = fixture();
    const root = join(f.root, "retained");
    const unrelated = "task-unrelated";
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    const copy = wakeCopy(f);
    const predecessor = copy.fence();
    const hidden = hiddenPredecessor(root);

    const otherSource = f.source([schedule("aut_other")]);
    expect(retain(f, otherSource, "governed-assist", undefined, unrelated)).toMatchObject({
      ok: true,
    });
    wakeCopy(f, "unrelated-wake.db", unrelated).fence();
    const otherName = readdirSync(root).find((name) =>
      name.endsWith(retainedSessionKey(unrelated)),
    );
    if (otherName === undefined) throw new Error("Missing unrelated fenced predecessor");

    expect(retain(f, copy.path, "autonomous-delivery", predecessor)).toMatchObject({ ok: true });
    const entryCount = directorySyncAvailable ? 2 : 3;
    expect(f.store.prune().entryCount).toBe(entryCount);
    expect(f.store.prune().entryCount).toBe(entryCount);
    expect(existsSync(hidden)).toBe(!directorySyncAvailable);
    expect(existsSync(join(root, otherName, "opencode.db"))).toBe(true);
    expect(f.store.listTaskIds()).toEqual([TASK]);
  });

  it.skipIf(process.platform === "win32").each([
    [1, "database"],
    [2, "manifest"],
    [3, "canonical directory"],
    [4, "retention root"],
  ] as const)(
    "keeps the original when fsync %s fails at the successor's %s",
    async (callToFail, _location) => {
      const f = fixture();
      const root = join(f.root, "retained");
      expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding").ok).toBe(true);
      const wake = wakeCopy(f);
      const predecessor = wake.fence();
      const fence = hiddenPredecessor(root);
      const original = readFileSync(join(fence, "opencode.db"));
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      let calls = 0;
      const sync = vi.spyOn(fs, "fsyncSync").mockImplementation((fd): void => {
        calls += 1;
        if (calls === callToFail)
          throw Object.assign(new Error("test fsync failure"), { code: "EIO" });
        actual.fsyncSync(fd);
      });
      try {
        expect(retain(f, wake.path, "governed-assist", predecessor)).toMatchObject({
          ok: true,
          entryCount: 2,
          blockedCount: 1,
        });
        expect(calls).toBe(callToFail);
        expect(readFileSync(join(fence, "opencode.db"))).toEqual(original);
        expect(f.store.listTaskIds()).toEqual([TASK]);
      } finally {
        sync.mockRestore();
      }

      const restarted = createRetainedSessionStore({ root, now: () => NOW });
      expect(restarted.prune().entryCount).toBe(1);
      expect(existsSync(fence)).toBe(false);
    },
  );

  it.skipIf(!directorySyncAvailable)(
    "publishes a different task while the older successor cannot be synced",
    () => {
      const f = fixture();
      const root = join(f.root, "retained");
      expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding").ok).toBe(true);
      const wake = wakeCopy(f);
      const predecessor = wake.fence();
      const fence = hiddenPredecessor(root);
      const original = readFileSync(join(fence, "opencode.db"));
      const other = "task-unrelated";
      const fresh = f.source([schedule("aut_new")]);
      const sync = vi.spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw Object.assign(new Error("test durability failure"), { code: "EIO" });
      });
      try {
        expect(retain(f, wake.path, "governed-assist", predecessor)).toMatchObject({
          ok: true,
          entryCount: 2,
          blockedCount: 1,
        });
        expect(retain(f, fresh, "governed-assist", undefined, other)).toMatchObject({
          ok: true,
          entryCount: 3,
          blockedCount: 1,
        });
        expect(readFileSync(join(fence, "opencode.db"))).toEqual(original);
        expect([...f.store.listTaskIds()].sort()).toEqual([TASK, other].sort());
        expect(listRetainedSchedules(f.store, other, VERSION)?.schedules).toMatchObject([
          { id: "aut_new", consentMode: "governed-assist" },
        ]);
      } finally {
        sync.mockRestore();
      }

      const restarted = createRetainedSessionStore({ root, now: () => NOW });
      expect(restarted.prune()).toMatchObject({ entryCount: 2, blocked: 0 });
      expect(existsSync(fence)).toBe(false);
    },
  );

  it("leaves a fence to the normal limits when directory durability is unavailable", async () => {
    const f = fixture();
    const root = join(f.root, "retained");
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding").ok).toBe(true);
    const wake = wakeCopy(f);
    const predecessor = wake.fence();
    const fence = hiddenPredecessor(root);
    f.clock.value += 1;

    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const sync = vi.spyOn(fs, "fsyncSync").mockImplementation((fd): void => {
      if (fstatSync(fd).isDirectory())
        throw Object.assign(new Error("test unsupported directory sync"), { code: "EINVAL" });
      actual.fsyncSync(fd);
    });
    try {
      expect(retain(f, wake.path, "governed-assist", predecessor)).toMatchObject({
        ok: true,
        entryCount: 2,
      });
      expect(existsSync(fence)).toBe(true);
    } finally {
      sync.mockRestore();
    }

    const expired = createRetainedSessionStore({
      root,
      now: () => NOW + 2,
      limits: { maxAgeMs: 1 },
    });
    expect(expired.prune()).toMatchObject({ expired: 1, entryCount: 1 });
    expect(existsSync(fence)).toBe(false);
    expect(expired.listTaskIds()).toEqual([TASK]);
  });

  it.skipIf(!directorySyncAvailable)(
    "keeps proof through an ordinary successor edit and prunes the exact fence after restart",
    async () => {
      const f = fixture();
      const root = join(f.root, "retained");
      expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding").ok).toBe(true);
      const wake = wakeCopy(f);
      const predecessor = wake.fence();
      const fence = hiddenPredecessor(root);
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      const remove = vi.spyOn(fs, "rmSync").mockImplementation((path, options): void => {
        if (path === fence) throw new Error("test interruption after publication");
        actual.rmSync(path, options);
      });
      try {
        expect(() => retain(f, wake.path, "governed-assist", predecessor)).toThrow(
          "test interruption after publication",
        );
        expect(
          f.store.editEntry(TASK, (database) =>
            database.prepare("UPDATE automation SET status = 'paused'").run(),
          ),
        ).toMatchObject({ ok: true });
        expect(existsSync(fence)).toBe(true);
      } finally {
        remove.mockRestore();
      }

      const restarted = createRetainedSessionStore({ root, now: () => NOW });
      expect(restarted.prune().entryCount).toBe(1);
      expect(existsSync(fence)).toBe(false);
      expect(listRetainedSchedules(restarted, TASK, VERSION)?.schedules).toMatchObject([
        { id: "aut_a", status: "paused" },
      ]);
    },
  );

  it("makes an interrupted handoff ineligible after reopening and pruning", () => {
    const f = fixture();
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    const copy = wakeCopy(f);

    copy.fence();

    const reopened = createRetainedSessionStore({ root: join(f.root, "retained"), now: () => NOW });
    expect(reopened.listTaskIds()).toEqual([]);
    expect(listRetainedSchedules(reopened, TASK, VERSION)).toBeUndefined();
    expect(reopened.editEntry(TASK, () => undefined)).toEqual({
      ok: false,
      reason: "no-retained-state",
    });
    expect(() => wakeCopy({ ...f, store: reopened }, "after-interruption.db")).toThrow(
      "scheduled checkout did not supply the predecessor guard",
    );
    expect(reopened.prune().entryCount).toBe(1);
    const hidden = hiddenPredecessor(join(f.root, "retained"));
    expect(existsSync(join(hidden, "opencode.db"))).toBe(true);
    expect(listRetainedSchedules(reopened, TASK, VERSION)).toBeUndefined();
  });

  it.each(["aside", "canonical", "legacy aside"] as const)(
    "keeps an older %s fence when a fresh session publishes and wakes",
    (layout) => {
      const f = fixture();
      const root = join(f.root, "retained");
      const key = retainedSessionKey(TASK);
      expect(retain(f, f.source([schedule("aut_old")]), "supervised-coding").ok).toBe(true);
      wakeCopy(f).fence();
      const original = hiddenPredecessor(root);
      const database = readFileSync(join(original, "opencode.db"));
      if (layout === "canonical") renameSync(original, join(root, key));
      const legacy = join(root, `.wake-fenced-${key}`);
      if (layout === "legacy aside" && original !== legacy) renameSync(original, legacy);

      const reopened = { ...f, store: createRetainedSessionStore({ root, now: () => NOW }) };
      expect(listRetainedSchedules(reopened.store, TASK, VERSION)).toBeUndefined();
      expect(retain(reopened, f.source([schedule("aut_next")]), "governed-assist").ok).toBe(true);
      const retainedFence = hiddenPredecessor(root);
      expect(readFileSync(join(retainedFence, "opencode.db"))).toEqual(database);
      expect(listRetainedSchedules(reopened.store, TASK, VERSION)?.schedules).toMatchObject([
        { id: "aut_next", consentMode: "governed-assist" },
      ]);

      const next = wakeCopy(reopened, "fresh-wake.db");
      const predecessor = next.fence();
      expect(reopened.store.prune().entryCount).toBe(2);
      expect(retain(reopened, next.path, "governed-assist", predecessor).ok).toBe(true);
      const restarted = createRetainedSessionStore({ root, now: () => NOW });
      expect(restarted.prune().entryCount).toBe(directorySyncAvailable ? 2 : 3);
      expect(readFileSync(join(retainedFence, "opencode.db"))).toEqual(database);
      expect(listRetainedSchedules(restarted, TASK, VERSION)?.schedules).toMatchObject([
        { id: "aut_next", consentMode: "governed-assist" },
      ]);
      restarted.remove(TASK);
      expect(readdirSync(root)).toEqual([]);
    },
  );

  it.each(["explicitly", "during orphan pruning"] as const)(
    "removes a fenced predecessor when its task is removed %s",
    (method) => {
      const f = fixture();
      expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
        ok: true,
      });
      wakeCopy(f).fence();

      if (method === "explicitly") {
        f.store.remove(TASK);
      } else {
        expect(f.store.prune((taskId) => taskId !== TASK)).toMatchObject({
          entryCount: 0,
          orphaned: 1,
        });
      }
      expect(readdirSync(join(f.root, "retained"))).toEqual([]);
    },
  );

  it("explicitly removes every exact fence of the task and leaves other directories alone", () => {
    const f = fixture();
    const root = join(f.root, "retained");
    const unrelated = "different-task";
    expect(retain(f, f.source([schedule("aut_old")]), "governed-assist").ok).toBe(true);
    wakeCopy(f, "old-wake.db").fence();
    expect(retain(f, f.source([schedule("aut_next")]), "governed-assist").ok).toBe(true);
    wakeCopy(f, "new-wake.db").fence();
    expect(
      retain(f, f.source([schedule("aut_elsewhere")]), "governed-assist", undefined, unrelated).ok,
    ).toBe(true);
    wakeCopy(f, "unrelated-wake.db", unrelated).fence();
    expect(f.store.prune().entryCount).toBe(3);

    const other = readdirSync(root).find((name) => name.endsWith(retainedSessionKey(unrelated)));
    const unrecognized = `.wake-fenced-unrecognized-${retainedSessionKey(TASK)}`;
    mkdirSync(join(root, unrecognized));
    f.store.remove(TASK);

    expect(readdirSync(root).sort()).toEqual([other, unrecognized].sort());
  });

  it("keeps a canonical fence attributable if publishing a successor fails", async () => {
    const f = fixture();
    const root = join(f.root, "retained");
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    wakeCopy(f).fence();
    const key = retainedSessionKey(TASK);
    const canonical = join(root, key);
    renameSync(hiddenPredecessor(root), canonical);
    const source = f.source([schedule("aut_next")]);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const swap = vi.spyOn(fs, "renameSync").mockImplementation((from, to): void => {
      if (String(from).startsWith(join(root, ".staging-")) && to === canonical) {
        throw new Error("test successor publish failure");
      }
      actual.renameSync(from, to);
    });
    try {
      expect(() => retain(f, source, "governed-assist")).toThrow("test successor publish failure");
    } finally {
      swap.mockRestore();
    }

    expect(f.store.prune().entryCount).toBe(1);
    expect(existsSync(join(hiddenPredecessor(root), "opencode.db"))).toBe(true);
    expect(listRetainedSchedules(f.store, TASK, VERSION)).toBeUndefined();
  });

  it("restores the original manifest and its schedule after a definitive refusal", () => {
    const f = fixture();
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    const original = manifest(f);
    const predecessor = wakeCopy(f).fence();

    predecessor.restore();

    expect(manifest(f)).toEqual(original);
    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toMatchObject([
      { id: "aut_a", status: "active", runCount: 0, consentMode: "supervised-coding" },
    ]);
  });

  it("revokes the receipt after definitive refusal even when the same original is fenced again", () => {
    const f = fixture();
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding").ok).toBe(true);
    const first = wakeCopy(f, "first-wake.db");
    const refused = first.fence();
    refused.restore();
    const next = wakeCopy(f, "next-wake.db");
    const released = next.fence();

    expect(retain(f, first.path, "governed-assist", refused)).toEqual({
      ok: false,
      reason: "session-mismatch",
    });
    expect(f.store.prune().entryCount).toBe(1);
    expect(f.store.listTaskIds()).toEqual([]);
    expect(retain(f, next.path, "governed-assist", released).ok).toBe(true);
    expect(f.store.listTaskIds()).toEqual([TASK]);
  });

  it("refuses to take or restore a predecessor across a newer entry", () => {
    const f = fixture();
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });
    const stale = wakeCopy(f).fence;
    const copy = wakeCopy(f, "second-copy.db");
    const pending = copy.fence();
    expect(retain(f, f.source([schedule("aut_b")]), "governed-assist")).toMatchObject({ ok: true });

    expect(stale).toThrow("retained-wake-predecessor-changed");
    expect(pending.restore).toThrow("retained-wake-entry-occupied");
    expect(() => retain(f, copy.path, "autonomous-delivery", pending)).toThrow(
      "retained-wake-entry-occupied",
    );
    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toMatchObject([
      { id: "aut_b", consentMode: "governed-assist" },
    ]);
  });

  it("carries prior schedule consent into the audited successor", () => {
    const f = fixture();
    const source = f.source([schedule("aut_a"), schedule("aut_missing")]);
    expect(retain(f, source, "supervised-coding")).toMatchObject({ ok: true });
    writeFileSync(
      join(f.root, "retained", retainedSessionKey(TASK), "manifest.json"),
      JSON.stringify({ ...manifest(f), scheduleModes: { aut_a: "supervised-coding" } }),
    );
    const { path, fence } = wakeCopy(f);
    const wakePredecessor = fence();
    const database = new DatabaseSync(path);
    try {
      expect(
        database.prepare("UPDATE automation SET run_count = 1 WHERE id = 'aut_a'").run().changes,
      ).toBe(1);
    } finally {
      database.close();
    }

    expect(retain(f, path, "autonomous-delivery", wakePredecessor)).toMatchObject({ ok: true });
    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toMatchObject([
      { id: "aut_a", runCount: 1, consentMode: "supervised-coding" },
      { id: "aut_missing", runCount: 0, consentMode: "governed-assist" },
    ]);
  });
});

describe("retaining a session's schedules", () => {
  it("admits the session's own schedules and records the run's mode in the ledger", () => {
    const f = fixture();

    expect(
      retain(f, f.source([schedule("aut_a"), schedule("aut_b")]), "supervised-coding"),
    ).toMatchObject({
      ok: true,
    });

    expect(manifest(f).scheduleModes).toEqual({
      aut_a: "supervised-coding",
      aut_b: "supervised-coding",
    });
    // The ledger names ids and modes only, never what a schedule does.
    expect(JSON.stringify(manifest(f))).not.toContain("SECRET-SCHEDULED-PROMPT");
  });

  it("records the narrowest mode when the run's mode is absent", () => {
    const f = fixture();

    expect(retain(f, f.source([schedule("aut_a")]))).toMatchObject({ ok: true });

    expect(manifest(f).scheduleModes).toEqual({ aut_a: "governed-assist" });
  });

  it("keeps the narrower of the recorded and the new mode, and records a new id with the new one", () => {
    const f = fixture();
    expect(retain(f, f.source([schedule("aut_a")]), "supervised-coding")).toMatchObject({
      ok: true,
    });

    f.clock.value += 1_000;
    expect(
      retain(f, f.source([schedule("aut_a"), schedule("aut_b")]), "autonomous-delivery"),
    ).toMatchObject({ ok: true });
    expect(manifest(f).scheduleModes).toEqual({
      aut_a: "supervised-coding",
      aut_b: "autonomous-delivery",
    });

    f.clock.value += 1_000;
    expect(
      retain(f, f.source([schedule("aut_a"), schedule("aut_b")]), "governed-assist"),
    ).toMatchObject({ ok: true });
    expect(manifest(f).scheduleModes).toEqual({
      aut_a: "governed-assist",
      aut_b: "governed-assist",
    });
  });

  it("writes no ledger for a session without schedules", () => {
    const f = fixture();

    expect(retain(f, f.source([]), "autonomous-delivery")).toMatchObject({ ok: true });

    expect(manifest(f)).not.toHaveProperty("scheduleModes");
  });

  it("drops the scheduler's lease row, and only that kv row", () => {
    const f = fixture();

    expect(retain(f, f.source([schedule("aut_a")], ["automation:leader"]))).toMatchObject({
      ok: true,
    });
    expect(retainedRows(f, "SELECT key FROM kv")).toEqual([]);

    expect(retain(f, f.source([schedule("aut_a")], ["automation:leader", "other"]))).toEqual({
      ok: false,
      reason: "schema-unknown",
      check: "kv-rows",
    });
  });

  it.each([
    ["of another session", schedule("aut_a", { session_id: "ses_other" })],
    ["of no session", schedule("aut_a", { session_id: null })],
    // #4546: only a prompt into the session itself, on a time, an interval or a cron, is a wake.
    [
      "running a shell command",
      schedule("aut_a", { action: JSON.stringify({ type: "shell", command: "id" }) }),
    ],
    [
      "running a Code Mode program",
      schedule("aut_a", { action: JSON.stringify({ type: "code", code: "return" }) }),
    ],
    [
      "watching an MCP server",
      schedule("aut_a", { trigger: JSON.stringify({ type: "event", server: "s", event: "e" }) }),
    ],
    ["with a trigger the runtime has not got", schedule("aut_a", { trigger: "not json" })],
    ["prompting another session", schedule("aut_a", { action: promptAction(PROMPT, "ses_other") })],
    [
      "starting a subagent each run",
      schedule("aut_a", {
        action: JSON.stringify({ type: "prompt", prompt: PROMPT, to: { subagent: "build" } }),
      }),
    ],
    ["carrying code state", schedule("aut_a", { state: "{}" })],
    ["carrying an event cursor", schedule("aut_a", { event_position: '{"agent":"build"}' })],
    ["with an oversized output", schedule("aut_a", { last_output: "o".repeat(1_025) })],
    ["with a status the runtime does not write", schedule("aut_a", { status: "running" })],
    ["with an id outside the runtime's alphabet", schedule("aut_a-b")],
    ["with an empty id suffix", schedule("aut_")],
    ["with an overlong id", schedule(`aut_${"a".repeat(65)}`)],
    [
      "with an oversized action",
      schedule("aut_a", {
        action: promptAction("x".repeat(RETAINED_SCHEDULE_ACTION_MAX_CHARS)),
      }),
    ],
    [
      "with an oversized name",
      schedule("aut_a", { name: "n".repeat(RETAINED_SCHEDULE_NAME_MAX_CHARS + 1) }),
    ],
  ] as const)("refuses a schedule %s", (_name, row) => {
    const f = fixture();

    expect(retain(f, f.source([row]), "autonomous-delivery")).toEqual({
      ok: false,
      reason: "schema-unknown",
      check: "schedule-rows",
    });
  });

  it("refuses more schedules than a ledger carries", () => {
    const f = fixture();
    const rows = Array.from({ length: RETAINED_SCHEDULE_MAX + 1 }, (_, index) =>
      schedule(`aut_${String(index)}`),
    );

    expect(retain(f, f.source(rows))).toEqual({
      ok: false,
      reason: "schema-unknown",
      check: "schedule-rows",
    });
    expect(retain(f, f.source(rows.slice(0, RETAINED_SCHEDULE_MAX)))).toMatchObject({ ok: true });
  });
});

describe("listing a task's retained schedules", () => {
  it("lists them with their cadence, due time and consent, and the server-side prompt", () => {
    const f = fixture();
    retain(
      f,
      f.source([
        schedule("aut_a", { retry_at: NOW + 120_000, run_count: 2, failures: 1 }),
        schedule("aut_b", {
          status: "paused",
          name: null,
          trigger: JSON.stringify({ type: "at", at: NOW }),
          action: promptAction(""),
        }),
      ]),
      "supervised-coding",
    );

    const listed = listRetainedSchedules(f.store, TASK, VERSION);

    expect(listed).toEqual({
      taskId: TASK,
      sessionId: SESSION_ID,
      retainedAtMs: NOW,
      schedules: [
        {
          id: "aut_a",
          name: "Check the build",
          status: "active",
          cadence: "every",
          cadenceText: "30 minutes",
          dueAtMs: NOW + 120_000,
          runCount: 2,
          failures: 1,
          prompt: "SECRET-SCHEDULED-PROMPT",
          consentMode: "supervised-coding",
        },
        {
          id: "aut_b",
          status: "paused",
          cadence: "at",
          cadenceText: new Date(NOW).toISOString(),
          runCount: 0,
          failures: 0,
          consentMode: "supervised-coding",
        },
      ],
    });
    expect(retainedScheduleCount(f.store, TASK)).toBe(2);
  });

  // #4546: an entry retained under OpenCode 2.2.5 is never opened by the runtime Keiko runs now, so
  // its schedules can never wake the task; the Workbench shows each one the ledger names as removed.
  it("lists the schedules of an entry retained under a previous runtime as removed, without their content", () => {
    const f = fixture();
    retain(f, f.source([schedule("aut_a")]), "supervised-coding");
    const path = join(f.root, "retained", retainedSessionKey(TASK), "manifest.json");
    writeFileSync(
      path,
      JSON.stringify({
        ...manifest(f),
        runtimeVersion: "2.2.5",
        scheduleModes: { sch_old: "supervised-coding", sch_older: "autonomous-delivery" },
      }),
    );

    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toEqual([
      {
        id: "sch_old",
        status: "removed",
        cadence: "other",
        runCount: 0,
        failures: 0,
        consentMode: "supervised-coding",
      },
      {
        id: "sch_older",
        status: "removed",
        cadence: "other",
        runCount: 0,
        failures: 0,
        consentMode: "autonomous-delivery",
      },
    ]);
    // The copy's own rows (`aut_a`) are never read under another runtime: only the ledger shows.
    expect(JSON.stringify(listRetainedSchedules(f.store, TASK, VERSION))).not.toContain("aut_a");
    expect(JSON.stringify(listRetainedSchedules(f.store, TASK, VERSION))).not.toContain(PROMPT);
    expect(controlRetainedSchedule(f.store, TASK, "sch_old", "delete", NOW, VERSION)).toEqual(
      controlRetainedSchedule(f.store, TASK, "aut_missing", "delete", NOW, VERSION),
    );
    expect(controlRetainedSchedule(f.store, TASK, "sch_old", "delete", NOW, VERSION)).toMatchObject(
      {
        ok: false,
      },
    );
  });

  // #4698 review: after a signed runtime B replaced the compiled runtime A (same contracts), an
  // entry retained by A is refused by the checkout, so none of its schedules may be due or change.
  it("treats an entry of another activated version as another runtime, whatever contracts it shares", () => {
    const f = fixture();
    retain(f, f.source([schedule("aut_a")]), "supervised-coding");
    const signedB = `${VERSION}-signed-b`;

    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toMatchObject([
      { id: "aut_a", status: "active" },
    ]);
    for (const runtimeVersion of [signedB, undefined]) {
      expect(listRetainedSchedules(f.store, TASK, runtimeVersion)?.schedules).toEqual([
        {
          id: "aut_a",
          status: "removed",
          cadence: "other",
          runCount: 0,
          failures: 0,
          consentMode: "supervised-coding",
        },
      ]);
      expect(
        controlRetainedSchedule(f.store, TASK, "aut_a", "pause", NOW, runtimeVersion),
      ).toMatchObject({ ok: false, reason: "not-found" });
    }
    expect(retainedScheduleCount(f.store, TASK)).toBe(1);
  });

  it("lists nothing as removed for an entry of a previous runtime without a schedule ledger", () => {
    const f = fixture();
    retain(f, f.source([schedule("aut_a")]), "supervised-coding");
    const path = join(f.root, "retained", retainedSessionKey(TASK), "manifest.json");
    const { scheduleModes: _dropped, ...rest } = manifest(f);
    writeFileSync(path, JSON.stringify({ ...rest, runtimeVersion: "2.2.5" }));

    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toEqual([]);
  });

  it("lists a current entry from its rows, never a ledger id without a row as removed", () => {
    const f = fixture();
    retain(f, f.source([schedule("aut_a")]), "supervised-coding");
    const path = join(f.root, "retained", retainedSessionKey(TASK), "manifest.json");
    const current = manifest(f) as { readonly scheduleModes?: Record<string, string> };
    writeFileSync(
      path,
      JSON.stringify({
        ...current,
        scheduleModes: { ...current.scheduleModes, aut_gone: "supervised-coding" },
      }),
    );

    const listed = listRetainedSchedules(f.store, TASK, VERSION)?.schedules ?? [];
    expect(listed.map((entry) => [entry.id, entry.status])).toEqual([["aut_a", "active"]]);
  });

  it("returns nothing for a task without an entry, and no schedule for one without a ledger", () => {
    const f = fixture();
    expect(listRetainedSchedules(f.store, TASK, VERSION)).toBeUndefined();
    expect(retainedScheduleCount(f.store, TASK)).toBe(0);

    retain(f, f.source([]));
    expect(listRetainedSchedules(f.store, TASK, VERSION)?.schedules).toEqual([]);
    expect(retainedScheduleCount(f.store, TASK)).toBe(0);
  });

  it("refuses to read an entry whose database no longer matches its digest", () => {
    const f = fixture();
    retain(f, f.source([schedule("aut_a")]));
    const database = join(f.root, "retained", retainedSessionKey(TASK), "opencode.db");
    const bytes = readFileSync(database);
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 0xff;
    writeFileSync(database, bytes);

    expect(listRetainedSchedules(f.store, TASK, VERSION)).toBeUndefined();
  });

  it("names the task ids whose entries are whole", () => {
    const f = fixture();
    expect(f.store.listTaskIds()).toEqual([]);
    retain(f, f.source([schedule("aut_a")]));
    mkdirSync(join(f.root, "retained", "not-an-entry"));

    expect(f.store.listTaskIds()).toEqual([TASK]);
  });
});

describe("controlling a retained schedule", () => {
  function control(
    f: Fixture,
    id: string,
    action: "pause" | "resume" | "delete",
  ): ReturnType<typeof controlRetainedSchedule> {
    return controlRetainedSchedule(f.store, TASK, id, action, f.clock.value, VERSION);
  }

  it("pauses an active schedule and resumes it with its failures and retry cleared", () => {
    const f = fixture();
    retain(
      f,
      f.source([schedule("aut_a", { failures: 2, retry_at: NOW + 999 })]),
      "supervised-coding",
    );

    expect(control(f, "aut_a", "pause")).toEqual({ ok: true, status: "paused" });
    expect(control(f, "aut_a", "pause")).toEqual({ ok: false, reason: "not-applicable" });
    expect(control(f, "aut_a", "resume")).toEqual({ ok: true, status: "active" });
    expect(control(f, "aut_a", "resume")).toEqual({ ok: false, reason: "not-applicable" });

    expect(retainedRows(f, "SELECT status, failures, retry_at FROM automation")).toEqual([
      { status: "active", failures: 0, retry_at: null },
    ]);
    // An edit keeps the ledger: it never widens the consent a schedule was held under.
    expect(manifest(f).scheduleModes).toEqual({ aut_a: "supervised-coding" });
  });

  it.each([["whose expiry has passed", { expires_at: NOW - 1 }]] as const)(
    "resumes a schedule %s as done",
    (_name, overrides) => {
      const f = fixture();
      retain(f, f.source([schedule("aut_a", { status: "paused", ...overrides })]));

      expect(control(f, "aut_a", "resume")).toEqual({ ok: true, status: "done" });
    },
  );

  it("deletes a schedule and drops it from the ledger", () => {
    const f = fixture();
    retain(f, f.source([schedule("aut_a"), schedule("aut_b")]), "autonomous-delivery");

    expect(control(f, "aut_a", "delete")).toEqual({ ok: true, status: "deleted" });

    expect(retainedRows(f, "SELECT id FROM automation")).toEqual([{ id: "aut_b" }]);
    expect(manifest(f).scheduleModes).toEqual({ aut_b: "autonomous-delivery" });
    expect(control(f, "aut_b", "delete")).toEqual({ ok: true, status: "deleted" });
    expect(manifest(f)).not.toHaveProperty("scheduleModes");
  });

  it("refuses an unknown schedule and a task without an entry", () => {
    const f = fixture();
    expect(control(f, "aut_a", "delete")).toEqual({ ok: false, reason: "no-retained-state" });

    retain(f, f.source([schedule("aut_a")]));
    expect(control(f, "aut_zz", "pause")).toEqual({ ok: false, reason: "not-found" });
  });
});

describe("listLiveSchedules (C09: a run that holds its task's session)", () => {
  it("reads the live rows of the session, as the runtime left them after a fire", () => {
    const f = fixture();
    const path = f.source([
      schedule("aut_1", {
        status: "done",
        trigger: JSON.stringify({ type: "at", at: NOW }),
        next_due_at: null,
        run_count: 1,
      }),
      schedule("aut_2"),
    ]);
    expect(listLiveSchedules(path, SESSION_ID)).toEqual([
      {
        id: "aut_1",
        name: "Check the build",
        status: "done",
        cadence: "at",
        cadenceText: new Date(NOW).toISOString(),
        runCount: 1,
        failures: 0,
        prompt: PROMPT,
        consentMode: "governed-assist",
      },
      expect.objectContaining({ id: "aut_2", status: "active", dueAtMs: NOW + 60_000 }),
    ]);
  });

  it("reads only rows the retention audit admits", () => {
    const f = fixture();
    const path = f.source([
      schedule("aut_1", { session_id: "ses_other" }),
      schedule("aut_2", { trigger: JSON.stringify({ type: "event", event: "push" }) }),
      schedule("aut_3", { action: promptAction(PROMPT, "ses_other") }),
      schedule("aut_4", { action: JSON.stringify({ type: "shell", command: "id" }) }),
      schedule("aut_5", { state: "{}" }),
      schedule("bad_6"),
      schedule("aut_7", { name: "n".repeat(RETAINED_SCHEDULE_NAME_MAX_CHARS + 1) }),
      schedule("aut_8"),
    ]);
    expect(listLiveSchedules(path, SESSION_ID)?.map((row) => row.id)).toEqual(["aut_8"]);
  });

  it("reads at most as many rows as a retained copy may carry", () => {
    const f = fixture();
    const rows = Array.from({ length: RETAINED_SCHEDULE_MAX + 1 }, (_, index) =>
      schedule(`aut_${String(index + 1)}`),
    );
    expect(listLiveSchedules(f.source(rows), SESSION_ID)).toHaveLength(RETAINED_SCHEDULE_MAX);
  });

  // Review 2026-11-29: a wait for the runtime's write lock stalls the server's event loop, so a
  // locked database fails the read at once and the listing falls back to the retained copy.
  it("fails a read the runtime's write lock holds out instead of waiting for it", () => {
    const f = fixture();
    const path = f.source([schedule("aut_1")]);
    const writer = new DatabaseSync(path);
    // A positive busy timeout also ends in `locked`, only after blocking the server for it: the
    // read must set none, before any statement can wait on the lock.
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      writer.exec("BEGIN EXCLUSIVE");
      exec.mockClear();
      expect(() => listLiveSchedules(path, SESSION_ID)).toThrow(/locked/u);
      const timeouts = exec.mock.calls
        .map(([sql]) => /^PRAGMA busy_timeout = (\d+)$/u.exec(sql)?.[1])
        .filter((value) => value !== undefined);
      expect(timeouts).toEqual(["0"]);
      expect(exec.mock.calls[0]?.[0]).toMatch(/^PRAGMA busy_timeout/u);
    } finally {
      exec.mockRestore();
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect(listLiveSchedules(path, SESSION_ID)).toHaveLength(1);
  });

  it("lists nothing for a run without a database or without the automation table", () => {
    const f = fixture();
    expect(listLiveSchedules(join(f.root, "run", "absent.db"), SESSION_ID)).toBeUndefined();
    const bare = join(f.root, "run", "bare.db");
    new DatabaseSync(bare).close();
    expect(listLiveSchedules(bare, SESSION_ID)).toEqual([]);
  });
});
