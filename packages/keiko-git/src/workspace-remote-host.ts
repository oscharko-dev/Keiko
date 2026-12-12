import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { isSafeGitPositional } from "./resolve.js";

// Git ends a host that starts with "[" at the first "]", so a login never holds a bracket.
const SCP_HOST = /^(?:[^@/:?\s\\[\]]+@)?(\[[^\]\s]+\]|[^/:@?#\s\\]+):/u;
/** A plain login before a bracketed host, the only "@[" form Keiko reads as Git does. */
const SCP_BRACKETED_HOST = /^(?:[^@/:?#\s\\[\]]+@)?(\[[^\]\s]+\]):/u;
// Git reads a drive letter as a folder only on Windows; elsewhere "c:/x" is the ssh host "c".
const WINDOWS_DRIVE = /^[a-z]:/iu;
// Git treats a remote as a URL only when its scheme is followed by "://"; "https:host/x" is scp.
const URL_FORM = /^[a-z][a-z0-9+.-]*:\/\//iu;
const SSH_SCHEMES = new Set(["ssh:", "git+ssh:", "ssh+git:"]);
const EXTERNAL_TRANSPORT = /^[a-z][a-z0-9+.-]*::/iu;
const SSH_AMBIGUOUS_AUTHORITY = /[?#%\\]/u;
const BRACKET = /[[\]]/u;
const DNS_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u;

export type WorkspaceRemoteHost =
  | { readonly kind: "host"; readonly hostname: string }
  | { readonly kind: "local" | "unrecognized" };

function classifyHostname(value: string): WorkspaceRemoteHost {
  const ascii = domainToASCII(value);
  let end = ascii.length;
  while (end > 0 && ascii[end - 1] === ".") end -= 1;
  const hostname = ascii.slice(0, end).toLowerCase();
  const valid = hostname.startsWith("[")
    ? hostname.endsWith("]") && isIP(hostname.slice(1, -1)) === 6
    : hostname.length <= 253 && hostname.split(".").every((label) => DNS_LABEL.test(label));
  return valid ? { kind: "host", hostname } : { kind: "unrecognized" };
}

// Schemes Git hands to curl. curl ends the authority at "/", "?" or "#", decodes an escaped
// character in the host and takes the login from the userinfo, which Git's credential lookup
// decodes the same way, so an escaped character there names no other host.
const CURL_SCHEMES = new Set(["http", "https", "ftp", "ftps"]);

/**
 * True when Git, curl or ssh would read another host from a URL's authority than a URL parser
 * does. For curl a backslash separates nothing, a second "@" reads differently in Git's
 * credential lookup, and an escaped character in the host is decoded ("git%68ub.com" contacts
 * github.com). Every other scheme hands everything before the first "/" to ssh or Git's own
 * transport as written, and ssh contacts the host after its last "@", so a "?", "#", "%" or
 * backslash there, or a second "@", makes the URL parser name another host than the one contacted.
 * Git ends a host that starts with "[" at the first "]", so a bracket in the login names another
 * host too: "ssh://[evil.example]@github.com/r" makes ssh contact evil.example.
 */
export function ambiguousRemoteAuthority(remote: string): boolean {
  const start = remote.indexOf("://");
  if (start === -1) return false;
  const address = remote.slice(start + 3);
  if (!CURL_SCHEMES.has(remote.slice(0, start).toLowerCase())) {
    const slash = address.indexOf("/");
    const authority = slash === -1 ? address : address.slice(0, slash);
    return (
      SSH_AMBIGUOUS_AUTHORITY.test(authority) ||
      ambiguousSshLogin(authority) ||
      bracketPastAuthority(address, authority.length)
    );
  }
  const end = address.search(/[/?#]/u);
  const authority = end === -1 ? address : address.slice(0, end);
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return authority.includes("\\") || secondLogin(authority) || host.includes("%");
}

function secondLogin(authority: string): boolean {
  return authority.indexOf("@") !== authority.lastIndexOf("@");
}

/** A second "@", or a bracket in the login, which Git would read as the start or end of a host. */
function ambiguousSshLogin(authority: string): boolean {
  return secondLogin(authority) || BRACKET.test(authority.slice(0, authority.lastIndexOf("@") + 1));
}

/**
 * Git decodes a URL and then ends its host at the "]" after the first "@[" anywhere in it, even
 * past the first "/": "ssh://x@evil.example/y@[github.com]/z" makes ssh contact github.com.
 */
function bracketPastAuthority(address: string, end: number): boolean {
  const decoded = address.replaceAll(/%([0-9a-f]{2})/giu, (_escape, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );
  const at = decoded.indexOf("@[");
  if (at === -1) return false;
  const close = decoded.indexOf("]", at);
  return at >= end || close === -1 || close >= end;
}

/**
 * The host Git contacts for a remote, read as Git reads it on `platform`. Resolve DNS aliases for
 * fallback classification; repository admission uses the raw remote.
 */
export function classifyWorkspaceRemoteHost(
  remote: string,
  platform: NodeJS.Platform = process.platform,
): WorkspaceRemoteHost {
  if (platform === "win32" && WINDOWS_DRIVE.test(remote)) return { kind: "local" };
  if (ambiguousRemoteAuthority(remote)) return { kind: "unrecognized" };
  if (!URL_FORM.test(remote)) return classifyScpOrLocalRemote(remote);
  const parsed = URL.parse(remote);
  if (parsed?.protocol === "file:") return { kind: "local" };
  return parsed?.hostname ? classifyHostname(parsed.hostname) : { kind: "unrecognized" };
}

/**
 * The scp host, `null` for an "@[" form Keiko cannot check, `undefined` for no scp address. Git
 * ends an scp host at the "]" after the first "@[" anywhere in the remote, and ssh contacts the
 * host after the last "@" before it, so only a plain login before a bracketed host is readable.
 */
function scpHost(remote: string): string | null | undefined {
  if (!remote.includes("@[")) return SCP_HOST.exec(remote)?.[1];
  return SCP_BRACKETED_HOST.exec(remote)?.[1] ?? null;
}

function classifyScpOrLocalRemote(remote: string): WorkspaceRemoteHost {
  if (remote.includes("://") || EXTERNAL_TRANSPORT.test(remote) || remote.trim() === "")
    return { kind: "unrecognized" };
  const scp = scpHost(remote);
  if (scp === null) return { kind: "unrecognized" };
  if (scp !== undefined) return classifyHostname(scp);
  return remote.includes(":") ? { kind: "unrecognized" } : { kind: "local" };
}

export function isHostedGitHubHostname(hostname: string): boolean {
  return (
    hostname === "github.com" ||
    hostname.endsWith(".github.com") ||
    hostname === "ghe.com" ||
    hostname.endsWith(".ghe.com")
  );
}

/**
 * Whether Keiko pushes to this address outside the GitHub connection: Git must read it as one
 * option-free operand naming a host Keiko can check or a folder, with no password, and with a
 * login only on ssh, where the login names the account and never a credential. The push card and
 * the executor both ask this, so a person is never asked to approve a push that cannot run.
 */
export function isAdmittedPushDestination(remote: string): boolean {
  if (!isSafeGitPositional(remote) || /[\r\n\0]/u.test(remote)) return false;
  if (classifyWorkspaceRemoteHost(remote).kind === "unrecognized") return false;
  const parsed = URL_FORM.test(remote) ? URL.parse(remote) : null;
  if (parsed?.password) return false;
  return !parsed?.username || SSH_SCHEMES.has(parsed.protocol);
}
