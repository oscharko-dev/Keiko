// What a person finds when they come back to the Workbench after the app session's idle limit of 30
// minutes (#4936): an idle window with an unsent message, a task that is still running and a task that
// waits for an approval. A measurement; a window that cannot send without help is red.
//
//   node customer-idle.mjs npm VERSION
//   node customer-idle.mjs tarball PATH SHA256
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import {
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { toolCall, withoutPaths } from "./customer-coding-task.mjs";
import { installFrom } from "./customer-package.mjs";
import { setupProduct } from "./customer-product.mjs";
import { runWay } from "./customer-replaced-programs.mjs";
import { comeBack } from "./customer-window.mjs";
import { ASK_FIRST, FULL_ACCESS, prepareWorkbench } from "./customer-workbench.mjs";

// Past the 30 minutes after which an app session without any request ends.
const IDLE_MINUTES = 34;
const LOOK_MS = 20_000;
const BUTTON_MS = 15_000;
const TASK_MS = 480_000;
export const DRAFT = "This message is typed and not sent yet.";
const UNPAIRED = /not paired|Connect browser to|browser has to be connected/iu;
const APPROVE = /^(Approve|Allow|Apply|Confirm)/u;

const said = async (page) =>
  withoutPaths(
    await page
      .locator("body")
      .innerText({ timeout: 5_000 })
      .catch(() => ""),
  )
    .split("\n")
    .filter(Boolean);

/** What the person sees and can do now: nothing is clicked and nothing is asked of the server. */
export async function look(page, workbench) {
  const window = page.locator(workbench.WORKBENCH).first();
  const lines = await said(page);
  const composer = window.locator("textarea").last();
  const send = window.getByRole("button", { name: "Start coding run" }).first();
  return {
    unpaired: lines.some((line) => UNPAIRED.test(line)),
    told: lines.filter((line) => UNPAIRED.test(line) || /could not/iu.test(line)).slice(0, 8),
    draftKept: (await composer.inputValue({ timeout: 2_000 }).catch(() => "")) === DRAFT,
    canSend: await send.isEnabled({ timeout: 2_000 }).catch(() => false),
    connectButton: await page
      .getByRole("button", { name: "Connect browser" })
      .first()
      .isVisible()
      .catch(() => false),
  };
}

/** One click on Connect browser: what Keiko answered and whether this window works again. */
async function connectBrowser(page, workbench) {
  const button = page.getByRole("button", { name: "Connect browser" }).first();
  if (!(await button.isVisible().catch(() => false))) return { offered: false };
  const posts = [];
  const seen = (response) => {
    if (response.request().method() !== "POST") return;
    posts.push(`${new URL(response.url()).pathname} ${String(response.status())}`);
  };
  const before = page.context().pages().length;
  page.on("response", seen);
  await button.click({ timeout: BUTTON_MS });
  await sleep(LOOK_MS);
  page.off("response", seen);
  const newPages = page.context().pages().length - before;
  return { offered: true, posts, newPages, ...(await look(page, workbench)) };
}

/**
 * The person comes back: what is there, what one click on Connect browser does, what a reload does and,
 * if neither helped, the pairing link that `keiko start` opens.
 */
export async function probeAfterIdle(product, page, workbench) {
  const before = await look(page, workbench);
  const found = { ...before, usable: before.canSend && !before.unpaired };
  if (found.usable) return found;
  found.afterConnect = await connectBrowser(page, workbench);
  await page.reload();
  await sleep(LOOK_MS);
  found.afterReload = await look(page, workbench);
  const window = await comeBack({ page: () => page }, product);
  await sleep(LOOK_MS);
  found.afterNewPairing = await look(page, workbench);
  return Object.assign(found, { window });
}

async function typeDraft(window) {
  await window.locator("textarea").last().fill(DRAFT, { timeout: BUTTON_MS });
}

async function send(window, text) {
  await window.locator("textarea").last().fill(text, { timeout: BUTTON_MS });
  const button = window.getByRole("button", { name: "Start coding run" }).first();
  await button.click({ timeout: BUTTON_MS });
}

async function idle(minutes) {
  await sleep(minutes * 60_000);
  return { minutes };
}

/** An idle window with an unsent message. */
async function idleCase({ product, window, workbench }, minutes) {
  await typeDraft(window);
  await idle(minutes);
  const page = window.page();
  const { window: _again, ...found } = await probeAfterIdle(product, page, workbench);
  return found;
}

/** A task whose model answers only after the limit, with an unsent follow-up message below it. */
async function runningCase({ window, workbench, twin }, minutes) {
  twin.delayAcceptedStreamingBy((minutes + 3) * 60_000);
  await send(window, "Reply briefly after a long while.");
  await sleep(LOOK_MS);
  await typeDraft(window);
  await idle(minutes);
  const page = window.page();
  const during = await look(page, workbench);
  twin.delayAcceptedStreamingBy(0);
  // The model's delayed answer arrives; what the window shows of the run's end is what counts.
  await sleep(6 * 60_000);
  const end = (await said(page)).slice(-14);
  return {
    duringRun: during,
    atTheEnd: await look(page, workbench),
    end,
    usable: !during.unpaired,
  };
}

/** The mode and the review decisions the Activity Log names, and whether the file was written. */
function authorityFacts(product) {
  const lines = [];
  for (const line of activityLogLines(product.stateDir)) {
    const all = { ...line, ...line.extra };
    if (
      !/editor-review|approval|authority|changeset|\.run\.|mode|permission/u.test(String(line.op))
    ) {
      continue;
    }
    const words = ["mode", "requestedMode", "effectiveMode", "disposition", "reason", "outcome"]
      .filter((name) => typeof all[name] === "string")
      .map((name) => `${name}=${all[name]}`);
    lines.push(`${String(line.op)} ${words.join(" ")} ${String(line.correlationId).slice(0, 8)}`);
  }
  return { written: existsSync(join(product.repository, "notes.js")), lines: lines.slice(-90) };
}

/** A task in Ask for approval that the person leaves at its question and answers after the limit. */
async function approvalCase({ product, window, workbench, twin }, minutes) {
  const page = window.page();
  await workbench.chooseOption(page, "Run authority", ASK_FIRST.label);
  const calls = [];
  twin.planToolSequence(editPlan(calls));
  await send(window, "Set the state in notes.js to done.");
  const button = page.getByRole("button", { name: APPROVE }).first();
  await button.waitFor({ timeout: TASK_MS }).catch(async (error) => {
    process.stdout.write(`idle-approval-facts ${JSON.stringify(authorityFacts(product))}\n`);
    process.stdout.write(`idle-approval-result ${JSON.stringify(calls.slice(1))}\n`);
    // What the model was offered and asked for, and everything the window then showed.
    process.stdout.write(`idle-approval-missed ${JSON.stringify({ calls })}\n`);
    process.stdout.write(`idle-approval-window ${JSON.stringify(await said(page))}\n`);
    throw error;
  });
  const asked = (await button.innerText()).slice(0, 60);
  await idle(minutes);
  const before = await look(page, workbench);
  const stillOffered = await button.isVisible().catch(() => false);
  if (stillOffered) await button.click({ timeout: BUTTON_MS }).catch(() => undefined);
  await sleep(LOOK_MS * 3);
  const end = (await said(page)).slice(-14);
  const offeredAfter = await button.isVisible().catch(() => false);
  return {
    asked,
    before,
    stillOffered,
    offeredAfter,
    end,
    usable: !before.unpaired && stillOffered && !offeredAfter,
  };
}

const NEW_FILE = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The model writes one file; in Ask for approval Keiko asks first. */
function editPlan(calls) {
  let done = false;
  return {
    next: (_result, { offered = new Set(), content: told } = {}) => {
      // What Keiko told the model about the edit. Test data only.
      if (done) calls.push(withoutPaths(String(told)).slice(0, 1_500));
      if (done) return undefined;
      done = true;
      calls.push([...offered].sort().join(" "));
      const content = 'export const state = "done";\n';
      const edit = offered.has("edit")
        ? { name: "write", arguments: { filePath: "notes.js", content } }
        : {
            name: "keiko_changeset_edit",
            arguments: {
              changeset: {
                // An empty oldString creates the file.
                edits: [{ file: "notes.js", oldString: "", newString: content, replaceAll: false }],
                deletions: [],
                renames: [],
                // The SHA-256 of nothing: what Keiko asks for a file that is new.
                files: [{ file: "notes.js", expectedContentHash: NEW_FILE }],
                selectedFiles: ["notes.js"],
              },
            },
          };
      return toolCall(edit);
    },
  };
}

const CASES = Object.freeze({ idle: idleCase, running: runningCase, approval: approvalCase });

/** One case on its own Keiko, state, port and model, so that the three wait side by side. */
async function measure(root, name, artifact, minutes) {
  const folder = join(root, name);
  mkdirSync(folder);
  const twin = await startCustomerShapeLiteLlmTwin();
  let product;
  const record = { case: name, minutes };
  try {
    product = await setupProduct(folder, `idle-${name}`, artifact, twin);
    rmSync(product.repository, { recursive: true, force: true });
    createRepository(product.repository, `https://code.example.invalid/team/idle-${name}.git`);
    product.start();
    const session = await prepareWorkbench(product);
    const way = { name, worktree: false, mode: FULL_ACCESS, inWindow: true };
    await runWay(product, session, way, {
      repository: product.repository,
      text: "Reply briefly without changing anything.",
      // The window stays open through the whole absence, so the budget covers it as well.
      budgetMs: TASK_MS + minutes * 60_000,
      plan: () => ({ next: () => undefined }),
      afterwards: async (window, picture, workbench) => {
        const here = { product, window, workbench, twin };
        try {
          Object.assign(record, await CASES[name](here, minutes));
        } catch (error) {
          // Where the lab broke and what the window showed then.
          record.seen = (await said(window.page())).slice(-20);
          record.where = withoutPaths(error.stack ?? "")
            .split("\n")
            .filter((line) => line.trim().startsWith("at "))
            .slice(0, 8);
          throw error;
        }
        await picture(`idle-${name}.png`);
      },
    });
  } catch (error) {
    record.broke = withoutPaths(`${error.name}: ${error.message}`).slice(0, 300);
  } finally {
    try {
      product?.stop();
    } finally {
      await twin.close();
    }
  }
  process.stdout.write(`idle ${JSON.stringify(record)}\n`);
  return record;
}

async function main(source) {
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-idle-"));
  const minutes = Number(process.env.KEIKO_IDLE_MINUTES ?? IDLE_MINUTES);
  const artifact = installFrom(join(root, "consumer"), source);
  process.stdout.write(`model ${CUSTOMER_SHAPE_MODEL}\n`);
  const records = await Promise.all(
    Object.keys(CASES).map((name) => measure(root, name, artifact, minutes)),
  );
  const out = process.env.KEIKO_CUSTOMER_PICTURES;
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "idle.json"), `${JSON.stringify(records, null, 2)}\n`);
  }
  const red = records.filter(({ broke, usable }) => broke !== undefined || usable !== true);
  process.stdout.write(
    `idle: ${String(records.length)} cases, ${String(red.length)} red: ${red.map((entry) => entry.case).join(", ")}\n`,
  );
  process.exit(0);
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
