import type { ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lendTempDirectories, makeGitSocketDirectory } from "@oscharko-dev/keiko-security";
import { rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandCancelledError } from "@oscharko-dev/keiko-security/errors/tools";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";

const MAX_CONTEXT_BYTES = 16_384;
const WINDOWS_PIPE_PREFIX = String.raw`\\.\pipe\keiko-git-`;
/** Git hands its environment to the helper; unlike argv, another account cannot read it. */
const NONCE_VARIABLE = "KEIKO_GIT_CREDENTIAL_NONCE";
// The helper Git starts for `get` connects to this channel's own endpoint, proves the nonce and
// relays Git's request and the one reply. Git for Windows starts `!` helpers through MSYS `sh.exe`,
// which does not hand an inherited descriptor to its child, so the channel is a local socket: a
// named pipe on Windows and a Unix socket elsewhere, served once and only while Git runs.
const HELPER = [
  'const { connect } = require("node:net");',
  "const [, endpoint, operation] = process.argv;",
  `const nonce = process.env.${NONCE_VARIABLE} ?? "";`,
  'if (operation !== "get") process.exit(0);',
  'const path = process.platform === "win32" ? ' +
    JSON.stringify(WINDOWS_PIPE_PREFIX) +
    " + endpoint : endpoint;",
  'process.stdin.setEncoding("utf8");',
  'let request = "";',
  'process.stdin.on("data", chunk => {',
  "  request += chunk;",
  "  if (Buffer.byteLength(request) > 16384) process.exit(1);",
  "});",
  'process.stdin.on("end", () => {',
  "  const channel = connect(path);",
  'channel.on("error", () => { process.exitCode = 1; });',
  "  channel.pipe(process.stdout);",
  String.raw`  channel.write(nonce + "\n" + request.trimEnd() + "\n\n");`,
  "});",
].join(" ");

type CredentialOutcome =
  | "redeemed"
  | "target-refused"
  | "authorization-changed"
  | "invalid-or-expired-token"
  | "storage-unavailable"
  /** A connection that failed the channel's own check: a wrong nonce or an oversized request. */
  | "channel-refused"
  /** The endpoint could not be created, so Git's helper had nothing to reach. */
  | "channel-unavailable";

/** The closed, body-free class of an endpoint failure; never a path or a system message. */
export type GitHubCredentialChannelError =
  "address-in-use" | "access-denied" | "name-too-long" | "invalid-endpoint" | "other";

interface ChannelOptions {
  readonly destination: URL;
  readonly resolve: () => string | undefined;
  readonly current: () => boolean;
  readonly record: (
    outcome: CredentialOutcome,
    channelError?: GitHubCredentialChannelError,
  ) => void;
}

export interface GitHubPushCredentialChannel {
  readonly configArgs: readonly string[];
  readonly wrapSpawn: (spawn: SpawnFn) => SpawnFn;
}

interface Endpoint {
  /** What the helper receives: the pipe's random name on Windows, the socket path elsewhere. */
  readonly argument: string;
  readonly listenPath: string;
  /** The owner-only directory that holds the socket; none for a Windows pipe. */
  readonly directory?: string;
}

function createEndpoint(): Endpoint {
  const name = randomBytes(16).toString("base64url");
  if (process.platform === "win32")
    return { argument: name, listenPath: WINDOWS_PIPE_PREFIX + name };
  // The socket lives in a directory only this account may enter, whatever the umask, so another
  // account cannot reach it even after reading the path from Git's process arguments.
  const directory = join(tmpdir(), `keiko-git-${name}`);
  const listenPath = join(directory, "c.sock");
  return { argument: listenPath, listenPath, directory };
}

function channelErrorOf(error: unknown): GitHubCredentialChannelError {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "EADDRINUSE" || code === "EEXIST") return "address-in-use";
  if (code === "EACCES" || code === "EPERM") return "access-denied";
  if (code === "ENAMETOOLONG") return "name-too-long";
  if (code === "EINVAL") return "invalid-endpoint";
  return "other";
}

/** Creates the private directory before Git can learn the endpoint; an existing one is refused. */
function prepareEndpoint(endpoint: Endpoint): void {
  if (endpoint.directory !== undefined) makeGitSocketDirectory(endpoint.directory);
}

function removeEndpoint(endpoint: Endpoint): void {
  if (endpoint.directory !== undefined)
    rmSync(endpoint.directory, { recursive: true, force: true });
}

function shellQuote(argument: string): string {
  return "'" + argument.replaceAll("'", String.raw`'\''`) + "'";
}

function helperCommand(endpoint: string): string {
  const executable =
    process.platform === "win32" ? process.execPath.replaceAll("\\", "/") : process.execPath;
  return `!exec ${shellQuote(executable)} -e ${shellQuote(HELPER)} -- ${shellQuote(endpoint)}`;
}

function targetMatches(context: string, target: URL): boolean {
  const fields = new Map<string, string>();
  for (const line of context.split("\n")) {
    const equals = line.indexOf("=");
    if (equals < 1) return false;
    const key = line.slice(0, equals);
    if (!["protocol", "host", "path"].includes(key)) continue;
    if (fields.has(key)) return false;
    fields.set(key, line.slice(equals + 1));
  }
  return (
    fields.get("protocol") === "https" &&
    fields.get("host") === target.host &&
    fields.get("path") === target.pathname.slice(1)
  );
}

function credentialReply(options: ChannelOptions, context: string): string {
  const { record: recordCredentialOutcome } = options;
  if (!targetMatches(context, options.destination)) {
    recordCredentialOutcome("target-refused");
    return "";
  }
  let token: string | undefined;
  try {
    if (!options.current()) {
      recordCredentialOutcome("authorization-changed");
      return "";
    }
    token = options.resolve();
  } catch {
    recordCredentialOutcome("storage-unavailable");
    return "";
  }
  if (token === undefined || token.length === 0 || /[\r\n\0]/u.test(token)) {
    recordCredentialOutcome("invalid-or-expired-token");
    return "";
  }
  recordCredentialOutcome("redeemed");
  return `username=x-access-token\npassword=${token}\n\n`;
}

function nonceMatches(received: string, nonce: string): boolean {
  const left = Buffer.from(received, "utf8");
  const right = Buffer.from(nonce, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function serve(socket: Socket, options: ChannelOptions, nonce: string): void {
  let pending = "";
  const consume = (chunk: string): void => {
    pending += chunk;
    if (Buffer.byteLength(pending) > MAX_CONTEXT_BYTES) {
      socket.off("data", consume);
      options.record("channel-refused");
      socket.end();
      return;
    }
    const end = pending.indexOf("\n\n");
    if (end === -1) return;
    socket.off("data", consume);
    const message = pending.slice(0, end);
    pending = "";
    const lineEnd = message.indexOf("\n");
    if (lineEnd === -1 || !nonceMatches(message.slice(0, lineEnd), nonce)) {
      options.record("channel-refused");
      socket.end();
      return;
    }
    socket.end(credentialReply(options, message.slice(lineEnd + 1)));
  };
  socket.setEncoding("utf8");
  socket.on("data", consume);
  socket.on("error", (): void => {
    socket.destroy();
  });
}

// Starts the channel and returns what ends it: no new connection, and the one accepted connection
// closed, so a peer that connected and never asked holds nothing open once Git has ended.
function listen(
  endpoint: Endpoint,
  options: ChannelOptions,
  nonce: string,
  child: () => ChildProcess | undefined,
): () => void {
  let accepted: Socket | undefined;
  // Exactly one connection is served; the server stops accepting as soon as it arrives, so a
  // second `get`, or any other local process, finds nothing to connect to.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    accepted = socket;
    server.close();
    serve(socket, options, nonce);
  });
  server.maxConnections = 1;
  // A channel that cannot listen ends Git at once with a recorded cause, instead of leaving it to
  // fail later as an anonymous authentication error.
  server.once("error", (error): void => {
    options.record("channel-unavailable", channelErrorOf(error));
    server.close();
    child()?.kill();
  });
  server.listen(endpoint.listenPath);
  return (): void => {
    server.close();
    accepted?.destroy();
  };
}

function spawnAttached(
  spawn: SpawnFn,
  endpoint: Endpoint,
  options: ChannelOptions,
  nonce: string,
): SpawnFn {
  return (command, args, settings) => {
    try {
      prepareEndpoint(endpoint);
    } catch (error) {
      options.record("channel-unavailable", channelErrorOf(error));
      throw new Error("GitHub push credential channel unavailable", { cause: error });
    }
    let child: ChildProcess | undefined;
    const close = listen(endpoint, options, nonce, () => child);
    const release = (): void => {
      close();
      removeEndpoint(endpoint);
    };
    try {
      const record = lendTempDirectories([endpoint.directory]);
      child = spawn(command, args, {
        ...settings,
        env: { ...settings.env, [NONCE_VARIABLE]: nonce },
      });
      record(child.pid);
      child.once("close", release);
      child.once("error", release);
      return child;
    } catch (error) {
      release();
      throw error;
    }
  };
}

/** Git's credential helper alone reaches this one-use channel, for exactly one connection. */
export function createGitHubPushCredentialChannel(
  options: ChannelOptions,
): GitHubPushCredentialChannel {
  const nonce = randomBytes(32).toString("hex");
  const endpoint = createEndpoint();
  let attached = false;
  return {
    configArgs: [
      "-c",
      "credential.helper=",
      "-c",
      `credential.helper=${helperCommand(endpoint.argument)}`,
      "-c",
      "credential.interactive=false",
      "-c",
      "credential.useHttpPath=true",
      "-c",
      "http.sslVerify=true",
    ],
    wrapSpawn:
      (spawn: SpawnFn): SpawnFn =>
      (command, args, settings) => {
        // Refused before Git starts: record why, so the refusal is not an anonymous failure. A
        // revoked authority is `authorization-changed`; a second attachment is a channel fault.
        // A revoked authority cancels the push the way the check just before dispatch does, so the
        // push settles as stopped, never as an anonymous internal failure.
        if (!options.current()) {
          options.record("authorization-changed");
          throw new CommandCancelledError("GitHub push authority changed before Git started");
        }
        if (attached) {
          options.record("channel-unavailable");
          throw new Error("GitHub push credential channel unavailable");
        }
        attached = true;
        return spawnAttached(spawn, endpoint, options, nonce)(command, args, settings);
      },
  };
}
