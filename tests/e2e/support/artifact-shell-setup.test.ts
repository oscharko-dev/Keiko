import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FullConfig } from "@playwright/test";
import { afterEach, expect, onTestFinished, it, vi } from "vitest";
import { ARTIFACT_RECORD_ENV } from "./artifact-under-test.js";

const get = vi.fn();
const dispose = vi.fn();
vi.mock("./dapOperatorProvisioning.js", () => ({
  createE2eDapOperatorProvisioning: (): string => "{}",
}));
vi.mock("@playwright/test", () => ({
  request: { newContext: vi.fn(() => Promise.resolve({ get, dispose })) },
  defineConfig: (config: unknown): unknown => config,
  devices: {},
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
});

function install(): void {
  const installDir = mkdtempSync(join(tmpdir(), "keiko-shell-"));
  onTestFinished(() => {
    rmSync(installDir, { recursive: true, force: true });
  });
  const bin = join(installDir, "dist", "cli", "index.js");
  const ui = join(installDir, "dist", "ui", "static");
  const record = join(installDir, "artifact.json");
  mkdirSync(join(installDir, "dist", "cli"), { recursive: true });
  mkdirSync(ui, { recursive: true });
  writeFileSync(bin, "");
  writeFileSync(join(ui, "index.html"), "installed");
  writeFileSync(
    record,
    JSON.stringify({
      schemaVersion: 1,
      productVersion: "1.5.16",
      from: "checkout",
      bin,
      installDir,
    }),
  );
  vi.stubEnv(ARTIFACT_RECORD_ENV, record);
}

async function setupPaths(): Promise<string[]> {
  vi.stubEnv("TEST_WORKER_INDEX", "0");
  vi.stubEnv("KEIKO_E2E_VALIDATED_PROJECT", "chromium");
  vi.stubEnv("KEIKO_E2E_VALIDATED_STATE_ID", "shell-chromium");
  const { default: config } = await import("../config/playwright.config.js");
  return [config.globalSetup].flat().filter((path): path is string => typeof path === "string");
}

it.each([
  [200, "different", false],
  [302, "installed", false],
  [500, "installed", false],
  [200, "installed", true],
] as const)(
  "checks the installed shell before pairing (%i, %s)",
  async (status, body, accepted) => {
    install();
    get.mockResolvedValue({ status: () => status, body: () => Promise.resolve(Buffer.from(body)) });
    const steps = await setupPaths();
    const pair = vi.fn();
    const verify = (await import("./artifact-shell-setup.js")).default;
    const run = async (): Promise<void> => {
      for (const step of steps) {
        if (step.endsWith("paired-browser-state.ts")) pair();
        else {
          expect(step).toMatch(/artifact-shell-setup[.]ts$/u);
          await verify({ projects: [{ use: { baseURL: "http://localhost" } }] } as FullConfig);
        }
      }
    };
    if (accepted) {
      await run();
      expect(pair).toHaveBeenCalledOnce();
    } else {
      await expect(run()).rejects.toThrow("different UI");
      expect(pair).not.toHaveBeenCalled();
    }
    expect(get).toHaveBeenCalledExactlyOnceWith("/", { maxRedirects: 0 });
    expect(dispose).toHaveBeenCalledOnce();
  },
);

it("keeps the development and performance setups on pairing alone", async () => {
  vi.stubEnv(ARTIFACT_RECORD_ENV, undefined);
  vi.stubEnv("KEIKO_E2E_PAIRED_BROWSER_STATE", "shell-test");
  const pairing = join(process.cwd(), "tests", "e2e", "support", "paired-browser-state.ts");
  expect(await setupPaths()).toEqual([pairing]);
  const editor = await import("../config/playwright.editor-performance.config.js");
  const workspace = await import("../config/playwright.workspace-performance.config.js");
  expect(editor.default.globalSetup).toBe(pairing);
  expect(workspace.default.globalSetup).toBe(pairing);
  expect(get).not.toHaveBeenCalled();
});
