// The one way a connected Git transfer is started: through the credential's own spawn, and owned by
// Keiko as a whole, so that cancelling it also ends the helper that talks to GitHub.
import {
  GIT_CHILD_DETACHED,
  ownGitProcessGroup,
  type GitProcessSpawn,
} from "@oscharko-dev/keiko-git";
import type { SpawnFn } from "@oscharko-dev/keiko-tools";

export function gitConnectorDispatch(spawn: SpawnFn): GitProcessSpawn {
  return (command, args, cwd, environment) => {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(environment)) {
      if (value !== undefined) env[name] = value;
    }
    return ownGitProcessGroup(
      spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: GIT_CHILD_DETACHED,
      }),
    );
  };
}
