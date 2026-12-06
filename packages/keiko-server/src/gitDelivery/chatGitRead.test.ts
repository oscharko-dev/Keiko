import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitEnv } from "@oscharko-dev/keiko-git";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { createConnectedFolderToolBudget } from "@oscharko-dev/keiko-workspace";
import { buildUiHandlerDeps } from "../deps.js";
import {
  CONNECTED_FOLDER_TOOL_TURN_LIMITS,
  type ConnectedFolderToolContext,
} from "../connectedFolderTool.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { createChatGitReadTool } from "./chatGitRead.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function fixture(paths: readonly string[] = []): {
  readonly root: string;
  readonly events: ServerLogEvent[];
  readonly call: (
    args: CatalogJsonObject,
    beforeEffect?: () => boolean,
  ) => ReturnType<ReturnType<typeof createChatGitReadTool>["execute"]>;
} {
  const state = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-git-"));
  const root = join(state, "repository");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", root], { env: gitEnv() });
  writeFileSync(join(root, "fixture.txt"), "Synthetic local file.\n");
  const events: ServerLogEvent[] = [];
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(state, "evidence"),
    uiDbPath: join(state, "ui.db"),
    env: { KEIKO_MEMORY_DIR: join(state, "memory"), KEIKO_OS_KEYCHAIN: "off" },
  });
  deps.store.createProject(root, "Fixture");
  cleanup.push(async () => {
    await deps.dispose?.();
    rmSync(state, { recursive: true, force: true });
  });
  const tool = createChatGitReadTool({
    ...deps,
    activityLog: {
      write: (event): void => {
        events.push(event);
      },
    },
  });
  const context: ConnectedFolderToolContext = {
    invocationId: "chat-git-read-fixture",
    correlationId: "chat-git-read-proof",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    connectedFolder: {
      scope: { workspace: contentFreeWorkspaceFor(root), scopeId: "fixture", relativePaths: paths },
      budget: createConnectedFolderToolBudget(CONNECTED_FOLDER_TOOL_TURN_LIMITS),
      recordWindow: () => undefined,
    },
  };
  return {
    root,
    events,
    call: (args, beforeEffect = context.beforeEffect) =>
      tool.execute(args, { ...context, beforeEffect }),
  };
}

describe("repository-bound Chat Git reads", () => {
  it("observes the working tree through the normal owner and logs a body-free outcome", async () => {
    const { call, root, events } = fixture();
    const setup = execFileSync("git", ["status", "--porcelain", "--", "fixture.txt"], {
      cwd: root,
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(setup).toContain("?? fixture.txt");
    const res = await call({ view: "status" });
    expect(
      res.data,
      JSON.stringify(events.map(({ op, errorKind, extra }) => ({ op, errorKind, extra }))),
    ).toMatchObject({
      outcome: "observed",
      contentTrust: "untrusted-document-text",
    });
    expect(res.data.content).toContain("fixture.txt");
    const event = events.find((entry) => entry.op === "chat.git.read");
    expect(event).toMatchObject({ correlationId: "chat-git-read-proof" });
    expect(JSON.stringify(event)).not.toContain("fixture.txt");
    expect(JSON.stringify(event)).not.toContain(root);
    expectActivityLogProof("chat.git.read.observed", formatActivityLogProofLine(event ?? {}));
  });

  it("does not read the repository when only individual paths are connected", async () => {
    const { call } = fixture(["fixture.txt"]);
    await expect(call({ view: "status" })).resolves.toEqual({
      data: { outcome: "refused" },
      isError: true,
    });
  });

  it("withholds the result when the folder admission changes during the read", async () => {
    const { call } = fixture();
    let checks = 0;
    await expect(call({ view: "status" }, () => ++checks === 1)).resolves.toEqual({
      data: { outcome: "refused" },
      isError: true,
    });
  });
});
