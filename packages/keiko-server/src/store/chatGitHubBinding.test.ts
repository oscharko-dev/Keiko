import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, type TestContext } from "vitest";
import { decodeGitHubChatState } from "./chatGitHubBinding.js";
import { decodeJiraChatState } from "./chatJiraBinding.js";
import { MIGRATIONS, runMigrations } from "./schema.js";
import { createNodeUiStore, type UiStore } from "./index.js";

const GITHUB = "aa6262ad-003d-4440-8519-5b84c3f87f01";
const JIRA = "aa6262ad-003d-4440-8519-5b84c3f87f02";
const SECOND_GITHUB = "aa6262ad-003d-4440-8519-5b84c3f87f03";

function chatFixture({ onTestFinished }: TestContext): {
  readonly store: UiStore;
  readonly path: string;
  readonly chat: ReturnType<UiStore["createChat"]>;
  readonly setTime: (value: number) => void;
} {
  const project = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-github-binding-"));
  const path = join(project, "ui.db");
  let now = 100;
  const store = createNodeUiStore(path, { now: () => now });
  onTestFinished(() => {
    store.close();
    rmSync(project, { recursive: true, force: true });
  });
  store.createProject(project);
  const chat = store.createChat(project, "Synthetic Chat", "synthetic-model");
  return {
    store,
    path,
    chat,
    setTime: (value): void => {
      now = value;
    },
  };
}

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

  it("requires verification of the exact valid Pod on both initial bind and rebind", (context) => {
    const { store, chat } = chatFixture(context);
    for (const [githubPodId, options] of [
      [GITHUB, undefined],
      [GITHUB, { verifiedGitHubPodId: SECOND_GITHUB }],
      ["outside", { verifiedGitHubPodId: "outside" }],
    ] as const) {
      expect(() => store.updateChat(chat.id, { githubPodId }, options)).toThrow(
        "A current verified GitHub Pod is required.",
      );
      expect(store.findChatById(chat.id)).toEqual(chat);
    }
    const patch = { githubPodId: GITHUB };
    const bound = store.updateChat(chat.id, patch, { verifiedGitHubPodId: GITHUB });
    expect(bound.githubPodBinding?.podId).toBe(GITHUB);
    expect(() => store.updateChat(chat.id, patch)).toThrow(
      "A current verified GitHub Pod is required.",
    );
    expect(store.findChatById(chat.id)).toEqual(bound);
  });

  it("retains the original generation and connection time when rebinding the same verified Pod", (context) => {
    const { store, chat, setTime } = chatFixture(context);
    const patch = { githubPodId: GITHUB };
    const verified = { verifiedGitHubPodId: GITHUB };
    const bound = store.updateChat(chat.id, patch, verified);
    expect(bound.githubPodBinding).toEqual({
      podId: GITHUB,
      bindingGeneration: 1,
      connectedAtMs: 100,
    });
    setTime(200);
    const rebound = store.updateChat(chat.id, patch, verified);
    expect(rebound.githubPodBinding).toEqual(bound.githubPodBinding);
    expect(rebound.githubBindingGeneration).toBe(bound.githubBindingGeneration);
    expect(store.findChatById(chat.id)?.githubPodBinding).toEqual(bound.githubPodBinding);
  });

  it("refuses to advance past the last safe generation without changing the saved binding", (context) => {
    const { store, chat, path } = chatFixture(context);
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE chats SET github_pod_state_json = ? WHERE id = ?").run(
        JSON.stringify({ generation: Number.MAX_SAFE_INTEGER - 1 }),
        chat.id,
      );
    } finally {
      db.close();
    }
    const bound = store.updateChat(
      chat.id,
      { githubPodId: GITHUB },
      { verifiedGitHubPodId: GITHUB },
    );
    expect(bound.githubPodBinding?.bindingGeneration).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => store.updateChat(chat.id, { githubPodId: null })).toThrow(
      "Chat GitHub binding generation is exhausted.",
    );
    expect(store.findChatById(chat.id)).toEqual(bound);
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
