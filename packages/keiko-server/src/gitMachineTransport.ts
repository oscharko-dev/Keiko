import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { MachineGitTransport, GitTransportSource } from "@oscharko-dev/keiko-git";
import { noProxyMatches } from "@oscharko-dev/keiko-model-gateway/internal/http";
import { correlationIdOrUnknown } from "./correlation.js";
import { gitConnectorTransport } from "./gitCloneCredential.js";
import type { ServerLogSink } from "./observability/index.js";
import { currentGatewayEgressConfig } from "./redaction-secrets.js";

const GIT_MACHINE_TRANSPORT = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.machine.transport",
  category: "security",
  owner: "keiko-server",
  emitter: "gitMachineTransport.reportTransport",
  fields: {
    destinationCount: { type: "integer", dataClass: "count", required: true },
    addedRewriteCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
    transportSource: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["keiko", "git-config", "none", "unavailable"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["git-machine-transport"],
  proofIds: ["git.machine.transport.body-free"],
  releaseImpact: "patch",
});

function reportTransport(
  log: ServerLogSink,
  correlationId: string,
  source: GitTransportSource,
  destinationCount: number,
  addedRewriteCount: number,
): void {
  const context =
    source === "unavailable"
      ? { correlationId, level: "warn" as const, errorKind: "unavailable" as const }
      : { correlationId, level: "info" as const };
  log.write(
    activityLogEvent(GIT_MACHINE_TRANSPORT, context, {
      transportSource: source,
      destinationCount,
      addedRewriteCount,
      completeness: "complete",
      loss: "none",
    }),
  );
}

type TransportDeps = Parameters<typeof gitConnectorTransport>[0];

// An explicit bypass wins even when there is no configured proxy and Git has one.
// Gateway parsing drops unusable environment entries. Never turn that into direct dispatch.
function machineRoute(
  deps: TransportDeps,
  url: string,
  id: string,
): ReturnType<typeof gitConnectorTransport> {
  const { env } = deps;
  if (env === undefined) return undefined;
  const egress = currentGatewayEgressConfig({
    config: deps.config,
    gatewayConfig: deps.gatewayConfig,
    egress: deps.egress,
    env,
  });
  const result = gitConnectorTransport(deps, url, id);
  const target = new URL(url);
  if (
    noProxyMatches(
      target,
      egress?.noProxy ?? (env.KEIKO_NO_PROXY ?? env.NO_PROXY ?? env.no_proxy)?.split(","),
    )
  )
    return { ...result, direct: true };
  return environmentRoute(result, env, target);
}

function environmentRoute(
  result: ReturnType<typeof gitConnectorTransport>,
  env: NonNullable<TransportDeps["env"]>,
  target: URL,
): ReturnType<typeof gitConnectorTransport> {
  const raw = proxyEnvironment(env, target);
  if (!raw?.trim()) return result;
  const operator = raw === env.KEIKO_HTTPS_PROXY || raw === env.KEIKO_HTTP_PROXY;
  if (!operator && keepsDecided(env, raw, result?.httpsProxy)) return result;
  return fromEnvironment(result, raw, operator);
}

// The proxy variables add a login to the proxy Keiko is set to, never put another one in its place.
// A route Keiko only took from the variables themselves is no such setting.
function keepsDecided(
  env: NonNullable<TransportDeps["env"]>,
  raw: string,
  decided: string | undefined,
): boolean {
  if (decided === undefined) return false;
  if (!raw.includes("@")) {
    validateEnvironmentProxy(raw);
    return true;
  }
  return !fromVariables(env, decided) && !sameProxy(raw, decided);
}

function sameProxy(left: string, right: string): boolean {
  // The scheme counts: a login must not move from a TLS proxy to a plain one.
  const [a, b] = [URL.parse(left), URL.parse(right)];
  return a !== null && a.protocol === b?.protocol && a.host === b.host;
}

function fromVariables(env: NonNullable<TransportDeps["env"]>, proxy: string): boolean {
  return [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy].some(
    (value) => value !== undefined && sameProxy(value, proxy),
  );
}

function validateEnvironmentProxy(raw: string): void {
  const parsed = URL.parse(raw);
  if (
    !parsed ||
    !/^https?:$/u.test(parsed.protocol) ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    /[\s\\]/u.test(raw)
  )
    throw new Error("git-transport-unavailable");
}

function proxyEnvironment(env: NonNullable<TransportDeps["env"]>, target: URL): string | undefined {
  const proxy =
    target.protocol === "https:"
      ? (env.KEIKO_HTTPS_PROXY ?? env.HTTPS_PROXY ?? env.https_proxy)
      : undefined;
  return proxy ?? env.KEIKO_HTTP_PROXY ?? env.HTTP_PROXY ?? env.http_proxy;
}

function fromEnvironment(
  result: ReturnType<typeof gitConnectorTransport>,
  raw: string,
  operator: boolean,
): ReturnType<typeof gitConnectorTransport> {
  // Only the machine lane can use an authenticated host proxy. Keiko operator URLs and
  // connector-token transfers retain the gateway's credential prohibition.
  const parsed = new URL(raw);
  if (operator && (parsed.username || parsed.password))
    throw new Error("git-transport-unavailable");
  return { ...result, httpsProxy: raw };
}

export function machineTransport(
  deps: TransportDeps,
  log: ServerLogSink,
  correlationId: string | undefined,
): MachineGitTransport {
  const id = correlationIdOrUnknown(correlationId);
  return {
    governed: (url): ReturnType<typeof gitConnectorTransport> => machineRoute(deps, url, id),
    report: (source, count, addedRewrites): void => {
      reportTransport(log, id, source, count, addedRewrites);
    },
  };
}
