import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkoutFiles,
  generateHelpScreenshots,
  HELP_OUTPUT_ROOT,
} from "../generate-help-screenshots.mjs";

const repoRoot = process.cwd();
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-help-screenshots-"));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const name of ["kept.txt", "deleted.txt"]) writeFileSync(join(root, name), name);
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "."], { cwd: root });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("help screenshot generator", () => {
  it("passes the working tree without files that were deleted on disk", () => {
    rmSync(join(root, "deleted.txt"));
    writeFileSync(join(root, "new-file.txt"), "new");
    expect(checkoutFiles(root).sort()).toEqual(["kept.txt", "new-file.txt"]);
  });

  it("captures in the gates image from the files of this checkout", () => {
    const capture = vi.fn();
    generateHelpScreenshots(root, capture);
    expect(capture.mock.calls.map(([, args]) => args[0])).toEqual(["build", "run"]);
    expect(capture.mock.calls[1][1].at(-1)).toBe("./docker/gates/run-help-screenshots.sh");
    expect(capture.mock.calls[1][2].split("\0").sort()).toEqual(["deleted.txt", "kept.txt"]);
  });
});

// The guides are text only (#4709): a picture in the product would go stale with every UI change.
describe("help screenshots stay out of the product", () => {
  it("ships no help picture with the UI", () => {
    expect(existsSync(join(repoRoot, "packages/keiko-ui/public/help"))).toBe(false);
  });

  it("writes to a folder that Git ignores and that belongs to the producer", () => {
    expect(HELP_OUTPUT_ROOT).toBe("tests/e2e/help-screenshots/output");
    const picture = `${HELP_OUTPUT_ROOT}/en/chat-step1.png`;
    const ignored = execFileSync("git", ["check-ignore", picture], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(ignored.trim()).toBe(picture);
    const script = readFileSync(join(repoRoot, "docker/gates/run-help-screenshots.sh"), "utf8");
    expect(script.match(/^target=.*$/gmu)).toEqual([`target=/repo/${HELP_OUTPUT_ROOT}`]);
  });
});
