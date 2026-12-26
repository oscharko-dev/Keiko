// The hand-over of "this server accepts requests" from the program's entry to `keiko ui`.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import type { UiCliDeps } from "./ui.js";

const seen: UiCliDeps[] = [];
vi.mock("./ui.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ui.js")>()),
  runUiCli: (_args: unknown, _io: unknown, _env: unknown, deps: UiCliDeps): Promise<number> => {
    seen.push(deps);
    deps.onServing?.();
    return Promise.resolve(0);
  },
}));

import { runCli } from "./runner.js";

const io = { out: (): void => undefined, err: (): void => undefined };

afterEach(() => {
  seen.length = 0;
});

describe("runCli ui", () => {
  it.each([
    ["an ordinary start", {}],
    [
      "a start with a normalised install layout",
      {
        [INSTALL_LAYOUT_OVERRIDES_ENV]: "ui-static-root",
        [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
      },
    ],
  ])("tells its caller when the server serves, for %s", async (_case, env) => {
    const onServing = vi.fn();
    await expect(runCli(["ui"], io, env, onServing)).resolves.toBe(0);
    expect(seen).toHaveLength(1);
    expect(onServing).toHaveBeenCalledOnce();
  });
});
