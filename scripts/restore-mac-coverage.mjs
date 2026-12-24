#!/usr/bin/env node
// Puts the files of a coverage job our Mac has proven where the job would have written them
// (docs/qa/local-ci.md). Every byte is compared with the digest in the signed statement.
//
//   node scripts/restore-mac-coverage.mjs --check <registered job> --proof <commit>
//
// `<commit>` comes from the job `Mac coverage proof`, which verified its signature and everything it
// claims. A commit id names its content, so what is fetched here is what was verified there. Exit 1
// writes no answer, and the job then measures as always. Node built-ins only: nothing is installed yet.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { sha256, unpack } from "./lib/mac-proof/pack.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { coverageChecks, filesUnder } from "./verify-mac-coverage.mjs";
import { GIT, REGISTER_PATH } from "./verify-mac-proof.mjs";

const LARGEST_PACK = 256 * 1024 * 1024;
const TEMPORARY = "RUNNER_TEMP";

function gitIn(cwd) {
  return (args, input = "") =>
    execFileSync(GIT, args, {
      cwd,
      input,
      maxBuffer: LARGEST_PACK,
      stdio: ["pipe", "pipe", "inherit"],
    });
}

/** Fetches `commit`, which then is `FETCH_HEAD`. Its id reaches git on stdin, never as an argument. */
function fetchCommit(git, commit) {
  if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) throw new Error("a proof is named by its commit id");
  git(["fetch", "--quiet", "--no-tags", "--stdin", "origin"], `${commit}\n`);
}

/** The packed files of the proof: `file-<n>` in the statement's order, `shared-<package>` for all. */
function packedFiles(git, commit) {
  fetchCommit(git, commit);
  const listed = git(["ls-tree", "--name-only", "FETCH_HEAD"]).toString("utf8");
  const names = listed.split("\n").filter(Boolean);
  const read = (name) => git(["show", `FETCH_HEAD:${name}`]);
  const prefix = "shared-";
  const shared = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => [name.slice(prefix.length), read(name)]);
  return { read, shared: Object.fromEntries(shared) };
}

function targetOf(entry, { cwd, temporary }) {
  const [first, ...rest] = entry.to.split("/");
  return first === TEMPORARY ? join(temporary, ...rest) : join(cwd, entry.to);
}

/** Restores the files of `check` and returns how many there were. */
export function restore({ check, proof, cwd, temporary }) {
  const git = gitIn(cwd);
  const register = JSON.parse(readFileSync(join(cwd, REGISTER_PATH), "utf8"));
  const registered = coverageChecks(register).find(({ id }) => id === check);
  if (registered === undefined) throw new Error("the register names no such job");
  fetchCommit(git, proof);
  const statement = JSON.parse(git(["show", "FETCH_HEAD:proof.json"]).toString("utf8"));
  if (statement.check !== check) throw new Error("the proof answers another job");
  const { commit, list } = statement.files;
  const { read, shared } = packedFiles(git, commit);
  // Everything is unpacked and compared before the first file is written.
  const files = list.map(({ artifact, name, kind, sha256: digest }, index) => {
    const entry = registered.files.find((own) => own.artifact === artifact && own.name === name);
    if (entry === undefined) throw new Error("the proof carries a file the job does not upload");
    const bytes = unpack({ kind, bytes: read(`file-${String(index)}`), shared });
    if (sha256(bytes) !== digest) throw new Error(`${name} has another digest than the proof`);
    return { folder: targetOf(entry, { cwd, temporary }), name, bytes };
  });
  if (files.length === 0) throw new Error("the proof carries no file");
  const carried = (own) => list.some((e) => e.artifact === own.artifact && e.name === own.name);
  const lacking = filesUnder(registered, statement.scope).find((own) => !carried(own));
  if (lacking !== undefined) throw new Error(`the proof lacks ${lacking.name}`);
  for (const { folder, name, bytes } of files) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), bytes);
  }
  return files.length;
}

export function main(argv, cwd, environment = process.env) {
  try {
    const text = { type: "string" };
    const { values } = parseArgs({ args: argv, options: { check: text, proof: text } });
    const count = restore({ ...values, cwd, temporary: environment.RUNNER_TEMP });
    appendFileSync(environment.GITHUB_OUTPUT, "restored=true\n");
    console.log(`Restored ${String(count)} file(s) our Mac measured for exactly this tree.`);
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "error";
    console.error(`restore-mac-coverage: not restored, this job measures itself: ${reason}`);
    return 1;
  }
}

if (startedDirectly(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.cwd());
}
