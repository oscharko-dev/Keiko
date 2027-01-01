import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { expect, it } from "vitest";
import { runPlaywright } from "../testing/release-lab/run.mjs";

it("uses the installed browser runner and resolves its cache before changing the home", () => {
  const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
  const grep = "@smoke journey";
  const result = runPlaywright(
    { out: "measurements", grep },
    "report.json",
    (command, args, { env, shell }) => {
      expect(command).toBe(process.execPath);
      expect(args.slice(0, 2)).toEqual([cli, "test"]);
      expect(args[args.indexOf("--grep") + 1]).toBe(grep);
      expect(shell).toBeFalsy();
      // The host names no cache, so the resolved one must hold this runner's Chromium.
      expect(chromium.executablePath()).toContain(join(env.PLAYWRIGHT_BROWSERS_PATH, "chromium-"));
      expect(env.NODE_OPTIONS).toBeUndefined();
      expect(env.Node_Options).toBeUndefined();
      expect(env.KEIKO_DEV_UI_STATIC_ROOT).toBeUndefined();
      expect(env.ALL_PROXY).toBeUndefined();
      return { status: 0 };
    },
    {
      PATH: "fixture-path",
      NODE_OPTIONS: "host-option",
      Node_Options: "other-spelling",
      KEIKO_DEV_UI_STATIC_ROOT: "unrelated-ui",
      ALL_PROXY: "host-route",
    },
  );
  expect(result.status).toBe(0);
});
