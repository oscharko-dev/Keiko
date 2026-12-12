import { describe, expect, it } from "vitest";
import { hostGitHandsToSsh } from "../../../tests/support/git-ssh-host.js";
import {
  ambiguousRemoteAuthority,
  classifyWorkspaceRemoteHost,
  isAdmittedPushDestination,
  isHostedGitHubHostname,
} from "./workspace-remote-host.js";

// Which host a workspace remote names decides whether Keiko offers the GitHub connection's
// credentials for it, so every remote form Git accepts is classified as Git reads it.
describe("classifyWorkspaceRemoteHost", () => {
  it.each([
    ["https://github.com/team/report.git", "github.com"],
    ["https://GitHub.COM./team/report.git", "github.com"],
    ["ssh://git@github.com:22/team/report.git", "github.com"],
    ["https://[::1]:8443/team/report.git", "[::1]"],
    ["https://bücher.example.invalid/report.git", "xn--bcher-kva.example.invalid"],
    ["https://git_host.example.invalid/report.git", "git_host.example.invalid"],
    ["git@github.com:team/report.git", "github.com"],
    ["github.com:team/report.git", "github.com"],
    ["git@[::1]:team/report.git", "[::1]"],
    ["https://git@github.com/team/report.git", "github.com"],
    ["https://github.com/team/report\\x.git", "github.com"],
    // Git's credential lookup and curl decode an escaped login and take the host after its "@".
    ["https://first.last%40example.invalid@git.example.invalid/team/r.git", "git.example.invalid"],
    ["https://github.com%2f@evil.example.invalid/o/r", "evil.example.invalid"],
    ["git+ssh://git@github.com/team/report.git", "github.com"],
    ["ssh://github.com/o/r?x=1#f", "github.com"],
    ["ssh://git@[::1]:22/team/report.git", "[::1]"],
    // Without "://" Git reads a remote as scp, so the text before the first ":" is the ssh host.
    ["https:evil.example.invalid/o/r", "https"],
    ["file:evil.example.invalid:o/r", "file"],
    ["file:/srv/git/report.git", "file"],
    ["user:secret@git.example.invalid:report.git", "user"],
  ])("reads %s as the host %s", (remote, hostname) => {
    expect(classifyWorkspaceRemoteHost(remote, "linux")).toEqual({ kind: "host", hostname });
  });

  it.each(["C:\\repos\\report.git", "c:/repos/report.git", "c:report.git"])(
    "reads the drive path %s as a folder on Windows and as the ssh host c elsewhere",
    (remote) => {
      expect(classifyWorkspaceRemoteHost(remote, "win32")).toEqual({ kind: "local" });
      expect(classifyWorkspaceRemoteHost(remote, "darwin")).toEqual({
        kind: "host",
        hostname: "c",
      });
    },
  );

  it.each(["file:///srv/git/report.git", "/srv/git/report.git", "../report.git", "report"])(
    "reads %s as a folder on this machine",
    (remote) => {
      expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "local" });
    },
  );

  it.each([
    ["an empty remote", ""],
    ["a blank remote", "   "],
    ["a URL without a host", "foo://"],
    ["an external transport", "ext::ssh -p 22 git.example.invalid %S 'report.git'"],
    ["a label that starts with a hyphen", "https://-bad.example.invalid/report.git"],
    ["a label that ends with a hyphen", "git@bad-.example.invalid:report.git"],
    [
      "a host longer than DNS allows",
      `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}/r.git`,
    ],
    ["a bracketed host that is not an IPv6 address", "git@[git.example.invalid]:report.git"],
    ["a path with a colon after its first slash", "/srv/git:report.git"],
    // A URL parser reads a backslash as a slash and stops the host before it; Git and curl do not,
    // and a second "@" or an escaped character reads differently in Git's credential lookup.
    ["a backslash before the login's end", "https://evil.example\\@github.com/o/r"],
    ["a backslash and a second login", "https://a@b\\@github.com/o/r"],
    ["a second login", "https://a@b@github.com/o/r"],
    ["an escaped character in the host", "https://git%68ub.com/o/r"],
    ["an escaped character in the host after a login", "https://a@git%68ub.com/o/r"],
    ["a backslash inside the host", "https://github.com\\.evil.example/o/r"],
    // ssh takes everything before the first "/" and contacts the host after its last "@".
    ["an ssh query before a login", "ssh://gitlab.example.invalid?x@evil.example.invalid/r.git"],
    ["an ssh fragment before a login", "ssh://gitlab.example.invalid#x@evil.example.invalid/r.git"],
    ["an ssh fragment hiding the host", "ssh://x#@github.com/o/r.git"],
    ["an ssh query hiding the host", "ssh://x?y@foo.ghe.com/o/r.git"],
    ["an escaped ssh login", "ssh://github.com%40evil.example.invalid/o/r"],
    ["an escaped slash in an ssh login", "ssh://git@github.com%2Fx@evil.example.invalid/o/r"],
    ["a second ssh login", "ssh://a@b@github.com/o/r"],
    ["a backslash in an ssh authority", "ssh://evil.example.invalid\\@github.com/o/r"],
    ["an escaped git+ssh host", "git+ssh://git%68ub.com/o/r"],
    ["a git protocol query before a login", "git://a?b@github.com/o/r"],
    // Git ends the host at the "]" after the first "@[", wherever it is, and ssh contacts the
    // host after the last "@" before it.
    ["a second scp host before a bracketed host", "x@y:z@[github.com]:o/r"],
    ["a login with a colon before a bracketed host", "a:b@[github.com]:x"],
    ["a bracketed host in an ssh path", "ssh://x@evil.example.invalid/y@[github.com]/z"],
    [
      "an escaped bracketed host in an ssh path",
      "ssh://x@evil.example.invalid/y%40%5Bgithub.com%5D/z",
    ],
    ["a bracketed host in a git protocol path", "git://evil.example.invalid/y@[github.com]/z"],
    ["a bracketed host after an scp path", "git@evil.example.invalid:o@[github.com]:r"],
    // Git ends a host that starts with "[" at the first "]", so a bracket in the login names
    // another host than the one after the "@".
    ["a bracketed scp login", "[evil.example.invalid]@git.example.invalid:o/r"],
    ["a bracketed scp login before github.com", "[evil.example.invalid]@github.com:o/r"],
    ["a bracketed scp login with a name", "[evil.example.invalid]git@github.com:o/r"],
    ["a bracket inside an scp login", "x[evil.example.invalid]@github.com:o/r"],
    ["a bracketed ssh login", "ssh://[evil.example.invalid]@github.com/o/r"],
    ["a bracketed git+ssh login", "git+ssh://[evil.example.invalid]@git.example.invalid/o/r"],
    ["a bracketed ssh login with a port", "ssh://[evil.example.invalid]:22@github.com/o/r"],
  ])("does not recognize %s", (_case, remote) => {
    expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "unrecognized" });
  });
});

describe("ambiguousRemoteAuthority", () => {
  it.each([
    ["https://first.last%40example.invalid@git.example.invalid/r.git", false],
    ["https://github.com/o/r?x=1#f", false],
    ["ssh://git@github.com:22/o/r.git", false],
    ["git@github.com:o/r.git", false],
    ["https://git%68ub.com/o/r", true],
    ["ssh://gitlab.example.invalid?x@evil.example.invalid/r.git", true],
    ["SSH://x#@github.com/o/r.git", true],
    ["ssh://git@[::1]:22/o/r.git", false],
    ["ssh://x@evil.example.invalid/y@[github.com]/z", true],
    ["ssh://[evil.example.invalid]@github.com/o/r", true],
    ["ssh://x[y]@github.com/o/r", true],
    // curl, not Git's own transport, reads an https URL, so a later "@[" names no host.
    ["https://git.example.invalid/y@[github.com]/z", false],
  ])("%s is ambiguous: %s", (remote, ambiguous) => {
    expect(ambiguousRemoteAuthority(remote)).toBe(ambiguous);
  });
});

// The push card and the executor ask the same question, so no approved push fails on admission.
describe("isAdmittedPushDestination", () => {
  it.each([
    "https://git.example.invalid/team/r.git",
    "ssh://git@git.example.invalid/team/r.git",
    "git@git.example.invalid:team/r.git",
    "/srv/git/r.git",
    "file:///srv/git/r.git",
    "git+ssh://git@git.example.invalid/team/r.git",
    "ssh+git://git@git.example.invalid/team/r.git",
  ])("admits %s", (remote) => {
    expect(isAdmittedPushDestination(remote)).toBe(true);
  });

  it.each([
    ["a login on https", "https://user@bitbucket.example.invalid/o/r.git"],
    ["a password", "https://user:secret@git.example.invalid/o/r.git"],
    ["an option", "--upload-pack=x"],
    ["a line break", "https://git.example.invalid/o/r.git\nx"],
    ["an external transport", "ext::sh -c x"],
    ["an unrecognized host", "https://-bad.example.invalid/r.git"],
    ["an ambiguous ssh authority", "ssh://gitlab.example.invalid?x@evil.example.invalid/r.git"],
    ["an escaped host", "https://git%68ub.com/o/r"],
    ["a second scp host before a bracketed host", "x@y:z@[github.com]:o/r"],
    ["a bracketed host in an ssh path", "ssh://x@evil.example.invalid/y@[github.com]/z"],
    ["a bracketed scp login", "[evil.example.invalid]@git.example.invalid:o/r"],
    ["a bracketed ssh login", "ssh://[evil.example.invalid]@git.example.invalid/o/r"],
  ])("refuses %s", (_case, remote) => {
    expect(isAdmittedPushDestination(remote)).toBe(false);
  });
});

// The classifier is compared with the host Git itself hands to ssh, read from a stand-in ssh that
// records its arguments and exits, so no table can restate the reader it checks.
const SSH_REMOTES = [
  "git@github.com:o/r.git",
  "github.com:o/r",
  "git@[::1]:o/r",
  "ssh://git@github.com:22/o/r",
  "ssh://GitHub.COM./o/r",
  "git+ssh://git@github.com/o/r",
  "ssh+git://git@github.com/o/r",
  "x@y:z@[github.com]:o/r",
  "a:b@[github.com]:x",
  "git@[github.com]:o/r",
  "ssh://x@evil.example.invalid/y@[github.com]/z",
  "ssh://x@evil.example.invalid/y%40%5Bgithub.com%5D/z",
  "https:evil.example.invalid/o/r",
  "file:evil.example.invalid:o/r",
  "[evil.example.invalid]@github.com:o/r",
  "[evil.example.invalid]git@github.com:o/r",
  "ssh://[evil.example.invalid]@github.com/o/r",
  "git+ssh://[evil.example.invalid]:22@github.com/o/r",
  "user:secret@git.example.invalid:x",
  "c:/repos/r.git",
  "/srv/git/r.git",
];

describe("the classifier against Git", () => {
  it.skipIf(process.platform === "win32")("reads the host from the stand-in ssh", () => {
    expect(hostGitHandsToSsh("git@GitHub.com:o/r.git")).toBe("github.com");
    expect(hostGitHandsToSsh("/srv/git/r.git")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32").each(SSH_REMOTES)(
    "names the host Git hands to ssh for %s, or refuses it",
    (remote) => {
      const contacted = hostGitHandsToSsh(remote);
      const classified = classifyWorkspaceRemoteHost(remote);
      if (classified.kind !== "host") {
        if (classified.kind === "local") expect(contacted).toBeUndefined();
        return;
      }
      expect(classified.hostname.replace(/^\[(.*)\]$/u, "$1")).toBe(contacted);
    },
  );
});

describe("isHostedGitHubHostname", () => {
  it.each([
    ["github.com", true],
    ["api.github.com", true],
    ["ghe.com", true],
    ["tenant.ghe.com", true],
    ["evilgithub.com", false],
    ["github.com.example.invalid", false],
    ["notghe.com", false],
  ])("%s is hosted GitHub: %s", (hostname, hosted) => {
    expect(isHostedGitHubHostname(hostname)).toBe(hosted);
  });
});
