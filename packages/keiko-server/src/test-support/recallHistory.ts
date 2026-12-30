import type { UiStore } from "../store/index.js";

export function seedRecallHistory(store: UiStore, projectDir: string, count = 50): void {
  const prior = store.createChat(projectDir, "Prior history", "fixture").id;
  for (let timestamp = 1; timestamp <= count; timestamp += 1) {
    store.createMessage({
      chatId: prior,
      role: "user",
      content: "Review the patch.",
      timestamp,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
  }
}
