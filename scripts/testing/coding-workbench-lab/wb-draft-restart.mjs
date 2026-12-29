// Run against an installed package with its matching native runtime. Only the model is synthetic.
// node scripts/testing/coding-workbench-lab/wb-draft-restart.mjs <installed Keiko package root>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { chromium, expect } from "@playwright/test";
import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { FIRST_WORKBENCH_WINDOW_ID } from "../../lib/first-workbench-window-id.mjs";
import { reserveLoopbackPort } from "../../lib/smoke-browser-pairing.mjs";
import { workspaceStorageArgs } from "../../lib/workspace-storage-fixture.mjs";
import { CSRF_HEADERS, mintPairing } from "./lab-common.mjs";
import { chooseOption, selectCheckout, waitForWorkbench, watchRun } from "./wb-ui.mjs";

const draftPath = "/api/coding-workbench/drafts/" + FIRST_WORKBENCH_WINDOW_ID;
const instructions = (page) => page.getByLabel("Task instructions");
const text = "Investigate the import failure after the restart.";

function seedRepository(root) {
  const repository = join(root, "fixture");
  mkdirSync(repository);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repository,
      stdio: "pipe",
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  git("init", "-b", "main", "--template=");
  git("remote", "add", "origin", "https://example.invalid/team/fixture.git");
  writeFileSync(join(repository, "README.md"), "Synthetic restart fixture.\n");
  git("add", "README.md");
  git(
    "-c",
    "user.name=Lab",
    "-c",
    "user.email=lab@example.invalid",
    "commit",
    "-m",
    "Seed project",
  );
  return repository;
}

function lifecycle(app, root, port, secret, config) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("KEIKO_")),
  );
  const cli = (verb) =>
    execFileSync(
      process.execPath,
      [
        join(app, "dist", "cli", "index.js"),
        verb,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--state-dir",
        join(root, "state"),
        ...(verb === "start" ? ["--no-open"] : []),
      ],
      {
        cwd: app,
        stdio: "pipe",
        timeout: 120_000,
        env: {
          ...env,
          KEIKO_OS_KEYCHAIN: "off",
          KEIKO_CONFIG_FILE: config,
          KEIKO_DEFAULT_API_KEY: CUSTOMER_SHAPE_API_KEY,
          KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret,
        },
      },
    );
  return cli;
}

async function pairedPage(profile, port, secret, restore) {
  const context = await chromium.launchPersistentContext(profile, {
    baseURL: "http://127.0.0.1:" + String(port),
    headless: true,
    locale: "en-US",
    viewport: { width: 1600, height: 1200 },
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const { fragment } = await mintPairing({ KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret });
    const paired = page.waitForResponse((r) =>
      r.url().endsWith("/api/coding-workbench/app-session/pair"),
    );
    // A provisional value alone cannot prove restoration: the delayed binding must first
    // displace the restored history task, triggering the exact path under test.
    const restoration = { cleared: false, writes: 0 };
    page.on("request", (request) => {
      if (request.method() === "PUT" && request.url().endsWith(draftPath)) restoration.writes += 1;
      if (request.method() === "POST" && request.url().endsWith("/api/diagnostics/client")) {
        const scope = request.postDataJSON().codingHistoryScope;
        if (scope?.reason === "detail-cleared") restoration.cleared = true;
        if (scope) console.log("history", scope.reason);
      }
    });
    if (restore) {
      const loaded = page.waitForResponse(
        (r) => r.url().includes("/api/coding-workbench/history/") && r.ok(),
      );
      loaded.catch(() => undefined);
      await page.route("**/api/task-workspaces/active*", async (route) => {
        const reply = await route.fetch();
        await loaded;
        await route.fulfill({ response: reply });
      });
    }
    await page.goto("/" + fragment);
    assert.ok((await paired).ok());
    return { page, restoration };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function finishTask(page, workbench) {
  const fresh = workbench.getByRole("button", { name: "New task", exact: true });
  await chooseOption(page, "Coding model", CUSTOMER_SHAPE_MODEL);
  await chooseOption(page, "Run authority", "Ask for approval");
  const place = workbench.getByRole("combobox", { name: "Work in", exact: true });
  await expect(place).not.toHaveAttribute("aria-busy", "true");
  if ((await place.textContent())?.trim() !== "New local worktree")
    await chooseOption(page, "Work in", "New local worktree");
  await instructions(page).fill("Reply briefly about the synthetic project.");
  const started = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      r.url().endsWith("/api/coding-workbench/runtime/runs") &&
      r.ok(),
  );
  await page.getByRole("button", { name: "Start coding run", exact: true }).click();
  const body = await (await started).json();
  const last = await watchRun(page, body.runId ?? body.snapshot.runId, {
    approve: "none",
    deadline: Date.now() + 240_000,
  });
  assert.equal(last.state, "succeeded");
  await fresh.click();
  await expect(instructions(page)).toHaveValue("");
}

async function store(page, value) {
  const saved = page.waitForResponse(
    (r) =>
      r.url().endsWith(draftPath) &&
      r.request().method() === "PUT" &&
      r.request().postDataJSON().text === value,
  );
  await instructions(page).fill(value);
  assert.ok((await saved).ok());
  const check = await (await page.request.get(draftPath)).json();
  assert.equal(check.text, value);
  return check.revision;
}

async function plantFault(page) {
  const { storageKeys } = await workspaceStorageArgs(page, {});
  const target = { key: storageKeys.workspace, id: FIRST_WORKBENCH_WINDOW_ID };
  // Establish that New task was persisted before deleting just the run binding.
  await page.waitForFunction(({ key, id }) => {
    const win = JSON.parse(globalThis.localStorage.getItem(key) ?? "[]").find(
      (item) => item.id === id,
    );
    return Boolean(win?.cfg?.leftRunId) && !win.cfg.heldDraftTaskId;
  }, target);
  await page.evaluate(({ key, id }) => {
    const windows = JSON.parse(globalThis.localStorage.getItem(key));
    const win = windows.find((item) => item.id === id);
    if (!win?.cfg?.leftRunId || win.cfg.heldDraftTaskId)
      throw new Error("Expected an unbound draft after New task");
    delete win.cfg.leftRunId;
    globalThis.localStorage.setItem(key, JSON.stringify(windows));
  }, target);
}

async function prepare(page, repository) {
  await selectCheckout(page, repository, "main");
  const ready = await page.request.post("/api/gateway/readiness", {
    headers: CSRF_HEADERS,
    data: { modelId: CUSTOMER_SHAPE_MODEL },
  });
  assert.ok(ready.ok());
  await page.reload();
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const workbench = await waitForWorkbench(page);
  await finishTask(page, workbench);
  await finishTask(page, workbench);
  const revision = await store(page, text);
  await plantFault(page);
  return revision;
}

async function verify(page, revision, restoration) {
  await waitForWorkbench(page);
  await expect.poll(() => restoration.cleared).toBe(true);
  await expect(instructions(page)).toHaveValue(text);
  const stored = await (await page.request.get(draftPath)).json();
  assert.equal(stored.revision, revision);
  assert.equal(stored.text, text);
  assert.equal(restoration.writes, 0);
  assert.equal(await store(page, ""), revision + 1);
  await page.reload();
  await waitForWorkbench(page);
  await expect(instructions(page)).toHaveValue("");
  const cleared = await (await page.request.get(draftPath)).json();
  assert.equal(cleared.revision, revision + 1);
  assert.equal(cleared.text, "");
}

async function main(app, root, twin) {
  const repository = seedRepository(root);
  const config = join(root, "gateway.json");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl);
  const port = await reserveLoopbackPort();
  const secret = randomBytes(32).toString("hex");
  const cli = lifecycle(app, root, port, secret, config);
  const profile = join(root, "profile");
  async function visit(run, restore = false) {
    cli("start");
    try {
      const { page, restoration } = await pairedPage(profile, port, secret, restore);
      try {
        return await run(page, restoration);
      } finally {
        await page.context().close();
      }
    } finally {
      cli("stop");
    }
  }
  const revision = await visit((page) => prepare(page, repository));
  await visit(async (page, restoration) => {
    await verify(page, revision, restoration);
  }, true);
  console.log(
    "PASS: saved draft survived a restart without the run binding and explicit deletion persisted.",
  );
}

if (process.argv.includes("--help")) {
  process.stdout.write("Usage: node wb-draft-restart.mjs <installed Keiko package directory>\n");
  process.exit(0);
}
assert.equal(process.argv.length, 3, "Pass the installed Keiko package directory");
const root = realpathSync(
  mkdtempSync(join(process.env.KEIKO_LAB_SCRATCH ?? homedir(), "keiko-draft-")),
);
const twin = await startCustomerShapeLiteLlmTwin();
try {
  await main(resolve(process.argv[2]), root, twin);
} finally {
  await twin.close();
  rmSync(root, { recursive: true, force: true });
}
