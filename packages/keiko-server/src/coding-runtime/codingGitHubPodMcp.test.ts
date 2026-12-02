import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { jiraChatActorDigest } from "../atlassian/jiraPodAccess.js";
import { createGitHubPodRuntime, type GitHubPodRuntime } from "../github/podRuntime.js";
import { createGitHubConnectionRuntime } from "../github/wiring.js";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import {
  CODING_GITHUB_SERVER_NAME,
  codingGitHubServerDefinition,
  createCodingGitHubPods,
  type CodingGitHubPods,
} from "./codingGitHubPodMcp.js";
import { codingRuntimeConnectorScopesForSelection } from "./runtimeAuthorityService.js";

const RUN = "github-coding-run-proof";
const FIXTURE_CREDENTIAL = "synthetic-held-only-by-connector";
const SOURCE = { id: 101, owner: "workbench-fixture", name: "source" };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Harness {
  readonly pods: GitHubPodRuntime;
  readonly native: CodingGitHubPods;
  readonly fetchImpl: Mock<typeof fetch>;
  readonly view: GitHubPodView;
  readonly context: Parameters<GitHubPodRuntime["create"]>[1];
}

function responseFor(input: Parameters<typeof fetch>[0]): Response {
  const request =
    input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
  switch (request.pathname) {
    case "/user":
      return Response.json({ id: 10, login: "fixture-actor" });
    case "/repos/workbench-fixture/source":
      return Response.json({ id: SOURCE.id, owner: { login: SOURCE.owner }, name: SOURCE.name });
    case "/repos/workbench-fixture/source/pulls":
      return Response.json([]);
    case "/repos/workbench-fixture/source/pulls/7":
      return Response.json({
        number: 7,
        title: "Native relay fixture",
        state: "open",
        body: "Synthetic body",
      });
    default:
      return Response.json({}, { status: 404 });
  }
}

async function fixture(): Promise<Harness> {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-coding-github-"));
  cleanups.push(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const sink = createBufferedServerLogSink();
  const configPath = join(stateDir, "keiko.config.json");
  const fetchImpl = vi.fn<typeof fetch>((input) => Promise.resolve(responseFor(input)));
  const connections = createGitHubConnectionRuntime({
    configPath,
    env: {},
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    activityLog: sink,
    egress: () => undefined,
    fetchImpl,
  });
  const serverPrincipal = (): string => "coding-fixture-operator";
  const ownerDigest = jiraChatActorDigest({ serverPrincipal });
  if (ownerDigest === undefined) throw new Error("Missing fixture principal.");
  const context = {
    ownerDigest,
    correlationId: RUN,
    signal: new AbortController().signal,
    current: (): boolean => true,
  };
  const connection = await connections.custody.save(
    "https://github.com",
    FIXTURE_CREDENTIAL,
    undefined,
    context,
  );
  if (connection.status !== "saved") throw new Error("Missing fixture connection.");
  const { id, generation } = connection.connection;
  const pods = createGitHubPodRuntime({ configPath, connections });
  const created = await pods.create(
    {
      displayName: "Native relay fixture",
      connection: { id, generation },
      repositories: [SOURCE],
      defaultRepositoryId: SOURCE.id,
    },
    context,
  );
  if (created.status !== "saved") throw new Error("Missing fixture Pod.");
  const native = createCodingGitHubPods(sink);
  native.attach({ githubPods: pods, githubConnections: connections, serverPrincipal });
  cleanups.push(() => native.close());
  fetchImpl.mockClear();
  return { pods, native, fetchImpl, view: created.pod, context };
}

interface RpcResult {
  readonly tools?: readonly {
    readonly name: string;
    readonly annotations?: Readonly<Record<string, unknown>>;
  }[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

async function invoke(
  native: CodingJiraConnections,
  correlationId: string,
  method: string,
  params: unknown,
): Promise<RpcResult> {
  const context: ManagedMcpInvocationContext = {
    correlationId,
    invocationId: "native-github-call",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  const request = new Request("https://relay.example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const response = await native.serve(CODING_GITHUB_SERVER_NAME, request, context);
  const text = await response.text();
  const encoded = text.trim().startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
  if (encoded === undefined) throw new Error("Expected an MCP response frame.");
  const { result } = JSON.parse(encoded) as { readonly result?: RpcResult };
  return result ?? { isError: true };
}

describe("bound GitHub Pod in the native Coding MCP relay", () => {
  it("uses the same provider for a run-scoped pull-request read and keeps its token in custody", async () => {
    const f = await fixture();
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Expected a current Coding Pod.");
    const scope = codingRuntimeConnectorScopesForSelection(
      "governed-assist",
      false,
      undefined,
      true,
    );
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => scope,
    });
    expect(relay.generation(codingGitHubServerDefinition(binding), RUN).aborted).toBe(false);
    const list = await invoke(relay, RUN, "tools/list", {});
    expect(list.tools).toHaveLength(15);
    expect(list.tools?.map(({ name }) => name)).toContain("github.pull-request");
    const result = await invoke(relay, RUN, "tools/call", {
      name: "github.pull-request",
      arguments: { number: 7 },
    });
    expect(result.structuredContent).toMatchObject({
      outcome: "succeeded",
      operation: "github.pull-request",
      items: [{ number: 7, title: "Native relay fixture" }],
    });
    expect(JSON.stringify(result)).not.toContain(FIXTURE_CREDENTIAL);
    expect(new Headers(f.fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      `Bearer ${FIXTURE_CREDENTIAL}`,
    );
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses other runs, out-of-scope repositories, write names and revoked Pod generations", async () => {
    const f = await fixture();
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Expected a current Coding Pod.");
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => ["source-control.read"],
    });
    const read = { name: "github.pull-request", arguments: { number: 7 } };
    expect(relay.generation(codingGitHubServerDefinition(binding), "different-run").aborted).toBe(
      true,
    );
    await expect(invoke(relay, "different-run", "tools/call", read)).rejects.toMatchObject({
      reason: "not-admitted",
    });
    await expect(
      invoke(relay, RUN, "tools/call", {
        ...read,
        arguments: { number: 7, repository: "fixture-outside/repository" },
      }),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      invoke(relay, RUN, "tools/call", { ...read, name: "github.submit-review" }),
    ).resolves.toMatchObject({ isError: true });
    f.pods.remove(f.view.id, f.view.revision, f.context);
    await expect(invoke(relay, RUN, "tools/call", read)).rejects.toMatchObject({
      reason: "not-admitted",
    });
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
});
