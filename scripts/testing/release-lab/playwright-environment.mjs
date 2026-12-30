import { join } from "node:path";
import { chromium } from "@playwright/test";

// Playwright merges its own environment into the server's. Limit inheritance at the first spawn.
export function playwrightEnvironment(root, record, report, host = process.env) {
  return {
    PATH: host.PATH,
    SystemRoot: host.SystemRoot,
    USERPROFILE: root,
    HOME: root,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_E2E_ARTIFACT: record,
    KEIKO_E2E_STATE_DIR: join(root, "state"),
    PLAYWRIGHT_BROWSERS_PATH: host.PLAYWRIGHT_BROWSERS_PATH ?? browserCache(),
    PLAYWRIGHT_JSON_OUTPUT_NAME: report,
  };
}

function browserCache() {
  const executable = chromium.executablePath();
  const match = executable.match(/^(.*)[/\\]chromium-\d+[/\\]/u);
  if (!match) throw new Error("missing browser cache");
  return match[1];
}
