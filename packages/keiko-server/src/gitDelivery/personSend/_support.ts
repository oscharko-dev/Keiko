// One real checkout, one paired browser and one GitHub Pod for the suites that drive a person's own
// push and pull request through the real routes. Git is real; what leaves the computer is recorded.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ServerLogEvent } from "../../observability/index.js";
import type {
  GitPrCreateExecRequest,
  GitPublishExecRequest,
  GitPullRequestAdapter,
  GitRemotePublishAdapter,
} from "@oscharko-dev/keiko-tools";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "../../index.js";
import type { RouteContext, RouteResult } from "../../routes.js";
import type { GitHubConnectionRuntime } from "../../github/wiring.js";
import { createInMemoryUiStore, type UiStore } from "../../store/index.js";
import type { CodingAppSessionChannel } from "../../coding-app-session/sessionChannel.js";
import {
  createInMemoryGitDeliveryApprovalStore,
  type GitDeliveryApprovalStore,
} from "../approvalStore.js";
import { fetchSourceDirectory } from "../fetchedBranchHeads.js";
import { isolateGitConfiguration } from "../gitFixtureConfiguration.test-support.js";
import {
  createHandlePrApprove,
  createHandlePrExecute,
  createHandlePrPreview,
} from "../prRoutes.js";
import {
  createHandlePushApprove,
  createHandlePushExecute,
  createHandlePushPreview,
} from "../pushRoutes.js";

export const SERVER = "https://git.example.com";
export const REPOSITORY = { id: 21, owner: "Acme", name: "App" };
export const BRANCH = "feature-x";

const HANDLERS = {
  push: {
    preview: createHandlePushPreview,
    approve: createHandlePushApprove,
    execute: createHandlePushExecute,
  },
  pr: {
    preview: createHandlePrPreview,
    approve: createHandlePrApprove,
    execute: createHandlePrExecute,
  },
} as const;

export type Json = Readonly<Record<string, unknown>>;

function pod(generation: number): GitHubPodView {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    displayName: "App",
    connection: { id: "stored-connection", generation },
    connectionCurrent: true,
    revision: 1,
    generation,
    repositories: [],
    defaultRepositoryId: REPOSITORY.id,
    templateSource: { kind: "repository" },
  };
}

/** The GitHub Pod of `SERVER`. A test may replace its connection meanwhile, or remove it with 0. */
function podDeps(
  state: { generation: number },
  github: PersonSendFixture["github"],
): Partial<UiHandlerDeps> {
  const endpoints = githubConnectionEndpoints(SERVER);
  if (endpoints === undefined) throw new Error("Invalid fixture server");
  return {
    serverPrincipal: () => "local-principal",
    githubConnections: { listNativeSyncWebUrls: () => [SERVER], ...github },
    githubPods: {
      list: () => (state.generation === 0 ? [] : [pod(state.generation)]),
      resolve: () => ({
        pod: pod(state.generation),
        binding: {
          endpoints,
          scope: createGitHubRepositoryScope([REPOSITORY], REPOSITORY.id, state.generation),
          accountId: 7,
        },
      }),
      isCurrent: (_owner: string, _pod: string, generation: number) =>
        generation === state.generation,
    },
  } as unknown as Partial<UiHandlerDeps>;
}

export class PersonSendFixture {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-person-send-")));
  readonly work = join(this.root, "work");
  readonly events: ServerLogEvent[] = [];
  readonly evidence = new Map<string, string>();
  readonly pushes: GitPublishExecRequest[] = [];
  readonly pullRequests: GitPrCreateExecRequest[] = [];
  readonly env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  readonly pods = { generation: 1 };
  /** Which checkouts a run holds, and which the person's send holds right now. */
  readonly held = new Set<string>();
  reservations = 0;
  /** A settled run offers its Undo in the checkout: only what writes no file is let through. */
  undoOffered = false;
  now = 1_700_000_000_000;
  approvals: GitDeliveryApprovalStore = createInMemoryGitDeliveryApprovalStore();
  /** Runs while the recorded push is on its way. */
  duringDispatch: (() => void) | undefined;
  /** GitHub as the real pull request adapter meets it; absent, the creation is only recorded. */
  github: Pick<GitHubConnectionRuntime, "request" | "write"> | undefined;
  cookie: string;
  readonly store: UiStore = createInMemoryUiStore();
  extra: Partial<UiHandlerDeps> = {};

  /** With `real`, the push really runs, to a bare repository beside the checkout. */
  readonly bare = join(this.root, "server.git");

  constructor(
    private readonly browser: {
      readonly channel: CodingAppSessionChannel;
      readonly cookie: string;
    },
    private readonly transport: "recorded" | "real" = "recorded",
  ) {
    this.cookie = browser.cookie;
    isolateGitConfiguration(this.root);
    mkdirSync(this.work);
    this.git(["init", "-q", "-b", "master"]);
    this.commit("Start");
    if (transport === "real") {
      this.git(["init", "-q", "--bare", "-b", "master", this.bare]);
      this.git(["remote", "add", "origin", this.bare]);
      this.git(["push", "-q", "origin", "master"]);
    } else {
      this.git(["remote", "add", "origin", `${SERVER}/acme/app.git`]);
      this.git(["update-ref", "refs/remotes/origin/master", "HEAD"]);
      this.recordFetch();
    }
    this.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"]);
    this.git(["switch", "-q", "-c", BRANCH]);
    this.store.createProject(this.work);
  }

  close(): void {
    this.store.close();
    rmSync(this.root, { recursive: true, force: true });
  }

  git(args: readonly string[]): string {
    return execFileSync("git", args, {
      cwd: this.work,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  }

  commit(subject: string): string {
    this.git(["commit", "-q", "--allow-empty", "-m", subject]);
    return this.git(["rev-parse", "HEAD"]);
  }

  /** The server has the branch as it is here now. */
  sent(branch = BRANCH): void {
    this.git(["update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);
    if (this.transport === "recorded") this.recordFetch();
  }

  /** The fixture server's last complete fetch, sourced from the refs the test set up. */
  private recordFetch(): void {
    const refs = this.git([
      "for-each-ref",
      "--format=%(objectname)%09%(refname)",
      "refs/remotes/origin/",
    ]);
    const source = fetchSourceDirectory(
      `${SERVER}/${REPOSITORY.owner}/${REPOSITORY.name}.git`,
      true,
    );
    const rows = refs.split("\n").flatMap((line) => {
      const [oid, ref] = line.split("\t");
      const branch = ref?.slice("refs/remotes/origin/".length);
      return oid === undefined || branch === undefined || branch === "HEAD"
        ? []
        : [`${oid}\t\tbranch '${branch}' of file:///synthetic/fetch-fixture/${source}\n`];
    });
    writeFileSync(join(this.work, ".git", "FETCH_HEAD"), rows.join(""));
  }

  write(name: string): void {
    writeFileSync(join(this.work, name), "changed\n");
  }

  deps(): UiHandlerDeps {
    return {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: (id: string, json: string): string => {
          this.evidence.set(id, json);
          return id;
        },
        list: () => [...this.evidence.keys()],
        get: (id: string) => this.evidence.get(id),
        delete: (id: string) => this.evidence.delete(id),
      },
      env: this.env,
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: this.store,
      codingAppSessionChannel: this.browser.channel,
      reserveCodingCheckoutMutation: (path, use): (() => void) | undefined => {
        if (this.held.has(path) || (this.undoOffered && use?.leavesFiles !== true))
          return undefined;
        this.held.add(path);
        this.reservations += 1;
        return (): void => {
          this.held.delete(path);
        };
      },
      ...podDeps(this.pods, this.github),
      ...this.extra,
    };
  }

  private publisher(): GitRemotePublishAdapter {
    return {
      publish: (request): ReturnType<GitRemotePublishAdapter["publish"]> => {
        this.duringDispatch?.();
        this.pushes.push(request);
        return Promise.resolve({ schemaVersion: "1", outcome: "succeeded", durationMs: 1 });
      },
    };
  }

  private pullRequestAdapter(): GitPullRequestAdapter {
    return {
      createPullRequest: (request): ReturnType<GitPullRequestAdapter["createPullRequest"]> => {
        this.pullRequests.push(request);
        return Promise.resolve({
          schemaVersion: "1",
          outcome: "succeeded",
          durationMs: 1,
          createdPrExternalId: "17",
        });
      },
      updatePullRequest: () => Promise.reject(new Error("a person never updates one here")),
    };
  }

  private context(path: string, body: Json): RouteContext {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
    req.method = "POST";
    req.headers = {
      "content-type": "application/json",
      "x-keiko-csrf": "1",
      host: "127.0.0.1:1983",
      cookie: this.cookie,
    };
    return {
      correlationId: "person-send-test",
      req,
      res: {},
      params: {},
      url: new URL(`http://127.0.0.1${path}`),
    } as unknown as RouteContext;
  }

  call(
    route: keyof typeof HANDLERS,
    step: keyof (typeof HANDLERS)["push"],
    body: Json,
  ): Promise<RouteResult> {
    const seams = {
      approvalStore: this.approvals,
      activityLog: {
        write: (event: ServerLogEvent): void => {
          this.events.push(event);
        },
      },
      now: (): number => this.now,
    };
    const handler =
      route === "push"
        ? HANDLERS.push[step]({
            execution: {
              ...seams,
              ...(this.transport === "real"
                ? {}
                : { publishAdapterFactory: (): GitRemotePublishAdapter => this.publisher() }),
              branchProtectionReader: () => Promise.resolve({ outcome: "unprotected" }),
            },
          })
        : HANDLERS.pr[step]({
            execution:
              this.github === undefined
                ? {
                    ...seams,
                    prAdapterFactory: (): GitPullRequestAdapter => this.pullRequestAdapter(),
                  }
                : seams,
          });
    return handler(
      this.context(`/api/git-delivery/${route}/${step}`, {
        schemaVersion: "1",
        projectId: this.work,
        ...body,
      }),
      this.deps(),
    );
  }

  /** The approval is consumed after the last review and before anything is prepared for sending. */
  afterLastCheck(change: () => void): void {
    const { approvals } = this;
    this.approvals = {
      ...approvals,
      consume: (...args): ReturnType<typeof approvals.consume> => {
        change();
        return approvals.consume(...args);
      },
    };
  }

  refusals(): readonly unknown[] {
    return this.events
      .filter(({ op }) => op === "git.delivery.person-send.refused")
      .map(({ extra }) => [extra?.operation, extra?.phase, extra?.refusal]);
  }

  evidenceText(): string {
    return [...this.evidence.values()].join("\n");
  }
}

export type Route = keyof typeof HANDLERS;

/** What the window sends before the person looked: the push of a branch, or its pull request. */
export const REQUEST: Readonly<Record<Route, Json>> = {
  push: {
    remoteAlias: "origin",
    remoteBranchName: BRANCH,
    sourceBranchName: BRANCH,
    userInitiated: true,
  },
  pr: {
    kind: "pr-create",
    ownerAndRepo: "Acme/App",
    headBranchName: BRANCH,
    baseBranchName: "master",
    title: "Share text equality checks",
    body: "",
    userInitiated: true,
  },
};

interface Preview {
  readonly headCommitSha: string;
  readonly review: Json & { readonly digest: string; readonly refusal?: string };
}

export async function previewSend(
  fixture: PersonSendFixture,
  route: Route,
  over: Json = {},
): Promise<Preview> {
  const result = await fixture.call(route, "preview", { ...REQUEST[route], ...over });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as Preview;
}

/** The person looked, and this is the request their confirmation sends. */
export async function confirmSend(
  fixture: PersonSendFixture,
  route: Route,
  over: Json = {},
): Promise<Json> {
  const { headCommitSha, review } = await previewSend(fixture, route, over);
  return {
    ...REQUEST[route],
    ...over,
    verifiedCommitSha: headCommitSha,
    reviewDigest: review.digest,
  };
}

export async function approveSend(
  fixture: PersonSendFixture,
  route: Route,
  over: Json = {},
): Promise<Json> {
  const request = await confirmSend(fixture, route, over);
  const result = await fixture.call(route, "approve", request);
  const { approval } = result.body as { approval?: unknown };
  expect(approval, JSON.stringify(result.body)).toBeDefined();
  return { ...request, approval };
}
