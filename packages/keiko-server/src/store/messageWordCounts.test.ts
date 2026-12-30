import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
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
