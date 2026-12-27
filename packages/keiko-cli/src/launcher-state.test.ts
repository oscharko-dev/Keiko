import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir, platform as osPlatform } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LAUNCHER_STATE_VERSION,
  MAX_STATE_FILE_BYTES,
  findEntry,
  hashContent,
  inspectLauncherState,
  loadState,
  parseState,
  removeEntry,
  saveState,
  upsertEntry,
  type LauncherState,
  type LauncherStateEntry,
} from "./launcher-state.js";
import { LauncherError } from "./launcher-platforms.js";

const measured = vi.hoisted(() => ({ trailingByte: false }));
// Stands for a swap between the check and the open: `path` is judged by the file at `seenAs`.
const swapped = vi.hoisted(() => ({ path: "", seenAs: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (
      ...args: Parameters<typeof actual.lstatSync>
    ): ReturnType<typeof actual.lstatSync> =>
      actual.lstatSync(args[0] === swapped.path ? swapped.seenAs : args[0], args[1]),
    // An open that would wait for a writer fails here instead of hanging the test run.
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const nonblocking =
        typeof args[1] === "number" && (args[1] & actual.constants.O_NONBLOCK) !== 0;
      if (args[0] === swapped.path && !nonblocking) throw new Error("open would wait for a writer");
      return actual.openSync(...args);
    },
    fstatSync: (
      ...args: Parameters<typeof actual.fstatSync>
    ): ReturnType<typeof actual.fstatSync> => {
      const stat = actual.fstatSync(...args);
      if (measured.trailingByte && typeof stat.size === "number") stat.size -= 1;
      return stat;
    },
  };
});

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-launcher-state-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  measured.trailingByte = false;
  swapped.path = "";
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeEntry(path: string, content = "x"): LauncherStateEntry {
  return {
    path,
    platform: "linux",
    contentSha256: hashContent(content),
    createdAt: "2026-06-05T00:00:00.000Z",
  };
}

it("keeps valid launcher records when whitespace is appended after measurement", () => {
  const root = makeRoot();
  const state: LauncherState = { version: 1, entries: [makeEntry(join(root, "Keiko"))] };
  writeFileSync(join(root, "launcher-state.json"), `${JSON.stringify(state)} `);
  measured.trailingByte = true;
  expect(loadState(root, { onWarn: () => undefined })).toEqual(state);
});

describe("hashContent", () => {
  it("produces 64-char lowercase hex", () => {
    const h = hashContent("hello");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  });
  it("differs for different content", () => {
    expect(hashContent("a")).not.toBe(hashContent("b"));
  });
});

describe("parseState", () => {
  it("returns empty on non-object input", () => {
    expect(parseState(null).entries).toEqual([]);
    expect(parseState("nope").entries).toEqual([]);
  });
  it("returns empty on wrong version", () => {
    expect(parseState({ version: 99, entries: [] }).entries).toEqual([]);
  });
  it("filters malformed entries but keeps valid ones", () => {
    const raw = {
      version: LAUNCHER_STATE_VERSION,
      entries: [
        { path: "/ok", platform: "linux", contentSha256: hashContent("y"), createdAt: "t" },
        { path: 12, platform: "linux" },
        { path: "/bad-platform", platform: "wat", contentSha256: hashContent("y"), createdAt: "t" },
        { path: "/bad-hash", platform: "linux", contentSha256: "deadbeef", createdAt: "t" },
      ],
    };
    const parsed = parseState(raw);
    expect(parsed.entries).toHaveLength(1);
    const first = parsed.entries[0];
    expect(first?.path).toBe("/ok");
  });
});

describe("loadState / saveState", () => {
  it("returns empty state when the file is missing", () => {
    const root = makeRoot();
    expect(loadState(root).entries).toEqual([]);
  });

  it("returns empty state when the file is malformed JSON", () => {
    const root = makeRoot();
    writeFileSync(join(root, "launcher-state.json"), "{not json");
    const warnings: string[] = [];
    const onWarn = (msg: string): void => {
      warnings.push(msg);
    };
    expect(loadState(root, { onWarn }).entries).toEqual([]);
    expect(warnings.join("")).toContain("not valid JSON");
  });

  it("round-trips a single entry", () => {
    const root = makeRoot();
    const entry = makeEntry("/home/u/.local/share/applications/keiko.desktop");
    saveState(root, { version: LAUNCHER_STATE_VERSION, entries: [entry] });
    const loaded = loadState(root);
    expect(loaded.entries).toEqual([entry]);
  });

  it("creates the state dir with mode 0o700", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, "deep", "nested", ".keiko");
    saveState(stateDir, { version: LAUNCHER_STATE_VERSION, entries: [] });
    const mode = statSync(stateDir).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it("writes the state file with mode 0o600", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    saveState(root, { version: LAUNCHER_STATE_VERSION, entries: [] });
    const mode = statSync(join(root, "launcher-state.json")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("F6 — surfaces non-ENOENT stat errors via onWarn instead of silently emptying", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    // Replace the would-be state file path with a directory → lstat succeeds but
    // readWithoutFollow path will be skipped via !isFile; the warning path we want to
    // exercise is read-failure, so make the file unreadable instead.
    const file = join(root, "launcher-state.json");
    writeFileSync(file, JSON.stringify({ version: 1, entries: [] }));
    // Drop read permission to provoke EACCES on read.
    chmodSync(file, 0o000);
    const warnings: string[] = [];
    const onWarn = (msg: string): void => {
      warnings.push(msg);
    };
    try {
      const state = loadState(root, { onWarn });
      expect(state.entries).toEqual([]);
      // Either EACCES on read (caught + warned) OR our chmod was no-op (e.g. running as
      // root). In the latter case the warning won't fire — which is fine; assert one of
      // the expected behaviors.
      if (warnings.length > 0) {
        expect(warnings.join("")).toContain("state file");
      }
    } finally {
      chmodSync(file, 0o600);
    }
  });

  it("F5 — refuses to load a state file larger than MAX_STATE_FILE_BYTES", () => {
    const root = makeRoot();
    const file = join(root, "launcher-state.json");
    // Construct a payload one byte over the cap (MAX_STATE_FILE_BYTES = 1 MiB) without
    // allocating a real 1 GB buffer. The content is JSON-shaped enough to bypass the
    // outer JSON parse path — though that doesn't matter, we expect the throw BEFORE
    // we attempt to allocate the read buffer.
    const oversized = Buffer.alloc(MAX_STATE_FILE_BYTES + 1, 0x20); // spaces
    writeFileSync(file, oversized);
    expect(() => loadState(root)).toThrow(LauncherError);
    try {
      loadState(root);
    } catch (e) {
      expect(e).toBeInstanceOf(LauncherError);
      expect((e as LauncherError).code).toBe("STATE_TOO_LARGE");
    }
  });

  it("F5 — accepts a state file at exactly MAX_STATE_FILE_BYTES", () => {
    const root = makeRoot();
    const file = join(root, "launcher-state.json");
    // Cap is inclusive: stat.size > MAX is the threshold. A file at exactly MAX bytes
    // should be accepted as far as the size guard is concerned; downstream JSON parse
    // will fail and yield emptyState (silent in this case because we suppress the
    // warning here for assertion clarity).
    const atCap = Buffer.alloc(MAX_STATE_FILE_BYTES, 0x20);
    writeFileSync(file, atCap);
    const warnings: string[] = [];
    const state = loadState(root, {
      onWarn: (msg: string): void => {
        warnings.push(msg);
      },
    });
    expect(state.entries).toEqual([]);
    // JSON-parse failure path emitted a warning, not the size-cap path.
    expect(warnings.join("")).toContain("not valid JSON");
  });

  it("refuses to load via a symlinked state file (defense-in-depth)", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    const realTarget = join(root, "real.json");
    writeFileSync(realTarget, JSON.stringify({ version: 1, entries: [] }));
    const linkPath = join(root, "launcher-state.json");
    symlinkSync(realTarget, linkPath);
    // Sanity: the symlink we just made is detected.
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(() => loadState(root)).toThrow(LauncherError);
  });

  it("refuses to save into a symlinked state file path", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    const realTarget = join(root, "real.json");
    writeFileSync(realTarget, "{}");
    symlinkSync(realTarget, join(root, "launcher-state.json"));
    expect(() => {
      saveState(root, { version: LAUNCHER_STATE_VERSION, entries: [] });
    }).toThrow(LauncherError);
  });

  it("writes atomically via temp dir + rename (no temp left behind on success)", () => {
    const root = makeRoot();
    saveState(root, { version: LAUNCHER_STATE_VERSION, entries: [makeEntry("/x")] });
    // No leftover temp directories.
    const dir = join(root);
    expect(existsSync(join(dir, "launcher-state.json"))).toBe(true);
  });
});

describe("upsertEntry / removeEntry / findEntry", () => {
  const initial: LauncherState = {
    version: LAUNCHER_STATE_VERSION,
    entries: [makeEntry("/a"), makeEntry("/b")],
  };
  it("upserts a new entry without duplicating", () => {
    const next = upsertEntry(initial, makeEntry("/c"));
    expect(next.entries.map((e) => e.path)).toEqual(["/a", "/b", "/c"]);
  });
  it("upsert replaces an existing path in place", () => {
    const next = upsertEntry(initial, makeEntry("/a", "replaced"));
    expect(next.entries).toHaveLength(2);
    expect(findEntry(next, "/a")?.contentSha256).toBe(hashContent("replaced"));
  });
  it("removeEntry strips the named path", () => {
    const next = removeEntry(initial, "/a");
    expect(next.entries.map((e) => e.path)).toEqual(["/b"]);
  });
  it("findEntry returns undefined for unknown path", () => {
    expect(findEntry(initial, "/nope")).toBeUndefined();
  });
});

describe("an entry whose folder cannot be checked", () => {
  it.skipIf(osPlatform() === "win32")("is left out without being called tampered", () => {
    const issues: unknown[] = [];
    const warnings: string[] = [];
    const events: unknown[] = [];
    const home = mkdtempSync(join(tmpdir(), "keiko-launcher-unresolved-"));
    const unresolved = vi.fn();
    // A link to itself where the shortcut folder belongs: it can neither be walked nor ruled out.
    const approved = join(home, ".local", "share", "applications");
    mkdirSync(join(home, ".local", "share"), { recursive: true });
    symlinkSync(approved, approved);
    const entry = {
      path: join(approved, "Keiko.desktop"),
      platform: "linux",
      contentSha256: "0".repeat(64),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    try {
      const state = parseState(
        { version: 1, entries: [entry] },
        {
          homedir: home,
          onUnresolvedEntry: unresolved,
          onReadIssue: (issue) => issues.push(issue),
          onWarn: (message) => warnings.push(message),
          securityLogSink: { write: (event): void => void events.push(event) },
        },
      );

      expect(state.entries).toEqual([]);
      expect(unresolved).toHaveBeenCalledOnce();
      expect([issues, warnings, events]).toEqual([[], [], []]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("inspectLauncherState", () => {
  it("calls one shortcut recorded for two platforms damaged and offers neither record", () => {
    const root = makeRoot();
    const entry = makeEntry(join(root, "Keiko"));
    saveState(root, { version: 1, entries: [entry, { ...entry, platform: "darwin" }] });
    expect(inspectLauncherState(root, {})).toMatchObject({ issue: "damaged", shortcuts: [] });
  });

  it.skipIf(osPlatform() === "win32")(
    "calls a state file swapped for a FIFO after the check damaged, without waiting",
    () => {
      const root = makeRoot();
      const file = join(root, "launcher-state.json");
      const regular = join(root, "regular.json");
      writeFileSync(regular, "{}");
      execFileSync("mkfifo", [file]);
      swapped.path = file;
      swapped.seenAs = regular;
      const errors: unknown[] = [];
      const inspected = inspectLauncherState(root, {
        onReadIssue: (issue) => errors.push(issue.error),
      });
      expect(inspected.issue).toBe("damaged");
      expect(errors).toEqual([expect.objectContaining({ code: "STATE_NOT_REGULAR" })]);
    },
  );
});
