import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  atlassianHttpRequestLifecycle as requestLifecycle,
  createGatewayAtlassianHttpBodyPort as createBodyPort,
  createGatewayAtlassianHttpPort as createHttpPort,
  type AtlassianHttpLifecycleOptions as RuntimeLifecycleOptions,
  type CreateAtlassianHttpPortOptions as RuntimeOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import type { AtlassianHttpBodyPort, AtlassianHttpPort } from "@oscharko-dev/keiko-connectors";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import { recordCredentialReflection } from "./httpCredentialActivity.js";
import { recordTargetAdmission } from "./targetAdmissionActivity.js";

export {
  ATLASSIAN_HTTP_MAX_TIMEOUT_MS,
  exceedsBodyByteCeiling,
  type JiraPrivateAuthentication,
} from "@oscharko-dev/keiko-connector-runtime";

function reportObservationFailure(correlationId: string, error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId,
      operation: "atlassian.http-observation-failed",
      source: "atlassian-http-lifecycle",
      error,
      redact: () => "server-operation-failed",
    }),
  );
}

function reportCredentialScanFailure(correlationId: string, error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId,
      operation: "atlassian.http.credential-reflection",
      source: "atlassian-http-credential-floor",
      error,
      redact: () => "server-operation-failed",
    }),
  );
}

export type AtlassianHttpLifecycleOptions = Omit<
  RuntimeLifecycleOptions,
  "reportObservationFailure"
>;

export interface CreateAtlassianHttpPortOptions extends Omit<
  RuntimeOptions,
  "activity" | "gatewayLog" | "reportCredentialScanFailure" | "reportObservationFailure"
> {
  readonly activityLog?: ServerLogSink | undefined;
}

function withActivity(options: CreateAtlassianHttpPortOptions): RuntimeOptions {
  const activityLog = (): ServerLogSink => options.activityLog ?? processServerLogSink();
  return {
    ...options,
    activity: {
      recordTargetAdmission: (correlationId, source, outcome, addressClass): void => {
        recordTargetAdmission(activityLog(), correlationId, source, outcome, addressClass);
      },
      recordCredentialReflection: (correlationId, status, reason, count): void => {
        recordCredentialReflection(activityLog(), correlationId, status, reason, count);
      },
    },
    gatewayLog: processServerLogSink,
    reportCredentialScanFailure,
    reportObservationFailure,
  };
}

export function createGatewayAtlassianHttpPort(
  options: CreateAtlassianHttpPortOptions,
): AtlassianHttpPort {
  return createHttpPort(withActivity(options));
}

export function createGatewayAtlassianHttpBodyPort(
  options: CreateAtlassianHttpPortOptions,
): AtlassianHttpBodyPort {
  return createBodyPort(withActivity(options));
}

export function atlassianHttpRequestLifecycle(
  options: Omit<Parameters<typeof requestLifecycle>[0], "reportObservationFailure">,
  request: Parameters<typeof requestLifecycle>[1],
): ReturnType<typeof requestLifecycle> {
  return requestLifecycle({ ...options, reportObservationFailure }, request);
}
