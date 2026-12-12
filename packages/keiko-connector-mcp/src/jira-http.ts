import {
  createGatewayAtlassianHttpBodyPort,
  resolveConnectorAddressClass,
  type AtlassianHttpLifecycleOptions,
  type AtlassianTargetAdmission,
} from "@oscharko-dev/keiko-connector-runtime";
import type { AtlassianHttpBodyPort } from "@oscharko-dev/keiko-connectors";
import type { ConnectorMcpInvocation } from "@oscharko-dev/keiko-mcp";
import { recordStandalone } from "./activity.js";
import type { ApplicationPorts } from "./application.js";
import type { JiraConfig } from "./config.js";

type Lifecycle = Omit<AtlassianHttpLifecycleOptions, "reportObservationFailure">;
/** What an outbound call needs of its caller: a correlation and the live-authority check. */
export type JiraCallContext = Pick<ConnectorMcpInvocation, "correlationId" | "beforeEffect">;
type HttpFactory = (context: JiraCallContext, lifecycle?: Lifecycle) => AtlassianHttpBodyPort;

function target(
  baseUrl: string,
): (signal: AbortSignal) => Promise<AtlassianTargetAdmission | undefined> {
  let bound: AtlassianTargetAdmission | undefined;
  return async (signal) => {
    if (bound !== undefined) return bound;
    const addressClass = await resolveConnectorAddressClass(baseUrl, signal);
    if (addressClass === undefined || signal.aborted) return undefined;
    bound ??= Object.freeze({ baseUrl, addressClass });
    return bound;
  };
}

function jiraHttpActivity(log: ApplicationPorts["state"]["log"]): {
  readonly recordTargetAdmission: (
    id: string,
    source: string,
    outcome: "admitted" | "blocked" | "failed",
  ) => void;
  readonly recordCredentialReflection: (id: string) => void;
} {
  return {
    recordTargetAdmission: (
      id: string,
      _source: string,
      outcome: "admitted" | "blocked" | "failed",
    ): void => {
      const outcomes = { admitted: "ready", blocked: "refused", failed: "failed" } as const;
      recordStandalone(log, "jira", id, "target-admission", outcomes[outcome]);
    },
    recordCredentialReflection: (id: string): void => {
      recordStandalone(log, "jira", id, "credential-floor", "refused");
    },
  };
}

export function jiraHttp(
  config: JiraConfig,
  { state: { log }, credential }: ApplicationPorts,
  fetchImpl?: typeof fetch,
): HttpFactory {
  const targetAdmission = target(config.url);
  const activity = jiraHttpActivity(log);
  return (context, lifecycle) =>
    createGatewayAtlassianHttpBodyPort({
      baseUrl: config.url,
      authRef: "standalone",
      credentials: {
        resolveForExecution: () => ({ scheme: "bearer-pat", apiToken: credential.resolve() }),
      },
      correlationId: context.correlationId,
      gatewayLog: () => log,
      targetAdmission,
      activity,
      reportCredentialScanFailure: (id) => {
        recordStandalone(log, "jira", id, "credential-floor", "failed");
      },
      reportObservationFailure: (id) => {
        recordStandalone(log, "jira", id, "mutation", "failed");
      },
      ...(config.caBundle === undefined
        ? {}
        : { egress: () => ({ caBundlePath: config.caBundle }) }),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      beforeDispatch: context.beforeEffect,
      ...lifecycle,
    });
}
