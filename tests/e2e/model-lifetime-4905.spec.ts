import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { artifactUnderTest, assertArtifactShell } from "./support/artifact-under-test.js";
import { E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { HERMETIC_OUTBOUND_ENV } from "./support/dev-server-env.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./support/file-history-2531.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

// #4905: the journeys a person takes once, through the real stack with no route mocks: connect a
// gateway on a first start, activate a model, stop an answer and send again, and find the model
// still active after Keiko was restarted. The test owns its server, because it has to stop it.

const ROOT = process.cwd();
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

async function ready(child: ChildProcess, url: string): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) throw new Error("it ended early");
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

// A server that does not come up is stopped again, and the failure says what it wrote.
async function start(
  args: readonly string[],
  env: Record<string, string>,
  readyUrl: string,
  cwd = ROOT,
): Promise<ChildProcess> {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...HERMETIC_OUTBOUND_ENV, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => {
    errors = `${errors}${chunk.toString("utf8")}`.slice(-4_000);
  });
  try {
    await expect.poll(() => ready(child, readyUrl), { timeout: 60_000 }).toBe(true);
  } catch (error) {
    await stop(child);
    throw new Error(`${args.join(" ")} did not start: ${errors}`, { cause: error });
  }
  return child;
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (child?.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
  });
  child.kill();
  await exited;
}

async function pair(page: Page, origin: string): Promise<void> {
  const { mintLauncherPairingAttestation } = await import("@oscharko-dev/keiko-server");
  const issuedAtMs = Date.now();
  const response = await page
    .context()
    .request.post(`${origin}/api/coding-workbench/app-session/pair`, {
      headers: { Origin: origin, ...MUTATION_HEADERS },
      data: mintLauncherPairingAttestation({
        secret: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
        requestId: `req_model_lifetime_${String(issuedAtMs)}`,
        issuedAtMs,
      }),
    });
  expect(response.ok()).toBe(true);
}

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(180_000);

test("connect, activate, stop and send again, and stay active after a restart @smoke", async ({
  page,
  browserName,
}) => {
  // The restart belongs to this test's private instance, including in the installed lab.
  test.skip(browserName !== "chromium");
  const artifact = artifactUnderTest();
  const state = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-lifetime-")));
  const project = join(state, "project");
  mkdirSync(project);
  const modelPort = await freePort();
  const port = await freePort();
  const origin = `http://127.0.0.1:${String(port)}`;
  const keikoArgs = [
    artifact?.bin ?? "tests/e2e/support/keiko-from-packages.mjs",
    "ui",
    "--port",
    String(port),
    "--config",
    join(state, "keiko", "keiko.config.json"),
    "--ui-db",
    join(state, "keiko", "ui.sqlite"),
  ];
  mkdirSync(join(state, "keiko"));
  const keikoEnv = {
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
    KEIKO_STATE_DIR: join(state, "keiko"),
    KEIKO_UI_DATA_DIR: join(state, "keiko"),
    KEIKO_MEMORY_DIR: join(state, "keiko", "memory"),
  };
  const startInstance = async (): Promise<ChildProcess> => {
    const child = await start(keikoArgs, keikoEnv, origin, artifact?.installDir);
    try {
      await assertArtifactShell(page.request, origin);
      return child;
    } catch (error) {
      await stop(child);
      throw error;
    }
  };
  let model: ChildProcess | undefined;
  let keiko: ChildProcess | undefined;
  try {
    model = await start(
      ["tests/e2e/support/model-mock-server.mjs"],
      { KEIKO_E2E_MODEL_PORT: String(modelPort) },
      `http://127.0.0.1:${String(modelPort)}/healthz`,
    );
    keiko = await startInstance();

    // First start: the setup dialog is there; its result stays until Continue, which reloads.
    await pair(page, origin);
    await page.goto(origin);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Connect Keiko to your internal LLMs");
    await expect(dialog).toHaveAccessibleDescription(/gateway URL and API token/u);
    // The empty announcers are always there; an alert that says something is the fault.
    await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toHaveCount(0);
    await expect(page.locator(".gw-error:visible")).toHaveCount(0);
    await dialog.getByLabel(/base url/i).fill(`http://127.0.0.1:${String(modelPort)}/v1`);
    await dialog.getByLabel(/api token/i).fill("e2e-token");
    await dialog.getByLabel(/deployment names/i).fill(E2E_CHAT_MODEL_ID);
    await dialog.getByRole("button", { name: /test & save/i }).click();
    const next = dialog.getByRole("button", { name: "Continue" });
    await expect(next).toBeVisible({ timeout: 60_000 });
    const reloaded = page.waitForEvent("load");
    await next.click();
    await reloaded;
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 60_000 });

    // Settings > Models: the first connection leaves the model active. A person can turn it off and
    // activate it again.
    await page.getByRole("button", { name: "Settings" }).click();
    const row = page.locator(`li[data-model-row=${JSON.stringify(E2E_CHAT_MODEL_ID)}]`);
    const status = row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`);
    await expect(status).toHaveText(/^Active/u, { timeout: 30_000 });
    await row.getByRole("button", { name: `More actions for ${E2E_CHAT_MODEL_ID}` }).click();
    await page.getByRole("menuitem", { name: /^Deactivate/u }).click();
    await expect(status).toHaveText(/Not active/u);
    await row.getByRole("button", { name: "Activate" }).click();
    await expect(status).toHaveText(/^Active/u, { timeout: 30_000 });

    // Stop a running answer, then send again.
    const request = page.context().request;
    const registered = await request.post(`${origin}/api/projects`, {
      headers: { Origin: origin, ...MUTATION_HEADERS },
      data: { path: project, name: "Model lifetime" },
    });
    expect(registered.ok(), await registered.text()).toBe(true);
    const created = await request.post(`${origin}/api/chats`, {
      headers: { Origin: origin, ...MUTATION_HEADERS },
      data: { projectPath: project, title: "Lifetime", selectedModel: E2E_CHAT_MODEL_ID },
    });
    expect(created.status()).toBe(201);
    const { chat: record } = (await created.json()) as { readonly chat: { readonly id: string } };
    await page.addInitScript(
      ({ argument: { chatId }, storageKeys }) => {
        window.localStorage.setItem(
          storageKeys.workspace,
          JSON.stringify([
            {
              id: "e2e-lifetime-chat",
              type: "chat",
              x: 64,
              y: 40,
              w: 900,
              h: 640,
              z: 10,
              cfg: { chatId, title: "Lifetime" },
              max: false,
            },
          ]),
        );
      },
      await workspaceStorageArgs(page, { chatId: record.id }, origin),
    );
    await page.goto(origin);
    const chat = page.getByRole("region", { name: "Chat — Lifetime" });
    const message = chat.getByRole("textbox", { name: "Chat message" });
    const send = chat.getByRole("button", { name: "Send message" });
    const cancel = chat.getByRole("button", { name: "Cancel response" });
    await message.fill("KEIKO_E2E_PACED delay=200 cps=20 chars=2000 Describe the release.");
    await send.click();
    // The answer is running: its first words are on screen before it is cancelled.
    await expect(chat.getByText("Keiko waits.").first()).toBeVisible();
    await cancel.click();
    await expect(cancel).toHaveCount(0);
    await message.fill("Are you still there?");
    await send.click();
    await expect(chat.getByText("KEIKO_E2E_STREAM_OK")).toBeVisible({ timeout: 30_000 });

    // Clearing a sent draft is saved shortly after its answer. Stopped before that, Keiko rightly restores
    // the older draft after its start, and the next question would be typed into it.
    await expect
      .poll(async () => {
        const draft = await request.get(`${origin}/api/chats/${record.id}/draft`);
        return ((await draft.json()) as { readonly text?: string }).text;
      })
      .toBe("");

    // Restart: same state, no new setup and no new activation.
    await stop(keiko);
    keiko = await startInstance();
    await pair(page, origin);
    await page.goto(origin);
    await message.fill("And after the restart?");
    await send.click();
    await expect(chat.getByText("KEIKO_E2E_STREAM_OK")).toHaveCount(2, { timeout: 30_000 });
    // Loaded and answering: the first-start setup did not come back.
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await stop(keiko);
    await stop(model);
    rmSync(state, { recursive: true, force: true });
  }
});
