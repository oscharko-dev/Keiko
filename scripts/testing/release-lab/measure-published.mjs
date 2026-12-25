#!/usr/bin/env node
// Proves a published release as a person gets it (#4931): a standard account installs it from the
// public registry with `npm install --global`, asks `keiko --version`, starts it, uses the
// interface, lets one Workbench task run and stops it. The verdict counts what is still running.
//
//   node scripts/testing/release-lab/measure-published.mjs <version> <version> fresh <result.json>
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import {
  activateCustomerModel,
  selectRepository,
  startSimpleRun,
  watchRun,
} from "./customer-workbench.mjs";
import { chatTurn } from "./customer-chat.mjs";
import { reportTimeline } from "./customer-product.mjs";
import { attempt, installedServer, installRelease, npm, PACKAGE } from "./update-install.mjs";
import { hostCommand } from "./windows-command.mjs";
import { processTable } from "./windows-stale-parent.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";

const REGISTRY = "--registry=https://registry.npmjs.org/";
// What Keiko brings or starts; after a stop none of these may be new.
const OURS = /^(?:node|opencode|keiko[-a-z]*|rg|git|cmd|powershell)\.exe$/iu;
const SETTLE_MS = 15_000;

/** The integrity the registry states and the one of the file it hands out. */
async function integrity(version) {
  const name = `${PACKAGE.join("/")}@${version}`;
  const stated = (await npm(["view", name, "dist.integrity", REGISTRY])).stdout.trim();
  const folder = mkdtempSync(join(homedir(), "keiko-published-"));
  await npm(["pack", name, "--pack-destination", folder, REGISTRY]);
  const [file] = readdirSync(folder).filter((entry) => entry.endsWith(".tgz"));
  const digest = createHash("sha512")
    .update(readFileSync(join(folder, file)))
    .digest("base64");
  return { stated, downloaded: `sha512-${digest}` };
}

let person;

/** The command a person types, from the installer's own global folder on the path. */
function keiko(args) {
  // A person's own folder, so that Keiko keeps its state there and not beside the lab.
  person ??= mkdtempSync(join(homedir(), "keiko-person-"));
  const host = hostCommand("keiko", args);
  // SECURITY-SHELL-OK: hostCommand quotes every argument and refuses what cmd.exe cannot carry.
  const result = spawnSync(host.command, host.args, {
    shell: host.shell,
    cwd: person,
    encoding: "utf8",
    timeout: 180_000,
  });
  const said = `${result.stdout}${result.stderr}`.trim().replaceAll(/\s*\r?\n\s*/gu, " | ");
  return { code: result.status, said: said.slice(0, 400) };
}

/** The numbers of this account's own programs; the runner's are none of Keiko's. */
function ownPrograms() {
  const filter = `USERNAME eq ${process.env.USERNAME}`;
  const listed = execFileSync("tasklist.exe", ["/FI", filter, "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const own = new Set([...listed.matchAll(/^"[^"]*","(\d+)"/gmu)].map(([, pid]) => Number(pid)));
  // A list without this process would hide every leftover.
  if (!own.has(process.pid)) throw new Error("the list of this account's programs is no whole one");
  return own;
}

/**
 * Programs of this account that are there now and were not before. What this process starts to look,
 * and what those start, is not Keiko's.
 */
export function newPrograms(before, table, own, self = process.pid) {
  const known = new Set(before.map(({ pid, created }) => `${pid}.${created}`));
  const mine = new Set([self]);
  for (let added = true; added;) {
    added = false;
    for (const { pid, parent } of table)
      if (mine.has(parent) && !mine.has(pid)) added = Boolean(mine.add(pid));
  }
  return table
    .filter(({ pid, name, created }) => !known.has(`${pid}.${created}`) && OURS.test(name))
    .filter(({ pid }) => own.has(pid) && !mine.has(pid))
    .map(({ name }) => name.toLowerCase());
}

/** The page itself, as the browser asks for it. */
async function pageAnswers(port) {
  const response = await globalThis.fetch(`http://127.0.0.1:${port}/`);
  const type = response.headers.get("content-type") ?? "";
  return response.status === 200 && type.startsWith("text/html");
}

async function useInterface(server) {
  const session = await server.pair();
  const answers = await session.request("GET", "/api/config");
  const preflight = await session.request("GET", "/api/update/preflight");
  const page = await pageAnswers(server.port);
  await activateCustomerModel(session);
  const chat = await chatTurn(session);
  await selectRepository(session, server.repository);
  const run = await startSimpleRun(session, server.repository);
  const finished = await watchRun(session, run.runId);
  return {
    chat,
    interface: page ? answers.status : "no-page",
    runningVersion: preflight.json?.currentVersion ?? null,
    run: finished?.state ?? null,
  };
}

async function measure(version, publish) {
  const before = processTable();
  const facts = { version, sha512: await integrity(version) };
  const modules = (await npm(["root", "--global"])).stdout.trim();
  facts.install = await installRelease(modules, version);
  facts.versionSaid = keiko(["--version"]);
  // A person's own first start and stop, with no setting of the lab.
  facts.plainStart = keiko(["start", "--no-open"]);
  facts.plainStop = keiko(["stop"]);
  const twin = await startCustomerShapeLiteLlmTwin();
  const server = await installedServer(modules, twin);
  try {
    server.start();
    Object.assign(facts, await useInterface(server));
    server.stop();
    facts.stopped = true;
  } catch (error) {
    facts.broke = error.message.slice(0, 600);
  } finally {
    if (!facts.stopped) facts.finalStop = attempt(server.stop);
    publish(facts);
    reportTimeline(server.stateDir);
    await twin.close();
  }
  await sleep(SETTLE_MS);
  facts.left = newPrograms(before, processTable(), ownPrograms());
  publish({ ...facts, verdict: verdictOf(version, facts) });
}

// What a person expects, in the order they meet it, with the word for the first thing that is not so.
const EXPECTED = Object.freeze([
  ["broke", ({ broke }) => broke === undefined],
  ["other-file", ({ sha512 }) => sha512?.stated === sha512?.downloaded],
  ["not-installed", ({ install }, v) => install?.installed === v && install.exit === 0],
  [
    "other-version",
    ({ versionSaid }, v) => versionSaid?.code === 0 && versionSaid.said.includes(v),
  ],
  ["start-or-stop-failed", (f) => f.plainStart?.code === 0 && f.plainStop?.code === 0],
  ["interface-silent", (f, v) => f.interface === 200 && f.runningVersion === v],
  ["run-failed", ({ run }) => run === "succeeded"],
  ["programs-left", ({ left = [] }) => left.length === 0],
]);

/** One closed word; the first thing that is not as a person expects it. */
export function verdictOf(version, facts) {
  return EXPECTED.find(([, holds]) => !holds(facts, version))?.[0] ?? "green";
}

const [version, again, way, output] = process.argv.slice(2);
if (isMainModule(import.meta.url)) {
  if (way !== "fresh") throw new Error("the only way is fresh");
  if (version !== again)
    throw new Error("usage: measure-published.mjs VERSION VERSION fresh RESULT");
  await measure(version, (result) => {
    const text = `${JSON.stringify(result, null, 2)}\n`;
    writeFileSync(output, text);
    process.stdout.write(text);
  });
}
