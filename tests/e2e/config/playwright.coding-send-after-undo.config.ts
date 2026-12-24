import { defineConfig } from "@playwright/test";

import tracer from "./playwright.code-task-opencode-tracer.config.js";

// A second message in the window of a settled run that still offers Undo (#3904). Boots the #2385
// composition with the native tool profile, the only one with turn snapshots: the tracer config
// with its own spec and server entry.

const server = [tracer.webServer ?? []].flat()[0];
if (server === undefined) throw new Error("the tracer config starts no server");

export default defineConfig({
  ...tracer,
  testMatch: "coding-send-after-undo.spec.ts",
  webServer: {
    ...server,
    command: server.command.replace(
      "coding-runtime-2385-server.mjs",
      "coding-runtime-send-after-undo-server.mjs",
    ),
    env: { ...server.env, KEIKO_OS_KEYCHAIN: "off" },
  },
});
