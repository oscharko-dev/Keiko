// What counts as a GitHub repository, for every reader that delivers to one: github.com by name,
// any other server only through a current Pod of a verified connection.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../../tests/support/property-testing.js";
import { GitHubConnectionStorageError } from "@oscharko-dev/keiko-connectors";
import { GitHubPodStorageError } from "./podStore.js";
import { connectedGitHubServer } from "./connectedServer.test-support.js";
import {
  githubComOrigin,
  githubOriginDigest,
  githubRepositoryOrigin,
  inspectGitHubRepositoryOrigin,
  remoteNamesGitHubDigest,
  type GitHubRepositoryOriginDeps,
} from "./repositoryOrigin.js";

function connected(webUrl: string, current = true): GitHubRepositoryOriginDeps {
  return connectedGitHubServer(webUrl, ["acme/app"], { current });
}

// A Pod whose connection was replaced still names its repositories.
function outdated(): GitHubRepositoryOriginDeps {
  const { githubPods, serverPrincipal } = connectedGitHubServer(SERVER, ["acme/app"], {
    current: false,
  });
  const [pod] = githubPods.list("");
  if (pod === undefined) throw new Error("the fixture needs a Pod");
  const permissions = {
    metadata: "verified-read",
    pull_requests: "verified-read",
    contents: "not-yet-verified",
    checks: "not-yet-verified",
    statuses: "not-yet-verified",
    pullRequestWrite: "not-yet-verified",
  } as const;
  const repositories = [{ id: 1, owner: "acme", name: "app", permissions }];
  return {
    serverPrincipal,
    githubPods: { ...githubPods, list: () => [{ ...pod, repositories }] },
  };
}

function ambiguous(): GitHubRepositoryOriginDeps {
  const { githubPods, serverPrincipal } = connectedGitHubServer(SERVER, ["acme/app"]);
  const [pod] = githubPods.list("");
  if (pod === undefined) throw new Error("the fixture needs a Pod");
  const second = { ...pod, id: "22222222-2222-4222-8222-222222222222" };
  const other = { ...second, connection: { id: "second-connection", generation: 1 } };
  return { serverPrincipal, githubPods: { ...githubPods, list: () => [pod, other] } };
}

const UNCONNECTED: GitHubRepositoryOriginDeps = {};
const SERVER = "https://git.example.test";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("githubRepositoryOrigin on github.com", () => {
  it.each([
    "https://github.com/Acme/App.git",
    "https://github.com/Acme/App",
    "https://someone@github.com/Acme/App.git",
    "git@github.com:Acme/App.git",
    "ssh://git@github.com/Acme/App.git",
  ])("recognises %s without any connection", (remote) => {
    expect(githubRepositoryOrigin(UNCONNECTED, remote)).toEqual({
      webUrl: "https://github.com",
      ownerAndRepo: "Acme/App",
    });
  });

  // The digest stands in stored runs, receipts and approvals of every installed version. The
  // literal pins the bytes: a run stored before the server became part of the identity resumes.
  it("keeps the digest every stored run already carries", () => {
    const digest = githubOriginDigest(githubComOrigin("Acme/App"));
    expect(digest).toBe(sha256("github.com/acme/app"));
    expect(digest).toBe("98d9fc12e0202ede77dcf03d8e2bdbefa902b35754ce1c59463a479a81f7c98d");
  });
});

describe("githubRepositoryOrigin on another server", () => {
  it.each([
    ["https", SERVER, `${SERVER}/acme/app.git`],
    ["https with user information", SERVER, "https://someone:secret@git.example.test/acme/app.git"],
    ["the scp form", SERVER, "git@git.example.test:acme/app.git"],
    ["ssh", SERVER, "ssh://git@git.example.test/acme/app.git"],
    ["ssh, with a port for the web address", `${SERVER}:8443`, "git@git.example.test:acme/app.git"],
    ["the git protocol", SERVER, "git://git.example.test/acme/app.git"],
    ["a port", `${SERVER}:8443`, `${SERVER}:8443/acme/app.git`],
    ["a path prefix", `${SERVER}/github`, `${SERVER}/github/acme/app.git`],
  ])("recognises a repository its Pod holds over %s", (_case, webUrl, remote) => {
    expect(githubRepositoryOrigin(connected(webUrl), remote)).toEqual({
      webUrl,
      ownerAndRepo: "acme/app",
    });
  });

  it.each([
    ["no connection at all", UNCONNECTED, `${SERVER}/acme/app.git`],
    ["a name that says GitHub", UNCONNECTED, "https://github.example.test/acme/app.git"],
    ["a name that starts like github.com", UNCONNECTED, "https://github.com.example.test/acme/app"],
    ["github.com as the user", UNCONNECTED, "https://github.com@example.test/acme/app.git"],
    ["a connection that is no longer current", connected(SERVER, false), `${SERVER}/acme/app.git`],
    ["a repository the Pod does not hold", connected(SERVER), `${SERVER}/acme/other.git`],
    ["a longer host", connected(SERVER), "https://git.example.test.attacker.test/acme/app.git"],
    ["another port", connected(SERVER), `${SERVER}:8443/acme/app.git`],
    ["plain http", connected(SERVER), "http://git.example.test/acme/app.git"],
    ["a path above the prefix", connected(`${SERVER}/github`), `${SERVER}/acme/app.git`],
    [
      "the server as the user",
      connected(SERVER),
      "https://git.example.test@attacker.test/acme/app",
    ],
  ])("does not recognise %s", (_case, deps, remote) => {
    expect(githubRepositoryOrigin(deps, remote)).toBeUndefined();
  });

  function storeFailure(error: Error): GitHubRepositoryOriginDeps {
    const { githubPods, serverPrincipal } = connectedGitHubServer(SERVER, ["acme/app"]);
    const list = (): never => {
      throw error;
    };
    return { serverPrincipal, githubPods: { ...githubPods, list } };
  }
  const DAMAGED = new Error("damaged");
  const UNREADABLE = storeFailure(new GitHubPodStorageError("read", DAMAGED));
  const CONNECTIONS_UNREADABLE = storeFailure(
    new GitHubConnectionStorageError("read", "read-failed", DAMAGED),
  );

  it.each([
    ["remote-not-github", UNCONNECTED, `${SERVER}/acme/app.git`],
    ["repository-not-in-pod", connected(SERVER), `${SERVER}/acme/other.git`],
    ["connection-outdated", outdated(), `${SERVER}/acme/app.git`],
    ["connection-ambiguous", ambiguous(), `${SERVER}/acme/app.git`],
    ["connection-store-unreadable", UNREADABLE, `${SERVER}/acme/app.git`],
    ["connection-store-unreadable", CONNECTIONS_UNREADABLE, `${SERVER}/acme/app.git`],
  ])("names %s as the reason", (reason, deps, remote) => {
    expect(inspectGitHubRepositoryOrigin(deps, remote)).toMatchObject({
      unrecognised: reason,
    });
    const seen: string[] = [];
    githubRepositoryOrigin(deps, remote, ({ unrecognised }) => seen.push(unrecognised));
    expect(seen).toEqual([reason]);
  });

  // A damaged Pod file must not stop work on github.com or on a plain Git server.
  it.each([UNREADABLE, CONNECTIONS_UNREADABLE])(
    "recognises github.com with an unreadable store, and nothing else",
    (deps) => {
      expect(githubRepositoryOrigin(deps, "https://github.com/acme/app.git")).toBeDefined();
      expect(githubRepositoryOrigin(deps, "https://gitlab.example/acme/app")).toBeUndefined();
    },
  );

  it("does not hide any other failure", () => {
    const broken = storeFailure(new TypeError("defect"));
    expect(() => githubRepositoryOrigin(broken, `${SERVER}/acme/app.git`)).toThrow("defect");
  });

  it("keeps one owner/repository on two servers apart", () => {
    const digests = [
      githubOriginDigest(githubComOrigin("acme/app")),
      ...[SERVER, `${SERVER}:8443`, `${SERVER}/github`].map((webUrl) =>
        githubOriginDigest({ webUrl, ownerAndRepo: "acme/app" }),
      ),
    ];
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe("remoteNamesGitHubDigest", () => {
  const admitted = githubOriginDigest({ webUrl: SERVER, ownerAndRepo: "acme/app" });

  it.each([
    `${SERVER}/acme/app.git`,
    "https://git.example.test:443/Acme/App",
    "https://someone@git.example.test/acme/app.git\n",
    "git@git.example.test:acme/app.git",
    "ssh://git@git.example.test:22/acme/app.git",
    "git://git.example.test/acme/app.git",
  ])("still knows the admitted repository from %j without a connection", (remote) => {
    expect(remoteNamesGitHubDigest(remote, admitted)).toBe(true);
  });

  it.each([
    `${SERVER}/acme/other.git`,
    "https://github.com/acme/app.git",
    `${SERVER}:8443/acme/app.git`,
    `${SERVER}/github/acme/app.git`,
    "/srv/git/acme/app.git",
    "",
  ])("sees that %j names another repository", (remote) => {
    expect(remoteNamesGitHubDigest(remote, admitted)).toBe(false);
  });

  // An SSH address cannot spell the port of the server's web address. Without the connection it
  // reads as another repository, which stops the delivery and admits nothing.
  it("cannot tell an SSH remote apart from a server with its own web port", () => {
    const ported = githubOriginDigest({ webUrl: `${SERVER}:8443`, ownerAndRepo: "acme/app" });
    expect(remoteNamesGitHubDigest("git@git.example.test:acme/app.git", ported)).toBe(false);
  });

  // Every address a connection recognises over HTTPS keeps its identity without the connection.
  it("agrees with the connected answer for generated servers and names", async () => {
    await checkProperty({
      name: "a remote names its admitted repository without the connection",
      generate: (random) => {
        const port = random.chance(0.3) ? `:${String(random.integer(1024, 65535))}` : "";
        const prefix = random.chance(0.3) ? `/${random.pick(["git", "github", "a/b"])}` : "";
        const host = random.pick(["git.example.test", "ghe-1.corp.example", "code.example"]);
        const ownerAndRepo = random.pick(["acme/app", "Team-1/repo.name", "o/r_2"]);
        const user = random.chance(0.3) ? "someone@" : "";
        const end = random.pick(["", ".git", "/"]);
        return {
          webUrl: `https://${host}${port}${prefix}`,
          ownerAndRepo,
          remote: `https://${user}${host}${port}${prefix}/${ownerAndRepo}${end}`,
        };
      },
      property: ({ webUrl, ownerAndRepo, remote }) => {
        const connection = connectedGitHubServer(webUrl, [ownerAndRepo]);
        const digest = githubOriginDigest({ webUrl, ownerAndRepo });
        expect(githubRepositoryOrigin(connection, remote)).toEqual({ webUrl, ownerAndRepo });
        expect(remoteNamesGitHubDigest(remote, digest)).toBe(true);
        const elsewhere = remote.replace(".", ".attacker.");
        expect(githubRepositoryOrigin(connection, elsewhere)).toBeUndefined();
        expect(remoteNamesGitHubDigest(elsewhere, digest)).toBe(false);
      },
    });
  });
});
