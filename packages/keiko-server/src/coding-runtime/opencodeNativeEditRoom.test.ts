import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { NATIVE_EDIT_ROOM_RESERVE_BYTES, nativeEditHasRoom } from "./opencodeNativeEditRoom.js";

const RESERVE = NATIVE_EDIT_ROOM_RESERVE_BYTES;

describe("the room an edit needs on the disk", () => {
  let root: string;
  let reported: ServerDiagnosticRecord[];
  const log = {
    correlationId: "run-0123456789abcdef",
    diagnostics: { record: (event: ServerDiagnosticRecord): void => void reported.push(event) },
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-edit-room-"));
    writeFileSync(join(root, "old.txt"), "x".repeat(8_000));
    reported = [];
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const free = (bytes: number | undefined) => (): Promise<number | undefined> =>
    Promise.resolve(bytes);

  it("needs the old and the added content of an existing file, to the byte", async () => {
    const edit = { resources: ["old.txt"], patchBytes: 12_000 };
    const needed = 20_000 + RESERVE;
    expect(await nativeEditHasRoom(edit, root, log, free(needed))).toBe(true);
    expect(await nativeEditHasRoom(edit, root, log, free(needed - 1))).toBe(false);
  });

  it("asks the volume of the nearest folder that exists for a new file", async () => {
    mkdirSync(join(root, "a"));
    const asked: string[] = [];
    const edit = { resources: [join("a", "b", "c", "new.txt")], patchBytes: 10 };
    const room = await nativeEditHasRoom(edit, root, log, (folder) => {
      asked.push(folder);
      return Promise.resolve(9 + RESERVE);
    });
    expect(room).toBe(false);
    expect(asked).toEqual([join(root, "a")]);
  });

  it("counts a moved file whole, since its content is written again", async () => {
    const changes = [
      { file: "moved.txt", status: "modified" as const, patch: "rename from old.txt" },
    ];
    const edit = { resources: ["old.txt", "moved.txt"], patchBytes: 20, changes };
    expect(await nativeEditHasRoom(edit, root, log, free(8_019 + RESERVE))).toBe(false);
    expect(await nativeEditHasRoom(edit, root, log, free(8_020 + RESERVE))).toBe(true);
  });

  it("lets a deletion through on a full disk", async () => {
    const changes = [{ file: "old.txt", status: "deleted" as const, patch: "-x" }];
    const edit = { resources: ["old.txt"], patchBytes: 8_000, changes };
    expect(await nativeEditHasRoom(edit, root, log, free(0))).toBe(true);
  });

  it("refuses when one of several volumes is full", async () => {
    mkdirSync(join(root, "full"));
    const edit = { resources: ["old.txt", join("full", "new.txt")], patchBytes: 1 };
    const room = await nativeEditHasRoom(edit, root, log, (folder) =>
      Promise.resolve(folder.endsWith("full") ? 0 : 1_000_000_000),
    );
    expect(room).toBe(false);
  });

  it("goes on when the volume does not say how much is free", async () => {
    const edit = { resources: ["old.txt"], patchBytes: 1 };
    expect(await nativeEditHasRoom(edit, root, log, free(undefined))).toBe(true);
    expect(reported).toEqual([]);
  });

  it("goes on and records it, without the path, when the look itself fails", async () => {
    const edit = { resources: ["old.txt"], patchBytes: 1 };
    const failing = (): Promise<number> =>
      Promise.reject(Object.assign(new Error(`EIO ${root}`), { code: "EIO" }));
    expect(await nativeEditHasRoom(edit, root, log, failing)).toBe(true);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ correlationId: "run-0123456789abcdef" });
    expect(JSON.stringify(reported)).not.toContain(root);
  });

  it("reads the real volume by default", async () => {
    expect(await nativeEditHasRoom({ resources: ["old.txt"] }, root, log)).toBe(true);
    const beyondAnyDisk = { resources: ["old.txt"], patchBytes: Number.MAX_SAFE_INTEGER };
    expect(await nativeEditHasRoom(beyondAnyDisk, root, log)).toBe(false);
  });
});
