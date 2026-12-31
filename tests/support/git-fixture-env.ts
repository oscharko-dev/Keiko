import { gitEnv } from "@oscharko-dev/keiko-git";

/** Git fixtures can use their local remotes and repository config, with no account config. */
export function gitFixtureEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...gitEnv(source), GIT_ALLOW_PROTOCOL: "file" };
}
