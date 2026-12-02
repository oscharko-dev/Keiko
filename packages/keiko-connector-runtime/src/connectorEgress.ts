import {
  boundedDnsLookup,
  classifyOutboundHost,
  isRecoverableTlsTrustError,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";

export type ConnectorAddressClass = "public" | "private" | "loopback";

const TERMINAL_TLS_CODES = new Set([
  "TLS_CA_FAILURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export function isConnectorTlsFailure(error: unknown): boolean {
  if (isRecoverableTlsTrustError(error)) return true;
  let current = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== "object" || current === null) return false;
    const record = current as Record<string, unknown>;
    if (typeof record.code === "string" && TERMINAL_TLS_CODES.has(record.code)) return true;
    current = record.cause;
  }
  return false;
}

export async function resolveConnectorAddressClass(
  baseUrl: string,
  signal: AbortSignal | undefined,
): Promise<ConnectorAddressClass | undefined> {
  const hostname = new URL(baseUrl).hostname;
  const literalClass = classifyOutboundHost(hostname);
  if (literalClass !== undefined)
    return literalClass === "public" || literalClass === "private" || literalClass === "loopback"
      ? literalClass
      : undefined;
  const addresses = await boundedDnsLookup(hostname, signal);
  const first = addresses[0];
  if (first === undefined) return undefined;
  const addressClass = classifyOutboundHost(first.address);
  if (addressClass !== "public" && addressClass !== "private") return undefined;
  return addresses.every((address) => classifyOutboundHost(address.address) === addressClass)
    ? addressClass
    : undefined;
}

/** Inherit only concrete proxy and CA configuration. The connector owns target authorization. */
export function connectorEgressPolicy(
  base: OutboundHttpEgressConfig | undefined,
  addressClass: ConnectorAddressClass,
  deniedLoopbackPorts: readonly number[] = [],
): OutboundHttpEgressConfig {
  const { httpProxy, httpsProxy, noProxy, caBundlePath, acknowledgeProxiedHostnamePolicy } =
    base ?? {};
  return {
    ...(httpProxy === undefined ? {} : { httpProxy }),
    ...(httpsProxy === undefined ? {} : { httpsProxy }),
    ...(noProxy === undefined ? {} : { noProxy }),
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
    ...(acknowledgeProxiedHostnamePolicy === true
      ? { acknowledgeProxiedHostnamePolicy: true }
      : {}),
    denyLoopback: addressClass !== "loopback",
    allowPrivateNetwork: addressClass === "private",
    requiredTargetClass: addressClass,
    pinProxiedConnectTarget: true,
    deniedLoopbackPorts,
  };
}
