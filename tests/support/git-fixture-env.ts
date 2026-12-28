import { gitEnv } from "@oscharko-dev/keiko-git";

/** Git fixtures can use their local remotes and repository config, with no account config. */
export function gitFixtureEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...gitEnv(source), GIT_ALLOW_PROTOCOL: "file" };
}

/** For a test that calls a real Git wrapper which obtains its environment from this process. */
export function stubGitFixtureEnv(
  stubEnv: (name: string, value: string | undefined) => unknown,
): void {
  const isolated = gitFixtureEnv();
  const names = new Set([...Object.keys(process.env), ...Object.keys(isolated)]);
  for (const name of names) {
    if (name.toUpperCase().startsWith("GIT_")) stubEnv(name, isolated[name]);
  }
}
