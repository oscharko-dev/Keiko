import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import { makeWorkspace } from "./_support.js";
import { applyPatch, type ApplyDeps } from "./patch.js";
import { createContainedNodeWorkspaceWriter } from "./writer.js";

const io = vi.hoisted(() => ({
  stalled: false,
  failLink: false,
  linkFault: vi.fn<(from: string, to: string) => void>(),
  beforeRename: vi.fn<(from: string, to: string) => void>(),
  afterRename: vi.fn<(from: string, to: string) => void>(),
  beforeUnlink: vi.fn<(path: string) => void>(),
  failUnlink: "",
  failDiscard: 0,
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
      if (io.discards > 0 && io.discards === io.failDiscard && path.includes(".keiko-remove.")) {
        throw Object.assign(new Error("PRIVATE_lock"), { code: "EBUSY" });
      }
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
      if (typeof data === "string") return fs.writeSync(fd, Buffer.from(data).subarray(0, 2));
      return fs.writeSync(fd, data, offset, Math.min(2, Number(length)));
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  io.stalled = false;
  io.failLink = false;
  io.linkFault.mockReset();
  io.beforeRename.mockReset();
  io.afterRename.mockReset();
  io.beforeUnlink.mockReset();
  vi.restoreAllMocks();
  io.discards = 0;
  io.failDiscard = 0;
  io.failUnlink = "";
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Exercise hard-link retention even when this test runs on a Windows host.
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
  expect(onRollback).toHaveBeenCalledExactlyOnceWith("incomplete");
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
  expect(io.discards).toBe(3);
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

function windowsWorkspace(): ReturnType<typeof makeWorkspace> {
  const workspace = makeWorkspace();
  roots.push(workspace.root);
  writeFileSync(join(workspace.root, "file.txt"), "before\n");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  return workspace;
}

it.each(["replace", "delete", "second file"])(
  "leaves a file held open on Windows readable and editable after a refused %s",
  (scenario) => {
    const { root, info } = windowsWorkspace();
    const target = join(root, "file.txt");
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
    expect(io.linkFault).not.toHaveBeenCalled();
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

it("preserves a Windows reservation changed by another writer before a refused move", () => {
  const { root, info } = windowsWorkspace();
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
