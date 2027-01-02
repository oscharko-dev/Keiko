import { isIP } from "node:net";
import { classifyOutboundHost, normalizeHost } from "./outbound-address.js";

export type RegistryLoginNoticeKind = "internal-http" | "https-required";
export type RegistryLoginObserver = (kind: RegistryLoginNoticeKind) => void;

function internal(address: string): boolean {
  if (isIP(address) === 0) return false;
  const network = classifyOutboundHost(address);
  return network === "private" || network === "loopback";
}

/** At configuration time only a literal can decide a direct route. At dispatch, pass the
 * entire set pinned to the socket, including for localhost. An empty set never admits a name. */
export function registryLoginTransport(
  registry: URL,
  proxied: boolean,
  pinned?: readonly string[],
): RegistryLoginNoticeKind | "https" | "resolve" {
  if (registry.protocol === "https:") return "https";
  if (registry.protocol !== "http:" || proxied) return "https-required";
  const host = normalizeHost(registry.hostname);
  if (pinned === undefined && isIP(host) === 0) return "resolve";
  const addresses = pinned ?? [host];
  return addresses.length > 0 && addresses.every(internal) ? "internal-http" : "https-required";
}

export class RegistryLoginRefusal extends Error {
  public constructor() {
    super("Registry sign-in requires HTTPS. Switch the registry URL to HTTPS.");
  }
}

export function checkRegistryLogin(
  registry: URL,
  proxied: boolean,
  pinned: readonly string[],
  observe?: RegistryLoginObserver,
): void {
  const decision = registryLoginTransport(registry, proxied, pinned);
  if (decision === "https") return;
  if (decision === "internal-http") {
    observe?.(decision);
    return;
  }
  observe?.("https-required");
  throw new RegistryLoginRefusal();
}
