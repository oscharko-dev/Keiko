import { defineConfig } from "@playwright/test";

import { HERMETIC_OUTBOUND_ENV } from "../support/dev-server-env.js";
import {
  VERIFICATION_REGISTRY_PORT,
  verificationInstallEnv,
} from "../support/verification-install-env.js";
import baseConfig from "./playwright.config.js";

// Replace the inherited list so each Keiko server sees the same isolated registry.
const servers = [baseConfig.webServer ?? []].flat();

export default defineConfig({
  ...baseConfig,
  testMatch: ["editor-run-verification-2215.spec.ts"],
  timeout: 120_000,
  webServer: [
    {
      cwd: process.cwd(),
      command: "node tests/e2e/support/verification-registry.ts",
      url: `http://127.0.0.1:${String(VERIFICATION_REGISTRY_PORT)}/healthz`,
      reuseExistingServer: false,
      env: {
        ...HERMETIC_OUTBOUND_ENV,
        KEIKO_OS_KEYCHAIN: "off",
        KEIKO_E2E_VERIFICATION_REGISTRY_PORT: String(VERIFICATION_REGISTRY_PORT),
      },
    },
    ...servers.map((server) => ({
      ...server,
      env: {
        ...HERMETIC_OUTBOUND_ENV,
        ...server.env,
        ...verificationInstallEnv(VERIFICATION_REGISTRY_PORT),
      },
    })),
  ],
});
