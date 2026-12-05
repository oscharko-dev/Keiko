import { randomUUID } from "node:crypto";
import {
  listGitHubReviewTemplateCatalog,
  type GitHubRepository,
  type GitHubReviewTemplateCandidate,
  type GitHubTemplateSourceOptions,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  CONNECTOR_TEMPLATE_REFRESH_MAX_MS,
  type ConnectorTemplate,
  type ConnectorTemplates,
} from "@oscharko-dev/keiko-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { ApplicationPorts } from "./application.js";
import type { GitHubConfig } from "./config.js";
import type { GitHubHttp } from "./github-http.js";
import { recordStandalone } from "./activity.js";
import { localTemplates } from "./local-templates.js";

export function gitHubTemplateOptions(
  config: GitHubConfig,
  app: ApplicationPorts,
  correlationId: string,
): GitHubTemplateSourceOptions {
  return {
    ...(config.organizationTemplateRepositoryId === undefined
      ? {}
      : {
          organizationRepositoryId: config.organizationTemplateRepositoryId,
        }),
    ...(config.templateDirectory === undefined
      ? {}
      : {
          personal: () =>
            localTemplates(config.templateDirectory, app.credential.assertNoCredential, () => {
              recordStandalone(app.state.log, "github", correlationId, "template", "refused");
            }).map((input) =>
              "markdown" in input
                ? { body: input.markdown, digest: input.digest, revision: 1 }
                : {
                    body: "keiko: github-review-template",
                    digest: sha256Hex(input.name),
                    revision: 1,
                  },
            ),
        }),
    observe: (event): void => {
      recordStandalone(
        app.state.log,
        "github",
        correlationId,
        "template",
        event.outcome === "completed" ? "ready" : "refused",
      );
    },
  };
}

function project({ template, source }: GitHubReviewTemplateCandidate): ConnectorTemplate {
  return {
    identity: sha256Hex(canonicalise([source, template.name])),
    title: template.name,
    markdown: JSON.stringify(template, null, 2),
  };
}

const CATALOG_TTL_MS = 60_000;
type RepositoryCatalog = Awaited<ReturnType<typeof listGitHubReviewTemplateCatalog>>;
type CatalogPorts = Parameters<typeof listGitHubReviewTemplateCatalog>[0];
type CatalogCache = Map<
  number,
  { readonly expiresAt: number; readonly templates: readonly ConnectorTemplate[] }
>;

async function loadRepository(
  options: CatalogPorts,
  repository: GitHubRepository,
  recordRefusal: () => void,
): Promise<readonly ConnectorTemplate[]> {
  try {
    const selected: RepositoryCatalog = await listGitHubReviewTemplateCatalog(options, repository);
    return selected.templates.map(project);
  } catch {
    recordRefusal();
    return [];
  }
}

async function refreshScopedCatalog(
  repositories: readonly GitHubRepository[],
  cache: CatalogCache,
  ports: CatalogPorts,
  signal: AbortSignal,
  refuse: () => void,
): Promise<readonly ConnectorTemplate[]> {
  const unique = new Map<string, ConnectorTemplate>();
  await repositories.reduce(
    (pending, repository) =>
      pending.then(async () => {
        signal.throwIfAborted();
        const cached = cache.get(repository.id);
        const templates =
          cached !== undefined && cached.expiresAt > Date.now()
            ? cached.templates
            : await loadRepository(ports, repository, refuse);
        signal.throwIfAborted();
        if (templates !== cached?.templates)
          cache.set(repository.id, { templates, expiresAt: Date.now() + CATALOG_TTL_MS });
        for (const template of templates) unique.set(template.identity, template);
      }),
    Promise.resolve(),
  );
  signal.throwIfAborted();
  return [...unique.values()];
}

export function gitHubTemplateCatalog(
  config: GitHubConfig,
  app: ApplicationPorts,
  http: GitHubHttp,
): ConnectorTemplates {
  const cache: CatalogCache = new Map();
  const { repositories } = config.scope;
  const organization = repositories.find(
    (repo) => repo.id === config.organizationTemplateRepositoryId,
  );
  let pending: Promise<readonly ConnectorTemplate[]> | undefined;

  const refresh = async (shutdown?: AbortSignal): Promise<readonly ConnectorTemplate[]> => {
    const id = randomUUID();
    const timeout = AbortSignal.timeout(CONNECTOR_TEMPLATE_REFRESH_MAX_MS);
    const signal = shutdown === undefined ? timeout : AbortSignal.any([shutdown, timeout]);
    const read = http.read({
      signal,
      correlationId: id,
      invocationId: id,
      beforeEffect: () => !signal.aborted,
    });
    const { personal, observe } = gitHubTemplateOptions(config, app, id);
    const ports = {
      request: read,
      ...(organization === undefined ? {} : { organization }),
      ...(personal === undefined ? {} : { personal }),
      ...(observe === undefined ? {} : { observe }),
    };
    // At most one sequential refresh over the configured repository scope is active.
    const refuse = (): void => {
      recordStandalone(app.state.log, "github", id, "template", "refused");
    };
    try {
      return await refreshScopedCatalog(repositories, cache, ports, signal, refuse);
    } catch (error) {
      if (signal.aborted) refuse();
      throw error;
    }
  };
  return async (signal, shutdown) => {
    signal.throwIfAborted();
    shutdown?.throwIfAborted();
    pending ??= refresh(shutdown).finally(() => {
      pending = undefined;
    });
    const result = await pending;
    signal.throwIfAborted();
    return result;
  };
}
