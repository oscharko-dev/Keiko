#!/usr/bin/env node
// The record of the local review before a push (docs/qa/pre-push-review.md, "The record").
//
//   npm run review:record -- plan [--from <commit>]   # write the next round's skeleton
//   npm run review:record -- check                    # what keeps the record from being complete
//   npm run review:record -- export <file>            # carry the records with a bundle
//   npm run review:record -- import <file>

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

function planned(cwd, args) {
  const from = args[0] === "--from" ? args[1] : undefined;
  if (args.length > 0 && from === undefined) return usage();
  const { file, files } = plan({ cwd, from });
  console.log(`${String(files)} files to read. Fill in the empty fields of ${file}`);
  return 0;
}

function usage() {
  console.log("Use: plan [--from <commit>] | check | export <file> | import <file>");
  return 2;
}

export function main([command, ...args], cwd) {
  if (command === "check") return check(cwd);
  if (command === "plan") return planned(cwd, args);
  const [file] = args;
  if (file === undefined) return usage();
  if (command === "export") {
    console.log(`${String(exportRecords({ cwd, target: file }))} records written to ${file}`);
    return 0;
  }
  if (command !== "import") return usage();
  console.log(`${String(importRecords({ cwd, source: file }))} records imported`);
  return 0;
}

if (startedDirectly(import.meta.url)) process.exitCode = main(process.argv.slice(2), process.cwd());
