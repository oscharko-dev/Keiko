import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { decodeGitHubChatState } from "./chatGitHubBinding.js";
import { decodeJiraChatState } from "./chatJiraBinding.js";
import { MIGRATIONS, runMigrations } from "./schema.js";
import { createNodeUiStore } from "./index.js";

const GITHUB = "aa6262ad-003d-4440-8519-5b84c3f87f01";
const JIRA = "aa6262ad-003d-4440-8519-5b84c3f87f02";

function jiraJson(path: string, chatId: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT jira_state_json FROM chats WHERE id = ?").get(chatId);
    if (typeof row?.jira_state_json !== "string") throw new Error("Missing fixture Jira state");
    return row.jira_state_json;
  } finally {
    db.close();
  }
}

describe("GitHub Chat binding storage", () => {
  it("keeps empty bindings and refuses malformed or foreign persisted claims", () => {
    expect(decodeGitHubChatState(null)).toBeUndefined();
    expect(decodeGitHubChatState('{"generation":2}')).toEqual({ generation: 2 });
    expect(
      decodeGitHubChatState(
        JSON.stringify({
          generation: 1,
          binding: { podId: GITHUB, bindingGeneration: 1, connectedAtMs: 0 },
        }),
      ),
    ).toMatchObject({ generation: 1, binding: { podId: GITHUB } });
    for (const raw of [
      "{broken-file",
      '{"generation":0}',
      '{"generation":2,"credentials":[]}',
      JSON.stringify({
        generation: 2,
        binding: { podId: GITHUB, bindingGeneration: 1, connectedAtMs: 0 },
      }),
      JSON.stringify({
        generation: 2,
        binding: { podId: "outside", bindingGeneration: 2, connectedAtMs: 0 },
      }),
    ])
      expect(() => decodeGitHubChatState(raw)).toThrow("Stored GitHub Chat binding is invalid.");
  });

  it("moves a preview binding forward and preserves both the Jira value and unrelated rows", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const migration of MIGRATIONS.filter(({ version }) => version <= 86)) {
        db.exec(migration.sql);
        migration.apply?.(db);
      }
      db.exec("PRAGMA user_version=86");
      db.prepare(
        "INSERT INTO projects (path,name,favorite,created_at,last_opened_at) VALUES (?,?,?,?,?)",
      ).run("/fixture", "Fixture", 0, 0, 0);
      const jira = {
        schemaVersion: 2,
        generation: 1,
        mode: "governed-assist",
        binding: {
          podId: JIRA,
          bindingGeneration: 1,
          authenticationGeneration: 1,
          connectedAtMs: 0,
        },
      };
      const github = {
        generation: 2,
        binding: { podId: GITHUB, bindingGeneration: 2, connectedAtMs: 0 },
      };
      const insert = db.prepare(`INSERT INTO chats
        (id,project_path,title,selected_model,created_at,updated_at,jira_state_json) VALUES (?,?,?,?,?,?,?)`);
      const unchanged = JSON.stringify(jira, null, 2);
      insert.run(
        "preview-row",
        "/fixture",
        "Preview",
        "model",
        0,
        0,
        JSON.stringify({ ...jira, github }),
      );
      insert.run("jira-row", "/fixture", "Jira only", "model", 0, 0, unchanged);
      runMigrations(db);
      runMigrations(db);
      const rows = db
        .prepare("SELECT id,jira_state_json,github_pod_state_json FROM chats ORDER BY id")
        .all();
      expect(rows).toEqual([
        { id: "jira-row", jira_state_json: unchanged, github_pod_state_json: null },
        {
          id: "preview-row",
          jira_state_json: JSON.stringify(jira),
          github_pod_state_json: JSON.stringify(github),
        },
      ]);
      expect(decodeJiraChatState(JSON.stringify(jira))).toMatchObject({ binding: { podId: JIRA } });
    } finally {
      db.close();
    }
  });

  it("preserves the original Jira JSON and retains GitHub ownership after restart and Jira invalidation", ({
    onTestFinished,
  }) => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-github-binding-"));
    const path = join(project, "ui.db");
    onTestFinished(() => {
      rmSync(project, { recursive: true, force: true });
    });
    const store = createNodeUiStore(path);
    let id: string;
    try {
      store.createProject(project);
      id = store.createChat(project, "Synthetic Chat", "synthetic-model").id;
      store.updateChat(
        id,
        { jiraPodId: JIRA },
        {
          verifiedJiraPod: { podId: JIRA, authenticationGeneration: 1 },
        },
      );
      const originalJiraJson = jiraJson(path, id);
      store.updateChat(id, { githubPodId: GITHUB }, { verifiedGitHubPodId: GITHUB });
      expect(jiraJson(path, id)).toBe(originalJiraJson);
      expect(decodeJiraChatState(jiraJson(path, id))).toMatchObject({ binding: { podId: JIRA } });
    } finally {
      store.close();
    }
    const reopened = createNodeUiStore(path);
    try {
      const github = reopened.findChatById(id)?.githubPodBinding;
      expect(github).toMatchObject({ podId: GITHUB, bindingGeneration: 1 });
      expect(reopened.invalidateJiraPod(JIRA, null)).toHaveLength(1);
      expect(reopened.findChatById(id)?.jiraPodBinding).toBeUndefined();
      expect(reopened.findChatById(id)?.githubPodBinding).toEqual(github);
    } finally {
      reopened.close();
    }
  });
});
