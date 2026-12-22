import type { DatabaseSync } from "node:sqlite";
import type { ApplyDeps } from "@oscharko-dev/keiko-tools";
import { withImmediateTransaction } from "./transaction.js";

type Store = NonNullable<ApplyDeps["cleanupStore"]>;
type Receipt = ReturnType<Store["pending"]>[number];

// Committed originals and failed Windows staging pairs have disjoint scopes and different
// ownership checks. A crash before this transaction leaves unknown files for review.
// A crash after unlinking leaves an idempotent absent-file check.
export function createPatchCleanupStore(db: DatabaseSync): Store {
  return {
    remember(batch): void {
      withImmediateTransaction(db, () => {
        const insert = db.prepare(
          "INSERT INTO coding_patch_cleanup (cleanup_id,scope,identity_digest,content_digest) VALUES (?,?,?,?)",
        );
        for (const item of batch)
          insert.run(item.token, item.scope, item.identityDigest, item.contentDigest);
      });
    },
    pending(scope): readonly Receipt[] {
      const page = db
        .prepare(
          "SELECT cleanup_id AS token, identity_digest, content_digest FROM coding_patch_cleanup WHERE scope = ? ORDER BY position LIMIT 65",
        )
        .all(scope)
        .map(({ token, identity_digest: identityDigest, content_digest: contentDigest }) => {
          if (
            typeof token !== "string" ||
            typeof identityDigest !== "string" ||
            typeof contentDigest !== "string"
          )
            throw new Error("invalid patch cleanup record");
          return { token, scope, identityDigest, contentDigest };
        });
      if (page.length <= 64) return page;
      // Rotate a full page to the tail before the filesystem work. Even a crash with a
      // permanently locked first page cannot hide a later committed original indefinitely.
      page.pop();
      withImmediateTransaction(db, () => {
        const rotate = db.prepare(
          "UPDATE coding_patch_cleanup SET position = (SELECT MAX(position) + 1 FROM coding_patch_cleanup) WHERE cleanup_id = ?",
        );
        for (const item of page) rotate.run(item.token);
      });
      return page;
    },
    forget(tokens): void {
      withImmediateTransaction(db, () => {
        const remove = db.prepare("DELETE FROM coding_patch_cleanup WHERE cleanup_id = ?");
        for (const token of tokens) remove.run(token);
      });
    },
  };
}
