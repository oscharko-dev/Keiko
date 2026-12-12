import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { gitEnv } from "@oscharko-dev/keiko-git";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { isChatGitWriteRefusal, planChatGitWrite } from "./chatGitWritePlans.js";

// A connected GitHub repository is fetched natively from the address its Pod binds, a transport that
// reads no user configuration. The fetch card must name that address, not the one a user's
// `url.<base>.insteadOf` rule makes of the remote, which only the Git transport would reach (#4617).

const WEB_URL = "https://forge.example:8443/github";
const MIRROR = "https://mirror.example.invalid/";
const REPO = { owner: "Team", name: "Project", id: 21 };
const POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  generation: 1,
  displayName: "Project",
  connection: { id: "connection", generation: 2 },
  connectionCurrent: true,
  repositories: [],
  defaultRepositoryId: REPO.id,
  templateSource: { kind: "repository" },
};
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) await dispose();
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root, env: gitEnv(), stdio: "ignore" });
}

/** The person's own Git configuration: one rule that sends the GitHub instance to a mirror. */
function rewritingUserConfig(): void {
  const home = scratch("keiko-chat-sync-home-");
  writeFileSync(join(home, ".gitconfig"), `[url "${MIRROR}"]\n\tinsteadOf = ${WEB_URL}/\n`);
  const xdg = join(home, "xdg");
  mkdirSync(xdg);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", xdg);
}

function connectedDeps(deps: UiHandlerDeps, connected: boolean): UiHandlerDeps {
  const endpoints = githubConnectionEndpoints(WEB_URL);
  const { githubPods, githubConnections } = deps;
  if (endpoints === undefined || githubPods === undefined || githubConnections === undefined)
    throw new Error("Expected the synthetic GitHub instance and the Pod runtime");
  return {
    ...deps,
    serverPrincipal: () => "synthetic-owner",
    githubConnections: { ...githubConnections, listNativeSyncWebUrls: () => [WEB_URL] },
    githubPods: {
      ...githubPods,
      list: () => (connected ? [POD] : []),
      resolve: () => ({
        pod: POD,
        binding: {
          endpoints,
          scope: createGitHubRepositoryScope([REPO], REPO.id, POD.generation),
          accountId: 7,
        },
      }),
      isCurrent: () => true,
    },
  };
}

async function fetchCard(connected: boolean): Promise<string | undefined> {
  const state = scratch("keiko-chat-sync-");
  const root = join(state, "repository");
  git(state, "init", "--quiet", "--initial-branch=main", root);
  git(root, "remote", "add", "origin", `${WEB_URL}/team/project`);
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(state, "evidence"),
    uiDbPath: join(state, "ui.db"),
    env: { KEIKO_MEMORY_DIR: join(state, "memory"), KEIKO_OS_KEYCHAIN: "off" },
  });
  cleanup.unshift(async () => {
    await deps.dispose?.();
  });
  const planned = await planChatGitWrite(
    {
      deps: connectedDeps(deps, connected),
      workspace: contentFreeWorkspaceFor(root),
      fs: nodeWorkspaceFs,
      signal: new AbortController().signal,
      correlationId: "chat-sync-destination",
      current: () => true,
      run: { runId: "run", envelopeDigest: "digest" },
    },
    "git.fetch",
    {},
  );
  if (isChatGitWriteRefusal(planned)) throw new Error(`Refused: ${planned.refused}`);
  return planned.preview.destination;
}

describe("the address a fetch card names", () => {
  it("names the repository the connected GitHub transport fetches from, whatever a user rule rewrites", async () => {
    rewritingUserConfig();
    expect(await fetchCard(true)).toBe("forge.example:8443/github/Team/Project.git");
  });

  it("names the address a user rule makes of the remote when Git carries the fetch", async () => {
    rewritingUserConfig();
    expect(await fetchCard(false)).toBe("mirror.example.invalid/team/project");
  });
});
