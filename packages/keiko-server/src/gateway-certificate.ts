/**
 * A company certificate added in model setup (FU-1224-06.15). Keiko keeps its own copy of the
 * certificates, never of a key, and the model gateway trusts it for one host and port only. Checking
 * is never switched off: an added certificate is one more authority, not a way around the check.
 */
import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostCertificate, OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway";
import { writeTrustedCaFile } from "./trusted-ca-file.js";

export const COMPANY_CERTIFICATE_MAX_BYTES = 65_536;
const COMPANY_CERTIFICATE_MAX_COUNT = 10;
const FOLDER = "gateway-certificates";

export interface CompanyCertificateSummary {
  readonly subject: string;
  readonly issuer: string;
  /** ISO 8601. */
  readonly validTo: string;
}

export type CompanyCertificateRefusal = "too-large" | "private-key" | "not-a-certificate";

export interface CompanyCertificate {
  readonly pems: readonly string[];
  readonly summaries: readonly CompanyCertificateSummary[];
  /** Every certificate in the file is past its end date. */
  readonly expired: boolean;
}

export class CompanyCertificateRefusedError extends Error {
  constructor(
    readonly reason: CompanyCertificateRefusal,
    options?: ErrorOptions,
  ) {
    super(`company certificate refused: ${reason}`, options);
    this.name = "CompanyCertificateRefusedError";
  }
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;

// One line per name part, joined for reading. A certificate without a name keeps an empty one.
function readableName(name: string | undefined): string {
  return (name ?? "").split("\n").filter(Boolean).join(", ");
}

// PEM may hold a chain; anything else is read as one DER certificate.
function certificateSources(content: Buffer): readonly (string | Buffer)[] {
  const blocks = content.toString("latin1").match(PEM_BLOCK);
  return blocks ?? [content];
}

function parsedCertificates(content: Buffer): readonly X509Certificate[] {
  const sources = certificateSources(content);
  if (sources.length > COMPANY_CERTIFICATE_MAX_COUNT) {
    throw new CompanyCertificateRefusedError("too-large");
  }
  try {
    return sources.map((source) => new X509Certificate(source));
  } catch (cause) {
    throw new CompanyCertificateRefusedError("not-a-certificate", { cause });
  }
}

/** Throws {@link CompanyCertificateRefusedError} for a file Keiko does not take. */
export function readCompanyCertificate(content: Buffer, now: number): CompanyCertificate {
  if (content.length > COMPANY_CERTIFICATE_MAX_BYTES) {
    throw new CompanyCertificateRefusedError("too-large");
  }
  if (content.toString("latin1").includes("PRIVATE KEY-----")) {
    throw new CompanyCertificateRefusedError("private-key");
  }
  const certificates = parsedCertificates(content);
  return {
    pems: certificates.map((certificate) => certificate.toString().trim()),
    summaries: certificates.map((certificate) => ({
      subject: readableName(certificate.subject),
      issuer: readableName(certificate.issuer),
      validTo: new Date(certificate.validTo).toISOString(),
    })),
    expired: certificates.every((certificate) => Date.parse(certificate.validTo) <= now),
  };
}

/** Where Keiko keeps the copy named `id`, beside the gateway configuration it belongs to. */
export function companyCertificatePath(configPath: string, id: string): string {
  return join(dirname(configPath), FOLDER, `ca-${id}.pem`);
}

export function isCompanyCertificateId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

/** Keeps the copy and returns its id, the SHA-256 of its content. */
export function storeCompanyCertificate(configPath: string, pems: readonly string[]): string {
  const path = writeTrustedCaFile(dirname(configPath), FOLDER, pems);
  return path.slice(path.lastIndexOf("ca-") + "ca-".length, -".pem".length);
}

/** `entries` with the certificate of `authority` replaced, or removed when there is none. */
export function withHostCertificate(
  entries: readonly HostCertificate[] | undefined,
  authority: string,
  caPath: string | undefined,
): readonly HostCertificate[] {
  const others = (entries ?? []).filter((entry) => entry.authority !== authority);
  return caPath === undefined ? others : [...others, { authority, caPath }];
}

export function egressWithHostCertificate(
  egress: OutboundHttpEgressConfig | undefined,
  authority: string,
  caPath: string | undefined,
): OutboundHttpEgressConfig {
  return {
    ...egress,
    hostCertificates: withHostCertificate(egress?.hostCertificates, authority, caPath),
  };
}

/** What a setup save does with the certificate of one address: add `caPath`, or remove it. */
export interface CompanyCertificateChange {
  readonly authority: string;
  readonly caPath: string | undefined;
}

export function egressWithCertificateChange(
  egress: OutboundHttpEgressConfig | undefined,
  change: CompanyCertificateChange | undefined,
): OutboundHttpEgressConfig | undefined {
  return change === undefined
    ? egress
    : egressWithHostCertificate(egress, change.authority, change.caPath);
}

/**
 * The `gatewayCertificate` field of a setup request: the id of a checked copy, or `null` to remove
 * the certificate of this address. Anything else, and an id Keiko holds no copy for, is refused.
 */
export function readCompanyCertificateChange(
  value: unknown,
  configPath: string,
  authority: string,
): CompanyCertificateChange | "refused" | undefined {
  if (value === undefined) return undefined;
  if (value === null) return { authority, caPath: undefined };
  if (!isCompanyCertificateId(value)) return "refused";
  const caPath = companyCertificatePath(configPath, value);
  return existsSync(caPath) ? { authority, caPath } : "refused";
}
