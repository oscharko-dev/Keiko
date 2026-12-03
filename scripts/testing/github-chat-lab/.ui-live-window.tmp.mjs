// Temporary local helper (not committed): one visible browser window, paired with the running
// dev instance, that stays open so the UI can be operated step by step.
import { execFileSync } from "node:child_process";
import { chromium } from "@playwright/test";
import { redeemWorkflowBrowserSession } from "../jira-chat-lab/browser-workflow-turn.mjs";

const origin = "http://localhost:1983";
const processes = execFileSync("ps", ["eww", "-ax", "-o", "command"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const secret = /KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET=([A-Za-z0-9_-]+)/u.exec(processes)?.[1];
if (secret === undefined) throw new Error("No running dev instance found");
const browser = await chromium.launch({
  headless: false,
  args: ["--remote-debugging-port=9333", "--window-size=1500,1000", "--window-position=80,60"],
});
const context = await browser.newContext({ viewport: null, locale: "de-DE" });
const page = await context.newPage();
page.setDefaultTimeout(20000);
await redeemWorkflowBrowserSession(page, { origin, secret });
console.log("window ready");
await new Promise(() => undefined);
