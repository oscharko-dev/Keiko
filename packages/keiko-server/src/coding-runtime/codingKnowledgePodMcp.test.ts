import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { CodingRuntimeMcpServerNameReservedError } from "./launchFailure.js";
import { deleteCapsule } from "@oscharko-dev/keiko-local-knowledge";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { podFixture, specification, type PodFixture } from "../_requirementSupport.js";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import { invokeRunTool, type RpcResult } from "./test-support/runToolRelay.js";
import {
  CODING_KNOWLEDGE_SERVER_NAME,
  codingKnowledgeServerDefinition,
  createCodingKnowledgePods,
  type CodingKnowledgeRunAuthority,
  withKnowledgeSearchTurns,
} from "./codingKnowledgePodMcp.js";
import type { CodingRuntimeTaskDispatcher } from "./productionCodingRuntimeHost.js";
import { withPodServer } from "./productionOpenCodeBackend.js";
import { CODING_MEMORY_SERVER_NAME } from "./codingMemoryRecallMcp.js";

const RUN = "knowledge-coding-run-proof";
const fixtures: PodFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function unboundPods(): Promise<PodFixture> {
  // The fixture's Chat connects nothing: every read below is scoped by the run's own selection.
  const created = await podFixture(
    [
      { capsuleId: "cap-specs", text: specification(3).text },
      { capsuleId: "cap-other", text: specification(2).text },
    ],
    { bindPods: false, redactor: (value) => value },
  );
  fixtures.push(created);
  return created;
}

function authority(
  overrides: Partial<CodingKnowledgeRunAuthority> = {},
): CodingKnowledgeRunAuthority {
  return { runId: RUN, currentScopes: () => [], ...overrides };
}

function invoke(
  native: CodingJiraConnections,
  method: string,
  params: unknown,
  correlationId = RUN,
): Promise<RpcResult> {
  return invokeRunTool(native, CODING_KNOWLEDGE_SERVER_NAME, method, params, correlationId);
}

async function nativeReadArguments(
  relay: CodingJiraConnections,
  documentName: string,
): Promise<Readonly<Record<string, unknown>>> {
  const inventory = await invoke(relay, "tools/call", {
    name: "knowledge.documents",
    arguments: { view: "inventory" },
  });
  const items = inventory.structuredContent?.items as readonly Record<string, unknown>[];
  const item = items.find((entry) => entry.documentName === documentName);
  if (item === undefined) throw new Error("Expected the inventory to include the selected source.");
  return { view: "read", documentScope: item.documentScope, revisionDigest: item.revisionDigest };
}

describe("Knowledge Pods in a native Coding run", () => {
  it("binds only Pods the store holds, in one canonical order, and refuses an empty selection", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs, other] = f.capsuleIds;
    if (specs === undefined || other === undefined) throw new Error("Expected two capsules.");
    const forward = pods.resolve(RUN, [
      { kind: "capsule", capsuleId: specs },
      { kind: "capsule", capsuleId: other },
    ]);
    const backward = pods.resolve(RUN, [
      { kind: "capsule", capsuleId: other },
      { kind: "capsule", capsuleId: specs },
      { kind: "capsule", capsuleId: other },
    ]);
    expect(forward?.scopes).toHaveLength(2);
    expect(backward).toEqual(forward);
    expect(forward?.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }])?.digest).not.toBe(
      forward?.digest,
    );
    expect(pods.resolve(RUN, [])).toBeUndefined();
    expect(
      pods.resolve(RUN, [
        { kind: "capsule", capsuleId: specs },
        { kind: "capsule", capsuleId: "cap-missing" },
      ]),
    ).toBeUndefined();
    expect(
      pods.resolve(RUN, [{ kind: "capsule-set", capsuleSetId: "set-missing" }]),
    ).toBeUndefined();
  });

  // #4698 review: the common run relay keeps every configured server's prewarm (Knowledge and
  // Memory both wrap the run's connections through it).
  it("keeps the prewarming of every other configured server and warms nothing for its own", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const base = {
      generation: vi.fn(() => new AbortController().signal),
      serve: vi.fn(() => Promise.resolve(new Response("ok"))),
      connect: vi.fn(() => Promise.resolve({})),
    };
    const relay = pods.connections(base, binding, authority());
    await relay.connect?.("wiki", RUN);
    await relay.connect?.(CODING_KNOWLEDGE_SERVER_NAME, RUN);
    expect(base.connect).toHaveBeenCalledExactlyOnceWith("wiki", RUN);
  });

  it("keeps configured catalog checks alongside a run-bound Knowledge catalog", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [capsuleId] = f.capsuleIds;
    if (capsuleId === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const base = {
      generation: (): AbortSignal => new AbortController().signal,
      serve: vi.fn(() => Promise.resolve(new Response("ok"))),
    };
    const controller = new AbortController();
    const relay = pods.connections(base, binding, authority({ signal: controller.signal }));
    const context = {
      correlationId: RUN,
      invocationId: "configured",
      signal: controller.signal,
      beforeEffect: (): boolean => true,
    };
    const check = vi.fn();
    const request = new Request("https://wiki.example.test/mcp");
    try {
      await relay.serve("wiki", request, context, check);
      expect(base.serve).toHaveBeenCalledExactlyOnceWith("wiki", request, context, check);
      await expect(relay.readCatalog("other-run")).rejects.toThrow();
      const offered = await relay.readCatalog(RUN);
      expect(offered.tools.map(({ name }) => name)).toEqual(["knowledge.documents"]);
      controller.abort();
      expect(offered.signal.aborted).toBe(true);
      await expect(relay.readCatalog(RUN)).rejects.toThrow();
    } finally {
      await pods.close();
    }
  });

  it("offers the read-only documents tool and reads exactly the selected Pod", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    expect(codingKnowledgeServerDefinition(binding)).toMatchObject({
      name: CODING_KNOWLEDGE_SERVER_NAME,
      tools: { "knowledge.documents": "read" },
    });
    const relay = pods.connections(undefined, binding, authority());
    try {
      const listed = await invoke(relay, "tools/list", {});
      expect(listed.tools?.map(({ name }) => name)).toEqual(["knowledge.documents"]);
      const tool = listed.tools?.[0];
      const description =
        tool !== undefined && "description" in tool ? tool.description : undefined;
      expect(description).toContain("this Coding run");
      expect(description).not.toMatch(/\bChat\b|knowledge\.(?:requirements|review)/u);
      const inventory = await invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: { view: "inventory" },
      });
      expect(inventory.isError).not.toBe(true);
      // Two Pods exist; the run selected one, and its Chat connects none.
      const items = inventory.structuredContent?.items as readonly Record<string, unknown>[];
      expect(items).toHaveLength(1);
      expect(inventory.structuredContent).toMatchObject({ outcome: "succeeded" });
    } finally {
      await pods.closeRun(RUN);
    }
  });

  it("revalidates only the selected source and keeps its cursor across an unrelated revision", async () => {
    const f = await unboundPods();
    const podScopes = f.capsuleIds.map((capsuleId) => ({ kind: "capsule" as const, capsuleId }));
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const binding = pods.resolve(RUN, podScopes);
    if (binding === undefined) throw new Error("Expected two bound Pods.");
    const relay = pods.connections(undefined, binding, authority());
    const source = `${"x".repeat(5000)}end of the selected source`;
    f.withStore((store) =>
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ? WHERE document_id = ?")
        .run(store._internal.contentCipher.sealText(source), "doc-cap-specs"),
    );
    const args = await nativeReadArguments(relay, "cap-specs.md");
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const first = await invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: args,
      });
      expect(first.structuredContent?.outcome).toBe("succeeded");
      const cursor = first.structuredContent?.nextCursor;
      if (typeof cursor !== "string") throw new Error("Expected an exact document continuation.");
      const counts = prepare.mock.calls.filter(([sql]) =>
        sql.includes("COUNT(*) AS total FROM documents"),
      );
      expect.soft(counts).toHaveLength(podScopes.length);
      f.withStore((store) =>
        store._internal.db
          .prepare("UPDATE documents SET content_hash = ? WHERE id = ?")
          .run("a".repeat(64), "doc-cap-other"),
      );
      const last = await invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: { ...args, cursor },
      });
      expect(last.structuredContent).toMatchObject({
        outcome: "succeeded",
        items: [{ text: source.slice(5000) }],
      });
    } finally {
      prepare.mockRestore();
      await pods.closeRun(RUN);
    }
  });

  it("reads nothing of a Pod deleted after the run was bound, and nothing else instead", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const relay = pods.connections(undefined, binding, authority());
    try {
      f.withStore((store) => {
        deleteCapsule(store, specs);
      });
      const inventory = await invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: { view: "inventory" },
      });
      // The other Pod still exists; the run never falls through to it or to the Chat's Pods.
      expect(inventory.structuredContent?.items ?? []).toEqual([]);
      expect(JSON.stringify(inventory.structuredContent)).not.toContain("cap-other");
    } finally {
      await pods.closeRun(RUN);
    }
  });

  it("serves nothing to another run, after the run's authority ends or once closed", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const server = codingKnowledgeServerDefinition(binding);
    const other = pods.connections(undefined, binding, authority());
    await expect(invoke(other, "tools/list", {}, "another-run")).rejects.toThrow();
    expect(other.generation(server, "another-run").aborted).toBe(true);
    const revoked = pods.connections(
      undefined,
      binding,
      authority({ currentScopes: () => undefined }),
    );
    expect(revoked.generation(server, RUN).aborted).toBe(true);
    await expect(invoke(revoked, "tools/list", {})).rejects.toThrow();
    const ended = new AbortController();
    ended.abort();
    const aborted = pods.connections(undefined, binding, authority({ signal: ended.signal }));
    await expect(invoke(aborted, "tools/list", {})).rejects.toThrow();
    const live = pods.connections(undefined, binding, authority());
    expect(live.generation(server, RUN).aborted).toBe(false);
    await pods.close();
    expect(live.generation(server, RUN).aborted).toBe(true);
    expect(pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }])).toBeUndefined();
  });

  // #4799's budget is for one Chat answer. A run lives for hours and takes follow-up messages.
  it("keeps a run able to search its Pods, up to a runaway loop, until the next message", async () => {
    const f = await unboundPods();
    const sink = createBufferedServerLogSink();
    const pods = createCodingKnowledgePods(sink);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const relay = pods.connections(undefined, binding, authority());
    const search = async (query: string): Promise<Record<string, unknown>> => {
      const result = await invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: { view: "retrieve", query },
      });
      return result.structuredContent ?? {};
    };
    try {
      const first = await search("Schadenmeldungen");
      expect(first).toMatchObject({ remainingSearches: 24 });
      // Far more than a Chat answer's two searches without a new passage.
      for (let index = 0; index < 23; index += 1) {
        expect((await search("qqqq")).outcome).toBe("succeeded");
      }
      // Twenty-fifth search of the message: the new passages of the first one did not spend it.
      expect(await search("qqqq")).toMatchObject({ outcome: "succeeded", remainingSearches: 0 });
      expect((await search("wwww")).reason).toBe("retrieval-budget-spent");

      pods.newSearchTurn(RUN);
      expect(await search("wwww")).toMatchObject({ outcome: "succeeded" });
      const turns = sink.events.filter(({ extra }) => extra?.action === "search-turn");
      expect(turns).toMatchObject([{ correlationId: RUN, extra: { outcome: "completed" } }]);
    } finally {
      await pods.closeRun(RUN);
    }
  });

  it("returns as many passages as the run's model window holds (#4885)", async () => {
    const f = await podFixture([{ capsuleId: "cap-long", text: specification(40).text }], {
      bindPods: false,
      redactor: (value) => value,
    });
    fixtures.push(f);
    const pods = createCodingKnowledgePods(createBufferedServerLogSink());
    pods.attach(f.deps);
    const [long] = f.capsuleIds;
    if (long === undefined) throw new Error("Expected a capsule.");
    const passages = async (runId: string, modelWindowTokens: number): Promise<number> => {
      const binding = pods.resolve(runId, [{ kind: "capsule", capsuleId: long }]);
      if (binding === undefined) throw new Error("Expected a binding.");
      const relay = pods.connections(undefined, binding, authority({ runId }), modelWindowTokens);
      const result = await invoke(
        relay,
        "tools/call",
        { name: "knowledge.documents", arguments: { view: "retrieve", query: "Minuten" } },
        runId,
      );
      await pods.closeRun(runId);
      return (result.structuredContent?.items as readonly unknown[]).length;
    };

    const small = await passages("run-small", 4_000);
    const large = await passages("run-large", 128_000);

    expect(small).toBe(8);
    expect(large).toBeGreaterThan(small);
  });

  it("keeps shortening instructions in the native tool description rather than the result", async () => {
    const text = "Betriebsanweisung. " + "Schadenmeldungen werden täglich erfasst. ".repeat(45);
    const f = await podFixture([{ capsuleId: "cap-native-shortened", text, maxChunkTokens: 512 }], {
      bindPods: false,
      redactor: (value) => value,
    });
    fixtures.push(f);
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [capsuleId] = f.capsuleIds;
    if (capsuleId === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const relay = pods.connections(undefined, binding, authority(), 1_200);
    try {
      const result = await invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: { view: "retrieve", query: "Schadenmeldungen Betriebsanweisung" },
      });
      expect(result.structuredContent).toMatchObject({
        outcome: "succeeded",
        items: [{ shortened: true }],
      });
      expect(result.structuredContent).toHaveProperty("items.0.documentScope", expect.any(String));
      expect(result.structuredContent).not.toHaveProperty("nextStep");
      expect(result).toMatchObject({
        content: [{ type: "text", text: JSON.stringify(result.structuredContent) }],
      });
      expect(JSON.stringify((await invoke(relay, "tools/list", {})).tools)).toContain(
        "Read the corresponding document",
      );
    } finally {
      await pods.closeRun(RUN);
    }
  });

  it("opens a new search turn for every message the run is handed", async () => {
    const newSearchTurn = vi.fn();
    const dispatcher = {
      dispatch: vi.fn(() => Promise.resolve({ ok: true })),
      replace: vi.fn(() => Promise.resolve({ ok: true })),
      deliver: vi.fn(() => Promise.resolve({ ok: true })),
      abort: vi.fn(() => Promise.resolve(true)),
    } as unknown as CodingRuntimeTaskDispatcher;
    const wrapped = withKnowledgeSearchTurns(dispatcher, {
      ...createCodingKnowledgePods(undefined),
      newSearchTurn,
    });
    const request = { runId: RUN } as Parameters<CodingRuntimeTaskDispatcher["dispatch"]>[0];
    await wrapped.dispatch(request);
    await wrapped.replace?.(request);
    await wrapped.deliver?.(request);
    await wrapped.abort(request);

    expect(newSearchTurn.mock.calls).toEqual([[RUN], [RUN], [RUN]]);
    expect(dispatcher.dispatch).toHaveBeenCalledExactlyOnceWith(request);
    expect(dispatcher.deliver).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("passes every other managed server to the relay it wraps", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const signal = new AbortController().signal;
    const served = new Response("{}");
    const base: CodingJiraConnections = {
      generation: () => signal,
      serve: () => Promise.resolve(served),
    };
    const relay = pods.connections(base, binding, authority());
    const jira = { ...codingKnowledgeServerDefinition(binding), name: "jira" };
    expect(relay.generation(jira, RUN)).toBe(signal);
    await expect(
      relay.serve("jira", new Request("https://relay.example.test/mcp"), {
        correlationId: RUN,
        invocationId: "jira",
        signal,
        beforeEffect: () => true,
      }),
    ).resolves.toBe(served);
  });

  it("records the binding body-free: count on bind, closed reason on refusal, unbind once", async () => {
    const f = await unboundPods();
    const sink = createBufferedServerLogSink();
    const pods = createCodingKnowledgePods(sink);
    pods.attach(f.deps);
    pods.recordBind(RUN, "completed", 2);
    pods.recordBind(RUN, "completed", 2);
    pods.recordBind("refused-run", "pod-unavailable");
    await pods.closeRun(RUN);
    await pods.closeRun(RUN);
    const lines = sink.events
      .filter((event) => event.op === "coding-runtime.knowledge-pod")
      .map((event) =>
        expectActivityLogProof(
          "coding-runtime.knowledge-pod.body-free",
          formatActivityLogProofLine(event),
        ),
      );
    expect(lines).toMatchObject([
      { correlationId: RUN, action: "bind", outcome: "completed", count: 2 },
      {
        correlationId: "refused-run",
        action: "bind",
        outcome: "refused",
        reason: "pod-unavailable",
      },
      { correlationId: RUN, action: "unbind", outcome: "completed" },
    ]);
    const capsule = f.capsuleIds[0] ?? "cap-specs";
    expect(JSON.stringify(sink.events)).not.toContain(capsule);
  });
});

describe("a bound run's MCP servers", () => {
  it("adds the Knowledge server, refuses a configured one of that name and grants its reads", () => {
    const binding = {
      scopes: [{ kind: "capsule" as const, capsuleId: "cap" }],
      digest: "d".repeat(64),
    };
    const pod = codingKnowledgeServerDefinition(binding);
    const configured = {
      ...pod,
      name: "docs",
      transport: { kind: "remote" as const, url: "https://docs.example.test/mcp" },
    };
    const composed = withPodServer(
      { mcpServers: () => [configured], mcpGrantedServers: new Set(["jira"]) },
      pod,
      "run",
    );
    expect(composed.mcpServers?.("run")).toEqual([configured, pod]);
    expect([...(composed.mcpGrantedServers ?? [])]).toEqual(["jira", CODING_KNOWLEDGE_SERVER_NAME]);
    expect(withPodServer({}, pod, "run").mcpServers?.("run")).toEqual([pod]);
    // A configured server under the managed name is the person's: refused, never hidden.
    const same = { ...configured, name: CODING_KNOWLEDGE_SERVER_NAME };
    expect(() => withPodServer({ mcpServers: () => [configured, same] }, pod, "run")).toThrow(
      CodingRuntimeMcpServerNameReservedError,
    );
    // Should the run's registry read ever differ later, the composed list fails closed.
    let reads = 0;
    const drifting = withPodServer(
      { mcpServers: () => (reads++ === 0 ? [configured] : [configured, same]) },
      pod,
      "run",
    );
    expect(() => drifting.mcpServers?.("run")).toThrow(CodingRuntimeMcpServerNameReservedError);
  });

  // A person's own server under a common name ("knowledge", "memory") is theirs: the managed Pod
  // servers carry Keiko's own prefix, so a bound run never replaces it.
  it("keeps a person's own knowledge and memory servers beside the managed ones", () => {
    const binding = {
      scopes: [{ kind: "capsule" as const, capsuleId: "cap" }],
      digest: "d".repeat(64),
    };
    const pod = codingKnowledgeServerDefinition(binding);
    const own = (name: string): typeof pod => ({
      ...pod,
      name,
      transport: { kind: "remote" as const, url: `https://${name}.example.test/mcp` },
    });
    const composed = withPodServer(
      { mcpServers: () => [own("knowledge"), own("memory")], mcpGrantedServers: new Set() },
      pod,
      "run",
    );
    expect(composed.mcpServers?.("run").map(({ name }) => name)).toEqual([
      "knowledge",
      "memory",
      CODING_KNOWLEDGE_SERVER_NAME,
    ]);
    expect(CODING_KNOWLEDGE_SERVER_NAME).toMatch(/^keiko-/u);
    expect(CODING_MEMORY_SERVER_NAME).toMatch(/^keiko-/u);
  });
});
