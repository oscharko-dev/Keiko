import { randomUUID } from "node:crypto";
import { createManagedMcpHost, ManagedMcpError } from "@oscharko-dev/keiko-mcp";
import {
  createGitHubReadProvider,
  createGitHubRepositoryScope,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  requestGatewayGitHubRead,
  verifyGatewayGitHubConnection,
} from "@oscharko-dev/keiko-connector-runtime";
import { requireLab } from "./lab-session.mjs";

const GITHUB_WEB = "https://github.com";

async function providerHost(repository, credential, accountId, signal, observeDispatch) {
  const sink = { write: () => undefined };
  const gateway = {
    baseUrl: GITHUB_WEB,
    resolveToken: () => credential,
    gatewayLog: () => sink,
    signal,
  };
  const verified = await verifyGatewayGitHubConnection(gateway);
  requireLab(
    verified.status === "verified" && verified.account.id === accountId,
    "sample-connection-verification-failed",
  );
  const [owner, name] = repository.full_name.split("/");
  const scope = createGitHubRepositoryScope([{ id: repository.id, owner, name }], repository.id, 1);
  const provider = createGitHubReadProvider({
    binding: () => ({ scope, accountId, endpoints: verified.target.endpoints }),
    request: (_binding, operation) => {
      observeDispatch?.(operation.kind);
      return requestGatewayGitHubRead(gateway, verified.target, operation);
    },
    maxTextBytes: () => 2048,
    activity: { recordRead: () => undefined },
  });
  return createManagedMcpHost({ providers: [provider], log: sink });
}

async function call(host, tool, args, signal) {
  const invocationId = randomUUID();
  try {
    return await host.call(tool, args, {
      invocationId,
      correlationId: invocationId,
      signal,
      beforeEffect: () => !signal.aborted,
    });
  } catch (error) {
    if (error instanceof ManagedMcpError && error.structuredResult !== undefined) {
      return error.structuredResult;
    }
    throw error;
  }
}

export async function withProductProvider(access, signal, run, observeDispatch) {
  const { repository, credential, accountId } = access;
  const host = await providerHost(repository, credential, accountId, signal, observeDispatch);
  try {
    await host.admit(randomUUID());
    return await run((tool, args) => call(host, tool, args, signal));
  } finally {
    await host.close();
  }
}

export async function productRead(repository, credential, accountId, number, signal) {
  return withProductProvider({ repository, credential, accountId }, signal, async (invoke) => {
    const result = await invoke("github.pull-request", { number });
    requireLab(
      result?.outcome === "succeeded" && result.items?.length === 1,
      "sample-connector-read-refused",
    );
    const [item] = result.items;
    return item;
  });
}
