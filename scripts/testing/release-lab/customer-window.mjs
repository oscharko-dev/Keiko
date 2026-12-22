// The Workbench as a person has it: its window in a real browser. In Ask for approval the window
// itself applies a change after the person has seen it, so a task over the interface alone cannot
// change any file in that mode.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CSRF_HEADERS, mintPairing, TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";

/** One picture per state of the run, where the job wants to keep them. */
function pictureFolder(name) {
  const { KEIKO_CUSTOMER_PICTURES: parent } = process.env;
  if (!parent) return undefined;
  const folder = join(parent, name);
  mkdirSync(folder, { recursive: true });
  return folder;
}

const VIEWPORT = { width: 1600, height: 1300 };

/**
 * Opens the window on a project, prepares the place of work through the same signed-in browser and
 * runs one task to its end. The person approves what they are asked and applies every change; `text`
 * is what the window shows them at the end.
 */
export async function runInWindow(
  { port, pairingSecret },
  { name, repository, prepare, task, budgetMs },
) {
  // Only here, because a measurement without a window needs neither of them.
  const { chromium } = await import("@playwright/test");
  const workbench = await import("../coding-workbench-lab/wb-ui.mjs");
  // Windows brings Edge, and its publisher signed it, so an application policy lets it start.
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  try {
    const baseURL = `http://localhost:${String(port)}`;
    const context = await browser.newContext({ viewport: VIEWPORT, locale: "en-US", baseURL });
    const page = await context.newPage();
    const { fragment } = await mintPairing({
      KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret,
    });
    const shots = pictureFolder(name);
    await workbench.openPairedWorkbench(page, fragment, repository);
    await prepare(pageSession(page));
    const window = await workbench.reopenWorkbench(page);
    const picture = async (file) => {
      if (shots !== undefined) await page.screenshot({ path: join(shots, file) });
    };
    const runId = await workbench.startRun(page, window, task).catch(async (error) => {
      await picture("start-refused.png");
      throw error;
    });
    const deadline = Date.now() + budgetMs;
    const snapshot = await workbench.watchRun(page, runId, { approve: "all", deadline, shots });
    // What is still on its way into the window belongs to what the person sees at the end.
    await sleep(2_500);
    await picture("at-the-end.png");
    if (!TERMINAL_STATES.includes(snapshot.state)) {
      const stop = `/api/coding-workbench/runtime/runs/${runId}/stop`;
      await pageSession(page).request("POST", stop, { requestId: runId });
    }
    return { runId, snapshot, text: await window.innerText().catch(() => "") };
  } finally {
    await browser.close();
  }
}

/** The requests of the lab, sent with the sign-in of the open window. */
function pageSession(page) {
  return {
    request: async (method, path, body) => {
      const answer = await page.request.fetch(path, { method, headers: CSRF_HEADERS, data: body });
      return { status: answer.status(), json: (await answer.json().catch(() => ({}))) ?? {} };
    },
  };
}
