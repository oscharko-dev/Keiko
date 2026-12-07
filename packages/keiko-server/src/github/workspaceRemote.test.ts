import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { classifyWorkspaceRemoteHost, githubWorkspaceRepository } from "./workspaceRemote.js";

describe("githubWorkspaceRepository", () => {
  it.each([
    ["https://github.com", "https://github.com/Team/Project.git"],
    ["https://github.com", "git@github.com:Team/Project.git"],
    ["https://github.com", "ssh://git@github.com/Team/Project"],
    ["https://region.ghe.com", "https://region.ghe.com/Team/Project.git"],
    ["https://forge.example:8443/github", "https://forge.example:8443/github/Team/Project.git"],
    ["https://forge.example/github", "git@forge.example:github/Team/Project.git"],
  ])("matches the repository on %s for %s", (instance, remote) => {
    expect(githubWorkspaceRepository(remote, instance)).toBe("Team/Project");
  });

  it.each([
    "https://github.com.example/Team/Project.git",
    "https://github.com:8443/Team/Project.git",
    "https://git@github.com/Team/Project.git",
    "https://github.com/Other/../Team/Project.git",
    "https://github.com/%2e/Team/Project.git",
    "https://github.com//Team/Project.git",
    "https://github.com/Team/Project.git?redirect=1",
    "https://github.com/Team/Project.git#fragment",
    "http://github.com/Team/Project.git",
    "ssh://developer@github.com/Team/Project.git",
    "ssh://git@github.com:8443/Team/Project.git",
  ])("rejects a remote that cannot bind to the verified instance: %s", (remote) => {
    expect(githubWorkspaceRepository(remote, "https://github.com")).toBeUndefined();
  });

  it("binds the deployment root as well as the host", () => {
    expect(
      githubWorkspaceRepository(
        "https://forge.example/github-other/Team/Project.git",
        "https://forge.example/github",
      ),
    ).toBeUndefined();
  });
});

describe("classification before generic Git fallback", () => {
  it.each([
    "https://ghe_internal.example/github/Team/Project.git",
    "git@ghe_internal.example:github/Team/Project.git",
  ])("matches Enterprise underscore hosts accepted by the connection owner over %s", (remote) => {
    const connection = githubConnectionEndpoints("https://ghe_internal.example/github");
    if (connection === undefined) throw new Error("fixture expected a canonical Enterprise host");
    expect(classifyWorkspaceRemoteHost(remote)).toEqual({
      kind: "host",
      hostname: "ghe_internal.example",
    });
    expect(githubWorkspaceRepository(remote, connection.webUrl)).toBe("Team/Project");
  });
  it.each(["/local/repo", "../local-repo", "file:///local/repo"])(
    "keeps local Git transport for %s",
    (remote) => {
      expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "local" });
    },
  );

  it("keeps local Git transport for a drive path on Windows, the only place Git reads it so", () => {
    const remote = "C:\\path\\repo";
    expect(classifyWorkspaceRemoteHost(remote, "win32")).toEqual({ kind: "local" });
    // Elsewhere Git hands the host "c" to ssh: no GitHub host, so no GitHub credential.
    for (const platform of ["darwin", "linux"] as const)
      expect(classifyWorkspaceRemoteHost(remote, platform)).toEqual({
        kind: "host",
        hostname: "c",
      });
  });

  it("keeps IPv6 SCP remotes on the established SSH transport", () => {
    expect(classifyWorkspaceRemoteHost("git@[::1]:team/project.git")).toEqual({
      kind: "host",
      hostname: "[::1]",
    });
  });

  it.each([
    "https://github.com:invalid/team/project",
    "https://[broken]/team/project",
    "unknown::https://github.com/team/project",
  ])("refuses to infer a non-GitHub host for %s", (remote) => {
    expect(classifyWorkspaceRemoteHost(remote)).toEqual({ kind: "unrecognized" });
  });
});
