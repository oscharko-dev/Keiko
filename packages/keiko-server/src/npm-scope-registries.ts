import { registryLoginObserver, type RegistryNoticeSource } from "./registry-login-notice.js";
import { registryLoginTransport, type RegistryLoginObserver } from "@oscharko-dev/keiko-security";
import {
  proxyForTarget,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  UNUSABLE_SCOPE_REGISTRY,
  HTTPS_REQUIRED_SCOPE_REGISTRY,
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
  readonly onLogin?: RegistryLoginObserver;
  readonly credential?: RepositoryCredential;
  readonly upstreamProxy?: string;
}

/**
 * Reject a known refusal before writing npm's user configuration. A direct host name still
 * needs the socket's DNS answers at each login in registryEgress.ts.
 */
export function registryRouteResolution(
  url: string,
  credential: RepositoryCredential | undefined,
  egress: OutboundHttpEgressConfig | undefined,
  notices?: RegistryNoticeSource,
  scoped = false,
): RegistryRouteResolution | undefined {
  const registry = new URL(url);
  const upstreamProxy = proxyForTarget(registry, egress);
  const observe =
    notices !== undefined && registry.protocol === "http:"
      ? registryLoginObserver(notices, url)
      : undefined;
  if (
    credential !== undefined &&
    registryLoginTransport(registry, upstreamProxy !== undefined) === "https-required"
  ) {
    if (scoped && observe !== undefined)
      return { url: HTTPS_REQUIRED_SCOPE_REGISTRY, onLogin: observe };
    observe?.("https-required");
    return undefined;
  }
  return resolvedRoute(url, observe, credential, upstreamProxy);
}

function resolvedRoute(
  url: string,
  observe: RegistryLoginObserver | undefined,
  credential: RepositoryCredential | undefined,
  upstreamProxy: string | undefined,
): RegistryRouteResolution {
  return {
    url,
    ...(observe === undefined ? {} : { onLogin: observe }),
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
  notices?: RegistryNoticeSource,
): readonly ScopedDependencyRegistry[] {
  const { repositories } = resolveNpmRegistries(text, env);
  return declaredNpmScopes(text, env).map((scope) => {
    const declared = npmScopeSpellings(text, env, scope);
    const found = repositories.find((repository) => repository.scope === scope);
    const route =
      // Spellings that name different addresses: npm would ask each its own, so none is certain.
      found === undefined || new Set(declared.values()).size > 1
        ? undefined
        : registryRouteResolution(found.url, found.credential, egress, notices, true);
    const spellings = [...declared.keys()].filter((name) => name !== scope);
    return {
      scope,
      ...(spellings.length === 0 ? {} : { spellings }),
      ...(route ?? { url: UNUSABLE_SCOPE_REGISTRY }),
    };
  });
}
