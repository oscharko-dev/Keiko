import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createConnectorMutationStore } from "./chatToolMutations.js";

describe("journal statements", () => {
  it("are compiled once per store, however often it reads", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE chat_tool_mutations (invocation_id TEXT)");
    const prepare = vi.spyOn(db, "prepare").mockReturnValue({
      get: () => undefined,
    } as unknown as ReturnType<DatabaseSync["prepare"]>);
    const open = (): ReturnType<typeof createConnectorMutationStore> =>
      createConnectorMutationStore(
        db,
        () => 1,
        () => undefined,
        () => true,
      );
    const store = open();
    expect(store.find("first")).toBeUndefined();
    expect(store.find("second")).toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(1);
    // Another store compiles its own, so a dropped store releases its statements with it.
    open().find("first");
    expect(prepare).toHaveBeenCalledTimes(2);
    db.close();
  });
});
