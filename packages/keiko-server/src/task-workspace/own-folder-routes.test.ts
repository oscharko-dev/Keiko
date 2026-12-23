// #4931: every way into the person's own folder passes one place, `active-store.ts`, which knows
// where the Workbench last worked. This inventory fails when a new route or a new write appears, so
// it is classified before it ships.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../routes.js";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..");

const sources = readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
  .map((path) => ({
    path: relative(SOURCE, join(SOURCE, path)).split(sep).join("/"),
    text: readFileSync(join(SOURCE, path), "utf8"),
  }));

function filesWith(pattern: RegExp): readonly string[] {
  return sources
    .filter(({ text }) => pattern.test(text))
    .map(({ path }) => path)
    .sort();
}

/** What a request to this route can do to the Workbench's place. */
const ROUTES: Readonly<Record<string, "own-folder" | "worktree-only" | "binds-nothing">> = {
  "POST /api/task-workspaces": "binds-nothing",
  "POST /api/task-workspaces/active": "own-folder",
  "DELETE /api/task-workspaces/active": "binds-nothing",
  "POST /api/task-workspaces/local": "own-folder",
  "POST /api/task-workspaces/folder": "own-folder",
  "POST /api/task-workspaces/folder/attempt": "binds-nothing",
  "POST /api/task-workspaces/folder/reconcile": "binds-nothing",
  "POST /api/task-workspaces/:workspaceId/pause": "binds-nothing",
  "POST /api/task-workspaces/:workspaceId/resume": "worktree-only",
  "POST /api/task-workspaces/:workspaceId/handoff": "binds-nothing",
  "POST /api/task-workspaces/reconciliation": "binds-nothing",
  "POST /api/task-workspaces/:workspaceId/repair": "binds-nothing",
  "POST /api/task-workspaces/cleanup/orphans": "binds-nothing",
  "POST /api/task-workspaces/:workspaceId/cleanup": "binds-nothing",
};

describe("ways into the person's own folder", () => {
  it("classifies every route that changes a task workspace", () => {
    const routes = API_ROUTES.filter(
      ({ method, pattern }) => method !== "GET" && pattern.startsWith("/api/task-workspaces"),
    ).map(({ method, pattern }) => `${method} ${pattern}`);
    expect(routes.sort()).toEqual(Object.keys(ROUTES).sort());
  });

  it("writes a Workbench's pointer in one file only", () => {
    expect(filesWith(/(?:INSERT INTO|UPDATE) task_workspace_(?:active|slot)_pointer/u)).toEqual([
      "task-workspace/active-store.ts",
    ]);
    expect(filesWith(/(?:INSERT INTO|UPDATE|DELETE FROM) task_workspace_slot_place/u)).toEqual([
      "store/workspaceSlotPlaces.ts",
      "task-workspace/active-store.ts",
    ]);
    // Whatever the store is called where it is used, building one is what makes a second writer.
    expect(filesWith(/buildActiveWorkspacePointerStoreOverDatabase\(/u)).toEqual([
      "deps.ts",
      "task-workspace/active-store.ts",
      "test-support/functional-task-workspace.ts",
    ]);
    expect(filesWith(/[pP]ointerStore\s*\.set\(/u)).toEqual([
      "task-workspace/folder-workspace.ts",
      "task-workspace/lifecycle.ts",
      "task-workspace/local-checkout.ts",
    ]);
  });

  it("selects a workspace for a request from the task-workspace routes only", () => {
    expect(filesWith(/(?:selectLocal|selectFolder|\.setActive)\(/u)).toEqual([
      "task-workspace/local-checkout.ts",
      "task-workspace/routes.ts",
      "test-support/functional-task-workspace.ts",
      "workspace-write-guard.ts",
    ]);
  });
});
