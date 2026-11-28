import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LAUNCH_FAILURE_NOTE_ENV,
  LAUNCH_FAILURE_REASONS,
  writeLaunchFailureNote,
} from "./launch-failure-note.js";

const created: string[] = [];

afterEach(() => {
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true });
});

// The launcher names its note inside the temporary directory, and the CLI honors only that folder:
// a test note lives there too, under a unique number.
function notePath(): string {
  const path = join(tmpdir(), `keiko-launch-note-${String(Math.floor(Math.random() * 1e9))}.txt`);
  created.push(path);
  return path;
}

describe("the failure note for the native launcher", () => {
  it("writes only the closed reason token for a start the launcher began", () => {
    const path = notePath();

    const result = writeLaunchFailureNote(
      { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
      "health-timeout",
    );

    expect(result).toBe("written");
    expect(readFileSync(path, "utf8")).toBe("health-timeout");
  });

  it("adds only the closed policy flag while retaining the original failure reason", () => {
    const path = notePath();
    expect(
      writeLaunchFailureNote(
        { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
        "port-in-use",
        true,
      ),
    ).toBe("written");
    expect(readFileSync(path, "utf8")).toBe("port-in-use\nsmart-app-control=on");
  });

  it.each([
    ["no double-click marker", { [LAUNCH_FAILURE_NOTE_ENV]: "/tmp/keiko-launch-note-1.txt" }],
    ["a marker that is not exactly 1", { KEIKO_PORTABLE_UI_LAUNCH: "true" }],
    ["no note path", { KEIKO_PORTABLE_UI_LAUNCH: "1" }],
    ["an empty note path", { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: "" }],
  ] as const)("is not requested with %s", (_label, env) => {
    expect(writeLaunchFailureNote(env, "launch-error")).toBe("not-requested");
  });

  it.each([
    ["a relative path", "keiko-launch-note-4711.txt"],
    ["another file name", "/tmp/something-else.txt"],
    ["a name that only ends like the note", "/tmp/xkeiko-launch-note-4711.txt"],
    ["a non-numeric id", "/tmp/keiko-launch-note-abc.txt"],
    ["a path through a parent", "/tmp/../etc/keiko-launch-note-1.txt"],
  ] as const)("refuses %s without writing anything", (_label, path) => {
    expect(() =>
      writeLaunchFailureNote(
        { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
        "launch-error",
      ),
    ).toThrow("not the launcher's own");
  });

  it("never overwrites a file that exists: the launcher removes its own before the child starts", () => {
    const path = notePath();
    writeFileSync(path, "planted");

    expect(() =>
      writeLaunchFailureNote(
        { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
        "launch-error",
      ),
    ).toThrow();
    expect(readFileSync(path, "utf8")).toBe("planted");
  });

  // #4358 head C: the note is honored only inside the temporary directory the launcher names.
  it("refuses a well-named note outside the temporary directory, and in a folder below it", () => {
    const below = mkdtempSync(join(tmpdir(), "keiko-note-below-"));
    created.push(below);
    const outside = mkdtempSync(join(process.cwd(), ".keiko-note-outside-"));
    created.push(outside);

    for (const folder of [below, outside]) {
      const path = join(folder, "keiko-launch-note-4711.txt");
      expect(() =>
        writeLaunchFailureNote(
          { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
          "launch-error",
        ),
      ).toThrow("not the launcher's own");
      expect(existsSync(path)).toBe(false);
    }
  });

  // GetTempPathW (the launcher) takes TMP first, os.tmpdir() (the CLI) takes TEMP first: with the two
  // set to different folders the launcher's note must still be honored, in either of them.
  it("honors the note in the folder of TMP and in the folder of TEMP when they differ", () => {
    const tmpFolder = mkdtempSync(join(tmpdir(), "keiko-note-tmp-"));
    const tempFolder = mkdtempSync(join(tmpdir(), "keiko-note-temp-"));
    const third = mkdtempSync(join(tmpdir(), "keiko-note-third-"));
    created.push(tmpFolder, tempFolder, third);
    const env = { KEIKO_PORTABLE_UI_LAUNCH: "1", TMP: tmpFolder, TEMP: tempFolder };

    for (const folder of [tmpFolder, tempFolder]) {
      const path = join(folder, "keiko-launch-note-4711.txt");
      expect(
        writeLaunchFailureNote({ ...env, [LAUNCH_FAILURE_NOTE_ENV]: path }, "port-in-use"),
      ).toBe("written");
      expect(readFileSync(path, "utf8")).toBe("port-in-use");
    }
    // a third folder is still refused, and so is the name that only lives below one of them
    expect(() =>
      writeLaunchFailureNote(
        { ...env, [LAUNCH_FAILURE_NOTE_ENV]: join(third, "keiko-launch-note-4711.txt") },
        "port-in-use",
      ),
    ).toThrow("not the launcher's own");
    const below = join(tmpFolder, "below");
    mkdirSync(below);
    expect(() =>
      writeLaunchFailureNote(
        { ...env, [LAUNCH_FAILURE_NOTE_ENV]: join(below, "keiko-launch-note-4711.txt") },
        "port-in-use",
      ),
    ).toThrow("not the launcher's own");
  });

  it("reads the variable names case-insensitively, as Windows spells them", () => {
    const folder = mkdtempSync(join(tmpdir(), "keiko-note-lower-"));
    created.push(folder);
    const path = join(folder, "keiko-launch-note-4711.txt");

    expect(
      writeLaunchFailureNote(
        { KEIKO_PORTABLE_UI_LAUNCH: "1", Tmp: folder, [LAUNCH_FAILURE_NOTE_ENV]: path },
        "launch-error",
      ),
    ).toBe("written");
  });

  it("writes nothing into a folder that does not exist", () => {
    const path = join(tmpdir(), "keiko-no-such-folder-4358", "keiko-launch-note-1.txt");

    expect(() =>
      writeLaunchFailureNote(
        { KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
        "launch-error",
      ),
    ).toThrow();
    expect(existsSync(path)).toBe(false);
  });

  // The native parser admits at most 31 lowercase letters and hyphens for the reason.
  it("keeps every reason inside what the launcher reads", () => {
    for (const reason of LAUNCH_FAILURE_REASONS) {
      expect(reason).toMatch(/^[a-z-]{1,31}$/u);
    }
    expect(new Set(LAUNCH_FAILURE_REASONS).size).toBe(LAUNCH_FAILURE_REASONS.length);
  });

  it("keeps every produced policy note within the native reader's actual bound", () => {
    const header = readFileSync(
      new URL("../../../native/portable-launcher/keiko-portable-launch-failure.h", import.meta.url),
      "utf8",
    );
    const cap = Number(/#define KEIKO_LAUNCH_FAILURE_NOTE_CAP (\d+)u/u.exec(header)?.[1]);
    expect(cap).toBeGreaterThan(0);
    const directory = mkdtempSync(join(tmpdir(), "keiko-policy-notes-"));
    created.push(directory);
    for (const [index, reason] of LAUNCH_FAILURE_REASONS.entries()) {
      const path = join(directory, `keiko-launch-note-${String(index)}.txt`);
      writeLaunchFailureNote(
        { TMP: directory, KEIKO_PORTABLE_UI_LAUNCH: "1", [LAUNCH_FAILURE_NOTE_ENV]: path },
        reason,
        true,
      );
      expect(readFileSync(path).byteLength).toBeLessThan(cap);
    }
  });
});
