/**
 * A company certificate added in model setup (FU-1224-06.15). Keiko keeps its own copy of the
 * certificates, never of a key, and the model gateway trusts it for one host and port only. Checking
 * is never switched off: an added certificate is one more authority, not a way around the check.
 */
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostCertificate } from "@oscharko-dev/keiko-model-gateway";
import { writeTrustedCaFile } from "./trusted-ca-file.js";

// The setup request body is capped at 64,000 bytes, and base64 takes four for three.
export const COMPANY_CERTIFICATE_MAX_BYTES = 40_000;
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
    const certificates = sources.map((source) => new X509Certificate(source));
    // An unreadable end date would otherwise surface later, as a failed request.
    if (certificates.some((certificate) => Number.isNaN(Date.parse(certificate.validTo)))) {
      throw new RangeError("unreadable certificate end date");
    }
    return certificates;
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

// Text outside the PEM blocks is ignored by TLS; it binds the copy, and so its id, to the address
// it was checked for.
function boundTo(authority: string): string {
  return `# for ${authority}`;
}

/** Keeps the copy for `authority`; its id is the SHA-256 of its content. */
export function storeCompanyCertificate(
  configPath: string,
  authority: string,
  pems: readonly string[],
): { readonly id: string; readonly created: boolean } {
  const content = [boundTo(authority), ...pems];
  const id = createHash("sha256").update(content.join("\n")).digest("hex");
  const created = !existsSync(companyCertificatePath(configPath, id));
  writeTrustedCaFile(dirname(configPath), FOLDER, content);
  return { id, created };
}

export function discardCompanyCertificate(configPath: string, id: string): void {
  rmSync(companyCertificatePath(configPath, id), { force: true });
}

/** `entries` with the change applied: the certificate of its address replaced, or removed. */
export function changedCertificates(
  entries: readonly HostCertificate[] | undefined,
  change: CompanyCertificateChange | undefined,
): readonly HostCertificate[] {
  if (change === undefined) return entries ?? [];
  const others = (entries ?? []).filter((entry) => entry.authority !== change.authority);
  const { authority, caPath } = change;
  return caPath === undefined ? others : [...others, { authority, caPath }];
}

/** What a setup save does with the certificate of one address: add `caPath`, or remove it. */
export interface CompanyCertificateChange {
  readonly authority: string;
  readonly caPath: string | undefined;
}

function storedFor(caPath: string, authority: string): boolean {
  try {
    return readFileSync(caPath, "utf8").startsWith(`${boundTo(authority)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

/**
 * The `gatewayCertificate` field of a setup request: the id of a copy checked for this address, or
 * `null` to remove the certificate of this address. Anything else is refused.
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
  return storedFor(caPath, authority) ? { authority, caPath } : "refused";
}
