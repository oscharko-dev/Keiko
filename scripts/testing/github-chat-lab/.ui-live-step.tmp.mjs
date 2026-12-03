// Temporary local helper (not committed): run one step in the open window and photograph it.
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const [stepFile, shot] = process.argv.slice(2);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
const page = browser.contexts().flatMap((context) => context.pages()).find((entry) => entry.url().includes("1983"));
if (page === undefined) throw new Error("No Keiko page in the live window");
page.setDefaultTimeout(20000);
try {
  const { default: step } = await import(pathToFileURL(stepFile).href);
  const note = await step(page);
  console.log(`ok${note === undefined ? "" : `: ${note}`}`);
} catch (error) {
  console.log(`FAILED: ${String(error?.message ?? error).split("\n")[0].slice(0, 220)}`);
} finally {
  await page.screenshot({ path: shot }).catch(() => undefined);
  await browser.close();
}
