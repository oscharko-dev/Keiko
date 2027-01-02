import { captureActivityLog } from "./activityLogCapture.test-support.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { GitProcessResult } from "@oscharko-dev/keiko-git";
import { GIT_CLIENT_CLONE_REFUSAL_BY_CODE } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  classifyCloneOutcome,
  createCloneRepositoryHandler as createCloneHandler,
  type CloneRepositoryRunner,
} from "./gitRepositoryRoutes.js";
import { STREAMING, type RouteContext, type RouteResult } from "./routes.js";
import { createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore, UiStoreError, type UiStore } from "./store/index.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { writeNodeExecutableFixture } from "./editor/lsp/testing/executableFixture.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

function createCloneRepositoryHandler(
  ...args: Parameters<typeof createCloneHandler>
): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult> {
  const handler = createCloneHandler(
    args[0],
    args[1],
    args[2] ??
      ((): Promise<readonly { readonly address: string }[]> =>
        Promise.resolve([{ address: "203.0.113.4" }])),
  );
  return async (context, handlerDeps): Promise<RouteResult> => {
    const outcome = await handler(context, handlerDeps);
    if (outcome === STREAMING) throw new Error("a JSON clone request must not stream");
    return outcome;
  };
}

// The clone run every handler call hands its runner: at least its cancellation signal.
function withAbortSignal(): unknown {
  const signal: unknown = expect.any(AbortSignal);
  return expect.objectContaining({ signal });
}

// The private staging folder a clone runs in: a sibling of the destination, named by this run.
function stagingOf(_destination: string): unknown {
  return expect.stringMatching(/[\\/]\.keiko-clone-[0-9a-f-]{36}$/u);
}

function fakeResponse(): ServerResponse {
  return Object.assign(new EventEmitter(), {
    writableFinished: false,
  }) as unknown as ServerResponse;
}

// Built at run time so no credential-shaped literal sits in the source.
const SSH_GIT_USER_WITH_PASSWORD = ((): string => {
  const url = new URL("ssh://git@203.0.113.4/team/repo.git");
  url.password = "x";
  return url.href;
})();

let tmp: string;
let store: UiStore;
let sessionChannel: ReturnType<typeof createCodingAppSessionChannel>;
let sessionToken: string;

function deps(paired = true): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: (value: unknown) => value,
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    ...(paired ? { codingAppSessionChannel: sessionChannel } : {}),
  };
}

function ctx(body: unknown): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${sessionToken}` };
  return {
    correlationId: undefined,
    req,
    res: fakeResponse(),
    params: {},
    url: new URL("http://127.0.0.1/api/repositories/clone"),
  };
}

function ctxRaw(rawBody: string): RouteContext {
  const req = Readable.from([Buffer.from(rawBody, "utf8")]) as IncomingMessage;
  req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${sessionToken}` };
  return {
    correlationId: undefined,
    req,
    res: fakeResponse(),
    params: {},
    url: new URL("http://127.0.0.1/api/repositories/clone"),
  };
}

function parentFile(): string {
  const file = join(tmp, "not-a-folder");
  writeFileSync(file, "");
  return file;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "keiko-repo-route-"));
  store = createInMemoryUiStore();
  const registry = createSessionRegistry();
  sessionToken = registry.mint("local").cookieToken;
  sessionChannel = createCodingAppSessionChannel({ registry });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("git repository routes", () => {
  it.each(["ENOTFOUND", "EAI_AGAIN"])("denies unverifiable clone hosts with %s", async (code) => {
    const cloneRunner = vi.fn<CloneRepositoryRunner>();
    const lookup = vi.fn().mockRejectedValue(Object.assign(new Error("private-host"), { code }));
    const record = vi.fn();
    const correlationId = "9320a042-c015-4571-9147-289ed396016a";
    const request = ctx({
      repositoryUrl: "git@github-work:org/repo.git",
      destinationPath: join(tmp, "app"),
    });
    const result = await createCloneRepositoryHandler(
      cloneRunner,
      undefined,
      lookup,
    )({ ...request, correlationId }, { ...deps(), diagnostics: { record } });
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ correlationId }));
    expect(JSON.stringify(record.mock.calls)).not.toContain("private-host");
    expect(result.body).toMatchObject({ error: { correlationId } });
    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "REPOSITORY_HOST_UNVERIFIED" } },
    });
    expect(JSON.stringify(result)).not.toContain("private-host");
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it("denies a clone whose DNS preflight times out without starting git", async () => {
    vi.useFakeTimers();
    try {
      const cloneRunner = vi.fn<CloneRepositoryRunner>();
      const lookup = (): Promise<readonly { readonly address: string }[]> =>
        new Promise(() => undefined);
      const result = createCloneRepositoryHandler(
        cloneRunner,
        undefined,
        lookup,
      )(
        ctx({
          repositoryUrl: "https://enterprise.invalid/repo.git",
          destinationPath: join(tmp, "app"),
        }),
        deps(),
      );
      await vi.advanceTimersByTimeAsync(2_001);
      expect(await result).toMatchObject({
        status: 403,
        body: { error: { code: "REPOSITORY_HOST_UNVERIFIED" } },
      });
      expect(cloneRunner).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("denies an unpaired clone before reading a hostile body, touching paths or starting Git", async () => {
    const cloneRunner = vi.fn<CloneRepositoryRunner>();
    const handler = createCloneRepositoryHandler(cloneRunner);
    const request = ctxRaw("invalid private body");
    const result = await handler(request, deps(false));
    expect(result).toMatchObject({ status: 403, body: { error: { code: "DENIED" } } });
    expect(request.req.readableFlowing).toBeNull();
    expect(cloneRunner).not.toHaveBeenCalled();
    expect(store.listProjects()).toEqual([]);
  });

  it.each([
    "127.0.0.1",
    "169.254.169.254",
    "169.254.10.1",
    "::1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "0.0.0.0",
    "::",
  ])("refuses a DNS alias to forbidden clone address %s", async (address) => {
    const cloneRunner = vi.fn<CloneRepositoryRunner>();
    const handler = createCloneRepositoryHandler(cloneRunner, undefined, () =>
      Promise.resolve([{ address }]),
    );
    expect(
      await handler(
        ctx({
          repositoryUrl: "https://alias.example.invalid/repo.git",
          destinationPath: join(tmp, "app"),
        }),
        deps(),
      ),
    ).toMatchObject({ status: 403, body: { error: { code: "REPOSITORY_HOST_UNVERIFIED" } } });
    expect(cloneRunner).not.toHaveBeenCalled();
  });
  it("preserves an authorized enterprise DNS host on a private address", async () => {
    const cloneRunner = vi.fn<CloneRepositoryRunner>().mockResolvedValue({ status: 202, body: {} });
    const handler = createCloneRepositoryHandler(cloneRunner, undefined, () =>
      Promise.resolve([{ address: "10.20.30.40" }]),
    );
    expect(
      (
        await handler(
          ctx({
            repositoryUrl: "https://git.corporate.invalid/repo.git",
            destinationPath: join(tmp, "app"),
          }),
          deps(),
        )
      ).status,
    ).toBe(202);
    expect(cloneRunner).toHaveBeenCalledOnce();
  });
  it("clones a repository into a destination folder and registers it", async () => {
    const destination = join(tmp, "app");
    const cloneRunner = vi.fn((_repositoryUrl: string, destinationPath: string) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      return Promise.resolve(null);
    });
    const handler = createCloneRepositoryHandler(cloneRunner);

    const result = await handler(
      ctx({
        repositoryUrl: "https://github.com/acme/app.git",
        destinationPath: destination,
        name: "Customer App",
      }),
      deps(),
    );

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      project: {
        path: destination,
        name: "Customer App",
        available: true,
        workspaceAvailable: true,
      },
    });
    expect(cloneRunner).toHaveBeenCalledWith(
      "https://github.com/acme/app.git",
      // The clone runs in a private staging folder beside the destination and is published by one
      // rename (#4659 finding 23); the destination itself is never claimed or removed.
      stagingOf(destination),
      // The handler now hands the clone the OBSERVED network runner, so a failed clone
      // reports itself on the activity log under this request's correlation id.
      expect.any(Function),
      withAbortSignal(),
    );
    expect(store.listProjects()).toContainEqual(
      expect.objectContaining({ path: destination, name: "Customer App" }),
    );
    expect(store.listWorkspaceManifestRecords()).toHaveLength(1);
  });

  it("clones a repository URL containing a supplementary-plane character (not a control character)", async () => {
    // "😀" (U+1F600) is a 2-UTF-16-code-unit surrogate pair. The control-character scan iterates
    // by Unicode code point and must not misclassify it as a control character (codes < 32 or 127).
    const destination = join(tmp, "app");
    const cloneRunner = vi.fn((_repositoryUrl: string, destinationPath: string) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      return Promise.resolve(null);
    });
    const handler = createCloneRepositoryHandler(cloneRunner);

    const result = await handler(
      ctx({
        repositoryUrl: "https://github.com/acme/app-😀.git",
        destinationPath: destination,
        name: "Emoji App",
      }),
      deps(),
    );

    expect(result.status).toBe(201);
    expect(cloneRunner).toHaveBeenCalledWith(
      "https://github.com/acme/app-😀.git",
      stagingOf(destination),
      // The handler now hands the clone the OBSERVED network runner, so a failed clone
      // reports itself on the activity log under this request's correlation id.
      expect.any(Function),
      withAbortSignal(),
    );
  });

  it("uses the shared hardened network git env for the clone spawn boundary", async () => {
    const destination = join(tmp, "app");
    const capturePath = join(tmp, "clone-env.json");
    const trustedBin = mkdtempSync(join(tmpdir(), "keiko-repo-route-bin-"));
    writeNodeExecutableFixture(
      trustedBin,
      "git",
      [
        'const fs = require("node:fs");',
        `const file = ${JSON.stringify(capturePath)};`,
        "const args = process.argv.slice(2);",
        'if (args.includes("--get-url")) console.log(args.at(-1));',
        'if(args.includes("clone"))fs.writeFileSync(file, JSON.stringify({args,env:process.env}));',
        'if(args.includes("checkout"))fs.writeFileSync(file+".checkout",JSON.stringify({args,env:process.env}));',
        'if(args.includes("clone"))fs.mkdirSync(require("node:path").join(process.argv.at(-1), ".git"), { recursive: true });',
        "process.exit(0);",
      ].join("\n"),
    );
    vi.stubEnv("PATH", `${trustedBin}${delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws-secret-that-must-not-reach-git");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/tmp/attacker.gitconfig");
    vi.stubEnv("GIT_ASKPASS", "/tmp/unsafe-askpass");
    vi.stubEnv("SSH_ASKPASS", "/tmp/unsafe-ssh-askpass");
    try {
      const result = await createCloneRepositoryHandler()(
        ctx({
          repositoryUrl: "https://github.com/acme/app.git",
          destinationPath: destination,
        }),
        deps(),
      );

      expect(result.status).toBe(201);
      const capture = JSON.parse(readFileSync(capturePath, "utf8")) as {
        readonly args: readonly string[];
        readonly env: NodeJS.ProcessEnv;
      };
      expect(capture.args.slice(-6, -1)).toEqual([
        "clone",
        "--no-checkout",
        "--progress",
        "--",
        "https://github.com/acme/app.git",
      ]);
      // The clone runs in a staging sibling and is published by one rename.
      expect(capture.args.at(-1)).toMatch(/[\\/]\.keiko-clone-[0-9a-f-]{36}$/u);
      expect(existsSync(destination)).toBe(true);
      expect(capture.args).toContain("protocol.ext.allow=never");
      expect(capture.args).toContain("credential.helper=");
      expect(capture.env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(capture.env.GIT_SSH_COMMAND).toContain("StrictHostKeyChecking=yes");
      expect(capture.env.GIT_SSH_COMMAND).toContain("NumberOfPasswordPrompts=0");
      expect(capture.env.GIT_ASKPASS).not.toBe("/tmp/unsafe-askpass");
      expect(capture.env.SSH_ASKPASS).not.toBe("/tmp/unsafe-ssh-askpass");
      expect(capture.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(capture.env.GIT_CONFIG_GLOBAL).toBe(
        process.platform === "win32" ? "NUL" : "/dev/null",
      );
      const conversion = JSON.parse(
        readFileSync(capturePath + ".checkout", "utf8"),
      ) as typeof capture;
      expect(conversion.args).toContain("checkout");
      expect(conversion.env.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(conversion.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(conversion.env.GIT_WORK_TREE).toBe(capture.args.at(-1));
      expect(conversion.args).toContain("credential.helper=");
    } finally {
      vi.unstubAllEnvs();
      rmSync(trustedBin, { recursive: true, force: true });
    }
  });

  it("the default clone path never spawns git for an option-like repository URL", async () => {
    // The injected-runner tests bypass the real cloneRepository. This drives the DEFAULT clone
    // path end to end with an option-like URL and proves git is never spawned: a fake git on PATH
    // writes a marker file if invoked, and the marker must never appear.
    const capturePath = join(tmp, "should-not-spawn.marker");
    writeNodeExecutableFixture(
      tmp,
      "git",
      [
        `require("node:fs").writeFileSync(${JSON.stringify(capturePath)}, "spawned");`,
        "process.exit(0);",
      ].join("\n"),
    );
    vi.stubEnv("PATH", `${tmp}${delimiter}${process.env.PATH ?? ""}`);
    try {
      const result = await createCloneRepositoryHandler()(
        ctx({
          repositoryUrl: "--upload-pack=touch /tmp/pwned",
          destinationPath: join(tmp, "app"),
        }),
        deps(),
      );
      expect(result.status).toBe(400);
      expect(existsSync(capturePath)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("clones an ssh address that names the git user, as Bitbucket Data Center hands it out", async () => {
    const destination = join(tmp, "app");
    const repositoryUrl = "ssh://git@bitbucket.example.test:7999/team/repo.git";
    const cloneRunner = vi.fn((_repositoryUrl: string, destinationPath: string) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      return Promise.resolve(null);
    });

    const result = await createCloneRepositoryHandler(cloneRunner)(
      ctx({ repositoryUrl, destinationPath: destination }),
      deps(),
    );

    expect(result.status).toBe(201);
    expect(cloneRunner).toHaveBeenCalledWith(
      repositoryUrl,
      stagingOf(destination),
      expect.any(Function),
      withAbortSignal(),
    );
  });

  it("rejects repository URLs that embed credentials", async () => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const handler = createCloneRepositoryHandler(cloneRunner);

    const result = await handler(
      ctx({
        repositoryUrl: "https://token@example.test/acme/app.git",
        destinationPath: join(tmp, "app"),
      }),
      deps(),
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: { code: "REPOSITORY_URL_INVALID" },
    });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it.each([
    "--upload-pack=touch /tmp/pwned",
    "-oProxyCommand=evil",
    "--config=core.fsmonitor=evil",
  ])("rejects an option-like repository URL that git could execute (%s)", async (repositoryUrl) => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const handler = createCloneRepositoryHandler(cloneRunner);

    const result = await handler(ctx({ repositoryUrl, destinationPath: join(tmp, "app") }), deps());

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "REPOSITORY_URL_INVALID" } });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it.each([
    "ftp://10.1.2.3/team/repo.git",
    "https://token@10.1.2.3/team/repo.git",
    "ssh://other@203.0.113.4/team/repo.git",
    SSH_GIT_USER_WITH_PASSWORD,
    "https://git@203.0.113.4/team/repo.git",
    // ssh contacts the host after the last "@", where `new URL` sees the one before "#" or "?".
    "ssh://git@public.example#@127.0.0.1/team/repo.git",
    "ssh://public.example#@10.0.0.5/team/repo.git",
    "ssh://git@public.example?@127.0.0.1/team/repo.git",
    "git@public.example@127.0.0.1:team/repo.git",
    // Git ends an scp host at the "]" after the first "@[" anywhere in the address.
    "git@public.example:a@[127.0.0.1]:team/repo.git",
    "git@public.example:@[127.0.0.1]:team/repo.git",
    "git@public.example:team/x@[10.0.0.5]:repo.git",
  ])("names %s an invalid address before judging its host", async (repositoryUrl) => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const result = await createCloneRepositoryHandler(cloneRunner)(
      ctx({ repositoryUrl, destinationPath: join(tmp, "app") }),
      deps(),
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "REPOSITORY_URL_INVALID" } });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it.each([
    "https://169.254.169.254/acme/app.git",
    "https://10.0.0.5/acme/app.git",
    "ssh://git@192.168.1.10/acme/app.git",
    "git@172.16.0.9:acme/app.git",
    "https://localhost/acme/app.git",
    "https://127.0.0.1:1/team/project.git",
    "https://10.1.2.3/team/repo.git",
  ])("refuses private or local repository clone target %s for its host", async (repositoryUrl) => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const handler = createCloneRepositoryHandler(cloneRunner);

    const result = await handler(
      ctx({
        repositoryUrl,
        destinationPath: join(tmp, "app"),
      }),
      deps(),
    );

    // A well-formed address refused for its host says so; it is not a malformed address.
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      error: { code: "REPOSITORY_HOST_UNVERIFIED" },
    });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it("rejects an already existing destination before invoking git", async () => {
    const destination = join(tmp, "app");
    mkdirSync(destination);
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const handler = createCloneRepositoryHandler(cloneRunner);

    const result = await handler(
      ctx({
        repositoryUrl: "git@example.test:acme/app.git",
        destinationPath: destination,
      }),
      deps(),
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      error: { code: "DESTINATION_EXISTS" },
    });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it.each([
    ["a relative destination", (): string => "relative/app"],
    ["a destination under a missing parent", (): string => join(tmp, "missing", "app")],
    ["a destination under a file", (): string => join(parentFile(), "app")],
  ])("refuses %s as DESTINATION_INVALID before invoking git", async (_name, destination) => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const result = await createCloneRepositoryHandler(cloneRunner)(
      ctx({ repositoryUrl: "git@example.test:acme/app.git", destinationPath: destination() }),
      deps(),
    );
    expect(result).toMatchObject({ status: 400, body: { error: { code: "DESTINATION_INVALID" } } });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  it.each([".keiko", "state"])(
    "admits a clone beside %s through the project and its alias, but refuses the data itself",
    async (folder) => {
      const project = join(tmp, "project");
      const data = join(project, folder);
      mkdirSync(data, { recursive: true });
      vi.stubEnv("KEIKO_STATE_DIR", data);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const alias = join(tmp, "alias");
      symlinkSync(project, alias, "junction");
      const runner = vi.fn<CloneRepositoryRunner>().mockResolvedValue({ status: 202, body: {} });
      const handler = createCloneRepositoryHandler(runner);
      const handlerDeps = deps();
      const clone = (parent: string): Promise<RouteResult> =>
        handler(
          ctx({
            repositoryUrl: "git@example.test:acme/app.git",
            destinationPath: join(parent, "repo"),
          }),
          handlerDeps,
        );

      for (const parent of [project, alias]) {
        await expect(clone(parent)).resolves.toMatchObject({ status: 202 });
        await expect(clone(join(parent, folder))).resolves.toMatchObject({
          status: 403,
          body: { error: { code: "DESTINATION_DENIED" } },
        });
      }
      expect(runner).toHaveBeenCalledTimes(2);
    },
  );

  it("refuses a denied destination as DESTINATION_DENIED before invoking git", async () => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const result = await createCloneRepositoryHandler(cloneRunner)(
      ctx({ repositoryUrl: "git@example.test:acme/app.git", destinationPath: join(tmp, ".ssh") }),
      deps(),
    );
    expect(result).toMatchObject({ status: 403, body: { error: { code: "DESTINATION_DENIED" } } });
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  // A destination Keiko cannot inspect is no proof of a free one: it is refused before git starts.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a destination it cannot inspect before invoking git",
    async () => {
      const sealed = join(tmp, "sealed");
      mkdirSync(sealed);
      chmodSync(sealed, 0o600);
      try {
        const cloneRunner = vi.fn(() => Promise.resolve(null));
        const result = await createCloneRepositoryHandler(cloneRunner)(
          ctx({
            repositoryUrl: "git@example.test:acme/app.git",
            destinationPath: join(sealed, "app"),
          }),
          deps(),
        );
        expect(result).toMatchObject({
          status: 403,
          body: { error: { code: "DESTINATION_DENIED" } },
        });
        expect(cloneRunner).not.toHaveBeenCalled();
      } finally {
        chmodSync(sealed, 0o700);
      }
    },
  );

  it.each([
    ["inside Keiko's own data folder", join("app-data", "repo"), join("app-data", "keiko-ui.db")],
    ["around Keiko's own data", "repo", join("repo", "state", "keiko-ui.db")],
  ])(
    "refuses a destination %s as DESTINATION_DENIED before invoking git",
    async (_name, destination, database) => {
      mkdirSync(join(tmp, "app-data"));
      const cloneRunner = vi.fn(() => Promise.resolve(null));
      const result = await createCloneRepositoryHandler(cloneRunner)(
        ctx({
          repositoryUrl: "git@example.test:acme/app.git",
          destinationPath: join(tmp, destination),
        }),
        { ...deps(), uiDbPath: join(tmp, database) },
      );
      expect(result).toMatchObject({
        status: 403,
        body: { error: { code: "DESTINATION_DENIED" } },
      });
      expect(cloneRunner).not.toHaveBeenCalled();
      expect(store.listProjects()).toHaveLength(0);
    },
  );

  it("preserves PROJECT_EXISTS after a successful clone", async () => {
    const destination = join(tmp, "registered-app");
    const cloneRunner = vi.fn((_repositoryUrl: string, destinationPath: string) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      return Promise.resolve(null);
    });
    const baseDeps = deps();
    const failingStore = new Proxy(baseDeps.store, {
      get(target, property, receiver): unknown {
        if (property === "createProject") {
          return (): never => {
            throw new UiStoreError("PROJECT_EXISTS", "Project already registered.", 409);
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const result = await createCloneRepositoryHandler(cloneRunner)(
      ctx({
        repositoryUrl: "https://github.com/acme/app.git",
        destinationPath: destination,
      }),
      { ...baseDeps, store: failingStore },
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "PROJECT_EXISTS" } });
  });

  // KEIKO-0341: parse/shape/validation failures must produce pairwise distinguishable
  // messages instead of collapsing into one opaque "The clone request is invalid."
  it("distinguishes malformed JSON, missing repositoryUrl, and missing destinationPath in the error message", async () => {
    const cloneRunner = vi.fn(() => Promise.resolve(null));
    const handler = createCloneRepositoryHandler(cloneRunner);
    const malformed = await handler(ctxRaw("{not json at all"), deps());
    const missingRepositoryUrl = await handler(
      ctx({ destinationPath: join(tmp, "app-a") }),
      deps(),
    );
    const missingDestination = await handler(
      ctx({ repositoryUrl: "https://github.com/acme/app.git" }),
      deps(),
    );

    const messages = [malformed, missingRepositoryUrl, missingDestination].map((result) => {
      expect(result.status).toBe(400);
      const body = result.body as { readonly error?: { readonly message?: unknown } };
      const message = body.error?.message;
      expect(typeof message).toBe("string");
      return message as string;
    });
    expect(new Set(messages).size).toBe(3);
    expect(messages[0]).toMatch(/JSON/u);
    expect(messages[1]).toMatch(/repositoryUrl/u);
    expect(messages[2]).toMatch(/destinationPath/u);
    expect(cloneRunner).not.toHaveBeenCalled();
  });

  // KEIKO-0341 coverage extension: prove each remaining typed error class also
  // surfaces its own distinguishable message and never invokes cloneRunner.
  it.each([
    {
      caseName: "non-object body (bare JSON array)",
      rawBody: JSON.stringify([{ repositoryUrl: "x", destinationPath: "/tmp/a" }]),
      matcher: /object/u,
    },
    {
      caseName: "non-string repositoryUrl (numeric)",
      rawBody: JSON.stringify({ repositoryUrl: 42, destinationPath: "/tmp/app" }),
      matcher: /repositoryUrl.*string/u,
    },
    {
      caseName: "whitespace-only repositoryUrl (empty after trim)",
      rawBody: JSON.stringify({ repositoryUrl: "   ", destinationPath: "/tmp/app" }),
      matcher: /repositoryUrl.*required/u,
    },
  ])(
    "rejects a $caseName with a distinguishable message and never runs the cloner",
    async (input) => {
      const cloneRunner = vi.fn(() => Promise.resolve(null));
      const handler = createCloneRepositoryHandler(cloneRunner);
      const result = await handler(ctxRaw(input.rawBody), deps());
      expect(result.status).toBe(400);
      const body = result.body as { readonly error?: { readonly message?: unknown } };
      const message = body.error?.message;
      expect(typeof message).toBe("string");
      expect(message as string).toMatch(input.matcher);
      expect(cloneRunner).not.toHaveBeenCalled();
    },
  );
});

// The clone outcome projection is exercised directly: it is the only place that decides what a user
// is told about a failed clone, and the runner's two self-imposed stops (wall clock vs byte cap) plus
// the remote-cause vocabulary must never collapse into one opaque "check the URL and credentials".
function cloneResult(overrides: Partial<GitProcessResult>): GitProcessResult {
  return {
    exitCode: 128,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
    ...overrides,
  };
}

function cloneCode(result: GitProcessResult): string | undefined {
  const outcome = classifyCloneOutcome(result);
  if (outcome === null) return undefined;
  const body = outcome.body as { readonly error?: { readonly code?: string } };
  return body.error?.code;
}

describe("classifyCloneOutcome", () => {
  // The Add-repository dialog reads each clone refusal through the contract's table (#4616): a code
  // missing there would show the server's English sentence in every language.
  it.each([
    ["a missing Git", { exitCode: 127 }],
    ["refused credentials", { stderr: "fatal: Authentication failed for 'https://x/'" }],
    ["refused access", { stderr: "remote: Permission to acme/app.git denied to user." }],
    ["a missing repository", { stderr: "ERROR: Repository not found." }],
    ["an unreachable host", { stderr: "fatal: unable to access 'x': Could not resolve host: x" }],
    ["an untrusted host key", { stderr: "Host key verification failed." }],
    [
      "an untrusted certificate",
      {
        stderr:
          "fatal: unable to access 'https://x/': SSL certificate problem: self-signed certificate",
      },
    ],
    ["a timeout", { truncated: true, timedOut: true }],
    ["an output cap", { truncated: true }],
    ["an unsafe destination", { stderr: "fatal: detected dubious ownership in repository" }],
    ["any other failure", { stderr: "fatal: something else", exitCode: 1 }],
  ] as const)("answers %s with a code the dialog names in plain words", (_case, result) => {
    const code = cloneCode(cloneResult(result));
    expect(code).toBeDefined();
    expect(Object.hasOwn(GIT_CLIENT_CLONE_REFUSAL_BY_CODE, code ?? "")).toBe(true);
  });

  it("names the class of every code the clone route answers beyond git's own failures", () => {
    for (const code of [
      "GIT_CLONE_PRIVATE_NEEDS_POD",
      "GIT_CLONE_CONNECTION_UNAVAILABLE",
      "GIT_CLONE_REGISTRATION_FAILED",
      "GIT_CLONE_PUBLISH_FAILED",
      "GIT_CLONE_POD_AMBIGUOUS",
    ])
      expect(GIT_CLIENT_CLONE_REFUSAL_BY_CODE[code], code).not.toBeUndefined();
  });

  it("returns no failure for a clean clone", () => {
    expect(classifyCloneOutcome(cloneResult({ exitCode: 0 }))).toBeNull();
  });

  it("separates the wall-clock timeout from the output byte cap", () => {
    const timedOut = classifyCloneOutcome(cloneResult({ truncated: true, timedOut: true }));
    expect(timedOut?.status).toBe(504);
    expect(cloneCode(cloneResult({ truncated: true, timedOut: true }))).toBe("GIT_CLONE_TIMEOUT");
    expect(cloneCode(cloneResult({ truncated: true, timedOut: false }))).toBe(
      "GIT_CLONE_OUTPUT_TRUNCATED",
    );
  });

  it("keeps git-missing on its own status", () => {
    const outcome = classifyCloneOutcome(
      cloneResult({ exitCode: 127, stderr: "git executable unavailable" }),
    );
    expect(outcome?.status).toBe(503);
    expect(cloneCode(cloneResult({ exitCode: 127 }))).toBe("GIT_UNAVAILABLE");
  });

  it("distinguishes credentials, a missing repository, and an unreachable host", () => {
    expect(
      cloneCode(cloneResult({ stderr: "fatal: Authentication failed for 'https://x/'" })),
    ).toBe("GIT_CLONE_AUTH_FAILED");
    expect(
      cloneCode(cloneResult({ stderr: "remote: Permission to acme/app.git denied to user." })),
    ).toBe("GIT_CLONE_PERMISSION_DENIED");
    expect(cloneCode(cloneResult({ stderr: "ERROR: Repository not found." }))).toBe(
      "GIT_CLONE_NOT_FOUND",
    );
    expect(
      cloneCode(
        cloneResult({
          stderr: "fatal: unable to access 'https://x/': Could not resolve host: x",
        }),
      ),
    ).toBe("GIT_CLONE_REMOTE_UNAVAILABLE");
    expect(cloneCode(cloneResult({ stderr: "Host key verification failed." }))).toBe(
      "GIT_CLONE_HOST_KEY_UNTRUSTED",
    );
    expect(
      cloneCode(
        cloneResult({
          stderr:
            "fatal: unable to access 'https://x/': SSL certificate problem: self-signed certificate",
        }),
      ),
    ).toBe("GIT_CLONE_CERTIFICATE_NOT_TRUSTED");
  });

  it("still falls back to the generic failure for an unrecognized non-zero exit", () => {
    const outcome = classifyCloneOutcome(
      cloneResult({ stderr: "fatal: something else", exitCode: 1 }),
    );
    expect(outcome?.status).toBe(409);
    expect(cloneCode(cloneResult({ stderr: "fatal: something else", exitCode: 1 }))).toBe(
      "GIT_CLONE_FAILED",
    );
  });

  it("never echoes the raw git output into the user-visible message", () => {
    const secretish = "fatal: unable to access 'https://user:hunter2@example.com/x.git/'";
    const outcome = classifyCloneOutcome(cloneResult({ stderr: secretish }));
    expect(JSON.stringify(outcome?.body)).not.toContain("hunter2");
  });

  // KEIKO-0341/#2903: `aborted: true` (the bounded caller disconnected) must classify as its own
  // request-scope cancellation, never as the output-truncation or generic-failure rows it would
  // otherwise fall through to.
  it("reports a caller-aborted clone as a 499 cancellation, not truncation or a generic failure", () => {
    const outcome = classifyCloneOutcome(cloneResult({ truncated: true, aborted: true }));
    expect(outcome?.status).toBe(499);
    expect(cloneCode(cloneResult({ truncated: true, aborted: true }))).toBe("GIT_CLONE_CANCELLED");
  });
});

describe("clone route activity log (AGENTS.md §8 Rule 1)", () => {
  // A failed clone answers with a content-free typed message (CLONE_FAILURE) and nothing else: the
  // git output that says WHY stays at the spawn boundary by design. Without a log line the
  // operator's whole record of a failed clone was one `http`/`request` line and a status code.

  function ctxWithCorrelation(body: unknown, correlationId: string): RouteContext {
    return { ...ctx(body), correlationId };
  }

  it("logs an oversized clone body's rejection under the request's correlation id", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const cloneRunner = vi.fn<CloneRepositoryRunner>();
      const handler = createCloneRepositoryHandler(cloneRunner);
      const result = await handler(
        ctxWithCorrelation({ repositoryUrl: "x".repeat(40_000) }, "corr-clone-oversized-01"),
        deps(),
      );
      expect(result).toMatchObject({ status: 413, body: { error: { code: "PAYLOAD_TOO_LARGE" } } });
      expect(cloneRunner).not.toHaveBeenCalled();
      // The rejection line joins the request that answered 413, not the unknown correlation.
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          op: "http.request.body.rejected",
          correlationId: "corr-clone-oversized-01",
        }),
      );
    } finally {
      resetServerLogger();
    }
  });

  it("reports a failed clone under the request's correlation id, with no git output in the line", async () => {
    const activity = captureActivityLog();
    // Hermetic on purpose: cloning a local path that does not exist fails inside git in
    // milliseconds with no DNS lookup and no socket. A remote URL — even a reserved `.invalid`
    // one — would put a real name resolution in the test's path.
    const missingSource = join(tmp, "no-such-source");
    const cloneRunner: CloneRepositoryRunner = async (_repositoryUrl, destinationPath, runner) => {
      // Drives the OBSERVED runner the handler built, exactly as the production clone does — the
      // wiring is what is under test, so the test must not re-implement it.
      await runner(["clone", "--", missingSource, destinationPath], {
        cwd: tmp,
        maxBytes: 4096,
        timeoutMs: 30_000,
      });
      return null;
    };
    const handler = createCloneRepositoryHandler(cloneRunner, activity.sink);

    await handler(
      ctxWithCorrelation(
        {
          repositoryUrl: "https://github.com/acme/app.git",
          destinationPath: join(tmp, "clone-target"),
        },
        "corr-clone-000001",
      ),
      deps(),
    );

    const failures = activity.events.filter((event) => event.op === "git.process.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      category: "diagnostic",
      correlationId: "corr-clone-000001",
      extra: { subcommand: "clone" },
    });
    // The source path is in the argv the observed runner was handed and in git's own stderr; the
    // line records the subcommand and the exit status, and neither of those.
    expect(JSON.stringify(failures[0])).not.toContain("no-such-source");
  });
});

describe("clone route cancellation, cleanup and progress", () => {
  const url = "https://github.com/acme/app.git";

  it("removes the folder a failed clone left behind, and only that folder", async () => {
    const sibling = join(tmp, "keep-me");
    mkdirSync(sibling);
    const destination = join(tmp, "app");
    const cloneRunner = vi.fn((_url: string, destinationPath: string) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      return Promise.resolve({ status: 409, body: {} });
    });
    const result = await createCloneRepositoryHandler(cloneRunner)(
      ctx({ repositoryUrl: url, destinationPath: destination }),
      deps(),
    );
    expect(result.status).toBe(409);
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("stops git and removes the partial folder when the connection closes", async () => {
    const destination = join(tmp, "app");
    const context = ctx({ repositoryUrl: url, destinationPath: destination });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cloneRunner: CloneRepositoryRunner = (_url, destinationPath, _runner, run) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      started();
      return new Promise((resolve) => {
        run?.signal?.addEventListener("abort", () => {
          resolve({ status: 499, body: {} });
        });
      });
    };
    const pending = createCloneRepositoryHandler(cloneRunner)(context, deps());
    await running;
    context.res.emit("close");
    expect((await pending).status).toBe(499);
    expect(existsSync(destination)).toBe(false);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("does not register a clone that finished only after the person cancelled", async () => {
    const destination = join(tmp, "app");
    const context = ctx({ repositoryUrl: url, destinationPath: destination });
    const cloneRunner: CloneRepositoryRunner = (_url, destinationPath) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      context.res.emit("close");
      return Promise.resolve(null);
    };
    const result = await createCloneRepositoryHandler(cloneRunner)(context, deps());
    expect(result.status).toBe(499);
    expect(existsSync(destination)).toBe(false);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("streams progress and the project when the client asks for an event stream", async () => {
    const destination = join(tmp, "app");
    const context = ctx({ repositoryUrl: url, destinationPath: destination });
    context.req.headers.accept = "text/event-stream";
    const written: string[] = [];
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      writableFinished: false,
      destroyed: false,
      writableEnded: false,
      writeHead: vi.fn(),
      flushHeaders: vi.fn(),
      write: (chunk: string): boolean => {
        written.push(chunk);
        return true;
      },
      end: (): void => {
        Object.assign(res, { writableFinished: true, writableEnded: true });
      },
    }) as unknown as ServerResponse;
    const cloneRunner: CloneRepositoryRunner = (_url, destinationPath, _runner, run) => {
      mkdirSync(join(destinationPath, ".git"), { recursive: true });
      run?.onProgress?.({ phase: "receiving", percent: 7 });
      run?.onRedirect?.("https://mirror.example/app.git");
      return Promise.resolve(null);
    };
    const outcome = await createCloneHandler(cloneRunner, undefined, () =>
      Promise.resolve([{ address: "203.0.113.4" }]),
    )({ ...context, res }, deps());
    expect(outcome).toBe(STREAMING);
    const text = written.join("");
    expect(text).toContain('event: progress\ndata: {"phase":"receiving","percent":7}');
    expect(text).toContain('event: redirect\ndata: {"address":"https://mirror.example/app.git"}');
    expect(text).toContain("event: result");
    expect(text).toContain(destination);
    expect(res.writableEnded).toBe(true);
  });

  it("answers a GitHub refusal with the Pod hint code, other hosts with the plain one", () => {
    const refused = cloneResult({ stderr: "ERROR: Repository not found." });
    expect(classifyCloneOutcome(refused, true)?.body).toMatchObject({
      error: { code: "GIT_CLONE_PRIVATE_NEEDS_POD" },
    });
    expect(classifyCloneOutcome(refused, false)?.body).toMatchObject({
      error: { code: "GIT_CLONE_NOT_FOUND" },
    });
    // A network failure is not an access question, whatever the host.
    expect(
      classifyCloneOutcome(cloneResult({ stderr: "Could not resolve host: x" }), true)?.body,
    ).toMatchObject({ error: { code: "GIT_CLONE_REMOTE_UNAVAILABLE" } });
  });

  it("names the silence bound, not a total limit, when git goes quiet", () => {
    const outcome = classifyCloneOutcome(cloneResult({ truncated: true, timedOut: true }));
    expect(JSON.stringify(outcome?.body)).toContain("no progress");
  });
});
