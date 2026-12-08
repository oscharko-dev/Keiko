// ADR-0128: the connection's token goes only to a configuration-isolated Git. The transfer of a
// connected clone must not see the person's global configuration (a `sslVerify=false` for a host, an
// `insteadOf` rewrite), and the files are checked out afterwards under that configuration with no
// credential and no smudge. Real Git throughout; no network.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitConnectorCheckoutRunner, createGitConnectorCloneRunner } from "./runner.js";
import type { GitProcessResult } from "./types.js";

let root: string;
let home: string;

const REMOTE = "https://git.example.test/team/app.git";

type Dispatch = Parameters<typeof createGitConnectorCloneRunner>[1];

interface Seen {
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig") },
  });
}

// The person's own global configuration: both traps of the review (#4659 finding 24).
function writePersonConfiguration(extra = ""): void {
  writeFileSync(
    join(home, ".gitconfig"),
    [
      '[http "https://git.example.test/"]',
      "\tsslVerify = false",
      '[url "git@git.example.test:"]',
      "\tinsteadOf = https://git.example.test/",
      extra,
    ].join("\n"),
  );
}

// A dispatch that runs REAL git with exactly the fixed arguments and environment the connector
// runner built, but swaps the clone for an offline probe of the effective configuration.
function probingDispatch(probeArgs: readonly string[], seen: Seen[]): Dispatch {
  return (command, args, cwd, env): ChildProcess => {
    seen.push({ args, env });
    const prefix = args.slice(0, args.indexOf("clone"));
    return spawn(command, [...prefix, ...probeArgs], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
}

async function probe(probeArgs: readonly string[], seen: Seen[] = []): Promise<GitProcessResult> {
  const run = createGitConnectorCloneRunner([], probingDispatch(probeArgs, seen));
  return await run(["clone", "--", REMOTE, join(root, "dest")], {
    cwd: root,
    maxBytes: 64 * 1024,
    timeoutMs: 30_000,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-connector-isolation-"));
  home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(root, "empty.gitconfig"), "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("connector clone transfer is configuration-isolated", () => {
  it("never sees a global sslVerify=false for the host the token goes to", async () => {
    writePersonConfiguration();
    const result = await probe(["config", "--get-urlmatch", "http.sslVerify", REMOTE]);
    // Unset (empty) or true; never the person's `false`.
    expect(result.stdout.trim()).not.toBe("false");
  });

  it("never rewrites the address through a global insteadOf", async () => {
    writePersonConfiguration();
    const result = await probe(["ls-remote", "--get-url", REMOTE]);
    expect(result.stdout.trim()).toBe(REMOTE);
  });

  it("does not follow redirects, checks nothing out and allows only https", async () => {
    const seen: Seen[] = [];
    await probe(["--version"], seen);
    const args = seen[0]?.args ?? [];
    expect(args).toContain("http.followRedirects=false");
    expect(args.indexOf("--no-checkout")).toBe(args.indexOf("clone") + 1);
    expect(seen[0]?.env.GIT_ALLOW_PROTOCOL).toBe("https");
    expect(seen[0]?.env.HOME).not.toBe(home);
  });
});

describe("connector checkout", () => {
  const CHECKOUT = ["checkout", "-f", "HEAD"];

  function transferredRepository(): string {
    const source = join(root, "source");
    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    writeFileSync(join(source, ".gitattributes"), "*.dat filter=stand\n");
    writeFileSync(join(source, "large.dat"), "pointer\n");
    writeFileSync(join(source, "readme.md"), "hello\n");
    git(source, "add", ".");
    git(source, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "i");
    const dest = join(root, "dest");
    git(root, "clone", "-q", "--no-checkout", source, dest);
    return dest;
  }

  const options = (cwd: string): { cwd: string; maxBytes: number; timeoutMs: number } => ({
    cwd,
    maxBytes: 64 * 1024,
    timeoutMs: 30_000,
  });

  it("skips a required smudge filter that would need the credential again", async () => {
    // A stand-in for Git LFS on a private repository: its smudge asks for the credential, gets
    // nothing, and fails. With `required` the whole checkout would fail.
    writePersonConfiguration('[filter "stand"]\n\tsmudge = exit 1\n\trequired = true');
    const dest = transferredRepository();
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(result.skippedFilterDrivers).toBe(1);
    expect(readFileSync(join(dest, "readme.md"), "utf8")).toBe("hello\n");
    expect(readFileSync(join(dest, "large.dat"), "utf8")).toBe("pointer\n");
  });

  it("reports no skipped driver when the person configured none", async () => {
    writePersonConfiguration("[core]\n\tautocrlf = false");
    const dest = transferredRepository();
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(result.skippedFilterDrivers).toBe(0);
    expect(existsSync(join(dest, "readme.md"))).toBe(true);
  });

  function transferredFiles(files: Readonly<Record<string, string>>, head?: string): string {
    const source = join(root, "source-files");
    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    for (const [name, content] of Object.entries(files)) writeFileSync(join(source, name), content);
    git(source, "add", ".");
    git(source, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "i");
    if (head !== undefined) git(source, "symbolic-ref", "HEAD", head);
    const dest = join(root, "dest-files");
    git(root, "clone", "-q", "--no-checkout", source, dest);
    return dest;
  }

  it("reports no skipped driver for a repository that uses none, however many are configured", async () => {
    writePersonConfiguration('[filter "lfs"]\n\tsmudge = exit 1\n\trequired = true');
    const dest = transferredFiles({ "a.bin": "x\n", "readme.md": "hello\n" });
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(result.skippedFilterDrivers).toBe(0);
  });

  it("reports a skipped driver when a checked-out path names it", async () => {
    writePersonConfiguration('[filter "lfs"]\n\tsmudge = exit 1\n\trequired = true');
    const dest = transferredFiles({ ".gitattributes": "*.bin filter=lfs\n", "a.bin": "x\n" });
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(result.skippedFilterDrivers).toBe(1);
  });

  /** More files than one plain listing holds within the checkout's 1 MiB listing bound. */
  function manyFiles(extra: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    const files: Record<string, string> = { ...extra };
    const stem = "a".repeat(200);
    for (let index = 0; index < 6000; index += 1)
      files[`${stem}-${String(index).padStart(5, "0")}.txt`] = "x\n";
    return files;
  }

  it("reports no skipped driver for a large repository that uses none", async () => {
    writePersonConfiguration('[filter "lfs"]\n\tsmudge = exit 1\n\trequired = true');
    const files = manyFiles({});
    // Positive control: the plain listing alone no longer fits the bound.
    const listed = Object.keys(files).reduce((bytes, name) => bytes + name.length + 1, 0);
    expect(listed).toBeGreaterThan(1024 * 1024);
    const dest = transferredFiles(files);
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(result.skippedFilterDrivers).toBe(0);
  });

  it("reports a skipped driver in a large repository when one path names it", async () => {
    writePersonConfiguration('[filter "lfs"]\n\tsmudge = exit 1\n\trequired = true');
    const files = manyFiles({ ".gitattributes": "*.bin filter=lfs\n", "z.bin": "x\n" });
    const dest = transferredFiles(files);
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(result.skippedFilterDrivers).toBe(1);
  });

  it("reads a driver name no pathspec can hold path by path", async () => {
    writePersonConfiguration('[filter "stand.v2"]\n\tsmudge = exit 1\n\trequired = true');
    const used = transferredFiles({ ".gitattributes": "*.bin filter=stand.v2\n", "a.bin": "x\n" });
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(used));
    expect(result).toMatchObject({ exitCode: 0, skippedFilterDrivers: 1 });
  });

  it("succeeds without a checkout when the remote HEAD names a branch it does not have", async () => {
    const dest = transferredFiles({ "readme.md": "hello\n" }, "refs/heads/gone");
    // Positive control: plain Git's own checkout of such a clone is the failure being repaired.
    expect(() => git(dest, "checkout", "--progress", "-f")).toThrow();
    const result = await createGitConnectorCheckoutRunner()(
      ["checkout", "--progress", "-f"],
      options(dest),
    );
    expect(result).toMatchObject({ exitCode: 0, skippedFilterDrivers: 0 });
    expect(result.stderr).toContain("nonexistent ref");
    expect(existsSync(join(dest, "readme.md"))).toBe(false);
  });

  it("runs no post-checkout hook, neither the repository's nor one a person's hooksPath names", async () => {
    const marker = join(root, "hook-ran");
    const hooks = join(root, "person-hooks");
    mkdirSync(hooks);
    const script = `#!/bin/sh\necho ran >> "${marker}"\n`;
    writePersonConfiguration(`[core]\n\thooksPath = ${hooks}`);
    const dest = transferredRepository();
    writeFileSync(join(hooks, "post-checkout"), script, { mode: 0o755 });
    writeFileSync(join(dest, ".git", "hooks", "post-checkout"), script, { mode: 0o755 });
    // Positive control: plain Git runs the repository's hook for the same checkout.
    git(dest, "checkout", "-q", "-f", "HEAD");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const result = await createGitConnectorCheckoutRunner()(CHECKOUT, options(dest));
    expect(result.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("never checks out a repository above a folder that has none of its own", async () => {
    // #4659: a server can print Git's "checkout failed" line; Git run in a folder without its own
    // repository would find the one around it, and `checkout -f` would discard its uncommitted work.
    const outer = transferredFiles({ "notes.txt": "committed\n" });
    git(outer, "checkout", "-q", "-f", "HEAD");
    writeFileSync(join(outer, "notes.txt"), "UNCOMMITTED WORK\n");
    const inner = join(outer, "vendor", "app");
    mkdirSync(inner, { recursive: true });
    // Positive control: plain Git in the inner folder finds the enclosing repository.
    expect(git(inner, "rev-parse", "--show-toplevel").trim()).toBe(
      git(outer, "rev-parse", "--show-toplevel").trim(),
    );
    const result = await createGitConnectorCheckoutRunner()(
      ["checkout", "--progress", "-f"],
      options(inner),
    );
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(join(outer, "notes.txt"), "utf8")).toBe("UNCOMMITTED WORK\n");
    expect(git(outer, "status", "--porcelain")).toContain("notes.txt");
  });

  it("refuses every command but checkout", async () => {
    const dest = transferredRepository();
    const result = await createGitConnectorCheckoutRunner()(["fetch"], options(dest));
    expect(result).toMatchObject({ exitCode: 128, refusal: "config-override" });
  });
});
