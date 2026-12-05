import { randomUUID } from "node:crypto";
import {
  requestGatewayGitHubRead,
  requestGatewayGitHubWrite,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import type {
  GitHubReadBinding,
  GitHubReviewSubmitPorts,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-mcp";
import { InputError, type GitHubConfig } from "./config.js";
import type { ApplicationPorts } from "./application.js";
import { recordStandalone } from "./activity.js";

type Read = GitHubReviewSubmitPorts["read"];
type Write = GitHubReviewSubmitPorts["write"];
export interface GitHubHttp {
  readonly binding: GitHubReadBinding;
  readonly read: (context: ManagedMcpInvocationContext) => Read;
  readonly write: (context: ManagedMcpInvocationContext, current: () => boolean) => Write;
}

export async function gitHubHttp(
  config: GitHubConfig,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): Promise<GitHubHttp> {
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
    throw new InputError(
      "GitHub verification failed. Check the configured GitHub URL, token access and TLS trust.",
    );
  }
  const { target, account } = checked;
  recordStandalone(log, "github", setup, "target-admission", "ready");
  return {
    binding: { endpoints: target.endpoints, scope: config.scope, accountId: account.id },
    ...scopedTransport(config, source, target),
  };
}

function scopedTransport(
  config: GitHubConfig,
  source: GitHubGatewayHttpOptions,
  target: Parameters<typeof requestGatewayGitHubRead>[1],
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
