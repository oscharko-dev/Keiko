import { Buffer } from "node:buffer";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";
import { enterComposerText, isChatSendRequest } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { LabError, requireLab } from "./lab-session.mjs";
import { chatMessages } from "./reads-browser.mjs";
import { TERMINAL_RUN_STATES, readRunSnapshot, walkLog } from "./release2-walk-support.mjs";

const execFileAsync = promisify(execFile);
const RUN_BUDGET_MS = 20 * 60_000;
const CHAT_TURN_BUDGET_MS = 8 * 60_000;
const CHECK_NAME = "keiko-synthetic-delivery-check";

/** The synthetic repository check the disposable base carries: the model can run it with npm test. */
export const checkFiles = (tag) => ({
  "package.json": `${JSON.stringify({ name: CHECK_NAME, version: "0.0.0", private: true, scripts: { test: "node --test verify.test.mjs" } }, null, 2)}\n`,
  "package-lock.json": `${JSON.stringify({ name: CHECK_NAME, version: "0.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: CHECK_NAME, version: "0.0.0" } } }, null, 2)}\n`,
  "verify.test.mjs": `import { ok } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
test('every lab delivery file holds one status line', () => {
  const files = readdirSync(new URL('qualification/', import.meta.url)).filter((name) => name.startsWith('release2-4614-') && name.endsWith('-${tag}.txt'));
  ok(files.length > 0, 'no lab delivery file');
  for (const name of files) ok(/^Status: (opened|updated)\\n?$/u.test(readFileSync(new URL('qualification/' + name, import.meta.url), 'utf8')), name);
});
`,
});

/**
 * Clones the marked repository over HTTPS. The credential travels in this process's Git
 * environment for the clone only; the checkout keeps a plain origin and no credential helper.
 */
export function cloneLab(session, repository, branch, path) {
  const basic = Buffer.from(`x-access-token:${session.reviewerToken}`).toString("base64");
  const env = {
    PATH: process.env.PATH,
    HOME: homedir(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
  execFileSync(
    "git",
    ["clone", "--quiet", "--branch", branch, `https://github.com/${repository}.git`, path],
    { env, stdio: "ignore" },
  );
  const plain = (args) =>
    execFileSync("git", ["-C", path, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: homedir(), GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  plain(["config", "user.name", "Synthetic lab"]);
  plain(["config", "user.email", "synthetic@invalid"]);
  plain(["config", "commit.gpgsign", "false"]);
  plain(["config", "credential.helper", ""]);
  requireLab(
    !readFileSync(join(path, ".git", "config"), "utf8").includes(session.reviewerToken),
    "checkout-retained-credential",
  );
  return plain;
}

function permissionKind(preview) {
  if (/push/iu.test(preview)) return "push";
  if (/pull request/iu.test(preview)) return "pull-request";
  if (/commit/iu.test(preview)) return "commit";
  return /stage/iu.test(preview) ? "stage" : "other";
}

/** Approves the one pending Workbench permission, unless it would merge, delete or force-push. */
async function approvePending(wb, pending, state, stage) {
  const gate = wb.locator('section[aria-labelledby="permission-title"]');
  if (!pending || state.approved.has(pending.requestId)) return;
  if (!(await gate.isVisible().catch(() => false))) return;
  const preview = (await gate.innerText()).toLowerCase();
  requireLab(
    !/merge pull|delete branch|force.push/iu.test(preview),
    "workbench-unexpected-permission",
  );
  const approve = gate.getByRole("button", { name: "Approve once", exact: true });
  if (!(await approve.isEnabled().catch(() => false))) return;
  state.approved.add(pending.requestId);
  walkLog({ phase: "workbench-decision", stage, kind: permissionKind(preview) });
  await approve.click();
}

/**
 * The person trusts the disposable base's build files once, as the Workbench asks before Keiko
 * runs its check; nothing else is decided here.
 */
async function trustBuildFiles(wb, state, stage, trustGuard) {
  const trust = wb.getByRole("button", {
    name: "Trust this repository's build files",
    exact: true,
  });
  if (state.trusted) return;
  if (!(await trust.isVisible().catch(() => false))) return;
  if (!(await trust.isEnabled().catch(() => false))) return;
  requireLab(trustGuard(), "delivery-check-changed");
  state.trusted = true;
  walkLog({ phase: "workbench-decision", stage, kind: "trust-build-files" });
  await trust.click();
}

async function answerOption(fieldset) {
  const labels = await fieldset
    .locator("label[aria-label]")
    .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") ?? ""));
  if (labels.length === 0) {
    await fieldset.getByRole("textbox").fill("Yes, continue exactly as the task says.");
    return;
  }
  const pick = Math.max(
    0,
    labels.findIndex((label) =>
      /\b(yes|continue|proceed|push|open|create|go ahead)\b/iu.test(label),
    ),
  );
  await fieldset.locator("input[data-question-option]").nth(pick).check();
}

/**
 * A model may ask before it goes on. The person answers as the task already says: the option that
 * continues, else the first one. The question text stays on screen and out of the log.
 */
async function answerQuestions(wb, state, stage) {
  const questions = wb.locator('[data-testid="coding-workbench-questions"]');
  const send = questions.getByRole("button", { name: "Send answer", exact: true });
  if (state.answers >= 3) return;
  if (!(await send.isVisible().catch(() => false))) return;
  if (!(await send.isEnabled().catch(() => false))) return;
  for (const fieldset of await questions.locator("fieldset[data-question-index]").all())
    await answerOption(fieldset);
  state.answers += 1;
  walkLog({ phase: "workbench-decision", stage, kind: "answer" });
  await send.click();
}

/** Approves each Workbench permission the run asks for and counts them, until done() or the run settles. */
export async function driveRun(
  page,
  wb,
  id,
  done,
  stage,
  { trustGuard, budgetMs = RUN_BUDGET_MS },
) {
  const state = { approved: new Set(), trusted: false, answers: 0 };
  const deadline = Date.now() + budgetMs;
  let current = "unknown";
  while (Date.now() < deadline) {
    const snapshot = await readRunSnapshot(page, id);
    if (snapshot.state !== current) {
      current = snapshot.state;
      walkLog({ phase: "workbench-state", stage, state: current });
    }
    await approvePending(wb, snapshot.pendingPermission, state, stage);
    await trustBuildFiles(wb, state, stage, trustGuard);
    await answerQuestions(wb, state, stage);
    if (await done()) return { state: current, decisions: state.approved.size, settled: false };
    if (TERMINAL_RUN_STATES.has(snapshot.state))
      return { state: current, decisions: state.approved.size, settled: true };
    await delay(1500);
  }
  throw new LabError(`workbench-${stage}-timeout`);
}

export async function followUp(wb, text) {
  const area = wb.getByRole("textbox", { name: "Task instructions" });
  await area.fill(text);
  const send = wb.getByRole("button", { name: "Send follow-up", exact: true });
  if ((await send.isVisible()) && (await send.isEnabled())) {
    await send.click();
    return;
  }
  const now = wb.getByRole("button", { name: "Send now", exact: true });
  if ((await now.isVisible()) && (await now.isEnabled())) await now.click();
  else await area.press("Enter");
}

async function decideGitHubCard(page, region, decision) {
  const caption = decision === "decline" ? "Decline this action" : "Approve this action";
  const card = region
    .getByRole("region", { name: "Confirm GitHub change", exact: true })
    .filter({ has: page.getByRole("button", { name: caption, exact: true }) })
    .last();
  await card.waitFor({ timeout: 30_000 });
  await card.getByRole("button", { name: caption, exact: true }).click();
}

async function decidePendingCards(page, region, exchanges, decided, decision) {
  for (const { approval } of exchanges) {
    if (approval?.state !== "pending" || decided.has(approval.approvalId)) continue;
    await decideGitHubCard(page, region, decision);
    decided.add(approval.approvalId);
  }
}

const settledOperations = (exchanges) =>
  exchanges.map((entry) => ({
    operation: entry.result?.data?.operation ?? entry.call?.arguments?.operation ?? "none",
    outcome: entry.result?.data?.outcome ?? "none",
  }));

/** One Chat turn; approves or declines the GitHub card when one appears; returns the settled data. */
export async function githubChatTurn(page, ctx, chat, region, prompt, decision) {
  const before = await chatMessages(page, ctx, chat.id);
  const prior = new Set(before.map(({ id }) => id));
  await enterComposerText(
    page,
    region.getByRole("textbox", { name: "Chat message", exact: true }),
    prompt,
  );
  const sent = page.waitForRequest(isChatSendRequest);
  await region.getByRole("button", { name: "Send message", exact: true }).click();
  requireLab((await sent).postDataJSON().chatId === chat.id, "turn-wrong-chat");
  const decided = new Set();
  const deadline = Date.now() + CHAT_TURN_BUDGET_MS;
  while (Date.now() < deadline) {
    const rows = await chatMessages(page, ctx, chat.id);
    const user = rows.find((row) => row.role === "user" && !prior.has(row.id));
    const exchanges = user?.toolTranscript?.exchanges ?? [];
    await decidePendingCards(page, region, exchanges, decided, decision);
    if (user && ["completed", "failed", "cancelled"].includes(user.turnState))
      return {
        turnState: user.turnState,
        decisions: decided.size,
        operations: settledOperations(exchanges),
      };
    await delay(500);
  }
  throw new LabError("chat-turn-timeout");
}

/** The credential in any process's command line or environment, sampled while the run pushes. */
export function sampleProcessList(secrets) {
  const sample = { samples: 0, hits: 0, failures: 0 };
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        const { stdout } = await execFileAsync("ps", ["-axeww", "-o", "command="], {
          encoding: "utf8",
          maxBuffer: 256 * 1024 * 1024,
        });
        sample.samples += 1;
        if (secrets.some((secret) => stdout.includes(secret))) sample.hits += 1;
      } catch {
        sample.failures += 1;
      }
      // Unreferenced: a walk that fails before it stops the sampler still lets the process end.
      await delay(150, undefined, { ref: false });
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
      return sample;
    },
  };
}

/**
 * Every file the run left behind (configuration, logs, databases, checkouts and their Git config).
 * A root that does not exist is absent, not a gap; any folder below a root that cannot be listed is
 * counted in `unreadable`, and a receipt holds only when that count is zero, so a partial scan never
 * passes as a clean one. `readdir` is replaceable for a test that cannot make a folder unreadable.
 */
export function filesHoldingCredential(secrets, roots, { readdir = readdirSync } = {}) {
  const counts = { files: 0, hits: 0, unreadable: 0 };
  const visit = (path, isRoot) => {
    let entries;
    try {
      entries = readdir(path, { withFileTypes: true });
    } catch (error) {
      if (!(isRoot && error?.code === "ENOENT")) counts.unreadable += 1;
      return;
    }
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(full, false);
      else if (entry.isFile()) {
        counts.files += 1;
        const bytes = readFileSync(full);
        if (secrets.some((secret) => bytes.includes(Buffer.from(secret)))) counts.hits += 1;
      }
    }
  };
  for (const root of roots) visit(root, true);
  return counts;
}

/** A credential scan that read every folder, found files and found the credential in none. */
export function credentialScanClean(scan) {
  return scan?.files > 0 && scan.hits === 0 && scan.unreadable === 0;
}

export function noGhSpawned(directory) {
  const text = listActivityLogFiles(directory)
    .map((file) => readFileSync(file.path, "utf8"))
    .join("\n");
  return !/"command":"gh"|"executable":"gh"/u.test(text);
}
