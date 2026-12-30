import {
  existsSync,
  mkdirSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { makeWorkspace } from "./_support.js";
import { applyPatch, type ApplyDeps } from "./patch.js";
import type { WindowsPatchIntent } from "./patch-cleanup.js";
import {
  createContainedNodeWorkspaceWriter,
  resumeWindowsPatchAlias,
  resumeWindowsPatchCleanup,
} from "./writer.js";

const io = vi.hoisted(() => ({
  stalled: false,
  corruptWrite: false,
  failLink: false,
  linkFault: vi.fn<(from: string, to: string) => void>(),
  beforeRename: vi.fn<(from: string, to: string) => void>(),
  afterRename: vi.fn<(from: string, to: string) => void>(),
  beforeUnlink: vi.fn<(path: string) => void>(),
  failUnlink: "",
  failDiscard: 0,
  lockedDiscard: "",
  discards: 0,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (from: string, to: string): void => {
      if (io.failLink) throw new Error("link unavailable");
      io.linkFault(from, to);
      fs.linkSync(from, to);
    },
    renameSync: (from: string, to: string): void => {
      io.beforeRename(from, to);
      fs.renameSync(from, to);
      io.afterRename(from, to);
    },
    unlinkSync: (path: string): void => {
      io.beforeUnlink(path);
      if (path.includes(".keiko-remove.")) io.discards += 1;
      if (io.discards > 0 && io.discards === io.failDiscard && path.includes(".keiko-remove."))
        io.lockedDiscard = path;
      if (path === io.lockedDiscard)
        throw Object.assign(new Error("PRIVATE_lock"), { code: "EBUSY" });
      if (io.failUnlink !== "" && path.endsWith(io.failUnlink)) {
        io.failUnlink = "";
        throw new Error("unlink unavailable");
      }
      fs.unlinkSync(path);
    },
    writeSync: (
      fd: number,
      data: string | Buffer,
      offset: number,
      length: number | string,
    ): number => {
      if (io.stalled) return 0;
      if (io.corruptWrite) return fs.writeSync(fd, Buffer.alloc(Number(length), 0x78));
      if (typeof data === "string") return fs.writeSync(fd, Buffer.from(data).subarray(0, 2));
      return fs.writeSync(fd, data, offset, Math.min(2, Number(length)));
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  io.stalled = false;
  io.corruptWrite = false;
  io.failLink = false;
  io.linkFault.mockReset();
  io.beforeRename.mockReset();
  io.afterRename.mockReset();
  io.beforeUnlink.mockReset();
  vi.restoreAllMocks();
  io.discards = 0;
  io.failDiscard = 0;
  io.lockedDiscard = "";
  io.failUnlink = "";
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Exercise the non-Windows path even when this test runs on a Windows host.
function useLinkRetention(): void {
  if (process.platform === "win32") vi.spyOn(process, "platform", "get").mockReturnValue("linux");
}

it.each(["link", "source unlink"])(
  "keeps the original and no temporary names when %s fails",
  (fault) => {
    const { root, info } = makeWorkspace();
    roots.push(root);
    const target = join(root, "file.txt");
    writeFileSync(target, "before\n");
    useLinkRetention();
    io.failLink = fault === "link";
    if (fault === "source unlink") io.failUnlink = "file.txt";
    const diff = "--- a/file.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-before\n";
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const signal = new AbortController().signal;
    expect(() => applyPatch(info, diff, { applyEnabled: true, signal, onRollback })).toThrow(
      "apply failed, no files written",
    );
    expect(onRollback).toHaveBeenCalledExactlyOnceWith("not-written");
    expect(readFileSync(target, "utf8")).toBe("before\n");
    expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
  },
);

it.each([false, true])(
  "publishes only complete UTF-8 bytes when a write stalls = %s",
  (stalled) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-writer-")));
    roots.push(root);
    const target = join(root, "file.txt");
    writeFileSync(target, "before");
    io.stalled = stalled;
    const writer = createContainedNodeWorkspaceWriter(root);
    const content = "Aλ🙂B";
    if (stalled)
      expect(() => {
        writer.writeFileUtf8(target, content);
      }).toThrow();
    else writer.writeFileUtf8(target, content);
    expect(readFileSync(target, "utf8")).toBe(stalled ? "before" : content);
    expect(readdirSync(root)).toEqual(["file.txt"]);
  },
);

const enabled = { applyEnabled: true, signal: new AbortController().signal };

function replaceFile(name: string, before: string, after: string): string {
  return `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
}

function retainedNames(root: string): string[] {
  return readdirSync(root).filter((name) => name.startsWith(".keiko-remove."));
}

it.each([
  ["a.txt", "not-written"],
  ["b.txt", "restored"],
] as const)(
  "counts only published files when replacing %s fails after linking the original",
  (failed, outcome) => {
    const { root, info } = makeWorkspace();
    roots.push(root);
    for (const name of ["a.txt", "b.txt"]) writeFileSync(join(root, name), "before\n");
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const target = realpathSync(join(root, failed));
    useLinkRetention();
    let linked = false;
    io.beforeRename.mockImplementation((_from, to) => {
      if (realpathSync(to) !== target) return;
      linked = statSync(target).nlink === 2;
      throw new Error("replacement unavailable");
    });
    const diff = ["a.txt", "b.txt"].map((name) => replaceFile(name, "before", "after")).join("");
    expect(() => applyPatch(info, diff, { ...enabled, onRollback })).toThrow("apply failed");
    expect(linked).toBe(true);
    expect(onRollback).toHaveBeenCalledExactlyOnceWith(outcome);
    expect(io.afterRename).toHaveBeenCalledTimes(failed === "a.txt" ? 0 : 1);
    expect(readdirSync(root).sort()).toEqual(["a.txt", "b.txt", "package.json"]);
    for (const name of ["a.txt", "b.txt"]) {
      expect(readFileSync(join(root, name), "utf8")).toBe("before\n");
      expect(statSync(join(root, name)).nlink).toBe(1);
    }
  },
);

it("still checks an unpublished original at rollback and leaves a concurrent file alone", () => {
  const { root, info } = makeWorkspace();
  roots.push(root);
  const target = join(root, "file.txt");
  writeFileSync(target, "before\n");
  useLinkRetention();
  io.failUnlink = "file.txt";
  const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
  const base = createContainedNodeWorkspaceWriter(root);
  const options: ApplyDeps = {
    ...enabled,
    onRollback,
    writer: {
      ...base,
      remove(path, retention): void {
        if (!retention) throw new Error("Missing retention");
        base.remove(path, {
          ...retention,
          retain(change): void {
            retention.retain(change);
            renameSync(target, target + ".old");
            writeFileSync(target, "concurrent\n");
          },
        });
      },
    },
  };
  const diff = "--- a/file.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-before\n";
  expect(() => applyPatch(info, diff, options)).toThrow("rollback incomplete");
  expect(onRollback).toHaveBeenCalledExactlyOnceWith("incomplete", expect.any(Error));
  expect(readFileSync(target, "utf8")).toBe("concurrent\n");
  expect(readFileSync(target + ".old", "utf8")).toBe("before\n");
});

it("keeps all three writes and attempts every discard when the second original is locked", () => {
  const { root, info } = makeWorkspace();
  roots.push(root);
  const names = ["a.txt", "b.txt", "c.txt"];
  for (const name of names) writeFileSync(join(root, name), name + "\n");
  io.failDiscard = 2;
  const diff = names.map((name) => replaceFile(name, name, "new")).join("");
  const applied = applyPatch(info, diff, enabled);
  expect(applied.changedFiles).toEqual(names);
  expect(applied.cleanup).toEqual({ pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 });
  expect(io.discards).toBe(process.platform === "win32" ? 4 : 3);
  for (const name of names) expect(readFileSync(join(root, name), "utf8")).toBe("new\n");
  const staged = retainedNames(root);
  expect(staged).toHaveLength(1);
  expect(readFileSync(join(root, staged[0] ?? ""), "utf8")).toBe("b.txt\n");
  expect(JSON.stringify(applied)).not.toContain("PRIVATE_lock");
});

type Store = NonNullable<ApplyDeps["cleanupStore"]>;

function cleanupStore(): Store {
  type Receipt = ReturnType<Store["pending"]>[number];
  const receipts = new Map<string, Receipt>();
  return {
    remember(batch): void {
      for (const item of batch) receipts.set(item.token, item);
    },
    pending(scope): readonly Receipt[] {
      return [...receipts.values()].filter((item) => item.scope === scope);
    },
    forget(tokens): void {
      for (const token of tokens) receipts.delete(token);
    },
  };
}

it.each(["untouched", "replaced", "modified"] as const)(
  "a committed deletion survives a failed discard and later cleanup respects a %s copy",
  (condition) => {
    const { root, info } = makeWorkspace();
    roots.push(root);
    const target = join(root, "file.txt");
    writeFileSync(target, "before\n");
    io.failUnlink = ".tmp";
    const deps = { ...enabled, cleanupStore: cleanupStore() };
    const deletion = "--- a/file.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n";
    expect(applyPatch(info, deletion, deps).deleted).toEqual(["file.txt"]);
    expect(readdirSync(root)).not.toContain("file.txt");
    const [retained] = retainedNames(root);
    if (retained === undefined) throw new Error("Missing locked original");
    const original = join(root, retained);
    if (condition === "replaced") {
      // Keep the first inode live so even a coarse filesystem cannot recycle it here.
      renameSync(original, join(root, "first-copy.txt"));
      writeFileSync(original, "before\n");
    } else if (condition === "modified") writeFileSync(original, "edited\n");
    const unrelated = ".keiko-remove.10213243-5465-4768-a89a-0123456789ab.tmp";
    writeFileSync(join(root, unrelated), "unknown\n");
    const edit = "--- /dev/null\n+++ b/next.txt\n@@ -0,0 +1 @@\n+next\n";
    const result = applyPatch(info, edit, deps);
    expect(result.created).toEqual(["next.txt"]);
    expect(readFileSync(join(root, unrelated), "utf8")).toBe("unknown\n");
    if (condition === "untouched") {
      expect(result.cleanup?.recoveredCount).toBe(1);
      expect(retainedNames(root)).toEqual([unrelated]);
    } else {
      expect(result.cleanup?.pendingCount).toBe(1);
      expect(readFileSync(original, "utf8")).toBe(
        condition === "replaced" ? "before\n" : "edited\n",
      );
    }
  },
);

it.each([false, true])(
  "keeps the original cleanup counts when the observer mutates its copy (throws %s)",
  (fails) => {
    const { root, info } = makeWorkspace();
    roots.push(root);
    const target = join(root, "file.txt");
    writeFileSync(target, "before\n");
    io.failDiscard = 1;
    const result = applyPatch(info, replaceFile("file.txt", "before", "after"), {
      ...enabled,
      onCleanup(counts): void {
        Object.assign(counts, { pendingCount: 0, detail: "PRIVATE_observer" });
        if (fails) throw new Error("PRIVATE_report");
      },
    });
    expect(result.cleanup).toEqual({
      pendingCount: 1,
      recoveredCount: 0,
      storeFailureCount: 0,
      ...(fails ? { reportFailed: true } : {}),
    });
    expect(readFileSync(target, "utf8")).toBe("after\n");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  },
);

it("does not roll back a committed patch when the cleanup store or reporter fails", () => {
  const { root, info } = makeWorkspace();
  roots.push(root);
  const target = join(root, "file.txt");
  writeFileSync(target, "before\n");
  const fail = (): never => {
    throw new Error("PRIVATE_store");
  };
  const result = applyPatch(info, replaceFile("file.txt", "before", "new"), {
    ...enabled,
    cleanupStore: { remember: fail, pending: fail, forget: fail },
    onCleanup: fail,
  });
  expect(result.cleanup?.storeFailureCount).toBeGreaterThan(0);
  expect(result.cleanup?.reportFailed).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("new\n");
  expect(retainedNames(root)).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("PRIVATE_");
});

it("registers every committed original before any discard and retires stale receipts after an interruption", () => {
  const { root, info } = makeWorkspace();
  roots.push(root);
  for (const name of ["a.txt", "b.txt"]) writeFileSync(join(root, name), "before\n");
  const writer = createContainedNodeWorkspaceWriter(root);
  const receipts = cleanupStore();
  const duringCleanup: number[] = [];
  let scope = "";
  const result = applyPatch(
    info,
    ["a.txt", "b.txt"].map((name) => replaceFile(name, "before", "after")).join(""),
    {
      ...enabled,
      cleanupStore: {
        ...receipts,
        remember(batch): void {
          scope = batch[0]?.scope ?? "";
          receipts.remember(batch);
        },
        forget(): never {
          throw new Error("interrupted before retirement");
        },
      },
      writer: {
        ...writer,
        writeFileUtf8(path, text, retention): void {
          if (retention === undefined) throw new Error("missing original");
          writer.writeFileUtf8(path, text, {
            ...retention,
            retain(change): void {
              retention.retain({
                ...change,
                discard(): void {
                  duringCleanup.push(receipts.pending(scope).length);
                  change.discard?.();
                },
              });
            },
          });
        },
      },
    },
  );
  expect(duringCleanup).toEqual([2, 2]);
  expect(result.cleanup?.storeFailureCount).toBe(1);
  expect(retainedNames(root)).toEqual([]);
  expect(receipts.pending(scope)).toHaveLength(2);
  const edit = "--- /dev/null\n+++ b/next.txt\n@@ -0,0 +1 @@\n+next\n";
  const next = applyPatch(info, edit, { ...enabled, cleanupStore: receipts });
  expect(next.created).toEqual(["next.txt"]);
  expect(next.cleanup).toBeUndefined();
  expect(receipts.pending(scope)).toEqual([]);
  for (const name of ["a.txt", "b.txt"])
    expect(readFileSync(join(root, name), "utf8")).toBe("after\n");
});

const createNew = "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+created\n";
const removeOld = "--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-original\n";
const modifyFile = replaceFile("file.txt", "before", "after");

// A Windows handle opened without delete sharing protects all names of that file.
// Other files, including a separate reservation in the same folder, can still be removed.
function holdOpen(target: string): () => void {
  const held = statSync(target, { bigint: true });
  const check = (path: string): void => {
    const file = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (file?.dev === held.dev && file.ino === held.ino)
      throw Object.assign(new Error("PRIVATE_sharing"), { code: "EBUSY" });
  };
  io.beforeRename.mockImplementation((from, to) => {
    check(from);
    check(to);
  });
  io.beforeUnlink.mockImplementation(check);
  return (): void => {
    io.beforeRename.mockReset();
    io.beforeUnlink.mockReset();
  };
}

function editWorkspace(): ReturnType<typeof makeWorkspace> {
  const workspace = makeWorkspace();
  roots.push(workspace.root);
  writeFileSync(join(workspace.root, "file.txt"), "before\n");
  return workspace;
}

function windowsWorkspace(): ReturnType<typeof makeWorkspace> {
  const workspace = editWorkspace();
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  return workspace;
}

it.each([false, true])(
  "reports an intact Windows file and pending alias cleanup after a late lock, earlier write = %s",
  (multiple) => {
    const { root, info } = windowsWorkspace();
    const target = realpathSync.native(join(root, "file.txt"));
    const original = statSync(target, { bigint: true }).ino;
    const first = join(root, "a.txt");
    writeFileSync(first, "old\n");
    const firstId = statSync(first, { bigint: true }).ino;
    io.afterRename.mockImplementation((from, to) => {
      if (from === target && to === target) holdOpen(target);
    });
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    const diff = (multiple ? replaceFile("a.txt", "old", "new") : "") + modifyFile;
    expect(() => applyPatch(info, diff, { ...enabled, onRollback, onCleanup })).toThrow(
      multiple ? "apply failed, rolled back" : "apply failed, no files written",
    );
    expect(onRollback).toHaveBeenCalledExactlyOnceWith(multiple ? "restored" : "not-written");
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      expect.objectContaining({ code: "EBUSY" }),
    );
    expect(readFileSync(first, "utf8")).toBe("old\n");
    expect(statSync(first, { bigint: true })).toMatchObject({ ino: firstId, nlink: 1n });
    const backups = retainedNames(root);
    expect(backups).toHaveLength(1);
    const attempts = io.beforeUnlink.mock.calls.filter(([path]) => path.includes(".keiko-remove."));
    expect(attempts).toHaveLength(2);
    for (const file of ["file.txt", ...backups]) {
      expect(readFileSync(join(root, file), "utf8")).toBe("before\n");
      expect(statSync(join(root, file), { bigint: true })).toMatchObject({
        ino: original,
        nlink: 2n,
      });
    }
  },
);

it.each(["released", "locked", "replaced"])(
  "retries a Windows cleanup only for the same retained file, %s",
  (scenario) => {
    const { root, info } = windowsWorkspace();
    let attempts = 0;
    io.beforeUnlink.mockImplementation((path) => {
      if (!path.includes(".keiko-remove.")) return;
      attempts += 1;
      if (attempts === 1 && scenario === "replaced") {
        renameSync(path, join(root, "first.txt"));
        writeFileSync(path, "before\n");
      }
      if (attempts === 1 || scenario === "locked")
        throw Object.assign(new Error("PRIVATE_sharing"), { code: "EPERM" });
    });
    const result = applyPatch(info, modifyFile, enabled);
    expect(result.changedFiles).toEqual(["file.txt"]);
    expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
    expect(attempts).toBe(scenario === "replaced" ? 1 : 2);
    if (scenario === "released") {
      expect(result.cleanup).toBeUndefined();
      expect(retainedNames(root)).toEqual([]);
    } else {
      expect(result.cleanup?.pendingCount).toBe(1);
      expect(retainedNames(root)).toHaveLength(1);
    }
  },
);

const pairStates = [
  "released",
  "changed",
  "still held",
  "expired",
  "third link",
  "foreign pair",
  "other name",
] as const;

function changeStagingPair(
  state: (typeof pairStates)[number],
  target: string,
  staged: string,
): void {
  const directory = dirname(target);
  if (state === "changed") writeFileSync(target, "new work\n");
  if (state === "third link") linkSync(target, join(directory, "third.txt"));
  if (state === "foreign pair") {
    renameSync(target, join(directory, "saved.txt"));
    renameSync(staged, join(directory, "saved-link.tmp"));
    writeFileSync(target, "before\n");
    linkSync(target, staged);
  }
}

it.each(pairStates)("resumes only a proven two-name Windows staging pair (%s)", (state) => {
  const { root, info } = windowsWorkspace();
  const target = realpathSync.native(join(root, "file.txt"));
  const directory = dirname(target);
  const store = cleanupStore();
  let release: (() => void) | undefined;
  io.afterRename.mockImplementationOnce((from, to) => {
    if (from === to) release = holdOpen(target);
  });
  expect(() => applyPatch(info, modifyFile, { ...enabled, cleanupStore: store })).toThrow(
    "apply failed, no files written",
  );
  const [backup] = retainedNames(root);
  if (!backup || !release) throw new Error("Missing locked staging pair");
  const staged = join(directory, backup);
  if (state !== "still held") release();
  changeStagingPair(state, target, staged);
  const original = statSync(target, { bigint: true }).ino;
  const alias = statSync(staged, { bigint: true }).ino;
  const unrelated = ".keiko-remove.10213243-5465-4768-a89a-0123456789ab.tmp";
  writeFileSync(join(directory, unrelated), "unknown\n");
  const report = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  resumeWindowsPatchAlias(
    directory,
    state === "other name" ? "another.txt" : "file.txt",
    store,
    () => state !== "expired",
    report,
  );
  const eligible = state === "released" || state === "changed";
  expect(statSync(target, { bigint: true }).ino).toBe(original);
  expect(readFileSync(target, "utf8")).toBe(state === "changed" ? "new work\n" : "before\n");
  expect(readFileSync(join(directory, unrelated), "utf8")).toBe("unknown\n");
  if (eligible) {
    expect(retainedNames(root)).toEqual([unrelated]);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 0, recoveredCount: 1, storeFailureCount: 0 },
      undefined,
    );
  } else expect(statSync(staged, { bigint: true }).ino).toBe(alias);
  if (state === "still held") release();
});

it.each(["replacement", "cleanup"])(
  "keeps rollback incomplete but resumes the same Windows file changed during %s",
  (phase) => {
    const { root, info } = windowsWorkspace();
    const target = realpathSync.native(join(root, "file.txt"));
    const store = cleanupStore();
    const original = statSync(target, { bigint: true }).ino;
    const locked = (): never => {
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    };
    io.beforeRename.mockImplementation((from, to) => {
      if (from === to) return;
      if (phase === "replacement") writeFileSync(target, "edited\n");
      locked();
    });
    io.beforeUnlink.mockImplementation((path) => {
      if (!path.includes(".keiko-remove.")) return;
      if (phase === "cleanup") writeFileSync(target, "edited\n");
      locked();
    });
    expect(() => applyPatch(info, modifyFile, { ...enabled, cleanupStore: store })).toThrow(
      "rollback incomplete",
    );
    expect(readFileSync(target, "utf8")).toBe("edited\n");
    expect(retainedNames(root)).toHaveLength(1);
    io.beforeRename.mockReset();
    io.beforeUnlink.mockReset();
    resumeWindowsPatchAlias(dirname(target), "file.txt", store, () => true, vi.fn());
    expect(retainedNames(root)).toEqual([]);
    expect(statSync(target, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
    expect(readFileSync(target, "utf8")).toBe("edited\n");
  },
);

it.each(["src/deep/a.txt", "a.txt"])(
  "names the kept original of %s with its folder after an incomplete rollback",
  (path) => {
    const { root, info } = editWorkspace();
    useLinkRetention();
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "old\n");
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    let effects = 0;
    // The first file is published; another program then writes it before the batch is refused.
    const beforeEffect = (): boolean => {
      if (readFileSync(target, "utf8") !== "new\n") return true;
      effects += 1;
      writeFileSync(target, "outside work\n");
      return false;
    };
    expect(() =>
      applyPatch(info, replaceFile(path, "old", "new"), { ...enabled, onCleanup, beforeEffect }),
    ).toThrow("rollback incomplete");
    expect(effects).toBe(1);
    const [kept] = retainedNames(dirname(target));
    if (kept === undefined) throw new Error("Missing kept original");
    expect(readFileSync(join(dirname(target), kept), "utf8")).toBe("old\n");
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      expect.any(Error),
      path.slice(0, path.lastIndexOf("/") + 1) + kept,
      "original",
    );
  },
);

it("never names a file that somebody else put in place of the kept original", () => {
  const { root, info } = editWorkspace();
  useLinkRetention();
  const target = join(root, "file.txt");
  const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  const beforeEffect = (): boolean => {
    if (readFileSync(target, "utf8") !== "after\n") return true;
    const staged = join(root, retainedNames(root)[0] ?? "");
    renameSync(staged, join(root, "moved.txt"));
    writeFileSync(staged, "other content\n");
    return false;
  };
  expect(() => applyPatch(info, modifyFile, { ...enabled, onCleanup, beforeEffect })).toThrow(
    "rollback incomplete",
  );
  expect(retainedNames(root)).toHaveLength(1);
  expect(onCleanup).not.toHaveBeenCalled();
});

// One deletion is back but its temporary name could not be removed; one file is not back.
it.each([
  ["a.txt", "b.txt"],
  ["b.txt", "a.txt"],
  ["b.txt", undefined],
])("tells the leftover beside restored %s from the kept original of %s", (restored, lost) => {
  const { root, info } = editWorkspace();
  useLinkRetention();
  const names = [restored, lost].filter((name) => name !== undefined).sort();
  for (const name of names) writeFileSync(join(root, name), `${name}\n`);
  const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  const identity = statSync(join(root, restored), { bigint: true }).ino;
  const beforeEffect = (): boolean => {
    if (names.some((name) => existsSync(join(root, name)))) return true;
    if (lost !== undefined) writeFileSync(join(root, lost), "outside work\n");
    io.beforeUnlink.mockImplementation((path) => {
      if (statSync(path, { bigint: true }).ino === identity) throw new Error("unlink refused");
    });
    return false;
  };
  const diff = names
    .map((name) => `--- a/${name}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${name}\n`)
    .join("");
  expect(() => applyPatch(info, diff, { ...enabled, onCleanup, beforeEffect })).toThrow(
    "rollback incomplete",
  );
  expect(readFileSync(join(root, restored), "utf8")).toBe(`${restored}\n`);
  const temporary = (content: string): string | undefined =>
    retainedNames(root).find((name) => readFileSync(join(root, name), "utf8") === `${content}\n`);
  expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
    { pendingCount: names.length, recoveredCount: 0, storeFailureCount: 0 },
    expect.any(Error),
    temporary(lost ?? restored),
    lost === undefined ? "unproven" : "original",
  );
});

it.each(["late save", "second link", "vacant target", "linked root", "swapped folder"])(
  "names the only copy by its project path after an incomplete rollback (%s)",
  (state) => {
    const { root, info } = editWorkspace();
    useLinkRetention();
    const folder = join(root, "src");
    mkdirSync(folder);
    const target = join(folder, "a.txt");
    writeFileSync(target, "old\n");
    const linked = `${root}-link`;
    roots.push(linked);
    if (state === "linked root") symlinkSync(root, linked, "junction");
    const workspace =
      state === "linked root" ? { ...info, root: linked, selectedRoot: linked } : info;
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    let kept = "";
    const beforeEffect = (): boolean => {
      if (readFileSync(target, "utf8") !== "new\n") return true;
      kept = retainedNames(folder)[0] ?? "";
      if (state === "late save") writeFileSync(join(folder, kept), "old\nlate save\n");
      else writeFileSync(target, "outside work\n");
      if (state === "vacant target") {
        rmSync(target);
        io.failLink = true;
      }
      if (state === "second link") linkSync(join(folder, kept), join(root, "backup.txt"));
      if (state === "swapped folder") {
        renameSync(folder, join(root, "moved"));
        mkdirSync(folder);
      }
      return false;
    };
    const diff = replaceFile("src/a.txt", "old", "new");
    expect(() => applyPatch(workspace, diff, { ...enabled, onCleanup, beforeEffect })).toThrow(
      "rollback incomplete",
    );
    expect(kept).toMatch(/^\.keiko-remove\./u);
    // Nothing can be said about a folder that is no longer the one the edit worked in.
    if (state === "swapped folder") {
      expect(onCleanup.mock.calls).toEqual([
        [{ pendingCount: 0, recoveredCount: 0, storeFailureCount: 1 }, expect.any(Error)],
      ]);
      return;
    }
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      expect.any(Error),
      `src/${kept}`,
      "original",
    );
  },
);

it.each([
  { changed: "b.txt", restored: "a.txt", platform: "linux" },
  { changed: "a.txt", restored: "b.txt", platform: "linux" },
  { changed: "b.txt", restored: "a.txt", platform: "win32" },
  { changed: "a.txt", restored: "b.txt", platform: "win32" },
] as const)(
  "names only the original of $changed when $restored is back ($platform)",
  ({ changed, restored, platform }) => {
    const { root, info } = editWorkspace();
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    for (const name of [changed, restored]) writeFileSync(join(root, name), `old ${name}\n`);
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    const diff = ["a.txt", "b.txt"].map((name) => replaceFile(name, `old ${name}`, "new")).join("");
    const beforeEffect = (): boolean => {
      if (readFileSync(join(root, "b.txt"), "utf8") !== "new\n") return true;
      writeFileSync(join(root, changed), "outside work\n");
      return false;
    };
    expect(() => applyPatch(info, diff, { ...enabled, onCleanup, beforeEffect })).toThrow(
      "rollback incomplete",
    );
    expect(readFileSync(join(root, restored), "utf8")).toBe(`old ${restored}\n`);
    expect(readFileSync(join(root, changed), "utf8")).toBe("outside work\n");
    const [kept, ...others] = retainedNames(root);
    if (kept === undefined) throw new Error("Missing kept original");
    expect(others).toEqual([]);
    expect(readFileSync(join(root, kept), "utf8")).toBe(`old ${changed}\n`);
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      expect.any(Error),
      kept,
      "original",
    );
  },
);

it.each(["held", "modified"])(
  "remembers both Windows aliases when a rolled-back deletion is %s",
  (condition) => {
    const { root, info } = windowsWorkspace();
    const directory = realpathSync.native(root);
    const first = join(directory, "old.txt");
    const second = join(directory, "file.txt");
    writeFileSync(first, "original\n");
    const firstId = statSync(first, { bigint: true }).ino;
    const secondId = statSync(second, { bigint: true }).ino;
    const store = cleanupStore();
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    const blocked = (): never => {
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    };
    io.beforeRename.mockImplementation((_from, to) => {
      if (to === second && statSync(second).nlink === 2) blocked();
    });
    io.beforeUnlink.mockImplementation((path) => {
      if (!path.includes(".keiko-remove.")) return;
      if (condition === "modified" && statSync(path, { bigint: true }).ino === firstId)
        writeFileSync(first, "written during rollback\n");
      blocked();
    });
    expect(() =>
      applyPatch(info, removeOld + modifyFile, { ...enabled, cleanupStore: store, onCleanup }),
    ).toThrow(condition === "held" ? "apply failed, rolled back" : "rollback incomplete");
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 2, recoveredCount: 0, storeFailureCount: 0 },
      expect.objectContaining({ code: "EBUSY" }),
    );
    expect(retainedNames(root)).toHaveLength(2);
    expect(statSync(first, { bigint: true })).toMatchObject({ ino: firstId, nlink: 2n });
    expect(statSync(second, { bigint: true })).toMatchObject({ ino: secondId, nlink: 2n });
    io.beforeRename.mockReset();
    io.beforeUnlink.mockReset();
    resumeWindowsPatchAlias(directory, "old.txt", store, () => true, vi.fn());
    expect(retainedNames(root)).toHaveLength(1);
    expect(statSync(first, { bigint: true })).toMatchObject({ ino: firstId, nlink: 1n });
    expect(readFileSync(first, "utf8")).toBe(
      condition === "held" ? "original\n" : "written during rollback\n",
    );
    resumeWindowsPatchAlias(directory, "file.txt", store, () => true, vi.fn());
    expect(retainedNames(root)).toEqual([]);
    expect(statSync(second, { bigint: true })).toMatchObject({ ino: secondId, nlink: 1n });
    expect(readFileSync(second, "utf8")).toBe("before\n");
  },
);

it("rechecks the original bytes at the Windows target after the rollback rename", () => {
  const { root, info } = windowsWorkspace();
  const target = join(root, "file.txt");
  const second = join(root, "second.txt");
  writeFileSync(second, "unchanged\n");
  holdOpen(second);
  io.afterRename.mockImplementation((from) => {
    if (from.includes(".keiko-remove.")) writeFileSync(target, "edited\n");
  });
  const diff = modifyFile + replaceFile("second.txt", "unchanged", "new");
  expect(() => applyPatch(info, diff, enabled)).toThrow("rollback incomplete");
  expect(readFileSync(target, "utf8")).toBe("edited\n");
  expect(readFileSync(second, "utf8")).toBe("unchanged\n");
});

it("refuses a full-count Windows write with wrong bytes before replacing the original", () => {
  const { root, info } = windowsWorkspace();
  const target = join(root, "file.txt");
  const original = statSync(target, { bigint: true }).ino;
  io.corruptWrite = true;
  expect(() => applyPatch(info, modifyFile, enabled)).toThrow("apply failed, no files written");
  expect(io.beforeRename.mock.calls.every(([from, to]) => from === to)).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("before\n");
  expect(statSync(target, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
  expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
});

it.each(["restored", "refused"])(
  "keeps a complete file at its Windows name when rollback is %s",
  (result) => {
    const { root, info } = windowsWorkspace();
    const target = realpathSync.native(join(root, "file.txt"));
    const original = statSync(target, { bigint: true }).ino;
    const second = join(root, "second.txt");
    writeFileSync(second, "unchanged\n");
    const observed: string[][] = [];
    io.beforeRename.mockImplementation((from, to) => {
      if (from.endsWith("second.txt")) throw new Error("second edit refused");
      if (to === target && from.includes(".keiko-remove.")) {
        observed.push([readFileSync(to, "utf8"), readFileSync(from, "utf8")]);
        if (result === "refused") throw new Error("restore refused");
      }
    });
    // The old two-step restore lost the target when the second step failed.
    io.linkFault.mockImplementation((_from, to) => {
      if (to === target && result === "refused") throw new Error("restore refused");
    });
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const diff = modifyFile + replaceFile("second.txt", "unchanged", "new");
    const restored = result === "restored";
    expect(() => applyPatch(info, diff, { ...enabled, onRollback })).toThrow(
      restored ? "apply failed, rolled back" : "rollback incomplete",
    );
    // The caller learns why the file could not be put back, not only that it was not.
    expect(onRollback.mock.calls).toEqual([
      restored
        ? ["restored"]
        : ["incomplete", expect.objectContaining({ message: "restore refused" })],
    ]);
    expect(readFileSync(target, "utf8")).toBe(restored ? "before\n" : "after\n");
    expect(readFileSync(second, "utf8")).toBe("unchanged\n");
    expect(observed).toEqual([["after\n", "before\n"]]);
    expect(io.beforeUnlink).not.toHaveBeenCalledWith(target);
    expect(statSync(target).nlink).toBe(1);
    const backups = retainedNames(root);
    expect(backups).toHaveLength(restored ? 0 : 1);
    const file = backups[0] === undefined ? target : join(root, backups[0]);
    expect(readFileSync(file, "utf8")).toBe("before\n");
    expect(statSync(file, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
  },
);

function consecutiveReplacements({ root, info }: ReturnType<typeof makeWorkspace>): void {
  const target = realpathSync.native(join(root, "file.txt"));
  const atReplacement: unknown[] = [];
  const visible: (string | undefined)[] = [];
  io.beforeRename.mockImplementation((from, to) => {
    if (from !== to) {
      atReplacement.push([
        realpathSync.native(to),
        readFileSync(target, "utf8"),
        statSync(target).nlink,
      ]);
    }
  });
  io.afterRename.mockImplementation(() => {
    const file = statSync(target, { throwIfNoEntry: false });
    visible.push(file === undefined ? undefined : readFileSync(target, "utf8"));
  });
  for (const [before, after] of [
    ["before", "after"],
    ["after", "next"],
  ] as const) {
    const result = applyPatch(info, replaceFile("file.txt", before, after), enabled);
    expect(result.changedFiles).toEqual(["file.txt"]);
    expect(result.cleanup).toBeUndefined();
    expect(statSync(target).nlink).toBe(1);
    expect(readFileSync(target, "utf8")).toBe(after + "\n");
    expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
  }
  expect(atReplacement).toEqual([
    [target, "before\n", 2],
    [target, "after\n", 2],
  ]);
  expect(visible).toEqual(["before\n", "after\n", "after\n", "next\n"]);
}

it("keeps the Windows target named across every publication boundary", () => {
  consecutiveReplacements(windowsWorkspace());
});

function lockedAfterPublication(
  { root, info }: ReturnType<typeof makeWorkspace>,
  lock: (path: string) => () => void,
): void {
  const target = realpathSync.native(join(root, "file.txt"));
  const original = statSync(target, { bigint: true }).ino;
  const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
  const deps = { ...enabled, cleanupStore: cleanupStore(), onCleanup, onRollback };
  const pending = { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 };
  let release: (() => void) | undefined;
  let retained = "";
  io.afterRename.mockImplementation((from, to) => {
    if (to !== target || from === to) return;
    const [backup] = retainedNames(root);
    if (backup === undefined) throw new Error("Missing retained original after publication");
    retained = realpathSync.native(join(root, backup));
    release = lock(retained);
  });
  let applied: ReturnType<typeof applyPatch>;
  let published: bigint;
  try {
    applied = applyPatch(info, modifyFile, deps);
    expect(applied.changedFiles).toEqual(["file.txt"]);
    expect(applied.cleanup).toEqual(pending);
    const code: unknown = expect.stringMatching(/^E(?:BUSY|PERM|ACCES)$/u);
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(pending, expect.objectContaining({ code }));
    expect(io.beforeUnlink).toHaveBeenCalledWith(retained);
    expect(retainedNames(root)).toHaveLength(1);
    expect(statSync(retained, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
    expect(readFileSync(retained)).toEqual(Buffer.from("before\n"));
    published = statSync(target, { bigint: true }).ino;
    expect(published).not.toBe(original);
    expect(readFileSync(target)).toEqual(Buffer.from("after\n"));
  } finally {
    release?.();
  }
  // An unrelated file with the same naming pattern and bytes has no cleanup receipt.
  const unknown = ".keiko-remove.10213243-5465-4768-a89a-0123456789ab.tmp";
  writeFileSync(join(root, unknown), "before\n");
  const next = applyPatch(info, createNew, deps);
  expect(next.created).toEqual(["new.txt"]);
  expect(next.cleanup).toEqual({ pendingCount: 0, recoveredCount: 1, storeFailureCount: 0 });
  expect(retainedNames(root)).toEqual([unknown]);
  expect(readFileSync(join(root, unknown))).toEqual(Buffer.from("before\n"));
  expect(statSync(target, { bigint: true })).toMatchObject({ ino: published, nlink: 1n });
  expect(readFileSync(target)).toEqual(Buffer.from("after\n"));
  expect(applied.changedFiles).toEqual(["file.txt"]);
  expect(onRollback).not.toHaveBeenCalled();
}

it("keeps a Windows edit applied when the retained original is locked after publication", () => {
  lockedAfterPublication(windowsWorkspace(), holdOpen);
});

// Run on an NTFS temporary directory. These tests use Windows and its real sharing rules.
it.runIf(process.platform === "win32")(
  "real NTFS keeps a Windows edit applied when the retained original is locked after publication",
  () => {
    lockedAfterPublication(editWorkspace(), (path) => {
      const held = new DatabaseSync(path, { readOnly: true });
      return (): void => {
        held.close();
      };
    });
  },
);

it.runIf(process.platform === "win32")(
  "real NTFS keeps the original named until each consecutive replacement",
  () => {
    consecutiveReplacements(editWorkspace());
  },
);

it.runIf(process.platform === "win32")(
  "real NTFS keeps only the alias when a handle blocks replacement after linking",
  () => {
    const { root, info } = editWorkspace();
    const target = realpathSync.native(join(root, "file.txt"));
    const original = statSync(target, { bigint: true }).ino;
    const handles: DatabaseSync[] = [];
    io.beforeRename.mockImplementation((from, to) => {
      if (from === target || to !== target) return;
      const [alias] = retainedNames(root);
      if (alias === undefined) throw new Error("Missing retained original");
      // Hold both names to keep both deletion checks refused while the replacement runs.
      handles.push(new DatabaseSync(target, { readOnly: true }));
      handles.push(new DatabaseSync(join(root, alias), { readOnly: true }));
    });
    try {
      const expectedSharingError: unknown = expect.objectContaining({
        code: "EBUSY",
        syscall: "rename",
        path: target,
        dest: target,
      });
      expect(() => {
        applyPatch(info, modifyFile, enabled);
      }).toThrow(
        expect.objectContaining({
          message: "apply failed, no files written",
          rollbackIncomplete: false,
          cause: expectedSharingError,
        }),
      );
      expect(retainedNames(root)).toHaveLength(1);
      expect(readFileSync(target, "utf8")).toBe("before\n");
      expect(statSync(target, { bigint: true })).toMatchObject({ ino: original, nlink: 2n });
    } finally {
      for (const handle of handles) handle.close();
    }
  },
);

it.runIf(process.platform === "win32")(
  "real NTFS refuses a held original before linking and edits after release",
  () => {
    const { root, info } = editWorkspace();
    const target = realpathSync.native(join(root, "file.txt"));
    // Opening the file read-only through SQLite holds a Windows handle without delete sharing.
    const held = new DatabaseSync(target, { readOnly: true });
    try {
      const busy: unknown = expect.objectContaining({ code: "EBUSY" });
      expect(() => {
        renameSync(target, target);
      }).toThrow(expect.objectContaining({ code: "EBUSY" }));
      io.beforeRename.mockClear();
      expect(() => applyPatch(info, modifyFile, enabled)).toThrow(
        expect.objectContaining({
          cause: busy,
          rollbackIncomplete: false,
        }),
      );
      expect(io.beforeRename).toHaveBeenCalledExactlyOnceWith(target, target);
      expect(io.linkFault).not.toHaveBeenCalled();
      expect(readFileSync(target, "utf8")).toBe("before\n");
      expect(statSync(target).nlink).toBe(1);
      expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
    } finally {
      held.close();
    }
    expect(applyPatch(info, modifyFile, enabled).changedFiles).toEqual(["file.txt"]);
    expect(readFileSync(target, "utf8")).toBe("after\n");
    expect(retainedNames(root)).toEqual([]);
  },
);

it.each(["replace", "delete", "second file"])(
  "leaves a file held open on Windows readable and editable after a refused %s",
  (scenario) => {
    const { root, info } = windowsWorkspace();
    const target = realpathSync.native(join(root, "file.txt"));
    const first = join(root, "a.txt");
    writeFileSync(first, "old\n");
    const firstId = statSync(first, { bigint: true }).ino;
    const targetId = statSync(target, { bigint: true }).ino;
    const release = holdOpen(target);
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const busy: unknown = expect.objectContaining({ code: "EBUSY" });
    const multiple = scenario === "second file";
    const diff =
      (multiple ? replaceFile("a.txt", "old", "new") : "") +
      (scenario === "delete"
        ? "--- a/file.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n"
        : modifyFile);
    expect(() => applyPatch(info, diff, { ...enabled, onRollback })).toThrow(
      expect.objectContaining({
        message: multiple ? "apply failed, rolled back" : "apply failed, no files written",
        cause: busy,
        rollbackIncomplete: false,
      }),
    );
    expect(onRollback).toHaveBeenCalledExactlyOnceWith(multiple ? "restored" : "not-written");
    expect(io.beforeRename.mock.calls).toContainEqual([target, target]);
    expect(io.linkFault.mock.calls.some(([from]) => from === target)).toBe(false);
    expect(readdirSync(root).sort()).toEqual(["a.txt", "file.txt", "package.json"]);
    expect(statSync(first, { bigint: true })).toMatchObject({ ino: firstId, nlink: 1n });
    expect(statSync(target, { bigint: true })).toMatchObject({ ino: targetId, nlink: 1n });
    expect(readFileSync(first, "utf8")).toBe("old\n");
    expect(readFileSync(target, "utf8")).toBe("before\n");
    release();
    const result = applyPatch(info, modifyFile, enabled);
    expect(result.changedFiles).toEqual(["file.txt"]);
    expect(result.cleanup).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe("after\n");
    expect(retainedNames(root)).toEqual([]);
  },
);

function holdPrivateWrite(releaseOnRetry = false): { readonly attempts: string[] } {
  const attempts: string[] = [];
  io.beforeUnlink.mockImplementation((path) => {
    if (!path.includes(".keiko-write.")) return;
    attempts.push(path);
    if (!releaseOnRetry || attempts.length === 1)
      throw Object.assign(new Error("PRIVATE_scan"), { code: "EBUSY" });
  });
  return { attempts };
}

it.each(["replace", "create", "batch"] as const)(
  "reports an unpublished Windows %s held by a scanner without losing the publication error",
  (kind) => {
    const { root, info } = windowsWorkspace();
    const target = join(root, "file.txt");
    const original = statSync(target, { bigint: true }).ino;
    const first = replaceFile("first.txt", "old", "new");
    if (kind === "batch") writeFileSync(join(root, "first.txt"), "old\n");
    const held = holdPrivateWrite();
    const cause = Object.assign(new Error("PRIVATE_publication"), { code: "EBUSY" });
    if (kind === "create")
      io.linkFault.mockImplementation(() => {
        throw cause;
      });
    else
      io.beforeRename.mockImplementation((from, to) => {
        if (from !== to && to.endsWith("file.txt")) throw cause;
      });
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const diff = kind === "create" ? createNew : (kind === "batch" ? first : "") + modifyFile;
    expect(() => applyPatch(info, diff, { ...enabled, onCleanup, onRollback })).toThrow(
      expect.objectContaining({ cause, rollbackIncomplete: false }),
    );
    const outcome = kind === "batch" ? "restored" : "not-written";
    expect(onRollback).toHaveBeenCalledExactlyOnceWith(outcome);
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      expect.objectContaining({ code: "EBUSY" }),
    );
    expect(held.attempts).toHaveLength(2);
    expect(new Set(held.attempts).size).toBe(1);
    expect(readdirSync(root).filter((entry) => entry.includes(".keiko-write."))).toHaveLength(1);
    expect(readdirSync(root)).not.toContain("new.txt");
    expect(statSync(target, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
    expect(readFileSync(target, "utf8")).toBe("before\n");
    if (kind === "batch") expect(readFileSync(join(root, "first.txt"), "utf8")).toBe("old\n");
    io.beforeRename.mockReset();
    io.linkFault.mockReset();
    io.beforeUnlink.mockReset();
    expect(applyPatch(info, modifyFile, enabled).changedFiles).toEqual(["file.txt"]);
  },
);

it("rechecks a private Windows name once when the scanner releases it", () => {
  const { root, info } = windowsWorkspace();
  const held = holdPrivateWrite(true);
  io.failLink = true;
  const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  expect(() => applyPatch(info, createNew, { ...enabled, onCleanup })).toThrow(
    "apply failed, no files written",
  );
  expect(held.attempts).toHaveLength(2);
  expect(onCleanup).not.toHaveBeenCalled();
  expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
});

it.each(["replaced temporary", "changed target", "unreadable vacancy", "published create"])(
  "keeps Windows cleanup unconfirmed for a %s",
  (state) => {
    const { root, info } = windowsWorkspace();
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const stat = nodeWorkspaceFs.stat;
    let attempted = false;
    if (state !== "published create")
      io.linkFault.mockImplementation(() => {
        attempted = true;
        throw Object.assign(new Error("PRIVATE_held"), { code: "EBUSY" });
      });
    if (state === "unreadable vacancy")
      vi.spyOn(nodeWorkspaceFs, "stat").mockImplementation((path) => {
        if (attempted && path.endsWith("new.txt"))
          throw Object.assign(new Error("PRIVATE_refused"), { code: "EACCES" });
        return stat(path);
      });
    io.beforeUnlink.mockImplementation((path) => {
      if (!path.includes(".keiko-write.")) return;
      if (state === "changed target") writeFileSync(join(root, "file.txt"), "outside work\n");
      if (state === "replaced temporary") {
        renameSync(path, join(root, "saved.tmp"));
        writeFileSync(path, "other file\n");
      }
      throw Object.assign(new Error("PRIVATE_lock"), { code: "EBUSY" });
    });
    const diff = state === "changed target" ? modifyFile : createNew;
    expect(() => applyPatch(info, diff, { ...enabled, onCleanup, onRollback })).toThrow(
      "rollback incomplete",
    );
    expect(onRollback).toHaveBeenCalledExactlyOnceWith("incomplete");
    expect(onCleanup.mock.calls[0]?.[0].pendingCount).toBe(1);
    const file = readdirSync(root).find((entry) => entry.includes(".keiko-write."));
    if (!file) throw new Error("Missing retained temporary");
    if (state === "replaced temporary")
      expect(readFileSync(join(root, file), "utf8")).toBe("other file\n");
    if (state === "changed target")
      expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("outside work\n");
    if (state === "published create") expect(statSync(join(root, "new.txt")).nlink).toBe(2);
  },
);

it("removes its retained link when Windows refuses the replacing rename after the probe", () => {
  const { root, info } = windowsWorkspace();
  const target = join(root, "file.txt");
  const original = statSync(target, { bigint: true }).ino;
  let links = 0;
  io.beforeRename.mockImplementation((from, to) => {
    if (from === to) return;
    links = statSync(target).nlink;
    throw Object.assign(new Error("PRIVATE_sharing"), { code: "EBUSY" });
  });
  const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
  expect(() => applyPatch(info, modifyFile, { ...enabled, onRollback })).toThrow(
    "apply failed, no files written",
  );
  expect(links).toBe(2);
  expect(onRollback).toHaveBeenCalledExactlyOnceWith("not-written");
  expect(statSync(target, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
  expect(readFileSync(target, "utf8")).toBe("before\n");
  expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
});

it("rechecks the original after a successful Windows sharing probe and before linking", () => {
  const { root, info } = windowsWorkspace();
  const target = join(root, "file.txt");
  io.afterRename.mockImplementationOnce((from, to) => {
    if (from === to) writeFileSync(target, "concurrent\n");
  });
  expect(() => applyPatch(info, modifyFile, enabled)).toThrow("rollback incomplete");
  expect(io.linkFault).not.toHaveBeenCalled();
  expect(readFileSync(target, "utf8")).toBe("concurrent\n");
  expect(retainedNames(root)).toEqual([]);
});

it("verifies the first Windows edit even if the replacing rename changes creation time", () => {
  const { root, info } = windowsWorkspace();
  // Give the prepared file a different birth time while leaving all native identity checks intact.
  const stat = nodeWorkspaceFs.stat;
  let observed = false;
  vi.spyOn(nodeWorkspaceFs, "stat").mockImplementation((path) => {
    const file = stat(path);
    if (!path.includes(".keiko-write.")) return file;
    observed = true;
    return { ...file, birthtimeNs: "1" };
  });
  const result = applyPatch(info, modifyFile, enabled);
  expect(observed).toBe(true);
  expect(result.changedFiles).toEqual(["file.txt"]);
  expect(result.cleanup).toBeUndefined();
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
  expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
});

it.each(["other file", "other bytes"])(
  "refuses an unproven Windows replacement with %s",
  (change) => {
    const { root, info } = windowsWorkspace();
    const target = join(root, "file.txt");
    const other = join(root, "other.txt");
    writeFileSync(other, "after\n");
    let links = 0;
    io.beforeRename.mockImplementation((from) => {
      if (from.includes(".keiko-write.")) links = statSync(target).nlink;
    });
    io.afterRename.mockImplementation((from) => {
      if (!from.includes(".keiko-write.")) return;
      if (change === "other file") renameSync(other, target);
      else writeFileSync(target, "other\n");
    });
    expect(() => applyPatch(info, modifyFile, enabled)).toThrow("rollback incomplete");
    expect(links).toBe(2);
    expect(readFileSync(target, "utf8")).toBe(change === "other file" ? "after\n" : "other\n");
    const [backup] = retainedNames(root);
    if (backup === undefined) throw new Error("Missing retained original");
    expect(readFileSync(join(root, backup), "utf8")).toBe("before\n");
  },
);

it("refuses an unsupported Windows replacement without creating a vacancy", () => {
  const { root, info } = windowsWorkspace();
  const target = realpathSync.native(join(root, "file.txt"));
  io.linkFault.mockImplementation(() => {
    throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
  });
  expect(() => applyPatch(info, modifyFile, enabled)).toThrow("apply failed, no files written");
  expect(io.beforeRename).toHaveBeenCalledExactlyOnceWith(target, target);
  expect(readFileSync(target, "utf8")).toBe("before\n");
  expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
});

it("preserves a fallback reservation changed by another writer before a refused move", () => {
  const { root, info } = withoutLinks();
  const target = join(root, "file.txt");
  io.beforeRename.mockImplementationOnce((_from, to) => {
    writeFileSync(to, "concurrent\n");
    throw Object.assign(new Error("PRIVATE_sharing"), { code: "EBUSY" });
  });
  const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
  expect(() => applyPatch(info, modifyFile, { ...enabled, onRollback })).toThrow(
    "rollback incomplete",
  );
  expect(onRollback).toHaveBeenCalledExactlyOnceWith("incomplete");
  expect(readFileSync(target, "utf8")).toBe("before\n");
  expect(statSync(target).nlink).toBe(1);
  const [reservation] = retainedNames(root);
  if (reservation === undefined) throw new Error("Missing changed reservation");
  expect(readFileSync(join(root, reservation), "utf8")).toBe("concurrent\n");
});

it.each([undefined, "edited\n"])(
  "refuses Windows retention without the exact original bytes (%s)",
  (original) => {
    const { root, info } = windowsWorkspace();
    const writer = createContainedNodeWorkspaceWriter(root);
    const deps: ApplyDeps = {
      ...enabled,
      writer: {
        ...writer,
        writeFileUtf8(path, text, receipt): void {
          if (receipt === undefined) throw new Error("Missing retention");
          writer.writeFileUtf8(path, text, { ...receipt, original });
        },
      },
    };
    expect(() => applyPatch(info, modifyFile, deps)).toThrow("apply failed, no files written");
    expect(io.linkFault).not.toHaveBeenCalled();
    expect(io.beforeRename).not.toHaveBeenCalled();
    expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("before\n");
    expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
  },
);

function withoutLinks(code = "ENOTSUP"): ReturnType<typeof makeWorkspace> {
  const workspace = makeWorkspace();
  roots.push(workspace.root);
  writeFileSync(join(workspace.root, "file.txt"), "before\n");
  writeFileSync(join(workspace.root, "old.txt"), "original\n");
  useLinkRetention();
  io.linkFault.mockImplementation(() => {
    throw Object.assign(new Error("hard link refused"), { code });
  });
  return workspace;
}

it.each(["ENOTSUP", "EOPNOTSUPP", "ENOSYS"])(
  "uses checked renames for creation, modification and deletion when links return %s",
  (code) => {
    const { root, info } = withoutLinks(code);
    const onCleanup = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    const result = applyPatch(info, createNew + modifyFile + removeOld, { ...enabled, onCleanup });
    expect(result.changedFiles).toEqual(["new.txt", "file.txt", "old.txt"]);
    expect(io.afterRename).toHaveBeenCalledTimes(4);
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith(
      {
        pendingCount: 0,
        recoveredCount: 0,
        storeFailureCount: 0,
        renameFallbackCount: 3,
      },
      undefined,
    );
    expect(readdirSync(root).sort()).toEqual(["file.txt", "new.txt", "package.json"]);
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("created\n");
    expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
  },
);

it.each(["EPERM", "EACCES", "EIO", "EEXIST", "EXDEV"])(
  "refuses rename fallback after %s",
  (code) => {
    const { root, info } = withoutLinks(code);
    expect(() => applyPatch(info, modifyFile, enabled)).toThrow("apply failed, no files written");
    expect(io.beforeRename).not.toHaveBeenCalled();
    expect(retainedNames(root)).toEqual([]);
    expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("before\n");
  },
);

it("checks the source again after a hard link reports unsupported", () => {
  const { root, info } = withoutLinks();
  io.linkFault.mockImplementationOnce((from) => {
    writeFileSync(from, "someone else\n");
    throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
  });
  expect(() => applyPatch(info, modifyFile, enabled)).toThrow("rollback incomplete");
  expect(io.beforeRename).not.toHaveBeenCalled();
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("someone else\n");
  expect(retainedNames(root)).toEqual([]);
});

it("restores every renamed original and removes a new file on cancellation", () => {
  const { root, info } = withoutLinks();
  const writer = createContainedNodeWorkspaceWriter(root);
  const ctrl = new AbortController();
  const original = statSync(join(root, "file.txt")).ino;
  expect(() =>
    applyPatch(info, createNew + modifyFile + removeOld, {
      applyEnabled: true,
      signal: ctrl.signal,
      writer: {
        ...writer,
        remove(path, retention): void {
          writer.remove(path, retention);
          ctrl.abort();
        },
      },
    }),
  ).toThrow("apply cancelled");
  expect(ctrl.signal.aborted).toBe(true);
  expect(readdirSync(root).sort()).toEqual(["file.txt", "old.txt", "package.json"]);
  expect(statSync(join(root, "file.txt")).ino).toBe(original);
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("before\n");
  expect(readFileSync(join(root, "old.txt"), "utf8")).toBe("original\n");
});

it("rolls a renamed original back when publishing the replacement fails", () => {
  const { root, info } = withoutLinks();
  io.beforeRename.mockImplementation((from) => {
    if (from.includes(".keiko-write.")) throw Object.assign(new Error("disk"), { code: "EIO" });
  });
  expect(() => applyPatch(info, modifyFile, enabled)).toThrow("apply failed, rolled back");
  expect(io.afterRename).toHaveBeenCalledTimes(2);
  expect(readdirSync(root).sort()).toEqual(["file.txt", "old.txt", "package.json"]);
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("before\n");
});

it("preserves a reclaimed name and the uncommitted renamed original through another edit", () => {
  const { root, info } = withoutLinks();
  const deps = { ...enabled, cleanupStore: cleanupStore() };
  io.afterRename.mockImplementationOnce((from) => {
    writeFileSync(from, "competing\n", { flag: "wx" });
  });
  expect(() => applyPatch(info, modifyFile, deps)).toThrow("rollback incomplete");
  expect(applyPatch(info, createNew, deps).created).toEqual(["new.txt"]);
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("competing\n");
  const [retained] = retainedNames(root);
  if (retained === undefined) throw new Error("Missing uncommitted original");
  expect(readFileSync(join(root, retained), "utf8")).toBe("before\n");
});

it("cleans up a committed renamed original after a lock clears", () => {
  const { root, info } = withoutLinks();
  const deps = { ...enabled, cleanupStore: cleanupStore() };
  io.failUnlink = ".tmp";
  const applied = applyPatch(info, modifyFile, deps);
  expect(applied.cleanup?.pendingCount).toBe(1);
  expect(retainedNames(root)).toHaveLength(1);
  expect(retainedNames(root).every(isDenied)).toBe(true);
  const next = applyPatch(info, createNew, deps);
  expect(next.cleanup?.recoveredCount).toBe(1);
  expect(retainedNames(root)).toEqual([]);
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
});

// The rules of the server's journal without its database: records are stored before publication,
// cleanup runs once the edit is settled, and only a proven cleanup forgets its record.
function journaledStore(): { store: Store; records: Map<string, WindowsPatchIntent> } {
  const records = new Map<string, WindowsPatchIntent>();
  const receipts = cleanupStore();
  const committed = new Map<string, ReturnType<Store["pending"]>[number]>();
  const store: Store = {
    windows: {
      run(batch, publish): void {
        for (const item of batch) records.set(item.token, item);
        const settled: (() => void)[] = [];
        publish((effect) => settled.push(effect));
        for (const effect of settled) effect();
      },
      legacy(_scope, visit): void {
        visit();
      },
      claim(scope, visit, workspaceRoot): void {
        for (const item of [...records.values()]) {
          if (scope !== undefined && item.scope !== scope) continue;
          if (workspaceRoot !== undefined && item.root !== workspaceRoot) continue;
          if (visit(item, true, committed.get(item.token))) store.forget([item.token]);
        }
      },
    },
    remember(batch): void {
      for (const item of batch) committed.set(item.token, item);
      receipts.remember(batch);
    },
    pending: (scope) => receipts.pending(scope).filter((item) => !records.has(item.token)),
    forget(tokens): void {
      for (const token of tokens) {
        records.delete(token);
        committed.delete(token);
      }
      receipts.forget(tokens);
    },
  };
  return { store, records };
}

it("keeps the durable edit and its cleanup receipt when releasing temporaries throws", () => {
  const { root, info } = windowsWorkspace();
  const { store, records } = journaledStore();
  const settle = vi.fn();
  const windows = store.windows;
  if (windows === undefined) throw new Error("expected a Windows journal");
  const forget = vi.fn(store.forget).mockImplementationOnce(() => {
    throw new Error("temporary release failed");
  });
  const result = applyPatch(info, modifyFile, {
    ...enabled,
    cleanupStore: {
      ...store,
      forget,
      windows: {
        ...windows,
        run(batch, publish, report) {
          windows.run(
            batch,
            (afterCommit) => {
              publish((finish) => {
                afterCommit(() => {
                  settle();
                  finish();
                });
              });
            },
            report,
          );
        },
      },
    },
  });
  expect(result.cleanup?.storeFailureCount).toBe(1);
  expect(settle).toHaveBeenCalledOnce();
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
  // Only the absent temporary's reservation can survive the failed forget.
  expect(records.size).toBe(1);
  expect([...records.values()][0]?.writePid).toBeGreaterThan(0);
  expect(retainedNames(root)).toEqual([]);
});

it("settles a journaled Windows change, creation and deletion without a leftover", () => {
  const { root, info } = windowsWorkspace();
  writeFileSync(join(root, "old.txt"), "original\n");
  const { store, records } = journaledStore();
  const result = applyPatch(info, modifyFile + createNew + removeOld, {
    ...enabled,
    cleanupStore: store,
  });
  expect(result).toMatchObject({
    changedFiles: ["file.txt", "new.txt", "old.txt"],
    created: ["new.txt"],
    deleted: ["old.txt"],
  });
  expect(result.cleanup).toBeUndefined();
  expect(records.size).toBe(0);
  expect(readdirSync(root).sort()).toEqual(["file.txt", "new.txt", "package.json"]);
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
});

// An edit that is applied, with its original still held by another program.
function heldOriginal(): {
  readonly root: string;
  readonly kept: string;
  readonly record: WindowsPatchIntent;
  readonly store: Store;
  readonly records: Map<string, WindowsPatchIntent>;
} {
  const { root, info } = windowsWorkspace();
  const directory = realpathSync.native(root);
  const { store, records } = journaledStore();
  io.beforeUnlink.mockImplementation((path) => {
    if (path.includes(".keiko-remove."))
      throw Object.assign(new Error("PRIVATE_held"), { code: "EBUSY" });
  });
  const result = applyPatch(info, modifyFile, { ...enabled, cleanupStore: store });
  expect(result).toMatchObject({ changedFiles: ["file.txt"], cleanup: { pendingCount: 1 } });
  io.beforeUnlink.mockReset();
  const [record, ...others] = records.values();
  if (record === undefined) throw new Error("Missing record of the held original");
  expect(others).toEqual([]);
  const kept = join(directory, retainedNames(root)[0] ?? "");
  expect(readFileSync(kept, "utf8")).toBe("before\n");
  return { root: directory, kept, record, store, records };
}

it("removes a held Windows original at the next start of the same workspace", () => {
  const { root, kept, store, records } = heldOriginal();
  const report = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  const current = vi.fn((base: string, path: string) => base === root && path === "file.txt");
  resumeWindowsPatchCleanup(store, current, report, `${root}-other`);
  expect(existsSync(kept)).toBe(true);
  expect(report).not.toHaveBeenCalled();
  resumeWindowsPatchCleanup(store, current, report, root);
  expect(existsSync(kept)).toBe(false);
  expect(records.size).toBe(0);
  expect(report).toHaveBeenCalledExactlyOnceWith(
    { pendingCount: 0, recoveredCount: 1, storeFailureCount: 0 },
    undefined,
  );
  expect(readFileSync(join(root, "file.txt"), "utf8")).toBe("after\n");
});

it("forgets the record of a Windows original that somebody already removed", () => {
  const { root, kept, store, records } = heldOriginal();
  rmSync(kept);
  resumeWindowsPatchCleanup(store, () => true, vi.fn(), root);
  expect(records.size).toBe(0);
});

type Damage = Partial<WindowsPatchIntent>;
it.each<[string, (record: WindowsPatchIntent) => Damage]>([
  ["another workspace", ({ root }: WindowsPatchIntent): Damage => ({ root: dirname(root) })],
  ["a relative workspace", (): Damage => ({ root: "." })],
  [
    "the workspace itself as its file",
    ({ root }: WindowsPatchIntent): Damage => ({ target: root }),
  ],
  [
    "a file outside the workspace",
    ({ root }: WindowsPatchIntent): Damage => ({ target: `${root}-other/file.txt` }),
  ],
  ["another scope", (): Damage => ({ scope: "0".repeat(64) })],
  ["another file identity", (): Damage => ({ identityDigest: "0".repeat(64) })],
  ["another length", ({ byteCount }: WindowsPatchIntent): Damage => ({ byteCount: byteCount + 1 })],
  ["a token that is no reserved name", (): Damage => ({ token: "../file" })],
  ["a negative process number", (): Damage => ({ writePid: -1 })],
])("keeps the Windows original when its record names %s", (_case, change) => {
  const { kept, record, store, records } = heldOriginal();
  records.set(record.token, { ...record, ...change(record) });
  const report = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  resumeWindowsPatchCleanup(store, () => true, report);
  expect(readFileSync(kept, "utf8")).toBe("before\n");
  expect(records.size).toBe(1);
  // A record that names no reserved original has no id the log may carry.
  const named = [
    "a token that is no reserved name",
    "a negative process number",
    "the workspace itself as its file",
    "a file outside the workspace",
  ].includes(_case)
    ? []
    : [undefined, undefined, [record.token]];
  expect(report).toHaveBeenCalledExactlyOnceWith(
    { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
    expect.any(Error),
    ...named,
  );
});

it.each(["an edited copy", "a lost permission", "an unfinished edit"])(
  "keeps the Windows original after %s",
  (state) => {
    const { root, kept, record, store, records } = heldOriginal();
    if (state === "an edited copy") writeFileSync(kept, "latest\n");
    if (state === "an unfinished edit") {
      // The new file never took the name.
      writeFileSync(join(root, "file.txt"), "before\n");
      store.forget([record.token]);
      records.set(record.token, record);
    }
    const content = readFileSync(kept, "utf8");
    const report = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
    resumeWindowsPatchCleanup(store, () => state !== "a lost permission", report, root);
    expect(readFileSync(kept, "utf8")).toBe(content);
    expect(records.size).toBe(1);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      expect.any(Error),
      undefined,
      undefined,
      [record.token],
    );
  },
);

it("names the reserved Windows file that still blocks the next edit of its target", () => {
  const { root, info } = windowsWorkspace();
  const target = realpathSync.native(join(root, "file.txt"));
  const directory = dirname(target);
  const { store, records } = journaledStore();
  const locked = (): never => {
    throw Object.assign(new Error("PRIVATE_held"), { code: "EBUSY" });
  };
  io.beforeRename.mockImplementation((from, to) => {
    if (from !== to && to === target) locked();
  });
  io.beforeUnlink.mockImplementation((path) => {
    if (path.includes(".keiko-remove.")) locked();
  });
  expect(() => applyPatch(info, modifyFile, { ...enabled, cleanupStore: store })).toThrow(
    "apply failed, no files written",
  );
  const [kept] = retainedNames(root);
  expect(statSync(target).nlink).toBe(2);
  const report = vi.fn<NonNullable<ApplyDeps["onCleanup"]>>();
  const resume = (path: string): string | undefined =>
    resumeWindowsPatchAlias(directory, path, store, () => true, report);
  for (const path of ["../file.txt", "/file.txt", "./file.txt", ""])
    expect(resume(path)).toBeUndefined();
  expect(report).not.toHaveBeenCalled();
  expect(resume("file.txt")).toBe(kept);
  expect(report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pendingCount: 1 }),
    expect.objectContaining({ code: "EBUSY" }),
    kept,
    "held",
  );
  io.beforeUnlink.mockReset();
  expect(resume("file.txt")).toBeUndefined();
  expect(retainedNames(root)).toEqual([]);
  expect(records.size).toBe(0);
  expect(statSync(target).nlink).toBe(1);
  expect(readFileSync(target, "utf8")).toBe("before\n");
});
