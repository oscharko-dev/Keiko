import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";
import { TERMINAL_STATES, CSRF_HEADERS } from "../coding-workbench-lab/lab-common.mjs";
import { startRun } from "../coding-workbench-lab/wb-ui.mjs";
import { api, freshBrowser, model } from "./browser.mjs";
import { evidence, alive, running } from "./fixture.mjs";

const runs = "/api/coding-workbench/runtime/runs/";
const quiet = "Run without the Windows sandbox?";
const buildTrust = "Trust this repository's build files";
const atMost = 120_000;
const load = (page, id) => api(page, "GET", runs + id);
async function snapshot(page, id) {
  const value = await load(page, id);
  return value.snapshot ?? value;
}

function logged(ctx, id, op, value) {
  return ctx
    .lines()
    .some(
      (entry) =>
        entry.op === op &&
        entry.correlationId === id &&
        Object.entries(value).every(([key, expected]) => entry[key] === expected),
    );
}
async function witnessed(ctx, id, op, value) {
  await expect.poll(() => logged(ctx, id, op, value), { timeout: 10_000 }).toBe(true);
  return logged(ctx, id, op, value);
}

async function begin(ctx, name) {
  const { page, workbench, script, mode } = ctx;
  if (ctx.record) delete ctx.record.probeState;
  const turn = script.begin(name);
  const id = await startRun(page, workbench, { mode, model, text: turn.text });
  return {
    id,
    turn,
    prompts: 0,
    decided: new Set(),
    grants: [],
    trustBefore: 0,
    authorities: new Set(),
  };
}

function ensureGate(snapshot, run) {
  const pending = snapshot.pendingPermission;
  if (!pending) throw new Error("ambiguous permission");
  if (run.turn.failed || run.turn.completed >= run.turn.calls.length)
    throw new Error("unscripted permission");
  return pending;
}
async function allowStep(page, run, status) {
  if (run.decided.has(status.pendingPermission?.requestId)) return;
  const gate = ensureGate(status, run);
  const path = runs + run.id + "/approvals";
  const response = await page.request.post(path, {
    headers: CSRF_HEADERS,
    data: {
      requestId: gate.requestId,
      expectedRevision: status.revision,
      decision: "approved",
      grantScope: "once",
    },
  });
  if (!response.ok()) throw new Error("permission refused");
  run.decided.add(gate.requestId);
  run.grants.push(run.turn.calls[run.turn.completed]?.name);
}

async function answer({ page, repo }, run, status) {
  if (await page.getByText(quiet, { exact: true }).isVisible()) throw new Error("packagePrompt");
  if (status.state === "paused") {
    if (status.pauseReason !== "workspace-script-trust" || run.prompts > 0)
      throw new Error("trust");
    const button = page.getByRole("button", { name: buildTrust, exact: true });
    await button.waitFor({ state: "visible" });
    if (existsSync(join(repo, ".git", "checks"))) throw new Error("late trust");
    run.prompts += 1;
    run.trustBefore = Number(
      ["npm test", "npm.cmd test"].includes(run.turn.calls[run.turn.completed]?.args.command),
    );
    await button.click();
    await expect
      .poll(async () => (await snapshot(page, run.id)).state, { timeout: 30_000 })
      .not.toBe("paused");
    return;
  }
  if (status.state === "awaiting-approval") await allowStep(page, run, status);
  const button = page
    .locator('section[aria-labelledby="changeset-review-title"]')
    .getByRole("button", { name: "Apply change", exact: true });
  if ((await button.isVisible()) && (await button.isEnabled())) await button.click();
}
async function observe(ctx, run, ready) {
  const end = Date.now() + atMost;
  while (Date.now() < end) {
    if (ctx.record && run.turn.catalog) ctx.record.catalog = run.turn.catalog;
    if (run.turn.failed) throw run.turn.failed;
    const state = await snapshot(ctx.page, run.id);
    if (ctx.record) {
      ctx.record.probeState = {
        state: state.state,
        completed: run.turn.completed,
        finished: run.turn.finished,
        approvals: run.decided.size,
      };
    }
    if (run.turn.failed) throw run.turn.failed;
    if (state.effectiveMode !== undefined) run.authorities.add(state.effectiveMode);
    if (await ready(state)) return state;
    if (TERMINAL_STATES.includes(state.state)) throw new Error("early terminal");
    await answer(ctx, run, state);
    await delay(150);
  }
  throw new Error("unfinished turn");
}

export async function task(ctx, key) {
  const run = await begin(ctx, key);
  const status = await observe(ctx, run, (state) => state.state === "succeeded");
  if (run.turn.failed) throw run.turn.failed;
  if (!run.turn.finished || run.turn.completed !== run.turn.calls.length)
    throw new Error("tool sequence");
  return { ...run, status };
}
function checks(repo) {
  return readFileSync(join(repo, ".git", "checks"), "utf8");
}

export async function reverse(ctx, id, action) {
  const { page } = ctx;
  const snapshotBefore = await snapshot(page, id);
  const response = await api(page, "POST", runs + id + "/revert", {
    requestId: randomUUID(),
    expectedRevision: snapshotBefore.revision,
    action,
  });
  if ((response.snapshot ?? response).state !== "succeeded")
    throw new Error("revert did not settle");
}

function checkWindowsTools(ctx, check, turn) {
  if (process.platform === "win32")
    check(
      "search",
      turn.calls.some(
        (call) => call.name === "keiko_repository_search" && call.marker === "sum.cjs",
      ),
    );
  if (process.platform === "win32") {
    check("guidance", turn.instructed);
    const commands = turn.calls
      .filter((call) => call.name === "shell")
      .map((call) => call.args.command);
    const attempts =
      ctx.policy === "AllSigned"
        ? ["npm test", "npm.cmd test", "npm.cmd test"]
        : ["npm test", "npm test"];
    check(
      "scriptStarter",
      commands.length === attempts.length &&
        attempts.every((value, index) => value === commands[index]),
    );
  }
}

async function repairTask(ctx, { check, measure }) {
  const { page, repo } = ctx;
  const first = await measure("read", () => task(ctx, "repair"));
  const { turn } = first;
  if (ctx.record) ctx.record.catalog = turn.catalog;
  check("read", turn.completed >= 1);
  checkWindowsTools(ctx, check, turn);
  check("permissions", ctx.mode.id !== "governed-assist" || first.decided.size > 0);
  check("create", evidence(repo).after[1]);
  check("failingTest", checks(repo).startsWith("R"));
  check("edit", evidence(repo).after[0]);
  check("repair", checks(repo) === "RG");
  check("passingTest", turn.completed === turn.calls.length && checks(repo) === "RG");
  if (process.platform !== "win32") {
    check("terminal", [
      turn.shell.length > 0 && turn.shell.every(Boolean),
      first.status.processGuardUnavailable !== true,
    ]);
  } else {
    const chosen = await witnessed(ctx, first.id, "runtime.process-guard.unavailable", {
      reason: "chosen-standalone",
    });
    check("terminal", [
      turn.shell.length > 0 && turn.shell.every(Boolean),
      chosen &&
        first.status.windowsSandboxDeclined === true &&
        first.status.processGuardUnavailable === true,
    ]);
  }
  await measure("undo", async () => {
    await expect(
      page.getByRole("button", { name: "Undo last request", exact: true }).first(),
    ).toBeVisible();
    await reverse(ctx, first.id, "undo");
  });
  check("undo", evidence(repo).before);
  await measure("restore", () => reverse(ctx, first.id, "restore"));
  check("restore", evidence(repo).after);
  return first;
}

async function interrupt(ctx, check) {
  const { page, repo } = ctx;
  const run = await begin(ctx, "interrupt");
  await observe(ctx, run, (status) => status.state === "running" && running(repo).length === 2);
  const pids = running(repo);
  if (pids.length !== 2 || !pids.every(alive)) throw new Error("command was not live");

  const peer = process.platform === "win32" ? await freshBrowser(ctx) : undefined;
  const live = await snapshot(page, run.id);
  const browserEvidence = [
    live.state === "running" && pids.every(alive),
    peer,
    live.windowsSandboxDeclined === true,
  ];
  await api(page, "POST", runs + run.id + "/stop", { requestId: run.id });
  const ended = await observe(ctx, run, (status) => TERMINAL_STATES.includes(status.state));
  await expect.poll(() => pids.filter(alive).length, { timeout: 30_000 }).toBe(0);
  if (process.platform === "win32")
    await witnessed(ctx, run.id, "runtime.process-guard.unguarded-reap", { outcome: "proven" });
  check(
    "children",
    pids.every((pid) => !alive(pid)),
  );
  check("stop", [ended.state, pids.filter(alive).length]);
  return { ...run, browserEvidence };
}

export async function journey(ctx, report) {
  const { check, measure } = report;
  const { repo } = ctx;
  const first = await repairTask(ctx, report);
  const held = await measure("stop", () => interrupt(ctx, check));
  const later = await measure("second", () => task(ctx, "again"));
  check(
    "second",
    later.id !== first.id && later.turn.shell.every(Boolean) && checks(repo) === "RGG",
  );
  const turns = [first, held, later];
  check(
    "mode",
    turns.map((run) => [...run.authorities].join(",")),
  );
  check("packagePrompt", ctx.helperQuestions);
  return {
    browser: held.browserEvidence,
    firstId: first.id,
    tools: first.turn.catalog,
    approvals: turns.map((run) => run.decided.size),
    grants: turns.map((run) => run.grants),
    trustPrompts: turns.map((run) => run.prompts),
    // SECURITY-SHELL-OK: whether every turn used the shell tool, not a spawn option.
    shell: turns.every((run) => run.turn.shell.length > 0 && run.turn.shell.every(Boolean)),
    trust: [first, held, later].map(({ id, prompts, trustBefore }) => ({
      id,
      prompts,
      trustBefore,
    })),
  };
}
