// Where a lab run keeps the UI database of its Chat state. The product refuses a project beside its
// database (#4887), so the database has a folder of its own; states kept from earlier runs still
// hold it at the top.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** The place of the database in a new Chat state. */
export const chatStateDatabase = (stateDirectory) => join(stateDirectory, "ui-db", "ui.db");

/** The database of a retained Chat state, in its current or its earlier place. */
export function retainedChatStateDatabase(stateDirectory) {
  const current = chatStateDatabase(resolve(stateDirectory));
  return existsSync(current) ? current : join(resolve(stateDirectory), "ui.db");
}

/** A retained state whose database lies beside its projects cannot be continued by this product. */
export function requireContinuableChatState(stateDirectory) {
  if (!existsSync(chatStateDatabase(resolve(stateDirectory))))
    throw new Error("this Chat state is from an earlier lab version; record a new one");
}
