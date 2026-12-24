import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolResultEnvelope } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { validateToolResultEnvelope } from "@oscharko-dev/keiko-tool-catalog";
import { jiraOperationForTool } from "../atlassian/jiraProviderComposition.js";
import { managedCatalogProjection } from "../tool-catalog/managedProviderCatalog.js";
import type { ChatToolTranscriptUpdate } from "./chatToolTranscript.js";
import { buildUiStoreOverDatabase, type UiStore } from "./index.js";
import { runMigrations } from "./schema.js";

const validations = vi.hoisted(() => ({ count: 0 }));
vi.mock("@oscharko-dev/keiko-tool-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-tool-catalog")>();
  return {
    ...actual,
    validateToolResultEnvelope: (
      ...input: Parameters<typeof actual.validateToolResultEnvelope>
    ): ReturnType<typeof actual.validateToolResultEnvelope> => {
      validations.count += 1;
      return actual.validateToolResultEnvelope(...input);
    },
  };
});

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

function fixture(): { db: DatabaseSync; store: UiStore; id: string } {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const store = buildUiStoreOverDatabase(db, { redactString: (value) => value });
  disposals.push(() => {
    store.close();
  });
  const project = store.createProject(process.cwd());
  const chat = store.createChat(project.path, "Synthetic", "synthetic");
  const message = store.createMessage({
    chatId: chat.id,
    role: "user",
    content: "Read Jira",
    timestamp: 1000,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
  return { db, store, id: message.id };
}

function capturedRead(index: number): Extract<ChatToolTranscriptUpdate, { kind: "captured" }> {
  const contract = jiraOperationForTool("jira.projects");
  if (contract === undefined) throw new Error("Expected read contract");
  const projection = managedCatalogProjection(
    [{ name: "jira.projects", alias: "jira_projects" }],
    [contract.declaration],
    { id: "read-revalidation-fixture", version: 1 },
    0,
  );
  const binding = {
    descriptor: contract.declaration.descriptor,
    projectionDigest: projection.projectionDigest,
  };
  const call = { id: `mcp-read-${String(index)}`, name: "jira_projects", arguments: {} };
  const data = {
    outcome: "succeeded",
    items: [],
    startAt: 0,
    total: 0,
    operationBinding: contract.binding,
  };
  const result: ToolResultEnvelope = validateToolResultEnvelope(
    {
      schemaVersion: 1,
      invocationId: call.id,
      toolRef: binding.descriptor.toolRef,
      projectionDigest: binding.projectionDigest,
      status: "completed",
      reason: "none",
      effectStarted: false,
      data,
      page: { truncated: false, reason: "none", cursor: null },
      metrics: {
        inputBytes: 2,
        outputBytes: Buffer.byteLength(JSON.stringify(data)),
        resultCount: 0,
        durationMs: 0,
      },
    },
    binding,
  );
  return { kind: "captured", call, result, binding } as const;
}

// Every update decodes the stored transcript. Checking every earlier result again made a turn of one
// hundred reads quadratic in expensive descriptor verifications.
describe("stored transcript checks per update", () => {
  it("does not check earlier exchanges again for each further call", () => {
    const { store, id } = fixture();
    const perUpdate = Array.from({ length: 12 }, (_, index) => {
      const update = capturedRead(index);
      validations.count = 0;
      store.updateChatToolTranscript(id, update, "revalidation");
      store.findMessageById(id);
      return validations.count;
    });
    expect(Math.max(...perUpdate)).toBe(Math.max(...perUpdate.slice(0, 3)));
    expect(store.findMessageById(id)?.toolTranscript?.exchanges).toHaveLength(12);
  });

  it("still refuses an already checked exchange whose stored text changed", () => {
    const { db, store, id } = fixture();
    store.updateChatToolTranscript(id, capturedRead(100), "revalidation");
    store.updateChatToolTranscript(id, capturedRead(101), "revalidation");
    expect(store.findMessageById(id)?.toolTranscript?.exchanges).toHaveLength(2);
    db.prepare(
      "UPDATE chat_messages SET tool_transcript_json = replace(tool_transcript_json, ?, ?) WHERE id = ?",
    ).run('"status":"completed"', '"status":"forged"', id);
    expect(() => store.findMessageById(id)).toThrow();
    // A refused exchange must not count as checked later. Each read stops at the first exchange it
    // refuses, so it takes one read per tampered exchange and one more to show that.
    expect(() => store.findMessageById(id)).toThrow();
    expect(() => store.findMessageById(id)).toThrow();
  });
});
