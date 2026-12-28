/**
 * Hermetic Jira and GitHub behind the Coding Pods of the native qualification suite: the same fake
 * services the Pod unit tests use, plus the run's real Coding History, which a write needs.
 */
import { DatabaseSync } from "node:sqlite";
import { jiraChatActorDigest } from "../../packages/keiko-server/src/atlassian/jiraPodAccess.js";
import type {
  AtlassianCredentialMetadata,
  AtlassianHttpBodyPort,
  AtlassianHttpBodyRequest,
  AtlassianHttpBodyResult,
} from "@oscharko-dev/keiko-connectors";
import {
  createCodingJiraPods,
  type CodingJiraPodDeps,
  type CodingJiraPods,
} from "../../packages/keiko-server/src/coding-runtime/codingJiraPodMcp.js";
import type {
  CodingGitHubPodBinding,
  CodingGitHubPods,
  CodingGitHubRunAuthority,
} from "../../packages/keiko-server/src/coding-runtime/codingGitHubPodMcp.js";
import {
  createNativeMcpMutationJournal,
  type NativeMcpMutationJournal,
} from "../../packages/keiko-server/src/coding-runtime/opencodeNativeMcpMutationJournal.js";
import { createCodingRuntimeSnapshotStore } from "../../packages/keiko-server/src/coding-runtime/codingRuntimeSnapshotStore.js";
import {
  buildUiStoreOverDatabase,
  runMigrations,
  type UiStore,
} from "../../packages/keiko-server/src/store/index.js";
import { createCodingGitHubPodFixture } from "./coding-github-pod-fixture.js";
import { fixtureRead, fixtureWrite, type SyntheticJira } from "./jira-managed-remote.js";

const DIGEST = "b".repeat(64);
const serverPrincipal = (): string => "operator-principal";
const PRINCIPAL_DIGEST = qualificationPrincipalDigest();

function qualificationPrincipalDigest(): string {
  const digest = jiraChatActorDigest({ serverPrincipal });
  if (digest === undefined) throw new Error("The qualification principal has no digest.");
  return digest;
}

interface RunStore {
  readonly store: UiStore;
  readonly snapshots: ReturnType<typeof createCodingRuntimeSnapshotStore>;
}

/** One accepted human turn of a running Coding run, in an in-memory store. */
function runStore(runId: string): RunStore {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  runMigrations(db);
  const store = buildUiStoreOverDatabase(db);
  const snapshots = createCodingRuntimeSnapshotStore(db);
  const now = new Date().toISOString();
  snapshots.create({
    schemaVersion: "1",
    runId,
    state: "running",
    revision: 1,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: now,
    updatedAt: now,
    taskDigest: DIGEST,
    workspaceDigest: DIGEST,
    operatorDigest: PRINCIPAL_DIGEST,
    authorityDigest: DIGEST,
    bindingDigest: DIGEST,
    provenanceDigest: DIGEST,
    patchByteCount: 0,
    modelRequestCount: 0,
  });
  const history = store.codingHistory;
  if (history === undefined) throw new Error("Missing Coding history");
  history.begin({
    projectPath: process.cwd(),
    title: "Pod qualification",
    modelId: "synthetic",
    workspaceId: "workspace-one",
    taskId: "task-one",
    branch: "main",
    operatorDigest: PRINCIPAL_DIGEST,
    runId,
    intent: "Work with the selected Pod",
  });
  history.bindNativeTurn(runId, "msg_user_one", "Work with the selected Pod");
  return { store, snapshots };
}

const JIRA_POD = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";

const JIRA_CREDENTIAL: AtlassianCredentialMetadata = {
  schemaVersion: "1",
  authRef: "synthetic-credential",
  displayName: "Synthetic Jira",
  baseUrl: "https://jira.example.invalid/context",
  createdAt: 1,
  generation: 3,
  provider: "jira",
  deployment: "data-center",
  authScheme: "bearer-pat",
  livePod: {
    podId: JIRA_POD,
    ownerDigest: PRINCIPAL_DIGEST,
    creationRequestId: "d5f5681e-ce98-4c3c-b27e-51d707c9d019",
    verificationRevision: 1,
    verificationInProgress: false,
    verificationStatus: "ok",
  },
};

export interface PodQualificationJira {
  readonly podId: string;
  readonly pods: CodingJiraPods;
  readonly journal: NativeMcpMutationJournal;
  /** Every request that was not a read. */
  readonly writes: () => number;
  readonly comment: () => string;
  readonly close: () => Promise<void>;
}

export function podQualificationJira(runId: string): PodQualificationJira {
  const { store, snapshots } = runStore(runId);
  const state: SyntheticJira = {
    fields: {
      summary: "Fix it",
      project: { key: "SYN" },
      issuetype: { id: "10001", name: "Story" },
      status: { id: "1" },
      labels: [],
    },
    comment: "",
  };
  let writes = 0;
  const http: AtlassianHttpBodyPort = (request: AtlassianHttpBodyRequest) => {
    const path = new URL(request.url).pathname.replace("/context/rest/api/2/", "");
    if (request.method === "GET") return Promise.resolve(fixtureRead(`/${path}`, state));
    writes += 1;
    return Promise.resolve(fixtureWrite(`/${path}`, request.bodyJson, state));
  };
  const pods = createCodingJiraPods(undefined);
  pods.attach({
    store,
    serverPrincipal,
    atlassianConnectorCredentials: {
      custody: {
        list: () => [JIRA_CREDENTIAL],
      } as unknown as NonNullable<CodingJiraPodDeps["atlassianConnectorCredentials"]>["custody"],
      httpBodyPortFactory:
        (_metadata, _correlation, lifecycle) =>
        async (request): Promise<AtlassianHttpBodyResult> => {
          if (lifecycle?.beforeDispatch?.(request) === false) return { kind: "network-error" };
          const result = await http(request);
          if (result.kind === "response") lifecycle?.onResponse?.(request, result.status);
          return result;
        },
    },
  });
  return {
    podId: JIRA_POD,
    pods,
    journal: createNativeMcpMutationJournal({ store, snapshots }),
    writes: () => writes,
    comment: () => state.comment,
    close: async (): Promise<void> => {
      await pods.close();
      store.close();
    },
  };
}

export interface PodQualificationGitHub {
  readonly pods: CodingGitHubPods;
  readonly binding: CodingGitHubPodBinding;
  readonly authority: CodingGitHubRunAuthority;
  /** The review threads GitHub was asked to resolve. */
  readonly resolved: () => readonly string[];
}

const SOURCE_ID = 101;

function threadRow(id: string, isResolved: boolean): Record<string, unknown> {
  return {
    id,
    isResolved,
    path: "src/a.ts",
    line: 7,
    comments: { totalCount: 2, nodes: [{ body: "Please fix", author: { login: "reviewer" } }] },
  };
}

/** The review threads of pull request #7 and the one mutation the Pod may send for them. */
type ThreadAnswer = (url: string, body: string) => Response | undefined;

function threadService(): {
  readonly answer: ThreadAnswer;
  readonly resolved: () => readonly string[];
} {
  const resolved: string[] = [];
  const answer: ThreadAnswer = (url, body) => {
    const path = new URL(url).pathname;
    if (path === `/repositories/${String(SOURCE_ID)}`)
      return Response.json({
        id: SOURCE_ID,
        node_id: "R_source",
        full_name: "workbench-fixture/source",
      });
    if (path !== "/graphql") return undefined;
    const sent = JSON.parse(body) as {
      readonly query: string;
      readonly variables: Record<string, unknown>;
    };
    if (sent.query.includes("resolveReviewThread")) {
      const id = String(sent.variables.threadId ?? sent.variables.id);
      resolved.push(id);
      return Response.json({
        data: { resolveReviewThread: { thread: { id, isResolved: true } } },
      });
    }
    const nodes = ["PRRT_approved", "PRRT_denied"].map((id) =>
      threadRow(id, resolved.includes(id)),
    );
    return Response.json({
      data: {
        node: {
          databaseId: SOURCE_ID,
          pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } },
        },
      },
    });
  };
  return { answer, resolved: () => resolved };
}

export async function podQualificationGitHub(
  runId: string,
  registerCleanup: (cleanup: () => void | Promise<void>) => void,
): Promise<PodQualificationGitHub> {
  const { store, snapshots } = runStore(runId);
  registerCleanup(() => {
    store.close();
  });
  const fixture = await createCodingGitHubPodFixture(runId, registerCleanup, store, snapshots);
  const threads = threadService();
  const rest = fixture.fetchImpl.getMockImplementation();
  fixture.fetchImpl.mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    const answer = threads.answer(url, body);
    if (answer !== undefined) return Promise.resolve(answer);
    if (rest === undefined) return Promise.reject(new Error("Missing REST fixture"));
    return rest(input, init);
  });
  const binding = fixture.native.resolve(fixture.view.id);
  if (binding === undefined) throw new Error("Missing GitHub Pod binding");
  return {
    pods: fixture.native,
    binding,
    authority: {
      runId,
      currentScopes: () => ["source-control.read", "source-control.write"],
      currentInputAuthority: () => ({
        taskId: "task-one",
        principalDigest: PRINCIPAL_DIGEST,
        authority: { runId, envelopeDigest: DIGEST },
        expiresAt: Date.now() + 3_600_000,
      }),
    },
    resolved: threads.resolved,
  };
}
