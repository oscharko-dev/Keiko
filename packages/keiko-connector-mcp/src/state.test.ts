import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  statSync,
  existsSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordStandalone } from "./activity.js";
import { DatabaseSync } from "node:sqlite";
import { InputError } from "./config.js";
import { openConnectorState } from "./state.js";

/** Every byte under the log folder, so a test sees what a check appended. */
function logText(directory: string): string {
  return readdirSync(directory, { withFileTypes: true })
    .map((entry) =>
      entry.isDirectory()
        ? logText(join(directory, entry.name))
        : readFileSync(join(directory, entry.name), "utf8"),
    )
    .join("\n");
}

function inDirectory(test: (directory: string) => void): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-connector-state-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The guidance a check of the directory refuses with; empty when the check passes. */
function checkGuidance(directory: string, connector: "jira" | "github"): string {
  try {
    openConnectorState(directory, connector, "check").close();
    return "";
  } catch (error) {
    if (error instanceof InputError) return error.guidance;
    throw error;
  }
}

async function inDirectoryAsync(test: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-connector-state-"));
  try {
    await test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each(["jira", "github"] as const)(
  "gives a %s state directory one connector and one writer",
  (connector) => {
    inDirectory((directory) => {
      const first = openConnectorState(directory, connector);
      try {
        expect(existsSync(join(directory, `${connector}.sqlite`))).toBe(true);
        expect(() => openConnectorState(directory, connector)).toThrow(/already in use/u);
      } finally {
        first.close();
      }
      const other = connector === "jira" ? "github" : "jira";
      expect(() => openConnectorState(directory, other)).toThrow(/separate state directory/u);
      expect(existsSync(join(directory, `${other}.sqlite`))).toBe(false);
      const reopened = openConnectorState(directory, connector);
      reopened.close();
      reopened.close();
    });
  },
);

const INSERT_MUTATION = `
  INSERT INTO chat_tool_mutations (
    invocation_id, chat_id, user_message_id, turn_ref, actor_id, authority_digest, action_digest,
    operation, source_kind, configuration_digest, server_name, tool_name, correlation_id,
    phase, outcome, protocol_outcome, created_at, updated_at, consumer_kind
  ) VALUES ('attempt','chat','message','turn','actor',hex(zeroblob(32)),hex(zeroblob(32)),
    'github.create-issue','configured-mcp',hex(zeroblob(32)),'keiko-github','github_write','correlation',
    'settled','succeeded','success',1,1,'chat');
  INSERT INTO chat_tool_github_receipts (invocation_id, native_effect_id) VALUES ('attempt', 19);
`;

const V3_RECEIPTS = `
  DROP TABLE chat_tool_github_receipts;
  CREATE TABLE chat_tool_github_receipts (
    invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE,
    native_effect_id INTEGER NOT NULL CHECK (native_effect_id BETWEEN 1 AND 9007199254740991)
  ) STRICT;
  PRAGMA user_version=3;
`;

it.each(["new", "v3"] as const)(
  "preserves and archives GitHub receipts in %s standalone state",
  (source) => {
    inDirectory((directory) => {
      const initial = openConnectorState(directory, "github");
      try {
        if (source === "v3") initial.db.exec(V3_RECEIPTS);
        initial.db.exec(INSERT_MUTATION);
      } finally {
        initial.close();
      }
      const state = openConnectorState(directory, "github");
      try {
        const { db } = state;
        expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
        const receipt = db.prepare("SELECT * FROM chat_tool_github_receipts");
        expect(receipt.get()).toEqual({
          invocation_id: "attempt",
          native_effect_id: 19,
          native_resource_number: null,
        });
        expect(() => {
          db.exec("UPDATE chat_tool_github_receipts SET native_resource_number=0");
        }).toThrow();
        db.exec(
          "UPDATE chat_tool_github_receipts SET native_resource_number=7; UPDATE chat_tool_mutations SET invocation_id='archived'",
        );
        expect(receipt.get()).toEqual({
          invocation_id: "archived",
          native_effect_id: 19,
          native_resource_number: 7,
        });
        db.exec("DELETE FROM chat_tool_mutations");
        expect(receipt.get()).toBeUndefined();
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        state.close();
      }
    });
  },
);

it("preserves an earlier unpublished shared database while refusing the directory", () => {
  inDirectory((directory) => {
    const path = join(directory, "standalone-connector.sqlite");
    writeFileSync(path, "synthetic earlier journal", { mode: 0o600 });
    expect(() => openConnectorState(directory, "jira")).toThrow(/unsupported version/u);
    expect(() => openConnectorState(directory, "github")).toThrow(/unsupported version/u);
    expect(readFileSync(path, "utf8")).toBe("synthetic earlier journal");
  });
});

it.skipIf(process.platform === "win32")(
  "refuses shared directory permissions before opening a database",
  () => {
    inDirectory((directory) => {
      chmodSync(directory, 0o755);
      expect(() => openConnectorState(directory, "jira")).toThrow(/owner-private/u);
      expect(existsSync(join(directory, "state-writer.sqlite"))).toBe(false);
    });
  },
);

// `--check` runs while the same server is up: it must never take the exclusive state lock, and it
// must never start a second writer that could change what the running server owns (#4659).
it.each(["jira", "github"] as const)(
  "lets a %s check run beside a running server without taking its lock or touching its state",
  (connector) => {
    inDirectory((directory) => {
      const server = openConnectorState(directory, connector);
      try {
        const databaseBefore = readFileSync(join(directory, `${connector}.sqlite`));
        const logsBefore = existsSync(join(directory, "logs"));
        const check = openConnectorState(directory, connector, "check");
        try {
          expect(check.db.prepare("SELECT count(*) AS n FROM chat_tool_mutations").get()?.n).toBe(
            0,
          );
          recordStandalone(check.log, connector, "check-correlation", "startup", "ready", {
            mode: "check",
          });
        } finally {
          check.close();
        }
        // The check is gone and the running server still owns the directory.
        expect(() => openConnectorState(directory, connector)).toThrow(/already in use/u);
        expect(readFileSync(join(directory, `${connector}.sqlite`))).toEqual(databaseBefore);
        expect(logsBefore).toBe(true);
        expect(logText(join(directory, "logs"))).toContain("connector.standalone.lifecycle");
      } finally {
        server.close();
      }
    });
  },
);

// #4659 review: a check took the exclusive writer lock whenever it was free, so a running check
// stopped the server from starting ("already in use"). A check never holds the lock.
it.each(["jira", "github"] as const)(
  "lets a %s server start while a check is open, and a check start beside the server",
  (connector) => {
    inDirectory((directory) => {
      const check = openConnectorState(directory, connector, "check");
      try {
        expect(existsSync(join(directory, `${connector}.sqlite`))).toBe(false);
        const server = openConnectorState(directory, connector);
        try {
          const second = openConnectorState(directory, connector, "check");
          second.close();
          expect(() => openConnectorState(directory, connector)).toThrow(/already in use/u);
        } finally {
          server.close();
        }
      } finally {
        check.close();
      }
      openConnectorState(directory, connector).close();
    });
  },
);

it("still refuses a second server start while a server holds the directory", () => {
  inDirectory((directory) => {
    const server = openConnectorState(directory, "github");
    try {
      expect(() => openConnectorState(directory, "github")).toThrow(/already in use/u);
    } finally {
      server.close();
    }
  });
});

it("rejects a check against the other connector's state directory like a server does", () => {
  inDirectory((directory) => {
    openConnectorState(directory, "jira").close();
    expect(() => openConnectorState(directory, "github", "check")).toThrow(
      /separate state directory/u,
    );
  });
});

// #4659 review: a check built an empty in-memory schema and never looked at the real database, so a
// damaged file or an unsupported version passed and `serve` then failed.
describe.each(["jira", "github"] as const)(
  "a %s check validates an existing state file",
  (connector) => {
    it("fails on a damaged file", () => {
      inDirectory((directory) => {
        writeFileSync(join(directory, `${connector}.sqlite`), "this is not a database".repeat(40), {
          mode: 0o600,
        });
        expect(() => openConnectorState(directory, connector, "check")).toThrow(
          /cannot be opened/u,
        );
      });
    });

    it("fails on an unsupported schema version", () => {
      inDirectory((directory) => {
        const path = join(directory, `${connector}.sqlite`);
        const db = new DatabaseSync(path);
        db.exec("CREATE TABLE t (a INTEGER); PRAGMA user_version=9");
        db.close();
        expect(() => openConnectorState(directory, connector, "check")).toThrow(
          /unsupported version/u,
        );
      });
    });

    it("passes on a valid database and leaves its bytes and mtime untouched", () => {
      inDirectory((directory) => {
        openConnectorState(directory, connector).close();
        const path = join(directory, `${connector}.sqlite`);
        const bytes = readFileSync(path);
        const mtime = statSync(path).mtimeMs;
        openConnectorState(directory, connector, "check").close();
        expect(readFileSync(path)).toEqual(bytes);
        expect(statSync(path).mtimeMs).toBe(mtime);
      });
    });

    // #4659 review: the read-only check had no busy timeout, so a check beside a server's write
    // failed, and it advised removing a database whose journal guards against replayed writes.
    it("waits for a running write instead of refusing the database", async () => {
      await inDirectoryAsync(async (directory) => {
        openConnectorState(directory, connector).close();
        const path = join(directory, `${connector}.sqlite`);
        const writer = spawn(
          process.execPath,
          [
            "-e",
            `const { DatabaseSync } = require("node:sqlite");
             const db = new DatabaseSync(process.argv[1]);
             db.exec("BEGIN EXCLUSIVE");
             process.stdout.write("held\\n");
             Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
             db.exec("COMMIT");
             db.close();`,
            path,
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        const exited = new Promise<number | null>((resolve) => writer.once("exit", resolve));
        try {
          await new Promise<void>((resolve, reject) => {
            writer.stdout.once("data", () => {
              resolve();
            });
            writer.once("exit", () => {
              reject(new Error("the writer ended before it held the lock"));
            });
          });
          expect(() => {
            openConnectorState(directory, connector, "check").close();
          }).not.toThrow();
        } finally {
          writer.kill();
          await exited;
        }
      });
    });

    it("says the database is busy, never to remove it, while a write stays held", () => {
      inDirectory((directory) => {
        openConnectorState(directory, connector).close();
        const writer = new DatabaseSync(join(directory, `${connector}.sqlite`));
        writer.exec("BEGIN EXCLUSIVE");
        try {
          const guidance = checkGuidance(directory, connector);
          expect(guidance).toMatch(/busy with a write/u);
          expect(guidance).not.toMatch(/remove/u);
        } finally {
          writer.exec("ROLLBACK");
          writer.close();
        }
      });
    });

    it("names an unfinished write that the next start completes, and keeps the file", () => {
      inDirectory((directory) => {
        const source = join(directory, "source");
        const target = join(directory, "target");
        mkdirSync(source, { mode: 0o700 });
        mkdirSync(target, { mode: 0o700 });
        openConnectorState(source, connector).close();
        const sourcePath = join(source, `${connector}.sqlite`);
        const writer = new DatabaseSync(sourcePath);
        writer.exec("PRAGMA cache_size=1; BEGIN; CREATE TABLE spill (a BLOB);");
        writer.exec("INSERT INTO spill VALUES (randomblob(400000)), (randomblob(400000))");
        // A copy taken mid-write is what a crash leaves: the database and its hot journal.
        const targetPath = join(target, `${connector}.sqlite`);
        copyFileSync(sourcePath, targetPath);
        copyFileSync(`${sourcePath}-journal`, `${targetPath}-journal`);
        writer.exec("ROLLBACK");
        writer.close();
        const guidance = checkGuidance(target, connector);
        expect(guidance).toMatch(/unfinished write/u);
        expect(guidance).not.toMatch(/remove/u);
        expect(existsSync(`${targetPath}-journal`)).toBe(true);
        openConnectorState(target, connector).close();
        expect(() => {
          openConnectorState(target, connector, "check").close();
        }).not.toThrow();
      });
    });

    it("passes on an absent database and creates no file", () => {
      inDirectory((directory) => {
        openConnectorState(directory, connector, "check").close();
        expect(existsSync(join(directory, `${connector}.sqlite`))).toBe(false);
      });
    });
  },
);
