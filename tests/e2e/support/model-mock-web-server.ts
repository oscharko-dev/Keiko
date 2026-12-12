import type { PlaywrightTestConfig } from "@playwright/test";
import { HERMETIC_OUTBOUND_ENV } from "./dev-server-env.js";

type ModelMockServer = Exclude<NonNullable<PlaywrightTestConfig["webServer"]>, readonly unknown[]>;

export function modelMockWebServer(root: string, script: string, port: number): ModelMockServer {
  return {
    cwd: root,
    command: `node ${JSON.stringify(script)}`,
    url: `http://127.0.0.1:${String(port)}/healthz`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      ...HERMETIC_OUTBOUND_ENV,
      KEIKO_OS_KEYCHAIN: "off",
      KEIKO_E2E_MODEL_PORT: String(port),
    },
  };
}
