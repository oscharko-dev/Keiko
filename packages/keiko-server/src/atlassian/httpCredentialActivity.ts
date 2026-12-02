import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { AtlassianCredentialReflectionReason } from "@oscharko-dev/keiko-connector-runtime";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";

const CREDENTIAL_REFLECTION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "atlassian.http.credential-reflection",
  category: "security",
  owner: "keiko-server",
  emitter: "atlassian.httpPort.recordCredentialReflection",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "reflected-secret",
        "spelling-overflow",
        "unsupported-secret",
        "scan-budget-exhausted",
      ],
    },
    reflectionCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["atlassian-credential-custody"],
  proofIds: ["atlassian.http.credential-reflection.line"],
  releaseImpact: "patch",
});
export function recordCredentialReflection(
  sink: ServerLogSink,
  correlationId: string,
  status: number,
  reason: AtlassianCredentialReflectionReason,
  reflectionCount: number,
): void {
  try {
    sink.write(
      activityLogEvent(
        CREDENTIAL_REFLECTION_OPERATION,
        { level: "warn", correlationId, status },
        { reason, reflectionCount, completeness: "complete", loss: "none" },
      ),
    );
  } catch (error) {
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        correlationId,
        operation: "atlassian.http.credential-reflection",
        source: "atlassian-http-credential-floor",
        error,
        redact: () => "credential-floor-activity-log-failed",
      }),
    );
  }
}
