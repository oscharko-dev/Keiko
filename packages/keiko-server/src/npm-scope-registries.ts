import {
  proxyForTarget,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  UNUSABLE_SCOPE_REGISTRY,
  type ScopedDependencyRegistry,
} from "@oscharko-dev/keiko-verification";
import {
  declaredNpmScopes,
  npmScopeSpellings,
  resolveNpmRegistries,
} from "./repository-relay/npmRepositoryCredentials.js";
import type { PackageSourceEnv } from "./repository-relay/packageSourceFiles.js";
import type { RepositoryCredential } from "./repository-relay/repositoryRelayTargets.js";

/** A registry of the verifier's install: its address, login and way through Keiko's proxy. */
export interface RegistryRouteResolution {
  readonly url: string;
  readonly credential?: RepositoryCredential;
  readonly upstreamProxy?: string;
}

/**
 * How the install reaches one configured registry, or undefined when it must not: a plain-http
 * registry's credential would cross the forward proxy in clear text; Keiko's gateway refuses
 * credential headers to a plaintext target through a proxy, and so does the install.
 */
export function registryRouteResolution(
  url: string,
  credential: RepositoryCredential | undefined,
  egress: OutboundHttpEgressConfig | undefined,
): RegistryRouteResolution | undefined {
  const registry = new URL(url);
  const upstreamProxy = proxyForTarget(registry, egress);
  if (registry.protocol === "http:" && credential !== undefined && upstreamProxy !== undefined)
    return undefined;
  return {
    url,
    ...(credential === undefined ? {} : { credential }),
    ...(upstreamProxy === undefined ? {} : { upstreamProxy }),
  };
}

/**
 * The registries the merged npm configuration `text` names for single scopes (`@corp:registry`,
 * #4885), each with its own login and route. A scope whose registry cannot be used stays in the
 * list with an address the install refuses: read from the default registry instead, a private name
 * could be answered by whoever registered it there.
 */
export function npmScopeRegistries(
  text: string,
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
): readonly ScopedDependencyRegistry[] {
  const { repositories } = resolveNpmRegistries(text, env);
  return declaredNpmScopes(text, env).map((scope) => {
    const declared = npmScopeSpellings(text, env, scope);
    const found = repositories.find((repository) => repository.scope === scope);
    const route =
      // Spellings that name different addresses: npm would ask each its own, so none is certain.
      found === undefined || new Set(declared.values()).size > 1
        ? undefined
        : registryRouteResolution(found.url, found.credential, egress);
    const spellings = [...declared.keys()].filter((name) => name !== scope);
    return {
      scope,
      ...(spellings.length === 0 ? {} : { spellings }),
      ...(route ?? { url: UNUSABLE_SCOPE_REGISTRY }),
    };
  });
}
