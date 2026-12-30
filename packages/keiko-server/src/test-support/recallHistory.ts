import type { UiStore } from "../store/index.js";

export function seedRecallHistory(store: UiStore, projectDir: string): void {
  const prior = store.createChat(projectDir, "Prior history", "fixture").id;
  for (let timestamp = 1; timestamp <= 50; timestamp += 1) {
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
