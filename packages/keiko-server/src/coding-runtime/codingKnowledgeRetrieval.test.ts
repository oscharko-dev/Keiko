import { expect, it, vi } from "vitest";
import * as knowledge from "@oscharko-dev/keiko-local-knowledge";
import { podFixture, type PodFixture } from "../_requirementSupport.js";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import { invokeRunTool, type RpcResult } from "./test-support/runToolRelay.js";
import {
  CODING_KNOWLEDGE_SERVER_NAME,
  createCodingKnowledgePods,
} from "./codingKnowledgePodMcp.js";

const RUN = "knowledge-coding-run-proof";

function bindSelection(
  f: PodFixture,
  pods: ReturnType<typeof createCodingKnowledgePods>,
): CodingJiraConnections {
  const [selected, whole] = f.capsuleIds;
  if (selected === undefined || whole === undefined) throw new Error("Missing test Pods.");
  const setId = "set-bound" as Parameters<typeof knowledge.createCapsuleSet>[1]["id"];
  f.withStore((store) =>
    knowledge.createCapsuleSet(store, {
      id: setId,
      displayName: "Selected",
      tags: [],
      capsuleIds: [selected],
    }),
  );
  pods.attach(f.deps);
  const binding = pods.resolve(RUN, [
    { kind: "capsule-set", capsuleSetId: setId },
    { kind: "capsule", capsuleId: whole },
  ]);
  if (binding === undefined) throw new Error("Expected a mixed Pod binding.");
  return pods.connections(undefined, binding, { runId: RUN, currentScopes: () => [] });
}

async function retrieve(relay: CodingJiraConnections): Promise<RpcResult> {
  return invokeRunTool(
    relay,
    CODING_KNOWLEDGE_SERVER_NAME,
    "tools/call",
    {
      name: "knowledge.documents",
      arguments: { view: "retrieve", query: "Orchid release" },
    },
    RUN,
  );
}

it("filters a Pod Set alongside a whole Pod and redacts both names and passages across run searches", async () => {
  const f = await podFixture(
    [
      {
        capsuleId: "cap-selected",
        name: "internal-set.md",
        text: "Orchid release internal amber.",
      },
      {
        capsuleId: "cap-whole",
        name: "internal-whole.md",
        text: "Orchid release internal cobalt.",
      },
      { capsuleId: "cap-foreign", name: "excluded.md", text: "Orchid release excluded." },
    ],
    {
      bindPods: false,
      redactor: (value) =>
        typeof value === "string" ? value.replaceAll("internal", "masked") : value,
    },
  );
  const pods = createCodingKnowledgePods(undefined);
  const search = vi.spyOn(knowledge, "searchVectorsForScope");
  try {
    const relay = bindSelection(f, pods);
    const response = await retrieve(relay);
    const first = response.structuredContent;
    expect(search.mock.calls.map(([, , scope]) => scope)).toEqual(
      expect.arrayContaining([
        { capsuleIds: ["cap-selected"], sourceFilter: ["src-cap-selected"] },
        { capsuleIds: ["cap-whole"] },
      ]),
    );
    expect(first).toMatchObject({ outcome: "succeeded", newPassageCount: 2 });
    expect(first?.items).toHaveLength(2);
    expect(first?.items).toContainEqual(
      expect.objectContaining({
        documentName: "masked-set.md",
        text: "Orchid release masked amber.",
      }),
    );
    expect(first?.items).toContainEqual(
      expect.objectContaining({
        documentName: "masked-whole.md",
        text: "Orchid release masked cobalt.",
      }),
    );
    expect(JSON.stringify(response)).not.toContain("internal");
    expect(JSON.stringify(response)).not.toContain("excluded");
    expect((await retrieve(relay)).structuredContent).toMatchObject({
      newPassageCount: 0,
      remainingSearches: 23,
    });
    pods.newSearchTurn(RUN);
    expect((await retrieve(relay)).structuredContent).toMatchObject({
      newPassageCount: 2,
      remainingSearches: 24,
    });
  } finally {
    search.mockRestore();
    await pods.closeRun(RUN);
    f.cleanup();
  }
});
