import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createInMemoryUiStore, createNodeUiStore } from "./index.js";
import type { UiStore } from "./types.js";

const stores: UiStore[] = [];
const directories: string[] = [];
function fixture(): { store: UiStore; first: string; second: string } {
  const store = createInMemoryUiStore();
  stores.push(store);
  const project = store.createProject(process.cwd());
  return {
    store,
    first: store.createChat(project.path, "First", "model").id,
    second: store.createChat(project.path, "Second", "model").id,
  };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("private chat drafts", () => {
  it("preserves a draft across reopening the private store without putting it in chat lists", () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-draft-"));
    directories.push(directory);
    const path = join(directory, "ui.sqlite");
    const initial = createNodeUiStore(path);
    const project = initial.createProject(process.cwd());
    const chat = initial.createChat(project.path, "Draft", "model");
    initial.updateChatDraft(chat.id, { text: "Synthetic unsent thought", expectedRevision: 0 });
    initial.close();
    const reopened = createNodeUiStore(path);
    stores.push(reopened);
    expect(reopened.readChatDraft(chat.id)).toEqual({
      text: "Synthetic unsent thought",
      revision: 1,
    });
    expect(JSON.stringify(reopened.listChats(project.path))).not.toContain(
      "Synthetic unsent thought",
    );
  });

  it("isolates chats, rejects stale writes and keeps a clear tombstone", () => {
    const { store, first, second } = fixture();
    expect(store.readChatDraft(first)).toEqual({ text: "", revision: 0 });
    store.updateChatDraft(first, { text: "Only first", expectedRevision: 0 });
    expect(store.readChatDraft(second)).toEqual({ text: "", revision: 0 });
    expect(() => store.updateChatDraft(first, { text: "Stale", expectedRevision: 0 })).toThrow(
      /stale/u,
    );
    expect(store.updateChatDraft(first, { text: "", expectedRevision: 1 })).toEqual({
      text: "",
      revision: 2,
    });
    expect(() =>
      store.updateChatDraft(first, { text: "Resurrected", expectedRevision: 1 }),
    ).toThrow(/stale/u);
    store.deleteChat(first);
    expect(() => store.readChatDraft(first)).toThrow(/not found/u);
  });

  it("accepts an exact retained draft prefix with trailing whitespace", () => {
    const { store, first } = fixture();
    const earlier = "Earlier note \t\n";
    store.updateChatDraft(first, { text: earlier, expectedRevision: 0 });
    store.updateChatDraft(first, {
      text: "Earlier note \t\n\n\n  Fresh text\t",
      expectedRevision: 1,
      composerWrite: {
        id: "88809b7e-3c90-4ce8-9d8b-5ba58fbf78a1",
        retainedChars: earlier.length,
      },
    });

    expect(store.readChatDraft(first)).toMatchObject({
      text: "Earlier note \t\n\n\n  Fresh text\t",
      revision: 2,
    });
  });

  it.each(["save-first", "send-first"])(
    "retires only the accepted composer edit when requests settle %s",
    (order) => {
      const { store, first, second } = fixture();
      const writeId = "88809b7e-3c90-4ce8-9d8b-5ba58fbf78a1";
      const text = "Accepted question";
      const earlier = "Another unsent draft";
      store.updateChatDraft(first, { text: earlier, expectedRevision: 0 });
      const save = (): void => {
        store.updateChatDraft(first, {
          text: `${earlier}\n\n${text}`,
          expectedRevision: 1,
          composerWrite: { id: writeId, retainedChars: earlier.length },
        });
      };
      if (order === "save-first") save();
      store.updateChatDraft(second, {
        text,
        expectedRevision: 0,
        composerWrite: { id: writeId, retainedChars: 0 },
      });
      expect(
        store.admitChatTurn(
          "stopped-turn",
          {
            chatId: first,
            role: "user",
            content: text,
            timestamp: 100,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          { identityContent: text, draftSubmission: { writeId } },
        ).kind,
      ).toBe("admitted");
      store.failChatTurn(first, "stopped-turn", "cancelled");
      if (order === "send-first") save();
      expect(store.readChatDraft(first)).toMatchObject({ text: earlier, revision: 2 });
      expect(store.readChatDraft(second)).toEqual({ text, revision: 1 });
      store.updateChatDraft(first, { text, expectedRevision: 2 });
      expect(store.readChatDraft(first)).toEqual({ text, revision: 3 });
    },
  );

  it.each(["failed", "cancelled"] as const)(
    "settles a previously observed draft revision when a canonical turn is %s",
    (outcome) => {
      const { store, first } = fixture();
      const text = "Current draft";
      store.updateChatDraft(first, { text, expectedRevision: 0 });
      expect(
        store.admitChatTurn(
          "turn",
          {
            chatId: first,
            role: "user",
            content: text,
            timestamp: 100,
            runId: undefined,
            workflowId: undefined,
            workflowStatus: undefined,
            shortResult: undefined,
            taskType: undefined,
          },
          { identityContent: text, draftSubmission: { revision: 1 } },
        ).kind,
      ).toBe("admitted");
      expect(store.readChatDraft(first).text).toBe("");
      store.failChatTurn(first, "turn", outcome);
      expect(store.readChatDraft(first).text).toBe(outcome === "failed" ? text : "");
    },
  );

  it.each(["pending", "completed"] as const)(
    "keeps the held text when the send names both the saved revision and the write (%s)",
    (state) => {
      const { store, first } = fixture();
      const older = "Previously held text";
      const typed = "Send only this";
      const writeId = "88809b7e-3c90-4ce8-9d8b-5ba58fbf78a1";
      store.updateChatDraft(first, { text: older, expectedRevision: 0 });
      store.updateChatDraft(first, {
        text: `${older}\n\n${typed}`,
        expectedRevision: 1,
        composerWrite: { id: writeId, retainedChars: older.length },
      });
      const admitted = store.admitChatTurn(
        "turn",
        {
          chatId: first,
          role: "user",
          content: typed,
          timestamp: 100,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
        { identityContent: typed, draftSubmission: { revision: 2, writeId } },
      );
      if (admitted.kind !== "admitted") throw new Error("Fixture turn not admitted");
      if (state === "completed") {
        const answer = store.createTurnAssistant(admitted.userMessage.id, {
          chatId: first,
          role: "assistant",
          content: "Answer",
          timestamp: 101,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        });
        expect(store.completeChatTurn(first, "turn", typed, answer.id).kind).toBe("completed");
      }
      expect(store.readChatDraft(first).text).toBe(older);
    },
  );

  it.each(["send-prefix", "edit-prefix"] as const)(
    "preserves the pending submitted suffix when another browser can %s",
    (action) => {
      const { store, first } = fixture();
      const typed = "Recover this failed question";
      const older = "Previously held text";
      const writeId = "88809b7e-3c90-4ce8-9d8b-5ba58fbf78a1";
      const admission = {
        chatId: first,
        role: "user",
        timestamp: 100,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      } as const;
      store.updateChatDraft(first, { text: older, expectedRevision: 0 });
      store.updateChatDraft(first, {
        text: `${older}\n\n${typed}`,
        expectedRevision: 1,
        composerWrite: { id: writeId, retainedChars: older.length },
      });
      store.admitChatTurn(
        "first",
        { ...admission, content: typed },
        { identityContent: typed, draftSubmission: { writeId } },
      );
      expect(store.readChatDraft(first)).toMatchObject({ text: older, revision: 2 });
      if (action === "send-prefix") {
        store.admitChatTurn(
          "second",
          { ...admission, content: older },
          { identityContent: older, draftSubmission: { revision: 2 } },
        );
        store.failChatTurn(first, "second", "cancelled");
        expect(store.readChatDraft(first).text).toBe("");
      } else {
        store.updateChatDraft(first, { text: "New unsent draft", expectedRevision: 2 });
        expect(store.readChatDraft(first).text).toBe("New unsent draft");
      }
      store.failChatTurn(first, "first", "failed");
      if (action === "edit-prefix") {
        expect(store.readChatDraft(first).text).toBe("New unsent draft");
        store.updateChatDraft(first, { text: "", expectedRevision: 3 });
      }
      expect(store.readChatDraft(first).text).toBe(typed);
      expect(() => store.updateChatDraft(first, { text: "", expectedRevision: 2 })).toThrow(
        /stale/u,
      );
    },
  );

  it.each([false, true])(
    "protects the recovered draft from a stale edit (restart %s)",
    (restart) => {
      const directory = mkdtempSync(join(tmpdir(), "keiko-draft-"));
      directories.push(directory);
      const path = join(directory, "ui.sqlite");
      let store = createNodeUiStore(path);
      stores.push(store);
      const project = store.createProject(process.cwd());
      const chat = store.createChat(project.path, "Draft", "model");
      const content = "The question to recover";
      const saved = store.updateChatDraft(chat.id, { text: content, expectedRevision: 0 });
      const admission = {
        chatId: chat.id,
        role: "user",
        content,
        timestamp: 100,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      } as const;
      store.admitChatTurn("turn", admission, {
        identityContent: content,
        draftSubmission: { revision: saved.revision },
      });
      const projected = store.readChatDraft(chat.id);
      expect(projected.text).toBe("");

      if (restart) {
        store.close();
        stores.pop();
        store = createNodeUiStore(path);
        stores.push(store);
      } else {
        store.failChatTurn(chat.id, "turn", "failed");
      }

      expect(() =>
        store.updateChatDraft(chat.id, {
          text: "The other window's edit",
          expectedRevision: projected.revision,
        }),
      ).toThrow(/stale/u);
      expect(store.readChatDraft(chat.id)).toMatchObject({
        text: content,
        revision: projected.revision + 1,
      });
      expect(store.admitChatTurn("turn", admission, { identityContent: content }).kind).toBe(
        "admitted",
      );
      expect(store.readChatDraft(chat.id).text).toBe("");
      store.failChatTurn(chat.id, "turn", "cancelled");
      expect(store.readChatDraft(chat.id).text).toBe("");
    },
  );

  it("does not resurrect a retained prefix accepted before a delayed combined save", () => {
    const { store, first } = fixture();
    const older = "Previously held text";
    const typed = "Independent question";
    const writeId = "88809b7e-3c90-4ce8-9d8b-5ba58fbf78a1";
    const admission = {
      chatId: first,
      role: "user",
      timestamp: 100,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    } as const;
    store.updateChatDraft(first, { text: older, expectedRevision: 0 });
    store.admitChatTurn(
      "first",
      { ...admission, content: typed },
      { identityContent: typed, draftSubmission: { writeId } },
    );
    store.admitChatTurn(
      "second",
      { ...admission, content: older },
      { identityContent: older, draftSubmission: { revision: 1 } },
    );
    store.failChatTurn(first, "second", "cancelled");
    store.updateChatDraft(first, {
      text: `${older}\n\n${typed}`,
      expectedRevision: 1,
      composerWrite: { id: writeId, retainedChars: older.length },
    });
    expect(store.readChatDraft(first).text).toBe("");
    store.failChatTurn(first, "first", "failed");
    expect(store.readChatDraft(first).text).toBe(typed);
  });

  it("bounds both UTF-8 bytes and code units and validates revisions", () => {
    const { store, first } = fixture();
    expect(
      store.updateChatDraft(first, { text: "a".repeat(256_000), expectedRevision: 0 }).revision,
    ).toBe(1);
    for (const text of ["a".repeat(256_001), "😀".repeat(64_001)]) {
      expect(() => store.updateChatDraft(first, { text, expectedRevision: 1 })).toThrow(/limit/u);
    }
    for (const expectedRevision of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
      expect(() => store.updateChatDraft(first, { text: "", expectedRevision })).toThrow(
        /revision/u,
      );
    }
    expect(() => store.updateChatDraft("missing", { text: "", expectedRevision: 0 })).toThrow(
      /not found/u,
    );
  });
});

describe("private Coding Workbench drafts", () => {
  it("restores the Workbench draft after reopening the store", () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-workbench-draft-"));
    directories.push(directory);
    const path = join(directory, "ui.sqlite");
    const initial = createNodeUiStore(path);
    initial.updateCodingWorkbenchDraft("coding", {
      text: "Synthetic task intent",
      expectedRevision: 0,
    });
    initial.close();
    const reopened = createNodeUiStore(path);
    stores.push(reopened);
    expect(reopened.readCodingWorkbenchDraft("coding")).toEqual({
      text: "Synthetic task intent",
      revision: 1,
    });
  });

  it("rejects stale writes, keeps a clear tombstone and refuses foreign keys", () => {
    const store = createInMemoryUiStore();
    stores.push(store);
    const windowId = "coding";
    store.updateCodingWorkbenchDraft(windowId, { text: "First", expectedRevision: 0 });
    expect(() =>
      store.updateCodingWorkbenchDraft(windowId, { text: "Stale", expectedRevision: 0 }),
    ).toThrow(/stale/u);
    expect(store.updateCodingWorkbenchDraft(windowId, { text: "", expectedRevision: 1 })).toEqual({
      text: "",
      revision: 2,
    });
    for (const foreign of [
      "chat-mabc12",
      "coding-workbench-mabc12",
      "coding-",
      "coding-mabc12",
      "../coding",
      "coding/",
      "Coding",
      " coding",
      "",
    ]) {
      expect(() => store.readCodingWorkbenchDraft(foreign)).toThrow(/not found/iu);
      expect(() =>
        store.updateCodingWorkbenchDraft(foreign, { text: "x", expectedRevision: 0 }),
      ).toThrow(/not found/iu);
    }
  });
});
