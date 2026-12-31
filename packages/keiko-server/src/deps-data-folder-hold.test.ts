// A second Keiko on the same data folder used to settle the first one's open answer as interrupted.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import type { BuildHandlerDepsOptions } from "./deps.js";
import { buildUiHandlerDeps } from "./deps.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { DATA_FOLDER_HOLD_SUFFIX, holdDataFolder, UI_DB_FILENAME } from "./store/index.js";

const roots: string[] = [];

afterEach(() => {
  resetServerLogger();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dataFolder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-data-folder-")));
  roots.push(root);
  return root;
}

function optionsFor(
  root: string,
  diagnostics: ServerDiagnosticRecord[] = [],
): BuildHandlerDepsOptions {
  return {
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    env: { KEIKO_STATE_DIR: join(root, "state"), KEIKO_UI_DATA_DIR: join(root, "state", "ui") },
    diagnostics: { record: (event) => diagnostics.push(event) },
  };
}

it("keeps the running Keiko's open answer when a second Keiko starts on the same data", async () => {
  const root = dataFolder();
  const project = join(root, "project");
  mkdirSync(project);
  const first = buildUiHandlerDeps(optionsFor(root));
  try {
    const { store: uiStore } = first;
    uiStore.createProject(project);
    const chat = uiStore.createChat(project, "Journey", "example-chat-model");
    uiStore.admitChatTurn("open-turn", {
      chatId: chat.id,
      role: "user",
      content: "A long journey",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const diagnostics: ServerDiagnosticRecord[] = [];
    expect(() => buildUiHandlerDeps(optionsFor(root, diagnostics))).toThrow(
      expect.objectContaining({ code: "DATA_FOLDER_IN_USE" }),
    );
    expect(diagnostics).toEqual([expect.objectContaining({ source: "deps.holdDataFolder" })]);
    expect(uiStore.inspectChatTurn(chat.id, "open-turn", "A long journey").kind).toBe(
      "in-progress",
    );
  } finally {
    await first.dispose?.();
  }
}, 30_000);

it("frees the data folder when Keiko ends, and when its start fails after taking it", async () => {
  const root = dataFolder();
  await buildUiHandlerDeps(optionsFor(root)).dispose?.();
  // A configuration file that cannot be used ends the composition after the hold was taken.
  const broken = {
    ...optionsFor(root),
    get initialProjectPath(): string {
      throw new Error("synthetic composition failure");
    },
  };
  expect(() => buildUiHandlerDeps(broken)).toThrow("synthetic composition failure");
  await buildUiHandlerDeps(optionsFor(root)).dispose?.();
}, 30_000);

it("is refused while another process has the data, and free again once that process is killed", async () => {
  const databasePath = join(dataFolder(), UI_DB_FILENAME);
  const other = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       process.stdout.write("held");
       setInterval(() => db.isOpen, 1000);`,
      `${databasePath}${DATA_FOLDER_HOLD_SUFFIX}`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const ended = once(other, "exit");
  try {
    await once(other.stdout, "data");
    expect(() => holdDataFolder(databasePath, undefined, 0)).toThrow(
      expect.objectContaining({ code: "DATA_FOLDER_IN_USE" }),
    );
    expect(existsSync(databasePath)).toBe(false);
  } finally {
    other.kill("SIGKILL");
    await ended;
  }
  const hold = holdDataFolder(databasePath, undefined, 0);
  hold.release();
  hold.release();
  expect(() => {
    holdDataFolder(databasePath, undefined, 0).release();
  }).not.toThrow();
});

it("waits for a Keiko that is just closing", async () => {
  const databasePath = join(dataFolder(), UI_DB_FILENAME);
  const closing = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       process.stdin.once("data", () => setTimeout(() => process.exit(0), 150));
       process.stdout.write("held");`,
      `${databasePath}${DATA_FOLDER_HOLD_SUFFIX}`,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const ended = once(closing, "exit");
  await once(closing.stdout, "data");
  closing.stdin.write("close");
  const hold = holdDataFolder(databasePath, undefined, 30_000);
  expect(() => holdDataFolder(databasePath, undefined, 0)).toThrow();
  hold.release();
  await ended;
});
