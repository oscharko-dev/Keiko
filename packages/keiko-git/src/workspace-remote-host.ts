import { isIP } from "node:net";
import { domainToASCII } from "node:url";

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

// Git hands a URL's authority to curl as written: a backslash separates nothing there, while a URL
// parser ends the host at it, and a second "@" or an escaped character reads differently in Git's
// credential lookup, curl and a URL parser. Such an authority names no host Keiko can vouch for.
function ambiguousAuthority(remote: string): boolean {
  const start = remote.indexOf("://");
  if (start === -1) return false;
  const address = remote.slice(start + 3);
  const end = address.search(/[/?#]/u);
  const authority = end === -1 ? address : address.slice(0, end);
  return /[\\%]/u.test(authority) || authority.indexOf("@") !== authority.lastIndexOf("@");
}

/** Resolve DNS aliases for fallback classification. Repository admission uses the raw remote. */
export function classifyWorkspaceRemoteHost(remote: string): WorkspaceRemoteHost {
  if (WINDOWS_PATH.test(remote)) return { kind: "local" };
  if (ambiguousAuthority(remote)) return { kind: "unrecognized" };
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
