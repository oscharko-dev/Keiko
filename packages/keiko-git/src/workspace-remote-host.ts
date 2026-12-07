import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { isSafeGitPositional } from "./resolve.js";

const SCP_HOST = /^(?:[^@/:?\s\\]+@)?(\[[^\]\s]+\]|[^/:@?#\s\\]+):/u;
const WINDOWS_PATH = /^[a-z]:[\\/]/iu;
const EXTERNAL_TRANSPORT = /^[a-z][a-z0-9+.-]*::/iu;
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
 */
export function ambiguousRemoteAuthority(remote: string): boolean {
  const start = remote.indexOf("://");
  if (start === -1) return false;
  const address = remote.slice(start + 3);
  if (!CURL_SCHEMES.has(remote.slice(0, start).toLowerCase())) {
    const slash = address.indexOf("/");
    const authority = slash === -1 ? address : address.slice(0, slash);
    return /[?#%\\]/u.test(authority) || secondLogin(authority);
  }
  const end = address.search(/[/?#]/u);
  const authority = end === -1 ? address : address.slice(0, end);
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return authority.includes("\\") || secondLogin(authority) || host.includes("%");
}

function secondLogin(authority: string): boolean {
  return authority.indexOf("@") !== authority.lastIndexOf("@");
}

/** Resolve DNS aliases for fallback classification. Repository admission uses the raw remote. */
export function classifyWorkspaceRemoteHost(remote: string): WorkspaceRemoteHost {
  if (WINDOWS_PATH.test(remote)) return { kind: "local" };
  if (ambiguousRemoteAuthority(remote)) return { kind: "unrecognized" };
  const parsed = URL.parse(remote);
  if (parsed?.protocol === "file:") return { kind: "local" };
  if (parsed?.hostname) return classifyHostname(parsed.hostname);
  return classifyScpOrLocalRemote(remote);
}

function classifyScpOrLocalRemote(remote: string): WorkspaceRemoteHost {
  if (remote.includes("://") || EXTERNAL_TRANSPORT.test(remote) || remote.trim() === "")
    return { kind: "unrecognized" };
  const scp = SCP_HOST.exec(remote)?.[1];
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
  const parsed = URL.parse(remote);
  if (parsed?.password) return false;
  return !parsed?.username || parsed.protocol === "ssh:";
}
