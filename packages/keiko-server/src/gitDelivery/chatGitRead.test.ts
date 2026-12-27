import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitEnv } from "@oscharko-dev/keiko-git";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { createConnectedFolderToolBudget } from "@oscharko-dev/keiko-workspace";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import {
  CONNECTED_FOLDER_TOOL_TURN_LIMITS,
  type ConnectedFolderToolContext,
} from "../connectedFolderTool.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { defaultGitProcessRunner, type GitProcessResult } from "@oscharko-dev/keiko-git";
import { chatGitReadAvailable, createChatGitReadTool } from "./chatGitRead.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function connectedContext(root: string, paths: readonly string[] = []): ConnectedFolderToolContext {
  return {
    invocationId: "chat-git-read-fixture",
    correlationId: "chat-git-read-proof",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    connectedFolder: {
      scope: {
        workspace: contentFreeWorkspaceFor(root),
        scopeId: "fixture",
        relativePaths: paths,
      },
      budget: createConnectedFolderToolBudget(CONNECTED_FOLDER_TOOL_TURN_LIMITS),
      recordWindow: () => undefined,
    },
  };
}

function fixture(paths: readonly string[] = []): {
  readonly root: string;
  readonly deps: UiHandlerDeps;
  readonly events: ServerLogEvent[];
  readonly call: (
    args: CatalogJsonObject,
    beforeEffect?: () => boolean,
  ) => ReturnType<ReturnType<typeof createChatGitReadTool>["execute"]>;
} {
  const state = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-git-"));
  const root = join(state, "repository");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", root], {
    env: gitEnv(),
  });
  writeFileSync(join(root, "fixture.txt"), "Synthetic local file.\n");
  const events: ServerLogEvent[] = [];
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(state, "evidence"),
    uiDbPath: join(state, "data", "ui.db"),
    env: { KEIKO_MEMORY_DIR: join(state, "memory"), KEIKO_OS_KEYCHAIN: "off" },
  });
  deps.store.createProject(root, "Fixture");
  cleanup.push(async () => {
    await deps.dispose?.();
    rmSync(state, { recursive: true, force: true });
  });
  const tool = createChatGitReadTool({
    ...deps,
    activityLog: {
      write: (event): void => {
        events.push(event);
      },
    },
  });
  const context = connectedContext(root, paths);
  return {
    root,
    deps,
    events,
    call: (args, beforeEffect = context.beforeEffect) =>
      tool.execute(args, { ...context, beforeEffect }),
  };
}

function git(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: root, encoding: "utf8", env: gitEnv() },
  ).trimEnd();
}

describe("repository-bound Chat Git reads", () => {
  it("defaults blame to the first line when the person supplies only the file", async () => {
    const { call, root } = fixture();
    git(root, "add", "--", "fixture.txt");
    git(root, "commit", "--quiet", "-m", "Add fixture");
    const expected = git(root, "rev-parse", "HEAD");
    const result = await call({ view: "blame", path: "fixture.txt" });
    expect(result.data).toMatchObject({ outcome: "observed" });
    expect(git(root, "blame", "--line-porcelain", "--", "fixture.txt")).toContain(expected);
    expect(JSON.stringify(result.data.content)).toContain(expected);
  });

  it("reports a missing diff path as an invalid request", async () => {
    const { call, events } = fixture();
    await expect(call({ view: "diff" })).resolves.toMatchObject({
      data: { outcome: "refused", reason: "invalid-request" },
      isError: true,
    });
    expect(events.find((entry) => entry.op === "chat.git.read")).toMatchObject({
      errorKind: "invalid-request",
      extra: { refusal: "invalid-request", view: "diff" },
    });
  });

  it("observes the working tree through the normal owner and logs a body-free outcome", async () => {
    const { call, root, events } = fixture();
    const setup = execFileSync("git", ["status", "--porcelain", "--", "fixture.txt"], {
      cwd: root,
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(setup).toContain("?? fixture.txt");
    const res = await call({ view: "status" });
    expect(
      res.data,
      JSON.stringify(events.map(({ op, errorKind, extra }) => ({ op, errorKind, extra }))),
    ).toMatchObject({
      outcome: "observed",
      contentTrust: "untrusted-document-text",
    });
    expect(res.data.content).toMatchObject({
      changes: [{ path: setup.trimEnd().slice(3), untracked: true }],
    });
    const event = events.find((entry) => entry.op === "chat.git.read");
    expect(event).toMatchObject({ correlationId: "chat-git-read-proof" });
    expect(JSON.stringify(event)).not.toContain("fixture.txt");
    expect(JSON.stringify(event)).not.toContain(root);
    expectActivityLogProof("chat.git.read.observed", formatActivityLogProofLine(event ?? {}));
  });

  it("routes branch, summary, remotes, history, diff and blame through native Git reads", async () => {
    const { call, root } = fixture();
    writeFileSync(join(root, "attribution.txt"), "Committed line.\n");
    git(root, "add", "--", "fixture.txt", "attribution.txt");
    git(root, "commit", "-m", "Original fixture");
    const sha = git(root, "rev-parse", "HEAD");
    git(root, "branch", "feature");
    git(root, "remote", "add", "origin", "../ordinary-remote.git");
    writeFileSync(join(root, "fixture.txt"), "Updated fixture text.\n");

    const checks: readonly [CatalogJsonObject, Readonly<Record<string, unknown>>][] = [
      [{ view: "summary" }, { branch: git(root, "branch", "--show-current") }],
      [
        { view: "branches" },
        { branches: expect.arrayContaining([expect.objectContaining({ name: "feature" })]) },
      ],
      [{ view: "remotes" }, { remotes: [expect.objectContaining({ name: "origin" })] }],
      [{ view: "history" }, { entries: [expect.objectContaining({ sha })] }],
      [
        { view: "diff", path: "fixture.txt" },
        { diff: expect.stringContaining("+Updated fixture text.") },
      ],
      [
        { view: "blame", path: "attribution.txt", startLine: 1 },
        { lines: [expect.objectContaining({ commitHash: sha })] },
      ],
    ];
    for (const [args, content] of checks) {
      expect((await call(args)).data).toMatchObject({ outcome: "observed", content });
    }
  });

  it("keeps literal percent sequences in repository path parameters", async () => {
    const { call, root } = fixture();
    const path = "fixture%20text.txt";
    writeFileSync(join(root, path), "Literal file text.\n");
    git(root, "add", "--", path);

    const result = await call({ view: "diff", path, scope: "staged" });
    const diff: unknown = expect.stringContaining("+Literal file text.");
    expect(result.data).toMatchObject({
      outcome: "observed",
      content: { diff },
    });
  });

  it("trims a large history page and preserves the next native commit", async () => {
    const { call, root } = fixture();
    git(root, "add", "--", "fixture.txt");
    for (const suffix of ["first", "second", "third"]) {
      git(root, "commit", "--allow-empty", "-m", `Fixture ${suffix} ${"x".repeat(28_000)}`);
    }
    const [newest, next] = git(root, "log", "-2", "--format=%H").split("\n");
    const result = await call({ view: "history", limit: 3 });
    expect(result.data).toMatchObject({
      outcome: "observed",
      content: { truncated: true, entries: [expect.objectContaining({ sha: newest })] },
    });
    expect(Buffer.byteLength(JSON.stringify(result.data.content), "utf8")).toBeLessThan(48_001);
    await expect(call({ view: "history", limit: 1, skip: 1 })).resolves.toMatchObject({
      data: { outcome: "observed", content: { entries: [{ sha: next }] } },
    });
  });

  // #4659 lab: on a branch without a commit the history was a bare empty list, and a model asked
  // whether the branch had any commit answered from it without the files the status view lists.
  it("states that a branch without a commit has none and points to the status view", async () => {
    const { call, root } = fixture();
    await expect(call({ view: "history" })).resolves.toMatchObject({
      data: {
        outcome: "observed",
        content: {
          entries: [],
          noCommitYet: true,
          note: "The branch has no commit yet. The status view lists its files.",
        },
      },
    });
    git(root, "add", "--", "fixture.txt");
    git(root, "commit", "-m", "Fixture");
    for (const args of [{ view: "history" }, { view: "history", skip: 1 }]) {
      const result = await call(args);
      expect(result.data).toMatchObject({ outcome: "observed" });
      expect(result.data.content).not.toHaveProperty("noCommitYet");
      expect(result.data.content).not.toHaveProperty("note");
    }
  });

  it("shortens a branch list too long for one answer instead of refusing it", async () => {
    const { call, root } = fixture();
    git(root, "add", "--", "fixture.txt");
    git(root, "commit", "-m", "Fixture");
    const head = git(root, "rev-parse", "HEAD");
    const name = (index: number): string =>
      `topic/${String(index).padStart(4, "0")}-${"b".repeat(120)}`;
    const refs = Array.from(
      { length: 600 },
      (_, index) => `create refs/heads/${name(index)} ${head}`,
    );
    execFileSync("git", ["-C", root, "update-ref", "--stdin"], {
      env: gitEnv(),
      input: `${refs.join("\n")}\n`,
    });
    const result = await call({ view: "branches" });
    expect(result.data).toMatchObject({ outcome: "observed", content: { truncated: true } });
    expect(Buffer.byteLength(JSON.stringify(result.data.content), "utf8")).toBeLessThan(48_001);
  });

  it("shortens a status too long for one answer instead of refusing it", async () => {
    const { call, root } = fixture();
    for (let index = 0; index < 700; index += 1)
      writeFileSync(join(root, `${String(index).padStart(4, "0")}-${"s".repeat(100)}.txt`), "x\n");
    const result = await call({ view: "status" });
    expect(result.data).toMatchObject({ outcome: "observed", content: { truncated: true } });
    expect(Buffer.byteLength(JSON.stringify(result.data.content), "utf8")).toBeLessThan(48_001);
  });

  it("withholds the tool on a failed repository probe and records only correlated diagnostics", async () => {
    const { deps, root } = fixture();
    const records: unknown[] = [];
    const failure = "private fixture exception text";
    const options = {
      ...deps,
      gitRouteOptions: { runner: (): Promise<never> => Promise.reject(new Error(failure)) },
      diagnostics: {
        record: (event: unknown): void => {
          records.push(event);
        },
      },
    };
    const signal = new AbortController().signal;
    await expect(chatGitReadAvailable(deps, root, "chat-git-read-proof", signal)).resolves.toBe(
      true,
    );
    await expect(chatGitReadAvailable(options, root, "chat-git-read-proof", signal)).resolves.toBe(
      false,
    );
    expect(records).toEqual([
      expect.objectContaining({ correlationId: "chat-git-read-proof", source: "chat-git-read" }),
    ]);
    expect(JSON.stringify(records)).not.toContain(failure);
  });

  it("does not disclose denied descendants when asked to diff a directory", async () => {
    const { call, root } = fixture();
    mkdirSync(join(root, "folder"));
    writeFileSync(join(root, "folder", ".env"), "SYNTHETIC_SETTING=fixture\n");
    git(root, "add", "--", "folder");
    git(root, "commit", "-m", "Original fixture");
    rmSync(join(root, "folder"), { recursive: true, force: true });
    git(root, "add", "--update", "--", "folder");

    const result = await call({ view: "diff", path: "folder", scope: "staged" });
    expect(JSON.stringify(result.data)).not.toContain("SYNTHETIC_SETTING");
    expect(result.data).toMatchObject({ outcome: "observed", content: { diff: "" } });
  });

  it("does not read the repository when only individual paths are connected", async () => {
    const { call } = fixture(["fixture.txt"]);
    await expect(call({ view: "status" })).resolves.toEqual({
      data: { outcome: "refused", reason: "authority-denied" },
      isError: true,
    });
  });

  it("withholds the result when the folder admission changes during the read", async () => {
    const { call } = fixture();
    let checks = 0;
    await expect(call({ view: "status" }, () => ++checks === 1)).resolves.toEqual({
      data: { outcome: "refused", reason: "authority-denied" },
      isError: true,
    });
  });

  it.each([
    "../outside.txt",
    ".env",
    " .env",
    "id_rsa ",
    "id_rsa",
    ".git/config",
    "folder/../../outside.txt",
  ])("refuses a diff for a denied path %s", async (path) => {
    const { call, root, events } = fixture();
    writeFileSync(join(root, ".env"), "SYNTHETIC_SETTING=fixture\n");
    writeFileSync(join(root, "id_rsa"), "synthetic file\n");
    await expect(call({ view: "diff", path })).resolves.toMatchObject({
      data: { outcome: "refused", reason: "path-denied" },
      isError: true,
    });
    const durationMs: unknown = expect.any(Number);
    expect(events.find((entry) => entry.op === "chat.git.read")).toMatchObject({
      errorKind: "authority-denied",
      extra: {
        view: "diff",
        outcome: "refused",
        refusal: "path-denied",
        durationMs,
      },
    });
  });

  it("refuses an absolute path even when Git tracks the corresponding file", async () => {
    const { call, root } = fixture();
    execFileSync("git", ["add", "--", "fixture.txt"], {
      cwd: root,
      env: gitEnv(),
    });
    await expect(
      call({ view: "diff", path: join(root, "fixture.txt"), scope: "staged" }),
    ).resolves.toMatchObject({
      data: { outcome: "refused" },
      isError: true,
    });
  });

  it("reports an unavailable repository through the structured Git read outcome", async () => {
    const { call, root, events } = fixture();
    rmSync(join(root, ".git"), { recursive: true, force: true });
    await expect(call({ view: "status" })).resolves.toMatchObject({
      data: { outcome: "unavailable" },
      isError: true,
    });
    expect(events.find((entry) => entry.op === "chat.git.read")).toMatchObject({
      correlationId: "chat-git-read-proof",
      errorKind: "unavailable",
      extra: { view: "status", outcome: "unavailable" },
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses a symlink outside the admitted root",
    async () => {
      const { call, root } = fixture();
      const outside = join(root, "..", "outside.txt");
      writeFileSync(outside, "Synthetic outside text.\n");
      symlinkSync(outside, join(root, "inside.txt"));
      await expect(
        call({ view: "blame", path: "inside.txt", startLine: 1 }),
      ).resolves.toMatchObject({
        data: { outcome: "refused" },
        isError: true,
      });
    },
  );

  // FU-1222-02.1: Git can close with exit code 0 after the runner already gave up on it. What it
  // had written by then is a part of the answer, never the answer.
  it.each(["status", "summary", "remotes", "history"] as const)(
    "never reports a %s read that ran out of time as observed",
    async (view) => {
      const { deps, root } = fixture();
      git(root, "add", "fixture.txt");
      git(root, "commit", "--quiet", "-m", "fixture");
      const subcommand = { status: "status", summary: "status", remotes: "remote", history: "log" };
      const tool = createChatGitReadTool({
        ...deps,
        gitRouteOptions: {
          runner: async (args, options): Promise<GitProcessResult> => {
            const result = await defaultGitProcessRunner(args, options);
            return args.includes(subcommand[view])
              ? { ...result, timedOut: true, truncated: true }
              : result;
          },
        },
      });

      const answer = await tool.execute({ view }, connectedContext(root));

      expect(answer).toMatchObject({ data: { outcome: "timed-out" }, isError: true });
    },
  );

  it("filters denied names from status without dropping the admitted change", async () => {
    const { call, root } = fixture();
    writeFileSync(join(root, ".env"), "SYNTHETIC_SETTING=fixture\n");
    execFileSync("git", ["add", "--", ".env"], { cwd: root, env: gitEnv() });
    const result = await call({ view: "status" });
    expect(result.data).toMatchObject({
      outcome: "observed",
      content: { changes: [{ path: "fixture.txt", untracked: true }] },
    });
    expect(JSON.stringify(result.data)).not.toContain(".env");
  });
});
