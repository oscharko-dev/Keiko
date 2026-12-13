import { gatewayFetch, type GatewayFetchOptions } from "../http.js";
import { nullModelGatewayLogSink } from "../observability.js";

/** `gatewayFetch` for a test of the transport alone: what it would log is dropped unless given. */
export function unloggedGatewayFetch(
  url: string,
  options: Partial<GatewayFetchOptions> = {},
): Promise<Response> {
  return gatewayFetch(url, {
    log: nullModelGatewayLogSink,
    logContext: { correlationId: undefined },
    ...options,
  });
}
