import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import {
  isChatGitWriteRefusal,
  planChatGitWrite,
  type ChatGitWritePlan,
  type ChatGitWriteResult,
} from "./chatGitWritePlans.js";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";

// What a Chat Git write does to the person's checkout: a pull request switch and the undo of a pull
// that stopped run with hooks off and with the person's own Git configuration, never overwrite a
// file Git ignores, a rebase pull keeps Git's fork-point detection, and a start point names the
// branch the person said (#4659 review). Every test runs real Git on real temporary repositories.

const cleanup: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  isolateGitConfiguration(scratch("keiko-worktree-git-home-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) await dispose();
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** The person's own Git configuration: what `~/.gitconfig` holds, for this test only. */
function personalConfig(state: string, content: string): void {
  isolateGitConfiguration(join(state, "home"), content);
}

/** Git as the person runs it: their configuration applies, so a filter converts the files. */
function git(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd: root,
      env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    },
  ).trim();
}

function write(root: string, file: string, content: string, mode = 0o644): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

function commitFile(root: string, file: string, content: string, message: string): string {
  write(root, file, content);
  git(root, "add", "--force", file);
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

type Operation = "git.pr-checkout" | "git.pull" | "git.branch-create";

const running = new Map<string, UiHandlerDeps>();

/** The one Keiko that works on the data of a fixture; a second one on the same data is refused. */
function keikoOf(state: string): UiHandlerDeps {
  const known = running.get(state);
  if (known !== undefined) return known;
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(state, "evidence"),
    uiDbPath: join(state, "ui.db"),
    env: { KEIKO_MEMORY_DIR: join(state, "memory"), KEIKO_OS_KEYCHAIN: "off" },
  });
  running.set(state, deps);
  cleanup.unshift(async () => {
    running.delete(state);
    await deps.dispose?.();
  });
  return deps;
}

async function plan(
  fixture: Repositories,
  operation: Operation,
  args: Readonly<Record<string, unknown>>,
  capture = captureActivityLog(),
): Promise<ChatGitWritePlan> {
  const { state, root } = fixture;
  const deps = keikoOf(state);
  const planned = await planChatGitWrite(
    {
      deps: { ...deps, activityLog: capture.sink },
      workspace: contentFreeWorkspaceFor(root),
      fs: nodeWorkspaceFs,
      signal: new AbortController().signal,
      correlationId: "chat-worktree",
      current: () => true,
      run: { runId: "run", envelopeDigest: "digest" },
    },
    operation,
    args,
  );
  if (isChatGitWriteRefusal(planned)) throw new Error(`Refused: ${String(planned.reason)}`);
  return planned;
}

/** Plans the write and runs it as approved, with the authority still current. */
async function chat(
  fixture: Repositories,
  operation: Operation,
  args: Readonly<Record<string, unknown>>,
  capture = captureActivityLog(),
): Promise<ChatGitWriteResult> {
  const planned = await plan(fixture, operation, args, capture);
  return planned.run({ approvals: [], current: () => true });
}

interface Repositories {
  readonly state: string;
  readonly root: string;
  /** The bare remote the checkout's `origin` names. */
  readonly remote: string;
  /** A clone the test publishes from. */
  readonly work: string;
}

/** A remote with one commit `Base`, a clone of it to publish from and the person's checkout. */
function repositories(
  files: Readonly<Record<string, string>> = { "README.md": "base\n" },
): Repositories {
  const state = scratch("keiko-chat-worktree-");
  const work = join(state, "work");
  git(state, "init", "--quiet", "--initial-branch=main", work);
  for (const [file, content] of Object.entries(files)) write(work, file, content);
  git(work, "add", "--all");
  git(work, "commit", "--quiet", "-m", "Base");
  const remote = join(state, "remote.git");
  git(state, "clone", "--quiet", "--bare", work, remote);
  git(work, "remote", "add", "origin", remote);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", remote, root);
  settle(root);
  return { state, root, remote, work };
}

/**
 * Ages every file of a fresh checkout and refreshes the index, so none is "racily clean": a status
 * that cannot run the person's filters then still reads the checkout as unchanged, as it does for
 * a checkout made earlier.
 */
function settle(root: string): void {
  const past = new Date(Date.now() - 60_000);
  for (const file of git(root, "ls-files").split("\n")) utimesSync(join(root, file), past, past);
  git(root, "update-index", "--really-refresh");
}

/** A second clone, to move the remote on. */
function incomingClone(fixture: Repositories): string {
  const incoming = join(fixture.state, "incoming");
  git(fixture.state, "clone", "--quiet", fixture.remote, incoming);
  return incoming;
}

/** Publishes the commit the work clone is at as pull request `number`'s head. */
function publishPullRequest(fixture: Repositories, number: number): void {
  git(fixture.work, "push", "--quiet", "origin", `HEAD:refs/pull/${String(number)}/head`);
}

describe("a pull request checkout", () => {
  it("never runs a hook the pull request itself brings along", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    git(fixture.root, "config", "core.hooksPath", ".githooks");
    git(fixture.work, "switch", "--quiet", "--create", "pr");
    write(fixture.work, ".githooks/post-checkout", "#!/bin/sh\ntouch .git/hook-ran\n", 0o755);
    git(fixture.work, "add", "--all");
    git(fixture.work, "commit", "--quiet", "-m", "Pull request");
    publishPullRequest(fixture, 7);
    const result = await chat(fixture, "git.pr-checkout", { number: 7 });
    expect(result).toMatchObject({ outcome: "completed" });
    expect(git(fixture.root, "branch", "--show-current")).toBe("pull/7");
    expect(existsSync(join(fixture.root, ".githooks", "post-checkout"))).toBe(true);
    expect(existsSync(join(fixture.root, ".git", "hook-ran"))).toBe(false);
  });

  it("leaves no ref of its own behind once the branch exists", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    git(fixture.work, "switch", "--quiet", "--create", "pr");
    commitFile(fixture.work, "pr.txt", "from the pull request\n", "Pull request");
    publishPullRequest(fixture, 7);
    const result = await chat(fixture, "git.pr-checkout", { number: 7 });
    expect(result).toMatchObject({ outcome: "completed" });
    expect(git(fixture.root, "rev-parse", "HEAD")).toBe(git(fixture.work, "rev-parse", "HEAD"));
    expect(git(fixture.root, "for-each-ref", "refs/keiko/")).toBe("");
  });

  it("refuses the switch when HEAD was detached after the fetch settled", async () => {
    const prepared = (): Repositories => {
      const fixture = repositories();
      personalConfig(fixture.state, "");
      git(fixture.work, "switch", "--quiet", "--create", "pr");
      commitFile(fixture.work, "pr.txt", "from the pull request\n", "Pull request");
      publishPullRequest(fixture, 7);
      return fixture;
    };
    // The authority is asked again right before the switch; a first run counts the asks.
    let asks = 0;
    const counted = prepared();
    await (
      await plan(counted, "git.pr-checkout", { number: 7 })
    ).run({
      approvals: [],
      current: () => {
        asks += 1;
        return true;
      },
    });
    expect(git(counted.root, "branch", "--show-current")).toBe("pull/7");
    const fixture = prepared();
    const planned = await plan(fixture, "git.pr-checkout", { number: 7 });
    let seen = 0;
    const result = await planned.run({
      approvals: [],
      current: () => {
        seen += 1;
        // The last ask before the switch's own: the fetch is done and the tree is read next.
        if (seen === asks - 1) git(fixture.root, "switch", "--quiet", "--detach");
        return true;
      },
    });
    expect(result).toEqual({ outcome: "blocked", reason: "changed-since-review" });
    expect(git(fixture.root, "branch", "--list", "pull/7")).toBe("");
    expect(existsSync(join(fixture.root, "pr.txt"))).toBe(false);
  });

  it("refuses, naming why, instead of overwriting a file the person's Git ignores", async () => {
    const fixture = repositories({ ".gitignore": ".env\n", "README.md": "base\n" });
    personalConfig(fixture.state, "");
    git(fixture.work, "switch", "--quiet", "--create", "pr");
    commitFile(fixture.work, ".env", "from the pull request\n", "Pull request");
    publishPullRequest(fixture, 7);
    write(fixture.root, ".env", "the person's own settings\n");
    const result = await chat(fixture, "git.pr-checkout", { number: 7 });
    expect(result).toEqual({ outcome: "blocked", reason: "ignored-file-overwrite" });
    expect(readFileSync(join(fixture.root, ".env"), "utf8")).toBe("the person's own settings\n");
    expect(git(fixture.root, "branch", "--show-current")).toBe("main");
    expect(git(fixture.root, "branch", "--list", "pull/7")).toBe("");
  });
});

// A filter driver such as the one `git lfs install` writes into the person's own configuration.
const FILTER_CONFIG = [
  '[filter "keiko"]',
  "\tclean = sed -e 's/^SMUDGED //'",
  "\tsmudge = sed -e 's/^/SMUDGED /'",
  "\trequired = true",
  "",
].join("\n");

describe("a filtered file under the person's own configuration", () => {
  it("is written by the pull request checkout as the filter converts it", async () => {
    const state = scratch("keiko-chat-worktree-config-");
    personalConfig(state, FILTER_CONFIG);
    const fixture = repositories({ ".gitattributes": "*.bin filter=keiko\n", "asset.bin": "v1\n" });
    git(fixture.work, "switch", "--quiet", "--create", "pr");
    commitFile(fixture.work, "asset.bin", "v2\n", "Pull request");
    publishPullRequest(fixture, 7);
    expect(readFileSync(join(fixture.root, "asset.bin"), "utf8")).toBe("SMUDGED v1\n");
    const result = await chat(fixture, "git.pr-checkout", { number: 7 });
    expect(result).toMatchObject({ outcome: "completed" });
    expect(readFileSync(join(fixture.root, "asset.bin"), "utf8")).toBe("SMUDGED v2\n");
  });

  it("is restored by the undo of a pull that stopped on a conflict", async () => {
    const state = scratch("keiko-chat-worktree-config-");
    personalConfig(state, FILTER_CONFIG);
    const fixture = repositories({
      ".gitattributes": "*.bin filter=keiko\n",
      "asset.bin": "v1\n",
      "conflict.txt": "base\n",
    });
    const incoming = incomingClone(fixture);
    write(incoming, "asset.bin", "v2\n");
    commitFile(incoming, "conflict.txt", "theirs\n", "Incoming");
    git(incoming, "add", "asset.bin");
    git(incoming, "commit", "--quiet", "--amend", "--no-edit");
    git(incoming, "push", "--quiet", "origin", "main");
    commitFile(fixture.root, "conflict.txt", "ours\n", "Local");
    const result = await chat(fixture, "git.pull", { strategy: "merge" });
    expect(result).toEqual({
      outcome: "blocked",
      reason: "pull-conflicts",
      paths: ["conflict.txt"],
      pathCount: 1,
    });
    expect(existsSync(join(fixture.root, ".git", "MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(fixture.root, "conflict.txt"), "utf8")).toBe("ours\n");
  });
});

describe("a pull that stops while the person has a merge of their own going", () => {
  /** The remote's upload-pack, wrapped: the person merges and resolves while the pull's fetch waits. */
  function personMergesDuringFetch(fixture: Repositories): void {
    const script = join(fixture.state, "slow-upload-pack.sh");
    const root = fixture.root;
    write(
      fixture.state,
      "slow-upload-pack.sh",
      [
        "#!/bin/sh",
        `cd '${root}' || exit 1`,
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX",
        "git -c user.name=Person -c user.email=person@example.invalid merge --no-edit side >/dev/null 2>&1",
        "printf 'resolved by the person\\n' > person.txt",
        "git add person.txt",
        'exec git-upload-pack "$@"',
        "",
      ].join("\n"),
      0o755,
    );
    git(fixture.root, "config", "remote.origin.uploadpack", script);
  }

  it("never aborts the person's merge, and says an operation is in progress", async () => {
    const fixture = repositories({ "README.md": "base\n", "person.txt": "base\n" });
    personalConfig(fixture.state, "");
    git(fixture.root, "branch", "side");
    git(fixture.root, "switch", "--quiet", "side");
    commitFile(fixture.root, "person.txt", "side\n", "Side");
    git(fixture.root, "switch", "--quiet", "main");
    commitFile(fixture.root, "person.txt", "main\n", "Main");
    const incoming = incomingClone(fixture);
    commitFile(incoming, "remote.txt", "remote\n", "Remote");
    git(incoming, "push", "--quiet", "origin", "main");
    personMergesDuringFetch(fixture);
    const result = await chat(fixture, "git.pull", { strategy: "merge" });
    expect(result).toEqual({ outcome: "blocked", reason: "operation-in-progress" });
    // The person's merge and their resolution are exactly where they left them.
    expect(existsSync(join(fixture.root, ".git", "MERGE_HEAD"))).toBe(true);
    expect(readFileSync(join(fixture.root, "person.txt"), "utf8")).toBe("resolved by the person\n");
    expect(git(fixture.root, "diff", "--cached", "--name-only")).toBe("person.txt");
  });
});

describe("a failed fetch while the person joins the branch they already fetched", () => {
  /** The remote's upload-pack, wrapped: the person joins `origin/main` by hand, then the fetch fails. */
  function personJoinsThenFetchFails(fixture: Repositories, command: "merge" | "rebase"): void {
    write(
      fixture.state,
      "failing-upload-pack.sh",
      [
        "#!/bin/sh",
        `cd '${fixture.root}' || exit 1`,
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX",
        `git -c user.name=Person -c user.email=person@example.invalid ${command} origin/main >/dev/null 2>&1`,
        "printf 'resolved by the person\\n' > shared.txt",
        "git add shared.txt",
        "exit 1",
        "",
      ].join("\n"),
      0o755,
    );
    git(
      fixture.root,
      "config",
      "remote.origin.uploadpack",
      join(fixture.state, "failing-upload-pack.sh"),
    );
  }

  it.each(["merge", "rebase"] as const)(
    "keeps the person's own %s of the tracking branch and their hand resolution",
    async (command) => {
      const fixture = repositories({ "README.md": "base\n", "shared.txt": "base\n" });
      personalConfig(fixture.state, "");
      const incoming = incomingClone(fixture);
      commitFile(incoming, "shared.txt", "theirs\n", "Incoming");
      git(incoming, "push", "--quiet", "origin", "main");
      commitFile(fixture.root, "shared.txt", "ours\n", "Local");
      // origin/main is already ahead when the person starts their own join during Keiko's fetch.
      git(fixture.root, "fetch", "--quiet", "origin");
      personJoinsThenFetchFails(fixture, command);
      const result = await chat(fixture, "git.pull", { strategy: command });
      expect(result).toMatchObject({ outcome: "blocked", reason: "operation-in-progress" });
      const state = command === "merge" ? "MERGE_HEAD" : "rebase-merge";
      expect(existsSync(join(fixture.root, ".git", state))).toBe(true);
      expect(readFileSync(join(fixture.root, "shared.txt"), "utf8")).toBe(
        "resolved by the person\n",
      );
      expect(git(fixture.root, "diff", "--cached", "--name-only")).toBe("shared.txt");
    },
  );
});

describe("a pull whose upstream branch the remote deleted", () => {
  it("stops with its own reason and leaves the branch where it was", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    git(fixture.root, "switch", "--quiet", "--create", "feature");
    commitFile(fixture.root, "feature.txt", "feature\n", "Feature");
    git(fixture.root, "push", "--quiet", "--set-upstream", "origin", "feature");
    // The branch was merged and deleted on the remote; the checkout keeps its remote-tracking ref.
    git(fixture.work, "push", "--quiet", "origin", "--delete", "feature");
    const before = git(fixture.root, "rev-parse", "HEAD");
    const result = await chat(fixture, "git.pull", {});
    expect(result).toEqual({ outcome: "failed", reason: "upstream-branch-missing" });
    expect(git(fixture.root, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("a pull on a branch whose name is not plain ASCII", () => {
  it.each(["feature/prüfung", "fix/übersicht", "fix/#12"])(
    "shows a card the contract accepts and pulls on %s",
    async (name) => {
      const fixture = repositories();
      personalConfig(fixture.state, "");
      git(fixture.root, "switch", "--quiet", "--create", name);
      commitFile(fixture.root, "feature.txt", "feature\n", "Feature");
      git(fixture.root, "push", "--quiet", "--set-upstream", "origin", name);
      const planned = await plan(fixture, "git.pull", {});
      expect(planned.preview).toMatchObject({ branch: name, upstream: `origin/${name}` });
      const view = {
        kind: "mcp-chat-write",
        approvalId: "approval-1",
        chatId: "chat-1",
        invocationId: "invocation-1",
        configurationDigest: "c".repeat(64),
        actionDigest: "a".repeat(64),
        state: "pending",
        operation: "git.pull",
        gitWrite: { ...planned.preview, effectDigest: "d".repeat(64) },
      };
      const checked = validateChatToolWriteApprovalView(view);
      expect(checked.ok ? [] : checked.errors).not.toContain(
        "chatWriteApproval.gitWrite is invalid",
      );
      const result = await planned.run({ approvals: [], current: () => true });
      expect(result).toMatchObject({ outcome: "completed" });
    },
  );
});

describe("a pull that would overwrite a file Git ignores", () => {
  it.each(["fast-forward", "merge", "rebase"] as const)(
    "%s stops with its own reason and leaves the file",
    async (strategy) => {
      const fixture = repositories({ ".gitignore": ".env\n", "README.md": "base\n" });
      personalConfig(fixture.state, "");
      const incoming = incomingClone(fixture);
      commitFile(incoming, ".env", "from the remote\n", "Incoming");
      git(incoming, "push", "--quiet", "origin", "main");
      if (strategy !== "fast-forward") commitFile(fixture.root, "local.txt", "local\n", "Local");
      write(fixture.root, ".env", "the person's own settings\n");
      const before = git(fixture.root, "rev-parse", "HEAD");
      const args = strategy === "fast-forward" ? {} : { strategy };
      const log = captureActivityLog();
      const result = await chat(fixture, "git.pull", args, log);
      expect(result).toEqual({ outcome: "failed", reason: "ignored-file-overwrite" });
      // The run says why it stopped, body-free: the stage and the correlation, never a path.
      const [stopped] = log.withOp("git.sync.destination-pin.stopped");
      expect(stopped).toMatchObject({
        correlationId: "chat-worktree",
        errorKind: "conflict",
        extra: { stage: "ignored-file-overwrite" },
      });
      expect(JSON.stringify(stopped)).not.toContain(".env");
      expect(readFileSync(join(fixture.root, ".env"), "utf8")).toBe("the person's own settings\n");
      expect(git(fixture.root, "rev-parse", "HEAD")).toBe(before);
      expect(existsSync(join(fixture.root, ".git", "rebase-merge"))).toBe(false);
    },
  );
});

describe("a pull under the person's signing configuration", () => {
  /** A stand-in signer: it signs anything and verifies anything, like a configured GnuPG. */
  function signer(state: string): string {
    write(
      state,
      "signer.sh",
      [
        "#!/bin/sh",
        "cat >/dev/null",
        'for argument in "$@"; do',
        '  if [ "$argument" = "--verify" ]; then',
        "    echo '[GNUPG:] GOODSIG 0123456789ABCDEF Fixture'",
        "    echo 'gpg: Good signature from \"Fixture\"' >&2",
        "    exit 0",
        "  fi",
        "done",
        "printf '\\n[GNUPG:] SIG_CREATED D 1 8 00 0 0\\n' >&2",
        "printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nZml4dHVyZQ==\\n-----END PGP SIGNATURE-----\\n'",
        "",
      ].join("\n"),
      0o755,
    );
    return join(state, "signer.sh");
  }

  // #4659 review: with `log.showSignature` the read of what the replayed commits add carried each
  // commit's verification text, so the replay overwrote and then deleted the person's ignored file.
  it("a rebase stops before replaying a signed commit that adds a file the person keeps ignored", async () => {
    const fixture = repositories({ ".gitignore": "local.env\n", "README.md": "base\n" });
    const gpg = signer(fixture.state);
    personalConfig(fixture.state, `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${gpg}\n`);
    const incoming = incomingClone(fixture);
    commitFile(incoming, "incoming.txt", "incoming\n", "Incoming");
    git(incoming, "push", "--quiet", "origin", "main");
    write(fixture.root, "local.env", "committed once\n");
    git(fixture.root, "add", "--force", "local.env");
    git(fixture.root, "commit", "--quiet", "-S", "-m", "Add local.env");
    git(fixture.root, "rm", "--quiet", "--cached", "local.env");
    git(fixture.root, "commit", "--quiet", "-S", "-m", "Stop tracking local.env");
    write(fixture.root, "local.env", "the person's own settings\n");
    // Positive control: the person's own log shows the signature lines the read must not parse.
    expect(git(fixture.root, "log", "-1")).toContain("Good signature");
    const before = git(fixture.root, "rev-parse", "HEAD");
    const result = await chat(fixture, "git.pull", { strategy: "rebase" });
    expect(result).toEqual({ outcome: "failed", reason: "ignored-file-overwrite" });
    expect(readFileSync(join(fixture.root, "local.env"), "utf8")).toBe(
      "the person's own settings\n",
    );
    expect(git(fixture.root, "rev-parse", "HEAD")).toBe(before);
  });

  // #4659 review: a merge whose commit cannot be signed ends with exit 128 after it wrote the
  // index. That merge is Keiko's: it is undone, never left behind as the person's own.
  it("undoes a merge whose commit cannot be signed and leaves no merge in progress", async () => {
    const fixture = repositories({ "README.md": "base\n" });
    personalConfig(fixture.state, "");
    const incoming = incomingClone(fixture);
    commitFile(incoming, "incoming.txt", "incoming\n", "Incoming");
    git(incoming, "push", "--quiet", "origin", "main");
    git(fixture.root, "commit", "--quiet", "--allow-empty", "-m", "Local");
    write(fixture.state, "no-signer.sh", "#!/bin/sh\ncat >/dev/null\nexit 1\n", 0o755);
    personalConfig(
      fixture.state,
      `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${join(fixture.state, "no-signer.sh")}\n`,
    );
    const before = git(fixture.root, "rev-parse", "HEAD");
    const result = await chat(fixture, "git.pull", { strategy: "merge" });
    expect(result).not.toMatchObject({ reason: "operation-in-progress" });
    expect(result.outcome).toBe("failed");
    expect(existsSync(join(fixture.root, ".git", "MERGE_HEAD"))).toBe(false);
    expect(git(fixture.root, "rev-parse", "HEAD")).toBe(before);
    expect(git(fixture.root, "status", "--porcelain")).toBe("");
  });
});

describe("a rebase pull", () => {
  it("does not bring back a commit the remote removed after the branch pulled it", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    const incoming = incomingClone(fixture);
    const base = git(incoming, "rev-parse", "HEAD");
    commitFile(incoming, "dropped.txt", "dropped\n", "Dropped upstream");
    git(incoming, "push", "--quiet", "origin", "main");
    // The branch pulled the commit the remote removes afterwards.
    git(fixture.root, "pull", "--quiet", "--ff-only");
    git(incoming, "reset", "--quiet", "--hard", base);
    commitFile(incoming, "rewritten.txt", "rewritten\n", "Rewritten upstream");
    git(incoming, "push", "--quiet", "--force", "origin", "main");
    commitFile(fixture.root, "ours.txt", "ours\n", "Ours");
    // Git's own `pull --rebase`, on a copy of the same repository, is the reference history.
    const copy = join(fixture.state, "copy");
    cpSync(fixture.root, copy, { recursive: true });
    git(copy, "pull", "--quiet", "--rebase", "--no-autostash");
    const reference = git(copy, "log", "--format=%s", "main").split("\n");
    expect(reference).toEqual(["Ours", "Rewritten upstream", "Base"]);
    const result = await chat(fixture, "git.pull", { strategy: "rebase" });
    expect(result).toMatchObject({ outcome: "completed" });
    expect(git(fixture.root, "log", "--format=%s", "main").split("\n")).toEqual(reference);
  });
});

describe("a start point", () => {
  it("starts at the branch the person named when a tag has the same name", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    git(fixture.root, "switch", "--quiet", "--create", "release");
    const branchHead = commitFile(fixture.root, "release.txt", "release\n", "Release branch");
    git(fixture.root, "tag", "release", "main");
    git(fixture.root, "switch", "--quiet", "main");
    expect(git(fixture.root, "rev-parse", "release^{commit}")).not.toBe(branchHead);
    const planned = await plan(fixture, "git.branch-create", {
      branch: "feature/from-release",
      startPoint: "release",
    });
    expect(planned.preview.revision).toBe(branchHead);
  });

  it("starts at a commit named by a short id", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    const commit = commitFile(fixture.root, "next.txt", "next\n", "Next");
    git(fixture.root, "switch", "--quiet", "--detach", "HEAD~1");
    const planned = await plan(fixture, "git.branch-create", {
      branch: "feature/from-short-id",
      startPoint: commit.slice(0, 9),
    });
    expect(planned.preview.revision).toBe(commit);
  });

  it("starts at the commit a tag names, annotated or not", async () => {
    const fixture = repositories();
    personalConfig(fixture.state, "");
    const first = git(fixture.root, "rev-parse", "HEAD");
    git(fixture.root, "tag", "v1");
    commitFile(fixture.root, "next.txt", "next\n", "Next");
    git(fixture.root, "tag", "--annotate", "--message", "Second", "v2", "HEAD");
    const second = git(fixture.root, "rev-parse", "HEAD");
    const light = await plan(fixture, "git.branch-create", { branch: "from-v1", startPoint: "v1" });
    const annotated = await plan(fixture, "git.branch-create", {
      branch: "from-v2",
      startPoint: "v2",
    });
    expect(light.preview.revision).toBe(first);
    expect(annotated.preview.revision).toBe(second);
  });
});
