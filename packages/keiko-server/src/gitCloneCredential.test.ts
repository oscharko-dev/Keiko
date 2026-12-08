import { describe, expect, it, vi } from "vitest";
import type { UiHandlerDeps } from "./deps.js";

const inspection = vi.hoisted(() => ({ inspect: vi.fn() }));
vi.mock("./github/workspaceBinding.js", () => ({
  inspectGitHubWorkspaceRemote: inspection.inspect,
}));

const { planCloneCredential } = await import("./gitCloneCredential.js");

const SCOPE = { signal: new AbortController().signal, correlationId: "corr-clone-cred-1" };

function depsWith(
  connections: Partial<NonNullable<UiHandlerDeps["githubConnections"]>>,
): UiHandlerDeps {
  return { githubConnections: connections } as unknown as UiHandlerDeps;
}

describe("clone credential plan", () => {
  it("keeps the machine's Git credentials for a host that is not GitHub", () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "no-pod" });
    expect(planCloneCredential(depsWith({}), "https://git.corp.test/team/app.git", SCOPE)).toEqual({
      kind: "machine",
      githubCredentialWebUrls: [],
      connectionHost: false,
    });
  });

  it("never lets a connection's own host fall back to the machine's helpers", () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "not-in-scope" });
    const plan = planCloneCredential(
      depsWith({ listNativeSyncWebUrls: () => ["https://ghe.corp.test"] }),
      "https://ghe.corp.test/team/app.git",
      SCOPE,
    );
    expect(plan).toEqual({
      kind: "machine",
      githubCredentialWebUrls: ["https://ghe.corp.test"],
      connectionHost: true,
    });
  });

  it("fails closed when the connection metadata cannot be read", () => {
    inspection.inspect.mockReturnValue({ kind: "unbound", reason: "no-pod" });
    const plan = planCloneCredential(
      depsWith({ listNativeSyncWebUrls: () => undefined }),
      "https://github.com/acme/app.git",
      SCOPE,
    );
    expect(plan).toMatchObject({ kind: "machine", githubCredentialWebUrls: null });
  });

  it("binds a Pod repository to the connection's one-use channel and its exact address", () => {
    const wrapSpawn = vi.fn();
    const prepareFetchCredential = vi.fn(() => ({
      configArgs: ["-c", "credential.helper="],
      wrapSpawn,
    }));
    inspection.inspect.mockReturnValue({
      kind: "bound",
      binding: {
        repository: { owner: "acme", name: "app" },
        endpoints: { webUrl: "https://github.com" },
        current: () => true,
      },
    });
    const plan = planCloneCredential(
      depsWith({ prepareFetchCredential }),
      "git@github.com:acme/app",
      SCOPE,
    );
    expect(plan).toMatchObject({
      kind: "connection",
      repositoryUrl: "https://github.com/acme/app.git",
    });
    expect(prepareFetchCredential).toHaveBeenCalledOnce();
    // The files are checked out by a second runner that never holds the credential channel.
    const aFunction: unknown = expect.any(Function);
    expect(plan).toMatchObject({ checkoutRunner: aFunction });
    // The credential never appears in the plan: only the channel's wrapper holds it.
    expect(JSON.stringify(plan)).not.toMatch(/token|password/iu);
  });

  it("refuses when the connection's credential channel is unavailable", () => {
    inspection.inspect.mockReturnValue({
      kind: "bound",
      binding: {
        repository: { owner: "acme", name: "app" },
        endpoints: { webUrl: "https://github.com" },
        current: () => true,
      },
    });
    expect(planCloneCredential(depsWith({}), "https://github.com/acme/app.git", SCOPE)).toEqual({
      kind: "unavailable",
    });
  });
});
