import { Buffer } from "node:buffer";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { pathToFileURL, URL } from "node:url";
import { expect, it, vi } from "vitest";
import { gitEnv } from "@oscharko-dev/keiko-git";
import { createGitHubPushCredentialChannel } from "../../packages/keiko-server/dist/github/pushCredentialChannel.js";
import { createGitHubNativeFetch } from "../../packages/keiko-server/dist/gitDelivery/githubNativeFetch.js";

// The product's own sync budget: a runner that stalls for a moment does not end a healthy fetch.
const SYNC_TIMEOUT_MS = 30_000;
const TEST_CREDENTIAL = "synthetic-loopback-only";
const AUTHORIZATION = `Basic ${Buffer.from(`x-access-token:${TEST_CREDENTIAL}`).toString("base64")}`;

function nativeGit(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function openssl(cwd) {
  if (process.platform !== "win32") return "openssl";
  const gitExec = nativeGit(cwd, "--exec-path");
  const bundled = resolve(gitExec, "../../../usr/bin/openssl.exe");
  return existsSync(bundled) ? bundled : "openssl";
}

function createTls(cwd) {
  execFileSync(
    openssl(cwd),
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
    ],
    { cwd, stdio: "ignore", timeout: 10_000 },
  );
  return { cert: readFileSync(join(cwd, "cert.pem")), key: readFileSync(join(cwd, "key.pem")) };
}

function writeCgiHeaders(response, raw) {
  const headers = {};
  let status = 200;
  for (const header of raw.toString().split("\r\n")) {
    const pivot = header.indexOf(":");
    const name = header.slice(0, pivot);
    const value = header.slice(pivot + 1).trim();
    if (name.toLowerCase() === "status") status = Number(value.slice(0, 3));
    else headers[name] = value;
  }
  response.writeHead(status, headers);
}

function pipeCgiResponse(stream, response) {
  let pending = Buffer.alloc(0);
  let sent = false;
  stream.on("data", (data) => {
    if (sent) {
      response.write(data);
      return;
    }
    pending = Buffer.concat([pending, data]);
    const delimiter = pending.indexOf("\r\n\r\n");
    if (delimiter === -1) return;
    writeCgiHeaders(response, pending.subarray(0, delimiter));
    response.write(pending.subarray(delimiter + 4));
    sent = true;
  });
  stream.on("end", () => response.end());
}

function runHttpBackend(root, request, response, network) {
  if (request.headers.authorization !== AUTHORIZATION) {
    network.challenges += 1;
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="synthetic"' }).end();
    return;
  }
  network.authenticated += 1;
  network.onAuthenticated?.();
  const url = new URL(request.url, "https://127.0.0.1");
  const cgi = spawn("git", ["http-backend"], {
    env: {
      ...gitEnv(),
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: "x-access-token",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      CONTENT_LENGTH: request.headers["content-length"] ?? "",
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  cgi.on("error", () => response.destroy());
  if (url.pathname.endsWith("/git-upload-pack")) {
    cgi.stdout.on("data", (chunk) => {
      network.fetchBytes += chunk.length;
    });
  }
  pipeCgiResponse(cgi.stdout, response);
  request.pipe(cgi.stdin);
}

function commit(cwd) {
  nativeGit(
    cwd,
    "-c",
    "user.name=Lab",
    "-c",
    "user.email=lab@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "Synthetic",
  );
}

function fixtureBytes() {
  const bytes = Buffer.alloc(2 * 1024 * 1024);
  for (let offset = 0; offset < bytes.length; offset += 32) {
    createHash("sha256").update(String(offset)).digest().copy(bytes, offset);
  }
  return bytes;
}

function createRepository(root) {
  const source = join(root, "source");
  const team = join(root, "team");
  const bare = join(team, "project.git");
  mkdirSync(source);
  mkdirSync(team);
  nativeGit(source, "init", "-qb", "main", "--template=");
  writeFileSync(join(source, "fixture.bin"), fixtureBytes());
  nativeGit(source, "add", "--", "fixture.bin");
  commit(source);
  nativeGit(team, "init", "--bare", "-qb", "main", "--template=", bare);
  return { source, bare, checkout: join(root, "checkout") };
}

function mint(destination, root, events) {
  const channel = createGitHubPushCredentialChannel({
    destination,
    current: () => true,
    resolve: () => TEST_CREDENTIAL,
    record: (outcome) => events.push(outcome),
  });
  const configArgs = [...channel.configArgs, "-c", `http.sslCAInfo=${join(root, "cert.pem")}`];
  if (process.platform === "win32") configArgs.push("-c", "http.schannelUseSSLCAInfo=true");
  return { ...channel, configArgs };
}

function pushFailureClass(stderr) {
  if (/certificate|ssl certificate|schannel:/iu.test(stderr)) return "tls";
  if (/EBADF|bad file descriptor|unsupported fd/iu.test(stderr)) return "credential-descriptor";
  if (/could not read username|authentication failed|access denied/iu.test(stderr))
    return "credential-rejected";
  return "native-git-failure";
}

async function push(source, destination, grant, network) {
  const dispatch = grant.wrapSpawn((command, args, options) => {
    expect(JSON.stringify({ args, env: options.env }).includes(TEST_CREDENTIAL)).toBe(false);
    return spawn(command, args, options);
  });
  const git = dispatch(
    "git",
    [
      ...grant.configArgs,
      "-c",
      "http.followRedirects=false",
      "push",
      destination.href,
      "HEAD:refs/heads/main",
    ],
    {
      cwd: source,
      env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "https" },
      signal: globalThis.AbortSignal.timeout(8000),
      shell: false,
    },
  );
  git.stdout.resume();
  const stderr = [];
  git.stderr.on("data", (chunk) => stderr.push(chunk));
  const [exitCode] = await once(git, "close");
  const label = pushFailureClass(Buffer.concat(stderr).toString("utf8"));
  expect(
    exitCode,
    `${label}; challenges=${String(network.challenges)}; authenticated=${String(network.authenticated)}`,
  ).toBe(0);
}

function syncThroughConnector(
  root,
  checkout,
  destination,
  events,
  args,
  {
    importIsCurrent = () => Promise.resolve(true),
    reportNegotiation,
    activityLog,
    scratchRoot,
    removeScratch,
  } = {},
) {
  return createGitHubNativeFetch({
    remoteAlias: "origin",
    remoteUrl: destination.href,
    credential: mint(destination, root, events),
    fetchIsCurrent: () => true,
    importIsCurrent,
    reportNegotiation,
    activityLog,
    scratchRoot,
    removeScratch,
  })(["--no-pager", "-C", checkout, ...args], {
    cwd: checkout,
    timeoutMs: SYNC_TIMEOUT_MS,
    maxBytes: 16_384,
  });
}

async function nativeSync({ root, repository, destination, events, network }) {
  const { checkout, bare, source } = repository;
  nativeGit(root, "clone", "--no-hardlinks", bare, checkout);
  nativeGit(checkout, "branch", "--move", "feature/client=work");
  const before = nativeGit(checkout, "rev-parse", "HEAD");
  nativeGit(checkout, "remote", "set-url", "origin", destination.href);
  nativeGit(checkout, "config", "--add", "remote.origin.fetch", "+refs/notes/*:refs/notes/*");
  commit(source);
  await push(source, destination, mint(destination, root, events), network);
  const expected = nativeGit(bare, "rev-parse", "refs/heads/main");
  nativeGit(bare, "update-ref", "refs/notes/synthetic", expected);
  nativeGit(bare, "tag", "follow-on-pull", expected);
  const stopped = [];
  const activityLog = {
    write: (event) => {
      if (event.op === "github.fetch.stage-failed") stopped.push(event.extra.stage);
    },
  };
  const sync = (args, importIsCurrent) =>
    syncThroughConnector(root, checkout, destination, events, args, {
      importIsCurrent,
      activityLog,
    });
  const refused = await sync(["fetch", "--no-tags", "origin"], () => Promise.resolve(false));
  // The stage first: a fetch that stopped for another reason names it here.
  expect(stopped).toEqual(["authority-changed"]);
  expect(refused.aborted).toBe(true);
  expect(nativeGit(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(before);
  const previousBytes = network.fetchBytes;
  expect((await sync(["fetch", "--no-tags", "origin"])).exitCode).toBe(0);
  expect(network.fetchBytes - previousBytes).toBeLessThan(128 * 1024);
  expect(nativeGit(checkout, "rev-parse", "refs/notes/synthetic")).toBe(expected);
  expect(nativeGit(checkout, "tag", "--list", "follow-on-pull")).toBe("");
  expect(nativeGit(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(expected);
  expect(nativeGit(checkout, "rev-parse", "HEAD")).toBe(before);
  expect((await sync(["pull", "--ff-only", "--no-edit"])).exitCode).toBe(0);
  expect(nativeGit(checkout, "rev-parse", "HEAD")).toBe(expected);
  expect(nativeGit(checkout, "symbolic-ref", "--short", "HEAD")).toBe("feature/client=work");
  expect(nativeGit(checkout, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
  expect(nativeGit(checkout, "rev-parse", "refs/tags/follow-on-pull")).toBe(expected);
  nativeGit(checkout, "config", "remote.origin.prune", "true");
  nativeGit(checkout, "config", "remote.origin.pruneTags", "true");
  nativeGit(checkout, "update-ref", "refs/remotes/origin/stale", before);
  nativeGit(checkout, "tag", "stale", before);
  expect((await sync(["fetch", "--no-tags", "origin"])).exitCode).toBe(0);
  expect(nativeGit(checkout, "remote", "get-url", "origin")).toBe(destination.href);
  expect(nativeGit(checkout, "branch", "--remote", "--list", "origin/stale")).toBe("");
  expect(nativeGit(checkout, "tag", "--list", "stale")).toBe("");
  expect(nativeGit(checkout, "rev-parse", "refs/tags/follow-on-pull")).toBe(expected);
}

async function withNativeHttps(run) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-native-"));
  const events = [];
  const network = { challenges: 0, authenticated: 0, fetchBytes: 0 };
  const server = createServer(createTls(root), (req, res) =>
    runHttpBackend(root, req, res, network),
  );
  try {
    const repository = createRepository(root);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected a loopback port");
    const destination = new URL(`https://127.0.0.1:${address.port}/team/project.git`);
    await run({ root, repository, destination, events, network });
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}

it("keeps the dedicated Git credentials inside native HTTPS push, fetch and pull", async () => {
  await withNativeHttps(async ({ root, repository, destination, events, network }) => {
    await push(repository.source, destination, mint(destination, root, events), network);
    expect(nativeGit(repository.bare, "rev-parse", "refs/heads/main")).toBe(
      nativeGit(repository.source, "rev-parse", "HEAD"),
    );
    expect(events).toEqual(["redeemed"]);
    await nativeSync({ root, repository, destination, events, network });
    expect(events).toEqual(Array(6).fill("redeemed"));
  });
}, 35_000);

it("keeps a successful import when the private fetch directory cannot be removed", async () => {
  await withNativeHttps(async ({ root, repository, destination, events }) => {
    const { checkout, bare, source } = repository;
    nativeGit(root, "clone", "--no-hardlinks", bare, checkout);
    nativeGit(checkout, "remote", "set-url", "origin", destination.href);
    commit(source);
    nativeGit(source, "push", bare, "HEAD:refs/heads/main");
    const terminal = [];
    const result = await syncThroughConnector(root, checkout, destination, events, ["fetch"], {
      activityLog: { write: (event) => terminal.push(event) },
      scratchRoot: join(root, "connector-scratch"),
      removeScratch: (_directory, options) => {
        expect(options).toMatchObject({ recursive: true, force: true, maxRetries: 3 });
        return Promise.reject(new Error("Synthetic cleanup failure"));
      },
    });
    expect(result.exitCode).toBe(0);
    expect(nativeGit(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(
      nativeGit(bare, "rev-parse", "refs/heads/main"),
    );
    const event = terminal.find(({ op }) => op === "github.fetch.stage-failed");
    expect(event).toMatchObject({ extra: { stage: "cleanup" } });
    expect(JSON.stringify(event)).not.toContain(root);
  });
}, 35_000);

it("pulls a branch containing a hash and non-ASCII characters", async () => {
  await withNativeHttps(async ({ root, repository, destination, events }) => {
    const { checkout, bare, source } = repository;
    nativeGit(root, "clone", "--no-hardlinks", bare, checkout);
    nativeGit(checkout, "branch", "--move", "fix/größe#123");
    nativeGit(checkout, "remote", "set-url", "origin", destination.href);
    commit(source);
    nativeGit(source, "push", bare, "HEAD:refs/heads/main");
    const result = await syncThroughConnector(root, checkout, destination, events, [
      "pull",
      "--ff-only",
      "--no-edit",
    ]);
    expect(result.exitCode).toBe(0);
    expect(nativeGit(checkout, "rev-parse", "HEAD")).toBe(
      nativeGit(bare, "rev-parse", "refs/heads/main"),
    );
    expect(nativeGit(checkout, "symbolic-ref", "--short", "HEAD")).toBe("fix/größe#123");
  });
}, 35_000);

it.each([
  ["shallow", "--depth=1"],
  ["partial", "--filter=blob:none"],
])(
  "fetches a missing history from a %s checkout",
  async (kind, cloneOption) => {
    await withNativeHttps(async ({ root, repository, destination, events }) => {
      const { source, checkout, bare } = repository;
      commit(source);
      commit(source);
      nativeGit(source, "push", bare, "HEAD:refs/heads/main");
      nativeGit(bare, "config", "uploadpack.allowFilter", "true");
      nativeGit(
        root,
        "clone",
        "--no-checkout",
        "--no-single-branch",
        cloneOption,
        pathToFileURL(bare).href,
        checkout,
      );
      if (kind === "shallow")
        expect(nativeGit(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
      else expect(nativeGit(checkout, "config", "--get", "remote.origin.promisor")).toBe("true");
      nativeGit(checkout, "remote", "set-url", "origin", destination.href);
      nativeGit(source, "switch", "-c", "older-fork", "HEAD~2");
      writeFileSync(
        join(source, "branch-only.txt"),
        "A change from before the shallow boundary.\n",
      );
      nativeGit(source, "add", "--", "branch-only.txt");
      commit(source);
      nativeGit(source, "push", bare, "HEAD:refs/heads/older-fork");
      const expected = nativeGit(bare, "rev-parse", "refs/heads/older-fork");
      const negotiations = [];
      const fetched = await syncThroughConnector(
        root,
        checkout,
        destination,
        events,
        ["fetch", "--no-tags", "origin"],
        { reportNegotiation: (outcome) => negotiations.push(outcome) },
      );
      expect(fetched.exitCode).toBe(0);
      expect(nativeGit(checkout, "rev-parse", "refs/remotes/origin/older-fork")).toBe(expected);
      expect(
        nativeGit(checkout, "cat-file", "-t", "refs/remotes/origin/older-fork:branch-only.txt"),
      ).toBe("blob");
      expect(events).toEqual(["redeemed"]);
      expect(negotiations).toEqual([kind === "shallow" ? "none-shallow" : "none-promisor"]);
    });
  },
  35_000,
);

it("keeps the effective line endings of a checkout updated through the connector", async () => {
  await withNativeHttps(async ({ root, repository, destination, events }) => {
    const { checkout, bare, source } = repository;
    const home = join(root, "git-home");
    mkdirSync(home);
    writeFileSync(join(home, ".gitconfig"), "[core]\n\tautocrlf = true\n");
    writeFileSync(join(source, ".gitattributes"), "note.txt filter=fixture\n");
    writeFileSync(join(source, "note.txt"), "before\n");
    nativeGit(source, "add", "--", ".gitattributes", "note.txt");
    commit(source);
    nativeGit(source, "push", bare, "HEAD:refs/heads/main");
    nativeGit(root, "-c", "core.autocrlf=true", "clone", "--no-hardlinks", bare, checkout);
    expect(readFileSync(join(checkout, "note.txt"), "utf8")).toBe("before\r\n");
    nativeGit(checkout, "remote", "set-url", "origin", destination.href);
    writeFileSync(join(source, "note.txt"), "after\n");
    nativeGit(source, "add", "--", "note.txt");
    commit(source);
    nativeGit(source, "push", bare, "HEAD:refs/heads/main");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("XDG_CONFIG_HOME", home);
    try {
      const result = await syncThroughConnector(root, checkout, destination, events, [
        "pull",
        "--ff-only",
      ]);
      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(checkout, "note.txt"), "utf8")).toBe("after\r\n");
      expect(nativeGit(checkout, "rev-parse", "HEAD")).toBe(nativeGit(bare, "rev-parse", "main"));
      expect(nativeGit(checkout, "-c", "core.autocrlf=true", "status", "--porcelain")).toBe("");
    } finally {
      vi.unstubAllEnvs();
    }
  });
}, 35_000);

// #4614 AC2: the push channel pushes through real Git over HTTPS with the GitHub CLI absent.
const GH_CLI_NAMES = process.platform === "win32" ? ["gh.exe", "gh.cmd", "gh"] : ["gh"];
const GIT_NAMES = process.platform === "win32" ? ["git.exe", "git.cmd", "git"] : ["git"];

function executableIn(directory, names) {
  return names.map((name) => join(directory, name)).find((candidate) => existsSync(candidate));
}

/**
 * PATH without every directory that holds the GitHub CLI. Where Git shares such a directory
 * (Ubuntu installs both in /usr/bin), only Git is linked into `gitOnly`, so Git stays reachable
 * while `gh` does not.
 */
function pathWithoutGhCli(gitOnly) {
  const directories = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry !== "");
  const kept = directories.filter(
    (directory) => executableIn(directory, GH_CLI_NAMES) === undefined,
  );
  if (kept.some((directory) => executableIn(directory, GIT_NAMES) !== undefined)) {
    return kept.join(delimiter);
  }
  const git = directories
    .map((directory) => executableIn(directory, GIT_NAMES))
    .find((candidate) => candidate !== undefined);
  if (git === undefined) throw new Error("Git is not on PATH");
  mkdirSync(gitOnly, { recursive: true });
  symlinkSync(realpathSync(git), join(gitOnly, basename(git)));
  return [gitOnly, ...kept].join(delimiter);
}

function ghCliResolves(searchPath) {
  return searchPath
    .split(delimiter)
    .some((directory) => directory !== "" && executableIn(directory, GH_CLI_NAMES) !== undefined);
}

function filesBelow(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const location = join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(location) : [location];
  });
}

function filesContaining(directory, secret) {
  return filesBelow(directory).filter(
    (file) => statSync(file).size < 1_048_576 && readFileSync(file).includes(secret),
  );
}

function processListContains(secret) {
  if (process.platform === "win32") return false;
  const listing = execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" });
  return listing.includes(secret);
}

async function pushWithoutGhCli(searchPath, source, url, grant, onSpawn) {
  const env = { ...gitEnv(), GIT_ALLOW_PROTOCOL: "https", PATH: searchPath };
  const dispatch = grant.wrapSpawn((command, args, options) => {
    onSpawn({ args, env: options.env });
    return spawn(command, args, options);
  });
  const git = dispatch(
    "git",
    [...grant.configArgs, "-c", "http.followRedirects=false", "push", url, "HEAD:refs/heads/main"],
    { cwd: source, env, signal: globalThis.AbortSignal.timeout(8000), shell: false },
  );
  git.stdout.resume();
  const stderr = [];
  git.stderr.on("data", (chunk) => stderr.push(chunk));
  const [exitCode] = await once(git, "close");
  return { exitCode, stderr: Buffer.concat(stderr).toString("utf8") };
}

it("pushes through the connector credential channel without gh and refuses reuse and other targets", async () => {
  await withNativeHttps(async ({ root, repository, destination, events, network }) => {
    const { source, bare } = repository;
    const searchPath = pathWithoutGhCli(join(root, "git-only-bin"));
    expect(ghCliResolves(searchPath)).toBe(false);
    execFileSync("git", ["--version"], { env: { PATH: searchPath }, stdio: "ignore" });
    // Positive controls: the scans below can see a present value.
    writeFileSync(join(root, "control.txt"), "positive-control-value");
    expect(filesContaining(root, "positive-control-value")).toEqual([join(root, "control.txt")]);
    if (process.platform !== "win32") expect(processListContains(process.execPath)).toBe(true);
    const spawned = [];
    let processListLeak = false;
    network.onAuthenticated = () => {
      processListLeak ||= processListContains(TEST_CREDENTIAL);
    };
    const grant = mint(destination, root, events);
    const first = await pushWithoutGhCli(searchPath, source, destination.href, grant, (call) =>
      spawned.push(call),
    );
    expect(first.exitCode, first.stderr).toBe(0);
    const pushedHead = nativeGit(source, "rev-parse", "HEAD");
    expect(nativeGit(bare, "rev-parse", "refs/heads/main")).toBe(pushedHead);
    expect(events).toEqual(["redeemed"]);
    expect(network.authenticated).toBeGreaterThan(0);

    // The credential is in no process list, argument vector, environment or configuration file.
    expect(processListLeak).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(JSON.stringify(spawned)).not.toContain(TEST_CREDENTIAL);
    expect(filesContaining(join(source, ".git"), TEST_CREDENTIAL)).toEqual([]);
    expect(filesContaining(bare, TEST_CREDENTIAL)).toEqual([]);

    // The same grant cannot start a second push, and nothing reaches the server for it.
    commit(source);
    const authenticated = network.authenticated;
    await expect(
      pushWithoutGhCli(searchPath, source, destination.href, grant, (call) => spawned.push(call)),
    ).rejects.toThrow("GitHub push credential channel unavailable");
    expect(nativeGit(bare, "rev-parse", "refs/heads/main")).toBe(pushedHead);
    expect(network.authenticated).toBe(authenticated);
    expect(events).toEqual(["redeemed", "channel-unavailable"]);

    // A fresh grant for the same destination cannot be used for another repository on the host.
    const other = join(root, "team", "other.git");
    nativeGit(join(root, "team"), "init", "--bare", "-qb", "main", "--template=", other);
    const otherUrl = new URL("/team/other.git", destination);
    const otherPush = await pushWithoutGhCli(
      searchPath,
      source,
      otherUrl.href,
      mint(destination, root, events),
      (call) => spawned.push(call),
    );
    expect(otherPush.exitCode).not.toBe(0);
    expect(() => nativeGit(other, "rev-parse", "--verify", "refs/heads/main")).toThrow();

    // Nor for another host: the certificate also names localhost, so only the grant refuses.
    const otherHost = new URL(destination);
    otherHost.hostname = "localhost";
    const hostPush = await pushWithoutGhCli(
      searchPath,
      source,
      otherHost.href,
      mint(destination, root, events),
      (call) => spawned.push(call),
    );
    expect(hostPush.exitCode).not.toBe(0);
    expect(nativeGit(bare, "rev-parse", "refs/heads/main")).toBe(pushedHead);
    expect(events).toEqual(["redeemed", "channel-unavailable", "target-refused", "target-refused"]);
    expect(network.authenticated).toBe(authenticated);
    expect(processListLeak).toBe(false);
  });
}, 45_000);
