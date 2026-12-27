import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { resolveRuntimeStateDir } from "@oscharko-dev/keiko-activity-log";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway/internal/http";
import { npmTrustedCertificates } from "@oscharko-dev/keiko-verification";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { npmConfigEntries, npmEnvironmentText } from "./repository-relay/npmConfigText.js";
import { npmConfigValue } from "./repository-relay/npmRepositoryCredentials.js";
import type { PackageSourceEnv } from "./repository-relay/packageSourceFiles.js";
import { writeTrustedCaFile } from "./trusted-ca-file.js";

const NPM_TRUST_DIRECTORY = "npm-trust";

export interface NpmExtraCaOptions {
  /** The person's merged npm configuration, whose `cafile` and `ca` count as well. */
  readonly npmConfig?: string | undefined;
  /** One more file another package manager's settings name; `~` is the person's home folder. */
  readonly certificateFile?: string | undefined;
  readonly realHome?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * The PEM file of certificate authorities that the npm of a governed install and of the in-app
 * update trusts beside Node's own and the operating system's (#4885): the ones
 * Keiko itself trusts (`NODE_EXTRA_CA_CERTS` of its own process and the CA bundle of its egress settings) and the `cafile` and `ca` of the person's npm
 * configuration. Node takes one file, so several are joined into one that Keiko writes. Undefined
 * when none is configured.
 */
export function npmExtraCaFile(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: NpmExtraCaOptions = {},
): string | undefined {
  const named = [env.NODE_EXTRA_CA_CERTS, egress?.caBundlePath, npmCafile(env, options)].concat(
    belowHome(options.certificateFile, options),
  );
  const paths = [...new Set(named.flatMap(absolutePath))];
  const inline = npmInlineAuthorities(options.npmConfig, env);
  const files = paths.flatMap(readableFile);
  if (files.length < 2 && inline.length === 0) return files[0]?.path ?? paths[0];
  return joinedCaFile(env, files, inline);
}

// npm runs in another folder than Keiko, so a relative path is fixed to Keiko's own first.
function absolutePath(path: string | undefined): readonly string[] {
  const trimmed = path?.trim() ?? "";
  if (trimmed === "") return [];
  return [isAbsolute(trimmed) ? trimmed : resolve(trimmed)];
}

function npmCafile(env: PackageSourceEnv, options: NpmExtraCaOptions): string | undefined {
  if (options.npmConfig === undefined) return undefined;
  return belowHome(npmConfigValue(options.npmConfig, env, "cafile"), options);
}

function belowHome(configured: string | undefined, options: NpmExtraCaOptions): string | undefined {
  const windows = (options.platform ?? process.platform) === "win32";
  const inHome = (windows ? /^~[\\/]/u : /^~\//u).test(configured ?? "");
  return configured !== undefined && inHome
    ? join(options.realHome ?? homedir(), configured.slice(2))
    : configured;
}

/** Whether the person's npm configuration names authorities of its own as `ca`. */
export function npmNamesAuthorities(npmConfig: string, env: PackageSourceEnv): boolean {
  return npmInlineAuthorities(npmConfig, env).length > 0;
}

/**
 * The certificates written into the configuration itself, as `ca=` or a list of `ca[]=`, or into
 * `npm_config_ca`, which npm lets win.
 */
function npmInlineAuthorities(
  npmConfig: string | undefined,
  env: PackageSourceEnv,
): readonly string[] {
  if (npmConfig === undefined) return [];
  const variable = Object.entries(env).find(
    ([name]) => name.toLowerCase() === "npm_config_ca",
  )?.[1];
  if (isCertificate(variable)) return [pemText(variable)];
  let authorities: string[] = [];
  for (const [key, text] of npmConfigEntries(npmConfig, env)) {
    if (key === "ca") authorities = [];
    if (key !== "ca" && key !== "ca[]") continue;
    const value = npmEnvironmentText(text, env) ?? text;
    if (isCertificate(value)) authorities.push(pemText(value));
  }
  return authorities;
}

function isCertificate(value: string | undefined): value is string {
  return value?.includes("-----BEGIN CERTIFICATE-----") === true;
}

function pemText(value: string): string {
  return value.replaceAll(String.raw`\n`, "\n").trim();
}

/** Node's own, the operating system's and the extra authorities as one file for npm's `cafile`. */
export function npmEveryAuthorityFile(
  env: PackageSourceEnv,
  extraCaFile: string | undefined,
): string | undefined {
  try {
    return writeTrustedCaFile(
      resolveRuntimeStateDir(env),
      NPM_TRUST_DIRECTORY,
      npmTrustedCertificates(extraCaFile),
    );
  } catch (error) {
    reportCaFailure(error);
    return undefined;
  }
}

interface CaFile {
  readonly path: string;
  readonly pem: string;
}

function readableFile(path: string): readonly CaFile[] {
  try {
    return [{ path, pem: readFileSync(path, "utf8").trim() }];
  } catch (error) {
    reportCaFailure(error);
    return [];
  }
}

function joinedCaFile(
  env: PackageSourceEnv,
  files: readonly CaFile[],
  inline: readonly string[],
): string | undefined {
  try {
    return writeTrustedCaFile(resolveRuntimeStateDir(env), NPM_TRUST_DIRECTORY, [
      ...files.map((file) => file.pem),
      ...inline,
    ]);
  } catch (error) {
    // One of the files is better than none; the line says that the others are missing.
    reportCaFailure(error);
    return files[0]?.path;
  }
}

function reportCaFailure(error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: UNKNOWN_CORRELATION_ID,
      operation: "package-source.ca-bundle",
      source: "package-source.ca-bundle",
      error,
      redact: () => "package-source-ca-unusable",
    }),
  );
}
