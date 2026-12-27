// The certificate authorities npm trusts when the product starts it (#4885). A company's proxy that
// inspects TLS, and many internal registries, present a certificate that only the operating system's
// trust store or an extra PEM file knows. npm rejects such a certificate and retries in silence, so
// the in-app update and the verifier's dependency install both get the trust from here.
import { readFileSync } from "node:fs";
import { getCACertificates } from "node:tls";

/**
 * The environment that gives an npm process Node's own roots, the operating system's trust store
 * and, when named, one PEM file. npm sets no `ca` of its own unless its configuration names one, so
 * Node's settings decide. A certificate is still verified, never skipped.
 */
export function npmTrustEnvironment(extraCaFile?: string): Readonly<Record<string, string>> {
  return {
    NODE_USE_SYSTEM_CA: "1",
    ...(extraCaFile === undefined ? {} : { NODE_EXTRA_CA_CERTS: extraCaFile }),
  };
}

/**
 * The same authorities for a connection this process opens on npm's behalf, so that both
 * judge a certificate by the same authorities. An extra file that cannot be read adds nothing, as in Node.
 */
export function npmTrustedCertificates(extraCaFile?: string): readonly string[] {
  return [
    ...new Set([
      ...getCACertificates("bundled"),
      ...getCACertificates("system"),
      ...(extraCaFile === undefined ? [] : extraCertificates(extraCaFile)),
    ]),
  ];
}

function extraCertificates(path: string): readonly string[] {
  try {
    return [readFileSync(path, "utf8")];
  } catch {
    // Node warns and carries on without the file. The connection then fails on the certificate, and
    // that failure is what the person is told.
    return [];
  }
}
