import { closeSync, fstatSync, readSync } from "node:fs";
import { platform } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { canonicalAtlassianConnectorBaseUrl } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  parseGitHubRepositoryIdentity,
  type GitHubRepositoryScope,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { nullSecurityLogSink, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import { openSafeArtifactFile } from "@oscharko-dev/keiko-security/fs-hardening";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateVerdict,
} from "@oscharko-dev/keiko-security/windows-owner-private";

export type CredentialReference =
  | { readonly kind: "environment"; readonly name: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "keychain"; readonly service: string; readonly account: string };

interface Configuration {
  readonly url: string;
  readonly stateDirectory: string;
  readonly credential: CredentialReference;
  readonly writesEnabled: boolean;
  readonly templateDirectory?: string;
  readonly caBundle?: string;
}

export interface JiraConfig extends Configuration {
  readonly unconfirmedWrites: boolean;
}

export interface GitHubConfig extends Configuration {
  readonly scope: GitHubRepositoryScope;
  readonly language: "en" | "de";
  readonly organizationTemplateRepositoryId?: number;
}

export class InputError extends Error {
  public constructor(
    public readonly guidance: string,
    public readonly kind: "invalid" | "permission" = "invalid",
  ) {
    super(guidance);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new InputError("Provide the configuration as a JSON object.");
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(value).some((key) => !fields.includes(key)))
    throw new InputError("Remove unsupported fields from the connector configuration.");
}

function text(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 2048 && !/\p{Cc}/u.test(value)
  );
}

function path(value: unknown, base: string): string {
  if (!text(value))
    throw new InputError("Provide a valid local path in the connector configuration.");
  return resolve(base, value);
}

function credential(value: unknown, base: string): CredentialReference {
  const ref = record(value);
  if (ref.kind === "environment") {
    exact(ref, ["kind", "name"]);
    if (typeof ref.name === "string" && /^[A-Z_][A-Z0-9_]{0,127}$/.test(ref.name))
      return { kind: ref.kind, name: ref.name };
  }
  if (ref.kind === "file") {
    exact(ref, ["kind", "path"]);
    return { kind: ref.kind, path: path(ref.path, base) };
  }
  if (ref.kind === "keychain") {
    exact(ref, ["kind", "service", "account"]);
    if (text(ref.service) && text(ref.account))
      return { kind: ref.kind, service: ref.service, account: ref.account };
  }
  throw new InputError(
    "Use an environment variable, an owner-private file or a keychain credential reference.",
  );
}

const COMMON = [
  "url",
  "stateDirectory",
  "credential",
  "profile",
  "writesEnabled",
  "templateDirectory",
  "caBundle",
];

function enableWrites(
  config: Record<string, unknown>,
  readProfile: "everyday" | "review",
): boolean {
  const profile = config.profile ?? readProfile;
  if (profile !== readProfile && profile !== "write")
    throw new InputError("Choose the connector's read profile or the write profile.");
  if (config.writesEnabled !== undefined && typeof config.writesEnabled !== "boolean")
    throw new InputError("Set writesEnabled to a Boolean.");
  if (config.writesEnabled === true && profile !== "write")
    throw new InputError("Select the write profile to enable writes.");
  return config.writesEnabled === true;
}

function common(
  config: Record<string, unknown>,
  base: string,
  url: string,
  readProfile: "everyday" | "review",
): Configuration {
  return {
    url,
    credential: credential(config.credential, base),
    stateDirectory: path(config.stateDirectory, base),
    writesEnabled: enableWrites(config, readProfile),
    ...(config.templateDirectory === undefined
      ? {}
      : { templateDirectory: path(config.templateDirectory, base) }),
    ...(config.caBundle === undefined ? {} : { caBundle: path(config.caBundle, base) }),
  };
}

export function jiraConfig(value: unknown, base: string): JiraConfig {
  const config = record(value);
  exact(config, [...COMMON, "unconfirmedWrites"]);
  const url = canonicalAtlassianConnectorBaseUrl(config.url);
  if (url === undefined) throw new InputError("Provide the canonical Jira Data Center URL.");
  const resolved = common(config, base, url, "everyday");
  const { unconfirmedWrites } = config;
  if (unconfirmedWrites !== undefined && typeof unconfirmedWrites !== "boolean")
    throw new InputError("Set unconfirmedWrites to a Boolean.");
  if (unconfirmedWrites === true && !resolved.writesEnabled)
    throw new InputError("Enable the Jira write profile before enabling unattended writes.");
  return { ...resolved, unconfirmedWrites: unconfirmedWrites === true };
}

function repositoryScope(config: Record<string, unknown>): GitHubRepositoryScope {
  if (!Array.isArray(config.repositories) || typeof config.defaultRepositoryId !== "number")
    throw new InputError("Provide the scoped repositories and their default repository ID.");
  const repositories = (config.repositories as readonly unknown[]).map((value) => {
    const repository = record(value);
    exact(repository, ["id", "owner", "name"]);
    const accepted = parseGitHubRepositoryIdentity(
      repository.id,
      repository.owner,
      repository.name,
    );
    if (accepted === undefined)
      throw new InputError("Provide the repository ID, owner and name for each scope member.");
    return accepted;
  });
  return createGitHubRepositoryScope(repositories, config.defaultRepositoryId, 1);
}

export function gitHubConfig(value: unknown, base: string): GitHubConfig {
  const config = record(value);
  exact(config, [
    ...COMMON,
    "repositories",
    "defaultRepositoryId",
    "language",
    "organizationTemplateRepositoryId",
  ]);
  const endpoints = githubConnectionEndpoints(config.url);
  const language = config.language ?? "en";
  if (endpoints === undefined || (language !== "en" && language !== "de"))
    throw new InputError("Provide a supported GitHub URL and language en or de.");
  const scope = repositoryScope(config);
  const organization = config.organizationTemplateRepositoryId;
  if (organization !== undefined && !scope.repositories.some(({ id }) => id === organization))
    throw new InputError("Include the organization template repository in the configured scope.");
  return {
    ...common(config, base, endpoints.webUrl, "review"),
    scope,
    language,
    ...(typeof organization === "number" ? { organizationTemplateRepositoryId: organization } : {}),
  };
}

export function readBoundedFile(descriptor: number, limit: number): string {
  const stat = fstatSync(descriptor);
  if (!stat.isFile() || stat.size > limit)
    throw new InputError("Use a regular file within the connector's file size limit.");
  const buffer = Buffer.alloc(limit + 1);
  let bytes = 0;
  while (bytes < buffer.length) {
    const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
    if (count === 0) break;
    bytes += count;
  }
  if (bytes > limit) throw new InputError("Use a file within the connector's size limit.");
  return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes));
}

export function readPrivateFile(
  path: string,
  limit: number,
  purpose: "configuration" | "credential",
  log: SecurityLogSink = nullSecurityLogSink(),
): string {
  const descriptor = openSafeArtifactFile(path, {
    mode: "read",
    trustedRoot: dirname(path),
    artifactClass: "integrity-artifact",
  });
  try {
    if (platform() === "win32") {
      const opened = fstatSync(descriptor, { bigint: true });
      const { principal, files } = inspectWindowsOwnerPrivateFiles([path], {
        securityLogSink: log,
      });
      const facts = files[0];
      if (
        facts === undefined ||
        windowsOwnerPrivateVerdict(facts, principal, opened, "none").kind !== "owner-private"
      )
        throw new InputError(
          `Limit access to the ${purpose} file to its owner and try again.`,
          "permission",
        );
    }
    return readBoundedFile(descriptor, limit);
  } finally {
    closeSync(descriptor);
  }
}

export function loadConfiguration<T>(
  args: readonly string[],
  parse: (value: unknown, base: string) => T,
): T {
  const configFile = args[1];
  if (
    args.length !== 2 ||
    args[0] !== "--config" ||
    configFile === undefined ||
    !isAbsolute(configFile)
  )
    throw new InputError(
      "Start the connector with --config and an absolute path to the owner-private JSON file.",
    );
  const contents = readPrivateFile(configFile, 65_536, "configuration");
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new InputError("Provide valid JSON in the connector configuration file.");
    throw error;
  }
  return parse(value, dirname(configFile));
}
