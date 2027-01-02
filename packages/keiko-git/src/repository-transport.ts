import type { DestinationRead } from "./effective-destination.js";

/**
 * A repository is workspace input. Its configuration never decides how a transfer proves the
 * server's identity, which way it goes or what it presents: the system and the account's files do.
 * Any such entry counts, whatever address or remote it names: a transfer may reach more than the
 * one it was started for.
 */

/** Downloads a repository or a server could point elsewhere; no transfer needs them. */
export const NO_REDIRECTED_DOWNLOAD_ARGS: readonly string[] = [
  "-c",
  "fetch.bundleURI=",
  "-c",
  "transfer.bundleURI=false",
  "-c",
  "fetch.uriProtocols=",
];

const REPOSITORY_SCOPES: ReadonlySet<string> = new Set(["local", "worktree"]);
const HARMLESS: ReadonlySet<string> = new Set([
  "postbuffer",
  "version",
  "lowspeedlimit",
  "lowspeedtime",
  "maxrequests",
  "minsessions",
  "useragent",
  "keepaliveidle",
  "keepaliveinterval",
  "keepalivecount",
]);
// Values that only tighten what is already the case.
const TIGHTENING: ReadonlyMap<string, RegExp> = new Map([
  ["sslverify", /^(?:true|yes|on|1)$/iu],
  ["followredirects", /^(?:false|no|off|0|initial)$/iu],
]);
const TRANSPORT_KEYS = String.raw`^(http\..*|remote\..*\.(proxy|proxyauthmethod|vcs)|core\.gitproxy)$`;

interface Entry {
  readonly scope: string;
  readonly key: string;
  readonly value: string;
}

// `--show-scope -z` prints `scope NUL key LF value NUL`; a key without a value means true.
async function transportEntries(
  read: DestinationRead,
  cwd: string,
): Promise<readonly Entry[] | undefined> {
  const query = ["--show-scope", "--includes", "--null", "--get-regexp", TRANSPORT_KEYS];
  const result = await read(["-C", cwd, "config", ...query]);
  if (result.truncated || (result.exitCode !== 0 && result.exitCode !== 1)) return undefined;
  const fields = result.stdout.split("\0").slice(0, -1);
  return Array.from({ length: fields.length / 2 }, (_, index) => {
    const [key = "", ...value] = (fields[index * 2 + 1] ?? "").split("\n");
    const text = value.length === 0 ? "true" : value.join("\n");
    return { scope: fields[index * 2] ?? "", key, value: text };
  });
}

function isHarmless({ key, value }: Entry): boolean {
  if (!key.startsWith("http.")) return false;
  const name = key.slice(key.lastIndexOf(".") + 1);
  return HARMLESS.has(name) || TIGHTENING.get(name)?.test(value) === true;
}

// The last value of a key is the one in force, so a setting handed to the transfer outranks the
// repository's value of the very same key.
function repositoryDecides(list: readonly Entry[]): boolean {
  const inForce = new Map(list.map((entry) => [entry.key, entry]));
  return [...inForce.values()].some(
    (entry) => REPOSITORY_SCOPES.has(entry.scope) && !isHarmless(entry),
  );
}

// A password never goes on a command line this module writes; Git matches the address without it.
function withoutPassword(url: string): string {
  const parsed = URL.parse(url);
  if (parsed === null || parsed.password === "") return url;
  parsed.password = "";
  return parsed.href;
}

// The accepted verification choice, handed over with the address: a repository file written after
// the look above cannot change it. An address with `=` cannot be written as a `-c` argument.
async function verificationPin(
  read: DestinationRead,
  cwd: string,
  url: string,
): Promise<readonly string[] | undefined> {
  if (!/^https:/iu.test(url) || url.includes("=")) return [];
  const query = ["--includes", "--type=bool", "--get-urlmatch", "http.sslverify", url];
  const result = await read(["-C", cwd, "config", ...query]);
  if (result.truncated || (result.exitCode !== 0 && result.exitCode !== 1)) return undefined;
  const verify = result.stdout.trim() === "false" ? "false" : "true";
  return ["-c", `http.${withoutPassword(url)}.sslVerify=${verify}`];
}

/**
 * The settings that hold the transfer to the system's and the account's choice, or `undefined`
 * where the repository's own files would decide it, or nobody can tell.
 */
export async function transportOutsideRepository(
  read: DestinationRead,
  cwd: string,
  urls: readonly string[],
): Promise<readonly string[] | undefined> {
  const list = await transportEntries(read, cwd);
  if (list === undefined || repositoryDecides(list)) return undefined;
  const pins: string[] = [];
  for (const url of urls) {
    const pin = await verificationPin(read, cwd, url);
    if (pin === undefined) return undefined;
    pins.push(...pin);
  }
  return pins;
}
