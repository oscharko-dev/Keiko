#!/usr/bin/env node
// The record of the local review before a push (docs/qa/pre-push-review.md, "The record").
//
//   npm run review:record -- plan                     # add what still has to be read
//   npm run review:record -- check                    # what keeps the record from being complete
//   npm run review:record -- export <file>            # carry the records with a bundle
//   npm run review:record -- import [--replace] <file>

import { judgeReview, NOTE } from "./lib/review-record/check.mjs";
import { gitOf } from "./lib/review-record/git.mjs";
import { exportRecords, importRecords, plan } from "./lib/review-record/prepare.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

function check(cwd) {
  const base = gitOf(cwd).text("merge-base", "origin/dev", "HEAD");
  const result = judgeReview({ cwd, base });
  if (result.code !== 0)
    console.log(["The review record is incomplete:", result.output].join("\n"));
  else console.log(result.hint ?? "The review record covers what would be pushed.");
  console.log(NOTE);
  return result.code;
}

function planned(cwd) {
  const { file, files, round, merge } = plan({ cwd });
  const added = [
    round ? `a round with ${String(files)} files to read` : undefined,
    merge ? "a merge check" : undefined,
  ].filter(Boolean);
  if (added.length === 0) console.log(`Nothing new to read. The record: ${file}`);
  else console.log(`Added ${added.join(" and ")}. Fill in the empty fields of ${file}`);
  return 0;
}

function usage() {
  console.log("Use: plan | check | export <file> | import [--replace] <file>");
  return 2;
}

function imported(cwd, args) {
  const replace = args[0] === "--replace";
  const [file, more] = replace ? args.slice(1) : args;
  if (file === undefined || more !== undefined) return usage();
  const { taken, kept } = importRecords({ cwd, source: file, replace });
  const left = kept > 0 ? `, ${String(kept)} kept as this clone wrote them` : "";
  console.log(`${String(taken)} records imported${left}`);
  return 0;
}

function run([command, ...args], cwd) {
  if (command === "check" && args.length === 0) return check(cwd);
  if (command === "plan" && args.length === 0) return planned(cwd);
  if (command === "import") return imported(cwd, args);
  const [file] = args;
  if (command !== "export" || file === undefined || args.length > 1) return usage();
  console.log(`${String(exportRecords({ cwd, target: file }))} records written to ${file}`);
  return 0;
}

export function main(argv, cwd) {
  try {
    return run(argv, cwd);
  } catch (error) {
    console.log(`The command failed: ${String(error.message)}`);
    return 2;
  }
}

if (startedDirectly(import.meta.url)) process.exitCode = main(process.argv.slice(2), process.cwd());
