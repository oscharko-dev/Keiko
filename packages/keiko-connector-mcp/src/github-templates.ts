import { randomUUID } from "node:crypto";
import {
  listGitHubReviewTemplateCatalog,
  type GitHubReviewTemplateCandidate,
  type GitHubTemplateSourceOptions,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ConnectorTemplate, ConnectorTemplates } from "@oscharko-dev/keiko-mcp";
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

export function gitHubTemplateCatalog(
  config: GitHubConfig,
  app: ApplicationPorts,
  http: GitHubHttp,
): ConnectorTemplates {
  return async (signal): Promise<readonly ConnectorTemplate[]> => {
    const id = randomUUID();
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    const read = http.read({
      signal: timeout,
      correlationId: id,
      invocationId: id,
      beforeEffect: () => !timeout.aborted,
    });
    const options = gitHubTemplateOptions(config, app, id);
    const { repositories } = config.scope;
    const organization = repositories.find((repo) => repo.id === options.organizationRepositoryId);
    // Keep template lookup sequential across repositories to bound concurrent provider requests.
    const templates = await repositories.reduce(async (prior, repository) => {
      const found = await prior;
      timeout.throwIfAborted();
      const selected = await listGitHubReviewTemplateCatalog(
        {
          request: read,
          ...(organization === undefined ? {} : { organization }),
          ...(options.personal === undefined ? {} : { personal: options.personal }),
          ...(options.observe === undefined ? {} : { observe: options.observe }),
        },
        repository,
      );
      for (const candidate of selected.templates.map(project))
        found.set(candidate.identity, candidate);
      return found;
    }, Promise.resolve(new Map<string, ConnectorTemplate>()));
    return [...templates.values()];
  };
}
