// #4673: the one bounded owner-private reader the UI server and the CLI share.
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerPrivateFileError, readOwnerPrivateFile } from "./owner-private-file.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(join(tmpdir(), "keiko-owner-private-"));
  roots.push(directory);
  return directory;
}

function privateFile(directory: string, name: string, text: string): string {
  const path = join(directory, name);
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function refusal(path: string, maxBytes = 64): unknown {
  try {
    readOwnerPrivateFile(path, { maxBytes });
  } catch (error) {
    return error instanceof OwnerPrivateFileError ? error.reason : error;
  }
  return "read";
}

describe.skipIf(process.platform === "win32")("readOwnerPrivateFile", () => {
  it("reads an owner-private regular file and answers nothing for an absent one", () => {
    const directory = root();
    expect(readOwnerPrivateFile(privateFile(directory, "a.json", "{}"), { maxBytes: 64 })).toBe(
      "{}",
    );
    expect(readOwnerPrivateFile(join(directory, "absent.json"), { maxBytes: 64 })).toBeUndefined();
  });

  it("refuses a link, a hard link, a shared file and a file over its bound", () => {
    const directory = root();
    const target = privateFile(directory, "target.json", "{}");
    const link = join(directory, "link.json");
    symlinkSync(target, link);
    expect(refusal(link)).toBe("link");
    const hard = privateFile(directory, "hard.json", "{}");
    linkSync(hard, join(directory, "hard-2.json"));
    expect(refusal(hard)).toBe("not-regular");
    const shared = privateFile(directory, "shared.json", "{}");
    chmodSync(shared, 0o644);
    expect(refusal(shared)).toBe("not-owner-private");
    expect(refusal(privateFile(directory, "large.json", "x".repeat(65)))).toBe("too-large");
    expect(refusal(privateFile(directory, "bound.json", "x".repeat(64)))).toBe("read");
  });
});
