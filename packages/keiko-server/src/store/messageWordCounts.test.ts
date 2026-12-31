import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createInMemoryUiStore, type UiStore } from "./index.js";

const stores: UiStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture(): { store: UiStore; chatId: string } {
  const store = createInMemoryUiStore();
  stores.push(store);
  const root = tmpdir();
  store.createProject(root, "Count fixture");
  return { store, chatId: store.createChat(root, "Words", "fixture").id };
}

function add(store: UiStore, chatId: string, content: string): void {
  store.createMessage({
    chatId,
    role: "user",
    content,
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
}

it("counts the parts of an underscored identifier once per message", () => {
  const { store, chatId } = fixture();
  add(store, chatId, "build_cache_cache");
  const counts = store.messageWordCounts();
  expect(counts.documentsStating("build_cache_cache")).toBe(0);
  expect(counts.documentsStating("build")).toBe(1);
  expect(counts.documentsStating("cache")).toBe(1);
});

it("reuses prepared background queries per store but refreshes totals and word counts", () => {
  const { store, chatId } = fixture();
  const other = fixture();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const first = store.messageWordCounts();
    expect(first.documentsStating("cache")).toBe(0);
    expect(prepare).toHaveBeenCalled();
    add(store, chatId, "cache");
    prepare.mockClear();
    const next = store.messageWordCounts();
    expect(next.documentCount).toBe(1);
    expect(next.documentsStating("cache")).toBe(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(other.store.messageWordCounts().documentsStating("cache")).toBe(0);
  } finally {
    prepare.mockRestore();
  }
});
