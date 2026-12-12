// One Git configuration for every suite that runs the product's real Git on temporary repositories.
//
// Each suite used to write its own `~/.gitconfig`, and an empty one left a join without a committer:
// Git on macOS guesses an identity where the Linux CI runner cannot, so the same tests passed locally
// and failed in CI (#4659 review). The fixture identity carries `useConfigOnly`, so every platform
// needs it, and signing is off, so a developer's signer is never called with their key.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

const FIXTURE_GIT_CONFIG =
  "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n\tuseConfigOnly = true\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n";

/**
 * Points Git at a configuration of the test's own under `home`, never the developer's or the
 * system's: the fixture identity, no signing, and `extra` (the person's own settings a test needs).
 * The caller restores the environment with `vi.unstubAllEnvs()`.
 */
export function isolateGitConfiguration(home: string, extra = ""): void {
  mkdirSync(join(home, "xdg"), { recursive: true });
  writeFileSync(join(home, ".gitconfig"), FIXTURE_GIT_CONFIG + extra);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
}
