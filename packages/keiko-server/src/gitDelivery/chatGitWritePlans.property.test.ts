import { hasHiddenNameCharacter } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { ambiguousRemoteAuthority, classifyWorkspaceRemoteHost } from "@oscharko-dev/keiko-git";
import { expect, it } from "vitest";
import {
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../tests/support/property-testing.js";
import { pushDestinationText } from "./chatGitWritePlans.js";

const SCHEMES = ["https://", "http://", "ssh://", "git+ssh://", "git://"] as const;
const LOGINS = ["", "alice@", "alice:s3cr3t@"] as const;
const HOSTS = ["git.example.invalid", "GitHub.com", "github.com.", "g\u0456thub.com"] as const;
const HOSTILE = ["?", "#", "%40", "\\", "@", "\u200B", "\u202E", "\u3164", "\uFFFD"] as const;

interface Remote {
  readonly url: string;
  readonly plain: boolean;
}

/** A remote URL from parts, sometimes with a character Git and a URL parser read differently. */
function remote(random: Random): Remote {
  const path = `/team-${String(random.integer(1, 99))}/r.git`;
  const parts = [random.pick(SCHEMES), random.pick(LOGINS), random.pick(HOSTS), path];
  if (!random.chance(0.5)) return { url: parts.join(""), plain: true };
  const at = random.integer(1, 3);
  parts[at] = `${parts[at] ?? ""}${random.pick(HOSTILE)}`;
  return { url: parts.join(""), plain: false };
}

it("names a push destination only as Git reads it, without hidden characters or a password", async () => {
  const name = "a push card names the host Git contacts, or none";
  let named = 0;
  let refused = 0;
  await checkProperty({
    name,
    generate: remote,
    property: ({ url, plain }) => {
      const shown = pushDestinationText(url);
      if (ambiguousRemoteAuthority(url)) expect(shown).toBeUndefined();
      if (shown === undefined) {
        refused++;
        return;
      }
      named++;
      expect(hasHiddenNameCharacter(shown)).toBe(false);
      if (!plain) return;
      expect(shown).not.toContain("s3cr3t");
      expect(shown).not.toContain("alice");
      const host = classifyWorkspaceRemoteHost(url);
      if (host.kind === "host") expect(shown.toLowerCase().startsWith(host.hostname)).toBe(true);
    },
  });
  const { runs } = propertySettings({ name });
  expect(named + refused).toBe(runs);
  expect(named).toBeGreaterThan(runs / 4);
  expect(refused).toBeGreaterThan(0);
});

it("never shows two names that differ in one hidden character alike", async () => {
  const name = "a push card marks each hidden character with its code point";
  let compared = 0;
  await checkProperty({
    name,
    generate: (random) => {
      const first = random.pick(HOSTILE.slice(5));
      const second = random.pick(HOSTILE.slice(5).filter((character) => character !== first));
      return { first, second, stem: `/srv/git/r${String(random.integer(1, 999))}` };
    },
    property: ({ first, second, stem }) => {
      const one = pushDestinationText(`${stem}${first}.git`);
      const two = pushDestinationText(`${stem}${second}.git`);
      expect(one).not.toBe(two);
      compared++;
    },
  });
  expect(compared).toBe(propertySettings({ name }).runs);
});
