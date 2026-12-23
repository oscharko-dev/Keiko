import { NPMRC_MAX_CHARS, resolveNpmRegistries } from "./npmRepositoryCredentials.js";
import type { NpmConfigFiles, PackageSourceEnv } from "./packageSourceFiles.js";
import type { RepositoryCredential, RepositoryRefusalCounts } from "./repositoryRelayTargets.js";

/**
 * The npm registry every Keiko path that reads or installs npm packages uses (#4877): the update
 * check, the in-app update and the verifier's dependency install. It is the registry the person's
 * own npm would use for a package: npm's precedence of global config, user config and
 * `npm_config_*` environment, a scope's registry before the default one, and npm's public registry
 * only when nothing is configured. A configured registry that cannot be used is reported as
 * refused, never silently replaced by the public one: in a network that reaches packages only
 * through an artifact gateway, the public registry is the wrong answer, not a fallback.
 */
export const PUBLIC_NPM_REGISTRY = "https://registry.npmjs.org/";
/** The scope Keiko's own packages are published under. */
export const KEIKO_PACKAGE_SCOPE = "@oscharko-dev";

const SCOPE_ENV = /^npm_config_(@[a-z0-9][\w.-]*):registry$/iu;
const SCOPE_KEY = /^(@[a-z0-9][\w.-]*):registry$/iu;

/** The `npm_config_*` registry settings of an environment as npm config lines. */
function environmentRegistryLines(env: PackageSourceEnv): readonly string[] {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.trim() === "") continue;
    if (name.toLowerCase() === "npm_config_registry") lines.push(`registry=${value.trim()}`);
    const scope = SCOPE_ENV.exec(name)?.[1];
    if (scope !== undefined) lines.push(`${scope.toLowerCase()}:registry=${value.trim()}`);
  }
  return lines;
}

/**
 * npm's configuration as one text in npm's precedence: the global file, then the user file, then
 * the environment. The ini reader keeps the last occurrence of a key, so a later layer wins.
 */
export function mergedNpmConfig(
  files: Pick<NpmConfigFiles, "global" | "user">,
  env: PackageSourceEnv = {},
): string {
  return [files.global, files.user, ...environmentRegistryLines(env)]
    .filter((layer) => layer !== undefined)
    .join("\n");
}

export type NpmPackageSource =
  | {
      readonly status: "default";
      readonly registryUrl: string;
    }
  | {
      readonly status: "configured";
      /** The registry npm uses for the scope: its scope registry, or else the default registry. */
      readonly registryUrl: string;
      /** `scoped` when a scope registry names it, `registry` for the default registry. */
      readonly via: "scoped" | "registry";
      readonly credential?: RepositoryCredential;
    }
  | {
      readonly status: "refused";
      readonly refusals: RepositoryRefusalCounts;
    };

/** The key that decides the scope's registry in `text`, if any: the scope's own, then `registry`. */
function declaredKey(text: string, scope: string): "scoped" | "registry" | undefined {
  let registry = false;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(";") || trimmed.startsWith("#")) continue;
    const key = trimmed.slice(0, Math.max(0, trimmed.indexOf("="))).trim();
    if (SCOPE_KEY.exec(key)?.[1]?.toLowerCase() === scope) return "scoped";
    if (key === "registry") registry = true;
  }
  return registry ? "registry" : undefined;
}

/**
 * The registry and credential npm would use for `scope` under the merged configuration `text`
 * (`scope: null` for the default registry alone).
 * `ownOrigin` is Keiko's own server origin, which is never a registry.
 */
export function resolveNpmPackageSource(
  text: string,
  env: PackageSourceEnv,
  options: { readonly scope?: string | null; readonly ownOrigin?: string } = {},
): NpmPackageSource {
  // `null` asks for the default registry only: the registry any unscoped package comes from.
  const scope = options.scope === null ? "" : (options.scope ?? KEIKO_PACKAGE_SCOPE).toLowerCase();
  // Check before looking for a declaration. A tail can also override the default registry's auth.
  if (text.length > NPMRC_MAX_CHARS)
    return { status: "refused", refusals: { "document-refused": 1 } };
  const declared = declaredKey(text, scope);
  if (declared === undefined) return { status: "default", registryUrl: PUBLIC_NPM_REGISTRY };
  const resolution = resolveNpmRegistries(text, env, options.ownOrigin);
  const chosen = resolution.repositories.find((repository) =>
    declared === "scoped" ? repository.scope === scope : repository.source === "registry",
  );
  if (chosen === undefined) return { status: "refused", refusals: resolution.refusals };
  return {
    status: "configured",
    registryUrl: chosen.url,
    via: declared,
    ...(chosen.credential === undefined ? {} : { credential: chosen.credential }),
  };
}

/** The registry a resolution names, or undefined when the configured one was refused. */
export function npmPackageSourceRegistry(source: NpmPackageSource): string | undefined {
  return source.status === "refused" ? undefined : source.registryUrl;
}
