import type { Page } from "@playwright/test";

import { openChatComposer } from "./chat-composer.js";
import { activateChatModel } from "./chat-model-activation.js";

// New requires a ready conversation model even before the first send. A fresh worker of a journey
// must not depend on a different journey having activated it.
export async function openReadyChatComposer(page: Page): Promise<void> {
  await activateChatModel(page.request);
  await openChatComposer(page);
}
