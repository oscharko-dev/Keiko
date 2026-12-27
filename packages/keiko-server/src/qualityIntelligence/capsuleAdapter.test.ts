// #3532: the Quality Intelligence capsule resolver used to swallow a knowledge-store open or read
// failure and degrade to an empty result with nothing in the log. It still degrades — the caller
// maps the empty result to QI_CAPSULE_UNAVAILABLE — but the failure now reaches the operator
// diagnostic path, under the caller's correlation id and with no content.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  addSourceToCapsule,
  createCapsule,
  createCapsuleSet,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
} from "@oscharko-dev/keiko-local-knowledge";
import { announceKeikoDataFolders } from "../keiko-data-folders.js";
import type { UiHandlerDeps } from "../deps.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { makeCapsuleResolver } from "./capsuleAdapter.js";

const CORRELATION_ID = "qi-capsule-correlation-01";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-qi-capsule-"));
});

afterEach(() => {
  announceKeikoDataFolders([]);
  rmSync(root, { recursive: true, force: true });
});

function resolverDeps(records: ServerDiagnosticRecord[]): UiHandlerDeps {
  const deps: Pick<UiHandlerDeps, "uiDbPath" | "diagnostics"> = {
    uiDbPath: join(root, "ui.db"),
    diagnostics: {
      record: (record): void => {
        records.push(record);
      },
    },
  };
  return deps as UiHandlerDeps;
}

function seedPodWithText(sourceRoot: string): void {
  const store = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: root }),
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
    lifecycleState: "ready",
    storageReference: "capsules/cap-1",
  });
  addSourceToCapsule(store, id, {
    id: "src-1" as KnowledgeSourceId,
    displayName: "Source",
    tags: [],
    scope: { kind: "folder", rootPath: sourceRoot, recursive: true },
  });
  store._internal.db
    .prepare(
      "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-1', 'cap-1', 'src-1', 'a.txt', 5, 'text/plain', 'h', 'text', '1', 10, 'extracted', 'a.txt')",
    )
    .run();
  store._internal.db
    .prepare(
      "INSERT INTO document_texts (capsule_id, document_id, normalized_text) VALUES ('cap-1', 'doc-1', 'hello')",
    )
    .run();
  createCapsuleSet(store, {
    id: "set-1" as CapsuleSetId,
    displayName: "Set",
    tags: [],
    capsuleIds: [id],
  });
  store.close();
}

describe("makeCapsuleResolver", () => {
  it("builds no resolver without a UI database path", () => {
    const deps: Pick<UiHandlerDeps, "uiDbPath"> = { uiDbPath: "" };
    expect(makeCapsuleResolver(deps as UiHandlerDeps)).toBeUndefined();
  });

  it("reports a knowledge store that cannot be opened once, then degrades to an empty result", () => {
    // A regular file where the knowledge-store directory belongs makes every open fail.
    writeFileSync(join(root, "local-knowledge"), "occupied");
    const records: ServerDiagnosticRecord[] = [];
    const resolver = makeCapsuleResolver(resolverDeps(records), CORRELATION_ID);

    expect(resolver?.capsule("capsule-1")).toEqual([]);
    expect(resolver?.capsuleSet("capsule-set-1")).toEqual([]);
    resolver?.close();

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: CORRELATION_ID,
      operation: "quality-intelligence.capsule-source",
      source: "qi.capsule-adapter",
      message: "Quality Intelligence could not open the knowledge store for a capsule source.",
    });
    expect(JSON.stringify(records)).not.toContain(root);
  });

  it("reports a failed read and returns an empty result", () => {
    const records: ServerDiagnosticRecord[] = [];
    const resolver = makeCapsuleResolver(resolverDeps(records), CORRELATION_ID);

    // An unknown capsule reads cleanly as empty: nothing to report.
    expect(resolver?.capsule("capsule-1")).toEqual([]);
    expect(records).toEqual([]);

    // A read against the closed store fails; the failure is reported, never thrown.
    resolver?.close();
    expect(resolver?.capsule("capsule-1")).toEqual([]);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: CORRELATION_ID,
      message: "Quality Intelligence could not read a capsule source from the knowledge store.",
    });
  });

  it("hands out no text of a pod, or a set holding it, with a source Keiko no longer reads", () => {
    const folder = join(root, "docs");
    seedPodWithText(folder);
    const resolver = makeCapsuleResolver(resolverDeps([]), CORRELATION_ID);
    const before = [resolver?.capsule("cap-1"), resolver?.capsuleSet("set-1")];

    announceKeikoDataFolders([folder]);
    const after = [resolver?.capsule("cap-1"), resolver?.capsuleSet("set-1")];
    resolver?.close();

    expect(before).toEqual([
      [{ documentId: "doc-1", text: "hello" }],
      [{ documentId: "doc-1", text: "hello" }],
    ]);
    expect(after).toEqual([[], []]);
  });
});
