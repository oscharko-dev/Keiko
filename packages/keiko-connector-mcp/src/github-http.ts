import { randomUUID } from "node:crypto";
import {
  requestGatewayGitHubRead,
  requestGatewayGitHubWrite,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import {
  parseGitHubRepositoryIdentity,
  type GitHubReadBinding,
  type GitHubRepository,
  type GitHubReviewSubmitPorts,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { githubResponseFailure } from "@oscharko-dev/keiko-connectors";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-mcp";
import { InputError, type GitHubConfig } from "./config.js";
import type { ApplicationPorts } from "./application.js";
import { recordStandalone } from "./activity.js";
import { gitHubRefusalAdvice, type GitHubRefusal } from "./github-failure.js";

type Read = GitHubReviewSubmitPorts["read"];
type Write = GitHubReviewSubmitPorts["write"];
export interface GitHubHttp {
  readonly binding: GitHubReadBinding;
  readonly read: (context: ManagedMcpInvocationContext) => Read;
  readonly write: (context: ManagedMcpInvocationContext, current: () => boolean) => Write;
}

/** One verified connection. The repository scope is attached once it is known. */
export interface GitHubLink {
  readonly source: GitHubGatewayHttpOptions;
  readonly target: GitHubTarget;
  readonly accountId: GitHubReadBinding["accountId"];
}

type GitHubTarget = Parameters<typeof requestGatewayGitHubRead>[1];

export async function gitHubHttp(
  config: GitHubConfig,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): Promise<GitHubHttp> {
  return scopedGitHubHttp(config, await connectGitHub(config, ports, fetchImpl));
}

export function scopedGitHubHttp(config: GitHubConfig, link: GitHubLink): GitHubHttp {
  const { source, target, accountId } = link;
  return {
    binding: { endpoints: target.endpoints, scope: config.scope, accountId },
    ...scopedTransport(config, source, target),
  };
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

export type GitHubLookup =
  | { readonly status: "found"; readonly repository: GitHubRepository }
  | { readonly status: "failed"; readonly failure: GitHubRefusal };

const LOOKUP_FAILED: GitHubLookup = {
  status: "failed",
  failure: { status: "failed", reason: "unreachable" },
};

function lookupAnswer(
  response: Awaited<ReturnType<typeof requestGatewayGitHubRead>>,
): GitHubLookup {
  if (response.kind === "stale-connection") return LOOKUP_FAILED;
  const failure = githubResponseFailure(response);
  if (failure !== undefined) return { status: "failed", failure };
  const notGitHub: GitHubLookup = {
    status: "failed",
    failure: { status: "failed", reason: "not-github-api" },
  };
  if (response.kind !== "response" || response.truncated === true) return notGitHub;
  const repository = parseGitHubRepositoryIdentity(
    field(response.body, "id"),
    field(field(response.body, "owner"), "login"),
    field(response.body, "name"),
  );
  return repository === undefined ? notGitHub : { status: "found", repository };
}

/** Reads an `owner/name` pair through the verified connection; a refusal keeps its closed reason. */
export async function lookupGitHubRepository(
  link: GitHubLink,
  owner: string,
  name: string,
  signal: AbortSignal,
  correlationId: string,
): Promise<GitHubLookup> {
  const response = await requestGatewayGitHubRead(
    { ...link.source, signal, correlationId },
    link.target,
    {
      kind: "rest",
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      query: new URLSearchParams(),
      accept: "json",
    },
  ).catch(() => undefined);
  return response === undefined ? LOOKUP_FAILED : lookupAnswer(response);
}

export async function connectGitHub(
  config: Pick<GitHubConfig, "url" | "caBundle">,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): Promise<GitHubLink> {
  const { log } = ports.state;
  const setup = randomUUID();
  const source: GitHubGatewayHttpOptions = {
    resolveToken: ports.credential.resolve,
    gatewayLog: () => log,
    ...(config.caBundle === undefined ? {} : { egress: { caBundlePath: config.caBundle } }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  };
  const checked = await verifyGatewayGitHubConnection({
    ...source,
    correlationId: setup,
    baseUrl: config.url,
  });
  if (checked.status !== "verified") {
    recordStandalone(log, "github", setup, "target-admission", "refused", {
      targetFailure: checked.reason,
    });
    throw new InputError(`GitHub verification failed. ${gitHubRefusalAdvice(checked)}`);
  }
  const { target, account } = checked;
  recordStandalone(log, "github", setup, "target-admission", "ready");
  return { source, target, accountId: account.id };
}

function scopedTransport(
  config: GitHubConfig,
  source: GitHubGatewayHttpOptions,
  target: GitHubTarget,
): Pick<GitHubHttp, "read" | "write"> {
  return {
    read:
      (context): Read =>
      async (request) => {
        if (!context.beforeEffect()) return { kind: "stale-connection" };
        return await requestGatewayGitHubRead(
          callOptions(source, context, context.beforeEffect),
          target,
          request,
        );
      },
    write:
      (context, current): Write =>
      async (request) => {
        if (
          !config.writesEnabled ||
          !context.beforeEffect() ||
          !current() ||
          !config.scope.repositories.some(({ id }) => id === request.repositoryId)
        )
          return { kind: "cancelled", notDispatched: true };
        return await requestGatewayGitHubWrite(
          callOptions(source, context, current),
          target,
          request,
        );
      },
  };
}

function callOptions(
  source: GitHubGatewayHttpOptions,
  context: ManagedMcpInvocationContext,
  current: () => boolean,
): GitHubGatewayHttpOptions {
  return {
    ...source,
    signal: context.signal,
    correlationId: context.correlationId,
    resolveToken: () => (context.beforeEffect() && current() ? source.resolveToken() : undefined),
  };
}
