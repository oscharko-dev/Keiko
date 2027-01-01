import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import ts from "typescript";

const [root, files, version, phase, ...blocked] = process.argv.slice(2);
const step = phase === "restore" ? 1 : ["create", "upgrade", "rollback", "resume"].indexOf(phase);
assert.ok(step >= 0);
let expectedWrites = step;
const packages = join(root, "packages");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (step === 0 || step === 2) assert.equal(manifest.version, version);
const scope = manifest.name.split("/")[0];

function sourceUrl(path) {
  return { shortCircuit: true, url: pathToFileURL(path).href };
}

// Resolve each release's own exports. Never fall back to a current workspace build.
function workspace(specifier) {
  const [, name, ...rest] = specifier.split("/");
  const directory = join(packages, name);
  const metadata = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const entry = rest.length ? "./" + rest.join("/") : ".";
  const target = metadata.exports?.[entry] ?? (entry === "." ? metadata.main : undefined);
  const path = typeof target === "string" ? target : (target?.import ?? target?.default);
  assert.ok(path, specifier);
  return sourceUrl(join(directory, path.replace("./dist/", "./src/").replace(/\.js$/u, ".ts")));
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(scope + "/")) return workspace(specifier);
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      const file = fileURLToPath(new URL(specifier, context.parentURL));
      if (file.startsWith(packages) && existsSync(file.slice(0, -3) + ".ts")) {
        return sourceUrl(file.slice(0, -3) + ".ts");
      }
    }
    if (!specifier.startsWith(".") && !specifier.startsWith("file:")) {
      return next(specifier, { ...context, parentURL: import.meta.url });
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".ts")) return next(url, context);
    const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    }).outputText;
    return { shortCircuit: true, format: "module", source };
  },
});

function load(module) {
  return import(pathToFileURL(join(packages, "keiko-" + module + ".ts")).href);
}

function advance(db, select, insert) {
  assert.equal(db.prepare(select).get().count, expectedWrites);
  db.prepare(insert).run(phase);
}

async function ui(path) {
  const { openNodeUiDatabase } = await load("server/src/store/db");
  using db = openNodeUiDatabase(path);
  if (phase === "upgrade") {
    db.exec(
      "INSERT INTO coding_native_checks(checkout_digest,reservation,run_id,host_uptime,owner_pid) VALUES (printf('%064d',1),printf('%036d',1),'fixture',0,42)",
    );
    db.exec("INSERT INTO ask_human_settings VALUES (1,1)");
  }
  if (step === 3) {
    assert.equal(db.prepare("SELECT owner_pid FROM coding_native_checks").get()?.owner_pid, 42);
    assert.equal(db.prepare("SELECT enabled FROM ask_human_settings").get()?.enabled, 1);
  }
  advance(
    db,
    "SELECT count(*) AS count FROM projects",
    "INSERT INTO projects(path,name,created_at,last_opened_at) VALUES (?, 'fixture',1,1)",
  );
}

async function memory(path) {
  const { openMemoryDatabase } = await load("memory-vault/src/db");
  // Only metadata is seeded. A request for content encryption must fail.
  const cipher = new Proxy(
    {},
    {
      get() {
        throw new Error("Unexpected content access");
      },
    },
  );
  using db = openMemoryDatabase(path, cipher);
  advance(
    db,
    "SELECT count(*) AS count FROM memory_tombstones",
    "INSERT INTO memory_tombstones(id,memory_id,scope_kind,scope_coordinate,type,forgotten_at,forgetter_surface) VALUES (?, 'fixture','global','','fact',1,'chat')",
  );
}

async function knowledge(dbPath) {
  const { openKnowledgeStore } = await load("local-knowledge/src/store");
  const { seedCapsuleWithVectors, searchVectorsForScope, scriptedAdapter } = await load(
    "local-knowledge/src/retrieval/_support",
  );
  const store = openKnowledgeStore({ dbPath });
  try {
    const text = "synthetic orchard saffron telescope";
    const capsuleId = "rollback";
    if (step === 0)
      await seedCapsuleWithVectors(store, {
        capsuleId,
        text,
        chunkingOptions: { minTokens: 0, maxTokens: 400, overlapTokens: 0 },
      });
    const result = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [capsuleId] },
      text,
      { topK: 1 },
    );
    assert.equal(result.diagnostics.denseIndex, "available");
    assert.equal(result.references[0]?.citation.documentId, "doc-1");
    assert.equal(
      store._internal.db.prepare("SELECT count(*) AS count FROM vectors").get().count,
      1,
    );
  } finally {
    store.close();
  }
}

async function spend(path) {
  const { ModelSpendStore } = await load("server/src/store/model-spend");
  const ledger = new ModelSpendStore(path, 10);
  try {
    assert.equal(ledger.reconciliation.chargedNanoUsd, expectedWrites);
    assert.ok(ledger.reserve(1));
  } finally {
    ledger.close();
  }
}

async function connector(directory, name) {
  const { openConnectorState } = await load("connector-mcp/src/state");
  const state = openConnectorState(directory, name);
  try {
    advance(
      state.db,
      "SELECT count(*) AS count FROM connector_drafts",
      "INSERT INTO connector_drafts(id,owner,bytes,last_used_at,digest,draft) VALUES (?,'fixture',2,1,'fixture','{}')",
    );
  } finally {
    state.close();
  }
}

async function ask(directory) {
  const { openAskHumanDatabase } = await load("ask-human-mcp/src/database");
  using db = openAskHumanDatabase(directory);
  advance(
    db,
    "SELECT count(*) AS count FROM runs",
    "INSERT INTO runs(surface,run_id,revision,record) VALUES ('fixture',?,1,'{}')",
  );
}

// Recognize only the pinned openers' explicit schema refusals. Corruption,
// import failures, missing rows and failed writes always fail the check.
function refusesSchema(error) {
  if (error?.code === "UI_STORE_SCHEMA_NEWER") return true;
  return (
    error instanceof Error &&
    (error.message.includes("is newer than this binary supports") ||
      error.message === "The standalone state database uses an unsupported version." ||
      error.message ===
        "This Ask Human state uses an unsupported schema. Use a new private state folder.")
  );
}

async function probe(path, open) {
  try {
    await open(path);
    return "PASS";
  } catch (error) {
    if (phase === "rollback" && refusesSchema(error)) return "LOCKED";
    throw error;
  }
}

async function check(file, open) {
  const path = join(files, file);
  try {
    assert.equal(existsSync(path), step !== 0);
    expectedWrites = phase === "resume" && blocked.includes(file) ? step - 1 : step;
    const outcome = await probe(path, open);
    using db = new DatabaseSync(path, { readOnly: true });
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    console.log(
      outcome,
      version,
      phase,
      file,
      db.prepare("PRAGMA user_version").get().user_version,
    );
  } catch (error) {
    console.error("FAIL", version, phase, file, error);
    process.exitCode = 1;
  }
}

await check("keiko-ui.db", ui);
await check("keiko-memory.db", memory);
await check("capsules.db", knowledge);
await check("spend.db", spend);
for (const name of ["jira", "github"]) {
  await check(name + "/" + name + ".sqlite", () => connector(join(files, name), name));
}
if (version === "1.15.0") {
  const directory = join(files, "ask");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  await check("ask/ask-human.sqlite", () => ask(directory));
}
