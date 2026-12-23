import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CodingWorkbenchIssueBinding } from "@oscharko-dev/keiko-contracts";
import type { DraftDeliveryRecord } from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  buildPushArgv,
  type GitPullRequestInspectionAdapter,
  type GitPrInspectionResult,
  type GitPrExecResult,
  type GitPublishExecResult,
  type GitPublishExecRequest,
  type GitPrBody,
  type GitPullRequestBodyAdapter,
  type GitRemotePublishAdapter,
} from "@oscharko-dev/keiko-tools";
import {
  createNodeGitPublishAdapter,
  gitCommitMessageDigest,
  readGitIndexTreeDigest,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { createCodingRuntimeSnapshotStore } from "../coding-runtime/codingRuntimeSnapshotStore.js";
import {
  codingWorkbenchIssueBindingDigest,
  codingWorkbenchRemoteDigest,
} from "../coding-context/githubIssueResolution.js";
import { runMigrations } from "../store/schema.js";
import { foreignOriginDigest } from "./verifiedRepositoryIdentity.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import { DraftDeliveryController } from "./draftDeliveryService.js";
import {
  DraftDeliveryFailure,
  type DraftBranchTargetResolution,
  type DraftDeliveryRunContext,
  type DraftDeliveryServiceOptions,
} from "./draftDeliveryTypes.js";

const DIGEST = "a".repeat(64);
const REPOSITORY = "owner/repository";
const GIT_EXECUTABLE = testGitExecutable();

function testGitExecutable(): string {
  const configured = process.env.KEIKO_TEST_GIT_EXECUTABLE?.trim();
  return configured === undefined || configured.length === 0 ? "git" : configured;
}

function gitTestProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "" };
  for (const name of [
    "COMSPEC",
    "NUMBER_OF_PROCESSORS",
    "PATHEXT",
    "SystemDrive",
    "SystemRoot",
    "WINDIR",
  ]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * `issueFree` builds a run with no accepted issue whose `origin` is the local bare repository, so a
 * push is the whole delivery (ADR-0085 D1b). `realPublish` swaps the stub publish adapter for the
 * real Node adapter, which runs the pinned `git push origin <sha>:refs/heads/<branch>` against that
 * bare origin.
 */
export interface DraftDeliveryFixtureOptions {
  readonly issueFree?: boolean;
  readonly realPublish?: boolean;
  readonly branch?: string;
  /**
   * An issue-free run whose `origin` was admitted as a verified github.com repository. Its bare
   * repository stands in for GitHub: the run's identity digest and the repository the controller
   * resolves are those of `owner/repository`, while every push still lands in the local bare remote
   * through the stub publish adapter (`realPublish` would push to github.com and is not supported).
   */
  readonly githubOrigin?: boolean;
}

export class DraftDeliveryFixture {
  public readonly issueFree: boolean;
  public readonly branch: string;
  public readonly realPublish: boolean;
  /** What `resolveBranchTarget` answers; flip it to model a drifted or lost `origin`. */
  public branchTarget: DraftBranchTargetResolution;
  public branchTargetCalls = 0;
  // Production holds the verified push address for the exact context object that was checked and
  // refuses every other one, a copy of it included (DraftDeliveryFactory.checkedPushUrl).
  private readonly verifiedTargets = new WeakSet<DraftDeliveryRunContext>();
  public repositoryKind: "github-origin" | "foreign-origin" | "local";
  public readonly githubOrigin: boolean;
  public readonly root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-draft-service-")));
  public readonly remote = realpathSync(mkdtempSync(join(tmpdir(), "keiko-draft-remote-")));
  public readonly db = new DatabaseSync(":memory:");
  public readonly events: ServerLogEvent[] = [];
  public readonly changes: DraftDeliveryRecord[] = [];
  public readonly evidence = new Map<string, string>();
  public readonly snapshots;
  public readonly issue: CodingWorkbenchIssueBinding;
  public readonly context: DraftDeliveryRunContext;
  public readonly options: DraftDeliveryServiceOptions;
  public readonly service: DraftDeliveryController;
  public live = true;
  public clean = true;
  public now = Date.parse("2026-09-05T00:00:00.000Z");
  public pushCount = 0;
  public createCount = 0;
  public prs: GitPullRequestIdentity[] = [];
  public failAfterPush = false;
  public failAfterCreate = false;
  public failReadAfterCreate = false;
  public failListAfterCreate = false;
  public targetReason: "issue-drift" | "remote-drift" | "provider-failed" | undefined;
  public refuseMissingGitHubConnection = false;
  public asyncBeforeTarget: (() => Promise<void>) | undefined;
  public createBody = "";
  // The pull request body the refresh reads and writes (owner review on PR #3452).
  public prBody = "";
  public readonly prBodyUpdatedAt = "2026-09-05T00:00:00.000Z";
  public readonly bodyUpdates: string[] = [];
  public bodyReads = 0;
  public failBodyRead = false;
  public beforeBodyRead: ((read: number) => void) | undefined;
  // Rewrites the identity the body read reports, so a test can hand the refresh a pull request that
  // is no longer the delivery's own (owner review on PR #3452).
  public liveIdentity: ((identity: GitPullRequestIdentity) => GitPullRequestIdentity) | undefined;
  public readonly bodyAdapter: GitPullRequestBodyAdapter;
  public readonly adapter: GitPullRequestInspectionAdapter;

  public constructor(fixture: DraftDeliveryFixtureOptions = {}) {
    this.issueFree = fixture.issueFree === true;
    this.realPublish = fixture.realPublish === true;
    this.githubOrigin = fixture.issueFree === true && fixture.githubOrigin === true;
    if (this.githubOrigin && this.realPublish)
      throw new Error("a github.com origin fixture publishes through the stub adapter");
    this.repositoryKind = this.githubOrigin ? "github-origin" : "foreign-origin";
    this.branchTarget = this.githubOrigin ? { ok: true, repository: REPOSITORY } : { ok: true };
    this.branch = fixture.branch ?? (this.issueFree ? "claude/task-1" : "feature/issue-1");
    this.initializeRepository();
    runMigrations(this.db);
    this.snapshots = createCodingRuntimeSnapshotStore(this.db);
    this.issue = this.makeIssue();
    this.context = this.makeContext();
    this.createSnapshot();
    this.adapter = this.makeAdapter();
    this.bodyAdapter = this.makeBodyAdapter();
    this.options = this.makeOptions();
    this.service = new DraftDeliveryController(this.options);
  }
  public git(args: readonly string[], cwd = this.root): string {
    return execFileSync(GIT_EXECUTABLE, [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  }
  private initializeRepository(): void {
    this.git(["init", "-qb", "master"]);
    this.git(["config", "user.name", "Keiko Test"]);
    this.git(["config", "user.email", "keiko@example.test"]);
    this.git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(this.root, "code.js"), "export const value = 1;\n");
    this.git(["add", "code.js"]);
    this.git(["commit", "-qm", "base"]);
    this.git(["init", "--bare", "-q", this.remote]);
    this.git(["push", "-q", this.remote, "master"]);
    this.git(["checkout", "-qb", this.branch]);
    writeFileSync(join(this.root, "code.js"), "export const value = 2;\n");
    this.git(["add", "code.js"]);
    this.git(["commit", "-qm", "feat: bounded change"]);
    this.git(["update-index", "--refresh", "-q"]);
    this.git([
      "remote",
      "add",
      "origin",
      this.issueFree && !this.githubOrigin ? this.remote : `https://github.com/${REPOSITORY}.git`,
    ]);
  }
  private makeIssue(): CodingWorkbenchIssueBinding {
    const fields = {
      schemaVersion: "1",
      repositoryId: "repository-1",
      remoteDigest: codingWorkbenchRemoteDigest(REPOSITORY),
      issueNumber: 1,
      issueIdDigest: DIGEST,
      defaultBaseRef: "master",
      contentRevisionDigest: DIGEST,
    } as const;
    return { ...fields, bindingDigest: codingWorkbenchIssueBindingDigest(fields) };
  }
  /** The identity digest the run was admitted with: the issue's remote, or the foreign origin's. */
  public get repositoryDigest(): string {
    if (this.githubOrigin) return codingWorkbenchRemoteDigest(REPOSITORY);
    return this.issueFree ? foreignOriginDigest(this.remote) : this.issue.remoteDigest;
  }
  private makeContext(): DraftDeliveryRunContext {
    return {
      runId: "run-1",
      taskId: "task-1",
      workspaceId: "workspace-1",
      envelopeDigest: DIGEST,
      runtimeAuthorityDigest: DIGEST,
      workspaceDigest: DIGEST,
      repositoryDigest: this.repositoryDigest,
      ...(this.issueFree
        ? { repositoryKind: this.repositoryKind }
        : { issueBindingDigest: this.issue.bindingDigest, issueBinding: this.issue }),
      baseRef: "master",
      headRef: this.branch,
      correlationId: "draft-delivery-test",
      buffersClean: () => this.clean,
      stillAuthorized: () => this.live,
      workspace: {
        root: this.root,
        selectedRoot: this.root,
        name: "test",
        version: undefined,
        testFramework: "vitest",
        sourceDirs: [],
        testDirs: [],
        languages: [],
        ignoreLines: [],
      },
    };
  }
  private createSnapshot(): void {
    this.snapshots.create({
      schemaVersion: "1",
      runId: "run-1",
      state: "running",
      revision: 0,
      requestedMode: "governed-assist",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      createdAt: new Date(this.now).toISOString(),
      updatedAt: new Date(this.now).toISOString(),
      taskDigest: DIGEST,
      workspaceDigest: DIGEST,
      operatorDigest: DIGEST,
      authorityDigest: DIGEST,
      bindingDigest: DIGEST,
      provenanceDigest: DIGEST,
      patchByteCount: 0,
      modelRequestCount: 0,
      ...(this.issueFree ? {} : { issueBinding: this.issue }),
    });
  }
  public async recordVerifiedCommit(
    proposalId = "commit-1",
    evidenceId = "verification-1",
    message = "feat: bounded change",
  ): Promise<void> {
    const stagedTreeDigest = await readGitIndexTreeDigest({
      workspace: this.context.workspace,
      processEnv: this.options.execution?.processEnv,
    });
    this.snapshots.recordVerifiedCommit({
      schemaVersion: "1",
      runId: "run-1",
      proposalId,
      envelopeDigest: DIGEST,
      runtimeAuthorityDigest: DIGEST,
      workspaceDigest: DIGEST,
      repositoryDigest: this.repositoryDigest,
      ...(this.issueFree ? {} : { issueBindingDigest: this.issue.bindingDigest }),
      baseSha: this.git(["rev-parse", this.context.baseRef]),
      parentSha: this.git(["rev-parse", "HEAD^"]),
      stagedTreeDigest,
      committedTreeDigest: stagedTreeDigest,
      headSha: this.git(["rev-parse", "HEAD"]),
      verificationEvidenceId: evidenceId,
      messageDigest: gitCommitMessageDigest(message),
      status: "succeeded",
      reason: "completed",
      recordedAt: new Date(this.now).toISOString(),
    });
  }
  /** A later verified commit on the task branch, as a CI repair records it. */
  public async recordLaterCommit(): Promise<string> {
    writeFileSync(join(this.root, "code.js"), "export const value = 3;\n");
    this.git(["add", "code.js"]);
    this.git(["commit", "-qm", "fix: repair the failing check"]);
    this.git(["update-index", "--refresh", "-q"]);
    await this.recordVerifiedCommit("commit-2", "verification-2", "fix: repair the failing check");
    return this.git(["rev-parse", "HEAD"]);
  }
  public remoteHead(branch: string): string | undefined {
    const value = this.git(
      ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`],
      this.remote,
    );
    return value || undefined;
  }
  public identity(): GitPullRequestIdentity {
    return {
      number: 17,
      externalId: "PR_kw_fixture",
      url: `https://github.com/${REPOSITORY}/pull/17`,
      repository: REPOSITORY,
      headRepository: REPOSITORY,
      headRef: this.context.headRef,
      headSha: this.remoteHead(this.context.headRef) ?? this.git(["rev-parse", "HEAD"]),
      baseRef: this.context.baseRef,
      baseSha: this.git(["rev-parse", "master"]),
      state: "open",
      isDraft: true,
    };
  }
  private makeAdapter(): GitPullRequestInspectionAdapter {
    return {
      readBranchHead: (request): Promise<GitPrInspectionResult<string>> => {
        const value = this.remoteHead(request.headBranchName);
        return Promise.resolve(
          value === undefined ? { ok: false, reason: "not-found" } : { ok: true, value },
        );
      },
      findPullRequestsByHead: () =>
        Promise.resolve(
          this.failListAfterCreate && this.createCount > 0
            ? { ok: false, reason: "invalid-response" }
            : { ok: true, value: this.prs },
        ),
      readPullRequest: () =>
        Promise.resolve(
          this.failReadAfterCreate || this.prs[0] === undefined
            ? { ok: false, reason: "invalid-response" }
            : { ok: true, value: this.prs[0] },
        ),
      updatePullRequest: (): never => {
        throw new Error("unexpected update");
      },
      createPullRequest: (request): Promise<GitPrExecResult> => {
        this.createCount += 1;
        if (
          this.snapshots.get(this.changes.at(-1)?.binding.runId ?? "")?.draftDelivery?.phase !==
          "creating-pr"
        )
          throw new Error("effect without durable intent");
        this.createBody = request.body;
        this.prBody = request.body;
        const identity = this.identity();
        this.prs = [identity];
        return Promise.resolve(
          this.failAfterCreate
            ? { schemaVersion: "1", outcome: "failed", errorCode: "timeout", durationMs: 1 }
            : {
                schemaVersion: "1",
                outcome: "succeeded",
                durationMs: 1,
                createdPrExternalId: String(identity.number),
                createdPrIdentity: identity,
              },
        );
      },
    };
  }
  private makeBodyAdapter(): GitPullRequestBodyAdapter {
    return {
      readPullRequestBody: (): Promise<GitPrInspectionResult<GitPrBody>> => {
        this.bodyReads += 1;
        this.beforeBodyRead?.(this.bodyReads);
        const pr = this.prs[0];
        const identity = pr === undefined ? undefined : (this.liveIdentity?.(pr) ?? pr);
        return Promise.resolve(
          this.failBodyRead || identity === undefined
            ? { ok: false, reason: "invalid-response" }
            : { ok: true, value: { identity, body: this.prBody, updatedAt: this.prBodyUpdatedAt } },
        );
      },
      updatePullRequestBody: (request): Promise<GitPrExecResult> => {
        this.bodyUpdates.push(request.body);
        this.prBody = request.body;
        return Promise.resolve({ schemaVersion: "1", outcome: "succeeded", durationMs: 1 });
      },
    };
  }
  private makeMutationDeps(): DraftDeliveryServiceOptions["mutationDeps"] {
    return {
      redactor: (value): unknown => value,
      evidenceStore: {
        put: (id, body): string => {
          this.evidence.set(id, body);
          return id;
        },
        get: (id): string | undefined => this.evidence.get(id),
        list: (): readonly string[] => [...this.evidence.keys()],
        delete: (id): void => {
          this.evidence.delete(id);
        },
      },
    };
  }
  private makeOptions(): DraftDeliveryServiceOptions {
    const activityLog = {
      write: (event: ServerLogEvent): void => {
        this.events.push(event);
      },
    };
    const shared = {
      activityLog,
      now: (): number => this.now,
      branchProtectionReader: (): Promise<{ outcome: "unprotected" }> =>
        Promise.resolve({ outcome: "unprotected" }),
    };
    return {
      context: () => this.context,
      snapshots: this.snapshots,
      execution: {
        ...shared,
        approvalStore: createInMemoryGitDeliveryApprovalStore(),
        processEnv: gitTestProcessEnv(),
      },
      mutationDeps: this.makeMutationDeps(),
      onChanged: (record): void => {
        this.changes.push(record);
      },
      resolveBranchTarget: (context): Promise<DraftBranchTargetResolution> => {
        this.branchTargetCalls += 1;
        this.recordTarget(context, this.branchTarget);
        return Promise.resolve(this.branchTarget);
      },
      resolveTarget: async (context): ReturnType<DraftDeliveryServiceOptions["resolveTarget"]> => {
        await this.asyncBeforeTarget?.();
        this.recordTarget(context, { ok: this.targetReason === undefined });
        return this.targetReason === undefined
          ? { ok: true, repository: REPOSITORY }
          : { ok: false, reason: this.targetReason };
      },
      inspectionAdapter: () => this.adapter,
      bodyAdapter: () => this.bodyAdapter,
      pullRequestSeams: () => ({ ...shared, prAdapterFactory: () => this.adapter }),
      publishSeams: (context) => ({
        ...shared,
        publishAdapterFactory: (workspace): GitRemotePublishAdapter =>
          this.publishAdapter(context, workspace),
      }),
    };
  }
  private publishAdapter(
    context: DraftDeliveryRunContext,
    workspace: DraftDeliveryRunContext["workspace"],
  ): GitRemotePublishAdapter {
    if (!this.verifiedTargets.has(context)) throw new DraftDeliveryFailure("authority-denied");
    return this.realPublish
      ? createNodeGitPublishAdapter({
          workspace,
          processEnv: gitTestProcessEnv(),
          now: () => this.now,
        })
      : { publish: (request): Promise<GitPublishExecResult> => this.publish(request) };
  }
  private recordTarget(context: DraftDeliveryRunContext, target: { readonly ok: boolean }): void {
    if (target.ok) this.verifiedTargets.add(context);
    else this.verifiedTargets.delete(context);
  }
  private publish(request: GitPublishExecRequest): Promise<GitPublishExecResult> {
    if (this.refuseMissingGitHubConnection) {
      return Promise.resolve({
        schemaVersion: "1",
        outcome: "failed",
        errorCode: "precondition-failed",
        rejectionReason: "github-connection-required",
        durationMs: 0,
      });
    }
    this.pushCount += 1;
    if (
      this.snapshots.get(this.changes.at(-1)?.binding.runId ?? "")?.draftDelivery?.phase !==
      "pushing"
    )
      throw new Error("effect without durable intent");
    const argv = [...buildPushArgv({ kind: "push", forcePush: false, ...request })];
    argv[1] = this.remote;
    this.git(argv);
    this.prs = this.prs.map((pr) => ({ ...pr, headSha: request.verifiedCommitSha }));
    return Promise.resolve({
      schemaVersion: "1",
      outcome: this.failAfterPush ? "failed" : "succeeded",
      ...(this.failAfterPush ? { errorCode: "timeout" as const } : {}),
      durationMs: 1,
    });
  }
  public successorOptions(): DraftDeliveryServiceOptions {
    const at = new Date(this.now).toISOString();
    this.snapshots.markNonterminalRecoveryRequired(at);
    this.snapshots.acknowledgeRecovery("run-1", at);
    // Linked successor creation settles this acknowledged predecessor atomically with its insert.
    const prior = this.snapshots.get("run-1");
    if (prior === undefined) throw new Error("missing predecessor");
    const omitted = new Set([
      "draftDelivery",
      "verifiedCommitResult",
      "terminalAt",
      "recoveryAcknowledgedAt",
      "failureCode",
    ]);
    const shared = Object.fromEntries(
      Object.entries(prior).filter(([key]) => !omitted.has(key)),
    ) as typeof prior;
    const authorityDigest = "b".repeat(64);
    this.snapshots.create({
      ...shared,
      runId: "run-2",
      predecessorRunId: "run-1",
      state: "running",
      revision: 0,
      authorityDigest,
    });
    return {
      ...this.options,
      context: () => ({
        ...this.context,
        runId: "run-2",
        envelopeDigest: authorityDigest,
        runtimeAuthorityDigest: authorityDigest,
      }),
    };
  }
  public close(): void {
    this.service.invalidate();
    this.db.close();
    rmSync(this.root, { recursive: true, force: true });
    rmSync(this.remote, { recursive: true, force: true });
  }
}
