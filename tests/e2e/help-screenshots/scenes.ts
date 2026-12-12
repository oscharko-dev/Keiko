import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { Chat } from "@oscharko-dev/keiko-contracts";
import type { ClientWindowHelpTopic } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { activateChatModel } from "../support/chat-model-activation.js";
import { installLiveCodingWorkbenchRuntime } from "../support/coding-workbench-live-runtime.js";
import type { FixtureContent } from "./fixture-content.js";
import {
  createDemoChat,
  createDemoPod,
  DEMO_CHAT_MODEL_ID,
  PROJECT_ROOT,
  routeChatList,
  routeCodingHistory,
  routeConversation,
  routeDemoWorkspace,
  routeMemories,
  routeNoSkillSelected,
  routePods,
} from "./fixtures.js";

interface SceneContext {
  readonly page: Page;
  readonly request: APIRequestContext;
  readonly content: FixtureContent;
}

export interface Scene {
  /** Puts the window's data in place before the page loads; returns the window's stored cfg. */
  readonly seed?: (context: SceneContext) => Promise<Readonly<Record<string, unknown>>>;
  /** Brings the loaded window into the state its guide step describes. */
  readonly stage: (frame: Locator, context: SceneContext) => Promise<void>;
  /** The window keeps nothing across a reload, so the scene opens it from the left rail. */
  readonly railButton?: Readonly<Record<"en" | "de", string>>;
}

const visible = (locator: Locator): Promise<void> => locator.first().waitFor({ state: "visible" });

/** What each guide's screenshot shows. The type makes a new guide fail to compile without a scene. */
export const SCENES: Readonly<Record<ClientWindowHelpTopic, Scene>> = {
  chat: {
    seed: async ({ page, request, content }) => {
      await activateChatModel(request, DEMO_CHAT_MODEL_ID);
      const chat = await createDemoChat(request, content.chatTitles[0]);
      await routeChatList(page, [chat]);
      await routeConversation(page, content);
      await routeNoSkillSelected(page);
      return { chatId: chat.id, title: chat.title };
    },
    stage: (frame, { content }) => visible(frame.getByText(content.question)),
  },
  files: {
    seed: () => Promise.resolve({ root: PROJECT_ROOT }),
    stage: (frame) => visible(frame.locator('[role="treeitem"][data-path="README.md"]')),
  },
  chatHistory: {
    seed: async ({ page, request, content }) => {
      const chats: Chat[] = [];
      for (const title of content.chatTitles) chats.push(await createDemoChat(request, title));
      await routeChatList(page, chats);
      return {};
    },
    stage: (frame, { content }) => visible(frame.getByText(content.chatTitles[0])),
  },
  codingHistory: {
    seed: async ({ page, content }) => {
      await routeCodingHistory(page, content);
      return {};
    },
    stage: (frame, { content }) => visible(frame.getByText(content.codingTitles[0])),
  },
  memoria: {
    seed: async ({ page, content }) => {
      await routeMemories(page, content);
      return {};
    },
    stage: async (frame, { content }) => {
      await visible(frame.getByText(content.profile[0]));
      await visible(frame.getByText(content.memories[0]));
    },
  },
  quality: {
    stage: async (frame, { content }) => {
      await frame.locator("textarea").first().fill(content.requirements);
    },
  },
  promptEnhancer: {
    railButton: { en: "Prompt Enhancer", de: "Prompt Enhancer" },
    stage: async (frame, { content }) => {
      await frame.locator("textarea").first().fill(content.rawPrompt);
    },
  },
  coding: {
    seed: async ({ page }) => {
      await installLiveCodingWorkbenchRuntime(page);
      await routeDemoWorkspace(page);
      return {};
    },
    stage: (frame) => visible(frame.locator("textarea")),
  },
  governedGit: {
    seed: () => Promise.resolve({ projectPath: PROJECT_ROOT }),
    stage: (frame) => visible(frame.locator('nav input[type="checkbox"]')),
  },
  editor: {
    seed: () =>
      Promise.resolve({
        root: PROJECT_ROOT,
        file: "src/shipping.ts",
        openFiles: ["src/shipping.ts"],
      }),
    stage: (frame) => visible(frame.locator(".monaco-editor .view-line")),
  },
  localKnowledge: {
    seed: async ({ page, request, content }) => {
      await createDemoPod(request, content);
      await routePods(page, content);
      return {};
    },
    stage: (frame, { content }) => visible(frame.getByText(content.podName)),
  },
  figma: { stage: (frame) => visible(frame.locator("input")) },
  settings: {
    seed: async ({ request }) => {
      await activateChatModel(request, DEMO_CHAT_MODEL_ID);
      return {};
    },
    stage: (frame) => visible(frame.getByText(DEMO_CHAT_MODEL_ID)),
  },
};
