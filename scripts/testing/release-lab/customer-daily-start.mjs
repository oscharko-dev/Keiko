// What a person does with an installed Keiko every morning (#4931): start it and get the browser,
// start it again by mistake, choose a model, stop it and find that model again after the next start.
// On Windows Keiko asks PowerShell several questions on that way, so the same journey also runs while
// AppLocker controls scripts. Every step is judged, so one refusal hides no other.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import {
  activateCustomerModel,
  modelProfile,
  pairCustomerProduct,
  until,
} from "./customer-workbench.mjs";

const BROWSER_BUDGET_MS = 90_000;
const MODEL_BUDGET_MS = 60_000;

const DAILY_START_COMPLETE = "daily-start-complete";

/** The refused steps in their order, or the one word for a journey without any. */
export function dailyStartVerdict(steps) {
  const refused = steps.filter(({ passed }) => !passed).map(({ refusal }) => refusal);
  return refused.length === 0 ? DAILY_START_COMPLETE : refused.join("+");
}

/** Keiko's own last line, or that of its runtime, without a place on this machine: the log is public. */
function closedReason(error) {
  const lines = String(error.stderr ?? "")
    .trim()
    .split("\n");
  const last = lines.findLast((line) => line.startsWith("keiko")) ?? lines.at(-1);
  const closed = last.replaceAll(/[A-Z]:\\\S*|(?:https?:\/)?\/\S+/gu, "<place>").slice(0, 200);
  return closed || error.code || `exit ${error.status}`;
}

/** A command that ended with an error or not at all is an answer here, not a broken lab. */
function attempt(context, action, open = false) {
  try {
    return { ok: true, output: context.command(action, open) };
  } catch (error) {
    if (typeof error.status !== "number" && error.code !== "ETIMEDOUT") throw error;
    // Keiko's own reason decides whether a refusal belongs to the product or to this lab.
    process.stderr.write(`keiko ${action}: ${closedReason(error)}\n`);
    return { ok: false, output: "" };
  }
}

const TIMED_OUT = "the step did not happen in time";

/** Whether something happened within the budget; any other error is the lab's and stays one. */
async function happened(observe, budgetMs) {
  try {
    await until(observe, budgetMs, TIMED_OUT);
    return true;
  } catch (error) {
    if (error.message !== TIMED_OUT) throw error;
    return false;
  }
}

/** What Keiko itself recorded about handing an address to the browser, in order. */
function handoffs(context) {
  return activityLogLines(context.stateDir)
    .filter(({ op }) => op === "cli.lifecycle.browser-handoff")
    .map((line) => line.outcome ?? line.extra?.outcome);
}

const opened = (context, count) => () =>
  handoffs(context).filter((outcome) => outcome === "requested").length >= count;

/** Only a page that loaded from the exact address, with its secret, can pair. */
const paired = (context) => () =>
  activityLogLines(context.stateDir).some(({ op }) => op === "coding-app-session.paired");

/** An open page would reconnect to the next server and could ask its model something itself. */
function closeBrowser() {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/IM", "msedge.exe", "/F"], { stdio: "ignore" });
    return;
  }
  // Only the browsers of the account on this disposable machine.
  for (const name of ["Safari", "Google Chrome"]) {
    spawnSync("/usr/bin/pkill", ["-U", String(process.getuid()), "-x", name], { stdio: "ignore" });
  }
}

/** Whether this machine opens an address for the account at all, asked without Keiko. */
function machineOpensAddresses(context) {
  if (process.platform !== "darwin") return true; // The controlling Windows job asks this itself.
  // Keiko hands over a page in its own state folder, so an address alone would prove too little.
  const page = join(context.stateDir, "keiko-lab-direct.html");
  writeFileSync(page, "<title>Keiko lab</title>", { mode: 0o600 });
  const targets = {
    address: "http://127.0.0.1:9/keiko-lab-direct",
    page: pathToFileURL(page).href,
  };
  const opens = Object.entries(targets).map(([name, target]) => {
    const began = Date.now();
    const direct = spawnSync("/usr/bin/open", [target], { encoding: "utf8", timeout: 60_000 });
    const reason = (direct.stderr ?? "")
      .replaceAll(target, "<target>")
      .replaceAll(page, "<target>")
      .replaceAll(/\s+/gu, " ")
      .slice(0, 300);
    process.stdout.write(
      `the system's own open of ${name} ended with ${direct.status ?? direct.error?.code} after ${Date.now() - began} ms ${reason}\n`,
    );
    return direct.status === 0;
  });
  // A page that does not open is Keiko's way of handing over, so it never excuses the product.
  return opens[0];
}

/**
 * A reset first request has two possible causes: a connection of this lab to the stopped server, or
 * a new server that does not stay up. The second attempt tells them apart, and the log names both.
 */
async function pairAfterRestart(context) {
  try {
    return await pairCustomerProduct(context);
  } catch (error) {
    if (error.cause?.code !== "ECONNRESET") throw error;
    process.stdout.write("the first request after the restart was reset\n");
    return pairCustomerProduct(context);
  }
}

function assertBrowserMeasured(measured) {
  if (measured) return;
  throw new Error(
    "not measured: this machine opens no address for the account, even without Keiko",
  );
}

/** The chosen model is usable after a restart, and nobody had to ask it anything for that. */
async function modelKept(context) {
  const from = context.twin.requests.length;
  const session = await pairAfterRestart(context);
  const available = async () => (await modelProfile(session)).json.status === "available";
  return (await happened(available, MODEL_BUDGET_MS)) && context.twin.requests.length === from;
}

/** Ends a server that its own command would not stop, so the journey and the lab can go on. */
function endServer(context) {
  const file = join(context.stateDir, "ui.pid");
  if (!existsSync(file)) return;
  const pid = readFileSync(file, "utf8").split(/\r?\n/u)[0];
  if (!/^[1-9]\d*$/u.test(pid)) throw new Error("the server left no readable process id");
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(Number(pid), "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

/** What Keiko says about the protection of its stored credentials; nothing before a vault was used. */
function reportCredentialCustody(context) {
  const line = /^Credential custody: \w+/mu.exec(attempt(context, "status").output);
  process.stdout.write(`${line?.[0] ?? "Credential custody: not named"}\n`);
}

export async function qualifyDailyStart(context) {
  const steps = [];
  let browserMeasured = true;
  const judge = (refusal, passed) => {
    steps.push({ refusal, passed });
    process.stdout.write(`${refusal}: ${passed ? "no" : "YES"}\n`);
    return passed;
  };
  try {
    if (!judge("start-refused", attempt(context, "start", true).ok))
      return dailyStartVerdict(steps);
    // Two answers: whether Keiko could hand the address over, and whether it arrived whole.
    if (judge("browser-not-opened", opened(context, 1)())) {
      judge("browser-not-paired", await happened(paired(context), BROWSER_BUDGET_MS));
    } else browserMeasured = machineOpensAddresses(context);
    await activateCustomerModel(await pairCustomerProduct(context));
    const before = handoffs(context).filter((outcome) => outcome === "requested").length;
    const second = attempt(context, "start", true);
    if (judge("second-start-refused", second.ok && /already running/u.test(second.output))) {
      const again = opened(context, before + 1);
      judge("second-browser-not-opened", await happened(again, BROWSER_BUDGET_MS));
    }
    process.stdout.write(`browser handoffs: ${handoffs(context).join(", ")}\n`);
    reportCredentialCustody(context);
    closeBrowser();
    if (!judge("stop-refused", attempt(context, "stop").ok)) endServer(context);
    if (judge("restart-refused", attempt(context, "start").ok)) {
      judge("model-lost", await modelKept(context));
    }
    // Only now, so that the log still holds the answer of every other step.
    assertBrowserMeasured(browserMeasured);
    return dailyStartVerdict(steps);
  } finally {
    closeBrowser();
    if (!attempt(context, "stop").ok) endServer(context);
  }
}
