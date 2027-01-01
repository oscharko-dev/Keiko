import { describe, expect, it, vi } from "vitest";
import * as relayProtocol from "@oscharko-dev/keiko-mcp";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  CODING_GITHUB_POD_FIXTURE_CREDENTIAL,
  createCodingGitHubPodFixture,
} from "../../../../tests/support/coding-github-pod-fixture.js";
import { bindGitHubNativeCall, GITHUB_NATIVE_CALL_FIELD } from "./codingGitHubNativeCall.js";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import { CODING_GITHUB_SERVER_NAME, codingGitHubServerDefinition } from "./codingGitHubPodMcp.js";
import { codingRuntimeConnectorScopesForSelection } from "./runtimeAuthorityService.js";
import { createInMemoryUiStore } from "../store/index.js";

const RUN = "github-coding-run-proof";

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

function deferred(): { readonly ready: Promise<void>; readonly release: () => void } {
  let release: () => void = () => {
    throw new Error("Deferred relay close has not been initialized.");
  };
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

it("extracts private call identity only from a GitHub write in the matching native MCP session", async () => {
  const identity = { sessionId: "ses_one", messageId: "msg_one", callId: "call_one" };
  const args = { draftId: "draft", digest: "b".repeat(64), event: "COMMENT" };
  const writeFrame = (sessionId: string): Request =>
    new Request("https://relay.example.test/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "github.submit-review",
          _meta: { "ai.opencode/sessionID": sessionId },
          arguments: { ...args, [GITHUB_NATIVE_CALL_FIELD]: identity },
        },
      }),
    });
  const bound = await bindGitHubNativeCall(writeFrame(identity.sessionId));
  expect(bound.identity).toEqual(identity);
  const payload: unknown = await bound.request.json();
  expect(payload).toMatchObject({ params: { arguments: args } });
  expect(JSON.stringify(payload)).not.toContain(GITHUB_NATIVE_CALL_FIELD);
  const wrongSession = writeFrame("ses_two");
  await expect(bindGitHubNativeCall(wrongSession)).resolves.toEqual({ request: wrongSession });
});

describe("bound GitHub Pod in the native Coding MCP relay", () => {
  // #4698 review: wrapping the run's connections keeps every configured server's prewarm.
  it("keeps the prewarming of every other configured server and warms nothing for its own", async ({
    onTestFinished,
  }) => {
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Missing GitHub Pod binding");
    const base = {
      generation: vi.fn(() => new AbortController().signal),
      serve: vi.fn(() => Promise.resolve(new Response("ok"))),
      connect: vi.fn(() => Promise.resolve({})),
    };
    const relay = f.native.connections(base, binding, {
      runId: RUN,
      currentScopes: () => ["source-control.read"],
    });
    await relay.connect?.("wiki", RUN);
    await relay.connect?.(CODING_GITHUB_SERVER_NAME, RUN);
    expect(base.connect).toHaveBeenCalledExactlyOnceWith("wiki", RUN);
    // The run's catalogue pin reaches the connection that serves the configured server.
    const request = new Request("https://relay.example.test/mcp");
    const context = {} as ManagedMcpInvocationContext;
    const checkCatalog = vi.fn();
    await relay.serve("wiki", request, context, checkCatalog);
    expect(base.serve).toHaveBeenCalledExactlyOnceWith("wiki", request, context, checkCatalog);
  });

  it("keeps malformed JSON with the SDK and records the relay refusal without its body", async ({
    onTestFinished,
  }) => {
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Missing GitHub Pod binding");
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => ["source-control.read", "source-control.write"],
    });
    const body = "{ malformed synthetic request";
    const response = await relay.serve(
      CODING_GITHUB_SERVER_NAME,
      new Request("https://relay.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body,
      }),
      {
        correlationId: RUN,
        invocationId: "parse-fault",
        signal: new AbortController().signal,
        beforeEffect: () => true,
      },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Parse error");
    expect(f.activity.events.find(({ op }) => op === "coding-runtime.mcp-relay")).toMatchObject({
      correlationId: RUN,
      extra: { action: "request", outcome: "refused", reason: "invalid-json", method: "POST" },
    });
    expect(JSON.stringify(f.activity.events)).not.toContain(body);
  });

  it("offers the review reads, the review audit among them, on a relay with reviews", async ({
    onTestFinished,
  }) => {
    const store = createInMemoryUiStore();
    onTestFinished(() => {
      store.close();
    });
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished, store);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Missing GitHub Pod binding");
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => ["source-control.read"],
    });
    const list = await invoke(relay, RUN, "tools/list", {});
    expect(list.tools?.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "github.review-templates",
        "github.review-summary",
        "github.review-audit",
      ]),
    );
    const audit = await invoke(relay, RUN, "tools/call", {
      name: "github.review-audit",
      arguments: {},
    });
    expect(audit.structuredContent).toMatchObject({ operation: "github.review-audit" });
  });

  // #4614: a merge is the person's own approval-gated request through the Merge Gateway, never a
  // tool a Coding model can see or call, whatever scopes the run holds.
  for (const [label, scopes] of [
    ["read", ["source-control.read"]],
    ["writable", ["source-control.read", "source-control.write"]],
  ] as const) {
    it(`never offers or runs a merge on the ${label} relay`, async ({ onTestFinished }) => {
      const store = createInMemoryUiStore();
      onTestFinished(() => {
        store.close();
      });
      const f = await createCodingGitHubPodFixture(RUN, onTestFinished, store);
      const binding = f.native.resolve(f.view.id);
      if (binding === undefined) throw new Error("Missing GitHub Pod binding");
      const relay = f.native.connections(undefined, binding, {
        runId: RUN,
        currentScopes: () => [...scopes],
      });
      const list = await invoke(relay, RUN, "tools/list", {});
      const names = list.tools?.map(({ name }) => name) ?? [];
      expect(names).toContain("github.pull-request");
      expect(names.filter((name) => /merge/iu.test(name))).toEqual([]);
      const callsBefore = f.fetchImpl.mock.calls.length;
      await expect(
        invoke(relay, RUN, "tools/call", {
          name: "github.merge-pull-request",
          arguments: { number: 7, head: "a".repeat(40), strategy: "squash" },
        }),
      ).resolves.toMatchObject({ isError: true });
      expect(f.fetchImpl.mock.calls).toHaveLength(callsBefore);
    });
  }

  it("refuses a correctly shaped submit on the writable relay without a grant", async ({
    onTestFinished,
  }) => {
    const store = createInMemoryUiStore();
    onTestFinished(() => {
      store.close();
    });
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished, store);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Missing GitHub Pod binding");
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => ["source-control.read", "source-control.write"],
    });
    const list = await invoke(relay, RUN, "tools/list", {});
    expect(list.tools?.map(({ name }) => name)).toContain("github.submit-review");
    f.fetchImpl.mockImplementation((input) => {
      const url = input instanceof Request ? input.url : String(input);
      return Promise.resolve(
        url.endsWith("/pulls/7")
          ? Response.json({
              number: 7,
              state: "open",
              head: { sha: "a".repeat(40) },
              base: { sha: "b".repeat(40), ref: "main" },
              user: { id: 20 },
              changed_files: 0,
              additions: 0,
              deletions: 0,
            })
          : Response.json({}, { status: 404 }),
      );
    });
    const staged = await invoke(relay, RUN, "tools/call", {
      name: "github.stage-review",
      arguments: { number: 7, summary: "A synthetic staged review" },
    });
    expect(staged.structuredContent).toMatchObject({ outcome: "staged" });
    const { draftId, digest } = staged.structuredContent ?? {};
    if (typeof draftId !== "string" || typeof digest !== "string") throw new Error("Missing draft");
    f.fetchImpl.mockClear();
    f.activity.clear();
    await expect(
      invoke(relay, RUN, "tools/call", {
        name: "github.submit-review",
        arguments: { draftId, digest, event: "COMMENT" },
      }),
    ).resolves.toMatchObject({
      isError: true,
      content: [{ type: "text", text: "The tool call failed. Nothing was changed." }],
    });
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.activity.events.find(({ op }) => op === "github.review.workflow")).toMatchObject({
      extra: { phase: "confirm", outcome: "refused", reason: "confirmation-required" },
    });
  });

  it("records that a restaged review replaced the earlier draft of the same pull request", async ({
    onTestFinished,
  }) => {
    const store = createInMemoryUiStore();
    onTestFinished(() => {
      store.close();
    });
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished, store);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Missing GitHub Pod binding");
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => ["source-control.read", "source-control.write"],
    });
    f.fetchImpl.mockImplementation((input) => {
      const url = input instanceof Request ? input.url : String(input);
      return Promise.resolve(
        url.endsWith("/pulls/7")
          ? Response.json({
              number: 7,
              state: "open",
              head: { sha: "a".repeat(40) },
              base: { sha: "b".repeat(40), ref: "main" },
              user: { id: 20 },
              changed_files: 0,
              additions: 0,
              deletions: 0,
            })
          : Response.json({}, { status: 404 }),
      );
    });
    f.activity.clear();
    for (const summary of ["A first staged review", "A second staged review"])
      await invoke(relay, RUN, "tools/call", {
        name: "github.stage-review",
        arguments: { number: 7, summary },
      });
    const stages = f.activity.events.filter(
      ({ op, extra }) => op === "github.review.workflow" && extra?.phase === "stage",
    );
    expect(stages).toHaveLength(2);
    expect(stages[0]?.extra).not.toHaveProperty("replaced");
    expect(stages[1]).toMatchObject({
      correlationId: RUN,
      extra: { phase: "stage", outcome: "completed", count: 1, replaced: 1 },
    });
    expect(JSON.stringify(f.activity.events)).not.toContain("staged review");
  });

  it.for([
    ["empty-summary", "   "],
    ["escaped-line-breaks", "Private line one\\nPrivate line two\\nPrivate line three"],
  ])(
    "records a body-free %s refusal when a stage request is refused",
    async ([reason, summary], { onTestFinished }) => {
      const store = createInMemoryUiStore();
      onTestFinished(() => {
        store.close();
      });
      const f = await createCodingGitHubPodFixture(RUN, onTestFinished, store);
      const binding = f.native.resolve(f.view.id);
      if (binding === undefined) throw new Error("Missing GitHub Pod binding");
      const relay = f.native.connections(undefined, binding, {
        runId: RUN,
        currentScopes: () => ["source-control.read", "source-control.write"],
      });
      f.fetchImpl.mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        return Promise.resolve(
          url.endsWith("/pulls/7")
            ? Response.json({
                number: 7,
                state: "open",
                head: { sha: "a".repeat(40) },
                base: { sha: "b".repeat(40), ref: "main" },
                user: { id: 20 },
                changed_files: 0,
                additions: 0,
                deletions: 0,
              })
            : Response.json({}, { status: 404 }),
        );
      });
      f.activity.clear();
      const staged = await invoke(relay, RUN, "tools/call", {
        name: "github.stage-review",
        arguments: { number: 7, summary },
      });
      expect(staged.isError).toBe(true);
      const workflow = f.activity.events.filter(({ op }) => op === "github.review.workflow");
      expect(workflow).toHaveLength(1);
      expect(workflow[0]).toMatchObject({
        correlationId: RUN,
        level: "warn",
        extra: { phase: "stage", outcome: "refused", reason, count: 0 },
      });
      expect(JSON.stringify(f.activity.events)).not.toContain("Private line");
    },
  );

  it("uses the same provider for a run-scoped pull-request read and keeps its token in custody", async ({
    onTestFinished,
  }) => {
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Expected a current Coding Pod.");
    const scope = codingRuntimeConnectorScopesForSelection("governed-assist", false, undefined);
    const relay = f.native.connections(undefined, binding, {
      runId: RUN,
      currentScopes: () => scope,
    });
    expect(relay.generation(codingGitHubServerDefinition(binding), RUN).aborted).toBe(false);
    const list = await invoke(relay, RUN, "tools/list", {});
    expect(list.tools).toHaveLength(28);
    expect(list.tools?.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "github.pull-request",
        "github.releases",
        "github.release",
        "github.check-failures",
        // Release 3 story completion: the template a pull request follows and the release reads.
        "github.pull-request-template",
        "github.release-by-tag",
        "github.release-assets",
        "github.release-notes",
      ]),
    );
    const result = await invoke(relay, RUN, "tools/call", {
      name: "github.pull-request",
      arguments: { number: 7 },
    });
    expect(result.structuredContent).toMatchObject({
      outcome: "succeeded",
      operation: "github.pull-request",
      items: [{ number: 7, title: "Native relay fixture" }],
    });
    expect(JSON.stringify(result)).not.toContain(CODING_GITHUB_POD_FIXTURE_CREDENTIAL);
    expect(new Headers(f.fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      `Bearer ${CODING_GITHUB_POD_FIXTURE_CREDENTIAL}`,
    );
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    // The relay reads the bound repository by its immutable ID, never by a slug that can move.
    const [wire] = f.fetchImpl.mock.calls[0] ?? [];
    if (wire === undefined) throw new Error("Missing relay read request");
    const url = wire instanceof URL ? wire : new URL(typeof wire === "string" ? wire : wire.url);
    expect(url.pathname).toMatch(/^\/repositories\/\d+\/pulls\/7$/u);
  });

  it("holds a closing run in capacity and joins concurrent closes", async ({ onTestFinished }) => {
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished);
    const binding = f.native.resolve(f.view.id);
    if (binding === undefined) throw new Error("Expected a current Coding Pod.");
    const server = codingGitHubServerDefinition(binding);
    const closing = deferred();
    const finish = deferred();
    const create = relayProtocol.createMcpRelayEndpoint;
    const closeEndpoint = vi.fn(async (endpoint: ReturnType<typeof create>): Promise<void> => {
      closing.release();
      await finish.ready;
      await endpoint.close();
    });
    const spy = vi
      .spyOn(relayProtocol, "createMcpRelayEndpoint")
      .mockImplementationOnce((...args) => {
        const endpoint = create(...args);
        return { ...endpoint, close: (): Promise<void> => closeEndpoint(endpoint) };
      });
    const startRun = (runId: string): AbortSignal =>
      f.native
        .connections(undefined, binding, { runId, currentScopes: () => ["source-control.read"] })
        .generation(server, runId);
    let close: Promise<void> | undefined;
    let duplicate: Promise<void> | undefined;
    try {
      const generation = startRun(RUN);
      for (let index = 1; index < 32; index += 1) {
        expect(startRun(`${RUN}-${String(index)}`).aborted).toBe(false);
      }
      close = f.native.closeRun(RUN);
      await closing.ready;
      expect(generation.aborted).toBe(true);
      const duplicateSettled = vi.fn<() => void>();
      duplicate = f.native.closeRun(RUN).then(duplicateSettled);
      await Promise.resolve();
      expect(() => startRun(`${RUN}-next`)).toThrow();
      expect(duplicateSettled).not.toHaveBeenCalled();
      finish.release();
      await Promise.all([close, duplicate]);
      expect(duplicateSettled).toHaveBeenCalledOnce();
      expect(closeEndpoint).toHaveBeenCalledOnce();
      expect(startRun(`${RUN}-next`).aborted).toBe(false);
    } finally {
      finish.release();
      await Promise.all([close, duplicate]);
      spy.mockRestore();
    }
  });

  it("refuses other runs, out-of-scope repositories, write names and revoked Pod generations", async ({
    onTestFinished,
  }) => {
    const f = await createCodingGitHubPodFixture(RUN, onTestFinished);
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
    const detachChats = vi.fn<() => void>();
    f.pods.remove(f.view.id, f.view.revision, f.context, {
      detach: detachChats,
      connectionRetired: () => undefined,
      finished: () => undefined,
      failed: () => undefined,
    });
    expect(detachChats).toHaveBeenCalledOnce();
    await expect(invoke(relay, RUN, "tools/call", read)).rejects.toMatchObject({
      reason: "not-admitted",
    });
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
});
