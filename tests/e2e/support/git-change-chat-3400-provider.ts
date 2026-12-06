import { readFileSync, renameSync, writeFileSync } from "node:fs";

export const GIT_CHANGE_CHAT_REPOSITORY = "fixture/git-change-chat-fork";

export interface GitChangeChatProviderState {
  readonly repositoryPath: string;
  readonly body: string;
  readonly updatedAt: string;
  readonly updates: number;
}

function providerStatePath(): string {
  const path = process.env.KEIKO_GIT_CHANGE_CHAT_PROVIDER_STATE;
  if (path === undefined || path.length === 0) throw new Error("provider state path missing");
  return path;
}

export function readGitChangeChatProviderState(): GitChangeChatProviderState {
  return JSON.parse(readFileSync(providerStatePath(), "utf8")) as GitChangeChatProviderState;
}

export function writeGitChangeChatProviderState(state: GitChangeChatProviderState): void {
  const path = providerStatePath();
  const next = `${path}.next`;
  writeFileSync(next, JSON.stringify(state));
  renameSync(next, path);
}
