/**
 * `POST /api/gateway/certificate`: what a person is about to trust, before they confirm it. It reads
 * the chosen file, keeps a copy, and asks the gateway once, without any credential, whether its
 * certificate is one this file vouches for. Nothing is trusted until a setup save names the copy.
 */
import { gatewayFetch, tlsAuthority } from "@oscharko-dev/keiko-model-gateway/internal/http";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  COMPANY_CERTIFICATE_MAX_BYTES,
  companyCertificatePath,
  egressWithHostCertificate,
  readCompanyCertificate,
  storeCompanyCertificate,
  CompanyCertificateRefusedError,
  type CompanyCertificate,
  type CompanyCertificateRefusal,
} from "./gateway-certificate.js";
import {
  egressForCandidateValidation,
  readJsonSetupBody,
  validateSetupConnection,
} from "./gateway-setup.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";

const PROBE_TIMEOUT_MS = 30_000;

export type CompanyCertificateVerdict = "fits" | "does-not-fit" | "expired" | "unreachable";

const CERTIFICATE_CHECKED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.certificate.checked",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-certificate-route.logCheck",
  fields: {
    verdict: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "fits",
        "does-not-fit",
        "expired",
        "unreachable",
        "too-large",
        "private-key",
        "not-a-certificate",
      ],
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

const REFUSALS: Readonly<Record<CompanyCertificateRefusal, string>> = {
  "too-large": "This file is too large to be a company certificate.",
  "private-key":
    "This file holds a private key. Keiko only takes the certificate. Ask for the certificate alone.",
  "not-a-certificate": "This file is not a certificate. Choose a .pem, .crt or .cer file.",
};

interface CertificateRequest {
  readonly baseUrl: URL;
  readonly content: Buffer;
}

function badRequest(message: string, correlationId: string | undefined): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", message, correlationId) };
}

function readRequest(
  body: unknown,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): CertificateRequest | RouteResult {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const { baseUrl, certificate } = record;
  if (typeof baseUrl !== "string" || !URL.canParse(baseUrl)) {
    return badRequest("Enter the gateway address first.", correlationId);
  }
  const url = new URL(baseUrl);
  if (url.protocol !== "https:") {
    return badRequest("A certificate applies to an https address only.", correlationId);
  }
  const refused = validateSetupConnection(baseUrl, "certificate-check", "authorization", deps.env);
  if (refused !== undefined) return refused;
  if (typeof certificate !== "string" || certificate.length > COMPANY_CERTIFICATE_MAX_BYTES * 2) {
    return badRequest(REFUSALS["too-large"], correlationId);
  }
  return { baseUrl: url, content: Buffer.from(certificate, "base64") };
}

function logCheck(
  verdict: CompanyCertificateVerdict | CompanyCertificateRefusal,
  certificateCount: number,
  certificateDigest: string | undefined,
  correlationId: string | undefined,
): void {
  processServerLogSink().write(
    activityLogEvent(
      CERTIFICATE_CHECKED_OPERATION,
      { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        verdict,
        certificateCount,
        ...(certificateDigest === undefined ? {} : { certificateDigest }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

// Any answer at all means the certificate check passed; only a trust failure means it did not.
async function probe(
  url: URL,
  egress: OutboundHttpEgressConfig,
  recordVerdict: (verdict: CompanyCertificateVerdict) => void,
  correlationId: string | undefined,
): Promise<CompanyCertificateVerdict> {
  try {
    const response = await gatewayFetch(`${url.href.replace(/\/+$/u, "")}/models`, {
      method: "GET",
      egress,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      log: processServerLogSink(),
      logContext: { correlationId },
    });
    await response.body?.cancel();
    recordVerdict("fits");
    return "fits";
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    const verdict = code === "TLS_CA_FAILURE" ? "does-not-fit" : "unreachable";
    recordVerdict(verdict);
    return verdict;
  }
}

async function judge(
  request: CertificateRequest,
  certificate: CompanyCertificate,
  configPath: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<RouteResult> {
  const authority = tlsAuthority(request.baseUrl);
  const id = certificate.expired
    ? undefined
    : storeCompanyCertificate(configPath, certificate.pems);
  const recordVerdict = (verdict: CompanyCertificateVerdict): void => {
    logCheck(verdict, certificate.pems.length, id, correlationId);
  };
  let verdict: CompanyCertificateVerdict = "expired";
  if (id === undefined) {
    recordVerdict(verdict);
  } else {
    const egress = egressWithHostCertificate(
      egressForCandidateValidation(deps),
      authority,
      companyCertificatePath(configPath, id),
    );
    verdict = await probe(request.baseUrl, egress, recordVerdict, correlationId);
  }
  return {
    status: 200,
    body: {
      verdict,
      authority,
      certificates: certificate.summaries,
      ...(id === undefined ? {} : { certificateId: id }),
    },
  };
}

export async function handleGatewayCertificate(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const configPath = deps.gatewayConfig?.storagePath;
  if (configPath === undefined) {
    return {
      status: 503,
      body: errorBody("GATEWAY_UNAVAILABLE", "Model setup is not available.", ctx.correlationId),
    };
  }
  const body = await readJsonSetupBody(ctx);
  if ("status" in body) return body;
  const request = readRequest(body.parsed, deps, ctx.correlationId);
  if ("status" in request) return request;
  let certificate: CompanyCertificate;
  try {
    certificate = readCompanyCertificate(request.content, Date.now());
  } catch (error) {
    if (!(error instanceof CompanyCertificateRefusedError)) throw error;
    logCheck(error.reason, 0, undefined, ctx.correlationId);
    return badRequest(REFUSALS[error.reason], ctx.correlationId);
  }
  return judge(request, certificate, configPath, deps, ctx.correlationId);
}
