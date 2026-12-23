// Accessibility lab (#4958): the fixture data that makes windows show content instead of only empty
// states: one registered project that is a Git repository with one modified file, and one chat with
// an answered turn from the local model mock. The project, the model activation and the chat go
// through the HTTP API the interface uses; the turn is sent through the chat window itself.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { URLSearchParams } from "node:url";
import { CHAT_MODEL_ID } from "./lab-env.mjs";
import { openShell } from "./surface.mjs";

const FIXTURE_PROJECT_NAME = "Lab project";
const FIXTURE_CHAT_TITLE = "Lab chat";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };

// The uncommitted change the Git surfaces show; a discard or revert would put the committed text back.
const CHANGED_APP_SOURCE = "export const fixtureValue = 2;\n";

/**
 * The fixture after the run: the file the delete confirmation is opened on still exists and the
 * uncommitted change is still there, so no delete, discard or revert went through.
 */
export function fixtureIntact(fixtureDir) {
  const root = join(fixtureDir, "project");
  const changed = join(root, "src", "app.ts");
  return (
    existsSync(join(root, "README.md")) &&
    existsSync(changed) &&
    readFileSync(changed, "utf8") === CHANGED_APP_SOURCE
  );
}

/** The environment without GIT_* variables, so no outer GIT_DIR or GIT_WORK_TREE redirects git. */
function gitFreeEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
}

/** A small Git repository with one committed and then modified file. */
function createProjectFixture(fixtureDir) {
  const root = join(fixtureDir, "project");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Accessibility lab fixture\n", "utf8");
  writeFileSync(join(root, "src", "app.ts"), "export const fixtureValue = 1;\n", "utf8");
  // An empty file, not the null device: Git for Windows cannot read "\\.\nul" as a configuration.
  const emptyConfig = join(fixtureDir, "empty.gitconfig");
  writeFileSync(emptyConfig, "", "utf8");
  const git = (args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=lab@keiko.invalid",
        "-c",
        "user.name=Keiko Accessibility Lab",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        windowsHide: true,
        stdio: "ignore",
        // Neither the system nor the person's global Git configuration (hooks, templates) applies.
        env: {
          ...gitFreeEnv(),
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: emptyConfig,
        },
      },
    );
  git(["init", "--initial-branch=main"]);
  git(["add", "."]);
  git(["commit", "-m", "chore: accessibility lab fixture"]);
  writeFileSync(join(root, "src", "app.ts"), CHANGED_APP_SOURCE, "utf8");
  return root;
}

async function expectOk(response, what) {
  if (!response.ok()) throw new Error(`${what} failed with status ${String(response.status())}`);
  return response.json();
}

/**
 * Registers the project, activates the mock chat model, creates the chat and answers one turn
 * through the chat window.
 */
export async function seedFixtures(browser, lab) {
  const root = createProjectFixture(lab.fixtureDir);
  const { context, page } = await openShell(browser, lab, { lang: "en", theme: "dark" });
  try {
    await expectOk(
      await page.request.post("/api/projects", {
        headers: MUTATION_HEADERS,
        data: { path: root, name: FIXTURE_PROJECT_NAME },
      }),
      "Registering the fixture project",
    );
    // No chat model is active in a fresh server until a person activates it in Settings > Models;
    // this is the same explicit check that page sends (ADR-0171 D2).
    await expectOk(
      await page.request.post("/api/gateway/readiness", {
        headers: MUTATION_HEADERS,
        data: { modelId: CHAT_MODEL_ID, options: { probes: ["chat"] } },
      }),
      "Activating the fixture chat model",
    );
    const created = await expectOk(
      await page.request.post("/api/chats", {
        headers: MUTATION_HEADERS,
        data: { projectPath: root, title: FIXTURE_CHAT_TITLE, selectedModel: CHAT_MODEL_ID },
      }),
      "Creating the fixture chat",
    );
    // The workspace reads its chat list when it loads, so the new chat shows after a reload.
    await page.reload();
    await page.locator("header.header").waitFor({ timeout: 60_000 });
    await answerOneTurn(page, created.chat, root);
    return { projectRoot: root, chatId: created.chat.id };
  } finally {
    await context.close();
  }
}

const TURN_TIMEOUT_MS = 60_000;

/** True once the server has stored an assistant turn for the chat. */
async function assistantTurnStored(page, chat, projectPath) {
  const params = new URLSearchParams({ chatId: chat.id, projectPath });
  const response = await page.request.get(`/api/chats/messages?${params.toString()}`);
  return response.ok() && (await response.text()).includes('"assistant"');
}

async function answerOneTurn(page, chat, projectPath) {
  const nav = page.getByRole("navigation", { name: "Primary workspace navigation" });
  await nav.getByRole("button", { name: "Chat History", exact: true }).click();
  await page
    .getByRole("button", { name: new RegExp(`^${chat.title} `, "u") })
    .first()
    .click();
  const chatWindow = page.getByRole("region", { name: new RegExp(`^Chat — ${chat.title}`, "u") });
  await chatWindow
    .getByRole("textbox", { name: "Chat message" })
    .fill("Say hello to the accessibility lab.");
  await chatWindow.getByRole("button", { name: "Send message" }).click();
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  while (!(await assistantTurnStored(page, chat, projectPath))) {
    if (Date.now() > deadline) throw new Error("The fixture turn was not answered in time.");
    await page.waitForTimeout(500);
  }
}
