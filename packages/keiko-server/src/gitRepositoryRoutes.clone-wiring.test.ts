// #4659 N8: the clone route's REAL wiring. Nothing here replaces the credential plan: the route runs
// `planCloneCredential` against `githubConnections` supplied in the deps, so the `machine`, `connection`
// and `unavailable` plans each run, and the Git process (the machine's network runner, or a Node
// fixture behind the connection's one-use channel) is the only thing that is faked. The fakes never
// create the destination themselves; a fake that reports a finished transfer leaves what Git leaves in
// the staging folder, its own `.git`.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GitProcessOptions,
  GitProcessResult,
  GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { captureActivityLog } from "./activityLogCapture.test-support.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { CLONE_STALL_TIMEOUT_MS, createCloneRepositoryHandler } from "./gitRepositoryRoutes.js";
import { STREAMING, type RouteContext, type RouteResult } from "./routes.js";
import { createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { writeNodeExecutableFixture } from "./editor/lsp/testing/executableFixture.js";

const inspection = vi.hoisted(() => ({ inspect: vi.fn() }));
vi.mock("./github/workspaceBinding.js", () => ({
  inspectGitHubWorkspaceRemote: inspection.inspect,
}));

const machineGit = vi.hoisted(() => ({ run: vi.fn(), checkouts: [] as string[][] }));
vi.mock("@oscharko-dev/keiko-git", async (importOriginal) => {
  const original = await importOriginal<typeof import("@oscharko-dev/keiko-git")>();
  return {
    ...original,
    defaultGitNetworkProcessRunner: machineGit.run,
    // The real filter-neutralizing checkout, observed: every checkout it ran is recorded.
    createGitConnectorCheckoutRunner: (): GitProcessRunner => {
      const checkout = original.createGitConnectorCheckoutRunner();
      return (args, options) => {
        machineGit.checkouts.push([...args]);
        return checkout(args, options);
      };
    },
  };
});

const GHE_WEB_URL = "https://ghe.corp.test";
const GITHUB_URL = "https://github.com/acme/app.git";

let tmp: string;
let store: UiStore;
let sessionToken: string;
let sessionChannel: ReturnType<typeof createCodingAppSessionChannel>;

function deps(connections?: Record<string, unknown>): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: (value: unknown) => value,
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    codingAppSessionChannel: sessionChannel,
    ...(connections === undefined
      ? {}
      : { githubConnections: connections as unknown as UiHandlerDeps["githubConnections"] }),
  };
}

interface FakeResponse {
  readonly res: ServerResponse;
  readonly written: string[];
}

function fakeResponse(): FakeResponse {
  const written: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    writableFinished: false,
    writableEnded: false,
    destroyed: false,
    writeHead: (): void => undefined,
    write: (chunk: string): boolean => {
      written.push(chunk);
      return true;
    },
    end(this: { writableEnded: boolean; writableFinished: boolean }): void {
      this.writableEnded = true;
      this.writableFinished = true;
    },
  }) as unknown as ServerResponse;
  return { res, written };
}

function ctx(
  body: unknown,
  options: { readonly correlationId?: string; readonly stream?: boolean } = {},
  response: FakeResponse = fakeResponse(),
): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.headers = {
    cookie: `${APP_SESSION_COOKIE_NAME}=${sessionToken}`,
    ...(options.stream === true ? { accept: "text/event-stream" } : {}),
  };
  return {
    correlationId: options.correlationId,
    req,
    res: response.res,
    params: {},
    url: new URL("http://127.0.0.1/api/repositories/clone"),
  };
}

const publicLookup = (): Promise<readonly { readonly address: string }[]> =>
  Promise.resolve([{ address: "203.0.113.4" }]);

async function clone(
  context: RouteContext,
  handlerDeps: UiHandlerDeps,
  log = captureActivityLog().sink,
): Promise<RouteResult> {
  const outcome = await createCloneRepositoryHandler(
    undefined,
    log,
    publicLookup,
  )(context, handlerDeps);
  if (outcome === STREAMING) throw new Error("a JSON clone request must not stream");
  return outcome;
}

function gitResult(partial: Partial<GitProcessResult>): GitProcessResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
    aborted: false,
    ...partial,
  };
}

// A machine clone Git finished: the staging folder (the last argument) holds its own repository.
function transferred(
  result: GitProcessResult = gitResult({}),
): (args: string[]) => Promise<GitProcessResult> {
  return (args) => {
    mkdirSync(join(args.at(-1) ?? "", ".git"));
    return Promise.resolve(result);
  };
}

const AUTH_FAILED = gitResult({
  exitCode: 128,
  stderr: "fatal: Authentication failed for 'https://github.com/acme/app.git/'",
});

function bound(webUrl = "https://github.com"): unknown {
  return {
    kind: "bound",
    binding: {
      repository: { owner: "acme", name: "app" },
      endpoints: { webUrl },
      current: () => true,
    },
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "keiko-clone-wiring-"));
  store = createInMemoryUiStore();
  const registry = createSessionRegistry();
  sessionToken = registry.mint("local").cookieToken;
  sessionChannel = createCodingAppSessionChannel({ registry });
  inspection.inspect.mockReset();
  inspection.inspect.mockReturnValue({ kind: "unbound", reason: "no-pod" });
  machineGit.run.mockReset();
  machineGit.checkouts.length = 0;
});

afterEach(() => {
  resetServerLogger();
  rmSync(tmp, { recursive: true, force: true });
});

const entries = (): string[] => readdirSync(tmp).sort();

describe("a clone without a Pod runs on the machine's Git with its real options", () => {
  it("hands the runner the stall bound, the connection origins and no abort until cancelled", async () => {
    machineGit.run.mockImplementation(transferred());
    const listNativeSyncWebUrls = vi.fn(() => [GHE_WEB_URL]);
    const answer = await clone(
      ctx({ repositoryUrl: `${GHE_WEB_URL}/team/app.git`, destinationPath: join(tmp, "app") }),
      deps({ listNativeSyncWebUrls }),
    );
    expect(answer.status).toBe(201);
    const [args, options] = machineGit.run.mock.calls[0] as [readonly string[], GitProcessOptions];
    expect(args.slice(0, 3)).toEqual(["clone", "--progress", "--"]);
    expect(options.stallTimeoutMs).toBe(CLONE_STALL_TIMEOUT_MS);
    expect(options.githubCredentialWebUrls).toEqual([GHE_WEB_URL]);
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    expect(listNativeSyncWebUrls).toHaveBeenCalledOnce();
  });

  it("ends a github.com clone without any GitHub connection, where the machine's helpers are cleared, as needs-a-Pod", async () => {
    machineGit.run.mockResolvedValue(
      gitResult({
        exitCode: 128,
        stderr:
          "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      }),
    );
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "private") }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(answer.body).toMatchObject({ error: { code: "GIT_CLONE_PRIVATE_NEEDS_POD" } });
    expect(JSON.stringify(answer.body)).not.toContain("Username");
    const [, options] = machineGit.run.mock.calls[0] as [readonly string[], GitProcessOptions];
    expect(options.githubCredentialWebUrls).toEqual([]);
  });

  it("tells the person a refused GitHub clone needs a Pod, and a non-GitHub host just failed", async () => {
    machineGit.run.mockResolvedValue(AUTH_FAILED);
    const hinted = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "one") }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(hinted.body).toMatchObject({ error: { code: "GIT_CLONE_PRIVATE_NEEDS_POD" } });
    const plain = await clone(
      ctx({
        repositoryUrl: "https://git.corp.test/team/app.git",
        destinationPath: join(tmp, "two"),
      }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(plain.body).toMatchObject({ error: { code: "GIT_CLONE_AUTH_FAILED" } });
    expect(entries()).toEqual([]);
  });

  it("answers an outdated Pod binding with the connection sentence, never 'add it to a Pod'", async () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "no-pod", outdated: true });
    machineGit.run.mockResolvedValue(AUTH_FAILED);
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(answer).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CLONE_CONNECTION_UNAVAILABLE" } },
    });
    expect(JSON.stringify(answer.body)).toContain("out of date");
  });

  it("answers an ambiguous Pod binding with its own sentence, never 'add it to a Pod'", async () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "ambiguous" });
    machineGit.run.mockResolvedValue(AUTH_FAILED);
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(answer).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CLONE_POD_AMBIGUOUS" } },
    });
    expect(JSON.stringify(answer.body)).toContain("More than one GitHub Pod");
    expect(JSON.stringify(answer.body)).not.toContain("Add it to a GitHub Pod");
  });
});

describe("a clone inside a verified Pod runs on the connection and never on the machine", () => {
  const capture = (): string => join(tmp, "transfer.json");

  function connectionDeps(): UiHandlerDeps {
    const script = writeNodeExecutableFixture(
      tmp,
      "transfer",
      [
        'const fs = require("node:fs");',
        "fs.writeFileSync(process.env.KEIKO_TEST_CAPTURE, JSON.stringify(process.argv.slice(2)));",
        'if (fs.existsSync(process.env.KEIKO_TEST_CAPTURE + ".fail")) {',
        '  process.stderr.write("fatal: Authentication failed for the repository\\n");',
        "  process.exit(128);",
        "}",
        'if (!fs.existsSync(process.env.KEIKO_TEST_CAPTURE + ".norepo"))',
        '  require("node:child_process").execFileSync("git", ["init", "-q", process.argv.at(-1)]);',
        'process.stderr.write("warning: You appear to have cloned an empty repository.\\n");',
        "process.exit(0);",
      ].join("\n"),
    );
    const prepareFetchCredential = vi.fn(() => ({
      configArgs: ["-c", "credential.helper="],
      wrapSpawn:
        (spawnFn: (command: string, args: string[], options: object) => unknown) =>
        (_command: string, args: string[], options: { env: Record<string, string> }): unknown =>
          spawnFn(script, args, {
            ...options,
            env: { ...options.env, KEIKO_TEST_CAPTURE: capture() },
          }),
    }));
    return deps({ prepareFetchCredential, listNativeSyncWebUrls: () => [] });
  }

  it("clones the Pod's HTTPS address (also for an SSH request) with the one-use channel and no checkout", async () => {
    inspection.inspect.mockReturnValue(bound());
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: "git@github.com:acme/app", destinationPath: join(tmp, "app") }),
      connectionDeps(),
      activity.sink,
    );
    expect(answer.status).toBe(201);
    const argv = JSON.parse(readFileSync(capture(), "utf8")) as string[];
    expect(argv).toContain("--no-checkout");
    expect(argv).toContain("https://github.com/acme/app.git");
    expect(argv.some((arg) => arg.includes("git@github.com"))).toBe(false);
    expect(machineGit.run).not.toHaveBeenCalled();
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "cloned",
      connected: true,
    });
  });

  it("publishes the cloned folder with the mode a plain git clone gives it, not 0700", async () => {
    inspection.inspect.mockReturnValue(bound());
    const probe = join(tmp, "probe");
    mkdirSync(probe);
    const destination = join(tmp, "app");
    await clone(ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }), connectionDeps());
    expect(statSync(destination).mode & 0o777).toBe(statSync(probe).mode & 0o777);
  });

  it("never checks out or adds a connected transfer that left no repository", async () => {
    inspection.inspect.mockReturnValue(bound());
    writeFileSync(`${capture()}.norepo`, "");
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") }),
      connectionDeps(),
      activity.sink,
    );
    expect(answer.status).toBe(409);
    expect(machineGit.checkouts).toEqual([]);
    expect(entries().filter((name) => name.startsWith(".keiko-clone-") || name === "app")).toEqual(
      [],
    );
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "no-repository",
      connected: true,
    });
  });

  it("never falls back to the machine's credentials when the connection's clone is refused", async () => {
    inspection.inspect.mockReturnValue(bound());
    writeFileSync(`${capture()}.fail`, "");
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") }),
      connectionDeps(),
    );
    expect(answer.status).toBe(409);
    expect(machineGit.run).not.toHaveBeenCalled();
    expect(entries().filter((name) => name.startsWith(".keiko-clone-"))).toEqual([]);
  });

  it("answers GIT_CLONE_CONNECTION_UNAVAILABLE when the channel cannot be prepared, and never runs the machine's Git", async () => {
    inspection.inspect.mockReturnValue(bound());
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") }),
      deps({ listNativeSyncWebUrls: () => [] }),
      activity.sink,
    );
    expect(answer).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CLONE_CONNECTION_UNAVAILABLE" } },
    });
    expect(machineGit.run).not.toHaveBeenCalled();
    expect(entries()).toEqual([]);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "connection-unavailable",
      connected: false,
    });
  });
});

// A hermetic Git for the fixtures: no system or global configuration, no signing, C locale.
function fixtureGit(cwd: string, args: readonly string[]): void {
  const done = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      LC_ALL: "C",
    },
  });
  if (done.status !== 0) throw new Error(`fixture git ${args[0] ?? ""} failed: ${done.stderr}`);
}

const LFS_POINTER = "version https://git-lfs.github.com/spec/v1\noid sha256:00\nsize 3\n";

// A repository whose large file is tracked by the `lfs` filter, as Git LFS leaves it.
function lfsRepository(): string {
  const source = join(tmp, "source");
  mkdirSync(source);
  fixtureGit(source, ["init", "-q", "-b", "main"]);
  writeFileSync(join(source, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
  writeFileSync(join(source, "big.bin"), LFS_POINTER);
  writeFileSync(join(source, "README.md"), "hello\n");
  fixtureGit(source, ["add", "."]);
  fixtureGit(source, [
    ...["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"],
    ...["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
  ]);
  return source;
}

// What Git (LC_ALL=C) prints when the transfer finished and the checkout stopped in the filter.
const OTHER_CHECKOUT_FAILURE =
  "fatal: cannot create file README.md: Permission denied\nwarning: Clone succeeded, but checkout failed.\n";

const STOPPED_IN_FILTER = [
  "Cloning into '.keiko-clone'...",
  "Updating files:  50% (1/2)\rfatal: big.bin: smudge filter lfs failed",
  "warning: Clone succeeded, but checkout failed.",
  "You can inspect what was checked out with 'git status'",
  "and retry with 'git restore --source=HEAD :/'",
  "",
].join("\n");

// The shape Keiko's own runner receives when Git LFS is configured as a filter process but its
// program is missing (found in the UI walk of #4659): no `smudge filter ... failed` line at all.
const STOPPED_IN_FILTER_PROCESS = [
  "Cloning into '.keiko-clone'...",
  "git-lfs filter-process: git-lfs: command not found",
  "fatal: the remote end hung up unexpectedly",
  "warning: Clone succeeded, but checkout failed.",
  "You can inspect what was checked out with 'git status'",
  "and retry with 'git restore --source=HEAD :/'",
  "",
].join("\n");

describe("a machine clone whose checkout stopped in a filter driver", () => {
  // The checkout reads the person's own Git configuration. A machine with Git LFS installed names an
  // `lfs` driver there, so these tests start from a home without one.
  beforeEach(() => {
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("XDG_CONFIG_HOME", join(tmp, "xdg"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["a smudge filter that failed", STOPPED_IN_FILTER],
    ["a filter process whose program is missing", STOPPED_IN_FILTER_PROCESS],
  ])(
    "checks the transferred files out again without filters after %s and says so",
    async (_name, stderr) => {
      const source = lfsRepository();
      machineGit.run.mockImplementation((args: string[]) => {
        const staging = args.at(-1) ?? "";
        // Git transferred everything; the person's `lfs` filter has no program, and is required.
        fixtureGit(tmp, ["clone", "-q", "--no-checkout", source, staging]);
        fixtureGit(staging, ["config", "filter.lfs.smudge", "keiko-missing-lfs smudge %f"]);
        fixtureGit(staging, ["config", "filter.lfs.required", "true"]);
        return Promise.resolve(gitResult({ exitCode: 128, stderr }));
      });
      const destination = join(tmp, "app");
      const activity = captureActivityLog();
      const answer = await clone(
        ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }),
        deps({ listNativeSyncWebUrls: () => [] }),
        activity.sink,
      );
      expect(answer).toMatchObject({ status: 201, body: { notice: "filters-skipped" } });
      expect(machineGit.checkouts).toEqual([["checkout", "--progress", "-f"]]);
      expect(readFileSync(join(destination, "big.bin"), "utf8")).toBe(LFS_POINTER);
      expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("hello\n");
      const outcomes = activity.withOp("git.clone.outcome");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.status).toBe(201);
      expect(outcomes[0]?.extra).toMatchObject({
        outcome: "cloned",
        connected: false,
        filtersSkipped: true,
      });
      expect(store.listProjects()).toHaveLength(1);
    },
  );

  // Also proves that the home set above is the one the checkout reads: the same clone without this
  // file ends without a notice (next test).
  it("says files were left as pointers when the person's own Git LFS driver was skipped", async () => {
    writeFileSync(
      join(tmp, ".gitconfig"),
      '[filter "lfs"]\n\tsmudge = keiko-missing-lfs smudge %f\n\trequired = true\n',
    );
    const source = lfsRepository();
    machineGit.run.mockImplementation((args: string[]) => {
      fixtureGit(tmp, ["clone", "-q", "--no-checkout", source, args.at(-1) ?? ""]);
      return Promise.resolve(gitResult({ exitCode: 128, stderr: OTHER_CHECKOUT_FAILURE }));
    });
    const destination = join(tmp, "app");
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(answer).toMatchObject({ status: 201, body: { notice: "filters-skipped" } });
    expect(readFileSync(join(destination, "big.bin"), "utf8")).toBe(LFS_POINTER);
  });

  it("adds a clone whose second, filter-free checkout succeeds, without a filter notice", async () => {
    // The first checkout failed for a reason that is gone; no neutralized driver names a path, so
    // nothing is a pointer and the person is told nothing about filters.
    const source = lfsRepository();
    machineGit.run.mockImplementation((args: string[]) => {
      fixtureGit(tmp, ["clone", "-q", "--no-checkout", source, args.at(-1) ?? ""]);
      return Promise.resolve(gitResult({ exitCode: 128, stderr: OTHER_CHECKOUT_FAILURE }));
    });
    const destination = join(tmp, "app");
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }),
      deps({ listNativeSyncWebUrls: () => [] }),
      activity.sink,
    );
    expect(answer.status).toBe(201);
    expect(answer.body).not.toHaveProperty("notice");
    expect(machineGit.checkouts).toEqual([["checkout", "--progress", "-f"]]);
    expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("hello\n");
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "cloned",
      filtersSkipped: false,
    });
  });

  it("keeps a clone whose filter-free checkout fails again a failed clone", async () => {
    // The files were transferred, but the index is locked, so the recovery checkout fails too: its
    // own failure is the answer, and the staging folder is removed.
    const source = lfsRepository();
    machineGit.run.mockImplementation((args: string[]) => {
      const staging = args.at(-1) ?? "";
      fixtureGit(tmp, ["clone", "-q", "--no-checkout", source, staging]);
      writeFileSync(join(staging, ".git", "index.lock"), "");
      return Promise.resolve(gitResult({ exitCode: 128, stderr: OTHER_CHECKOUT_FAILURE }));
    });
    const destination = join(tmp, "app");
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(answer.status).toBe(409);
    expect(answer.body).not.toHaveProperty("notice");
    expect(machineGit.checkouts).toEqual([["checkout", "--progress", "-f"]]);
    expect(entries()).toEqual(["source"]);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("never checks out or adds an empty folder inside a repository when a server prints Git's line", async () => {
    // #4659 review: an SSH server's stderr or an HTTP `ERR` packet with a line break reaches Git's
    // stderr unprefixed. The transfer left the staging folder empty; Git run there would find the
    // repository around it and `checkout -f` would discard that repository's uncommitted work.
    const work = join(tmp, "work");
    mkdirSync(join(work, "vendor"), { recursive: true });
    fixtureGit(work, ["init", "-q", "-b", "main"]);
    writeFileSync(join(work, "notes.txt"), "committed\n");
    fixtureGit(work, ["add", "."]);
    fixtureGit(work, [
      ...["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"],
      ...["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
    ]);
    writeFileSync(join(work, "notes.txt"), "UNCOMMITTED WORK\n");
    machineGit.run.mockResolvedValue(
      gitResult({
        exitCode: 255,
        stderr: "ERR denied\nwarning: Clone succeeded, but checkout failed.\n",
      }),
    );
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(work, "vendor", "app") }),
      deps({ listNativeSyncWebUrls: () => [] }),
      activity.sink,
    );
    expect(answer.status).toBe(409);
    expect(machineGit.checkouts).toEqual([]);
    expect(readFileSync(join(work, "notes.txt"), "utf8")).toBe("UNCOMMITTED WORK\n");
    expect(readdirSync(join(work, "vendor"))).toEqual([]);
    expect(store.listProjects()).toHaveLength(0);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "failed",
      removed: true,
    });
  });

  it("never adds a folder a finished transfer left without its own repository", async () => {
    // Exit 0 is Git's word, not the folder's: a folder without `.git` is refused, not published.
    machineGit.run.mockResolvedValue(gitResult({}));
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") }),
      deps({ listNativeSyncWebUrls: () => [] }),
      activity.sink,
    );
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "GIT_CLONE_FAILED" } } });
    expect(entries()).toEqual([]);
    expect(store.listProjects()).toHaveLength(0);
    const outcome = activity.withOp("git.clone.outcome")[0];
    expect(outcome?.status).toBe(409);
    expect(outcome?.errorKind).toBe("unsafe-target");
    expect(outcome?.extra).toMatchObject({ outcome: "no-repository", removed: true });
  });

  it.each([
    [
      "a server that only claims a finished transfer",
      "remote: warning: Clone succeeded, but checkout failed.\nremote: fatal: big.bin: smudge filter lfs failed\nfatal: early EOF\n",
    ],
    [
      "a filter failure without a finished transfer",
      "fatal: big.bin: smudge filter lfs failed\nfatal: early EOF\n",
    ],
  ])("keeps %s a failed clone and checks nothing out", async (_name, stderr) => {
    machineGit.run.mockResolvedValue(gitResult({ exitCode: 128, stderr }));
    const destination = join(tmp, "app");
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(answer.status).toBe(409);
    expect(answer.body).not.toHaveProperty("notice");
    expect(machineGit.checkouts).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
    expect(store.listProjects()).toHaveLength(0);
  });
});

describe("what a failed clone leaves", () => {
  it("removes only this run's staging folder, never a destination it did not create", async () => {
    const destination = join(tmp, "app");
    machineGit.run.mockImplementation(() => {
      // Somebody else puts a folder at the destination while this clone runs and then it fails.
      mkdirSync(destination);
      writeFileSync(join(destination, "mine.txt"), "keep");
      return Promise.resolve(AUTH_FAILED);
    });
    const activity = captureActivityLog();
    const answer = await clone(
      ctx({ repositoryUrl: GITHUB_URL, destinationPath: destination }),
      deps({ listNativeSyncWebUrls: () => [] }),
      activity.sink,
    );
    expect(answer.status).toBe(409);
    expect(readdirSync(destination)).toEqual(["mine.txt"]);
    expect(entries()).toEqual(["app"]);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "failed",
      removed: true,
    });
  });
});

describe("a streamed clone", () => {
  const frames = (written: readonly string[]): string[] =>
    written.flatMap((chunk) =>
      [...chunk.matchAll(/^event: (\w+)$/gmu)].map((match) => match[1] ?? ""),
    );

  it("forwards git's progress as frames and ends a success with one result frame", async () => {
    machineGit.run.mockImplementation((args: string[], options: GitProcessOptions) => {
      options.onOutput?.("Receiving objects:  50% (1/2)\r");
      return transferred()(args);
    });
    const response = fakeResponse();
    const outcome = await createCloneRepositoryHandler(
      undefined,
      captureActivityLog().sink,
      publicLookup,
    )(
      ctx(
        { repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") },
        { stream: true },
        response,
      ),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(outcome).toBe(STREAMING);
    expect(frames(response.written)).toEqual(["progress", "result"]);
    expect(response.written.join("")).toContain('"phase":"receiving"');
  });

  it("never sends a result frame for a failed clone and keeps the correlation id on the stream's close line", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    machineGit.run.mockImplementation((_args: string[], options: GitProcessOptions) => {
      options.onOutput?.("Receiving objects:  10% (1/10)\r");
      return Promise.resolve(AUTH_FAILED);
    });
    const response = fakeResponse();
    await createCloneRepositoryHandler(
      undefined,
      captureActivityLog().sink,
      publicLookup,
    )(
      ctx(
        { repositoryUrl: GITHUB_URL, destinationPath: join(tmp, "app") },
        { stream: true, correlationId: "corr-clone-stream-1" },
        response,
      ),
      deps({ listNativeSyncWebUrls: () => [] }),
    );
    expect(frames(response.written)).toEqual(["progress", "failure"]);
    expect(response.written.join("")).toContain("GIT_CLONE_PRIVATE_NEEDS_POD");
    response.res.emit("close");
    const closed = sink.events.find((event) => event.op === "sse.stream.closed");
    expect(closed?.correlationId).toBe("corr-clone-stream-1");
    expect(entries()).toEqual([]);
  });
});
