import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  chatStateDatabase,
  requireContinuableChatState,
  retainedChatStateDatabase,
} from "../testing/jira-chat-lab/chat-state-database.mjs";

let state;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "keiko-chat-state-"));
});
afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});

it("reads an earlier state in place, but does not continue it", () => {
  writeFileSync(join(state, "ui.db"), "");
  expect(retainedChatStateDatabase(state)).toBe(join(state, "ui.db"));
  expect(() => {
    requireContinuableChatState(state);
  }).toThrow("earlier lab version");
});

it("continues a state whose database has its own folder", () => {
  const database = chatStateDatabase(state);
  mkdirSync(dirname(database));
  writeFileSync(database, "");
  expect(retainedChatStateDatabase(state)).toBe(database);
  expect(() => {
    requireContinuableChatState(state);
  }).not.toThrow();
});
