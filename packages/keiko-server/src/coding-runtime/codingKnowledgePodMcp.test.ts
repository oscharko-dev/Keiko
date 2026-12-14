import { afterEach, describe, expect, it, vi } from "vitest";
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
} from "./codingKnowledgePodMcp.js";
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

  // #4698 review: a managed tool of a paused run waits at the run's pause gate like a governed
  // tool; every other message (handshake, listing, cancellation) passes at once.
  it("holds a tool call of a paused run until Resume and lets listings through", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    let resume: (outcome: "resumed" | "ended") => void = () => undefined;
    const heldWhilePaused = vi.fn(
      () =>
        new Promise<"resumed" | "ended">((resolve) => {
          resume = resolve;
        }),
    );
    const relay = pods.connections(undefined, binding, authority({ heldWhilePaused }));
    try {
      const listed = await invoke(relay, "tools/list", {});
      expect(listed.tools?.map(({ name }) => name)).toEqual(["knowledge.documents"]);
      expect(heldWhilePaused).not.toHaveBeenCalled();
      let settled = false;
      const call = invoke(relay, "tools/call", {
        name: "knowledge.documents",
        arguments: { view: "inventory" },
      }).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => {
        expect(heldWhilePaused).toHaveBeenCalledOnce();
      });
      expect(settled).toBe(false);
      resume("resumed");
      await expect(call).resolves.toMatchObject({
        structuredContent: { outcome: "succeeded" },
      });
    } finally {
      await pods.closeRun(RUN);
    }
  });

  it("refuses a tool call the paused run has no room left to hold", async () => {
    const f = await unboundPods();
    const pods = createCodingKnowledgePods(undefined);
    pods.attach(f.deps);
    const [specs] = f.capsuleIds;
    if (specs === undefined) throw new Error("Expected a capsule.");
    const binding = pods.resolve(RUN, [{ kind: "capsule", capsuleId: specs }]);
    if (binding === undefined) throw new Error("Expected a binding.");
    const relay = pods.connections(
      undefined,
      binding,
      authority({ heldWhilePaused: () => Promise.resolve("full") }),
    );
    try {
      await expect(
        invoke(relay, "tools/call", {
          name: "knowledge.documents",
          arguments: { view: "inventory" },
        }),
      ).rejects.toThrow();
    } finally {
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
