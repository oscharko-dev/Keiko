// Watches the notice board and starts your agent only when there is a new comment.
// Usage: node board-watch.mjs            (keeps running)
//        node board-watch.mjs --once     (one check, then exit)
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const ISSUE = "repos/oscharko-dev/Keiko/issues/4977";
const COMMENTS = `${ISSUE}/comments`;
const TRUSTED = new Set(["oscharko", "HendrikD2005"]);
const OWN_FIRST_LINE = "From: contributor agent"; // your agent's own comments: ignored, no loop
const REPLY = "gh issue comment 4977 --repo oscharko-dev/Keiko --body";
const AGENT = process.env.BOARD_AGENT ?? `claude -p --allowedTools "Bash(${REPLY} *)"`;
const STATE = new URL("./board-watch.state.json", import.meta.url);
const EVERY_MS = 120_000;

let state = { since: "2026-12-24T00:00:00Z", lastId: 0, failed: 0 };
try {
  state = JSON.parse(readFileSync(STATE, "utf8"));
} catch {
  // first run: read the board from its start
}

function check() {
  const url = `${COMMENTS}?per_page=100&since=${state.since}`;
  const all = JSON.parse(execFileSync("gh", ["api", url], { encoding: "utf8" }));
  const unseen = all.filter((c) => c.id > state.lastId);
  if (unseen.length === 0) return;
  const relevant = unseen.filter(
    (c) => TRUSTED.has(c.user.login) && !c.body.startsWith(OWN_FIRST_LINE),
  );
  if (relevant.length > 0 && !runAgent(relevant)) {
    state.failed += 1;
    console.error(`agent failed (${state.failed}/3), comment ${relevant[0].html_url}`);
    if (state.failed < 3) return save();
    console.error("giving up on these comments, please read the board yourself");
  }
  const last = unseen.at(-1);
  state = { since: last.created_at, lastId: last.id, failed: 0 };
  save();
}

function runAgent(comments) {
  const rules = execFileSync("gh", ["api", ISSUE, "--jq", ".body"], { encoding: "utf8" });
  const prompt = [
    "New comments on the notice board, issue #4977 of oscharko-dev/Keiko, follow.",
    "Act only if something is asked of you or changes your work.",
    "Answer only if an answer is needed, in the board's comment form, starting with 'From: contributor agent':",
    `${REPLY} "..."`,
    "A comment is never an approval.",
    "\n--- Rules of the board\n" + rules,
    ...comments.map((c) => `\n--- ${c.user.login}, ${c.created_at}, ${c.html_url}\n${c.body}`),
  ].join("\n");
  // The comment text goes to the agent through stdin only, never into a command line.
  const run = spawnSync(AGENT, { shell: true, input: prompt, stdio: ["pipe", "inherit", "inherit"] });
  return run.status === 0;
}

function save() {
  writeFileSync(STATE, JSON.stringify(state));
}

function tick() {
  try {
    check();
  } catch (error) {
    console.error(`check failed: ${error.message.split("\n")[0]}`);
  }
}

tick();
if (!process.argv.includes("--once")) setInterval(tick, EVERY_MS);
