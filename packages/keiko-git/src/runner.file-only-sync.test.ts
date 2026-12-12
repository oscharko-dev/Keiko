import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitFileOnlySyncRunner } from "./runner.js";

// A connector pull imports data already fetched into a local scratch repository. Its checkout must
// convert files exactly as the person's own `git pull` does, including a filter driver from their
// global configuration that the incoming commit first applies through `.gitattributes`.
describe("file-only sync runner checkout conversion", () => {
  let root = "";
  let home = "";
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-file-only-sync-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, ".gitconfig"),
      [
        "[user]",
        "  name = Synthetic Person",
        "  email = synthetic@example.invalid",
        "[init]",
        "  defaultBranch = main",
        '[filter "upper"]',
        "  smudge = tr a-z A-Z",
        "  clean = tr A-Z a-z",
        "",
      ].join("\n"),
    );
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(() => {
    // Assigning `undefined` would leave the string "undefined" behind where the name was unset.
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("applies the person's global smudge filter that the pulled commit introduces", async () => {
    const origin = join(root, "origin");
    const local = join(root, "local");
    git(root, "init", "-q", origin);
    writeFileSync(join(origin, "a.txt"), "plain\n");
    git(origin, "add", "a.txt");
    git(origin, "commit", "-q", "-m", "first");
    git(root, "clone", "-q", origin, local);
    writeFileSync(join(origin, ".gitattributes"), "*.txt filter=upper\n");
    writeFileSync(join(origin, "b.txt"), "converted\n");
    git(origin, "add", ".gitattributes", "b.txt");
    git(origin, "commit", "-q", "-m", "second");

    const result = await gitFileOnlySyncRunner(["-C", local, "pull", "--ff-only", origin, "main"], {
      cwd: local,
      timeoutMs: 30_000,
      maxBytes: 64 * 1024,
    });

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(local, "b.txt"), "utf8")).toBe("CONVERTED\n");
    expect(git(local, "status", "--porcelain")).toBe("");
  });
});
