import { Duplex } from "node:stream";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";

const PRIVATE_CHANNEL_FD = 3;
const MAX_CONTEXT_BYTES = 16_384;
const HELPER = [
  'const { Socket } = require("node:net");',
  'if (process.argv[1] !== "get") process.exit(0);',
  "const channel = new Socket({ fd: 3, readable: true, writable: true });",
  'process.stdin.setEncoding("utf8");',
  'let request = "";',
  'process.stdin.on("data", chunk => {',
  "  request += chunk;",
  "  if (Buffer.byteLength(request) > 16384) process.exit(1);",
  "});",
  'process.stdin.on("end", () => {',
  "  channel.pipe(process.stdout);",
  String.raw`  channel.write(request.trimEnd() + "\n\n");`,
  "});",
  'channel.on("error", () => { process.exitCode = 1; });',
].join(" ");

type CredentialOutcome =
  | "redeemed"
  | "target-refused"
  | "authorization-changed"
  | "invalid-or-expired-token"
  | "storage-unavailable";

interface ChannelOptions {
  readonly destination: URL;
  readonly resolve: () => string | undefined;
  readonly current: () => boolean;
  readonly record: (outcome: CredentialOutcome) => void;
}

export interface GitHubPushCredentialChannel {
  readonly configArgs: readonly string[];
  readonly wrapSpawn: (spawn: SpawnFn) => SpawnFn;
}

function shellQuote(argument: string): string {
  return "'" + argument.replaceAll("'", String.raw`'\''`) + "'";
}

function helperCommand(): string {
  const executable =
    process.platform === "win32" ? process.execPath.replaceAll("\\", "/") : process.execPath;
  return `!exec ${shellQuote(executable)} -e ${shellQuote(HELPER)} --`;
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

function serve(channel: Duplex, options: ChannelOptions): void {
  let pending = "";
  const consume = (chunk: string): void => {
    pending += chunk;
    if (Buffer.byteLength(pending) > MAX_CONTEXT_BYTES) {
      channel.off("data", consume);
      options.record("target-refused");
      channel.end();
      return;
    }
    const end = pending.indexOf("\n\n");
    if (end === -1) return;
    channel.off("data", consume);
    channel.end(credentialReply(options, pending.slice(0, end)));
    pending = "";
  };
  channel.setEncoding("utf8");
  channel.on("data", consume);
  channel.on("error", (): void => {
    channel.destroy();
  });
}

/** Git and its credential helper alone inherit the other end of this one-use channel. */
export function createGitHubPushCredentialChannel(
  options: ChannelOptions,
): GitHubPushCredentialChannel {
  let attached = false;
  return {
    configArgs: [
      "-c",
      "credential.helper=",
      "-c",
      `credential.helper=${helperCommand()}`,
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
        if (attached || !options.current() || settings.stdio !== undefined) {
          throw new Error("GitHub push credential channel unavailable");
        }
        attached = true;
        const child = spawn(command, args, {
          ...settings,
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        });
        const channel = child.stdio[PRIVATE_CHANNEL_FD];
        if (!(channel instanceof Duplex)) {
          child.kill();
          throw new Error("GitHub push credential channel unavailable");
        }
        serve(channel, options);
        return child;
      },
  };
}
