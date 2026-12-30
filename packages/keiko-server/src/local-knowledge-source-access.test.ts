import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  KnowledgePodSummary,
  KnowledgeSourceId,
  KnowledgeSourceScope,
} from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  addSourceToCapsule,
  buildKnowledgePodSetSummary,
  createCapsule,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  updateCapsuleState,
} from "@oscharko-dev/keiko-local-knowledge";

import { announceKeikoDataFolders } from "./keiko-data-folders.js";
import {
  refusesPodSource,
  sourceScopeDenial,
  withRefusedPods,
} from "./local-knowledge-source-access.js";

let base: string;
let own: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "keiko-source-access-"));
  own = join(base, "keiko-state");
  mkdirSync(join(own, "inner"), { recursive: true });
  mkdirSync(join(base, "documents"));
  writeFileSync(join(own, "notes.md"), "n", "utf8");
  writeFileSync(join(base, "plain.md"), "p", "utf8");
  announceKeikoDataFolders([own]);
});

afterEach(() => {
  announceKeikoDataFolders([]);
  rmSync(base, { recursive: true, force: true });
});

describe("sourceScopeDenial", () => {
  const folder = (rootPath: string): KnowledgeSourceScope => ({
    kind: "folder",
    rootPath,
    recursive: true,
  });

  it("refuses Keiko's own folder, a folder inside it and one that holds it (#4847)", () => {
    for (const root of [own, join(own, "inner"), base]) {
      expect(sourceScopeDenial(folder(root))).toBe("keiko-data-folder");
    }
    expect(sourceScopeDenial({ kind: "repository", repositoryRoot: own })).toBe(
      "keiko-data-folder",
    );
  });

  it("refuses a picked file inside Keiko's folder, never a file that only lies beside it", () => {
    const files = (rootPath: string, name: string): KnowledgeSourceScope => ({
      kind: "files",
      rootPath,
      files: [name],
    });
    expect(sourceScopeDenial(files(own, "notes.md"))).toBe("keiko-data-folder");
    expect(sourceScopeDenial(files(base, "plain.md"))).toBeUndefined();
  });

  it("lets the root answer for the pages of a connector pod, which are not on disk", () => {
    const pages: KnowledgeSourceScope = {
      kind: "files",
      rootPath: "/keiko-connector-pod/cap-1",
      files: Array.from({ length: 20_000 }, (_, index) => `page-${String(index)}.md`),
    };
    expect(sourceScopeDenial(pages)).toBeUndefined();
  });

  it("reads an ordinary folder and refuses a denied one", () => {
    expect(sourceScopeDenial(folder(join(base, "documents")))).toBeUndefined();
    expect(sourceScopeDenial(folder(join(base, ".ssh")))).toBe("deny-list");
  });
});

describe("withRefusedPods", () => {
  // A pod being processed again answers from its last index; a refused one must not be offered on it.
  it("withdraws the offer of a refused pod that answers while it is processed", () => {
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: base }),
    });
    const id = "cap-1" as KnowledgeCapsuleId;
    createCapsule(store, {
      id,
      displayName: "Pod",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        provider: "openai",
        modelId: "text-embedding-3-small",
        vectorDimensions: 1536,
        vectorMetric: "cosine",
      },
      lifecycleState: "indexing",
      storageReference: "capsules/cap-1",
    });
    addSourceToCapsule(store, id, {
      id: "src-1" as KnowledgeSourceId,
      displayName: "Source",
      tags: [],
      scope: { kind: "folder", rootPath: own, recursive: true },
    });
    const mixed = {
      id: "set-mixed" as CapsuleSetId,
      displayName: "Mixed set",
      tags: [],
      capsuleIds: ["missing" as KnowledgeCapsuleId, id],
      composedAt: 1,
    };
    const listedSet = (): KnowledgePodSummary | undefined => {
      const summary = buildKnowledgePodSetSummary(store, mixed);
      expect(summary.setReadiness?.missingCount).toBe(1);
      return withRefusedPods(store, [summary])[0];
    };
    expect(listedSet()?.readiness).toBe("stale");
    updateCapsuleState(store, id, "ready");
    expect(listedSet()?.readiness).toBe("stale");

    const summary = {
      readiness: "indexing",
      answersWhileIndexing: true,
      compatibility: { capsuleIds: [id] },
    } as unknown as KnowledgePodSummary;

    const [listed] = withRefusedPods(store, [summary]);
    // Sources that cannot be read hand out nothing: nothing says they are allowed.
    store._internal.db.prepare("UPDATE capsule_sources SET scope_json = '{'").run();
    const unreadable = refusesPodSource(store, id);
    store.close();
    expect(unreadable).toBe(true);

    expect(listed).toEqual({ readiness: "stale", compatibility: { capsuleIds: [id] } });
  });
});
