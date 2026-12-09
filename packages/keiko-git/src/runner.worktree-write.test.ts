import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitWorktreeWriteRunner } from "./runner.js";

// The worktree-write runner may delete the one ref a pull request checkout fetched into, and no
// other ref: it runs with the person's own configuration inside their repository.
describe("worktree-write runner ref removal", () => {
  let root = "";
  let head = "";
  const owned = `refs/keiko/pr-checkout/${"a1".repeat(12)}`;
  const options = { cwd: "", timeoutMs: 30_000, maxBytes: 64 * 1024 };

  function git(...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    }).trim();
  }

  function refExists(ref: string): boolean {
    try {
      git("rev-parse", "--verify", "--quiet", ref);
      return true;
    } catch {
      return false;
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-worktree-write-"));
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Synthetic Person",
      "-c",
      "user.email=synthetic@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "first",
    );
    head = git("rev-parse", "HEAD");
    git("update-ref", owned, head);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("deletes the checkout's own ref", async () => {
    const result = await gitWorktreeWriteRunner(["-C", root, "update-ref", "-d", owned], {
      ...options,
      cwd: root,
    });
    expect(result.exitCode).toBe(0);
    expect(refExists(owned)).toBe(false);
    expect(refExists("refs/heads/main")).toBe(true);
  });

  it.each([
    ["moving a branch", ["update-ref", "refs/heads/main", "HEAD~0"]],
    ["creating a branch", ["update-ref", "refs/heads/injected", "HEAD"]],
    ["deleting a branch", ["update-ref", "-d", "refs/heads/main"]],
    ["deleting a ref outside the checkout prefix", ["update-ref", "-d", "refs/keiko/other"]],
    [
      "a traversal under the prefix",
      ["update-ref", "-d", "refs/keiko/pr-checkout/../../heads/main"],
    ],
    ["a short checkout name", ["update-ref", "-d", "refs/keiko/pr-checkout/a1"]],
    ["reading commands from stdin", ["update-ref", "--stdin"]],
    ["a delete with an expected old value", ["update-ref", "-d", owned, head]],
  ])("refuses %s", async (_label, args) => {
    const result = await gitWorktreeWriteRunner(["-C", root, ...args], { ...options, cwd: root });
    expect(result.exitCode).toBe(128);
    expect(result.refusal).toBe("config-override");
    expect(git("rev-parse", "refs/heads/main")).toBe(head);
    expect(refExists("refs/heads/injected")).toBe(false);
    expect(refExists(owned)).toBe(true);
  });
});
