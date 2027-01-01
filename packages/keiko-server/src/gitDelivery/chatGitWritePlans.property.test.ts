import { hasHiddenNameCharacter } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import {
  ambiguousRemoteAuthority,
  classifyWorkspaceRemoteHost,
  isAdmittedPushDestination,
} from "@oscharko-dev/keiko-git";
import { expect, it } from "vitest";
import { hostGitHandsToSsh } from "../../../../tests/support/git-ssh-host.js";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../tests/support/property-testing.js";
import { pushDestinationText } from "./gitDestinationReview.js";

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

// Remotes Git hands to ssh, in the scp form and as ssh URLs, with the logins and bracketed hosts
// whose reading differs between a regular expression and Git's own parser.
const SSH_PREFIXES = ["", "ssh://", "git+ssh://", "https:", "file:"] as const;
const SSH_LOGINS = [
  "",
  "git@",
  "x@y:",
  "a:b@",
  "u@v@",
  "alice:pw@",
  "[evil.example.invalid]@",
  "[evil.example.invalid]git@",
] as const;
const PLAIN_LOGINS = ["", "git@"] as const;
const SSH_HOSTS = ["github.com", "[github.com]", "[::1]", "git.example.invalid", "GitHub.COM."];
const SSH_TAILS = ["", "x@[github.com]/", "x%40%5Bgithub.com%5D/", "x@evil.example.invalid:"];

function sshRemote(random: Random): string {
  const prefix = random.pick(SSH_PREFIXES);
  const separator = prefix.endsWith("//") ? "/" : ":";
  const tail = random.chance(0.5) ? "" : random.pick(SSH_TAILS);
  // Plain logins are drawn more often, so admitted cards stay frequent beside the hostile logins.
  const login = random.chance(0.4) ? random.pick(PLAIN_LOGINS) : random.pick(SSH_LOGINS);
  const host = `${login}${random.pick(SSH_HOSTS)}`;
  return `${prefix}${host}${separator}o/${tail}r.git`;
}

// One Git run per distinct remote: the generator repeats remotes, and a shrink re-reads them.
const contactedHosts = new Map<string, string | undefined>();
function contactedHost(remote: string): string | undefined {
  if (!contactedHosts.has(remote)) contactedHosts.set(remote, hostGitHandsToSsh(remote));
  return contactedHosts.get(remote);
}

/** The host a push card names: before the scp colon, the port or the path, without brackets. */
function shownHost(shown: string): string {
  const host = shown.startsWith("[") ? shown.slice(1, shown.indexOf("]")) : shown.split(/[:/]/u)[0];
  return (host ?? "").replace(/\.+$/u, "").toLowerCase();
}

it.skipIf(process.platform === "win32")(
  "names the host Git hands to ssh, on the card and for the connection, or refuses the push",
  async () => {
    const name = "a push card and the classifier name the host ssh contacts";
    let classified = 0;
    let shown = 0;
    await checkProperty({
      name,
      runs: 100,
      generate: sshRemote,
      property: (remote) => {
        const contacted = contactedHost(remote);
        const host = classifyWorkspaceRemoteHost(remote);
        if (host.kind === "local") expect(contacted).toBeUndefined();
        if (host.kind === "host" && contacted !== undefined) {
          expect(host.hostname.replace(/^\[(.*)\]$/u, "$1")).toBe(contacted);
          classified++;
        }
        const text = pushDestinationText(remote);
        if (!isAdmittedPushDestination(remote) || text === undefined) return;
        expect(contacted).toBeDefined();
        expect(shownHost(text)).toBe(contacted);
        shown++;
      },
    });
    const { runs } = propertySettings({ name, runs: 100 });
    assertFrequencyFloor({
      what: "a classified host",
      count: classified,
      runs,
      share: 0.2,
      validatedRuns: 100,
    });
    assertFrequencyFloor({
      what: "an admitted card",
      count: shown,
      runs,
      share: 0.1,
      validatedRuns: 100,
    });
  },
  60_000,
);
