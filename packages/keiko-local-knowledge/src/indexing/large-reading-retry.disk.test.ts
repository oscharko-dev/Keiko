import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { freshStore } from "../_support.js";
import { startLargeReading } from "./large-reading-retry.js";
import { seedCapsuleSourceAndDocument } from "./_support.js";

const interruptedWrite = `
import { DatabaseSync } from "node:sqlite";
const [storeUrl, retryUrl, dbPath, scope] = process.argv.slice(1);
const { openKnowledgeStore } = await import(storeUrl);
const { startLargeReading } = await import(retryUrl);
const store = openKnowledgeStore({ dbPath });
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (sql === "COMMIT") process.exit(86);
  return exec.call(this, sql);
};
startLargeReading({ ...JSON.parse(scope), store }, { maxRetryCount: 3 });
`;

describe("a process exit while writing the large-reading count", () => {
  it.each([false, true])("preserves the prior receipt when one exists (%s)", (hasPriorStart) => {
    const { store, cleanup } = freshStore();
    try {
      const { capsuleId, documentId } = seedCapsuleSourceAndDocument(store);
      const fingerprint = { sourceContentHash: "a".repeat(64), parserVersion: "progressive-pdf@3" };
      const scope = { capsuleId, documentId, fingerprint };
      const { db } = store._internal;
      const file = String(db.prepare("PRAGMA database_list").get()?.file);
      const receipt = (): unknown =>
        db.prepare("SELECT message FROM parser_diagnostics WHERE code = 'READ_STARTED'").get();
      if (hasPriorStart) {
        expect(
          startLargeReading({ ...scope, store }, { signal: undefined, maxRetryCount: 3 }).kind,
        ).toBe("started");
      }
      const before = receipt();
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          interruptedWrite,
          new URL("../../dist/store.js", import.meta.url).href,
          new URL("../../dist/indexing/large-reading-retry.js", import.meta.url).href,
          file,
          JSON.stringify(scope),
        ],
        { encoding: "utf8" },
      );
      expect(child.status, child.stderr).toBe(86);
      expect(receipt()).toEqual(before);
      expect(db.isTransaction).toBe(false);
    } finally {
      cleanup();
    }
  });
});
