import { describe, expect, it } from "vitest";
import { classifyWorkspaceRemoteHost, isHostedGitHubHostname } from "./workspace-remote-host.js";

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
    ["an escaped slash in the login", "https://github.com%2f@evil.example/o/r"],
    ["a backslash inside the host", "https://github.com\\.evil.example/o/r"],
  ])("does not recognize %s", (_case, remote) => {
    expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "unrecognized" });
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
