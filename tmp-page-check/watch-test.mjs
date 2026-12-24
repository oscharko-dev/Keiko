// Proves how the watcher's default agent command and its stdin arrive through cmd.exe on Windows.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, delimiter } from "node:path";

const dir = join(process.env.RUNNER_TEMP, "watch");
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, "fake.js"),
  `const fs=require("fs");const c=[];process.stdin.on("data",d=>c.push(d));process.stdin.on("end",()=>fs.writeFileSync(process.env.FAKE_OUT,JSON.stringify({argv:process.argv.slice(2),stdin:Buffer.concat(c).toString("utf8")})));`,
);
writeFileSync(join(dir, "claude.cmd"), '@node "%~dp0fake.js" %*\r\n');

const source = readFileSync("tmp-page-check/board-watch.mjs", "utf8");
const body =
  'From: maintainer\nUmlaute äöüß ÄÖÜ, emoji 🚀✅, quote " percent %PATH% amp & pipe | caret ^ less < more >';
const fixture = [
  { id: 1, user: { login: "oscharko" }, created_at: "2026-12-24T00:00:01Z", html_url: "x", body },
];
const offline = source
  .replace(
    'JSON.parse(execFileSync("gh", ["api", url], { encoding: "utf8" }))',
    JSON.stringify(fixture),
  )
  .replace('execFileSync("gh", ["api", ISSUE, "--jq", ".body"], { encoding: "utf8" })', '"rules"');
if (offline === source || offline.includes('execFileSync("gh"')) throw new Error("replace failed");

const expected = [
  "-p",
  "--allowedTools",
  "Bash(gh issue comment 4977 --repo oscharko-dev/Keiko --body *)",
];
let failed = false;
for (const [name, text] of [["live board", source], ["fixture", offline]]) {
  const file = join(dir, `${name.replace(" ", "-")}.mjs`);
  const out = join(dir, `${name.replace(" ", "-")}.json`);
  writeFileSync(file, text);
  rmSync(join(dir, "board-watch.state.json"), { force: true });
  const env = { ...process.env, FAKE_OUT: out };
  env.Path = `${dir}${delimiter}${process.env.Path ?? process.env.PATH}`;
  delete env.PATH;
  delete env.BOARD_AGENT;
  const run = spawnSync(process.execPath, [file, "--once"], { env, encoding: "utf8" });
  console.log(`== ${name}: exit ${run.status}`);
  console.log(run.stdout, run.stderr);
  const got = JSON.parse(readFileSync(out, "utf8"));
  console.log(`argv: ${JSON.stringify(got.argv)}`);
  console.log(`stdin: ${got.stdin.length} characters`);
  const argvOk = JSON.stringify(got.argv) === JSON.stringify(expected);
  const bodyOk = name === "fixture" ? got.stdin.includes(body) : got.stdin.includes("board-watch");
  console.log(`argv as intended: ${argvOk}; stdin intact: ${bodyOk}`);
  console.log(`state: ${readFileSync(join(dir, "board-watch.state.json"), "utf8")}`);
  failed ||= !argvOk || !bodyOk;
}
process.exit(failed ? 1 : 0);
