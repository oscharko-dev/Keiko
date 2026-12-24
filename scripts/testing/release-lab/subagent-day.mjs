// A test day with a main model that hands work to a subagent with a model of its own, against real
// models behind one LiteLLM, with the published package. The person sets the gateway up in the visible
// dialog. Which model did the work is read from the gateway's log, never from the window. This is a
// measurement: it records what happened and fails only when the lab itself breaks.
//
//   node subagent-day.mjs npm VERSION      (environment: see subagent-day.sh)
//   node subagent-day.mjs setup VERSION    (only the setup through the dialog)
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { mintPairing } from "../coding-workbench-lab/lab-common.mjs";
import {
  createRepository,
  lifecycle,
  reservePort,
} from "../qualify-coding-workbench-customer-shape.mjs";
import { withoutPaths } from "./customer-coding-task.mjs";
import { installFrom } from "./customer-package.mjs";
import { reportTimeline } from "./customer-product.mjs";
import { comeBack, withPersonsWindow } from "./customer-window.mjs";
import {
  ASK_FIRST,
  FULL_ACCESS,
  pairCustomerProduct,
  selectRepository,
  SUPERVISED,
} from "./customer-workbench.mjs";

const TASK_MS = 900_000;
const SETUP_MS = 900_000;
const ACTIVATE_MS = 900_000;

const setting = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`the environment names no ${name}`);
  return value;
};

const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

const PARTS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
const source = (part) => `src/${part}.js`;

/** A small project of invented code, with a helper agent that names its own model. */
function writeProject(root, helperModel) {
  createRepository(root, "https://code.example.invalid/team/synthetic.git");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  for (const part of PARTS) {
    writeFileSync(join(root, source(part)), `export const state = "todo";\n`);
  }
  const test = [
    'import assert from "node:assert/strict";',
    'import { readdirSync } from "node:fs";',
    'import { test } from "node:test";',
    'test("every part has a state", async () => {',
    '  for (const file of readdirSync(new URL("../src/", import.meta.url))) {',
    "    const { state } = await import(new URL(`../src/${file}`, import.meta.url));",
    "    assert.match(state, /^(todo|done)$/u);",
    "  }",
    "});",
    "",
  ].join("\n");
  writeFileSync(join(root, "test", "parts.test.js"), test);
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "subagent-day", private: true, type: "module", scripts: { test: "node --test test/" } })}\n`,
  );
  const agent = (model, description) => ({ mode: "subagent", model, description });
  writeFileSync(
    join(root, "opencode.json"),
    `${JSON.stringify({ agent: { helper: agent(helperModel, "Changes one file when asked."), ghost: agent("keiko-lab/no-such-model", "An agent whose model the gateway does not serve.") } }, null, 2)}\n`,
  );
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=Keiko Lab",
    "-c",
    "user.email=lab@example.invalid",
    "commit",
    "-qm",
    "Project",
  );
}

/** The gateway log's lines since `from`, counted by the model name that was asked. */
function modelCalls(from) {
  const file = setting("LAB_MODEL_LOG");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const counted = {};
  for (const line of lines.map((text) => JSON.parse(text)).filter(({ at }) => at * 1000 >= from)) {
    const key = `${line.model} ${line.status}`;
    counted[key] = (counted[key] ?? 0) + 1;
  }
  return counted;
}

const changed = (root) =>
  PARTS.filter((part) => readFileSync(join(root, source(part)), "utf8").includes('"done"'));

/** Puts the project back, so that every step starts from the same files. */
function reset(root) {
  git(root, "checkout", "-q", "--", ".");
  git(root, "clean", "-qfd");
}

const one = (part) =>
  `Use the helper agent (subagent type "helper") to set state to "done" in ${source(part)}. Do not edit the file yourself. Then run the tests with npm test and report what the helper answered.`;

const STEPS = [
  { step: "one-subagent", mode: SUPERVISED, parts: ["alpha"], text: one("alpha") },
  {
    step: "two-subagents",
    mode: SUPERVISED,
    parts: ["beta", "gamma"],
    text: `Start two helper agents (subagent type "helper") at the same time: one sets state to "done" in ${source("beta")}, the other in ${source("gamma")}. Do not edit files yourself. Then run npm test.`,
  },
  { step: "subagent-asks", mode: ASK_FIRST, parts: ["delta"], text: one("delta") },
  {
    step: "refused-model",
    mode: FULL_ACCESS,
    parts: ["epsilon"],
    text: `Use the agent "ghost" (subagent type "ghost") to set state to "done" in ${source("epsilon")}. Say which model it used.`,
  },
  {
    step: "stop-while-working",
    mode: SUPERVISED,
    parts: ["zeta"],
    text: one("zeta"),
    stopAt: "helper",
    then: { step: "after-stop", mode: SUPERVISED, parts: ["eta"], text: one("eta") },
  },
  {
    step: "restart-while-working",
    mode: SUPERVISED,
    parts: ["theta"],
    text: one("theta"),
    restartAt: "helper",
    then: { step: "after-restart", mode: SUPERVISED, parts: ["alpha"], text: one("alpha") },
  },
];

// 1.8.0 keeps a workspace read-only while Undo is offered (known, keiko-lab board and W3).
const HELD = /read-only while Undo is available/iu;

/** The environment Keiko and nothing else needs: no gateway file, so that it asks for the setup. */
function newProduct(root, artifact, port) {
  const pairingSecret = randomBytes(32).toString("hex");
  const stateDir = join(root, "state");
  const command = lifecycle(
    artifact.installDir,
    stateDir,
    port,
    join(root, "gateway.json"),
    pairingSecret,
    {
      npmRuntime: true,
    },
  );
  return { stateDir, port, pairingSecret, command, projects: join(root, "projects") };
}

/** Pairs the browser of a first start, where no window and no model exist yet. */
async function openFirstStart(page, product) {
  const { fragment } = await mintPairing({
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: product.pairingSecret,
  });
  await page.goto(`/${fragment}`);
  await sleep(3_000);
  await page.goto("/");
}

/** The setup as a new customer does it: the dialog of the first start, address, token, one button. */
async function setUpThroughDialog(product, pictures) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      locale: "en-US",
      baseURL: `http://localhost:${String(product.port)}`,
      viewport: { width: 1600, height: 1300 },
    });
    const page = await context.newPage();
    await openFirstStart(page, product);
    const dialog = page.getByRole("dialog").last();
    await dialog.waitFor({ timeout: 60_000 });
    await page.screenshot({ path: join(pictures, "setup-1-as-opened.png") });
    const fields = await dialog.locator("label").allInnerTexts();
    await dialog
      .getByLabel(/^Base URL/u)
      .first()
      .fill(setting("LAB_GATEWAY_URL"));
    await dialog
      .getByLabel(/^API token/u)
      .first()
      .fill(setting("LAB_GATEWAY_KEY"));
    const from = Date.now();
    await dialog.getByRole("button", { name: /save/iu }).first().click();
    let told = "";
    while (Date.now() - from < SETUP_MS && (await page.getByRole("dialog").count()) > 0) {
      told = await dialog.innerText().catch(() => told);
      if (/could not be verified|_FAILED/u.test(told)) break;
      await sleep(2_000);
    }
    const seconds = Math.round((Date.now() - from) / 1000);
    await sleep(3_000);
    await page.screenshot({ path: join(pictures, "setup-2-after-save.png") });
    const closed = (await page.getByRole("dialog").count()) === 0;
    const after = withoutPaths(await page.locator("body").innerText()).slice(-800);
    return {
      step: "setup",
      seconds,
      closed,
      fields: fields.map((text) => text.replaceAll("\n", " ")),
      told: closed ? after : withoutPaths(told).slice(-800),
      calls: modelCalls(from),
    };
  } finally {
    await browser.close();
  }
}

/** Activates both models as Keiko's model check does, and says what it answered. */
async function activate(product, models) {
  const session = await pairCustomerProduct(product);
  const answers = [];
  for (const modelId of models) {
    const from = Date.now();
    const { status, json } = await session.request(
      "POST",
      "/api/gateway/readiness",
      { modelId },
      {
        timeoutMs: ACTIVATE_MS,
      },
    );
    answers.push({
      step: `activate ${modelId}`,
      seconds: Math.round((Date.now() - from) / 1000),
      status,
      answer: withoutPaths(JSON.stringify(json ?? {})).slice(0, 600),
      calls: modelCalls(from),
    });
  }
  return answers;
}

/** Stops the run or restarts Keiko once the gateway has seen the subagent's model at work. */
async function disturb(step, { product, window, from, helperModel }) {
  const deadline = Date.now() + TASK_MS;
  while (Date.now() < deadline) {
    if (Object.keys(modelCalls(from)).some((key) => key.startsWith(`${helperModel} `))) break;
    await sleep(500);
  }
  if (step.stopAt !== undefined) {
    const stop = window.getByRole("button", { name: "Stop run", exact: true }).first();
    const offered = await stop.isVisible().catch(() => false);
    if (offered) await stop.click();
    return `stop ${offered ? "pressed" : "not offered"}`;
  }
  product.command("stop", false);
  await sleep(5_000);
  product.command("start", false);
  return "keiko stopped and started again";
}

/** Gives the window the task and waits for its end; what was refused is an answer too. */
async function attempt(step, { product, models, window, workbench, from }) {
  const page = window.page();
  const record = {};
  try {
    const task = { model: models.main, mode: step.mode, text: step.text, inSelectedPlace: true };
    const runId = await workbench.startRun(page, window.first(), task);
    const helperModel = models.helper;
    const disturbed =
      (step.stopAt ?? step.restartAt)
        ? disturb(step, { product, window: window.first(), from, helperModel })
        : undefined;
    const watched = workbench
      .watchRun(page, runId, { approve: "all", deadline: Date.now() + TASK_MS })
      .catch((error) => ({ state: `not watched: ${error.message.split("\n")[0]}` }));
    if (disturbed !== undefined) record.disturbed = await disturbed;
    const snapshot = await watched;
    record.state = snapshot.state;
    record.result = snapshot.result?.status;
    await sleep(3_000);
    if (step.restartAt !== undefined) await page.reload();
    await sleep(3_000);
  } catch (error) {
    record.refused = withoutPaths(error.message.split("\n")[0]);
  }
  return record;
}

/** Why the window does not let the person send, in the words it gives them. */
async function whyBlocked(window) {
  return window
    .locator("button.cmp-send")
    .first()
    .evaluate((button) =>
      (button.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => button.ownerDocument.getElementById(id)?.textContent ?? "")
        .join(" "),
    )
    .catch(() => "");
}

/** One task in the window as it is, with what the files and the gateway's log say afterwards. */
async function runTask(step, at) {
  const { product, window, pictures, repository, models } = at;
  const from = Date.now();
  const record = { step: step.step, mode: step.mode.label };
  Object.assign(record, await attempt(step, { ...at, product, from }));
  if (record.refused !== undefined) {
    const why = `${await whyBlocked(window.first())} ${await window
      .first()
      .innerText()
      .catch(() => "")}`;
    if (HELD.test(why)) record.known = "second message blocked while Undo is offered (1.8.0)";
  }
  await window.page().screenshot({ path: join(pictures, `${step.step}.png`) });
  record.seconds = Math.round((Date.now() - from) / 1000);
  record.changed = changed(repository);
  record.expected = step.parts;
  record.calls = modelCalls(from);
  record.subagentModelSeen = Object.keys(record.calls).includes(`${models.helper} ok`);
  record.told = withoutPaths(
    await window
      .first()
      .innerText()
      .catch(() => ""),
  ).slice(-700);
  return record;
}

/**
 * A step in a project and a window of its own. Its follow-up is the second message in that window; where
 * the known defect blocks it, it is noted, Keiko is started again and the task is still measured.
 */
async function runStep(step, { product, models, pictures }, note) {
  const repository = join(product.projects, step.step);
  writeProject(repository, models.helper);
  await selectRepository(await pairCustomerProduct(product), repository);
  await withPersonsWindow(product, repository, {
    watch: async () => undefined,
    work: async ({ window, workbench }) => {
      const at = { product, models, pictures, repository, window, workbench };
      note(await runTask(step, at));
      if (step.then === undefined) return;
      reset(repository);
      const next = await runTask(step.then, at);
      note(next);
      if (next.known === undefined) return;
      product.command("stop", false);
      product.command("start", false);
      const again = await comeBack(window.first(), product);
      note(
        await runTask(
          { ...step.then, step: `${step.then.step}-after-a-restart` },
          { ...at, window: again },
        ),
      );
    },
  });
}

async function measure(argv) {
  const [kind, ...requested] = argv;
  const models = { main: setting("LAB_MAIN_MODEL"), helper: setting("LAB_HELPER_MODEL") };
  const pictures = setting("LAB_PICTURES");
  const root = realpathSync(mkdtempSync(join(homedir(), "keiko-subagent-day-")));
  const artifact = installFrom(join(root, "app"), ["npm", ...requested]);
  const product = newProduct(root, artifact, await reservePort());
  const records = [];
  const note = (record) => {
    records.push(record);
    writeFileSync(join(pictures, "subagent-day.json"), `${JSON.stringify(records, null, 1)}\n`);
    process.stdout.write(
      `step ${record.step}: ${JSON.stringify({ ...record, fields: undefined, told: undefined })}\n`,
    );
  };
  product.command("start", false);
  try {
    note(await setUpThroughDialog(product, pictures));
    if (kind === "setup") return records;
    for (const record of await activate(product, [models.main, models.helper])) note(record);
    for (const step of STEPS) {
      await runStep(step, { product, models, pictures }, note).catch((error) =>
        note({ step: step.step, lab: withoutPaths(error.message.split("\n")[0]) }),
      );
    }
  } finally {
    reportTimeline(product.stateDir);
    product.command("stop", false);
  }
  return records;
}

if (isMainModule(import.meta.url)) {
  const records = await measure(process.argv.slice(2));
  const broken = records.filter(({ lab }) => lab !== undefined).length;
  const seen = records.filter(({ subagentModelSeen }) => subagentModelSeen).length;
  process.stdout.write(
    `subagent day: ${String(records.length)} records, subagent model seen in ${String(seen)}, ${String(broken)} not measured\n`,
  );
}
