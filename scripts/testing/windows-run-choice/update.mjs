import { URLSearchParams } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { api } from "./browser.mjs";
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";
import { presentRepositoryId } from "../../../packages/keiko-server/dist/task-workspace/canonical-root.js";
import { inspectWorkspaceRootIdentity } from "../../../packages/keiko-server/dist/workspace-root-identity.js";

const historyText = "Workbench history before the 1.13.0 update";
export async function writeHistory({ page, repo }) {
  const { chat } = await api(page, "POST", "/api/chats", {
    projectPath: repo,
    title: "Upgrade fixture",
    selectedModel: CUSTOMER_SHAPE_MODEL,
  });
  const data = { chatId: chat.id, projectPath: repo };
  await api(page, "POST", "/api/chats/messages", {
    ...data,
    role: "user",
    content: historyText,
    timestamp: Date.now(),
  });
  return data;
}

export async function readHistory(page, data) {
  const { messages } = await api(
    page,
    "GET",
    "/api/chats/messages?" + new URLSearchParams(data).toString(),
  );
  return messages.some((message) => message.content === historyText);
}

// The 1.13.0 distribution hid the setting. Seed both valid old values in separate
// disposable installations after its CLI stopped, leaving the old messages intact.
export function setLegacyValue(stateDir, repo, value) {
  const files = readdirSync(stateDir, { recursive: true }).filter((name) =>
    name.endsWith("keiko-ui.db"),
  );
  if (files.length !== 1) throw new Error("old database");
  const db = new DatabaseSync(join(stateDir, files[0]));
  try {
    if (db.prepare("PRAGMA user_version").get().user_version !== 116) throw new Error("old schema");
    if (
      db.prepare("select count(*) as n from chat_messages where content=?").get(historyText).n !== 1
    )
      throw new Error("old chat");
    const id = presentRepositoryId(repo);
    const digest = inspectWorkspaceRootIdentity(repo).objectIdentityDigest;
    if (!id || !digest) throw new Error("folder identity");
    db.prepare("INSERT INTO windows_run_choice VALUES (?,?,?,?,1,?)").run(
      id,
      repo,
      digest,
      value,
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
}
