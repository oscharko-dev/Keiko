import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createGitConnectorCloneRunner,
  endGitProcessTreesWith,
  GIT_BASE_ARGS,
} from "@oscharko-dev/keiko-git";
import { nodeSpawnFn, nodeWindowsTreeKill } from "@oscharko-dev/keiko-tools/internal/exec";
import { gitConnectorDispatch } from "./gitConnectorDispatch.js";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-git-dispatch-")));
  if (process.platform === "win32")
    endGitProcessTreesWith((pid, env) => nodeWindowsTreeKill(pid, env) === "succeeded");
});

afterEach(() => {
  endGitProcessTreesWith(undefined);
  rmSync(root, { recursive: true, force: true });
});

// The server takes the connection and never answers, so the helper Git started waits in it. Ending
// only Git left that helper running, and the cancelled clone was never reported as ended.
it("ends a cancelled clone through a GitHub connection with its helper", async () => {
  const controller = new AbortController();
  let released: () => void = () => undefined;
  const helperGone = new Promise<void>((resolve) => {
    released = resolve;
  });
  const server = createServer((socket) => {
    socket.on("error", released);
    socket.on("close", () => {
      released();
    });
    socket.once("data", () => {
      controller.abort();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new TypeError("expected TCP server");
  const target = join(root, "cloned");
  const url = `https://127.0.0.1:${String(address.port)}/slow.git`;
  const run = createGitConnectorCloneRunner([], gitConnectorDispatch(nodeSpawnFn), {
    noProxy: ["127.0.0.1"],
  });
  const result = await run([...GIT_BASE_ARGS, "clone", "--no-checkout", url, target], {
    cwd: root,
    maxBytes: 1024,
    timeoutMs: 60_000,
    abortSignal: controller.signal,
  });
  expect(result).toMatchObject({ aborted: true });
  await helperGone;
  expect(existsSync(target)).toBe(false);
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});
