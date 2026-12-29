import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskHumanOwner, type AskHumanStore } from "@oscharko-dev/keiko-ask-human";
import {
  ASK_HUMAN_SCENARIOS,
  ASK_HUMAN_STORE_CHECKS,
  runAskHumanScenario,
} from "@oscharko-dev/keiko-ask-human/scenarios";
import { expect, it } from "vitest";
import { openNodeUiDatabase } from "../store/db.js";
import { createUiAskHumanStore } from "./store.js";

function state(): {
  current: AskHumanStore;
  reopen: () => Promise<AskHumanStore>;
  close: () => void;
} {
  const directory = mkdtempSync(join(tmpdir(), "keiko-ui-ask-human-"));
  const database = join(directory, "ui.sqlite");
  let db = openNodeUiDatabase(database);
  let store = createUiAskHumanStore(db);
  return {
    get current(): AskHumanStore {
      return store;
    },
    reopen(): Promise<AskHumanStore> {
      db.close();
      db = openNodeUiDatabase(database);
      store = createUiAskHumanStore(db);
      return Promise.resolve(store);
    },
    close(): void {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

it.each(ASK_HUMAN_STORE_CHECKS)("UI database store contract: $name", async (check) => {
  const disk = state();
  try {
    await check.run({
      emptyStore: () => Promise.resolve(disk.current),
      reopen: () => disk.reopen(),
    });
  } finally {
    disk.close();
  }
});

it.each(ASK_HUMAN_SCENARIOS)("UI database owner scenario: $name", async (scenario) => {
  const disk = state();
  try {
    await runAskHumanScenario(
      {
        createOwner: (ports) =>
          Promise.resolve(createAskHumanOwner({ store: disk.current, ...ports })),
        restart: async (): Promise<void> => {
          await disk.reopen();
        },
      },
      scenario,
    );
  } finally {
    disk.close();
  }
});

it("checks Settings authority under the SQLite write lock before changing the preference", () => {
  const db = openNodeUiDatabase(":memory:");
  try {
    const store = createUiAskHumanStore(db);
    const held: boolean[] = [];
    expect(
      store.writeEnabled(false, () => {
        held.push(db.isTransaction);
        return false;
      }),
    ).toBe(false);
    expect(held).toEqual([true]);
    expect(store.readEnabled()).toBe(true);
    expect(
      store.writeEnabled(false, () => {
        held.push(db.isTransaction);
        return true;
      }),
    ).toBe(true);
    expect(held).toEqual([true, true]);
    expect(store.readEnabled()).toBe(false);
  } finally {
    db.close();
  }
});
