import { describe, expect, it } from "vitest";
import { pushDestinationText } from "./gitDestinationReview.js";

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
    ["https://alice:pw@exa mple.invalid/r.git?x=1", "exa mple.invalid/r.git"],
    ["https://alice@exa mple.invalid", "exa mple.invalid"],
    ["https://alice@exa mple.invalid?x=1#f", "exa mple.invalid"],
    ["https://git\thub.com@evil.example.invalid/r.git", "evil.example.invalid/r.git"],
    ["https://git\u202Eexample.invalid/r.git", "git\uFFFD[U+202E]example.invalid/r.git"],
    ["git@exa\u200Bmple.invalid:r.git", "exa\uFFFD[U+200B]mple.invalid:r.git"],
    ["/srv/git/a\u2028b.git", "/srv/git/a\uFFFD[U+2028]b.git"],
    // A space other than the ASCII one passes for it, so it is marked as well.
    ["/srv/git/a\u00A0b.git", "/srv/git/a\uFFFD[U+00A0]b.git"],
    ["https://git\u3000hub.com/r.git", "git\uFFFD[U+3000]hub.com/r.git"],
    // A browser URL parser drops a tab or a zero-width mark inside the host; Git does not.
    ["https://good.example\t.evil.example/r.git", "good.example\uFFFD[U+0009].evil.example/r.git"],
    ["https://git\u200Bhub.com/r.git", "git\uFFFD[U+200B]hub.com/r.git"],
    // Characters that render as nothing, and a literal replacement mark, name their code point.
    ["/srv/git/a\u3164b.git", "/srv/git/a\uFFFD[U+3164]b.git"],
    ["/srv/git/a\u2800b.git", "/srv/git/a\uFFFD[U+2800]b.git"],
    ["/srv/git/a\uFFFDb.git", "/srv/git/a\uFFFD[U+FFFD]b.git"],
    ["ssh://git@git.example.invalid/o/r?x=1#f", "git.example.invalid/o/r?x=1#f"],
    // An international host shows in its ASCII form, so a look-alike letter cannot imitate a host.
    ["git@g\u0456thub.com:team/r.git", "xn--gthub-n2e.com:team/r.git"],
    ["https://g\u0456thub.com/team/r.git", "xn--gthub-n2e.com/team/r.git"],
    ["git@[::1]:team/r.git", "[::1]:team/r.git"],
    // ssh connects to the host after the login's last "@", as Git hands it on.
    ["x@github.com@evil.example.invalid:team/r.git", "evil.example.invalid:team/r.git"],
    ["a@b@[::1]:team/r.git", "[::1]:team/r.git"],
    ["[::1]:team/r.git", "[::1]:team/r.git"],
    ["ext::ssh -i key host %S 'r'", "ext::ssh -i key host %S 'r'"],
  ])("shows %s as %s", (url, shown) => {
    expect(pushDestinationText(url)).toBe(shown);
  });

  // Git reads a drive letter as a folder only on Windows; elsewhere "C:/x" is the ssh host "C".
  it.each([
    ["win32", "C:\\repos\\report.git", "C:\\repos\\report.git"],
    ["win32", "C:/repos/report.git", "C:/repos/report.git"],
    ["darwin", "C:/repos/report.git", "C:/repos/report.git"],
    ["linux", "C:\\repos\\report.git", "C:\\repos\\report.git"],
    ["win32", "c:/x@[github.com]:o/r", "c:/x@[github.com]:o/r"],
    ["darwin", "c:/x@[github.com]:o/r", undefined],
    ["linux", "c:/x@[github.com]:o/r", undefined],
  ] as const)("on %s shows %s as %s", (platform, url, shown) => {
    expect(pushDestinationText(url, platform)).toBe(shown);
  });

  // Git's scp login ends at the first colon: "evil:x@github.com:team/r.git" goes to the host "evil",
  // and its path would read as a login at github.com.
  it.each([
    "evil:x@github.com:team/r.git",
    "evil.example.invalid:team/x@github.com:r.git",
    "git@evil.example.invalid:x@github.com",
    // Git's credential lookup, curl and a URL parser read a second login, a backslash or an escaped
    // host differently, and the executor refuses them, so the card names no host either.
    "https://alice:pw@2@git.example.invalid:99999/r.git",
    "https://github.com\\@evil.example.invalid/r.git",
    "https://%67ithub.com/r.git",
    // ssh contacts the host after the last "@" of everything before the first "/".
    "ssh://gitlab.example.invalid?x@evil.example.invalid/r.git",
    "ssh://git@github.com%2Fx@evil.example.invalid/o/r",
    // Git ends the host at the "]" after the first "@[", even past the first "/".
    "ssh://x@evil.example.invalid/y@[github.com]/z",
    "ssh://x@evil.example.invalid/y%40%5Bgithub.com%5D/z",
    "git@evil.example.invalid:o/x@[github.com]:r",
    // Git ends a host that starts with "[" at the first "]": a bracketed login names that host.
    "[evil.example.invalid]@git.example.invalid:o/r",
    "[evil.example.invalid]git@github.com:o/r",
    "x[evil.example.invalid]@github.com:o/r",
    "ssh://[evil.example.invalid]@git.example.invalid/o/r",
  ])("names no host for %s, which could be misread", (url) => {
    expect(pushDestinationText(url)).toBeUndefined();
  });

  it("never shows two different names alike", () => {
    const shown = ["a\u200Bb", "a\u200Cb", "a\uFFFDb", "a\u034Fb", "a\uFE0Fb", "a\uFFA0b"].map(
      (name) => pushDestinationText(`/srv/git/${name}.git`),
    );
    expect(new Set(shown).size).toBe(shown.length);
  });

  it("never shows a user name or password", () => {
    for (const url of [
      "https://alice:hunter2@git.example.invalid/r.git",
      "ssh://alice@git.example.invalid/r.git",
      "alice@git.example.invalid:r.git",
      "https://alice:hunter2@x@git.example.invalid:99999/r.git",
    ]) {
      expect(pushDestinationText(url) ?? "").not.toMatch(/alice|hunter2|@/u);
    }
  });
});
