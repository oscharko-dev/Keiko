import { spawnSync } from "node:child_process";
import fs, {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import { applyPatch } from "@oscharko-dev/keiko-tools";
import * as writer from "@oscharko-dev/keiko-tools/internal/writer";
import { createPatchCleanupStore } from "./patchCleanup.js";
import { recordChangesetCleanup } from "../editor/changesetCleanupEvidence.js";
import { processServerLogSink } from "../process-log-sink.js";
import { runMigrations } from "./schema.js";

const CHANGE = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
const CREATE = "--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+new\n";

type CleanupReporter = NonNullable<Parameters<typeof applyPatch>[2]["onCleanup"]>;

function project(root: string): Parameters<typeof applyPatch>[0] {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

// Stop the actual packaged writer at instruction boundaries. No exception cleanup,
// object disposal or caller rollback is allowed to run in the writing process.
const CRASH = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { applyPatch } from "@oscharko-dev/keiko-tools";
const [moduleUrl, database, project, diff, step] = process.argv.slice(1);
const { createPatchCleanupStore } = await import(moduleUrl);
const workspace = JSON.parse(project);
const db = new DatabaseSync(database);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
const observer = new DatabaseSync(database);
observer.exec("PRAGMA busy_timeout=0");
const target = join(workspace.root, "a.ts");
const {linkSync,renameSync,unlinkSync} = fs;
function hit(point) { if (step === point) process.exit(83); }
fs.linkSync = (a,b) => {
  const count = observer.prepare("SELECT COUNT(*) AS n FROM coding_patch_cleanup_intents").get().n;
  if (!count || db.prepare("PRAGMA synchronous").get().synchronous < 2) process.exit(84);
  try { observer.exec("BEGIN IMMEDIATE"); process.exit(85); }
  catch (error) { if(error.errcode !== 5) throw error; }
  hit("record");
  linkSync(a,b);
  hit("link");
};
fs.renameSync = (a,b) => {
  renameSync(a,b);
  if (a !== b && b === target) hit("rename");
};
fs.unlinkSync = a => {
  unlinkSync(a);
  if (a.includes(".keiko-remove.")) hit("unlink");
};
syncBuiltinESMExports();
Object.defineProperty(process,"platform",{value:"win32"});
applyPatch(workspace,diff,{applyEnabled:true,signal:new AbortController().signal,cleanupStore:createPatchCleanupStore(db)});
`;

let cleanup = new DisposableStack();
afterEach(() => {
  cleanup.dispose();
  cleanup = new DisposableStack();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

interface Fixture {
  readonly db: DatabaseSync;
  readonly store: ReturnType<typeof createPatchCleanupStore>;
  readonly root: string;
  readonly target: string;
  readonly database: string;
  readonly resume: () => void;
  readonly report: Mock<CleanupReporter>;
  readonly pending: () => unknown[];
  readonly alias: string | undefined;
}
function fixture(step: string, diff = CHANGE): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "patch-cleanup-")));
  cleanup.defer(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "root");
  fs.mkdirSync(root);
  const target = join(root, "a.ts");
  if (diff !== CREATE) writeFileSync(target, "old\n");
  if (diff.includes("a/b.ts")) writeFileSync(join(root, "b.ts"), "second\n");
  const database = join(dir, "state.db");
  {
    using db = new DatabaseSync(database);
    runMigrations(db);
  }
  const moduleUrl = new URL("../../dist/store/patchCleanup.js", import.meta.url);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      CRASH,
      moduleUrl.href,
      database,
      JSON.stringify(project(root)),
      diff,
      step,
    ],
    { encoding: "utf8" },
  );
  expect(child.status, child.stderr).toBe(83);
  const db = cleanup.use(new DatabaseSync(database));
  runMigrations(db);
  const store = createPatchCleanupStore(db);
  const report = vi.fn<CleanupReporter>();
  const current = vi.fn((base: string, path: string) => base === root && path === "a.ts");
  const resume = (): void => {
    writer.resumeWindowsPatchCleanup(store, current, report);
  };
  const pending = (): unknown[] => db.prepare("SELECT * FROM coding_patch_cleanup_intents").all();
  const alias = readdirSync(root).find((name) => name.includes(".keiko-remove."));
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  return { db, store, root, target, database, resume, report, pending, alias };
}

it.each(["record", "link", "rename", "unlink"])(
  "recovers a process exit after %s before the next change and delete",
  (step) => {
    const { root, target, resume, pending, store, alias } = fixture(step);
    const before = step === "record" || step === "link" ? "old" : "new";
    expect(pending().length).toBeGreaterThan(0);
    resume();
    // After the rename the edit is published although its receipt never committed.
    const kept: string[] = [];
    expect(alias === undefined).toBe(step === "record" || step === "unlink");
    expect(pending()).toHaveLength(kept.length);
    expect(readdirSync(root)).toEqual([...kept, "a.ts"]);
    expect(statSync(target).nlink).toBe(1);
    expect(readFileSync(target, "utf8")).toBe(before + "\n");
    const deps = { applyEnabled: true, signal: new AbortController().signal, cleanupStore: store };
    applyPatch(project(root), CHANGE.replace("-old", "-" + before).replace("+new", "+next"), deps);
    expect(readFileSync(target, "utf8")).toBe("next\n");
    applyPatch(project(root), "--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-next\n", deps);
    expect(readdirSync(root)).toEqual(kept);
    expect(pending()).toHaveLength(kept.length);
  },
);

const SECOND = "--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-second\n+changed\n";
const DROP_SECOND = "--- a/b.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-second\n";

const nodeFsRead = (): typeof fs.openSync => fs.openSync.bind(fs);

const retained = (root: string): string[] =>
  readdirSync(root).filter((name) => name.startsWith(".keiko-remove."));

// The writer is stopped right after it published a.ts. Whatever else the change held, and however
// much of it is already forgotten, a.ts's original is not decided from that.
it.each([
  ["a second file it had not written", CHANGE + SECOND],
  ["a second file it had already written", SECOND + CHANGE],
  ["a deletion it had not made", CHANGE + DROP_SECOND],
])("keeps the original of a change with %s and names it", (_case, diff) => {
  const { db, root, store, report } = fixture("rename", diff);
  // The other file is looked at first, as a read of it would.
  writer.resumeWindowsPatchAlias(root, "b.ts", store, () => true, vi.fn());
  writer.resumeWindowsPatchCleanup(store, () => true, report);
  const kept = retained(root);
  expect(kept.map((name) => readFileSync(join(root, name), "utf8"))).toContain("old\n");
  expect(report).toHaveBeenCalledWith(
    expect.anything(),
    expect.any(Error),
    undefined,
    undefined,
    expect.arrayContaining([expect.stringMatching(/^[0-9a-f-]{36}$/u)]),
  );
  writer.resumeWindowsPatchCleanup(store, () => true, report);
  expect(retained(root)).toEqual(kept);
  expect(db.prepare("SELECT COUNT(*) AS n FROM coding_patch_cleanup").get()?.n).toBe(0);
});

it("names no original that is not there", () => {
  const { store, report } = fixture("record");
  writer.resumeWindowsPatchCleanup(store, () => false, report);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(Error));
});

it.each<[string, (target: string, original: string) => void]>([
  [
    "the person replaced the file",
    (target): void => {
      // Written beside it first, so it cannot get the same file number.
      writeFileSync(`${target}.other`, "new\n");
      fs.renameSync(`${target}.other`, target);
    },
  ],
  [
    "the person edited the file",
    (target): void => {
      writeFileSync(target, "mine\n");
    },
  ],
  [
    "the person removed the file",
    (target): void => {
      fs.unlinkSync(target);
    },
  ],
  [
    "the original was edited",
    (_target, original): void => {
      writeFileSync(original, "mine\n");
    },
  ],
])("keeps the original after the process ended and %s", (_case, change) => {
  const { root, target, alias, resume, pending } = fixture("rename");
  const original = join(root, String(alias));
  change(target, original);
  const bytes = readFileSync(original, "utf8");
  resume();
  expect(readFileSync(original, "utf8")).toBe(bytes);
  expect(pending().length).toBeGreaterThan(0);
});

it.each(["the file", "the original"])(
  "reads %s again immediately before it removes the original",
  (changed) => {
    const { root, target, alias, store, report } = fixture("rename");
    const original = join(root, String(alias));
    let asked = 0;
    writer.resumeWindowsPatchCleanup(
      store,
      (_root, path) => {
        // The second question for this file comes after the first proof.
        if (path === "a.ts" && ++asked === 2)
          writeFileSync(changed === "the file" ? target : original, "late\n");
        return true;
      },
      report,
    );
    expect(fs.existsSync(original)).toBe(true);
  },
);

it.each(["startup", "before-read", "run-end"] as const)(
  "preserves the only original after incomplete rollback at %s",
  (pass) => {
    const { db, database, root, target, store, resume, report } = fixture("record");
    resume();
    const second = join(root, "b.ts");
    writeFileSync(second, "second\n");
    const rename = fs.renameSync;
    let rollback = false;
    const locked = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === second || (rollback && to === target)) {
        rollback = true;
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    const forget = vi.fn(() => {
      throw new Error("reservation cleanup failed");
    });
    try {
      expect(() =>
        applyPatch(
          project(root),
          CHANGE + "--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-second\n+changed\n",
          {
            applyEnabled: true,
            signal: new AbortController().signal,
            cleanupStore: { ...store, forget },
            onCleanup: report,
          },
        ),
      ).toThrow("rollback incomplete");
    } finally {
      locked.mockRestore();
      syncBuiltinESMExports();
    }
    const original = readdirSync(root).find(
      (name) =>
        name.startsWith(".keiko-remove.") && readFileSync(join(root, name), "utf8") === "old\n",
    );
    if (original === undefined) throw new Error("Missing the retained original");
    expect(forget).toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ pendingCount: expect.any(Number) as unknown }),
      expect.anything(),
      original,
      "original",
    );
    const kept = join(root, original);
    db.close();
    using after = new DatabaseSync(database);
    const reopened = createPatchCleanupStore(after);
    if (pass === "before-read") {
      expect(
        writer.resumeWindowsPatchAlias(root, "a.ts", reopened, () => true, report),
      ).toBeUndefined();
    } else {
      writer.resumeWindowsPatchCleanup(
        reopened,
        () => true,
        report,
        pass === "run-end" ? root : undefined,
      );
    }
    expect(readFileSync(kept, "utf8")).toBe("old\n");
    expect(readFileSync(second, "utf8")).toBe("second\n");
  },
);

it("limits a run-end sweep to that run's workspace", () => {
  const { root, target, alias, store, pending, report } = fixture("link");
  const current = vi.fn(() => true);
  expect(alias).toBeDefined();
  writer.resumeWindowsPatchCleanup(store, current, report, join(root, "other"));
  expect(current).not.toHaveBeenCalled();
  expect(pending().length).toBeGreaterThan(0);
  expect(statSync(target).nlink).toBe(2);

  writer.resumeWindowsPatchCleanup(store, current, report, root);
  expect(current).toHaveBeenCalledWith(root, "a.ts");
  expect(pending()).toEqual([]);
  expect(readdirSync(root)).toEqual(["a.ts"]);
  expect(readFileSync(target, "utf8")).toBe("old\n");
});

it.each(["record", "link"])("recovers the exact creating temporary after %s", (step) => {
  const { root, target, resume, pending } = fixture(step, CREATE);
  resume();
  expect(pending()).toEqual([]);
  expect(readdirSync(root)).toEqual(step === "link" ? ["a.ts"] : []);
  if (step === "link") expect(readFileSync(target, "utf8")).toBe("new\n");
});

it("retries a held pair under the same claim and preserves the other editor's latest bytes", () => {
  const { database, root, target, store, pending, report, resume, alias } = fixture("link");
  using other = new DatabaseSync(database);
  other.exec("PRAGMA busy_timeout=0");
  const unlink = fs.unlinkSync;
  const blocked = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (path === join(root, String(alias))) {
      expect(() => {
        other.exec("BEGIN IMMEDIATE");
      }).toThrow(/locked/u);
      throw Object.assign(new Error("held"), { code: "EBUSY" });
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  resume();
  expect(pending().length).toBeGreaterThan(0);
  expect(statSync(target).nlink).toBe(2);
  expect(writer.resumeWindowsPatchAlias(root, "a.ts", store, () => true, report)).toBe(alias);
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ pendingCount: 1 }),
    expect.anything(),
    alias,
    "held",
  );
  writeFileSync(target, "edited elsewhere\n");
  blocked.mockRestore();
  syncBuiltinESMExports();
  expect(writer.resumeWindowsPatchAlias(root, "a.ts", store, () => true, report)).toBeUndefined();
  expect(statSync(target).nlink).toBe(1);
  expect(readFileSync(target, "utf8")).toBe("edited elsewhere\n");
  expect(pending()).toEqual([]);
});

it.each(["identity", "damaged", "last-copy", "publication"])(
  "keeps an unproven name on %s and reports only its basename",
  (fault) => {
    const { db, root, store, target, alias, report, pending } = fixture(
      fault === "publication" ? "rename" : "link",
    );
    const extra = join(root, String(alias));
    if (fault === "identity") {
      fs.unlinkSync(extra);
      writeFileSync(extra, "foreign\n");
    }
    if (fault === "damaged")
      db.exec(
        "UPDATE coding_patch_cleanup_intents SET checksum=printf('%064d',0) WHERE write_pid=0",
      );
    if (fault === "last-copy") fs.unlinkSync(target);
    if (fault === "publication") writeFileSync(target, "partial");
    const original = readFileSync(extra);
    expect(writer.resumeWindowsPatchAlias(root, "a.ts", store, () => true, report)).toBe(
      fault === "damaged" ? alias : undefined,
    );
    expect(readFileSync(extra)).toEqual(original);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ pendingCount: 1, recoveredCount: fault === "publication" ? 0 : 1 }),
      expect.anything(),
      alias,
      "unproven",
    );
    expect(pending().length).toBeGreaterThan(0);
  },
);

it("flushes the completed batch before discarding an original and later needs only that original", () => {
  const { root, database, target, resume, store, pending } = fixture("record");
  resume();
  using observer = new DatabaseSync(database);
  observer.exec("PRAGMA busy_timeout=0");
  const remove = fs.unlinkSync;
  const verified = vi.fn();
  const hold = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (String(path).includes(".keiko-remove.")) {
      const row = observer.prepare("SELECT COUNT(*) AS n FROM coding_patch_cleanup").get();
      expect(row?.n).toBe(1);
      expect(() => {
        observer.exec("BEGIN IMMEDIATE");
      }).toThrow(/locked/u);
      verified();
      throw Object.assign(new Error("locked original"), { code: "EBUSY" });
    }
    remove(path);
  });
  syncBuiltinESMExports();
  try {
    expect(
      applyPatch(project(root), CHANGE, {
        applyEnabled: true,
        signal: new AbortController().signal,
        cleanupStore: store,
      }),
    ).toMatchObject({ changedFiles: ["a.ts"], cleanup: { pendingCount: 1 } });
    expect(verified).toHaveBeenCalled();
    expect(pending()).toHaveLength(1);
  } finally {
    hold.mockRestore();
    syncBuiltinESMExports();
  }
  writeFileSync(target, "newer user bytes\n");
  resume();
  expect(pending()).toEqual([]);
  expect(readdirSync(root)).toEqual(["a.ts"]);
  expect(readFileSync(target, "utf8")).toBe("newer user bytes\n");
});

it("checks current access again under claim and never borrows a different file's receipt", () => {
  const { root, target, store, report, pending } = fixture("link");
  writer.resumeWindowsPatchAlias(root, "different.ts", store, () => true, report);
  const revoked = vi.fn(() => false).mockReturnValueOnce(true);
  writer.resumeWindowsPatchAlias(root, "a.ts", store, revoked, report);
  expect(statSync(target).nlink).toBe(2);
  expect(pending().length).toBeGreaterThan(0);
});

it("keeps a fully published create applied when only the extra private name is locked", () => {
  const { root, store, target, pending, report, resume } = fixture("record", CREATE);
  resume();
  const unlink = fs.unlinkSync;
  const hold = vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
    if (String(p).includes(".keiko-write."))
      throw Object.assign(new Error("held"), { code: "EBUSY" });
    unlink(p);
  });
  syncBuiltinESMExports();
  const result = applyPatch(project(root), CREATE, {
    applyEnabled: true,
    signal: new AbortController().signal,
    cleanupStore: store,
    onCleanup: report,
  });
  expect(result).toMatchObject({ created: ["a.ts"], cleanup: { pendingCount: 1 } });
  expect(readFileSync(target, "utf8")).toBe("new\n");
  expect(statSync(target).nlink).toBe(2);
  expect(pending()).toHaveLength(1);
  const name = readdirSync(root).find((path) => path.includes(".keiko-write."));
  expect(report).toHaveBeenLastCalledWith(
    expect.objectContaining({ pendingCount: 1 }),
    expect.anything(),
    name,
    "held",
  );
  hold.mockRestore();
  syncBuiltinESMExports();
  resume();
  expect(readdirSync(root)).toEqual(["a.ts"]);
  expect(readFileSync(target, "utf8")).toBe("new\n");
  expect(pending()).toEqual([]);
});

it.each([true, false])(
  "proves rollback of a published creation when the later file fails (still held %s)",
  (held) => {
    const { root, store, target, pending, report, resume } = fixture("record", CREATE);
    resume();
    const later = join(root, "b.ts");
    writeFileSync(later, "old\n");
    const unlink = fs.unlinkSync;
    const rename = fs.renameSync;
    let fail = false;
    const moving = vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
      if (b === later) {
        fail = true;
        throw new Error("later failed");
      }
      rename(a, b);
    });
    const removing = vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
      if ((!fail || held) && (p === target || String(p).includes(".a.ts.keiko-write.")))
        throw Object.assign(new Error("held"), { code: "EBUSY" });
      unlink(p);
    });
    syncBuiltinESMExports();
    expect(() =>
      applyPatch(project(root), CREATE + CHANGE.replaceAll("a.ts", "b.ts"), {
        applyEnabled: true,
        signal: new AbortController().signal,
        cleanupStore: store,
        onCleanup: report,
      }),
    ).toThrow(held ? "rollback incomplete" : "rolled back");
    expect(fail).toBe(true);
    expect(readFileSync(later, "utf8")).toBe("old\n");
    removing.mockRestore();
    moving.mockRestore();
    syncBuiltinESMExports();
    resume();
    if (held) expect(readFileSync(target, "utf8")).toBe("new\n");
    else expect(fs.existsSync(target)).toBe(false);
    expect(pending()).toEqual([]);
  },
);

it("refuses publication before the first link if the durable reservation cannot commit", () => {
  const { db, root, store, target, report, resume, pending } = fixture("record", CREATE);
  resume();
  db.exec(
    "CREATE TRIGGER reject_reservation BEFORE INSERT ON coding_patch_cleanup_intents BEGIN SELECT RAISE(ABORT,'disk unavailable'); END;",
  );
  const link = vi.spyOn(fs, "linkSync");
  syncBuiltinESMExports();
  expect(() =>
    applyPatch(project(root), CREATE, {
      applyEnabled: true,
      signal: new AbortController().signal,
      cleanupStore: store,
      onCleanup: report,
    }),
  ).toThrow("disk unavailable");
  expect(link).not.toHaveBeenCalled();
  expect(fs.existsSync(target)).toBe(false);
  expect(pending()).toEqual([]);
  expect(readdirSync(root)).toEqual([]);
  expect(report).toHaveBeenLastCalledWith(
    expect.objectContaining({ storeFailureCount: 1 }),
    expect.anything(),
  );
});

it("does not mistake a nested savepoint for a durable reservation", () => {
  const { db, root, store, resume, pending } = fixture("record", CREATE);
  resume();
  db.exec("BEGIN IMMEDIATE");
  try {
    expect(() =>
      applyPatch(project(root), CREATE, {
        applyEnabled: true,
        signal: new AbortController().signal,
        cleanupStore: store,
      }),
    ).toThrow(/requires its own transaction/u);
    expect(readdirSync(root)).toEqual([]);
    expect(pending()).toEqual([]);
  } finally {
    db.exec("ROLLBACK");
  }
});

it("keeps a successful edit applied if the final receipt transaction cannot commit", () => {
  const { db, root, store, resume, pending, target } = fixture("record", CREATE);
  resume();
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE bad_fk(i INTEGER REFERENCES coding_patch_cleanup_intents(cleanup_id) DEFERRABLE INITIALLY DEFERRED);" +
      "CREATE TRIGGER fail_settlement AFTER DELETE ON coding_patch_cleanup_intents BEGIN INSERT INTO bad_fk VALUES(0); END;",
  );
  const result = applyPatch(project(root), CREATE, {
    applyEnabled: true,
    signal: new AbortController().signal,
    cleanupStore: store,
  });
  expect(result).toMatchObject({ created: ["a.ts"], cleanup: { storeFailureCount: 1 } });
  expect(readFileSync(target, "utf8")).toBe("new\n");
  expect(pending()).toHaveLength(1);
  db.exec("DROP TRIGGER fail_settlement");
  resume();
  expect(pending()).toEqual([]);
  expect(readFileSync(target, "utf8")).toBe("new\n");
});

// a.ts is published, then the live guard refuses, and the old file cannot take its name back.
function refusePublished(
  { root, target, store }: Fixture,
  cleanupStore: ReturnType<typeof createPatchCleanupStore> = store,
  onCleanup?: CleanupReporter,
): void {
  const rename = fs.renameSync;
  let published = false;
  const locked = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (published && from !== to && to === target)
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    rename(from, to);
    if (from !== to && to === target) published = true;
  });
  syncBuiltinESMExports();
  try {
    expect(() =>
      applyPatch(project(root), CHANGE, {
        applyEnabled: true,
        signal: new AbortController().signal,
        beforeEffect: () => !published,
        cleanupStore,
        ...(onCleanup ? { onCleanup } : {}),
      }),
    ).toThrow("rollback incomplete");
  } finally {
    locked.mockRestore();
    syncBuiltinESMExports();
  }
  expect(readFileSync(target, "utf8")).toBe("new\n");
}

// The person is told that Keiko kept the old file, so no later start may remove it.
it("revokes the original proof again after the outer refusal commit rolls back", () => {
  const made = fixture("record");
  made.resume();
  const exec = made.db.exec.bind(made.db);
  const failure = new Error("outer commit refused");
  const spy = vi.spyOn(made.db, "exec").mockImplementation((sql) => {
    if (sql === "COMMIT" && readFileSync(made.target, "utf8") === "new\n") {
      spy.mockRestore();
      throw failure;
    }
    exec(sql);
  });
  const report = vi.fn<CleanupReporter>();
  try {
    refusePublished(made, made.store, report);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ storeFailureCount: 1 }), failure);
  } finally {
    spy.mockRestore();
  }
  writer.resumeWindowsPatchCleanup(made.store, () => true, made.report);
  expect(retained(made.root).map((name) => readFileSync(join(made.root, name), "utf8"))).toContain(
    "old\n",
  );
});

it("never removes the original of a publication that was refused", () => {
  const made = fixture("record");
  made.resume();
  // Forgetting the reservations fails too, so the one of the new file survives.
  refusePublished(made, {
    ...made.store,
    forget: (): never => {
      throw new Error("reservation cleanup failed");
    },
  });
  writer.resumeWindowsPatchCleanup(made.store, () => true, made.report);
  expect(retained(made.root).map((name) => readFileSync(join(made.root, name), "utf8"))).toEqual([
    "old\n",
  ]);
});

it.each(["FAIL", "ROLLBACK"])(
  "still reports the refused publication when the revocation ends in %s",
  (action) => {
    const made = fixture("record");
    made.resume();
    made.db.exec(`CREATE TRIGGER no_revocation BEFORE UPDATE ON coding_patch_cleanup_intents
 BEGIN SELECT RAISE(${action}, 'disk full'); END`);
    const reported = vi.fn<CleanupReporter>();
    refusePublished(made, made.store, reported);
    // What the refused publication forgot is still forgotten, unless SQLite ended it all.
    const forgotten = made.db
      .prepare("SELECT COUNT(*) AS n FROM coding_patch_cleanup_intents WHERE write_pid > 0")
      .get()?.n;
    expect(forgotten).toBe(action === "FAIL" ? 0 : 1);
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ storeFailureCount: 1 }),
      expect.objectContaining({ message: "disk full" }),
    );
  },
);

it("reads the original once more after it has read the new file", () => {
  const { root, target, alias, store, report } = fixture("rename");
  const original = join(root, String(alias));
  const read = nodeFsRead();
  let reads = 0;
  const late = vi.spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
    // The second look at the new file is the last thing before the removal.
    if (path === target && ++reads === 2) writeFileSync(original, "late save\n");
    return read(path, ...rest);
  });
  syncBuiltinESMExports();
  writer.resumeWindowsPatchCleanup(store, () => true, report);
  late.mockRestore();
  syncBuiltinESMExports();
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(readFileSync(original, "utf8")).toBe("late save\n");
});

it("counts every retained copy in the log and names at most sixteen", () => {
  const write = vi.spyOn(processServerLogSink(), "write").mockImplementation(() => undefined);
  const ids = Array.from(
    { length: 20 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  );
  const counts = { pendingCount: 20, recoveredCount: 0, storeFailureCount: 0 };
  recordChangesetCleanup("correlation-1", counts, new Error("kept"), ids);
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      op: "editor.agent.changeset-cleanup",
      correlationId: "correlation-1",
      extra: expect.objectContaining({
        retainedCopyCount: 20,
        retainedCopyIds: ids.slice(0, 16),
      }) as object,
    }),
  );
});
