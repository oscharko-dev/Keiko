import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { persistedDrafts } from "./drafts.js";
import { openConnectorState } from "./state.js";

it("keeps the settled digest closed across a restart and does not read other draft bodies", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-draft-restart-"));
  let state = openConnectorState(join(root, "state"), "jira");
  try {
    const first = persistedDrafts(state.db);
    const initial = first.append("actor-1", undefined, "fixture", [{ ref: "one" }]);
    const unrelated = first.append("actor-2", undefined, "fixture", [{ ref: "unrelated" }]);
    if (!initial.ok || !unrelated.ok) throw new Error("Missing synthetic draft");
    const { id, digest } = initial.draft;
    first.complete(id, "actor-1", digest);
    state.close();
    state = openConnectorState(join(root, "state"), "jira");
    state.db.prepare("UPDATE connector_drafts SET draft=? WHERE id=?").run("{", unrelated.draft.id);
    const reopened = persistedDrafts(state.db);
    expect(reopened.latest("actor-1")).toBeUndefined();
    expect(reopened.peek(id, "actor-2")).toBeUndefined();
    expect(reopened.peek(unrelated.draft.id, "actor-1")).toBeUndefined();
    expect(reopened.get(unrelated.draft.id, "actor-1")).toBeUndefined();
    expect(reopened.peek(id, "actor-1")).toMatchObject({ digest });
    expect(reopened.append("actor-1", id, "fixture", [{ ref: "two" }])).toMatchObject({ ok: true });
    expect(reopened.latest("actor-1")?.items).toEqual([{ ref: "one" }, { ref: "two" }]);
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
});
