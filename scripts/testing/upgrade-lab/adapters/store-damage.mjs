// Upgrade lab (#4956): the planted damage for the negative control, for the store layout that
// Keiko 1.5.15 to 1.7.x write. Each function damages exactly one kind of item in a stopped data
// folder, the way a lost write or a broken migration would, and nothing else. The bench then expects
// exactly that item's check to turn red.
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

function openDatabase(file) {
  // node:sqlite loads on demand: the bench's own tests never open a database.
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(file);
  database.exec("PRAGMA foreign_keys = ON");
  return database;
}

/**
 * Runs `statements` in one transaction and returns how many rows they changed. A database that is
 * locked fails at BEGIN with its own error: only a transaction that began is rolled back, and a
 * rollback that fails too never hides the first error.
 */
export function changeOne(file, statements, open = openDatabase) {
  const database = open(file);
  let begun = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    begun = true;
    let changed = 0;
    for (const [sql, ...params] of statements)
      changed += Number(database.prepare(sql).run(...params).changes);
    database.exec("COMMIT");
    return changed;
  } catch (error) {
    if (begun && database.isTransaction !== false) {
      try {
        database.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "the damage failed and did not roll back",
          {
            cause: rollbackError,
          },
        );
      }
    }
    throw error;
  } finally {
    database.close();
  }
}

function uiDatabase(dataDir) {
  return join(dataDir, "ui", "keiko-ui.db");
}

/** The damage of each kind, given the seeded item names. Each returns how many records it removed. */
export const STORE_DAMAGE = Object.freeze({
  chat: ({ dataDir, seeded }) =>
    changeOne(uiDatabase(dataDir), [["DELETE FROM chats WHERE title = ?", seeded.chatTitle]]),
  "settings-server": ({ dataDir }) => {
    rmSync(join(dataDir, "ui", "editor-settings-user.json"));
    return 1;
  },
  "settings-browser": ({ profileDir }) => {
    rmSync(join(profileDir, "Default", "Local Storage"), { recursive: true });
    return 1;
  },
  "model-connection": ({ dataDir }) => {
    rmSync(join(dataDir, "ui", "model-activations.json"));
    return 1;
  },
  repository: ({ dataDir, seeded }) =>
    changeOne(uiDatabase(dataDir), [
      ["DELETE FROM workspace_manifest_roots WHERE project_path = ?", seeded.repositoryPath],
      ["DELETE FROM projects WHERE path = ?", seeded.repositoryPath],
    ]),
  "knowledge-pod": ({ dataDir, seeded }) =>
    changeOne(join(dataDir, "ui", "local-knowledge", "default", "capsules.db"), [
      ["DELETE FROM documents WHERE safe_display_name = ?", seeded.podDamagedDocument],
    ]),
});
