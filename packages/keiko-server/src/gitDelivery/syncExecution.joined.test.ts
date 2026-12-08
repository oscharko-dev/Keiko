import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSyncExecute } from "./syncExecution.js";

// A merge or rebase pull that moved the branch is reported as it ended, never as a failure its
// output only resembles (#4659 review). Real Git on real temporary repositories.

const cleanup: (() => void)[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) dispose();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, encoding: "utf8" },
  ).trim();
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

interface Repositories {
  readonly root: string;
  readonly remote: string;
  readonly incoming: string;
}

function repositories(): Repositories {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "keiko-sync-joined-")));
  cleanup.push(() => {
    rmSync(state, { recursive: true, force: true });
  });
  const home = join(state, "home");
  mkdirSync(join(home, "xdg"), { recursive: true });
  writeFileSync(join(home, ".gitconfig"), "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
  const seed = join(state, "seed");
  git(state, "init", "--quiet", "--initial-branch=main", seed);
  write(seed, "README.md", "base\n");
  git(seed, "add", "--all");
  git(seed, "commit", "--quiet", "-m", "Base");
  const remote = join(state, "remote.git");
  git(state, "clone", "--quiet", "--bare", seed, remote);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", remote, root);
  const incoming = join(state, "incoming");
  git(state, "clone", "--quiet", remote, incoming);
  return { root, remote, incoming };
}

function pin(
  f: Repositories,
  pullStrategy: "merge" | "rebase",
): Parameters<typeof runSyncExecute>[3] {
  return {
    destinationPin: {
      remoteAlias: "origin",
      url: f.remote,
      upstream: { name: "origin/main", ref: "refs/heads/main" },
      pullStrategy,
      onChanged: () => undefined,
    },
  };
}

function diverge(f: Repositories, incomingFiles: Readonly<Record<string, string>>): void {
  for (const [file, content] of Object.entries(incomingFiles)) write(f.incoming, file, content);
  git(f.incoming, "add", "--all");
  git(f.incoming, "commit", "--quiet", "-m", "Incoming");
  git(f.incoming, "push", "--quiet", "origin", "main");
  write(f.root, "local.txt", "local\n");
  git(f.root, "add", "--all");
  git(f.root, "commit", "--quiet", "-m", "Local");
}

describe("a merge or rebase pull that joined", () => {
  it.each(["merge", "rebase"] as const)(
    "is not an authentication failure because a %s names `publickey` in its files",
    async (strategy) => {
      const f = repositories();
      diverge(f, { "src/auth/publickey.ts": "export {};\n", "docs/permission denied.md": "x\n" });
      const result = await runSyncExecute("pull", f.root, undefined, pin(f, strategy));
      expect(result.outcome).toBe("succeeded");
      expect(git(f.root, "status", "--porcelain")).toBe("");
      expect(git(f.root, "log", "--format=%s", "-3")).toContain("Incoming");
    },
  );

  it("is a success when the output cap ended the run after the merge was made", async () => {
    const f = repositories();
    const files = Object.fromEntries(
      Array.from({ length: 400 }, (_unused, at) => [
        `generated/a-rather-long-directory-name/and-a-long-file-name-number-${String(at)}.txt`,
        `${String(at)}\n`,
      ]),
    );
    diverge(f, files);
    const result = await runSyncExecute("pull", f.root, undefined, {
      ...pin(f, "merge"),
      maxBytes: 4096,
    });
    expect(result.outcome).toBe("succeeded");
    expect(git(f.root, "rev-list", "--parents", "--max-count=1", "HEAD").split(" ")).toHaveLength(
      3,
    );
    expect(git(f.root, "status", "--porcelain")).toBe("");
  });

  it("still fails a pull whose fetch failed while the person committed", async () => {
    const f = repositories();
    diverge(f, { "remote.txt": "remote\n" });
    // The remote's upload-pack, wrapped: the person commits while the fetch runs, then it fails.
    const script = join(dirname(f.root), "failing-upload-pack.sh");
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        `cd '${f.root}' || exit 1`,
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX",
        "git -c user.name=Person -c user.email=person@example.invalid commit --quiet --allow-empty -m Person",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    git(f.root, "config", "remote.origin.uploadpack", script);
    const result = await runSyncExecute("pull", f.root, undefined, pin(f, "merge"));
    expect(result.outcome).not.toBe("succeeded");
    expect(git(f.root, "log", "--format=%s", "-1")).toBe("Person");
    expect(git(f.root, "log", "--format=%s", "-3")).not.toContain("Incoming");
  });

  it("still fails a pull that did not move the branch", async () => {
    const f = repositories();
    write(f.root, "README.md", "local edit\n");
    diverge(f, { "README.md": "remote edit\n" });
    const before = git(f.root, "rev-parse", "HEAD");
    const result = await runSyncExecute("pull", f.root, undefined, pin(f, "merge"));
    expect(result.outcome).not.toBe("succeeded");
    expect(git(f.root, "rev-parse", "HEAD")).toBe(before);
  });
});
