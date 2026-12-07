import { describe, expect, it } from "vitest";
import { pushDestinationText } from "./chatGitWritePlans.js";

// The push card names where a push goes as a person reads it: host and path, never the user name,
// password, query or fragment a remote URL may carry (#4615).
describe("pushDestinationText", () => {
  it.each([
    ["https://github.com/team/report.git", "github.com/team/report.git"],
    [
      "https://user:secret@git.example.invalid:8443/team/report.git",
      "git.example.invalid:8443/team/report.git",
    ],
    [
      "https://git.example.invalid/team/report.git?token=abc#frag",
      "git.example.invalid/team/report.git",
    ],
    [
      "ssh://git@git.example.invalid:2222/team/report.git",
      "git.example.invalid:2222/team/report.git",
    ],
    ["git@github.com:team/report.git", "github.com:team/report.git"],
    ["github.com:team/report.git", "github.com:team/report.git"],
    ["file:///srv/git/report.git", "/srv/git/report.git"],
    ["/srv/git/report.git", "/srv/git/report.git"],
    ["../report.git", "../report.git"],
    ["C:\\repos\\report.git", "C:\\repos\\report.git"],
    ["C:/repos/report.git", "C:/repos/report.git"],
    ["https://alice:pw@exa mple.invalid/r.git?x=1", "exa mple.invalid/r.git"],
    ["https://alice@exa mple.invalid", "exa mple.invalid"],
    ["https://alice@exa mple.invalid?x=1#f", "exa mple.invalid"],
    ["https://alice:pw@2@git.example.invalid:99999/r.git", "git.example.invalid:99999/r.git"],
    ["https://github.com\\@evil.example.invalid/r.git", "evil.example.invalid/r.git"],
    ["https://git\thub.com@evil.example.invalid/r.git", "evil.example.invalid/r.git"],
    ["https://git\u202Eexample.invalid/r.git", "git\uFFFDexample.invalid/r.git"],
    ["git@exa\u200Bmple.invalid:r.git", "exa\uFFFDmple.invalid:r.git"],
    ["/srv/git/a\u2028b.git", "/srv/git/a\uFFFDb.git"],
    // A space other than the ASCII one passes for it, so it is marked as well.
    ["/srv/git/a\u00A0b.git", "/srv/git/a\uFFFDb.git"],
    ["https://git\u3000hub.com/r.git", "git\uFFFDhub.com/r.git"],
    // A browser URL parser drops a tab or a zero-width mark inside the host; Git does not.
    ["https://good.example\t.evil.example/r.git", "good.example\uFFFD.evil.example/r.git"],
    ["https://git\u200Bhub.com/r.git", "git\uFFFDhub.com/r.git"],
    // An international host shows in its ASCII form, so a look-alike letter cannot imitate a host.
    ["git@g\u0456thub.com:team/r.git", "xn--gthub-n2e.com:team/r.git"],
    ["https://g\u0456thub.com/team/r.git", "xn--gthub-n2e.com/team/r.git"],
    ["https://%67ithub.com/r.git", "github.com/r.git"],
    ["git@[::1]:team/r.git", "[::1]:team/r.git"],
    // ssh connects to the host after the login's last "@", as Git hands it on.
    ["x@github.com@evil.example.invalid:team/r.git", "evil.example.invalid:team/r.git"],
    ["a@b@[::1]:team/r.git", "[::1]:team/r.git"],
    ["[::1]:team/r.git", "[::1]:team/r.git"],
    ["ext::ssh -i key host %S 'r'", "ext::ssh -i key host %S 'r'"],
  ])("shows %s as %s", (url, shown) => {
    expect(pushDestinationText(url)).toBe(shown);
  });

  // Git's scp login ends at the first colon: "evil:x@github.com:team/r.git" goes to the host "evil",
  // and its path would read as a login at github.com.
  it.each([
    "evil:x@github.com:team/r.git",
    "evil.example.invalid:team/x@github.com:r.git",
    "git@evil.example.invalid:x@github.com",
  ])("names no host for %s, which could be misread", (url) => {
    expect(pushDestinationText(url)).toBeUndefined();
  });

  it("never shows a user name or password", () => {
    for (const url of [
      "https://alice:hunter2@git.example.invalid/r.git",
      "ssh://alice@git.example.invalid/r.git",
      "alice@git.example.invalid:r.git",
      "https://alice:hunter2@x@git.example.invalid:99999/r.git",
    ]) {
      expect(pushDestinationText(url)).not.toMatch(/alice|hunter2|@/u);
    }
  });
});
