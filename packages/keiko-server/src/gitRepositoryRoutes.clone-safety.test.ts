// #4659 findings 22-29: what a clone keeps and removes, who may cancel it, how it ends in the
// Activity Log, and how a connected clone transfers and checks out.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitProcessResult, GitProcessRunner } from "@oscharko-dev/keiko-git";
import { captureActivityLog } from "./activityLogCapture.test-support.js";
import {
  classifyCloneOutcome,
  createCloneRepositoryHandler as createCloneHandler,
  type CloneRepositoryRunner,
} from "./gitRepositoryRoutes.js";
import { STREAMING, type RouteContext, type RouteResult } from "./routes.js";
import { createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { writeNodeExecutableFixture } from "./editor/lsp/testing/executableFixture.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const planned = vi.hoisted((): { current: unknown } => ({ current: undefined }));
vi.mock("./gitCloneCredential.js", () => ({
  gitConnectorTransport: (): undefined => undefined,
  planCloneCredential: (): unknown => planned.current,
}));

const renaming = vi.hoisted(
  (): {
    failWith: string | undefined;
    failures: number;
    calls: number;
    // An lstat refusal answered only once a rename was attempted: the publication's own probe.
    probeFailsWith: string | undefined;
    // Runs inside the publication's rename: a Cancel that arrives while the server publishes.
    onRename: (() => void) | undefined;
  } => ({
    onRename: undefined,
    failWith: undefined,
    failures: 0,
    calls: 0,
    probeFailsWith: undefined,
  }),
);
// The publish backoff never really sleeps in a test.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: (): Promise<void> => Promise.resolve(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: (from: string, to: string): Promise<void> => {
      renaming.calls += 1;
      renaming.onRename?.();
      if (renaming.failWith === undefined || renaming.failures <= 0) return actual.rename(from, to);
      renaming.failures -= 1;
      return Promise.reject(
        Object.assign(new Error("rename refused"), { code: renaming.failWith }),
      );
    },
    lstat: (target: string): ReturnType<typeof actual.lstat> => {
      if (renaming.calls === 0 || renaming.probeFailsWith === undefined)
        return actual.lstat(target);
      return Promise.reject(
        Object.assign(new Error("lstat refused"), { code: renaming.probeFailsWith }),
      );
    },
  };
});

const URL_ = "https://github.com/acme/app.git";
const MACHINE_PLAN = { kind: "machine", githubCredentialWebUrls: [], connectionHost: false };

let tmp: string;
let store: UiStore;
let sessionToken: string;
let sessionChannel: ReturnType<typeof createCodingAppSessionChannel>;

function deps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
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
    ...overrides,
  };
}

function ctx(body: unknown, correlationId?: string): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${sessionToken}` };
  return {
    correlationId,
    req,
    res: Object.assign(new EventEmitter(), {
      writableFinished: false,
    }) as unknown as ServerResponse,
    params: {},
    url: new URL("http://127.0.0.1/api/repositories/clone"),
  };
}

const publicLookup = (): Promise<readonly { readonly address: string }[]> =>
  Promise.resolve([{ address: "203.0.113.4" }]);

function handler(
  runner?: CloneRepositoryRunner,
  sink = captureActivityLog().sink,
  lookup = publicLookup,
): (context: RouteContext, handlerDeps: UiHandlerDeps) => Promise<RouteResult> {
  const created = createCloneHandler(runner, sink, lookup);
  return async (context, handlerDeps) => {
    const outcome = await created(context, handlerDeps);
    if (outcome === STREAMING) throw new Error("a JSON clone request must not stream");
    return outcome;
  };
}

function result(partial: Partial<GitProcessResult>): GitProcessResult {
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

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "keiko-clone-safety-"));
  store = createInMemoryUiStore();
  const registry = createSessionRegistry();
  sessionToken = registry.mint("local").cookieToken;
  sessionChannel = createCodingAppSessionChannel({ registry });
  planned.current = MACHINE_PLAN;
});

afterEach(() => {
  vi.unstubAllEnvs();
  renaming.failWith = undefined;
  renaming.failures = 0;
  renaming.calls = 0;
  renaming.probeFailsWith = undefined;
  renaming.onRename = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

const entries = (): string[] => readdirSync(tmp).sort();

describe("finding 22: a finished clone is a clone, whatever its output says", () => {
  it("classifies exit 0 as success although git prints a failure phrase as part of the name", () => {
    const stderr = "Cloning into 'webauthn-publickey'...\n";
    expect(classifyCloneOutcome(result({ stderr }))).toBeNull();
    expect(
      classifyCloneOutcome(result({ stderr: "remote: permission denied banner\n" })),
    ).toBeNull();
  });

  it("still fails a cut run and a non-zero exit", () => {
    expect(classifyCloneOutcome(result({ truncated: true, stderr: "x" }))).not.toBeNull();
    expect(
      classifyCloneOutcome(
        result({ exitCode: 128, stderr: "fatal: Permission denied (publickey)." }),
      ),
    ).toMatchObject({ body: { error: { code: "GIT_CLONE_AUTH_FAILED" } } });
  });

  it("registers a repository cloned under a name that holds a failure phrase", async () => {
    const trustedBin = mkdtempSync(join(tmpdir(), "keiko-clone-safety-bin-"));
    writeNodeExecutableFixture(
      trustedBin,
      "git",
      [
        'const fs = require("node:fs");',
        "const args = process.argv.slice(2);",
        'if (args.includes("--get-url")) console.log(args.at(-1));',
        'if (args.includes("clone")) {',
        "  process.stderr.write(\"Cloning into 'webauthn-publickey'...\\n\");",
        '  fs.mkdirSync(require("node:path").join(args.at(-1), ".git"), { recursive: true });',
        "}",
        "process.exit(0);",
      ].join("\n"),
    );
    vi.stubEnv("PATH", `${trustedBin}${delimiter}${process.env.PATH ?? ""}`);
    try {
      const destination = join(tmp, "webauthn-publickey");
      const answer = await handler()(
        ctx({ repositoryUrl: URL_, destinationPath: destination }),
        deps(),
      );
      expect(answer.status).toBe(201);
      expect(entries()).toEqual(["webauthn-publickey"]);
    } finally {
      rmSync(trustedBin, { recursive: true, force: true });
    }
  });
});

describe("finding 23: the destination is claimed, and only this run's own folder is removed", () => {
  it("refuses a second clone of the same path while the first runs, and keeps the first", async () => {
    const destination = join(tmp, "app");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner: CloneRepositoryRunner = async (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      started();
      await gate;
      return null;
    };
    const first = handler(runner)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    await running;
    const refusals = captureActivityLog();
    const second = await handler(runner, refusals.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }, "corr-clone-busy-1"),
      deps(),
    );
    expect(second).toMatchObject({ status: 409, body: { error: { code: "DESTINATION_EXISTS" } } });
    expect(refusals.withOp("git.clone.outcome")).toHaveLength(1);
    expect(refusals.withOp("git.clone.outcome")[0]).toMatchObject({
      correlationId: "corr-clone-busy-1",
      extra: { outcome: "destination-taken", removed: false },
    });
    release();
    expect((await first).status).toBe(201);
    expect(entries()).toEqual(["app"]);
    expect(store.listProjects()).toHaveLength(1);
  });

  it("never removes a folder with files that appeared at the destination during the run", async () => {
    const destination = join(tmp, "app");
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      mkdirSync(destination);
      writeFileSync(join(destination, "mine.txt"), "keep");
      return Promise.resolve(null);
    };
    const activity = captureActivityLog();
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "DESTINATION_EXISTS" } } });
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "destination-taken",
      removed: true,
    });
    expect(readdirSync(destination)).toEqual(["mine.txt"]);
    expect(entries()).toEqual(["app"]);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("never removes or replaces a dangling link at the destination", async () => {
    const destination = join(tmp, "app");
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      symlinkSync(join(tmp, "nowhere"), destination);
      return Promise.resolve(null);
    };
    const activity = captureActivityLog();
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(answer.status).toBe(409);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "destination-taken",
      removed: true,
    });
    expect((await lstat(destination)).isSymbolicLink()).toBe(true);
    expect(entries()).toEqual(["app"]);
  });

  it("retries a rename that Windows refuses once for a held handle, and publishes the clone", async () => {
    renaming.failWith = "EPERM";
    renaming.failures = 1;
    const activity = captureActivityLog();
    const destination = join(tmp, "app");
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"));
      writeFileSync(join(staging, "README.md"), "complete");
      return Promise.resolve(null);
    };
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(answer.status).toBe(201);
    expect(renaming.calls).toBe(2);
    expect(readdirSync(destination).sort()).toEqual([".git", "README.md"]);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "cloned",
      publishAttempts: 2,
    });
    expect(entries()).toEqual(["app"]);
  });

  it("registers nothing for a Cancel that arrives while the server publishes, and keeps the folder", async () => {
    const activity = captureActivityLog();
    const destination = join(tmp, "app");
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"));
      return Promise.resolve(null);
    };
    const request = ctx(
      { repositoryUrl: URL_, destinationPath: destination },
      "corr-cancel-publish",
    );
    renaming.onRename = (): void => {
      request.res.emit("close");
    };
    const answer = await handler(runner, activity.sink)(request, deps());
    expect(answer).toMatchObject({ status: 499, body: { error: { code: "GIT_CLONE_CANCELLED" } } });
    expect(store.listProjects()).toEqual([]);
    expect(readdirSync(destination)).toEqual([".git"]);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "cancelled",
      removed: false,
    });
  });

  // Minimal repository Git reads without a process: HEAD, objects, refs and a configured origin.
  function writeClone(folder: string, origin: string | undefined): void {
    const git = join(folder, ".git");
    mkdirSync(join(git, "objects"), { recursive: true });
    mkdirSync(join(git, "refs"), { recursive: true });
    writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(git, "config"),
      `[core]\n\trepositoryformatversion = 0\n${
        origin === undefined ? "" : `[remote "origin"]\n\turl = ${origin}\n`
      }`,
    );
  }

  it("tells the retry of a clone that a Cancel left unregistered that the folder already holds it", async () => {
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("XDG_CONFIG_HOME", tmp);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const destination = join(tmp, "app");
    const runner: CloneRepositoryRunner = (_url, staging) => {
      writeClone(staging, URL_);
      return Promise.resolve(null);
    };
    const first = ctx({ repositoryUrl: URL_, destinationPath: destination }, "corr-cancel-again");
    renaming.onRename = (): void => {
      first.res.emit("close");
    };
    await handler(runner)(first, deps());
    renaming.onRename = undefined;
    expect(store.listProjects()).toEqual([]);
    const activity = captureActivityLog();
    const retry = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(retry).toMatchObject({
      status: 409,
      body: { error: { code: "DESTINATION_HOLDS_CLONE" } },
    });
    expect((retry.body as { error: { message: string } }).error.message).toContain(
      "Open local repository",
    );
    expect(store.listProjects()).toEqual([]);
  });

  it.each([
    ["another address", "https://github.com/acme/other.git"],
    ["no origin", undefined],
  ])("keeps destination-exists for a repository folder with %s", async (_label, origin) => {
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("XDG_CONFIG_HOME", tmp);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const destination = join(tmp, "app");
    mkdirSync(destination);
    writeClone(destination, origin);
    const answer = await handler()(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "DESTINATION_EXISTS" } } });
  });

  it("keeps destination-exists for a folder without a repository", async () => {
    const destination = join(tmp, "app");
    mkdirSync(destination);
    writeFileSync(join(destination, "mine.txt"), "keep");
    const answer = await handler()(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "DESTINATION_EXISTS" } } });
  });

  // #4659 review: a destination folder that denies access made the repository probe throw, and the
  // clone answered 400 "The clone request is invalid" instead of the plain "exists" refusal.
  it("keeps destination-exists for a folder it may not read", async () => {
    const destination = join(tmp, "app");
    mkdirSync(destination);
    chmodSync(destination, 0o000);
    try {
      const answer = await handler()(
        ctx({ repositoryUrl: URL_, destinationPath: destination }),
        deps(),
      );
      expect(answer).toMatchObject({
        status: 409,
        body: { error: { code: "DESTINATION_EXISTS" } },
      });
    } finally {
      chmodSync(destination, 0o700);
    }
  });

  it.each(["EPERM", "EACCES", "EBUSY"])(
    "keeps the complete staged clone and says where it is when %s never clears",
    async (code) => {
      renaming.failWith = code;
      renaming.failures = Number.POSITIVE_INFINITY;
      const activity = captureActivityLog();
      const runner: CloneRepositoryRunner = (_url, staging) => {
        mkdirSync(join(staging, ".git"));
        writeFileSync(join(staging, "README.md"), "complete");
        return Promise.resolve(null);
      };
      const answer = await handler(runner, activity.sink)(
        ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }, "corr-clone-rename-1"),
        deps(),
      );
      const [kept] = entries();
      expect(entries()).toHaveLength(1);
      expect(kept).toMatch(/^\.keiko-clone-/u);
      expect(readdirSync(join(tmp, kept ?? "")).sort()).toEqual([".git", "README.md"]);
      expect(answer).toMatchObject({
        status: 409,
        body: { error: { code: "GIT_CLONE_PUBLISH_FAILED", correlationId: "corr-clone-rename-1" } },
      });
      const { message, keptClone } = (
        answer.body as { error: { message: string; keptClone?: unknown } }
      ).error;
      expect(message).toContain(join(tmp, kept ?? ""));
      expect(message).toContain("the folder is in use");
      expect(message).not.toMatch(/already exists/u);
      expect(keptClone).toEqual({ folder: join(tmp, kept ?? ""), reason: "busy" });
      const line = activity.withOp("git.clone.outcome")[0];
      expect(line).toMatchObject({
        correlationId: "corr-clone-rename-1",
        extra: { outcome: "publish-failed", removed: false, publishAttempts: renaming.calls },
      });
      expect(JSON.stringify(line)).not.toContain(tmp);
      expect(renaming.calls).toBeGreaterThan(1);
    },
  );

  it("keeps the complete staged clone when the destination cannot be inspected after a refused move", async () => {
    // An unreadable destination is no proof that it is free, and no reason to delete a finished
    // clone: the clone is kept and named, and the refusal is recorded under the clone's correlation.
    renaming.failWith = "EPERM";
    renaming.failures = Number.POSITIVE_INFINITY;
    renaming.probeFailsWith = "EIO";
    const activity = captureActivityLog();
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"));
      writeFileSync(join(staging, "README.md"), "complete");
      return Promise.resolve(null);
    };
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }, "corr-clone-probe-1"),
      deps(),
    );
    const [kept] = entries();
    expect(entries()).toHaveLength(1);
    expect(kept).toMatch(/^\.keiko-clone-/u);
    expect(readdirSync(join(tmp, kept ?? "")).sort()).toEqual([".git", "README.md"]);
    expect(answer).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CLONE_PUBLISH_FAILED", correlationId: "corr-clone-probe-1" } },
    });
    const { message, keptClone } = (
      answer.body as { error: { message: string; keptClone?: unknown } }
    ).error;
    // Nothing showed the folder is in use, so the answer does not say so.
    expect(message).not.toContain("in use");
    expect(keptClone).toEqual({ folder: join(tmp, kept ?? ""), reason: "other" });
    expect(activity.withOp("git.clone.outcome")[0]).toMatchObject({
      correlationId: "corr-clone-probe-1",
      extra: { outcome: "publish-failed", removed: false, publishAttempts: 1 },
    });
    expect(renaming.calls).toBe(1);
  });

  it("says the move failed, not that the folder is in use, for a refusal no retry clears", async () => {
    renaming.failWith = "EINVAL";
    renaming.failures = Number.POSITIVE_INFINITY;
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"));
      writeFileSync(join(staging, "README.md"), "complete");
      return Promise.resolve(null);
    };
    const answer = await handler(runner, captureActivityLog().sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    const [kept] = entries();
    const { code, message, keptClone } = (
      answer.body as { error: { code: string; message: string; keptClone?: unknown } }
    ).error;
    expect(code).toBe("GIT_CLONE_PUBLISH_FAILED");
    expect(message).not.toContain("in use");
    expect(keptClone).toEqual({ folder: join(tmp, kept ?? ""), reason: "other" });
    expect(renaming.calls).toBe(1);
  });

  it("reads a rename failure as a taken destination only when something is really there", async () => {
    renaming.failWith = "EPERM";
    renaming.failures = Number.POSITIVE_INFINITY;
    const destination = join(tmp, "app");
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      mkdirSync(destination);
      writeFileSync(join(destination, "mine.txt"), "keep");
      return Promise.resolve(null);
    };
    const activity = captureActivityLog();
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }),
      deps(),
    );
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "DESTINATION_EXISTS" } } });
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "destination-taken",
      removed: true,
    });
    expect(renaming.calls).toBe(1);
    expect(entries()).toEqual(["app"]);
  });

  it("refuses a destination that is a dangling symbolic link, with or without a trailing slash", async () => {
    const destination = join(tmp, "app");
    symlinkSync(join(tmp, "nowhere"), destination);
    const runner = vi.fn<CloneRepositoryRunner>(() => Promise.resolve(null));
    for (const candidate of [destination, `${destination}/`, `${destination}//`]) {
      const answer = await handler(runner)(
        ctx({ repositoryUrl: URL_, destinationPath: candidate }),
        deps(),
      );
      expect(answer).toMatchObject({
        status: 400,
        body: { error: { code: "DESTINATION_INVALID" } },
      });
    }
    expect(runner).not.toHaveBeenCalled();
    expect((await lstat(destination)).isSymbolicLink()).toBe(true);
    expect(entries()).toEqual(["app"]);
  });

  it("clones to a destination written with a trailing slash under its plain name", async () => {
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve(null);
    };
    const answer = await handler(runner)(
      ctx({ repositoryUrl: URL_, destinationPath: `${join(tmp, "app")}/` }),
      deps(),
    );
    expect(answer.status).toBe(201);
    expect(entries()).toEqual(["app"]);
  });

  it("removes its own staging folder when the clone fails", async () => {
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve({ status: 409, body: {} });
    };
    await handler(runner)(ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }), deps());
    expect(entries()).toEqual([]);
  });
});

describe("finding 25: a cancel during validation is not lost", () => {
  it("stops before git when the connection closed during the host lookup", async () => {
    const context = ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") });
    const lookup = (): Promise<readonly { readonly address: string }[]> => {
      context.res.emit("close");
      return publicLookup();
    };
    const runner = vi.fn<CloneRepositoryRunner>(() => Promise.resolve(null));
    const activity = captureActivityLog();
    const answer = await handler(runner, activity.sink, lookup)(context, deps());
    expect(answer.status).toBe(499);
    expect(runner).not.toHaveBeenCalled();
    expect(store.listProjects()).toHaveLength(0);
    expect(activity.withOp("git.clone.outcome")).toHaveLength(1);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({ outcome: "cancelled" });
  });
});

describe("finding 26: a finished clone is not deleted for a registration problem", () => {
  it("keeps the folder and says the registration failed", async () => {
    const destination = join(tmp, "app");
    const base = deps();
    const failing = new Proxy(base.store, {
      get(target, property, receiver): unknown {
        if (property === "createProject")
          return (): never => {
            throw new Error("database is locked");
          };
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const activity = captureActivityLog();
    const runner: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve(null);
    };
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: destination }, "corr-clone-reg-1"),
      { ...base, store: failing },
    );
    expect(answer).toMatchObject({
      status: 500,
      body: { error: { code: "GIT_CLONE_REGISTRATION_FAILED", correlationId: "corr-clone-reg-1" } },
    });
    expect(readdirSync(destination)).toEqual([".git"]);
    expect(entries()).toEqual(["app"]);
    expect(activity.withOp("git.clone.outcome")[0]).toMatchObject({
      correlationId: "corr-clone-reg-1",
      extra: { outcome: "registration-failed", removed: false },
    });
  });
});

describe("finding 27: the Activity Log says how a clone ended", () => {
  it("records a finished clone, a removal and a cancel body-free under the correlation id", async () => {
    const activity = captureActivityLog();
    const ok: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve(null);
    };
    await handler(ok, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "one") }, "corr-clone-end-1"),
      deps(),
    );
    const failing: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve({ status: 409, body: {} });
    };
    await handler(failing, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "two") }, "corr-clone-end-2"),
      deps(),
    );
    const cancelling: CloneRepositoryRunner = (_url, staging, _runner, run) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve(
        run?.signal?.aborted === true ? null : { status: 499, body: { error: {} } },
      );
    };
    await handler(cancelling, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "three") }, "corr-clone-end-3"),
      deps(),
    );
    const lines = activity.withOp("git.clone.outcome");
    expect(lines.map((line) => [line.correlationId, line.extra])).toEqual([
      [
        "corr-clone-end-1",
        expect.objectContaining({ outcome: "cloned", removed: false, connected: false }),
      ],
      ["corr-clone-end-2", expect.objectContaining({ outcome: "failed", removed: true })],
      ["corr-clone-end-3", expect.objectContaining({ outcome: "cancelled", removed: true })],
    ]);
    expect(JSON.stringify(lines)).not.toContain(tmp);
    expect(JSON.stringify(lines)).not.toContain("github.com");
  });

  it("binds a correlation id even when the request carried none", async () => {
    const activity = captureActivityLog();
    const ok: CloneRepositoryRunner = (_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve(null);
    };
    await handler(ok, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "one") }),
      deps(),
    );
    expect(activity.withOp("git.clone.outcome")[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("is a registered operation with a persisted proof line", async () => {
    const activity = captureActivityLog();
    await handler((_url, staging) => {
      mkdirSync(join(staging, ".git"), { recursive: true });
      return Promise.resolve(null);
    }, activity.sink)(ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "one") }), deps());
    const line = activity.withOp("git.clone.outcome")[0];
    const persisted = expectActivityLogProof(
      "git.clone.outcome.emitted-line",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(persisted).toMatchObject({ outcome: "cloned" });
  });
});

function connectedPlan(
  transfer: GitProcessRunner,
  checkout: GitProcessRunner,
): Record<string, unknown> {
  return {
    kind: "connection",
    repositoryUrl: URL_,
    runner: (): GitProcessRunner => transfer,
    checkoutRunner: (): GitProcessRunner => checkout,
  };
}

describe("findings 24 and 28: a connected clone transfers isolated and checks out without the credential", () => {
  it("runs the transfer, then the checkout in the staging folder, and tells the person filters were skipped", async () => {
    const calls: { args: readonly string[]; cwd: string }[] = [];
    const transfer: GitProcessRunner = (args, options) => {
      calls.push({ args, cwd: options.cwd });
      mkdirSync(join(args.at(-1) ?? "", ".git"), { recursive: true });
      return Promise.resolve(result({}));
    };
    const checkout: GitProcessRunner = (args, options) => {
      calls.push({ args, cwd: options.cwd });
      return Promise.resolve(result({ skippedFilterDrivers: 1 }));
    };
    planned.current = connectedPlan(transfer, checkout);
    const activity = captureActivityLog();
    const answer = await handler(undefined, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(answer).toMatchObject({ status: 201, body: { notice: "filters-skipped" } });
    expect(calls.map((call) => call.args[0])).toEqual(["clone", "checkout"]);
    expect(calls[1]?.cwd).toBe(calls[0]?.args.at(-1));
    expect(calls[1]?.args).toEqual(["checkout", "--progress", "-f"]);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "cloned",
      connected: true,
      filtersSkipped: true,
    });
  });

  it("gives no notice when no filter was skipped, and a stderr line that says empty repository skips nothing", async () => {
    const calls: string[] = [];
    const transfer: GitProcessRunner = (args) => {
      calls.push("clone");
      mkdirSync(join(args.at(-1) ?? "", ".git"), { recursive: true });
      return Promise.resolve(
        result({ stderr: "warning: You appear to have cloned an empty repository.\n" }),
      );
    };
    const checkout: GitProcessRunner = () => {
      calls.push("checkout");
      return Promise.resolve(result({}));
    };
    planned.current = connectedPlan(transfer, checkout);
    const answer = await handler()(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(answer.status).toBe(201);
    expect(answer.body).not.toHaveProperty("notice");
    // The transfer's stderr decides nothing: the checkout always runs, and the checkout runner
    // answers an unborn HEAD as a finished checkout.
    expect(calls).toEqual(["clone", "checkout"]);
  });

  it("registers a clone whose stderr only carries remote or destination text, with its work tree", async () => {
    const calls: string[] = [];
    const transfer: GitProcessRunner = (args) => {
      calls.push("clone");
      mkdirSync(join(args.at(-1) ?? "", ".git"), { recursive: true });
      return Promise.resolve(
        result({
          stderr: `Cloning into '${args.at(-1) ?? ""}'...\nremote: cloned an empty repository banner\n`,
        }),
      );
    };
    const checkout: GitProcessRunner = () => {
      calls.push("checkout");
      return Promise.resolve(result({}));
    };
    planned.current = connectedPlan(transfer, checkout);
    const answer = await handler()(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(answer.status).toBe(201);
    expect(calls).toEqual(["clone", "checkout"]);
  });

  it("answers a failed local checkout as a checkout failure, not as a rejected credential", async () => {
    const transfer: GitProcessRunner = (args) => {
      mkdirSync(join(args.at(-1) ?? "", ".git"), { recursive: true });
      return Promise.resolve(result({}));
    };
    const checkout: GitProcessRunner = () =>
      Promise.resolve(
        result({
          exitCode: 128,
          stderr: "error: unable to create file publickey-xxxxxxxx: File name too long",
        }),
      );
    planned.current = connectedPlan(transfer, checkout);
    const answer = await handler()(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "GIT_CLONE_FAILED" } } });
    expect(JSON.stringify(answer.body)).not.toContain("credentials");
  });

  it("removes the staging folder when the checkout fails", async () => {
    const transfer: GitProcessRunner = (args) => {
      mkdirSync(join(args.at(-1) ?? "", ".git"), { recursive: true });
      return Promise.resolve(result({}));
    };
    const checkout: GitProcessRunner = () =>
      Promise.resolve(result({ exitCode: 128, stderr: "fatal: unable to write" }));
    planned.current = connectedPlan(transfer, checkout);
    const answer = await handler()(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(answer.status).toBe(409);
    expect(entries()).toEqual([]);
  });
});

describe("finding 29: an unavailable connection is its own answer", () => {
  it("answers GIT_CLONE_CONNECTION_UNAVAILABLE, starts no clone and leaves nothing behind", async () => {
    planned.current = { kind: "unavailable" };
    const runner = vi.fn<CloneRepositoryRunner>(() => Promise.resolve(null));
    const activity = captureActivityLog();
    const answer = await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(answer).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CLONE_CONNECTION_UNAVAILABLE" } },
    });
    expect(runner).not.toHaveBeenCalled();
    expect(entries()).toEqual([]);
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "connection-unavailable",
      connected: false,
    });
  });

  it("records a connected run that threw before Git finished as carried by the credential", async () => {
    planned.current = connectedPlan(
      () => Promise.reject(new Error("unused")),
      () => Promise.reject(new Error("unused")),
    );
    const runner = vi.fn<CloneRepositoryRunner>(() => Promise.reject(new Error("spawn failed")));
    const activity = captureActivityLog();
    await handler(runner, activity.sink)(
      ctx({ repositoryUrl: URL_, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(runner).toHaveBeenCalledOnce();
    expect(activity.withOp("git.clone.outcome")[0]?.extra).toMatchObject({
      outcome: "failed",
      connected: true,
    });
  });
});
