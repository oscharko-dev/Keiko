import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { E2E_CHAT_MODEL_ID } from "../../../../tests/e2e/support/chat-model-activation.ts";
import { installedBin, privateEnv } from "./installed-desktop.mjs";
import { assertHistory, check } from "./proof.mjs";

async function installedStore(artifact) {
  const pkg = resolve(
    dirname(installedBin(artifact)),
    "..",
    "..",
    "node_modules",
    "@oscharko-dev",
    "keiko-server",
    "dist",
    "store",
  );
  const schema = pathToFileURL(join(pkg, "schema.js")).href;
  const { SCHEMA_VERSION: version } = await import(schema);
  const writer = await import(pathToFileURL(join(pkg, "db.js")).href);
  return { schema, version, writer };
}

function populated(store, projectPath, label) {
  const { id } = store.createChat(projectPath, label, E2E_CHAT_MODEL_ID);
  const text = label + " document";
  const documentContext = [
    {
      id: randomUUID(),
      displayName: "history.txt",
      mimeType: "text/plain",
      sizeBytes: text.length,
      extractedBytes: text.length,
      truncated: false,
      text,
    },
  ];
  store.createMessage({
    chatId: id,
    role: "user",
    timestamp: 100,
    content: "Summarize attachment",
    documentContext,
  });
  const reply = store.createMessage({
    chatId: id,
    role: "assistant",
    timestamp: 200,
    content: "Initial response",
  });
  store.createAssistantResponseVersion(reply.id, label + " revision", 210);
  const historyRevision = store.chatHistoryRevision(id);
  check(historyRevision > 0, "desktop-missing-revision");
  const record = {
    schemaVersion: "1",
    laneId: "history-summary",
    reason: "Historical conversation",
    itemsBefore: 2,
    itemsAfter: 1,
    tokensBefore: 100,
    tokensAfter: 20,
    conversationCoverage: {
      version: 1,
      throughMessageId: reply.id,
      historyRevision,
      contextWindowTokens: 4096,
    },
  };
  check(store.writeChatContinuityCheckpoint(id, record, undefined), "desktop-missing-checkpoint");
  store.updateChatDraft(id, { text: label + " draft", expectedRevision: 0 });
  return id;
}

function populate(store, projectPath) {
  store.createProject(projectPath, "Migration");
  const active = populated(store, projectPath, "Active");
  const deleted = populated(store, projectPath, "Deleted");
  store.deleteChat(deleted);
  const pending = store.createChat(projectPath, "Pending", E2E_CHAT_MODEL_ID).id;
  const turn = randomUUID();
  const content = "Unfinished question";
  const admission = store.admitChatTurn(turn, {
    chatId: pending,
    role: "user",
    timestamp: 300,
    content,
  });
  check(admission.kind === "admitted", "desktop-missing-turn");
  store.updateChatDraft(pending, { text: "Pending draft", expectedRevision: 0 });
  return { active, deleted, pending, turn, content, projectPath };
}

function messages(store, id) {
  return store
    .listMessages(id)
    .map(({ id, chatId, role, content, timestamp, documentContext, responseVersions }) => ({
      id,
      chatId,
      role,
      content,
      timestamp,
      documentContext,
      responseVersions,
    }));
}

export function snapshot(store, fixture) {
  const { active, deleted, pending } = fixture;
  check(!store.findChatById(deleted) && !store.countMessages(deleted), "desktop-deleted-chat");
  const original = messages(store, active);
  check(original[0]?.documentContext?.length === 1, "desktop-missing-attachment");
  return {
    revision: store.chatHistoryRevision(active),
    checkpoint: store.readChatContinuityCheckpoint(active),
    messages: original,
    draft: store.readChatDraft(active),
    pending: messages(store, pending),
    pendingDraft: store.readChatDraft(pending),
  };
}

function inspectCopy(path, source, fixture, stage) {
  // Composing a store initializes other tables. Keep those writes off the
  // application's database while checking its precise SQLite snapshot.
  const image = join(dirname(path), "read-" + randomUUID() + ".db");
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    writeFileSync(image, reader.serialize(), { flag: "wx", mode: 0o600 });
  } finally {
    reader.close();
  }
  const db = new DatabaseSync(image);
  try {
    check(
      db.prepare("PRAGMA user_version").get().user_version === source.version,
      "desktop-schema",
    );
    check(db.prepare("PRAGMA integrity_check").get().integrity_check === "ok", "desktop-integrity");
    check(db.prepare("PRAGMA foreign_key_check").all().length === 0, "desktop-foreign-key");
    const store = source.writer.buildUiStoreOverDatabase(db);
    const { pending, turn, content } = fixture;
    check(store.inspectChatTurn(pending, turn, content).kind === stage, "desktop-turn-state");
    assertHistory(fixture.initial, snapshot(store, fixture));
  } finally {
    db.close();
  }
}

// The authorizer fires inside the installed migrator's real transaction. Exiting
// after at least one completed step leaves recovery to the next SQLite process.
function interrupt(copy, candidate, home) {
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { DatabaseSync, constants } from "node:sqlite";
    const {runMigrations} = await import(process.argv[1]);
    const db = new DatabaseSync(process.argv[2]);
    let steps = 0;
    db.setAuthorizer((action, name, value) => {
      if (action === constants.SQLITE_PRAGMA && name === "user_version" && value !== null) {
        if (++steps === 2 && db.isTransaction) process.exit(79);
      }
      return constants.SQLITE_OK;
    });
    runMigrations(db);
    db.close();
  `,
      candidate.schema,
      copy,
    ],
    {
      cwd: home,
      env: privateEnv(home),
      stdio: "ignore",
      timeout: 60000,
    },
  );
  check(child.status === 79, "desktop-migration-not-interrupted");
}

export async function prepareUpgrade({ root, artifact, previousArtifact }) {
  const previous = await installedStore(previousArtifact);
  const candidate = await installedStore(artifact);
  check(candidate.version > previous.version + 1, "desktop-missing-migration");
  const projectPath = join(root, "history-project");
  mkdirSync(projectPath, { mode: 0o700 });
  const path = join(root, "original.db");
  const store = previous.writer.createNodeUiStore(path);
  let fixture;
  try {
    const ids = populate(store, realpathSync(projectPath));
    fixture = { ...ids, initial: snapshot(store, ids) };
  } finally {
    store.close();
  }
  inspectCopy(path, previous, fixture, "in-progress");
  const copy = join(root, "history", "ui", "keiko-ui.db");
  mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
  copyFileSync(path, copy);
  interrupt(copy, candidate, root);
  inspectCopy(copy, previous, fixture, "in-progress");
  return {
    fixture,
    copy,
    candidate,
    verify: () => inspectCopy(copy, candidate, fixture, "retryable"),
  };
}
