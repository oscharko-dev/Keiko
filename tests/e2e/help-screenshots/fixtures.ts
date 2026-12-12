import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Chat, MemoryRecord } from "@oscharko-dev/keiko-contracts";
import type {
  CodingHistoryTask,
  MarkdownSkillSelectionView,
  PersonalMemoryProfileEntryWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { E2E_CHAT_MODEL_ID } from "../support/chat-model-activation.js";
import {
  activeWorkspace,
  fulfillJson,
  modelCatalog,
} from "../support/coding-workbench-live-runtime-fixtures.js";
import type { FixtureContent } from "./fixture-content.js";

/** The browser's fixed "now". Every date a window shows is derived from it. */
export const FIXED_NOW = new Date("2026-01-15T10:00:00Z");
const HOUR_MS = 3_600_000;

/** A neutral folder that exists only inside the producer's container. */
export const PROJECT_ROOT = "/projects/demo-shop";
/** The chat model keiko.help.config.json names. */
export const DEMO_CHAT_MODEL_ID = "demo-chat-model";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };

const PROJECT_FILES: Readonly<Record<string, string>> = {
  "README.md": "# Demo shop\n\nA small shop that shows how Keiko works with a project.\n",
  "package.json": '{\n  "name": "demo-shop",\n  "version": "1.0.0",\n  "private": true\n}\n',
  "docs/shipping.md": "# Shipping\n\nEvery order costs 4.90 euros.\n",
  "src/cart.ts":
    'import { shippingCosts } from "./shipping";\n\n' +
    "export interface CartItem {\n  readonly name: string;\n  readonly price: number;\n}\n\n" +
    "export function cartTotal(items: readonly CartItem[]): number {\n" +
    "  const goods = items.reduce((sum, item) => sum + item.price, 0);\n" +
    "  return goods + shippingCosts(goods);\n}\n",
  "src/shipping.ts":
    "export const SHIPPING_COSTS = 4.9;\n\n" +
    "export function shippingCosts(_goods: number): number {\n  return SHIPPING_COSTS;\n}\n",
  "tests/cart.test.ts":
    'import { cartTotal } from "../src/cart";\n\n' +
    'test("adds the shipping costs", () => {\n' +
    '  expect(cartTotal([{ name: "Cup", price: 10 }])).toBe(14.9);\n});\n',
};

const PROJECT_CHANGES: Readonly<Record<string, string>> = {
  "docs/shipping.md": "# Shipping\n\nOrders of 50 euros or more ship for free.\n",
  "src/shipping.ts":
    "export const SHIPPING_COSTS = 4.9;\nexport const FREE_SHIPPING_FROM = 50;\n\n" +
    "export function shippingCosts(goods: number): number {\n" +
    "  return goods >= FREE_SHIPPING_FROM ? 0 : SHIPPING_COSTS;\n}\n",
};

function writeProjectFiles(files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(PROJECT_ROOT, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

function git(args: readonly string[]): void {
  const date = new Date(FIXED_NOW.getTime() - 24 * HOUR_MS).toISOString();
  execFileSync("git", [...args], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}

/** One small repository with a fixed history and two uncommitted changes, one of them staged. */
export function createDemoProject(): void {
  rmSync(PROJECT_ROOT, { recursive: true, force: true });
  mkdirSync(PROJECT_ROOT, { recursive: true });
  writeProjectFiles(PROJECT_FILES);
  git(["init", "--quiet", "--initial-branch=main"]);
  git(["config", "user.email", "demo@keiko.invalid"]);
  git(["config", "user.name", "Demo"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["add", "."]);
  git(["commit", "--quiet", "-m", "Add the demo shop"]);
  writeProjectFiles(PROJECT_CHANGES);
  git(["add", "src/shipping.ts"]);
}

async function postJson(request: APIRequestContext, path: string, data: unknown): Promise<unknown> {
  const response = await request.post(path, { headers: MUTATION_HEADERS, data });
  expect(response.ok(), `${path}: ${String(response.status())}`).toBe(true);
  return response.json();
}

export async function registerDemoProject(request: APIRequestContext): Promise<void> {
  await postJson(request, "/api/projects", { path: PROJECT_ROOT, name: "demo-shop" });
}

export async function createDemoPod(
  request: APIRequestContext,
  content: FixtureContent,
): Promise<void> {
  await postJson(request, "/api/local-knowledge/capsules", {
    displayName: content.podName,
    description: content.podDescription,
  });
}

/**
 * The pod list of this scene only: the server also keeps the pod of the other language. A producer
 * run has no paired browser, so the GitHub section answers as it does for a person without any pod.
 */
export async function routePods(page: Page, content: FixtureContent): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/local-knowledge/capsules",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        readonly capsules: readonly { readonly displayName: string }[];
      };
      const capsules = body.capsules.filter((entry) => entry.displayName === content.podName);
      await route.fulfill({ response, json: { ...body, capsules } });
    },
  );
  await page.route("**/api/github-connectors/pods", (route) =>
    route.fulfill({ json: { pods: [] } }),
  );
  await page.route("**/api/github-connectors/connections", (route) =>
    route.fulfill({ json: { connections: [] } }),
  );
}

/** A chat the server really stores; only its messages and dates come from the fixture. */
export async function createDemoChat(request: APIRequestContext, title: string): Promise<Chat> {
  const body = (await postJson(request, "/api/chats", {
    projectPath: PROJECT_ROOT,
    title,
    selectedModel: DEMO_CHAT_MODEL_ID,
  })) as { readonly chat: Chat };
  return body.chat;
}

function demoTask(title: string, index: number): CodingHistoryTask {
  return {
    id: `demo-task-${String(index)}`,
    title,
    projectPath: PROJECT_ROOT,
    modelId: DEMO_CHAT_MODEL_ID,
    branch: "main",
    workspaceId: `demo-workspace-${String(index)}`,
    taskId: `demo-task-${String(index)}`,
    status: "active",
    createdAt: FIXED_NOW.getTime() - (index + 2) * HOUR_MS,
    updatedAt: FIXED_NOW.getTime() - (index + 1) * HOUR_MS,
  };
}

/** The Coding History needs the launcher-paired session a producer run does not have. */
export async function routeCodingHistory(page: Page, content: FixtureContent): Promise<void> {
  await page.route("**/api/coding-workbench/history", (route) =>
    route.fulfill({ json: { tasks: content.codingTitles.map(demoTask) } }),
  );
}

const MEMORY_TYPES = ["preference", "semantic-fact", "procedural"] as const;

function demoMemory(body: string, index: number): MemoryRecord {
  const at = FIXED_NOW.getTime() - (index + 1) * HOUR_MS;
  return {
    id: `demo-memory-${String(index)}` as MemoryRecord["id"],
    schemaVersion: "1",
    scope: { kind: "global" },
    type: MEMORY_TYPES[index] ?? "preference",
    body,
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: at,
      confidence: 1,
      sensitivity: "public",
    },
    validity: { validFrom: at },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: at,
    updatedAt: at,
  };
}

export async function routeMemories(page: Page, content: FixtureContent): Promise<void> {
  const memories = content.memories.map(demoMemory);
  const profile: readonly PersonalMemoryProfileEntryWire[] = content.profile.map((text, index) => ({
    memoryId: `demo-profile-${String(index)}`,
    text,
    pinned: index === 0,
  }));
  await page.route(
    (url) => url.pathname === "/api/memory",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({
        response,
        json: { ...body, profile, memories, total: memories.length },
      });
    },
  );
}

export async function routeConversation(page: Page, content: FixtureContent): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/chats/messages",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      const chatId = new URL(route.request().url()).searchParams.get("chatId") ?? "";
      const message = { chatId, timestamp: FIXED_NOW.getTime() - HOUR_MS };
      const messages = [
        { ...message, id: "demo-question", role: "user", content: content.question },
        { ...message, id: "demo-answer", role: "assistant", content: content.answer },
      ];
      await route.fulfill({ response, json: { ...body, messages } });
    },
  );
}

/** A chat without a Skill. The private read behind it needs a paired browser a producer run lacks. */
export async function routeNoSkillSelected(page: Page): Promise<void> {
  const view: MarkdownSkillSelectionView = {
    selection: { revision: 0, skill: null },
    availability: "none",
  };
  await page.route("**/api/chats/*/skill", (route) => route.fulfill({ json: view }));
}

/**
 * The server stamps a chat with the real time and keeps the chats of every earlier scene. The list
 * shows this scene's chats only, dated by the fixed clock.
 */
export async function routeChatList(page: Page, chats: readonly Chat[]): Promise<void> {
  const dated = chats.map((chat, index) => {
    const at = FIXED_NOW.getTime() - (index + 1) * HOUR_MS;
    return { ...chat, createdAt: at, updatedAt: at };
  });
  await page.route(
    (url) => url.pathname === "/api/chats",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, chats: dated } });
    },
  );
}

/**
 * Names the shared live-runtime fixture's workspace after the demo project. Install it after the
 * fixture: Playwright asks the newest route first, and everything else falls back to the fixture.
 */
export async function routeDemoWorkspace(page: Page): Promise<void> {
  const { instance } = activeWorkspace();
  const demo = <T>(body: T): T =>
    JSON.parse(
      JSON.stringify(body)
        .replaceAll(instance.managedWorktreePath, `${PROJECT_ROOT}/.keiko/worktrees/demo`)
        .replaceAll(JSON.stringify(instance.repositoryRoot), JSON.stringify(PROJECT_ROOT))
        .replaceAll(instance.taskBranch, "feature/free-shipping")
        .replaceAll(E2E_CHAT_MODEL_ID, DEMO_CHAT_MODEL_ID),
    ) as T;
  const answers: Readonly<Record<string, () => unknown>> = {
    "/api/models": () => demo(modelCatalog()),
    "/api/task-workspaces": () => demo({ instances: [instance] }),
    "/api/task-workspaces/active": () => demo({ active: activeWorkspace() }),
    "/api/projects": () => ({
      projects: [
        {
          path: PROJECT_ROOT,
          name: "demo-shop",
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 1,
          available: true,
          workspaceAvailable: true,
        },
      ],
    }),
  };
  await page.route("**/api/**", async (route) => {
    const answer = answers[new URL(route.request().url()).pathname];
    if (route.request().method() !== "GET" || answer === undefined) await route.fallback();
    else await fulfillJson(route, answer());
  });
}
