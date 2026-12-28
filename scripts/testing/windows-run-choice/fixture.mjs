import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";

const original = "exports.sum = (a, b) => a - b;\n";
const replacement = original.replace("a - b", "a + b");
const note = "created by choice\n";
const verify = `const {sum}=require("./sum.cjs");
require("node:fs").appendFileSync(".git/checks",sum(4,3)===7?"G":"R");
if (sum(4,3)!==7) {
 console.log("CHOICE_RED");
 process.exitCode=1;
} else console.log("CHOICE_GREEN");
`;
// Each process names itself only in the synthetic checkout. The descendant holds
// its own timer, so terminating only the shell cannot pass the Stop check.
const wait = `const {writeFileSync}=require("node:fs");
const {spawn}=require("node:child_process");
const leaf=process.argv[2]==="leaf";
if(!leaf)spawn(process.execPath,[__filename,"leaf"],{stdio:"ignore"});
setTimeout(()=>process.exit(1),120000);
writeFileSync(leaf?"child.pid":"parent.pid",String(process.pid));
`;

export const fixtureManifest = JSON.stringify({
  name: "ledger-lab",
  private: true,
  scripts: { test: "node check.cjs", hold: "node hold.cjs" },
});

export function seed(folder) {
  createRepository(folder, "https://code.example.invalid/team/choice.git");
  const files = {
    "sum.cjs": original,
    "check.cjs": verify,
    "hold.cjs": wait,
    "package.json": fixtureManifest,
    ".gitattributes": "* -text\n",
  };
  for (const [key, body] of Object.entries(files))
    writeFileSync(join(folder, key), body, { flag: "wx" });
  for (const args of [
    ["add", "."],
    [
      "-c",
      "user.name=Qualification",
      "-c",
      "user.email=qualification@example.invalid",
      "commit",
      "-m",
      "Seed project check",
    ],
  ]) {
    execFileSync("git", args, { cwd: folder, stdio: "ignore" });
  }
}

export function evidence(folder) {
  function same(file, text) {
    const path = join(folder, file);
    if (text === undefined) return !existsSync(path);
    return existsSync(path) && readFileSync(path).equals(Buffer.from(text));
  }
  return {
    before: [same("sum.cjs", original), same("note.txt", undefined)],
    after: [same("sum.cjs", replacement), same("note.txt", note)],
  };
}

export function running(folder) {
  const files = ["parent.pid", "child.pid"].map((name) => join(folder, name));
  if (!files.every((file) => existsSync(file))) return [];
  const pids = files.map((file) => Number(readFileSync(file, "utf8")));
  if (pids.includes(0)) return [];
  if (new Set(pids).size !== 2 || !pids.every((pid) => Number.isSafeInteger(pid) && pid > 1))
    throw new Error("invalid command witnesses");
  return pids;
}
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}
