import { describe, expect, it } from "vitest";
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
  ])("reads %s as the host %s", (remote, hostname) => {
    expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "host", hostname });
  });

  it.each([
    "C:\\repos\\report.git",
    "c:/repos/report.git",
    "file:///srv/git/report.git",
    "/srv/git/report.git",
    "../report.git",
    "report",
  ])("reads %s as a folder on this machine", (remote) => {
    expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "local" });
  });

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
  ])("refuses %s", (_case, remote) => {
    expect(isAdmittedPushDestination(remote)).toBe(false);
  });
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
