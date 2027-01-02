import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyGitRemoteFailure } from "./classify.js";
import { gitEnv } from "./env.js";
import {
  defaultGitNetworkProcessRunner,
  machineGitTransport,
  gitWorktreeWriteRunner,
  defaultGitProcessRunner,
} from "./runner.js";
import { transportOutsideRepository } from "./repository-transport.js";

let root: string;
let repo: string;
let proxy: string;
let url: string;
const servers: Server[] = [];
const requests: string[] = [];
const companyHeaders: string[] = [];
const options = {
  timeoutMs: 10000,
  maxBytes: 32768,
  transport: { systemFile: join(tmpdir(), "keiko-proxy-fixture-off") },
};

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing fixture port");
  return "http://127.0.0.1:" + String(address.port);
}

async function handleTransfer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const request = new URL(req.url ?? "/", url);
  if (!request.pathname.startsWith("/app.git/")) {
    res.writeHead(403).end();
    return;
  }
  const bytes: Buffer[] = [];
  for await (const chunk of req) if (Buffer.isBuffer(chunk)) bytes.push(chunk);
  const input = Buffer.concat(bytes);
  const reply = execFileSync("git", ["http-backend"], {
    input,
    env: {
      ...gitEnv(),
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: request.pathname,
      QUERY_STRING: request.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"],
      CONTENT_LENGTH: String(input.length),
    },
  });
  const end = reply.indexOf("\r\n\r\n");
  if (end < 0) throw new Error("Missing Git fixture headers");
  for (const header of reply.subarray(0, end).toString().split("\r\n")) {
    const index = header.indexOf(":");
    if (index > 0) res.setHeader(header.slice(0, index), header.slice(index + 1).trim());
  }
  res.end(reply.subarray(end + 4));
}

function fixtureGit(...args: string[]): void {
  execFileSync("git", args, {
    cwd: repo,
    env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" },
    stdio: "ignore",
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keiko-proxy-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("XDG_CONFIG_HOME", root);
  fixtureGit("init", "-q", "--initial-branch=main");
  // An empty helper in the first global file drops every helper of the host, so no test here can
  // reach a real credential store (a keychain window would hang the run).
  mkdirSync(join(root, "git"));
  writeFileSync(join(root, "git", "config"), "[credential]\n helper =\n");
  options.transport.systemFile = join(root, "isolated-system");
  writeFileSync(options.transport.systemFile, "");
  url = (await listen(createServer((_req, res) => res.writeHead(403).end()))) + "/app.git";
  fixtureGit("remote", "add", "origin", url);
  fixtureGit(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  fixtureGit("clone", "--bare", "--", repo, join(root, "app.git"));
  requests.length = 0;
  companyHeaders.length = 0;
  proxy = await listen(
    createServer((req, res) => {
      requests.push(req.url ?? "");
      companyHeaders.push(String(req.headers["x-company"] ?? ""));
      void handleTransfer(req, res).catch(() => res.destroy());
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
  rmSync(root, { force: true, recursive: true });
});

const sources = ["account", "per-url", "system", "keiko", "remote", "user-proxy"] as const;
function settings(source: (typeof sources)[number]): void {
  const section = source === "per-url" ? `http "${url}"` : "http";
  const config = source === "system" ? join(root, "system") : join(root, ".gitconfig");
  const route = source === "remote" ? 'remote "origin"' : section;
  if (source === "user-proxy") proxy = proxy.replace("://", "://fixture:sample%21@");
  // Keiko's proxy fills a gap: with a proxy named in Git, Git's own would win.
  const named = source === "keiko" ? "" : `[${route}]\n proxy = ${proxy}\n`;
  writeFileSync(
    config,
    `${named}[http]\n sslVerify = false\n[core]\n gitProxy = forbidden\n[alias]\n fetch = !exit 99\n`,
  );
}

describe.each(sources)("machine Git via %s proxy", (source) => {
  it.each(["clone", "fetch", "pull", "ls-remote", "pr-head"])(
    "routes %s through the recording proxy",
    async (command) => {
      settings(source);
      const target = command === "clone" ? url : "origin";
      const args =
        command === "clone"
          ? [command, "--", target, join(root, "dest")]
          : command === "pr-head"
            ? [
                "fetch",
                "--no-tags",
                "--",
                "origin",
                "refs/heads/main:refs/keiko/pr-checkout/0123456789abcdef01234567",
              ]
            : [command, target, ...(command === "pull" ? ["HEAD"] : [])];
      const result = await defaultGitNetworkProcessRunner(args, {
        ...options,
        cwd: repo,
        transport: {
          systemFile: source === "system" ? join(root, "system") : options.transport.systemFile,
          governed: () => (source === "keiko" ? { httpsProxy: proxy } : undefined),
        },
      });
      expect(requests.some((request) => request.startsWith(url + "/info/refs"))).toBe(true);
      expect(JSON.stringify(result)).not.toContain("sample");
      expect(result.transportSource).toBe(source === "keiko" ? "keiko" : "git-config");
      expect(result.exitCode, result.stderr).toBe(0);
    },
  );
});

function fetchSettings(): ReturnType<typeof defaultGitNetworkProcessRunner> {
  return defaultGitNetworkProcessRunner(["fetch", "origin"], { ...options, cwd: repo });
}

it("resolves the reviewed original alias for a private remote and keeps the proxy out of options", async () => {
  settings("remote");
  fixtureGit("remote", "add", "reviewed", url);
  const target = { alias: "origin", url, dispatchAlias: "reviewed" };
  for (const command of ["fetch", "ls-remote"]) {
    const result = await defaultGitNetworkProcessRunner([command, "--", "reviewed"], {
      cwd: repo,
      ...options,
      transportTarget: target,
    });
    expect(result.transportSource).toBe("git-config");
  }
  expect(requests.length).toBeGreaterThanOrEqual(2);
});

it.each([
  ["http", "account"],
  ['remote "origin"', "the remote"],
])("prefers the proxy Git names in [%s] (%s) over Keiko's", async (section) => {
  writeFileSync(join(root, ".gitconfig"), `[${section}]\n proxy = ${proxy}\n`);
  const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
    ...options,
    cwd: repo,
    transport: {
      systemFile: options.transport.systemFile,
      governed: () => ({ httpsProxy: "http://127.0.0.1:9" }),
    },
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.transportSource).toBe("git-config");
  expect(requests.length).toBeGreaterThan(0);
});

it("keeps an empty proxy in Git as a direct connection although Keiko has one", async () => {
  writeFileSync(join(root, ".gitconfig"), `[http]\n proxy =\n`);
  const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
    ...options,
    cwd: repo,
    transport: {
      systemFile: options.transport.systemFile,
      governed: () => ({ httpsProxy: proxy }),
    },
  });
  expect(result.transportSource).toBe("git-config");
  expect(requests.some((request) => request.startsWith("http"))).toBe(false);
});

it.each([
  ["the same proxy", (own: string): string => own, "keiko"],
  ["another proxy", (): string => "http://127.0.0.1:9", "git-config"],
] as const)("adds a login only to the proxy Git names (%s)", async (_name, at, source) => {
  writeFileSync(join(root, ".gitconfig"), `[http]\n proxy = ${proxy}\n`);
  const offered = at(proxy).replace("://", "://fixture:opaque-fixture@");
  const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
    ...options,
    cwd: repo,
    transport: {
      systemFile: options.transport.systemFile,
      governed: () => ({ httpsProxy: offered }),
    },
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.transportSource).toBe(source);
  expect(requests.length).toBeGreaterThan(0);
});

describe("the account's own transport settings", () => {
  it.each([
    ["in the global file", "[http]\n extraHeader = X-Company: gate\n"],
    ["URL-scoped", `[http "URL"]\n extraHeader = X-Company: gate\n`],
    ["in an included file", "[include]\n path = company\n"],
  ])("sends an extra header set %s", async (_name, text) => {
    writeFileSync(join(root, "company"), "[http]\n extraHeader = X-Company: gate\n");
    writeFileSync(
      join(root, ".gitconfig"),
      `[http]\n proxy = ${proxy}\n${text.replace("URL", url)}`,
    );
    const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
      ...options,
      cwd: repo,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(companyHeaders).toContain("gate");
  });

  it.each([
    ["an included file", "[include]\n path = company\n"],
    ["a file included for this repository", `[includeIf "gitdir/i:**/repo/**"]\n path = company\n`],
  ])("uses the proxy of %s", async (_name, text) => {
    writeFileSync(join(root, "company"), `[http]\n proxy = ${proxy}\n`);
    writeFileSync(join(root, ".gitconfig"), text);
    const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
      ...options,
      cwd: repo,
    });
    expect(result.transportSource).toBe("git-config");
    expect(requests.some((request) => request.startsWith("http"))).toBe(true);
  });
});

describe("a repository's own transport settings", () => {
  function run(): ReturnType<typeof defaultGitNetworkProcessRunner> {
    return defaultGitNetworkProcessRunner(["fetch", "origin"], { ...options, cwd: repo });
  }

  beforeEach(() => {
    writeFileSync(join(root, ".gitconfig"), `[http]\n proxy = ${proxy}\n`);
  });

  it.each([
    ["certificate verification", "http.sslVerify", "false"],
    ["certificate verification for the address", "http.URL.sslVerify", "false"],
    ["an extra header", "http.extraHeader", "X-Company: gate"],
    ["a certificate authority", "http.sslCAInfo", "/tmp/authority.pem"],
    ["a client certificate", "http.URL.sslCert", "/tmp/client.pem"],
    ["a cookie file", "http.cookieFile", "/tmp/cookies"],
    ["a foreign remote helper", "remote.origin.vcs", "foreign"],
  ])("stops a transfer over %s", async (_name, key, value) => {
    fixtureGit("config", key.replace("URL", url), value.replace("PROXY", proxy));
    const result = await run();
    expect(result.refusal).toBe("repository-transport-setting");
    expect(requests).toEqual([]);
  });

  it.each([["http.URL.proxy"], ["remote.origin.proxy"], ["http.proxy"]])(
    "never sends anything to a proxy named in %s",
    async (key) => {
      const seen: string[] = [];
      const elsewhere = await listen(
        createServer((req, res) => {
          seen.push(req.url ?? "");
          res.writeHead(403).end();
        }),
      );
      writeFileSync(join(root, ".gitconfig"), "");
      fixtureGit("config", key.replace("URL", url), elsewhere);
      await run();
      expect(seen).toEqual([]);
    },
  );

  it.each(["include", "worktree"])("reads the checkout's %s file as its own", async (kind) => {
    if (kind === "include") {
      writeFileSync(join(repo, ".git", "extra"), "[http]\n sslVerify = false\n");
      fixtureGit("config", "include.path", "extra");
    } else {
      fixtureGit("config", "extensions.worktreeConfig", "true");
      fixtureGit("config", "--worktree", "http.sslVerify", "false");
    }
    expect((await run()).refusal).toBe("repository-transport-setting");
    expect(requests).toEqual([]);
  });

  it.each([
    ["http.version", "HTTP/1.1"],
    ["http.postBuffer", "524288"],
    ["http.sslVerify", "true"],
    ["http.followRedirects", "false"],
  ])("keeps the harmless %s", async (key, value) => {
    fixtureGit("config", key, value);
    const result = await run();
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it("leaves the account's own choice in force", async () => {
    appendFileSync(join(root, ".gitconfig"), `[http "${url}"]\n sslVerify = false\n`);
    const result = await run();
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it.each([
    ["an address of another remote", "http.https://elsewhere.invalid/.sslVerify", "false"],
    ["a proxy of another remote", "remote.other.proxy", "http://elsewhere.invalid"],
    ["a helper of another remote", "remote.other.vcs", "foreign"],
  ])("stops a transfer over %s", async (_name, key, value) => {
    fixtureGit("config", key, value);
    expect((await run()).refusal).toBe("repository-transport-setting");
    expect(requests).toEqual([]);
  });

  it("keeps a password of the address off the command line", async () => {
    const secret = ["pass", "word"].join("");
    const pins = await transportOutsideRepository(
      (args) => defaultGitNetworkProcessRunner([...args], { ...options, cwd: repo }),
      repo,
      [`https://bot:${secret}@host.invalid/app.git`],
    );
    expect(pins).toEqual(["-c", "http.https://bot@host.invalid/app.git.sslVerify=true"]);
  });

  it.each([
    ["", "true"],
    ["[http]\n sslVerify = false\n", "false"],
  ])("hands the accepted verification choice to the transfer (%s)", async (global, verify) => {
    writeFileSync(join(root, ".gitconfig"), global);
    const address = "https://host.invalid/app.git";
    const pins = await transportOutsideRepository(
      (args) => defaultGitNetworkProcessRunner([...args], { ...options, cwd: repo }),
      repo,
      [address],
    );
    expect(pins).toEqual(["-c", `http.${address}.sslVerify=${verify}`]);
  });

  it.each(["fetch.bundleURI", "transfer.bundleURI", "fetch.uriProtocols"])(
    "downloads nothing from elsewhere over %s",
    async (key) => {
      const elsewhere = url.replace("/app.git", "/bundle");
      fixtureGit("config", key, key === "fetch.bundleURI" ? elsewhere : "true");
      const result = await run();
      expect(result.exitCode, result.stderr).toBe(0);
      expect(requests.filter((request) => request.includes("bundle"))).toEqual([]);
    },
  );
});

describe("hooks defined in Git configuration", () => {
  // core.hooksPath does not reach them; Git 2.54 and later runs them from any configuration file.
  function hook(event: string): string {
    const marker = join(root, `ran-${event}`);
    fixtureGit("config", "hook.probe.event", event);
    fixtureGit("config", "hook.probe.command", `touch '${marker}'`);
    return marker;
  }

  it("runs none on a transfer", async () => {
    writeFileSync(join(root, ".gitconfig"), `[http]\n proxy = ${proxy}\n`);
    const marker = hook("reference-transaction");
    const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
      ...options,
      cwd: repo,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("runs none during a local read", async () => {
    writeFileSync(join(repo, "file"), "a");
    fixtureGit("add", "file");
    utimesSync(join(repo, "file"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const marker = hook("post-index-change");
    const result = await defaultGitProcessRunner(["diff"], { ...options, cwd: repo });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("runs none while the checkout is rewritten", async () => {
    const marker = hook("post-checkout");
    const result = await gitWorktreeWriteRunner(["switch", "-c", "other"], {
      ...options,
      cwd: repo,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the one deadline of the lookups before a transfer", () => {
  function run(
    governed: () => undefined,
    abortSignal?: AbortSignal,
  ): ReturnType<typeof defaultGitNetworkProcessRunner> {
    return defaultGitNetworkProcessRunner(["fetch", "origin"], {
      ...options,
      cwd: repo,
      ...(abortSignal === undefined ? {} : { abortSignal }),
      transport: { ...options.transport, governed },
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("reports a cancelled lookup as cancelled, not as unusable settings", async () => {
    const controller = new AbortController();
    const result = await run(() => {
      controller.abort();
      throw new Error("lookup stopped");
    }, controller.signal);
    expect(result).toMatchObject({ aborted: true });
    expect(result.refusal).toBeUndefined();
  });

  it("reports a lookup that used up the time as timed out", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const result = await run(() => {
      now.mockReturnValue(options.timeoutMs);
      throw new Error("lookup stopped");
    });
    expect(result).toMatchObject({ timedOut: true });
    expect(result.refusal).toBeUndefined();
  });

  it("gives each later step only the time that is left", async () => {
    writeFileSync(join(root, ".gitconfig"), `[http]\n proxy = ${proxy}\n`);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const timers = vi.spyOn(globalThis, "setTimeout");
    let from = 0;
    await run(() => {
      now.mockReturnValue(options.timeoutMs - 2000);
      from = timers.mock.calls.length;
      return undefined;
    });
    const later = timers.mock.calls.slice(from).map((call) => call[1] ?? 0);
    expect(later.length).toBeGreaterThan(0);
    expect(later.filter((delay) => delay > 2000)).toEqual([]);
  });
});

it.each(["", "direct"])("keeps a deliberate bypass (%s)", async (mode) => {
  const section = mode === "" ? 'remote "origin"' : "http";
  writeFileSync(
    join(root, ".gitconfig"),
    `[http]\n proxy = ${proxy}\n[${section}]\n proxy = ${mode === "" ? "" : proxy}\n`,
  );
  const result = await defaultGitNetworkProcessRunner(["ls-remote", "origin"], {
    cwd: repo,
    ...options,
    transport: {
      ...options.transport,
      governed: () => (mode === "direct" ? { direct: true } : undefined),
    },
  });
  expect(result.exitCode).not.toBe(0);
  expect(requests).toEqual([]);
});

it("ignores includes and proxy settings from the checkout", async () => {
  writeFileSync(join(repo, ".git", "included"), `[http]\n proxy = ${proxy}\n`);
  fixtureGit("config", "include.path", "included");
  fixtureGit("config", "http.proxy", proxy);
  expect((await fetchSettings()).refusal).toBe("repository-transport-setting");
  expect(requests).toEqual([]);
});

it.each([
  "file:///bad",
  "http://h/path",
  "http://h?query",
  "http://u:p%0a@host",
  "http://bad port",
  "http://%zz:pass@h",
])("refuses unusable proxy %s before starting a transfer", async (value) => {
  writeFileSync(join(root, ".gitconfig"), `[http]\n proxy = "${value}"\n`);
  expect(await fetchSettings()).toMatchObject({
    transportSource: "unavailable",
    refusal: "transport-unavailable",
    stdout: "",
  });
  expect(requests).toEqual([]);
});

it("uses the empty proxy and no unlisted TLS or executable setting from the host", async () => {
  const file = join(root, "company");
  writeFileSync(
    join(root, ".gitconfig"),
    `[http]
    sslCAInfo = "${file.replaceAll("\\", "/")}"
    sslCAPath = ~/
    proxySSLCAInfo = ~/bundle
    sslBackend = schannel
    schannelUseSSLCAInfo = true
    proxyAuthMethod = ntlm
    sslVerify = false
    sslCert = never
    extraHeader = no
    proxy =
    [core]
    gitProxy = forbidden
    [credential]
    helper = !exit 55
    [alias]
    clone = !exit 55
    [core]
    hooksPath = /forbidden
    [filter "evil"]
    smudge = exit 55
  `,
  );
  const settings = await machineGitTransport([{ url }], { cwd: repo, ...options }, process.env);
  expect(settings?.env.GIT_CONFIG_COUNT).toBe("7");
  expect(Object.values(settings?.env ?? {})).toContain("schannel");
  expect(JSON.stringify(settings)).not.toMatch(/forbidden|sslverify|sslcert|extraheader|helper/iu);
});

it("prevents a proxy credential echoed by an error from reaching the result or progress", async () => {
  const credentialProxy = await listen(
    createServer((_request, reply) => {
      reply.writeHead(502, "private-fixture").end();
    }),
  );
  const password = "private-fixture";
  const proxyUrl = credentialProxy.replace("://", "://protected-user:" + password + "@");
  const stream: string[] = [];
  const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
    ...options,
    cwd: repo,
    onOutput: (text) => stream.push(text),
    transport: { ...options.transport, governed: () => ({ httpsProxy: proxyUrl }) },
  });
  expect(result.exitCode).not.toBe(0);
  expect(JSON.stringify({ result, stream })).not.toMatch(/protected-user|private-fixture/u);
});

describe.each(["account", "per-url", "system", "keiko"] as const)(
  "host driver with %s routing",
  (source) => {
    it.each(["clone", "switch", "failed-filter"])(
      "uses a real smudge driver over the proxy on %s",
      async (command) => {
        writeFileSync(join(repo, ".gitattributes"), "*.txt filter=check\n");
        writeFileSync(join(repo, "payload.txt"), "file\n");
        fixtureGit("add", ".");
        fixtureGit(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=test@invalid",
          "commit",
          "-qm",
          "filtered",
        );
        execFileSync("git", ["-C", join(root, "app.git"), "fetch", repo, "main:main"], {
          env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" },
        });
        fixtureGit("switch", "--detach", "HEAD^");
        if (command === "failed-filter") proxy = proxy.replace("://", "://fixture:synthetic@");
        const file = source === "system" ? options.transport.systemFile : join(root, ".gitconfig");
        const scoped = source === "per-url" ? `http "${url}"` : "http";
        if (source !== "keiko") writeFileSync(file, `[${scoped}]\n proxy = ${proxy}\n`);
        appendFileSync(
          join(root, ".gitconfig"),
          command === "failed-filter"
            ? '[filter "check"]\n smudge = exit 55\n required = true\n'
            : '[filter "check"]\n smudge = git ls-remote origin HEAD\n required = true\n',
        );
        const folder = join(root, "clone");
        const transfer = {
          ...options,
          cwd: repo,
          transport: {
            ...options.transport,
            governed: (): { readonly httpsProxy: string } | undefined =>
              source === "keiko" ? { httpsProxy: proxy } : undefined,
          },
        };
        const result =
          command === "switch"
            ? await gitWorktreeWriteRunner(["switch", "main"], transfer)
            : await defaultGitNetworkProcessRunner(["clone", "--", url, folder], transfer);
        if (command === "failed-filter") {
          expect(result.exitCode).not.toBe(0);
          expect(result.machineCheckoutFailed).toBe(true);
          expect(result.stderr).toBe("");
          return;
        }
        expect(result.exitCode, result.stderr).toBe(0);
        expect(
          readFileSync(join(command === "switch" ? repo : folder, "payload.txt"), "utf8"),
        ).toContain("HEAD");
        expect(requests.length).toBeGreaterThan(command === "clone" ? 2 : 0);
      },
    );
  },
);

it("resets the account helper during an unreviewed pull join even with an explicit undefined", async () => {
  settings("per-url");
  appendFileSync(join(root, ".gitconfig"), "[credential]\n helper = synthetic-never-run\n");
  fixtureGit("switch", "--detach", "HEAD");
  const joined = await gitWorktreeWriteRunner(["switch", "main"], {
    ...options,
    cwd: repo,
    checkoutRemote: "origin",
    withoutCredentialHelpers: undefined,
  });
  expect(joined.exitCode, joined.stderr).toBe(0);
  expect(joined.credentialHelperSource).toBe("none");
});

it("continues checkout while an active clone is governed by the stall clock", async () => {
  settings("per-url");
  const clock = performance.now.bind(performance);
  const stub = vi
    .spyOn(performance, "now")
    .mockImplementation(() => clock() + (requests.length === 0 ? 0 : 60000));
  try {
    const result = await defaultGitNetworkProcessRunner(
      ["clone", "--progress", "--", url, join(root, "active")],
      { ...options, cwd: repo, stallTimeoutMs: options.timeoutMs },
    );
    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    stub.mockRestore();
  }
});

it("keeps an authentication verdict without exposing the proxy login", async () => {
  const rejecting = await listen(
    createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="synthetic"' }).end();
    }),
  );
  const outcome = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
    ...options,
    cwd: repo,
    transport: {
      ...options.transport,
      governed: () => ({ httpsProxy: rejecting.replace("://", "://fixture:s@") }),
    },
  });
  expect(outcome.stderr).toBe("");
  expect(classifyGitRemoteFailure(outcome)).toBe("auth-failed");
});
it.each(["filter.local.smudge", "merge.local.driver"])(
  "withholds authenticated proxy settings from repository %s",
  async (key) => {
    fixtureGit("config", key, "exit 1");
    settings("user-proxy");
    const result = await gitWorktreeWriteRunner(["switch", "missing-ref"], {
      ...options,
      cwd: repo,
      transport: { ...options.transport, report: vi.fn() },
    });
    expect(result.refusal).toBe("transport-unavailable");
  },
);

it("resolves the selected tracking remote for an unnamed fetch", async () => {
  fixtureGit("remote", "add", "upstream", url);
  fixtureGit("config", "branch.main.remote", "upstream");
  writeFileSync(join(root, ".gitconfig"), `[remote "upstream"]\nproxy = ${proxy}\n`);
  const result = await defaultGitNetworkProcessRunner(["fetch"], { ...options, cwd: repo });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(requests.length).toBeGreaterThan(0);
});

it("forwards the proxy as a child setting on the pull and PR worktree path", async () => {
  settings("per-url");
  const decision = vi.fn();
  const result = await gitWorktreeWriteRunner(["switch", "missing-ref"], {
    ...options,
    cwd: repo,
    transport: { ...options.transport, report: decision },
  });
  expect(decision).toHaveBeenCalledWith("git-config", 1, 0);
  expect(result.transportSource).toBe("git-config");
});

it("treats a refused host probe as unavailable instead of using a partial result", async () => {
  const declined = vi.fn();
  const result = await machineGitTransport(
    [{ url }],
    {
      cwd: repo,
      ...options,
      timeoutMs: 0,
      transport: { ...options.transport, report: declined },
    },
    process.env,
  );
  expect(result).toBeUndefined();
  expect(declined).toHaveBeenCalledWith("unavailable", 1, 0);
});

it("passes only the selected company's HTTPS roots including the proxy's certificate", async () => {
  const bundle = join(root, "company.pem");
  const expected = "https://forge.invalid:8443/org/app.git";
  const config = join(root, ".gitconfig");
  writeFileSync(
    config,
    `[http "${expected}"]
    proxy = https://proxy.invalid:443
    sslCAInfo = ~/other.pem
    sslCAPath = ~/unrelated
    sslBackend = openssl
    sslVerify = false
  `,
  );
  const decision = await machineGitTransport(
    [{ url: expected }],
    {
      cwd: repo,
      ...options,
      transport: { ...options.transport, governed: () => ({ caBundlePath: bundle }) },
    },
    process.env,
  );
  expect(Object.values(decision?.env ?? {}).filter((value) => value === bundle)).toHaveLength(2);
  expect(JSON.stringify(decision)).not.toMatch(/unrelated|other\.pem|sslverify/iu);
});

it("resolves each push destination before dispatch and refuses an unsafe second setting", async () => {
  const targets = [{ url }, { url: "https://other.invalid/app.git" }];
  const scoped = await machineGitTransport(
    targets,
    {
      cwd: repo,
      ...options,
      transport: {
        governed: (address) => (address === url ? { httpsProxy: proxy } : { direct: true }),
      },
    },
    process.env,
  );
  expect(Object.values(scoped?.env ?? {})).toEqual(expect.arrayContaining([proxy, ""]));
  expect(
    await machineGitTransport(
      targets,
      {
        cwd: repo,
        ...options,
        transport: {
          governed: (address) => (address === url ? { httpsProxy: proxy } : { caBundlePath: "" }),
        },
      },
      process.env,
    ),
  ).toBeUndefined();
});

it("honors the direct host proxy reset even when a host proxy is configured", async () => {
  writeFileSync(
    join(root, ".gitconfig"),
    `[http]\n proxy = ${proxy}\n[remote "origin"]\n proxy =\n`,
  );
  expect((await fetchSettings()).exitCode).not.toBe(0);
  expect(requests).toEqual([]);
});

it("adds machine proxy credentials to the output secret set", async () => {
  const route = proxy.replace("://", "://fixture:synthetic@");
  const target = await machineGitTransport(
    [{ url }],
    {
      ...options,
      cwd: repo,
      transport: { ...options.transport, governed: () => ({ httpsProxy: route }) },
    },
    process.env,
  );
  expect(target?.secrets).toContain("synthetic");
  expect(target?.env.GIT_CONFIG_COUNT).toBe("1");
});

// A recording helper in place of the person's keychain. The leading empty value drops every helper
// of the host, so no test here can reach a real credential store.
function recordingHelper(): () => string[] {
  const log = join(root, "helper.log");
  const script = join(root, "helper.sh");
  writeFileSync(log, "");
  writeFileSync(
    script,
    `input=$(cat)\nprintf '%s %s\\n' "$1" "$(printf '%s' "$input" | tr '\\n' ' ')" >> '${log}'\n` +
      `[ "$1" = get ] && printf 'username=remote-user\\npassword=remote-value\\n'\nexit 0\n`,
  );
  appendFileSync(
    join(root, ".gitconfig"),
    `[credential]\n helper =\n helper = "!sh '${script}'"\n`,
  );
  return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
}

it.each(["fetch", "ls-remote", "clone"])(
  "never hands the proxy login to the person's credential store on %s",
  async (command) => {
    const guarded = await listen(
      createServer((req, res) => {
        if (req.headers.authorization === undefined) {
          req.resume();
          res.writeHead(401, { "WWW-Authenticate": 'Basic realm="synthetic"' }).end();
          return;
        }
        void handleTransfer(req, res).catch(() => res.destroy());
      }),
    );
    const routed = guarded.replace("://", "://proxy-user:proxy-value@");
    writeFileSync(join(root, ".gitconfig"), `[http]\n proxy = ${routed}\n`);
    const calls = recordingHelper();
    const args =
      command === "clone" ? ["clone", "--", url, join(root, "copy")] : [command, "origin"];
    const result = await defaultGitNetworkProcessRunner(args, { ...options, cwd: repo });
    expect(result.exitCode).toBe(0);
    const stored = calls().filter((line) => !line.startsWith("get "));
    const proxyHost = `host=${new URL(guarded).host}`;
    expect(stored.filter((line) => line.includes(proxyHost))).toEqual([]);
    // The person's own sign-in at the server is still remembered as before.
    expect(stored.some((line) => line.includes(`host=${new URL(url).host}`))).toBe(true);
  },
);

// No name resolves here, so Git's own `credential approve` stands in for the successful request.
// The address is matched by Git as Git spells it, not as a URL parser rewrites it.
it.each([
  "http://u:p@my_proxy.invalid:8080",
  "socks5h://u:p@prox_y.invalid:3128",
  "http://u:p@Proxy.Invalid:80",
  "u:p@proxy.invalid:3128",
  "http://u:p@[0:0::1]:3128",
  "http://u:p@127.1:3128",
  "http://u:p@b%C3%BCcher.invalid:3128",
  "http://u:p@bücher.invalid:3128",
  "http://u:p@pro%78y.invalid:3128",
  "http://u:@proxy.invalid:3128",
])("keeps Git from storing the login of %s", async (spelled) => {
  const calls = recordingHelper();
  const resolved = await machineGitTransport(
    [{ url }],
    {
      cwd: repo,
      ...options,
      transport: { ...options.transport, governed: () => ({ httpsProxy: spelled }) },
    },
    process.env,
  );
  execFileSync("git", [...(resolved?.configArgs ?? []), "credential", "approve"], {
    cwd: repo,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    // Git parses the address itself, as it does for the proxy it was given.
    input: `url=${spelled.includes("://") ? spelled : "http://" + spelled}\nusername=u\npassword=p\n\n`,
  });
  expect(calls()).toEqual([]);
});

describe("the person's address rewrites", () => {
  const old = "https://mirror.example.invalid/app.git";
  const rules = (body: string): void => {
    writeFileSync(join(root, ".gitconfig"), `${body}\n[http "${url}"]\n proxy = ${proxy}\n`);
  };
  const run = (args: readonly string[]): ReturnType<typeof defaultGitNetworkProcessRunner> =>
    defaultGitNetworkProcessRunner(args, { ...options, cwd: repo });

  it.each(["clone", "fetch", "ls-remote"])(
    "routes %s to the rewritten address with that address's settings",
    async (command) => {
      rules(`[url "${url}"]\n insteadOf = ${old}`);
      fixtureGit("remote", "set-url", "origin", old);
      const folder = join(root, "clone");
      const redirects: string[] = [];
      const report = vi.fn();
      const result = await defaultGitNetworkProcessRunner(
        command === "clone" ? ["clone", "--", old, folder] : [command, "origin"],
        {
          ...options,
          cwd: repo,
          transport: { ...options.transport, report },
          onRedirect: (address) => redirects.push(address),
        },
      );
      expect(redirects).toEqual([url]);
      expect(report).toHaveBeenLastCalledWith("git-config", 1, 1);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(requests[0]).toContain(url + "/info/refs");
      if (command === "clone") {
        expect(readFileSync(join(folder, ".git", "config"), "utf8")).toContain(`url = ${old}`);
      }
    },
  );

  it("takes the longest matching prefix, as Git does", async () => {
    const short = "https://mirror.example.invalid/";
    rules(
      `[url "https://nowhere.example.invalid/"]\n insteadOf = ${short}\n[url "${url}"]\n insteadOf = ${old}`,
    );
    fixtureGit("remote", "set-url", "origin", old);
    expect((await run(["ls-remote", "origin"])).exitCode).toBe(0);
  });

  it("pushes where pushInsteadOf leads and fetches from the stored address", async () => {
    rules(`[url "${url}"]\n pushInsteadOf = ${old}`);
    fixtureGit("remote", "set-url", "origin", old);
    await run(["push", "origin", "HEAD:refs/heads/next"]);
    expect(requests[0]).toBe(url + "/info/refs?service=git-receive-pack");
  });

  it("reaches a folder a rewrite names, as Git does", async () => {
    const target = join(root, "app.git").replaceAll("\\", "/");
    rules(`[url "${target}"]\n insteadOf = ${old}`);
    fixtureGit("remote", "set-url", "origin", old);
    const result = await run(["ls-remote", "origin"]);
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it("never carries a stored password to another address", async () => {
    const stored = old.replace("://", "://person:fixture-secret@");
    rules(`[url "${url}"]\n insteadOf = ${stored}`);
    fixtureGit("remote", "set-url", "origin", stored);
    const result = await run(["ls-remote", "origin"]);
    expect(result.transportSource).toBe("unavailable");
    expect(requests).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
  });

  it.each(["config", "bare"])(
    "clones without a rewrite rule of a repository around the destination (%s)",
    async (form) => {
      rules(`[url "${url}"]\n insteadOf = https://unused.example.invalid/`);
      const outer = join(root, "outer");
      const hostile = `[url "${url}"]\n insteadOf = ${old}\n`;
      if (form === "config") {
        fixtureGit("init", "-q", "--", outer);
        appendFileSync(join(outer, ".git", "config"), hostile);
      } else {
        fixtureGit("init", "-q", "--bare", "--", outer);
        appendFileSync(join(outer, "config"), hostile);
      }
      const result = await defaultGitNetworkProcessRunner(
        ["clone", "--", old, join(outer, "dest")],
        { ...options, cwd: outer },
      );
      expect(result.exitCode).not.toBe(0);
      expect(requests).toEqual([]);
    },
  );

  it("reaches the decided address although the checkout names another one", async () => {
    rules(`[url "${url}"]\n insteadOf = ${old}`);
    fixtureGit("remote", "set-url", "origin", old);
    fixtureGit("config", `url.${url}-elsewhere.insteadOf`, old);
    const result = await run(["fetch", "origin"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(requests[0]).toContain(url + "/info/refs");
    expect(requests.some((request) => request.includes("-elsewhere"))).toBe(false);
  });

  it("clones through a conditional rule of the destination's place, as Git does", async () => {
    const work = join(root, "work").replaceAll("\\", "/");
    mkdirSync(work);
    writeFileSync(join(root, "work-rules"), `[url "${url}"]\n insteadOf = ${old}\n`);
    rules(
      `[includeIf "gitdir:${work}/"]\n path = ${join(root, "work-rules").replaceAll("\\", "/")}`,
    );
    const result = await defaultGitNetworkProcessRunner(["clone", "--", old, join(work, "dest")], {
      ...options,
      cwd: work,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(requests[0]).toContain(url + "/info/refs");
  });

  it("follows a rewrite whose address carries a token, without showing it", async () => {
    const signed = url.replace("://", "://person:fixture-token@");
    rules(`[url "${signed}"]\n insteadOf = ${old}`);
    fixtureGit("remote", "set-url", "origin", old);
    const redirects: string[] = [];
    const result = await defaultGitNetworkProcessRunner(["ls-remote", "origin"], {
      ...options,
      cwd: repo,
      onRedirect: (address) => redirects.push(address),
    });
    expect(result.exitCode).toBe(0);
    expect(requests[0]).toContain("/info/refs");
    expect(JSON.stringify([result, redirects])).not.toContain("fixture-token");
  });

  // Git applies a repository's own rule to its transfers, as it did before this change. It is never
  // silent: the address really reached is named.
  it("names the address a repository's own rule leads to", async () => {
    fixtureGit("config", `url.${url}.insteadOf`, old);
    fixtureGit("remote", "set-url", "origin", old);
    const redirects: string[] = [];
    await defaultGitNetworkProcessRunner(["ls-remote", "origin"], {
      ...options,
      cwd: repo,
      onRedirect: (address) => redirects.push(address),
    });
    expect(redirects).toEqual([url]);
  });
});
