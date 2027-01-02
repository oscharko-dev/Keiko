// A machine transfer has no connector token. Ask Git itself to match the URL, outside the
// checkout, then project just the transport settings. Configuration output is private.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { networkGitEnv } from "./env.js";
import type { GitProcessOptions, GitProcessRunner } from "./types.js";

export type GitTransportSource = "keiko" | "git-config" | "none" | "unavailable";

export interface MachineGitTransport {
  readonly governed?:
    | ((url: string) =>
        | {
            readonly httpsProxy?: string | undefined;
            readonly direct?: true | undefined;
            readonly caBundlePath?: string | undefined;
          }
        | undefined)
    | undefined;
  readonly report?:
    ((source: GitTransportSource, count: number, rewritten: number) => void) | undefined;
  /** Explicit host injection only. Ambient GIT_CONFIG_* never enters this lane. */
  readonly systemFile?: string | undefined;
}

export interface GitTransportTarget {
  readonly url: string;
  readonly alias?: string | undefined;
  readonly dispatchAlias?: string | undefined;
  /** The checkout of a named remote: the account's conditional includes are judged from there. */
  readonly repository?: string | undefined;
  /** The stored address `url` was rewritten from; the transfer gets exactly this one rule. */
  readonly rewrittenFrom?: string | undefined;
}

interface MachineSettings {
  readonly env: Record<string, string>;
  /** Command-line settings for the transfer. Git reads them after every other scope. */
  readonly configArgs: readonly string[];
  readonly secrets: readonly string[];
  readonly source: GitTransportSource;
}

type Probe = (args: readonly string[]) => Promise<string>;
type Settings = Map<string, string>;

const KEYS = new Set([
  "proxy",
  "sslcainfo",
  "sslcapath",
  "sslbackend",
  "schannelusesslcainfo",
  "proxysslcainfo",
  "proxyauthmethod",
]);

function refused(): never {
  throw new Error("git-transport-unavailable");
}

function safeValue(value: string): string {
  if (value.includes("\uFFFD") || /\p{Cc}/u.test(value)) refused();
  return value;
}

function readHttp(listing: string): Settings {
  const values: Settings = new Map();
  for (const record of listing.split("\0")) {
    if (record === "") continue;
    const separator = record.indexOf("\n");
    if (separator < 0 && KEYS.has(record.slice("http.".length))) refused();
    const name = record.slice("http.".length, separator);
    if (KEYS.has(name)) values.set(name, safeValue(record.slice(separator + 1)));
  }
  return values;
}

function hostProbe(
  run: (env: NodeJS.ProcessEnv) => GitProcessRunner,
  options: GitProcessOptions,
  env: NodeJS.ProcessEnv,
): Probe {
  const started = performance.now();
  return async (query) => {
    const timeoutMs = options.timeoutMs - (performance.now() - started);
    if (timeoutMs <= 0) refused();
    const result = await run(env)(["config", "--includes", "--null", ...query], {
      cwd: options.cwd,
      timeoutMs,
      maxBytes: 64 * 1024,
      abortSignal: options.abortSignal,
    });
    if (result.truncated || result.aborted || result.timedOut) refused();
    if ((result.exitCode === 1 || result.exitCode === 0) && result.stdout === "") return "";
    if (result.exitCode !== 0 || !result.stdout.endsWith("\0")) refused();
    return result.stdout;
  };
}

async function remoteProxy(read: Probe, alias: string | undefined): Promise<string | undefined> {
  if (alias === undefined) return undefined;
  if (alias.length === 0 || /[\p{Cc}=]/u.test(alias)) refused();
  const key = `remote.${alias}.proxy`;
  const records = await read(["--get-regexp", String.raw`^remote\..*\.proxy$`]);
  let value: string | undefined;
  for (const record of records.split("\0")) {
    if (record === key) refused();
    if (record.startsWith(key + "\n")) value = safeValue(record.slice(key.length + 1));
  }
  return value;
}

// Git's spelling is sslCAInfo, including on Git for Windows (schannelUseSSLCAInfo).
function trustPath(value: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME ?? env.USERPROFILE;
  const path = value.startsWith("~/") && home !== undefined ? join(home, value.slice(2)) : value;
  if (!isAbsolute(path)) refused();
  return path;
}

function validate(name: string, value: string, env: NodeJS.ProcessEnv): string {
  safeValue(value);
  if (name === "sslcainfo" || name === "sslcapath" || name === "proxysslcainfo")
    return trustPath(value, env);
  if (name === "schannelusesslcainfo" && !/^(?:yes|no|true|false|on|off|1|0)$/iu.test(value))
    refused();
  if (name === "sslbackend" && !/^[a-z0-9_-]+$/iu.test(value)) refused();
  if (name === "proxyauthmethod" && !/^(?:anyauth|basic|digest|negotiate|ntlm)$/iu.test(value))
    refused();
  return value;
}

function proxySecrets(proxy: string): string[] {
  if (proxy === "") return [];
  // This parser only identifies credential components. Git receives the original spelling.
  const parsed = URL.parse(proxy.includes("://") ? proxy : "https://" + proxy);
  if (
    !parsed?.hostname ||
    !/^(?:https?|socks[45]h?|socks4a):$/u.test(parsed.protocol) ||
    /[\s\\?#]/u.test(proxy) ||
    parsed.pathname.length > 1 ||
    /%00|%0[ad]/iu.test(proxy)
  )
    refused();
  const credentials = [parsed.username, parsed.password].filter(Boolean);
  return credentials.length === 0
    ? []
    : [proxy, ...credentials, ...credentials.map(decodeURIComponent)];
}

// Git hands a proxy login that carries a password to every credential helper after the first
// successful request, which stores it in the person's keychain and can wait on a system window.
// An empty helper for the proxy's own address, read last, drops that list for the proxy alone; the
// person's sign-in at the server keeps its helpers. The address is written as Git matches it: host
// and port from the spelling Git receives, without scheme (a URL parser rewrites some hosts and
// refuses others) and without the login. Git decodes some escaped hosts and keeps others as they
// are written, so both spellings are reset.
function proxyStoreReset(proxy: string): string[] {
  const at = proxy.lastIndexOf("@");
  const login = proxy.slice(proxy.includes("://") ? proxy.indexOf("://") + 3 : 0, at);
  if (at < 0 || !login.includes(":")) return [];
  const address = proxy.slice(at + 1).replace(/\/$/u, "");
  return [...new Set([address, decodeURIComponent(address)])].flatMap((host) => [
    "-c",
    `credential.${host}.helper=`,
  ]);
}

function applyTrust(settings: Settings, caBundlePath: string): void {
  settings.set("sslcainfo", caBundlePath);
  settings.delete("sslcapath");
  settings.set("schannelusesslcainfo", "true");
  if (/^https:\/\//iu.test(settings.get("proxy") ?? ""))
    settings.set("proxysslcainfo", caBundlePath);
}

// A proxy named in Git wins over Keiko's, as it wins over the proxy variables for Git itself; an
// empty one keeps its direct connection. Keiko's proxy fills the gap. Keiko's bypass and company
// certificate apply either way. Reports whether anything of Keiko's took effect.
function applyGoverned(
  settings: Settings,
  governed: ReturnType<NonNullable<MachineGitTransport["governed"]>>,
): boolean {
  const direct = governed?.direct === true;
  const own = settings.get("proxy");
  const offered = governed?.httpsProxy;
  const proxy = own === undefined || addsLogin(own, offered) ? offered : undefined;
  if (direct) settings.set("proxy", "");
  else if (proxy !== undefined) settings.set("proxy", proxy);
  if (governed?.caBundlePath === undefined) return direct || proxy !== undefined;
  applyTrust(settings, governed.caBundlePath);
  return true;
}

// The same proxy with the login Git's entry leaves out, as the proxy variables may carry it.
function addsLogin(own: string, offered: string | undefined): boolean {
  if (own === "" || own.includes("@") || offered?.includes("@") !== true) return false;
  const [a, b] = [URL.parse(own), URL.parse(offered)];
  return a !== null && a.protocol === b?.protocol && a.host === b.host;
}

function policySource(keiko: boolean, count: number): GitTransportSource {
  if (keiko) return "keiko";
  return count === 0 ? "none" : "git-config";
}

// A password is accepted only in the address a rewrite of the person's own configuration names.
function validateTarget(url: string, rewritten: boolean): void {
  if (!URL.canParse(url) || /[\s\\\0]/u.test(url)) refused();
  if (!rewritten && new URL(url).password !== "") refused();
}

// Settings are keyed without the password, which only the one rewrite rule needs.
function withoutPassword(url: string): { readonly key: string; readonly secrets: string[] } {
  const parsed = new URL(url);
  if (parsed.password === "") return { key: url, secrets: [] };
  const secrets = [parsed.password, decodeURIComponent(parsed.password)];
  parsed.password = "";
  return { key: parsed.href, secrets };
}

// The account's own file as Git reads it inside this checkout, conditional includes and all. The
// checkout's file is not part of the answer.
async function accountInCheckout(
  own: Probe,
  url: string,
  alias: string | undefined,
): Promise<{ readonly values: Settings; readonly remote: string | undefined }> {
  const global: Probe = (query) => own(["--global", ...query]);
  return {
    values: readHttp(await global(["--get-urlmatch", "http", url])),
    remote: await remoteProxy(global, alias),
  };
}

async function namedSettings(
  url: string,
  alias: string | undefined,
  read: Probe,
  own: Probe | undefined,
): Promise<Settings> {
  const values = readHttp(await read(["--get-urlmatch", "http", url]));
  let remote = await remoteProxy(read, alias);
  if (own !== undefined) {
    const account = await accountInCheckout(own, url, alias);
    for (const [name, value] of account.values) values.set(name, value);
    remote = account.remote ?? remote;
  }
  if (remote !== undefined) values.set("proxy", remote);
  return values;
}

async function forDestination(
  target: GitTransportTarget,
  read: Probe,
  own: Probe | undefined,
  env: NodeJS.ProcessEnv,
  policy: MachineGitTransport,
): Promise<MachineSettings> {
  const { url, alias } = target;
  if (!/^https?:\/\//iu.test(url)) return { env: {}, configArgs: [], secrets: [], source: "none" };
  validateTarget(url, target.rewrittenFrom !== undefined);
  const { key } = withoutPassword(url);
  const governed = policy.governed?.(key);
  const values = await namedSettings(key, alias, read, own);
  const count = values.size;
  const source = policySource(applyGoverned(values, governed), count);
  // An empty override also blocks a checkout's remote proxy from outranking the route.
  if (!values.has("proxy")) values.set("proxy", "");
  return explicitEntries(target, values, env, source);
}

function explicitEntries(
  { url, dispatchAlias, rewrittenFrom }: GitTransportTarget,
  values: Settings,
  env: NodeJS.ProcessEnv,
  source: GitTransportSource,
): MachineSettings {
  const proxy = values.get("proxy") ?? "";
  const { key, secrets: passwords } = withoutPassword(url);
  const secrets = [...proxySecrets(proxy), ...passwords];
  const entries: Record<string, string> = {};
  for (const [name, value] of values) entries[`http.${key}.${name}`] = validate(name, value, env);
  if (dispatchAlias !== undefined) entries[`remote.${dispatchAlias}.proxy`] = proxy;
  if (rewrittenFrom !== undefined) entries[`url.${url}.insteadOf`] = safeValue(rewrittenFrom);

  return { env: entries, configArgs: proxyStoreReset(proxy), secrets, source };
}

// Use Git's counted environment, never -c for a value that may contain a proxy password.
function childSettings(routes: readonly MachineSettings[]): MachineSettings {
  const entries = new Map<string, string>();
  for (const route of routes) {
    for (const [key, value] of Object.entries(route.env)) {
      if (entries.has(key) && entries.get(key) !== value) refused();
      entries.set(key, value);
    }
  }
  const env: Record<string, string> = {};
  for (const [index, [name, value]] of [...entries].entries()) {
    env[`GIT_CONFIG_KEY_${String(index)}`] = name;
    env[`GIT_CONFIG_VALUE_${String(index)}`] = value;
  }
  if (entries.size > 0) env.GIT_CONFIG_COUNT = String(entries.size);
  const source = routes.some((route) => route.source === "keiko")
    ? "keiko"
    : (routes[0]?.source ?? "none");
  const resets = new Set(routes.flatMap((route) => route.configArgs.filter((arg) => arg !== "-c")));
  const configArgs = [...resets].flatMap((reset) => ["-c", reset]);
  return { env, configArgs, source, secrets: routes.flatMap((route) => route.secrets) };
}

async function resolveRoutes(
  targets: readonly GitTransportTarget[],
  options: GitProcessOptions,
  host: NodeJS.ProcessEnv,
  run: (env: NodeJS.ProcessEnv) => GitProcessRunner,
): Promise<MachineSettings> {
  const policy = options.transport ?? {};
  const env = networkGitEnv(host);
  const folder = await mkdtemp(join(await realpath(tmpdir()), "keiko-git-config-"));
  try {
    const read = hostProbe(
      run,
      { ...options, cwd: folder },
      {
        ...env,
        GIT_CEILING_DIRECTORIES: dirname(folder),
        GIT_CONFIG_NOSYSTEM: "0",
        GIT_CONFIG_SYSTEM: policy.systemFile,
      },
    );
    const routes = await targets.reduce<Promise<MachineSettings[]>>(async (pending, target) => {
      const previous = await pending;
      const own =
        target.repository === undefined
          ? undefined
          : hostProbe(run, { ...options, cwd: target.repository }, env);
      const next = await forDestination(target, read, own, env, policy);
      return [...previous, next];
    }, Promise.resolve([]));
    return childSettings(routes);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function reportTransport(
  policy: MachineGitTransport | undefined,
  source: GitTransportSource,
  targets: readonly GitTransportTarget[],
): void {
  // Only an HTTP(S) transfer is handed a rule; any other one applies the person's rules itself.
  const added = targets.filter(
    (target) => target.rewrittenFrom !== undefined && /^https?:\/\//iu.test(target.url),
  ).length;
  policy?.report?.(source, targets.length, added);
}

export async function resolveMachineTransport(
  targets: readonly GitTransportTarget[],
  options: GitProcessOptions,
  host: NodeJS.ProcessEnv,
  run: (env: NodeJS.ProcessEnv) => GitProcessRunner,
): Promise<MachineSettings | undefined> {
  try {
    const result = targets.some((target) => /^https?:\/\//iu.test(target.url))
      ? await resolveRoutes(targets, options, host, run)
      : childSettings([]);
    reportTransport(options.transport, result.source, targets);
    return result;
  } catch {
    // The failed probe or URL parser can include a credential. Only the closed cause may leave.
    reportTransport(options.transport, "unavailable", targets);
    return undefined;
  }
}
