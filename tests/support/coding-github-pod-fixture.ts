import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, type Mock } from "vitest";
import type {
  GitHubConnectionIdentity,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import { jiraChatActorDigest } from "../../packages/keiko-server/src/atlassian/jiraPodAccess.js";
import {
  createCodingGitHubPods,
  type CodingGitHubPods,
} from "../../packages/keiko-server/src/coding-runtime/codingGitHubPodMcp.js";
import {
  createGitHubPodRuntime,
  type GitHubPodRuntime,
} from "../../packages/keiko-server/src/github/podRuntime.js";
import { createGitHubConnectionRuntime } from "../../packages/keiko-server/src/github/wiring.js";
import type { CodingRuntimeSnapshotStore } from "../../packages/keiko-server/src/coding-runtime/codingRuntimeSnapshotStore.js";
import type { UiStore } from "../../packages/keiko-server/src/store/index.js";
import { createBufferedServerLogSink } from "./buffered-server-log.js";

export const CODING_GITHUB_POD_FIXTURE_CREDENTIAL = "synthetic-held-only-by-connector";
const SOURCE = { id: 101, owner: "workbench-fixture", name: "source" };
const OUTSIDE = { id: 102, owner: "workbench-fixture", name: "outside" };

interface CodingGitHubPodFixture {
  readonly pods: GitHubPodRuntime;
  readonly activity: ReturnType<typeof createBufferedServerLogSink>;
  readonly native: CodingGitHubPods;
  readonly fetchImpl: Mock<typeof fetch>;
  readonly view: GitHubPodView;
  readonly context: Parameters<GitHubPodRuntime["create"]>[1];
  readonly outsideRepository: string;
}

function responseFor(input: Parameters<typeof fetch>[0]): Response {
  const request =
    input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
  switch (request.pathname) {
    case "/user":
      return Response.json({ id: 10, login: "fixture-actor" });
    case "/repos/workbench-fixture/source":
      return Response.json({ id: SOURCE.id, owner: { login: SOURCE.owner }, name: SOURCE.name });
    case "/repos/workbench-fixture/outside":
      return Response.json({ id: OUTSIDE.id, owner: { login: OUTSIDE.owner }, name: OUTSIDE.name });
    case "/repos/workbench-fixture/outside/pulls":
    case "/repos/workbench-fixture/source/pulls":
      return Response.json([]);
    // Admission above names a repository by slug; a bound read addresses it by its immutable ID.
    case `/repositories/${String(SOURCE.id)}/pulls/7`:
      return Response.json({
        number: 7,
        title: "Native relay fixture",
        state: "open",
        body: "Synthetic body",
      });
    default:
      return Response.json({}, { status: 404 });
  }
}

async function seedFixturePod(
  pods: GitHubPodRuntime,
  connection: GitHubConnectionIdentity,
  context: CodingGitHubPodFixture["context"],
): Promise<GitHubPodView> {
  const created = await pods.create(
    {
      displayName: "Native relay fixture",
      connection,
      repositories: [SOURCE],
      defaultRepositoryId: SOURCE.id,
    },
    context,
  );
  if (created.status !== "saved") throw new Error("Missing fixture Pod.");
  return created.pod;
}

function fixtureContext(
  serverPrincipal: () => string,
  correlationId: string,
): CodingGitHubPodFixture["context"] {
  const ownerDigest = jiraChatActorDigest({ serverPrincipal });
  if (ownerDigest === undefined) throw new Error("Missing fixture principal.");
  return {
    ownerDigest,
    correlationId,
    signal: new AbortController().signal,
    current: (): boolean => true,
  };
}

type FixtureCleanupRegistrar = (cleanup: () => void | Promise<void>) => void;

function createFixtureStateDirectory(registerCleanup: FixtureCleanupRegistrar): string {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-coding-github-"));
  registerCleanup(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  return stateDir;
}

export async function createCodingGitHubPodFixture(
  correlationId: string,
  registerCleanup: FixtureCleanupRegistrar,
  store?: UiStore,
  codingRuntimeSnapshotStore?: CodingRuntimeSnapshotStore,
): Promise<CodingGitHubPodFixture> {
  const stateDir = createFixtureStateDirectory(registerCleanup);
  const sink = createBufferedServerLogSink();
  const configPath = join(stateDir, "keiko.config.json");
  const fetchImpl = vi.fn<typeof fetch>((input) => Promise.resolve(responseFor(input)));
  const connections = createGitHubConnectionRuntime({
    configPath,
    env: {},
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    activityLog: sink,
    egress: () => undefined,
    fetchImpl,
  });
  const serverPrincipal = (): string => "coding-fixture-operator";
  const context = fixtureContext(serverPrincipal, correlationId);
  const connection = await connections.custody.save(
    "https://github.com",
    CODING_GITHUB_POD_FIXTURE_CREDENTIAL,
    undefined,
    context,
  );
  if (connection.status !== "saved") throw new Error("Missing fixture connection.");
  const { id, generation } = connection.connection;
  const pods = createGitHubPodRuntime({ configPath, connections });
  const view = await seedFixturePod(pods, { id, generation }, context);
  const deps = { githubPods: pods, githubConnections: connections, serverPrincipal };
  const native = createCodingGitHubPods(sink);
  native.attach({ ...deps, store, codingRuntimeSnapshotStore });
  registerCleanup(() => native.close());
  fetchImpl.mockClear();
  return {
    activity: sink,
    pods,
    native,
    fetchImpl,
    view,
    context,
    outsideRepository: `${OUTSIDE.owner}/${OUTSIDE.name}`,
  };
}
