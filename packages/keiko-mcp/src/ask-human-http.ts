import { timingSafeEqual } from "node:crypto";
import {
  createMcpHandler,
  validateHostHeader,
  validateOriginHeader,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { createAskHumanServer, type AskHumanMcpOptions } from "./ask-human-tools.js";

const LOOPBACK = "127.0.0.1";

export type AskHumanLoopbackRefusal = "foreign-host" | "foreign-origin";

function matchesHeader(values: readonly string[], supplied: string, canonical: string): boolean {
  return values.length === 1 && (values[0] === supplied || values[0] === canonical);
}

export function checkAskHumanLoopback(
  host: readonly string[],
  origins: readonly string[],
  port: number,
  requireOrigin: boolean,
): AskHumanLoopbackRefusal | undefined {
  const authority = `${LOOPBACK}:${String(port)}`;
  const location = `http://${authority}`;
  const expected = new URL(location);
  if (!matchesHeader(host, authority, expected.host) || !validateHostHeader(host[0], [LOOPBACK]).ok)
    return "foreign-host";
  if (origins.length === 0 && !requireOrigin) return undefined;
  if (
    !matchesHeader(origins, location, expected.origin) ||
    !validateOriginHeader(origins[0], [LOOPBACK]).ok
  )
    return "foreign-origin";
  return undefined;
}

export function checkAskHumanBearer(headers: readonly string[], secret: string): boolean {
  if (headers.length !== 1 || headers[0] === undefined) return false;
  const supplied = Buffer.from(headers[0]);
  const expected = Buffer.from(`Bearer ${secret}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function createAskHumanHttpHandler(options: AskHumanMcpOptions): Pick<
  McpHttpHandler,
  "close"
> & {
  readonly fetch: (request: Request, authenticatedSecret: string) => Promise<Response>;
} {
  const handler = createMcpHandler(
    ({ era }) => createAskHumanServer(options, era === "modern" ? "modern" : "unavailable"),
    { legacy: "stateless", onerror: options.onProtocolError },
  );
  return {
    close: () => handler.close(),
    fetch: (request, authenticatedSecret) =>
      handler.fetch(request, {
        authInfo: { token: "", scopes: [], clientId: sha256Hex(authenticatedSecret) },
      }),
  };
}
