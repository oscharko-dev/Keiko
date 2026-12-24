// Production compare-and-set protocol over local persisted refs. A second publisher opens
// the database independently. No branch or tag is created in the product checkout.
import { DatabaseSync } from "node:sqlite";
import { reserveStableNpmPublication } from "../../../lib/release-candidate.mjs";
import { requireProof } from "../workbench/evidence.mjs";

const REPOSITORY = "local/visibility";
const EMPTY = "0".repeat(40);
const result = (value) => ({ status: 0, stdout: JSON.stringify(value) });

function oid(db, name) {
  return db.prepare("SELECT oid FROM refs WHERE name=?").get(name)?.oid ?? EMPTY;
}

function mutate(db, body) {
  const { clientMutationId, refUpdates } = JSON.parse(body).variables.input;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (refUpdates.some(({ name, beforeOid }) => oid(db, name) !== beforeOid)) {
      db.exec("ROLLBACK");
      return { status: 1 };
    }
    const write = db.prepare("INSERT OR REPLACE INTO refs(name,oid) VALUES(?,?)");
    for (const { name, afterOid } of refUpdates) write.run(name, afterOid);
    db.exec("COMMIT");
    return result({ data: { updateRefs: { clientMutationId } } });
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function transport(db, args, input) {
  const [command, path] = args;
  const base = "repos/" + REPOSITORY;
  requireProof(command === "api", "ref operation");
  if (path === "graphql") return mutate(db, input);
  if (path === base) return result({ full_name: REPOSITORY, node_id: "local" });
  const prefix = base + "/git/ref/";
  requireProof(path.startsWith(prefix), "ref read");
  const ref = "refs/" + path.slice(prefix.length);
  const sha = oid(db, ref);
  return sha === EMPTY
    ? { status: 1, stderr: "HTTP 404" }
    : result({ ref, object: { type: "commit", sha } });
}

export function reservation(commit, version, action) {
  const db = new DatabaseSync("reservation.sqlite");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS refs(name TEXT PRIMARY KEY, oid TEXT NOT NULL)");
    const claim = reserveStableNpmPublication({
      repository: REPOSITORY,
      tag: "v" + version,
      commit,
      updatesLatest: true,
      runGh: (args, { input }) => transport(db, args, input),
    });
    return action(claim);
  } finally {
    db.close();
  }
}
