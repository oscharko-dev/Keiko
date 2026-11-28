// PR #4573 review findings, proven with real Git in disposable repositories and through the real
// mutation adapter, so the production wiring (not a test double) is what the assertions see:
//   - a driver and attribute that appear after the operation read its configuration cannot run
//     while Git converts line endings, for staging and for the read-only staged-object port;
//   - the batched `hash-object -w --stdin-paths` run writes into a private object directory and a
//     batch whose objects are not the verified ones is never published;
//   - a selection of many small files holds a bounded number of bytes, with an unchanged proof.
import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeSpawnFn, type SpawnFn } from "./exec.js";
import {
  createGitStagedObjectIdPort,
  createNodeGitMutationAdapter,
  readGitIndexTreeDigest,
} from "./git-mutation-node.js";
import type { GitVerifiedCommitPrecondition } from "./git-mutation-adapter.js";
import {
  gitConversionAttributesText,
  GIT_STAGE_QUARANTINE_REQUIRED,
  GIT_STAGE_RETAINED_BYTES_BUDGET,
  gitStageHashObject,
  readGitStageCandidate,
  readGitStageFiles,
  stageExactFiles,
  type GitStageEffectContext,
  type GitStageStreamObserver,
} from "./git-stage-node.js";
import type { CommandResult } from "./types.js";

const dirs: string[] = [];
const env = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env,
    stdio: ["pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function repository(autocrlf: "true" | "false"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-stage-isolation-")));
  dirs.push(root);
  git(root, ["init", "-q", "-b", "dev"]);
  git(root, ["config", "core.autocrlf", autocrlf]);
  git(root, ["config", "user.name", "Keiko Test"]);
  git(root, ["config", "user.email", "keiko@example.test"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  return root;
}

function commitFile(root: string, name: string, text: string): void {
  writeFileSync(join(root, name), text);
  git(root, ["add", name]);
  git(root, ["commit", "-qm", `add ${name}`]);
}

function workspaceOf(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: "test",
    version: undefined,
    testFramework: "vitest",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

async function precondition(root: string): Promise<GitVerifiedCommitPrecondition> {
  const sha = git(root, ["rev-parse", "HEAD"]);
  return {
    head: { kind: "born", sha },
    stagedTreeDigest: await readGitIndexTreeDigest({ workspace: workspaceOf(root) }),
    branchName: "dev",
    baseRef: "dev",
    base: { kind: "born", sha },
  };
}

// Runs `before` once, right before the first Git process that matches, then lets it start.
function interject(
  matches: (args: readonly string[]) => boolean,
  before: () => void,
): { readonly spawn: SpawnFn; readonly fired: () => boolean } {
  let fired = false;
  return {
    fired: () => fired,
    spawn: (command, args, options): ReturnType<SpawnFn> => {
      if (!fired && matches(args)) {
        fired = true;
        before();
      }
      return nodeSpawnFn(command, args, options);
    },
  };
}

// A filter driver and the attribute that selects it, added after the staging read its configuration.
function installLateDriver(root: string, marker: string): void {
  git(root, ["config", "filter.late.clean", `touch '${marker}'; cat`]);
  git(root, ["config", "filter.late.required", "false"]);
  writeFileSync(join(root, ".gitattributes"), "a.txt filter=late\n");
}

function markerOf(root: string): string {
  const marker = join(dirname(root), `${root.split("/").pop() ?? "repo"}-driver-ran`);
  dirs.push(marker);
  return marker;
}

const liveObject = (root: string, id: string): string =>
  join(root, ".git", "objects", id.slice(0, 2), id.slice(2));
const blobId = (root: string, text: string): string =>
  git(root, ["hash-object", "--no-filters", "--stdin"], text);

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a driver and attribute added after the configuration read (#4491)", () => {
  it("never runs while the staging converts a CRLF file", async () => {
    const root = repository("true");
    commitFile(root, "a.txt", "v1\nv2\n");
    writeFileSync(join(root, "a.txt"), "v1\r\nv2\r\n");
    const marker = markerOf(root);
    const hook = interject(
      (args) => args.includes("hash-object") && args.some((arg) => arg.startsWith("--path=")),
      () => {
        installLateDriver(root, marker);
      },
    );
    const adapter = createNodeGitMutationAdapter({
      workspace: workspaceOf(root),
      processEnv: { PATH: process.env.PATH, HOME: root },
      spawn: hook.spawn,
    });

    const result = await adapter.stage({
      pathspecs: ["a.txt"],
      verified: await precondition(root),
    });

    expect(hook.fired()).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(result.outcome).toBe("succeeded");
    expect(git(root, ["rev-parse", ":a.txt"])).toBe(blobId(root, "v1\nv2\n"));
  });

  it("never runs while the read-only port settles a CRLF file", async () => {
    const root = repository("true");
    commitFile(root, "a.txt", "v1\nv2\n");
    writeFileSync(join(root, "a.txt"), "v1\r\nv2\r\n");
    const marker = markerOf(root);
    const hook = interject(
      (args) => args.includes("hash-object") && args.includes("--stdin-paths"),
      () => {
        installLateDriver(root, marker);
      },
    );
    const port = createGitStagedObjectIdPort({
      workspace: workspaceOf(root),
      processEnv: { PATH: process.env.PATH, HOME: root },
      spawn: hook.spawn,
    });

    const answer = await port([{ path: "a.txt", mode: "100644", size: 8 }]);

    expect(hook.fired()).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(answer).toEqual(new Map([["a.txt", blobId(root, "v1\nv2\n")]]));
  });

  it("still converts under the attributes the operation read, not the ones added since", async () => {
    const root = repository("false");
    commitFile(root, "a.txt", "v1\nv2\n");
    writeFileSync(join(root, ".gitattributes"), "a.txt text\n");
    writeFileSync(join(root, "a.txt"), "v1\r\nv2\r\n");
    const hook = interject(
      (args) => args.includes("hash-object") && args.includes("--stdin-paths"),
      () => {
        writeFileSync(join(root, ".gitattributes"), "a.txt -text\n");
      },
    );
    const port = createGitStagedObjectIdPort({
      workspace: workspaceOf(root),
      processEnv: { PATH: process.env.PATH, HOME: root },
      spawn: hook.spawn,
    });

    const answer = await port([{ path: "a.txt", mode: "100644", size: 8 }]);

    expect(hook.fired()).toBe(true);
    expect(answer).toEqual(new Map([["a.txt", blobId(root, "v1\nv2\n")]]));
  });
});

describe("the attribute file of an isolated conversion run", () => {
  it("names exactly one path per line and quotes every character that could end it", () => {
    const text = gitConversionAttributesText([
      { path: 'we ird"*[x]\\.txt', text: "auto", eol: "crlf" },
      { path: "a.txt", text: "unspecified", eol: "unset" },
      { path: "dir/b.txt", text: "set", eol: "lf" },
    ]);
    expect(text.split("\n")).toEqual([
      String.raw`"/we ird\"\\*\\[x]\\\\.txt" !filter !ident !working-tree-encoding !crlf text=auto eol=crlf`,
      `"/a.txt" !filter !ident !working-tree-encoding !crlf !text -eol`,
      `"/dir/b.txt" !filter !ident !working-tree-encoding !crlf text eol=lf`,
      "",
    ]);
  });

  it("refuses a value that could smuggle another attribute", () => {
    expect(() =>
      gitConversionAttributesText([{ path: "a.txt", text: "auto filter=x", eol: "lf" }]),
    ).toThrow("git-stage-attribute-unsupported");
  });
});

describe("the batched path write is quarantined (#4491)", () => {
  function plainSelection(): string {
    const root = repository("false");
    commitFile(root, "base.txt", "base\n");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "a.txt"), "alpha\n");
    writeFileSync(join(root, "b.txt"), "beta\n");
    writeFileSync(join(root, "sub", "c.txt"), "gamma\n");
    return root;
  }

  async function stageSelection(root: string, hook: ReturnType<typeof interject>): Promise<string> {
    const adapter = createNodeGitMutationAdapter({
      workspace: workspaceOf(root),
      processEnv: { PATH: process.env.PATH, HOME: root },
      spawn: hook.spawn,
    });
    const result = await adapter.stage({
      pathspecs: ["a.txt", "b.txt", "sub/c.txt"],
      verified: await precondition(root),
    });
    return result.outcome;
  }

  const isBatchWrite = (args: readonly string[]): boolean =>
    args.includes("hash-object") && args.includes("-w") && args.includes("--stdin-paths");

  it("writes the batch outside the live object store while Git reads the files", async () => {
    const root = plainSelection();
    const seen: string[] = [];
    const hook = interject(isBatchWrite, () => undefined);
    const spy: SpawnFn = (command, args, options) => {
      if (isBatchWrite(args)) seen.push(String(options.env.GIT_OBJECT_DIRECTORY));
      return hook.spawn(command, args, options);
    };
    const adapter = createNodeGitMutationAdapter({
      workspace: workspaceOf(root),
      processEnv: { PATH: process.env.PATH, HOME: root },
      spawn: spy,
    });

    const result = await adapter.stage({
      pathspecs: ["a.txt", "b.txt", "sub/c.txt"],
      verified: await precondition(root),
    });

    expect(result.outcome).toBe("succeeded");
    expect(seen.length).toBeGreaterThan(0);
    for (const directory of seen) expect(directory).toContain("incoming-keiko-");
    expect(git(root, ["rev-parse", ":a.txt"])).toBe(blobId(root, "alpha\n"));
    expect(git(root, ["rev-parse", ":sub/c.txt"])).toBe(blobId(root, "gamma\n"));
    expect(
      readdirSync(join(root, ".git", "objects")).filter((n) => n.startsWith("incoming")),
    ).toEqual([]);
  });

  it("never publishes the bytes of a small file replaced while Git reads it", async () => {
    const root = plainSelection();
    const tamperedId = blobId(root, "tampered\n");
    const hook = interject(isBatchWrite, () => {
      writeFileSync(join(root, "a.txt"), "tampered\n");
    });

    await stageSelection(root, hook);

    expect(hook.fired()).toBe(true);
    expect(existsSync(liveObject(root, tamperedId))).toBe(false);
    expect(git(root, ["rev-parse", ":a.txt"])).toBe(blobId(root, "alpha\n"));
    expect(git(root, ["rev-parse", ":b.txt"])).toBe(blobId(root, "beta\n"));
  });

  it("never publishes a file another directory supplies through a swapped parent", async () => {
    const root = plainSelection();
    const outside = join(dirname(root), `${root.split("/").pop() ?? "repo"}-outside`);
    dirs.push(outside);
    mkdirSync(outside);
    writeFileSync(join(outside, "c.txt"), "outside secret\n");
    const outsideId = blobId(root, "outside secret\n");
    const hook = interject(isBatchWrite, () => {
      renameSync(join(root, "sub"), join(root, "sub-moved"));
      symlinkSync(outside, join(root, "sub"));
    });

    await stageSelection(root, hook);

    expect(hook.fired()).toBe(true);
    expect(existsSync(liveObject(root, outsideId))).toBe(false);
    expect(git(root, ["ls-files", "--stage", "sub/c.txt"])).not.toContain(outsideId);
  });
});

describe("the bytes a selection of small files holds (#4491)", () => {
  function manySmallFiles(count: number): { root: string; paths: string[] } {
    const root = repository("false");
    const paths = Array.from({ length: count }, (_, at) => `f${String(at).padStart(3, "0")}.txt`);
    for (const path of paths) writeFileSync(join(root, path), `${path}\n`.repeat(500));
    return { root, paths };
  }

  const retained = (files: Awaited<ReturnType<typeof readGitStageFiles>>): number =>
    files.reduce((sum, file) => sum + ("bytes" in file ? file.bytes.byteLength : 0), 0);

  it("never keeps more than the budget and hands the rest to Git by path", async () => {
    const { root, paths } = manySmallFiles(60);
    const budget = 40_000;

    const files = await readGitStageFiles(root, paths, undefined, budget);

    expect(retained(files)).toBeLessThanOrEqual(budget);
    expect(files.filter((file) => !("bytes" in file)).length).toBeGreaterThan(0);
    expect(files).toHaveLength(paths.length);
    // The unbounded read (positive control) does hold every byte.
    expect(retained(await readGitStageFiles(root, paths, undefined, 10_000_000))).toBeGreaterThan(
      budget,
    );
  });

  it("proves the same content digest whatever the budget", async () => {
    const { root, paths } = manySmallFiles(60);
    const bounded: GitStageStreamObserver = { largeFileCount: 0, streamedBytes: 0 };
    const whole: GitStageStreamObserver = { largeFileCount: 0, streamedBytes: 0 };

    const small = await readGitStageCandidate(root, paths, undefined, bounded, 40_000);
    const large = await readGitStageCandidate(root, paths, undefined, whole, 10_000_000);

    expect(small).toBe(large);
    expect(bounded.largeFileCount).toBeGreaterThan(0);
    expect(whole.largeFileCount).toBe(0);
  });

  it("stages every file with the object Git itself computes when most are read by path", async () => {
    const { root, paths } = manySmallFiles(12);
    commitFile(root, "base.txt", "base\n");
    const sha = git(root, ["rev-parse", "HEAD"]);
    const context: GitStageEffectContext = {
      workspaceRoot: root,
      check: () => Promise.resolve(true),
      authorized: () => true,
      retainedBytesBudget: 10_000,
      filterDriverNames: () => Promise.resolve([]),
      indexLineBreaks: () => Promise.resolve(new Map()),
      run: (argv, stdin, indexPath, _timeout, quarantine): Promise<CommandResult> => {
        const stdout = execFileSync("git", [...argv], {
          cwd: root,
          encoding: "utf8",
          input: stdin,
          env: {
            ...env,
            ...(indexPath === undefined ? {} : { GIT_INDEX_FILE: indexPath }),
            ...(quarantine === undefined
              ? {}
              : {
                  GIT_OBJECT_DIRECTORY: quarantine.directory,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: quarantine.liveDirectory,
                }),
          },
        });
        return Promise.resolve({
          command: "git",
          args: [...argv],
          exitCode: 0,
          signal: null,
          stdout,
          stderr: "",
          durationMs: 1,
          timedOut: false,
          truncated: false,
        });
      },
    };

    const staged = await stageExactFiles(
      context,
      {
        pathspecs: paths,
        verified: {
          head: { kind: "born", sha },
          stagedTreeDigest: "unused",
          branchName: "dev",
          baseRef: "dev",
          base: { kind: "born", sha },
        },
      },
      "exact",
    );

    expect(staged).toBe(true);
    for (const path of paths)
      expect(git(root, ["rev-parse", `:${path}`])).toBe(
        git(root, ["hash-object", "--no-filters", "--", path]),
      );
  });

  it("keeps an empty file and a link inline however small the budget", async () => {
    const { root } = manySmallFiles(1);
    writeFileSync(join(root, "empty.txt"), "");
    symlinkSync("empty.txt", join(root, "link"));

    const files = await readGitStageFiles(root, ["empty.txt", "link"], undefined, 0);

    expect(files.every((file) => "bytes" in file)).toBe(true);
  });

  it("states a budget far above what a healthy selection needs", () => {
    expect(GIT_STAGE_RETAINED_BYTES_BUDGET).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });
});

describe("files read by path past the budget cost bounded Git processes (#4491)", () => {
  function countingContext(root: string, budget: number, runs: string[][]): GitStageEffectContext {
    return {
      workspaceRoot: root,
      check: () => Promise.resolve(true),
      authorized: () => true,
      retainedBytesBudget: budget,
      filterDriverNames: () => Promise.resolve([]),
      indexLineBreaks: () => Promise.resolve(new Map()),
      run: (argv, stdin, indexPath, _timeout, quarantine): Promise<CommandResult> => {
        runs.push([...argv]);
        const stdout = execFileSync("git", [...argv], {
          cwd: root,
          encoding: "utf8",
          input: stdin,
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...env,
            ...(indexPath === undefined ? {} : { GIT_INDEX_FILE: indexPath }),
            ...(quarantine === undefined
              ? {}
              : {
                  GIT_OBJECT_DIRECTORY: quarantine.directory,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: quarantine.liveDirectory,
                }),
          },
        });
        return Promise.resolve({
          command: "git",
          args: [...argv],
          exitCode: 0,
          signal: null,
          stdout,
          stderr: "",
          durationMs: 1,
          timedOut: false,
          truncated: false,
        });
      },
    };
  }

  async function stageAll(root: string, paths: string[], budget: number): Promise<string[][]> {
    const sha = git(root, ["rev-parse", "HEAD"]);
    const runs: string[][] = [];
    const staged = await stageExactFiles(
      countingContext(root, budget, runs),
      {
        pathspecs: paths,
        verified: {
          head: { kind: "born", sha },
          stagedTreeDigest: "unused",
          branchName: "dev",
          baseRef: "dev",
          base: { kind: "born", sha },
        },
      },
      "exact",
    );
    expect(staged).toBe(true);
    return runs;
  }

  it("stages 3,000 files read by path in as many processes as the inline route, with exact ids", async () => {
    const root = repository("false");
    commitFile(root, "base.txt", "base\n");
    const paths = Array.from({ length: 3000 }, (_, at) => `f${String(at).padStart(4, "0")}.txt`);
    for (const path of paths) writeFileSync(join(root, path), `${path}\n`);

    const handles = await stageAll(root, paths, 0);
    const inline = await stageAll(root, paths, GIT_STAGE_RETAINED_BYTES_BUDGET);

    expect(handles.length).toBeLessThanOrEqual(inline.length);
    expect(handles.length).toBeLessThan(40);
    expect(
      handles.filter((argv) => argv.includes("--stdin-paths") && argv.includes("-w")),
    ).toHaveLength(3);
    const listed = git(root, ["ls-files", "--stage"]).split("\n");
    expect(listed).toHaveLength(3001);
    for (const path of [paths[0] ?? "", paths[2999] ?? ""])
      expect(git(root, ["rev-parse", `:${path}`])).toBe(
        git(root, ["hash-object", "--no-filters", "--", path]),
      );
  });

  const sha256Supported = ((): boolean => {
    const probe = mkdtempSync(join(tmpdir(), "keiko-sha256-probe-"));
    dirs.push(probe);
    try {
      git(probe, ["init", "-q", "--object-format=sha256"]);
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!sha256Supported)(
    "stages files read by path in a SHA-256 repository with the ids Git computes there",
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-stage-sha256-")));
      dirs.push(root);
      git(root, ["init", "-q", "-b", "dev", "--object-format=sha256"]);
      git(root, ["config", "core.autocrlf", "false"]);
      git(root, ["config", "user.name", "Keiko Test"]);
      git(root, ["config", "user.email", "keiko@example.test"]);
      git(root, ["config", "commit.gpgsign", "false"]);
      commitFile(root, "base.txt", "base\n");
      const paths = ["a.txt", "b.txt", "c.txt"];
      for (const path of paths) writeFileSync(join(root, path), `${path} body\n`);

      const runs = await stageAll(root, paths, 0);

      expect(
        runs.filter((argv) => argv.includes("--stdin-paths") && argv.includes("-w")),
      ).toHaveLength(1);
      for (const path of paths) {
        const staged = git(root, ["rev-parse", `:${path}`]);
        expect(staged).toMatch(/^[a-f0-9]{64}$/u);
        expect(staged).toBe(git(root, ["hash-object", "--no-filters", "--", path]));
      }
    },
  );

  it("never publishes a handle file replaced while Git reads it", async () => {
    const root = repository("false");
    commitFile(root, "base.txt", "base\n");
    writeFileSync(join(root, "a.txt"), "alpha\n");
    writeFileSync(join(root, "b.txt"), "beta\n");
    const tamperedId = blobId(root, "tampered\n");
    const sha = git(root, ["rev-parse", "HEAD"]);
    const runs: string[][] = [];
    const inner = countingContext(root, 0, runs);
    const context: GitStageEffectContext = {
      ...inner,
      run: (argv, ...rest) => {
        if (argv.includes("--stdin-paths") && argv.includes("-w"))
          writeFileSync(join(root, "a.txt"), "tampered\n");
        return inner.run(argv, ...rest);
      },
    };
    await stageExactFiles(
      context,
      {
        pathspecs: ["a.txt", "b.txt"],
        verified: {
          head: { kind: "born", sha },
          stagedTreeDigest: "unused",
          branchName: "dev",
          baseRef: "dev",
          base: { kind: "born", sha },
        },
      },
      "exact",
    ).catch(() => false);

    expect(existsSync(liveObject(root, tamperedId))).toBe(false);
  });
});

describe("a write needs the transaction's quarantine (#4491)", () => {
  const unusedContext = (runs: string[][]): GitStageEffectContext => ({
    workspaceRoot: "/unused",
    check: () => Promise.resolve(true),
    authorized: () => true,
    filterDriverNames: () => Promise.resolve([]),
    indexLineBreaks: () => Promise.resolve(new Map()),
    run: (argv): Promise<CommandResult> => {
      runs.push([...argv]);
      return Promise.reject(new Error("must not run"));
    },
  });

  it.each([false, true])("refuses a write without one (conversion: %s)", async (converted) => {
    const runs: string[][] = [];
    const conversion = converted
      ? { autocrlf: "true" as const, path: "a.txt", text: "auto", eol: "unspecified" }
      : undefined;
    await expect(
      gitStageHashObject(unusedContext(runs), new Uint8Array(), true, conversion),
    ).rejects.toThrow(GIT_STAGE_QUARANTINE_REQUIRED);
    expect(runs).toEqual([]);
  });
});

describe("the private conversion directory's own failures (#4491)", () => {
  const skip = process.platform === "win32" || process.getuid?.() === 0;

  async function stageWithUnremovableSandbox(
    onCleanupIncomplete?: (report: { caller: string; directories: number }) => void,
  ): Promise<string> {
    const root = repository("true");
    commitFile(root, "a.txt", "v1\nv2\n");
    writeFileSync(join(root, "a.txt"), "v1\r\nv2\r\n");
    let locked = "";
    const spawn: SpawnFn = (command, args, options) => {
      const directory = options.env.GIT_DIR;
      if (typeof directory === "string" && directory.includes("keiko-conversion-")) {
        locked = directory;
        chmodSync(join(directory, "info"), 0o500);
      }
      return nodeSpawnFn(command, args, options);
    };
    const adapter = createNodeGitMutationAdapter({
      workspace: workspaceOf(root),
      processEnv: { PATH: process.env.PATH, HOME: root },
      spawn,
      ...(onCleanupIncomplete === undefined ? {} : { onCleanupIncomplete }),
    });
    const result = await adapter.stage({
      pathspecs: ["a.txt"],
      verified: await precondition(root),
    });
    if (locked !== "") {
      chmodSync(join(locked, "info"), 0o700);
      dirs.push(locked);
    }
    return result.outcome;
  }

  it.skipIf(skip)("reports a leftover directory through the cleanup port", async () => {
    const reports: { caller: string; directories: number }[] = [];
    const outcome = await stageWithUnremovableSandbox((report) => reports.push(report));
    expect(outcome).toBe("succeeded");
    expect(reports.length).toBeGreaterThan(0);
    expect(reports[0]).toMatchObject({ caller: "stage", directories: 1 });
  });

  it.skipIf(skip)("raises a process warning when no cleanup port is wired", async () => {
    const warnings: string[] = [];
    const listener = (warning: Error & { code?: string }): void => {
      warnings.push(warning.code ?? "");
    };
    process.on("warning", listener);
    try {
      await stageWithUnremovableSandbox();
      await vi.waitFor(() => {
        expect(warnings).toContain("KEIKO_GIT_CONVERSION_CLEANUP_UNREPORTED");
      });
    } finally {
      process.off("warning", listener);
    }
  });

  it.skipIf(process.platform === "win32")(
    "fails the staging closed, before any conversion run, when the directory cannot be created",
    async () => {
      const root = repository("true");
      commitFile(root, "a.txt", "v1\nv2\n");
      writeFileSync(join(root, "a.txt"), "v1\r\nv2\r\n");
      const converted: string[] = [];
      const spawn: SpawnFn = (command, args, options) => {
        if (args.some((arg) => arg.startsWith("--path="))) converted.push(args.join(" "));
        return nodeSpawnFn(command, args, options);
      };
      const adapter = createNodeGitMutationAdapter({
        workspace: workspaceOf(root),
        processEnv: { PATH: process.env.PATH, HOME: root },
        spawn,
      });
      const verified = await precondition(root);
      const previous = process.env.TMPDIR;
      process.env.TMPDIR = join(root, "no", "such", "directory");
      try {
        const result = await adapter.stage({ pathspecs: ["a.txt"], verified });
        expect(result.outcome).toBe("failed");
        expect(result.errorCode).toBe("internal-error");
      } finally {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
      }
      expect(converted).toEqual([]);
      expect(git(root, ["rev-parse", ":a.txt"])).toBe(blobId(root, "v1\nv2\n"));
    },
  );
});
