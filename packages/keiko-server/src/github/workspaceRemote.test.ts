import { describe, expect, it } from "vitest";
import { githubWorkspaceRepository } from "./workspaceRemote.js";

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
