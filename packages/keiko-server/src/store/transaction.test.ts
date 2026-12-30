import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { afterCommit, withImmediateTransaction } from "./transaction.js";

describe("nested store transactions", () => {
  it("rolls back a failed inner write while allowing the caller to finish its transaction", () => {
    using db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE records (id TEXT PRIMARY KEY)");
    const published: string[] = [];
    withImmediateTransaction(db, () => {
      db.exec("INSERT INTO records VALUES ('outer-before')");
      afterCommit(db, () => published.push("outer-before"));
      expect(() =>
        withImmediateTransaction(db, () => {
          db.exec("INSERT INTO records VALUES ('inner')");
          afterCommit(db, () => published.push("inner"));
          throw new TypeError("Rejected inner write");
        }),
      ).toThrow("Rejected inner write");
      expect(db.isTransaction).toBe(true);
      db.exec("INSERT INTO records VALUES ('outer-after')");
      afterCommit(db, () => published.push("outer-after"));
    });
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("SELECT id FROM records ORDER BY id").all()).toEqual([
      { id: "outer-after" },
      { id: "outer-before" },
    ]);
    expect(published).toEqual(["outer-before", "outer-after"]);
  });

  it("rolls back successful nested writes when the caller fails", () => {
    using db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE records (id TEXT PRIMARY KEY)");
    expect(() =>
      withImmediateTransaction(db, () => {
        withImmediateTransaction(db, () => {
          db.exec("INSERT INTO records VALUES ('inner')");
        });
        throw new TypeError("Rejected outer write");
      }),
    ).toThrow("Rejected outer write");
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("SELECT id FROM records").all()).toEqual([]);
  });

  it("runs no queued effect after SQLite ended the whole transaction inside a caught inner write", () => {
    using db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE records (id TEXT PRIMARY KEY);
 CREATE TRIGGER refuse BEFORE INSERT ON records WHEN NEW.id='inner'
 BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END`);
    const published: string[] = [];
    expect(() => {
      withImmediateTransaction(db, () => {
        afterCommit(db, () => {
          published.push("outer");
        });
        expect(() => {
          withImmediateTransaction(db, () => {
            db.exec("INSERT INTO records VALUES ('inner')");
          });
        }).toThrow("disk full");
        // The operation carries on: its next write is a transaction of its own.
        withImmediateTransaction(db, () => {
          db.exec("SELECT 1");
        });
      });
    }).toThrow("no transaction is active");
    expect(published).toEqual([]);
  });

  it("isolates a fresh write after a caught statement rolls back the outer transaction", () => {
    using db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE records (id TEXT PRIMARY KEY)");
    const published: string[] = [];
    expect(() => {
      withImmediateTransaction(db, () => {
        db.exec("INSERT INTO records VALUES ('old')");
        afterCommit(db, () => published.push("old"));
        expect(() => {
          db.exec("INSERT OR ROLLBACK INTO records VALUES ('old')");
        }).toThrow("UNIQUE constraint failed");
        expect(db.isTransaction).toBe(false);
        withImmediateTransaction(db, () => {
          db.exec("INSERT INTO records VALUES ('new')");
          afterCommit(db, () => published.push("new"));
        });
      });
    }).toThrow("no transaction is active");
    expect(db.prepare("SELECT id FROM records").all()).toEqual([{ id: "new" }]);
    expect(published).toEqual(["new"]);
  });
});
