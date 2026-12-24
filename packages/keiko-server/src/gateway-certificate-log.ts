/** The Activity Log lines of an added company certificate. */
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { CompanyCertificateRefusal } from "./gateway-certificate.js";
import { processServerLogSink } from "./process-log-sink.js";

export type CompanyCertificateVerdict =
  "fits" | "already-trusted" | "does-not-fit" | "wrong-name" | "expired" | "unreachable";

const CERTIFICATE_CHECKED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.certificate.checked",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-certificate-log.logCheck",
  fields: {
    verdict: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "fits",
        "already-trusted",
        "does-not-fit",
        "wrong-name",
        "expired",
        "unreachable",
        "too-large",
        "private-key",
        "not-a-certificate",
        "added",
        "removed",
      ],
    },
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["handshake-without-file", "handshake-with-file", "result", "saved"],
    },
    certificateCount: { type: "integer", dataClass: "count", required: true },
    certificateDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["gateway-setup-target"],
  proofIds: ["gateway.certificate.checked.line"],
  releaseImpact: "patch",
});

export interface CheckLine {
  readonly stage: "handshake-without-file" | "handshake-with-file" | "result" | "saved";
  readonly verdict: CompanyCertificateVerdict | CompanyCertificateRefusal | "added" | "removed";
  readonly certificateCount: number;
  readonly certificateDigest?: string | undefined;
}

export function logCheck(line: CheckLine, correlationId: string | undefined): void {
  const { certificateDigest, ...fields } = line;
  processServerLogSink().write(
    activityLogEvent(
      CERTIFICATE_CHECKED_OPERATION,
      { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        ...fields,
        ...(certificateDigest === undefined ? {} : { certificateDigest }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

/** The Activity Log line for a save that changed which company certificates are trusted. */
export function logCertificateTrustChange(
  change: "added" | "removed",
  certificateCount: number,
  correlationId: string | undefined,
): void {
  logCheck({ stage: "saved", verdict: change, certificateCount }, correlationId);
}
