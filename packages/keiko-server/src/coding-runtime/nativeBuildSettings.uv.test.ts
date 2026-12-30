import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createRepositoryCredentialRelay } from "../repository-relay/repositoryCredentialRelay.js";
import {
  prepareNativeBuildSettings,
  type NativeBuildSettingsResult,
} from "./nativeBuildSettings.js";

const origin = "http://127.0.0.1:41999";

function prepare(
  platform: "linux" | "win32",
  index?: string,
  withRelay = true,
): { readonly result: NativeBuildSettingsResult; readonly root: string } {
  const root = mkdtempSync(join(tmpdir(), "keiko-uv-config-"));
  const runId = "run-uv-source";
  const relay = createRepositoryCredentialRelay({
    activityLog: () => ({ write: (): undefined => undefined }),
  });
  onTestFinished(() => {
    relay.releaseRun(runId);
    rmSync(root, { recursive: true, force: true });
  });
  const env = index === undefined ? {} : { UV_DEFAULT_INDEX: index };
  const result = prepareNativeBuildSettings({
    runId,
    realHome: join(root, "fixture"),
    stateRoot: root,
    platform,
    mode: "supervised-coding",
    packageSourceRead: () => undefined,
    ...(withRelay ? { repositoryRelay: { origin, relay, env } } : {}),
  });
  return { result, root };
}

it.each(["linux", "win32"] as const)(
  "selects the private uv file over discovered project indexes on %s",
  (platform) => {
    const { result, root } = prepare(platform, "https://packages.example.org/simple/");
    const path = join(root, "config", "uv", "uv.toml");
    expect(result.env.UV_CONFIG_FILE).toBe(path);
    const file = readFileSync(path, "utf8");
    const configured = /^url = "([^"]+)"$/mu.exec(file)?.[1];
    expect(new URL(configured ?? "about:blank").origin).toBe(origin);
    expect(file.includes("default = true")).toBe(true);
    if (platform === "win32") {
      const roaming = join(root, "home", "AppData", "Roaming", "uv", "uv.toml");
      expect(readFileSync(roaming, "utf8") === file).toBe(true);
    }
    expect(result.env.UV_NO_CONFIG).toBeUndefined();
    expect(result.env.PIP_CONFIG_FILE).toBe(join(root, "config", "pip", "pip.conf"));
  },
);

it("uses the closed default when the configured source is refused", () => {
  const { result } = prepare("linux", "https://${UNRESOLVED}/simple/");
  expect(result.env.UV_CONFIG_FILE).toBeDefined();
  const file = readFileSync(result.env.UV_CONFIG_FILE ?? "", "utf8");
  expect(file.includes("/unbound-index/")).toBe(true);
  expect(file.includes("default = true")).toBe(true);
});

it("leaves uv discovery alone for an unconfigured index or a run without a relay", () => {
  for (const { result, root } of [
    prepare("linux"),
    prepare("linux", "https://packages.example.org/simple/", false),
  ]) {
    expect(result.env.UV_CONFIG_FILE).toBeUndefined();
    expect(existsSync(join(root, "config", "uv", "uv.toml"))).toBe(false);
  }
});
