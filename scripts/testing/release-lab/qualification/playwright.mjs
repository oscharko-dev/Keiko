import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { reserveLoopbackPort } from "../../../lib/smoke-browser-pairing.mjs";
import { readJson, repo, scratch } from "./installed.mjs";

const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
const config = "tests/e2e/config/playwright.config.ts";

async function environment(root, artifact) {
  const record = join(root, "artifact.json");
  writeFileSync(record, JSON.stringify(artifact), { mode: 0o600, flag: "wx" });
  const [ui, model] = await Promise.all([reserveLoopbackPort(), reserveLoopbackPort()]);
  if (ui === model) throw new Error("port collision");
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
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
    KEIKO_E2E_UI_PORT: String(ui),
    KEIKO_E2E_MODEL_PORT: String(model),
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? browserCache(),
    PLAYWRIGHT_JSON_OUTPUT_NAME: join(root, "report.json"),
  };
}

function browserCache() {
  const executable = chromium.executablePath();
  const match = executable.match(/^(.*)[/\\]chromium-\d+[/\\]/u);
  if (!match) throw new Error("missing browser cache");
  return match[1];
}

// Playwright reports may include screenshots, assertion bodies and local paths. Never forward
// stdout, attach traces or return a raw report to a durable output directory.
export function playwright(artifact, { list = false, grep, spec } = {}) {
  return scratch(async (root) => {
    const env = await environment(root, artifact);
    const args = [
      cli,
      "test",
      "--config",
      config,
      "--project=chromium",
      "--retries=0",
      "--reporter=json",
      "--trace=off",
      "--output",
      join(root, "output"),
    ];
    if (list) args.push("--list");
    if (spec) args.push(spec);
    if (grep) args.push("--grep", grep);
    const result = spawnSync(process.execPath, args, { env, cwd: repo, stdio: "ignore" });
    if (result.error || result.signal || result.status === null || (list && result.status !== 0))
      throw new Error("runner failure");
    return { report: readJson(env.PLAYWRIGHT_JSON_OUTPUT_NAME), exitCode: result.status };
  });
}
