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
  companyCertificatePath,
  discardCompanyCertificate,
  readCompanyCertificate,
  storeCompanyCertificate,
  CompanyCertificateRefusedError,
  type CompanyCertificate,
  type CompanyCertificateRefusal,
} from "./gateway-certificate.js";
import {
  egressForCandidateValidation,
  readJsonSetupBody,
  storedPrimaryGatewayProvider,
  validateSetupConnection,
} from "./gateway-setup.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";

const PROBE_TIMEOUT_MS = 30_000;

export type CompanyCertificateVerdict =
  "fits" | "already-trusted" | "does-not-fit" | "wrong-name" | "expired" | "unreachable";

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
        "already-trusted",
        "does-not-fit",
        "wrong-name",
        "expired",
        "unreachable",
        "too-large",
        "private-key",
        "not-a-certificate",
      ],
    },
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["handshake-without-file", "handshake-with-file", "result"],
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

interface CertificateRequest {
  readonly baseUrl: URL;
  readonly content: Buffer;
}

function badRequest(message: string, correlationId: string | undefined): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", message, correlationId) };
}

function storedBaseUrl(deps: UiHandlerDeps): string | undefined {
  const config = deps.gatewayConfig?.current();
  return config === undefined ? undefined : storedPrimaryGatewayProvider(config)?.baseUrl;
}

function readRequest(
  body: unknown,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): CertificateRequest | RouteResult {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const { certificate } = record;
  // Under Edit connection the address field is empty: the certificate is for the stored gateway.
  const baseUrl = record.baseUrl ?? storedBaseUrl(deps);
  if (typeof baseUrl !== "string" || !URL.canParse(baseUrl)) {
    return badRequest("Enter the gateway address first.", correlationId);
  }
  const url = new URL(baseUrl);
  if (url.protocol !== "https:") {
    return badRequest("A certificate applies to an https address only.", correlationId);
  }
  const refused = validateSetupConnection(baseUrl, "certificate-check", "authorization", deps.env);
  if (refused !== undefined) return refused;
  if (typeof certificate !== "string") {
    return badRequest("Choose a certificate file.", correlationId);
  }
  return { baseUrl: url, content: Buffer.from(certificate, "base64") };
}

interface CheckLine {
  readonly stage: "handshake-without-file" | "handshake-with-file" | "result";
  readonly verdict: CompanyCertificateVerdict | CompanyCertificateRefusal;
  readonly certificateCount: number;
  readonly certificateDigest?: string | undefined;
}

function logCheck(line: CheckLine, correlationId: string | undefined): void {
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

type Trust = "trusted" | "untrusted" | "wrong-name" | "unreachable";

const CERTIFICATE_ERROR_CODE = /CERT|ISSUER|SIGNATURE|SELF_SIGNED|TLS_CA_FAILURE/u;

function trustFailure(error: unknown): Trust {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | undefined;
  const code = String(failure?.cause?.code ?? failure?.code);
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return "wrong-name";
  return CERTIFICATE_ERROR_CODE.test(code) ? "untrusted" : "unreachable";
}

// Any answer at all means the certificate check passed; no credential is sent.
async function handshake(
  url: URL,
  egress: OutboundHttpEgressConfig | undefined,
  recordFailure: (trust: Trust) => void,
  correlationId: string | undefined,
): Promise<Trust> {
  try {
    const response = await gatewayFetch(`${url.href.replace(/\/+$/u, "")}/models`, {
      method: "GET",
      ...(egress === undefined ? {} : { egress }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      log: processServerLogSink(),
      logContext: { correlationId },
    });
    await response.body?.cancel();
    return "trusted";
  } catch (error) {
    const trust = trustFailure(error);
    recordFailure(trust);
    return trust;
  }
}

const VERDICT_WITH_FILE: Readonly<Record<Trust, CompanyCertificateVerdict>> = {
  trusted: "fits",
  untrusted: "does-not-fit",
  "wrong-name": "wrong-name",
  unreachable: "unreachable",
};

interface Judgement {
  readonly verdict: CompanyCertificateVerdict;
  readonly id?: string | undefined;
}

// First without the file: a certificate that changes nothing must not be taken for the one that
// helped. Then with it, and only a copy that helped is kept.
async function judge(
  request: CertificateRequest,
  certificate: CompanyCertificate,
  configPath: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<Judgement> {
  if (certificate.expired) return { verdict: "expired" };
  const note =
    (stage: CheckLine["stage"]) =>
    (trust: Trust): void => {
      logCheck({ stage, verdict: VERDICT_WITH_FILE[trust], certificateCount: 0 }, correlationId);
    };
  const authority = tlsAuthority(request.baseUrl);
  const base = egressForCandidateValidation(deps, []);
  if (
    (await handshake(request.baseUrl, base, note("handshake-without-file"), correlationId)) ===
    "trusted"
  ) {
    return { verdict: "already-trusted" };
  }
  const id = storeCompanyCertificate(configPath, authority, certificate.pems);
  const caPath = companyCertificatePath(configPath, id);
  const egress = egressForCandidateValidation(deps, [{ authority, caPath }]);
  const verdict =
    VERDICT_WITH_FILE[
      await handshake(request.baseUrl, egress, note("handshake-with-file"), correlationId)
    ];
  if (verdict === "fits") return { verdict, id };
  discardCompanyCertificate(configPath, id);
  return { verdict };
}

/** Whether the stored gateway address has an added certificate, for Edit connection. */
export function handleGetGatewayCertificate(_ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const baseUrl = storedBaseUrl(deps);
  const certificates = deps.gatewayConfig?.current()?.gatewayCertificates ?? [];
  const added =
    baseUrl !== undefined &&
    baseUrl.startsWith("https://") &&
    certificates.some((entry) => entry.authority === tlsAuthority(new URL(baseUrl)));
  return { status: 200, body: { added } };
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
    logCheck({ stage: "result", verdict: error.reason, certificateCount: 0 }, ctx.correlationId);
    return { status: 200, body: { verdict: error.reason } };
  }
  const { verdict, id } = await judge(request, certificate, configPath, deps, ctx.correlationId);
  logCheck(
    { stage: "result", verdict, certificateCount: certificate.pems.length, certificateDigest: id },
    ctx.correlationId,
  );
  return {
    status: 200,
    body: {
      verdict,
      authority: tlsAuthority(request.baseUrl),
      certificates: certificate.summaries,
      ...(id === undefined ? {} : { certificateId: id }),
    },
  };
}
