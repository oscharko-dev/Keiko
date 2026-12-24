// Two open follow-ups that wait only for a run on an installed package (#4936).
//
//   node customer-followups.mjs open RESULTS npm VERSION          FU-1218-02.4: fresh first openings
//   node customer-followups.mjs cold-prepare RESULTS npm VERSION  FU-1221-36.1: install before a restart
//   node customer-followups.mjs cold-1..cold-5 RESULTS npm VERSION   one `keiko start` after a restart
//
// The negative controls: every `open` run ends with one opening of a project whose HEAD Git cannot read,
// which must not count as clean; `cold-5` adds a start with a one second limit, which has to fail.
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
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { installFrom } from "./customer-package.mjs";
import { installedProduct, setupProduct } from "./customer-product.mjs";
import { withPersonsWindow } from "./customer-window.mjs";
import { prepareWorkbench } from "./customer-workbench.mjs";

const OPENINGS = 20;
const SETTLE_MS = 15_000;
const NOTICE = /selected checkout could not be opened/iu;

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function installOnce(folder, source) {
  const file = join(folder, "installed.json");
  if (!existsSync(file)) {
    const { installDir } = installFrom(join(folder, "consumer"), source);
    write(file, { installDir });
  }
  return read(file);
}

async function openOnce(folder, artifact, twin, name, broken) {
  const root = mkdtempSync(join(folder, `${name}-`));
  const context = await setupProduct(root, "followup-open", artifact, twin);
  const record = { step: name };
  try {
    context.start();
    // The project is added and chosen as "Local"; the window below is the first that ever shows it.
    await prepareWorkbench(context);
    if (broken) writeFileSync(join(context.repository, ".git", "HEAD"), "not a reference\n");
    await withPersonsWindow(context, context.repository, {
      watch: async () => undefined,
      work: async ({ window, workbench, picture }) => {
        await workbench.chooseOption(window.page(), "Work in", "Local").catch((error) => {
          record.placeNotChosen = error.message.split("\n")[0].slice(0, 200);
        });
        await sleep(SETTLE_MS);
        record.notice = NOTICE.test(await window.innerText());
        record.place = await window
          .getByRole("combobox", { name: "Work in" })
          .innerText({ timeout: 5_000 })
          .catch(() => "unread");
        const shown = (await window.innerText()).split("\n").filter(Boolean);
        // A clean first opening shows the place, the branch of the test project and no notice.
        record.clean = !record.notice && record.place.trim() === "Local" && shown.includes("main");
        record.told = (await window.innerText())
          .split("\n")
          .filter(Boolean)
          .slice(-14)
          .join(" | ")
          .slice(-600);
        await picture(`${name}.png`);
      },
    });
  } catch (error) {
    record.broke = `${error.name}: ${error.message.split("\n")[0]}`.slice(0, 300);
  } finally {
    context.stop();
  }
  process.stdout.write(`followup ${JSON.stringify(record)}\n`);
  return record;
}

async function openings(folder, source, records) {
  const artifact = installOnce(folder, source);
  const twin = await startCustomerShapeLiteLlmTwin({});
  const wanted = Number(process.env.KEIKO_FOLLOWUP_OPENINGS ?? OPENINGS);
  try {
    for (let index = 1; index <= wanted; index += 1) {
      const record = await openOnce(folder, artifact, twin, `open-${String(index)}`, false);
      record.odd = record.broke !== undefined || record.clean !== true;
      records.push(record);
    }
    const control = await openOnce(folder, artifact, twin, "open-control", true);
    // The control is as planned only when the opening is seen as not clean.
    control.odd = control.clean === true;
    records.push(control);
  } finally {
    await twin.close();
  }
}

function timedStart(context, step, more = []) {
  const began = Date.now();
  const record = { step, started: false };
  try {
    const said = String(context.start(false, more));
    record.started = true;
    record.said = said.trim().split("\n").slice(-2).join(" | ").slice(-300);
  } catch (error) {
    record.said = String(error.stderr ?? error.message)
      .trim()
      .slice(-300);
  }
  record.seconds = Math.round((Date.now() - began) / 1_000);
  process.stdout.write(`followup ${JSON.stringify(record)}\n`);
  return record;
}

async function cold(part, folder, source, records) {
  const saved = join(folder, "cold.json");
  const artifact = installOnce(folder, source);
  const twin = await startCustomerShapeLiteLlmTwin({});
  try {
    if (part === "cold-prepare") {
      const root = mkdtempSync(join(folder, "cold-"));
      const context = await setupProduct(root, "followup-cold", artifact, twin);
      const record = timedStart(context, part);
      context.stop();
      record.odd = !record.started;
      records.push(record);
      write(saved, { root, port: context.port, pairingSecret: context.pairingSecret });
      return;
    }
    const place = { ...read(saved), profile: "followup-cold" };
    const context = installedProduct(place, artifact, twin);
    // Once, as a person types it after signing in; no second attempt.
    const record = timedStart(context, part);
    record.odd = !record.started;
    records.push(record);
    context.stop();
    if (part === "cold-5") {
      const control = timedStart(context, "cold-control", ["--start-timeout", "1"]);
      control.odd = control.started;
      records.push(control);
      context.stop();
    }
  } finally {
    await twin.close();
  }
}

async function main([part, results, ...source]) {
  const id = process.env.KEIKO_CHAIN_ID ?? "0";
  const folder = join(realpathSync(homedir()), `keiko-followups-${id}`);
  mkdirSync(folder, { recursive: true });
  mkdirSync(results, { recursive: true });
  const records = [];
  try {
    if (part === "open") await openings(folder, source, records);
    else await cold(part, folder, source, records);
  } catch (error) {
    process.stdout.write(`${error.stack}\n`);
    records.push({ step: `${part}-broke`, broke: error.message.split("\n")[0], odd: true });
    process.exitCode = 1;
  } finally {
    const odd = records.filter((record) => record.odd);
    write(join(results, `plain-${part}.json`), records);
    writeFileSync(
      join(results, `plain-${part}.count`),
      `${String(records.length)} ${String(odd.length)} ${odd.map((record) => record.step).join(",")}\n`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2));
  // Whatever is still open must not keep the machine from its restart.
  process.exit();
}
