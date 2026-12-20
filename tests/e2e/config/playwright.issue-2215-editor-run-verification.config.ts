import { defineConfig } from "@playwright/test";

import { PUBLIC_NPM_INSTALL_ENV } from "../support/dev-server-env.js";
import baseConfig from "./playwright.config.js";

// The journey's verification installs the fixture's declared packages (vitest, typescript) from the
// public npm registry; every other outbound request stays hermetic (dev-server-env.ts). Its servers
// replace the base config's: `defineConfig(base, override)` would start both lists.
const servers = [baseConfig.webServer ?? []].flat();

export default defineConfig({
  ...baseConfig,
  testMatch: ["editor-run-verification-2215.spec.ts"],
  timeout: 120_000,
  webServer: servers.map((server) => ({
    ...server,
    env: { ...server.env, ...PUBLIC_NPM_INSTALL_ENV },
  })),
});
