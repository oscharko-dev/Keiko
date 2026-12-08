// #4659 N8: the clone route's REAL wiring. Nothing here replaces the credential plan: the route runs
// `planCloneCredential` against `githubConnections` supplied in the deps, so the `machine`, `connection`
// and `unavailable` plans each run, and the Git process (the machine's network runner, or a Node
// fixture behind the connection's one-use channel) is the only thing that is faked. The fakes never
// create the destination themselves.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitProcessOptions, GitProcessResult } from "@oscharko-dev/keiko-git";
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

const machineGit = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@oscharko-dev/keiko-git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-git")>()),
  defaultGitNetworkProcessRunner: machineGit.run,
}));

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
});

afterEach(() => {
  resetServerLogger();
  rmSync(tmp, { recursive: true, force: true });
});

const entries = (): string[] => readdirSync(tmp).sort();

describe("a clone without a Pod runs on the machine's Git with its real options", () => {
  it("hands the runner the stall bound, the connection origins and no abort until cancelled", async () => {
    machineGit.run.mockResolvedValue(gitResult({}));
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
      body: { error: { code: "GIT_CLONE_CONNECTION_UNAVAILABLE" } },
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
      connected: true,
    });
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
    machineGit.run.mockImplementation((_args: string[], options: GitProcessOptions) => {
      options.onOutput?.("Receiving objects:  50% (1/2)\r");
      return Promise.resolve(gitResult({}));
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
