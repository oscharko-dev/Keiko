// The working day of customer-workbench-day.mjs with a real restart of the computer in its middle
// (#4936). No hosted runner can restart, so this runs on a test machine, in the desktop session of a
// standard account; windows-day-chain.ps1 restarts it between the two parts. The second part goes on
// with the same installation, state, address and browser storage.
//
//   node windows-day-chain.mjs plain|unsigned-refused before|after RESULTS npm VERSION
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import { installFrom } from "./customer-package.mjs";
import { installedProduct, reportTimeline, setupProduct } from "./customer-product.mjs";
import { openAgain, openFromHistory } from "./customer-window.mjs";
import { until } from "./customer-workbench.mjs";
import { breaksInARow } from "./customer-workbench-breaks.mjs";
import {
  addMediumProject,
  afternoon,
  exercise,
  morning,
  notAsPlanned,
  step,
} from "./customer-workbench-day.mjs";

const PROFILE = "windows-day-chain";
const RULES_MS = 120_000;

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

/** An unsigned program has to be refused exactly in the mode that says so. */
async function assertRules(mode) {
  const { KEIKO_CHAIN_CANARY: canary } = process.env;
  const asNamed = () => {
    const { status } = spawnSync(canary, [], { windowsHide: true, timeout: 60_000 });
    return (status !== 0) === (mode === "unsigned-refused");
  };
  await until(asNamed, RULES_MS, "not measured: the rules are not those of this mode");
}

function installOnce(folder, source) {
  const file = join(folder, "installed.json");
  if (!existsSync(file)) {
    const { installDir } = installFrom(join(folder, "consumer"), source);
    write(file, { installDir });
  }
  return read(file);
}

async function firstPart({ folder, saved, records, source }) {
  const artifact = installOnce(folder, source);
  rmSync(saved, { force: true });
  const root = mkdtempSync(join(folder, "r-"));
  const twin = await startCustomerShapeLiteLlmTwin({});
  const context = await setupProduct(root, PROFILE, artifact, twin);
  const { port, pairingSecret } = context;
  const twinPort = Number(new URL(twin.baseUrl).port);
  try {
    rmSync(context.repository, { recursive: true, force: true });
    createRepository(context.repository, "https://code.example.invalid/team/workbench-day.git");
    addMediumProject(context.repository);
    context.start();
    await exercise(context, records, async (day) => {
      await morning(day);
      const kept = await day.window.page().context().storageState();
      write(saved, { root, port, pairingSecret, twinPort, kept, worktree: day.root });
    });
  } finally {
    // Keiko stays as the person leaves it: the restart of the computer ends it.
    reportTimeline(context.stateDir);
    await twin.close();
  }
}

/** What the window shows of the task from before the restart, and how many tasks History holds. */
async function whatCameBack(day) {
  const state = await day.window.getAttribute("data-state");
  await day.window.getByRole("button", { name: "Coding History", exact: true }).first().click();
  const history = day.window.page().getByRole("region", { name: "Coding History", exact: true });
  await history.last().getByRole("listitem").first().waitFor({ timeout: 30_000 });
  const tasks = await history.last().getByRole("listitem").count();
  await openFromHistory(day.window);
  return { state, tasksInHistory: tasks };
}

async function secondPart({ saved, folder, records }) {
  const { root, port, pairingSecret, twinPort, kept, worktree } = read(saved);
  const twin = await startCustomerShapeLiteLlmTwin({ port: twinPort });
  const place = { root, profile: PROFILE, port, pairingSecret };
  const context = installedProduct(place, read(join(folder, "installed.json")), twin);
  const day = { context, records, root: worktree };
  try {
    await step(day, "keiko-started-after-restart-of-the-computer", async () => {
      context.start();
      return {};
    });
    const work = async ({ window, workbench, picture }) => {
      await sleep(5_000);
      Object.assign(day, { window, workbench, picture });
      await step(day, "window-after-restart-of-the-computer", () => whatCameBack(day));
      await afternoon(day);
      if (process.env.KEIKO_DAY_ONLY !== "followups") await breaksInARow(day);
    };
    await openAgain(context, { name: "day-after", kept, work });
    context.stop();
  } finally {
    reportTimeline(context.stateDir);
    await twin.close();
  }
}

async function main([mode, part, results, ...source]) {
  // One chain never goes on with the installation or the state of an earlier one.
  const id = process.env.KEIKO_CHAIN_ID ?? "0";
  const folder = join(realpathSync(homedir()), `keiko-day-${id}`);
  mkdirSync(folder, { recursive: true });
  const saved = join(folder, `${mode}.json`);
  const records = [];
  const out = join(results, `${mode}-${part}.json`);
  try {
    await assertRules(mode);
    const place = { folder, saved, records, source };
    await (part === "before" ? firstPart(place) : secondPart(place));
  } catch (error) {
    process.stdout.write(`${error.stack}\n`);
    records.push({ step: `${part}-broke`, broke: error.message.split("\n")[0].slice(0, 300) });
    process.exitCode = 1;
  } finally {
    write(out, records);
    const odd = notAsPlanned(records);
    writeFileSync(
      join(results, `${mode}-${part}.count`),
      `${String(records.length)} ${String(odd.length)} ${odd.map((entry) => entry.step).join(",")}\n`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2));
  // Whatever is still open must not keep the machine from its restart.
  process.exit();
}
