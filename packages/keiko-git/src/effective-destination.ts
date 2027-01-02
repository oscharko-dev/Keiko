import type { GitProcessResult } from "./types.js";

/**
 * Where Git itself connects for a remote. A transfer over HTTP(S) runs with the global
 * configuration switched off, so the person's `url.<base>.insteadOf` and `pushInsteadOf` rewrites
 * are resolved here, in the configuration Git reads, and handed to the transfer as one exact rule.
 */
export interface EffectiveDestination {
  readonly url: string;
  /** The stored address, when a rewrite of the person's Git configuration leads elsewhere. */
  readonly rewrittenFrom?: string | undefined;
}

export type DestinationRead = (args: readonly string[]) => Promise<GitProcessResult>;

async function answer(read: DestinationRead, args: readonly string[]): Promise<string | undefined> {
  const result = await read(args);
  if (result.exitCode !== 0 || result.truncated) return undefined;
  return result.stdout.split(/\r?\n/u)[0] ?? "";
}

// A password stored for one address is never carried along to another one.
function carriesPassword(address: string): boolean {
  return (URL.parse(address)?.password ?? "") !== "";
}

function destination(
  stored: string | undefined,
  url: string | undefined,
): EffectiveDestination | undefined {
  if (!url || !stored || /\p{Cc}/u.test(url + stored)) return undefined;
  if (url === stored) return { url };
  return carriesPassword(stored) ? undefined : { url, rewrittenFrom: stored };
}

/** The effective address of an address given as such. */
export async function addressDestination(
  read: DestinationRead,
  address: string,
): Promise<EffectiveDestination | undefined> {
  return destination(address, await answer(read, ["ls-remote", "--get-url", "--", address]));
}

// An empty value resets the list of addresses, as Git reads it.
async function firstAddress(
  read: DestinationRead,
  cwd: string,
  key: string,
): Promise<string | undefined> {
  const result = await read(["-C", cwd, "config", "--get-all", key]);
  if (result.exitCode !== 0 || result.truncated) return undefined;
  const values = result.stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
  return values[values.lastIndexOf("") + 1];
}

async function storedAddress(
  read: DestinationRead,
  cwd: string,
  alias: string,
  push: boolean,
): Promise<string | undefined> {
  const value = (key: string): Promise<string | undefined> =>
    firstAddress(read, cwd, `remote.${alias}.${key}`);
  return (push ? await value("pushurl") : undefined) ?? (await value("url"));
}

/** The effective fetch or push address of a configured remote. */
export async function remoteDestination(
  read: DestinationRead,
  cwd: string,
  alias: string,
  push: boolean,
): Promise<EffectiveDestination | undefined> {
  if (/\p{Cc}/u.test(alias)) return undefined;
  const flags = push ? ["--push"] : [];
  const url = await answer(read, ["-C", cwd, "remote", "get-url", ...flags, "--", alias]);
  if (url === undefined) return undefined;
  return destination(await storedAddress(read, cwd, alias, push), url);
}

/** Where a transfer to `target` would really connect under the configuration it is handed. */
export async function connectsTo(
  read: DestinationRead,
  cwd: string,
  target: { readonly alias: string | undefined; readonly stored: string },
  push: boolean,
): Promise<string | undefined> {
  if (target.alias === undefined) {
    return await answer(read, ["ls-remote", "--get-url", "--", target.stored]);
  }
  const flags = push ? ["--push"] : [];
  return await answer(read, ["-C", cwd, "remote", "get-url", ...flags, "--", target.alias]);
}

/** An address as a person may see it: without any sign-in part or query. */
export function withoutSignIn(address: string): string {
  const parsed = address.includes("://") ? URL.parse(address) : null;
  if (parsed === null) return address.replace(/^[^/\\@]*@/u, "");
  if (parsed.username === "" && parsed.password === "" && parsed.search === "") return address;
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  return parsed.href;
}
