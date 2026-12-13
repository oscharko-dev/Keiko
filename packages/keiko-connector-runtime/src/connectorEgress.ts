import type {
  ConnectorAddressClass,
  ConnectorTargetAdmission,
} from "@oscharko-dev/keiko-connectors";
import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  boundedDnsLookup,
  classifyOutboundHost,
  gatewayFetch,
  isRecoverableTlsTrustError,
  type GatewayFetchOptions,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";

export type { ConnectorAddressClass } from "@oscharko-dev/keiko-connectors";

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

interface VerificationClassPolicy<Class extends ConnectorAddressClass> {
  readonly accepts: (value: ConnectorAddressClass) => value is Class;
  readonly expected?: Class | undefined;
  readonly fixed?: Class | undefined;
}

/** Resolve and pin a verification target before the gateway can materialize credentials. */
export async function admitConnectorVerification<
  Destination extends object,
  Class extends ConnectorAddressClass,
>(
  destination: Destination,
  baseUrl: string,
  signal: AbortSignal | undefined,
  policy: VerificationClassPolicy<Class>,
): Promise<ConnectorTargetAdmission<Destination, Class> | undefined> {
  const addressClass = policy.fixed ?? (await resolveConnectorAddressClass(baseUrl, signal));
  signal?.throwIfAborted();
  if (
    addressClass === undefined ||
    !policy.accepts(addressClass) ||
    (policy.expected !== undefined && policy.expected !== addressClass)
  )
    return undefined;
  return { ...destination, addressClass };
}

type ConnectorFetchOptions = Omit<GatewayFetchOptions, "log" | "logContext"> & {
  /** Required: a connector request without a log would lose the cause of its failure. */
  readonly log: NonNullable<GatewayFetchOptions["log"]>;
  readonly correlationId?: string | undefined;
};

/** Preserve the connector's correlation across the shared governed transport and CA path. */
export function fetchGovernedConnector(
  url: string,
  { correlationId, ...options }: ConnectorFetchOptions,
): Promise<Response> {
  return gatewayFetch(url, {
    ...options,
    logContext: { correlationId: correlationId ?? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID },
  });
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
