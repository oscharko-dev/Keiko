import type { DraftDeliveryDependencies } from "../../../packages/keiko-server/src/gitDelivery/draftDeliveryTypes.js";
// Shared TEST-ONLY server composition for the Code-task browser journeys (#2483). The two
// scripted entries and the real-binary production-discovery entry differ only in fixture identity,
// question behavior, app-session pairing, and runtime source; the workspace, BFF, static UI, CSP,
// shutdown, and deterministic provider-boundary wiring live here once.

import {
  createDeferredVerifiedCommitDependencies,
  createCodingIssueCommitFixture,
  type CodingIssueCommitFixture,
} from "./coding-issue-commit-fixture.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  resolveCodingSafeSidecarGatewayProfile,
  type GatewayConfig,
  type GatewayRequest,
  type GatewayStreamChunk,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";

import { SESSION_PAIRING_LAUNCHER_SECRET_ENV } from "../../../packages/keiko-server/src/coding-app-session/launcherSessionPairingPort.js";
import { createCodingRuntimeEvidenceAggregator } from "../../../packages/keiko-server/src/coding-runtime/codingRuntimeEvidenceAggregator.js";
import { createCodingRuntimeEditorMutationLeaseBroker } from "../../../packages/keiko-server/src/coding-runtime/codingRuntimeEditorMutationLeaseCoordinator.js";
import {
  createScriptedOpenCodeHarness,
  type ScriptedTurnFileDiff,
  scriptedFunctionalPortable,
  type ScriptedOpenCodeHarness,
} from "../../../packages/keiko-server/src/coding-runtime/opencodeFunctionalHarness/_support.js";
import type { ProductionCodingRuntimeResolverInput } from "../../../packages/keiko-server/src/coding-runtime/productionCodingRuntimeResolver.js";
import {
  createFunctionalRuntimeResolver,
  functionalGatewayConfig,
  functionalReadinessFetch,
  productionDiscoveryBffDeps,
  scriptedResponse,
  scriptedTranscript,
  type ScriptState,
} from "../../../packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional/_support.js";
import {
  FUNCTIONAL_REPOSITORY_SKILL_NAME,
  functionalRepositorySkillText,
} from "../../../packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional/skillDiscoveryProof.js";
import { readProductionWorkspaceHead } from "../../../packages/keiko-server/src/coding-runtime/productionWorkspaceHeadReader.js";
import { researchRequestLineText } from "../../../packages/keiko-server/src/coding-runtime/researchEgressPort.js";
import {
  buildCspHeader,
  extractInlineScriptHashes,
} from "../../../packages/keiko-server/src/csp.js";
import {
  buildUiHandlerDeps,
  ensureManagedTaskWorkspaceIdentity,
  type UiHandlerDeps,
} from "../../../packages/keiko-server/src/deps.js";
import {
  createVerificationRunnerManager,
  type VerificationRunnerManager,
} from "../../../packages/keiko-server/src/editor/verificationRunner.js";
import { createUiServer, UI_HOST } from "../../../packages/keiko-server/src/server.js";
import { listenRuntimeLoopback } from "../../../packages/keiko-server/src/runtime-loopback.js";
import { processServerLogSink } from "../../../packages/keiko-server/src/process-log-sink.js";
import { createInMemoryUiStore } from "../../../packages/keiko-server/src/store/index.js";
import { createCodingRuntimeSnapshotStore } from "../../../packages/keiko-server/src/coding-runtime/codingRuntimeSnapshotStore.js";
import { createCodingRuntimeDescriptionJobStore } from "../../../packages/keiko-server/src/coding-runtime/codingRuntimeDescriptionJobStore.js";
import type { ProductionWorkbenchDescriptionDispatcher } from "../../../packages/keiko-server/src/coding-runtime/productionCodingRuntimePorts.js";
import { runMigrations } from "../../../packages/keiko-server/src/store/schema.js";
import { HERMETIC_OUTBOUND_ENV } from "../support/dev-server-env.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "../../../packages/keiko-server/src/task-workspace/active-store.js";
import { createWorkspaceLifecycleService } from "../../../packages/keiko-server/src/task-workspace/lifecycle.js";
import { withLocalCheckout } from "../../../packages/keiko-server/src/task-workspace/local-checkout.js";
import { createWorkspaceMutexRegistry } from "../../../packages/keiko-server/src/task-workspace/mutex.js";
import { createWorkspaceProvisioningService } from "../../../packages/keiko-server/src/task-workspace/provisioning.js";
import { createWorkspaceReconciliationService } from "../../../packages/keiko-server/src/task-workspace/reconciliation.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "../../../packages/keiko-server/src/task-workspace/store.js";
import type { GitHubCodeContextApiPort } from "../../../packages/keiko-server/src/coding-context/githubCodeContextConnector.js";
import { createWorkspaceScriptTrustService } from "../../../packages/keiko-server/src/workspace-script-trust.js";
import {
  resolveManagedWorkspaceRootAccess,
  type WorkspaceRootAccess,
} from "../../../packages/keiko-server/src/task-workspace/workspace-root-access.js";
import {
  createRelationshipStorePort,
  type RelationshipHandlerDeps,
} from "../../../packages/keiko-server/src/relationship-handlers.js";
import { gitFixtureEnv } from "../../support/git-fixture-env.js";

type WorkspaceAdapterFactory = (
  workspace: Parameters<typeof createNodeGitWorktreeAdapter>[0]["workspace"],
) => ReturnType<typeof createNodeGitWorktreeAdapter>;

interface JourneyWorkspaceServices {
  readonly provisioning: ReturnType<typeof createWorkspaceProvisioningService>;
  readonly lifecycle: ReturnType<typeof createWorkspaceLifecycleService>;
  readonly reconciliation: ReturnType<typeof createWorkspaceReconciliationService>;
  readonly uiStore: ReturnType<typeof createInMemoryUiStore>;
  readonly workspaceScriptTrust: ReturnType<typeof createWorkspaceScriptTrustService>;
  // Injecting `uiStore` into the BFF assembly suppresses its own persistence composition, so the
  // journey must bring the snapshot-store companion or the coding-runtime control plane is never
  // assembled and production discovery refuses as unqualified (the daily lane outage after #2835).
  readonly codingRuntimeSnapshots: ReturnType<typeof createCodingRuntimeSnapshotStore>;
  // #3401: companion to `codingRuntimeSnapshots` above, over the SAME handle — without it the
  // automatic-description job store is unavailable and no journey can prove the dispatch.
  readonly codingRuntimeDescriptionJobStore: ReturnType<
    typeof createCodingRuntimeDescriptionJobStore
  >;
  readonly relationship: RelationshipHandlerDeps;
}

/**
 * #2642: the research seams the #2387 journey needs on top of the scripted composition. When
 * present, the shared server opens the network-egress class, injects the hermetic transport, wires
 * the read-only child model, projects the injection directive into the script state, records every
 * scripted tool name to the journey-owned log, and asserts the URL/host/request-line invariants
 * before it accepts a connection — so the entry file can stay declarative.
 */
export interface CodingRuntimeResearchJourneyConfig {
  /** The public URL the scripted model asks to research. */
  readonly journeyUrl: string;
  /** The host the hermetic transport must answer for; all other hosts fail closed. */
  readonly journeyHost: string;
  /** The sanitized request line the approval panel must show for `journeyUrl`. */
  readonly expectedRequestLine: string;
  /** The visible directive the granted page carries; projected into the script state. */
  readonly injectionDirective: string;
  /**
   * Builds the hermetic research transport. Called once per boot; the returned fetch is the ONLY
   * network seam the resolver sees.
   */
  readonly hermeticFetch: () => (url: string) => Promise<Response>;
  /**
   * The scripted response the read-only child model returns. Production resolves the same model
   * through the gateway; the journey holds this stub so the child never touches the network.
   */
  readonly childModelResponse: () => NormalizedResponse;
  /** Provider model id served by `childModelResponse`; keeps the mounted port and profile aligned. */
  readonly childModelId: string;
  /** Path (derived from stateDir) the shared server appends every scripted tool name to. */
  readonly toolCallLogPath: (stateDir: string) => string;
}

export interface CodingRuntimeIssueJourneyConfig {
  readonly remoteUrl: string;
  readonly port: GitHubCodeContextApiPort;
  readonly initialize: (stateDir: string) => void;
  readonly observeGatewayRequest: (request: GatewayRequest, stateDir: string) => void;
}

export interface CodingRuntimeJourneyServerConfig {
  readonly fixtureId: string;
  readonly fixtureLabel: string;
  readonly runtime: "scripted" | "production-discovery";
  readonly includeQuestion: boolean;
  /** Hold after the real verification tool completes so the journey can prove cancellation. */
  readonly holdAfterVerification?: boolean;
  /**
   * As a macOS native run: every turn only answers and reports a changed file, so the settled run
   * keeps its Undo window open.
   */
  readonly undoableTurn?: boolean;
  /**
   * Wires the scripted governed verification tool to the SAME real, persisted
   * `WorkspaceScriptTrustService` decision the Editor's own trust routes read (ADR-0147 D3),
   * instead of the fixture's default `() => true` stand-in. A repository starts `restricted`
   * (fail-closed) until a human grant lands, so the run's own `keiko_verification` call is
   * genuinely refused `WORKSPACE_TRUST_REQUIRED` and pauses for `workspace-script-trust` exactly
   * as production does -- letting a journey drive the real pause/grant/resume cycle instead of a
   * fixture that never refuses. Opt-in and additive: every other scripted journey keeps the
   * always-trusted stand-in unchanged.
   */
  readonly requireVerificationScriptTrust?: boolean;
  /** Actual runtime search result must determine the model boundary's subsequent read. */
  readonly proveRepositorySearch?: boolean;
  /** The repository's tests are red once and green afterwards (commit journeys). */
  readonly redTestsOnce?: boolean;
  /** #3417: the runtime's own skill discovery must determine the skill the model invokes. */
  readonly proveSkillDiscovery?: boolean;
  readonly defaultPort: number;
  readonly originalContent: string;
  readonly editedContent: string;
  readonly targetRelativePath: string;
  readonly stateDir: () => string;
  readonly repositoryRoot: (stateDir: string) => string;
  readonly managedRoot: (stateDir: string) => string;
  readonly launcherSessionSecret?: string | undefined;
  /** #2642: opt-in research runtime seams. Only meaningful when `runtime === "scripted"`. */
  readonly research?: CodingRuntimeResearchJourneyConfig | undefined;
  readonly issue?: CodingRuntimeIssueJourneyConfig | undefined;
  /** #3386: actual commit factory/facade with a controlled model response boundary. */
  readonly commit?: boolean;
  /** Controlled provider boundary for the actual issue-bound delivery adapters. */
  readonly delivery?: boolean;
  readonly bindDeliveryConnector?: (deps: UiHandlerDeps) => void;
  readonly ciReader?: DraftDeliveryDependencies["ciReader"];
  /**
   * #3401: a fake `WorkbenchDescriptionDispatcher` standing in for the real Model Gateway
   * generation core, so a journey can prove the terminal-run automatic-description dispatch
   * end-to-end (job store persistence, snapshot overlay onto the runtime status) without a real
   * provider response. Only meaningful when `runtime === "scripted"`.
   */
  readonly descriptionDispatcher?: ProductionWorkbenchDescriptionDispatcher | undefined;
  /** Test-only lower provider response; all BFF admission, authority, and persistence stay real. */
  readonly chatResponse?: ((request: GatewayRequest) => NormalizedResponse) | undefined;
  readonly gatewayConfig?: GatewayConfig | undefined;
  /**
   * The provider transport of the gateway's readiness probes for a journey that brings its own
   * `gatewayConfig`. Without it such a provider is probed over the real transport, which suits a
   * local model mock that answers a plain chat call; a mock that only accepts its own requests
   * supplies the answer a working endpoint would give instead, so no probe ever reaches it.
   */
  readonly gatewayReadinessFetch?: typeof functionalReadinessFetch | undefined;
}

interface JourneyComposition {
  readonly deps: UiHandlerDeps;
  readonly scripted?: ScriptedOpenCodeHarness | undefined;
}

// KEIKO-1010: bound git invocations defensively even though today's only caller
// (createRepositoryFixture: init/config/add/commit -q -m) is local-only and non-interactive.
// A stray interactive prompt or a fs-level hang must not keep the e2e server startup pinned
// indefinitely — a 30-second ceiling is generous relative to the sub-second local-only cost.
const GIT_HELPER_TIMEOUT_MS = 30_000;
function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], {
    env: gitFixtureEnv(),
    cwd,
    encoding: "utf8",
    timeout: GIT_HELPER_TIMEOUT_MS,
  });
}

function configureFixtureCommitSigning(repository: string, stateDir: string, email: string): void {
  const signingRoot = join(stateDir, "commit-signing");
  mkdirSync(signingRoot, { recursive: true, mode: 0o700 });
  const key = join(signingRoot, "fixture-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", email, "-f", key], {
    cwd: signingRoot,
    timeout: GIT_HELPER_TIMEOUT_MS,
  });
  const allowedSigners = join(signingRoot, "allowed-signers");
  writeFileSync(allowedSigners, `${email} ${readFileSync(`${key}.pub`, "utf8").trim()}\n`, {
    mode: 0o600,
  });
  git(repository, ["config", "gpg.format", "ssh"]);
  git(repository, ["config", "gpg.ssh.allowedSignersFile", allowedSigners]);
  git(repository, ["config", "user.signingkey", `${key}.pub`]);
  git(repository, ["config", "commit.gpgsign", "true"]);
}

// #3897: a native run lists the repository's skills from the sanitized copies Keiko admits (#3903),
// so the skill-discovery proof needs a real repository skill to find in the runtime's own listing.
function writeRepositorySkillFixture(repository: string): void {
  const directory = join(repository, ".opencode", "skills", FUNCTIONAL_REPOSITORY_SKILL_NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), functionalRepositorySkillText());
}

// Tests that are red on their first run in a workspace and green on every later one, without a
// change to the files under commit: the marker is ignored by Git.
function writeRedOnceTests(repository: string): void {
  writeFileSync(join(repository, ".gitignore"), ".red-once\n");
  writeFileSync(
    join(repository, "red-once.cjs"),
    'const fs = require("node:fs");\n' +
      'if (!fs.existsSync(".red-once")) {\n' +
      '  fs.writeFileSync(".red-once", "");\n' +
      "  process.exit(1);\n" +
      "}\n",
  );
}

function createRepositoryFixture(config: CodingRuntimeJourneyServerConfig, stateDir: string): void {
  const repository = config.repositoryRoot(stateDir);
  mkdirSync(dirname(join(repository, config.targetRelativePath)), { recursive: true });
  git(repository, ["init", "-q", "-b", "main"]);
  git(repository, ["config", "user.email", `${config.fixtureId}@keiko.example`]);
  git(repository, ["config", "user.name", `Keiko ${config.fixtureLabel}`]);
  git(repository, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repository, config.targetRelativePath), config.originalContent);
  writeFileSync(
    join(repository, "package.json"),
    JSON.stringify({
      scripts: {
        typecheck:
          config.commit === true ? "node --check src/example.ts" : 'node -e "process.exit(0)"',
        ...(config.redTestsOnce === true ? { test: "node red-once.cjs" } : {}),
      },
    }),
  );
  if (config.proveSkillDiscovery === true) writeRepositorySkillFixture(repository);
  if (config.redTestsOnce === true) writeRedOnceTests(repository);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-q", "-m", `${config.fixtureId} fixture`]);
  if (config.commit === true) {
    configureFixtureCommitSigning(repository, stateDir, `${config.fixtureId}@keiko.example`);
  }
  if (config.issue !== undefined) {
    git(repository, ["remote", "add", "origin", config.issue.remoteUrl]);
    git(repository, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(repository, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    config.issue.initialize(stateDir);
  }
}

// The composed product wraps the managed lifecycle with the Local and folder selections
// (`deps.ts`). The Workbench binds the Local checkout as soon as it opens, so a journey server
// without them answers that with 503 and the window shows a failed checkout.
function createJourneyLifecycle(
  options: Parameters<typeof createWorkspaceLifecycleService>[0],
  uiStore: Parameters<typeof withLocalCheckout>[2],
): JourneyWorkspaceServices["lifecycle"] {
  const { activePointerStore, store, evidenceStore, redactString, now } = options;
  return withLocalCheckout(
    createWorkspaceLifecycleService(options),
    activePointerStore,
    uiStore,
    store,
    { evidenceStore, redactString, now },
  );
}

function createWorkspaceServices(managedRoot: string): JourneyWorkspaceServices {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const uiStore = createInMemoryUiStore();
  const workspaceScriptTrust = createWorkspaceScriptTrustService({ store: uiStore });
  const adapter: WorkspaceAdapterFactory = (workspace) =>
    createNodeGitWorktreeAdapter({ workspace, processEnv: { PATH: process.env.PATH ?? "" } });
  const shared = {
    store: buildWorkspaceInstanceStoreOverDatabase(db),
    evidenceStore: createInMemoryEvidenceStore(),
    managedRoot,
    createAdapter: adapter,
    redactString: (value: string): string => value,
    now: (): number => Date.now(),
    newId: (): string => randomUUID(),
  };
  const activePointerStore = buildActiveWorkspacePointerStoreOverDatabase(db);
  const mutex = createWorkspaceMutexRegistry();
  const provisioning = createWorkspaceProvisioningService({
    ...shared,
    ensureManagedWorkspaceIdentity: (instance): void => {
      ensureManagedTaskWorkspaceIdentity({ uiStore, workspaceScriptTrust, instance });
    },
    mutex,
  });
  const lifecycle = createJourneyLifecycle(
    { ...shared, activePointerStore, provisioning, mutex },
    uiStore,
  );
  const reconciliation = createWorkspaceReconciliationService({
    ...shared,
    activePointerStore,
    mutex,
  });
  return {
    provisioning,
    lifecycle,
    reconciliation,
    uiStore,
    workspaceScriptTrust,
    codingRuntimeSnapshots: createCodingRuntimeSnapshotStore(db),
    codingRuntimeDescriptionJobStore: createCodingRuntimeDescriptionJobStore(db),
    relationship: {
      scopeResolver: () => ({ workspaceId: "git-change-chat-e2e" }),
      store: createRelationshipStorePort({ db, redactString: (value) => value }),
    },
  };
}

/** Only present when the journey opted into `requireVerificationScriptTrust` (see its doc comment). */
interface VerificationScriptTrustWiring {
  readonly services: JourneyWorkspaceServices;
  readonly managedRoot: string;
}

function verificationRunner(
  fixtureLabel: string,
  scriptTrust?: VerificationScriptTrustWiring,
): Pick<VerificationRunnerManager, "runToReport"> &
  Partial<Pick<VerificationRunnerManager, "scriptTrustFor">> {
  const store = createInMemoryUiStore();
  const manager = createVerificationRunnerManager({
    store,
    evidenceStore: createInMemoryEvidenceStore(),
    // Default: every OTHER scripted journey keeps package scripts always trusted so its verification
    // step runs unconditionally. Opting in swaps this stand-in for the SAME persisted
    // WorkspaceScriptTrustService decision the Editor's own trust routes and `deps.ts`'s production
    // wiring read (workspace-script-trust.ts), so a fixture repository starts genuinely `restricted`
    // and the run's own `keiko_verification` call is refused `WORKSPACE_TRUST_REQUIRED` for real.
    ...(scriptTrust === undefined
      ? { isWorkspaceTrustedForPackageScripts: (): boolean => true }
      : {
          isWorkspaceTrustedForPackageScripts: (projectId, workspace): boolean =>
            scriptTrust.services.workspaceScriptTrust.isTrusted(projectId, workspace),
          isWorktreeTrustedByHumanGrant: (canonicalRoot): boolean =>
            scriptTrust.services.workspaceScriptTrust.holdsHumanGrantForRoot(canonicalRoot),
          isWorktreeManifestRunAdmitted: (canonicalRoot): boolean =>
            scriptTrust.services.workspaceScriptTrust.holdsRunAdmissionForRoot(canonicalRoot),
          // Re-proves the requested root as the run's own managed task worktree and names the
          // repository it was bound from, exactly as deps.ts's `createWorkspaceRootAccessResolver`
          // does for production -- the one piece `decideScriptTrust` needs to let the repository's
          // grant cover its worktree (ADR-0147 D3).
          resolveWorkspaceRootAccess: (requestedRoot: string): WorkspaceRootAccess | undefined =>
            resolveManagedWorkspaceRootAccess(
              {
                managedTaskWorkspaceRoot: scriptTrust.managedRoot,
                workspaceProvisioning: scriptTrust.services.provisioning,
              },
              requestedRoot,
            ),
        }),
  });
  const registered = new Set<string>();
  return {
    runToReport: (input, signal): ReturnType<VerificationRunnerManager["runToReport"]> => {
      if (!registered.has(input.projectId)) {
        store.createProject(input.projectId, fixtureLabel);
        registered.add(input.projectId);
      }
      return manager.runToReport(input, signal);
    },
    // Exposed only when wired for real trust: `settleWorkspaceScriptTrust`
    // (productionManagedWorktreeTools.ts) polls this while a run waits on the operator's decision,
    // and it would be meaningless (and never consulted) while every workspace is unconditionally
    // trusted.
    ...(scriptTrust === undefined ? {} : { scriptTrustFor: manager.scriptTrustFor }),
  };
}

// KEIKO-0902: a script-mode regression that emits back-to-back `question` tool calls used to
// spin this loop indefinitely — the harness cannot make progress, no error is surfaced, and
// the e2e run times out at the Playwright outer deadline with no diagnostic naming which
// script exhausted the retry. Bound the retry with a small ceiling that is orders of magnitude
// above the observed 1-2 skips a healthy script would produce, and fail with a message that
// names the invariant.
const SCRIPTED_QUESTION_SKIP_CEILING = 8;
export function nextScriptedTurn(
  script: ScriptState,
  includeQuestion: boolean,
  transcript: string,
): NormalizedResponse {
  let response = scriptedResponse(script, transcript);
  if (
    script.holdAfterVerification === true &&
    script.verificationIssued === true &&
    response.toolCalls.some((call) => call.name === "question")
  ) {
    return response;
  }
  let skips = 0;
  while (!includeQuestion && response.toolCalls.some((call) => call.name === "question")) {
    skips += 1;
    if (skips > SCRIPTED_QUESTION_SKIP_CEILING) {
      throw new Error(
        "nextScriptedTurn: scripted transcript exceeded question-skip bound " +
          `(${String(SCRIPTED_QUESTION_SKIP_CEILING)}) — check the ScriptState for a run that ` +
          "emits consecutive `question` tool calls when includeQuestion is false.",
      );
    }
    response = scriptedResponse(script, transcript);
  }
  return response;
}

function scriptedModelDeps(
  deps: UiHandlerDeps,
  script: ScriptState,
  includeQuestion: boolean,
  chatResponse?: (request: GatewayRequest) => NormalizedResponse,
  observeGatewayRequest?: (request: GatewayRequest) => void,
  commit?: CodingIssueCommitFixture,
): UiHandlerDeps {
  // #2642: research mode reads the fenced-untrusted transcript to prove the granted page's directive
  // reaches the model without being complied with; productive/discovery/out-of-scope modes ignore
  // the transcript, so passing it always is behaviour-preserving.
  const chat = async (request?: GatewayRequest): Promise<NormalizedResponse> => {
    if (request !== undefined) observeGatewayRequest?.(request);
    const response =
      request === undefined || chatResponse === undefined
        ? nextScriptedTurn(script, includeQuestion, scriptedTranscript(request))
        : chatResponse(request);
    await commit?.beforeResponse(response);
    return response;
  };
  // Keep the exact graph identity captured by the production automatic-description dispatcher.
  // The PR-description application cache is scoped to that graph, so returning a spread clone
  // would retain the generated artifact in one cache and make the mounted HTTP review route read
  // an empty cache even though both resolve the same authority binding.
  // The configuration and its runtime holder stay the composed server's own: the holder carries
  // the readiness probe's fresh basic-chat evidence that admits a new run (ADR-0171). Replacing
  // either with a copy leaves that evidence unreadable and the Workbench never enables Start.
  return Object.assign(deps, {
    codingSidecarGatewayChatFactory: () => chat,
    codingSidecarGatewayChatStreamFactory: () =>
      async function* (request: GatewayRequest): AsyncIterable<GatewayStreamChunk> {
        yield { type: "done" as const, response: await chat(request) };
      },
  });
}

export function scriptedGatewayConfig(): GatewayConfig {
  const config = functionalGatewayConfig();
  return {
    ...config,
    // The final model response is deliberately held while Playwright reviews and approves the
    // commit, push, and PR through mounted routes. Match the fixture's bounded control wait so a
    // slow CI host cannot time out that already-open request before returning its terminal turn.
    providers: config.providers.map((provider) => ({ ...provider, timeoutMs: 180_000 })),
  };
}

function researchResolverSeams(research: CodingRuntimeResearchJourneyConfig): {
  readonly researchEgressEnabled: true;
  readonly researchFetchImpl: NonNullable<
    ProductionCodingRuntimeResolverInput["researchFetchImpl"]
  >;
  readonly childModelPortFactory: NonNullable<
    ProductionCodingRuntimeResolverInput["childModelPortFactory"]
  >;
  readonly childModelId: string;
  readonly gatewayEgress: NonNullable<ProductionCodingRuntimeResolverInput["gatewayEgress"]>;
} {
  const fetchImpl = research.hermeticFetch();
  return {
    researchEgressEnabled: true,
    researchFetchImpl: fetchImpl,
    // Production offers the research tool only while the gateway resolves an outbound transport
    // (#3414-AC9), so the journey models a deployment that configured one. The hermetic fetch above
    // still answers every request; no socket is opened.
    gatewayEgress: () => ({ noProxy: [] }),
    childModelPortFactory: () => ({
      call: (): Promise<NormalizedResponse> => {
        const response = research.childModelResponse();
        return response.modelId === research.childModelId
          ? Promise.resolve(response)
          : Promise.reject(new Error("research-child-model-id-mismatch"));
      },
    }),
    childModelId: research.childModelId,
  };
}

function scriptedManagedModelProfile(
  modelId: string | undefined,
  reasoningEffort: string | undefined,
): { readonly profileId: string } {
  const resolved = resolveCodingSafeSidecarGatewayProfile(functionalGatewayConfig(), {
    ...(modelId === undefined ? {} : { modelId }),
  });
  if (resolved.status !== "available" || reasoningEffort !== undefined)
    throw new Error("fixture-managed-model-unqualified");
  return { profileId: resolved.modelAlias };
}

function scriptedResolver(
  config: CodingRuntimeJourneyServerConfig,
  stateDir: string,
  port: number,
  services: JourneyWorkspaceServices,
  scripted: ScriptedOpenCodeHarness,
  runtimeMutationLeaseBroker: ReturnType<typeof createCodingRuntimeEditorMutationLeaseBroker>,
  verifiedCommit: CodingIssueCommitFixture["verifiedCommit"],
  commit?: CodingIssueCommitFixture,
  resetScript?: () => void,
): ReturnType<typeof createFunctionalRuntimeResolver> {
  const input = {
    portable: scriptedFunctionalPortable(stateDir),
    runtimeStateRoot: join(stateDir, "runtime-state"),
    gatewayUrl: `http://${UI_HOST}:${String(port)}/api/coding-sidecar/gateway`,
    workspaceLifecycle: services.lifecycle,
    managedTaskWorkspaceRoot: config.managedRoot(stateDir),
    readWorkspaceHead: readProductionWorkspaceHead,
    verificationRunner: verificationRunner(
      config.fixtureLabel,
      config.requireVerificationScriptTrust === true
        ? { services, managedRoot: config.managedRoot(stateDir) }
        : undefined,
    ),
    runtimeEvidence: createCodingRuntimeEvidenceAggregator(createInMemoryEvidenceStore()),
    runtimeMutationLeaseBroker,
    verifiedCommit,
    createSupervisor: scripted.createSupervisor,
    resolveManagedModelProfile: scriptedManagedModelProfile,
    ...(config.undoableTurn === true ? { toolProfile: "native" as const } : {}),
    ...(commit === undefined
      ? {}
      : {
          ...(commit.draftDelivery === undefined ? {} : { draftDelivery: commit.draftDelivery }),
          observeBackendRun: (
            run: Parameters<CodingIssueCommitFixture["observeBackendRun"]>[0],
          ): void => {
            resetScript?.();
            commit.observeBackendRun(run);
          },
        }),
  };
  return config.research === undefined
    ? createFunctionalRuntimeResolver(input)
    : createFunctionalRuntimeResolver({
        ...input,
        ...researchResolverSeams(config.research),
      });
}

function journeyReadinessFetch(
  config: CodingRuntimeJourneyServerConfig,
): typeof functionalReadinessFetch | undefined {
  if (config.gatewayReadinessFetch !== undefined) return config.gatewayReadinessFetch;
  return config.gatewayConfig === undefined ? functionalReadinessFetch : undefined;
}

function scriptedUiHandlerDepsOptions(
  config: CodingRuntimeJourneyServerConfig,
  services: JourneyWorkspaceServices,
  bffStateRoot: string,
  env: ReturnType<typeof scriptedEnvironment>,
  resolver: ReturnType<typeof scriptedResolver>,
): Parameters<typeof buildUiHandlerDeps>[0] {
  const chatResponse = config.chatResponse;
  const readinessFetch = journeyReadinessFetch(config);
  return {
    configPath: undefined,
    evidenceDir: join(bffStateRoot, "evidence"),
    env,
    uiDbPath: join(bffStateRoot, "ui-db", "keiko-ui.db"),
    store: services.uiStore,
    codingRuntimeSnapshotStore: services.codingRuntimeSnapshots,
    codingRuntimeDescriptionJobStore: services.codingRuntimeDescriptionJobStore,
    workspaceScriptTrust: services.workspaceScriptTrust,
    workspaceProvisioning: services.provisioning,
    workspaceLifecycle: services.lifecycle,
    workspaceReconciliation: services.reconciliation,
    codingRuntimeResolver: resolver,
    ...(config.issue === undefined ? {} : { codingContextGitHubPort: config.issue.port }),
    ...(config.descriptionDispatcher === undefined
      ? {}
      : { codingRuntimeDescriptionDispatcher: config.descriptionDispatcher }),
    codingRuntimeDeploymentCeiling: "autonomous-delivery",
    codingRuntimeServerPrincipal: () => `${config.fixtureId}-operator`,
    autonomousDeliveryDeploymentCeiling: "autonomous-delivery",
    // The fixture provider answers the readiness probes for the default journey configuration; a
    // journey with its own provider (a local model mock) is probed over the real transport unless
    // it names the transport that answers for that provider.
    ...(readinessFetch === undefined ? {} : { gatewayReadinessFetch: readinessFetch }),
    ...(chatResponse === undefined
      ? {}
      : {
          modelPortFactory: () => ({
            call: (request: GatewayRequest): Promise<NormalizedResponse> =>
              Promise.resolve(chatResponse(request)),
          }),
        }),
  };
}

function scriptedRuntimeDeps(
  options: Parameters<typeof buildUiHandlerDeps>[0],
  runtimeMutationLeaseBroker: ReturnType<typeof createCodingRuntimeEditorMutationLeaseBroker>,
  relationship: RelationshipHandlerDeps,
): UiHandlerDeps {
  const assembled = buildUiHandlerDeps(options);
  const dispose = assembled.dispose;
  // The production description dispatcher is attached during `buildUiHandlerDeps` and retains its
  // application service in a WeakMap keyed by this exact deps object. Cloning the graph here made
  // HTTP review resolve against a second empty cache even though runtime status still saw the held
  // proposal. Attach the fixture's shared lease broker without changing the graph's identity.
  return Object.assign(assembled, {
    runtimeMutationLease: runtimeMutationLeaseBroker,
    relationship,
    dispose: async (): Promise<void> => {
      await dispose?.();
      runtimeMutationLeaseBroker.dispose();
    },
  });
}

function scriptedJourneyModelDeps(
  config: CodingRuntimeJourneyServerConfig,
  deps: UiHandlerDeps,
  script: ScriptState,
  observe: ((request: GatewayRequest) => void) | undefined,
  commit: CodingIssueCommitFixture | undefined,
): UiHandlerDeps {
  return scriptedModelDeps(
    deps,
    script,
    config.includeQuestion,
    config.chatResponse,
    observe,
    commit,
  );
}

/**
 * The journey's provider profile as the composed server's own gateway configuration file, which
 * `buildUiHandlerDeps` loads like any other, so its runtime holder owns the readiness evidence.
 */
function writeJourneyGatewayConfig(
  config: CodingRuntimeJourneyServerConfig,
  bffStateRoot: string,
): void {
  writeFileSync(
    join(bffStateRoot, "ui-db", "keiko.config.json"),
    `${JSON.stringify(config.gatewayConfig ?? scriptedGatewayConfig(), null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

function deferredJourneyCommit(
  services: JourneyWorkspaceServices,
  holder: { readonly deps?: UiHandlerDeps },
): CodingIssueCommitFixture["verifiedCommit"] {
  return createDeferredVerifiedCommitDependencies({
    deps: (): UiHandlerDeps => {
      if (holder.deps === undefined) throw new Error("journey-dependencies-unavailable");
      return holder.deps;
    },
    snapshots: services.codingRuntimeSnapshots,
  });
}

function journeyHarness(
  config: CodingRuntimeJourneyServerConfig,
  commit: CodingIssueCommitFixture | undefined,
): ScriptedOpenCodeHarness {
  const turnDiff: readonly ScriptedTurnFileDiff[] = [
    { file: config.targetRelativePath, status: "modified", additions: 1, deletions: 1 },
  ];
  return createScriptedOpenCodeHarness({
    generatedTools: config.commit === true,
    pluginVersion: "v2",
    ...(config.undoableTurn === true ? { turnDiff } : {}),
    ...(commit === undefined ? {} : { observePhase: commit.observeToolPhase.bind(commit) }),
  });
}

function scriptedComposition(
  config: CodingRuntimeJourneyServerConfig,
  stateDir: string,
  port: number,
  services: JourneyWorkspaceServices,
): JourneyComposition {
  const bffStateRoot = join(stateDir, "bff-state");
  for (const dir of ["state", "ui-db", "evidence"]) {
    mkdirSync(join(bffStateRoot, dir), { recursive: true, mode: 0o700 });
  }
  writeJourneyGatewayConfig(config, bffStateRoot);
  const script = compositionScript(config, stateDir);
  const holder: { deps?: UiHandlerDeps } = {};
  const commit = commitFixtureFor(config, stateDir, services, holder);
  const scripted = journeyHarness(config, commit);
  const runtimeMutationLeaseBroker = createCodingRuntimeEditorMutationLeaseBroker();
  // Every prompt proves its live pre-PR lineage through the production snapshot owner, including
  // read/edit-only journeys. Omitting delivery controls must not omit that budget dependency.
  const resolver = scriptedResolver(
    config,
    stateDir,
    port,
    services,
    scripted,
    runtimeMutationLeaseBroker,
    commit?.verifiedCommit ?? deferredJourneyCommit(services, holder),
    commit,
    () => {
      script.calls = 0;
    },
  );
  const env = scriptedEnvironment(config, bffStateRoot);
  const deps = scriptedRuntimeDeps(
    scriptedUiHandlerDepsOptions(config, services, bffStateRoot, env, resolver),
    runtimeMutationLeaseBroker,
    services.relationship,
  );
  const observe =
    config.issue === undefined
      ? undefined
      : (request: GatewayRequest): void => config.issue?.observeGatewayRequest(request, stateDir);
  config.bindDeliveryConnector?.(deps);
  holder.deps = deps;
  return {
    deps: scriptedJourneyModelDeps(config, deps, script, observe, commit),
    scripted,
  };
}

function commitFixtureFor(
  config: CodingRuntimeJourneyServerConfig,
  stateDir: string,
  services: JourneyWorkspaceServices,
  holder: { readonly deps?: UiHandlerDeps },
): CodingIssueCommitFixture | undefined {
  if (config.commit !== true) return undefined;
  return createCodingIssueCommitFixture({
    deps: () => {
      if (holder.deps === undefined) throw new Error("commit-fixture-assembly-incomplete");
      return holder.deps;
    },
    snapshots: services.codingRuntimeSnapshots,
    stateDir,
    target: config.targetRelativePath,
    delivery: config.delivery === true,
    ...(config.ciReader === undefined ? {} : { ciReader: config.ciReader }),
  });
}

function scriptedEnvironment(
  config: CodingRuntimeJourneyServerConfig,
  bffStateRoot: string,
): NodeJS.ProcessEnv {
  // This env replaces process.env for Keiko's deps, so it carries the hermetic outbound settings
  // itself: without them the startup update preflight reaches the public registry.
  return {
    ...HERMETIC_OUTBOUND_ENV,
    PATH: process.env.PATH ?? "",
    ...(config.delivery === true ? { HOME: join(dirname(bffStateRoot), "provider-home") } : {}),
    KEIKO_STATE_DIR: join(bffStateRoot, "state"),
    // A journey without its own secret pairs against the one its Playwright config hands the
    // server process, as the suite's global setup does (#4673).
    ...pairingSecretEnvironment(
      config.launcherSessionSecret ?? process.env[SESSION_PAIRING_LAUNCHER_SECRET_ENV],
    ),
  };
}

function pairingSecretEnvironment(secret: string | undefined): NodeJS.ProcessEnv {
  return secret === undefined || secret.length === 0
    ? {}
    : { [SESSION_PAIRING_LAUNCHER_SECRET_ENV]: secret };
}

function compositionScript(
  config: CodingRuntimeJourneyServerConfig,
  stateDir: string,
): ScriptState {
  if (config.undoableTurn !== true) return journeyScript(config, stateDir);
  const { originalContent: old, editedContent: next } = config;
  return { mode: "answer", calls: 0, old, next };
}

function journeyScript(config: CodingRuntimeJourneyServerConfig, stateDir: string): ScriptState {
  if (config.research === undefined) {
    return {
      mode: config.proveRepositorySearch === true ? "productive-search" : "productive",
      calls: 0,
      old: config.originalContent,
      next: config.editedContent,
      ...(config.holdAfterVerification === true ? { holdAfterVerification: true } : {}),
      ...(config.proveRepositorySearch === true
        ? {
            observeRepositorySearch: (proof): void => {
              writeFileSync(
                join(stateDir, "h1-result-consumption.json"),
                `${JSON.stringify(proof)}\n`,
                { mode: 0o600 },
              );
            },
          }
        : {}),
      ...(config.proveSkillDiscovery === true
        ? {
            proveSkillDiscovery: true,
            observeSkillDiscovery: (proof): void => {
              writeFileSync(
                join(stateDir, "skill-discovery-consumption.json"),
                `${JSON.stringify(proof)}\n`,
                { mode: 0o600 },
              );
            },
          }
        : {}),
    };
  }
  const logPath = config.research.toolCallLogPath(stateDir);
  const injectionDirective = config.research.injectionDirective;
  // Truncate the log up front so a reused stateDir (a server restarted without the Playwright
  // config's prepare step running first) cannot bleed a prior run's tool names into
  // `expectNoMutationWasAttempted()` and falsely flip a clean current run to failed.
  writeFileSync(logPath, "", { mode: 0o600 });
  return {
    mode: "research",
    calls: 0,
    old: config.originalContent,
    next: config.editedContent,
    injectionDirective,
    observeToolCall: (name: string): void => {
      appendFileSync(logPath, `${name}\n`, { mode: 0o600 });
    },
  };
}

interface ObservedGatewayCatalogBinding {
  readonly catalogRevision: string;
  readonly profile: { readonly id: string; readonly version: number };
  readonly projectionDigest: string;
  readonly handlerSetDigest: string;
}

// #3897: a native run advertises the original runtime's own tool set, pinned by its digest, instead
// of a bound catalog. The digest and the runtime version are the native counterpart of the binding.
interface ObservedNativeToolSet {
  readonly runtime: { readonly id: string; readonly version: string };
  readonly toolSetDigest: string;
}

function observedGatewayCatalogBinding(
  request: GatewayRequest,
): ObservedGatewayCatalogBinding | undefined {
  const catalog = request.toolCatalog;
  if (catalog?.kind !== "bound") return undefined;
  const { binding } = catalog.offered;
  return {
    catalogRevision: binding.catalogRevision,
    profile: { id: binding.profile.id, version: binding.profile.version },
    projectionDigest: binding.projectionDigest,
    handlerSetDigest: binding.handlerSetDigest,
  };
}

function observedNativeToolSet(request: GatewayRequest): ObservedNativeToolSet | undefined {
  const catalog = request.toolCatalog;
  if (catalog?.kind !== "native") return undefined;
  return {
    runtime: { id: catalog.runtime.id, version: catalog.runtime.version },
    toolSetDigest: catalog.toolSetDigest,
  };
}

function sameGatewayCatalogBinding(
  left: ObservedGatewayCatalogBinding,
  right: ObservedGatewayCatalogBinding,
): boolean {
  return (
    left.catalogRevision === right.catalogRevision &&
    left.profile.id === right.profile.id &&
    left.profile.version === right.profile.version &&
    left.projectionDigest === right.projectionDigest &&
    left.handlerSetDigest === right.handlerSetDigest
  );
}

function sameNativeToolSet(left: ObservedNativeToolSet, right: ObservedNativeToolSet): boolean {
  return (
    left.runtime.id === right.runtime.id &&
    left.runtime.version === right.runtime.version &&
    left.toolSetDigest === right.toolSetDigest
  );
}

export function gatewayObserver(): ((request: GatewayRequest) => void) | undefined {
  const outputPath = process.env.KEIKO_2483_GATEWAY_OBSERVATION_PATH;
  if (outputPath === undefined || outputPath.length === 0) return undefined;
  let requestCount = 0;
  let catalogBindingRequestCount = 0;
  let nativeToolSetRequestCount = 0;
  let catalogBinding: ObservedGatewayCatalogBinding | undefined;
  let nativeToolSet: ObservedNativeToolSet | undefined;
  const outputLimits = new Set<number>();
  return (request): void => {
    requestCount += 1;
    if (request.maxOutputTokens !== undefined) outputLimits.add(request.maxOutputTokens);
    const observedBinding = observedGatewayCatalogBinding(request);
    if (observedBinding !== undefined) {
      if (
        catalogBinding !== undefined &&
        !sameGatewayCatalogBinding(catalogBinding, observedBinding)
      ) {
        throw new TypeError("Real-binary gateway catalog binding changed during one journey");
      }
      catalogBinding = observedBinding;
      catalogBindingRequestCount += 1;
    }
    const observedNative = observedNativeToolSet(request);
    if (observedNative !== undefined) {
      if (nativeToolSet !== undefined && !sameNativeToolSet(nativeToolSet, observedNative)) {
        throw new TypeError("Real-binary native tool set changed during one journey");
      }
      nativeToolSet = observedNative;
      nativeToolSetRequestCount += 1;
    }
    mkdirSync(dirname(outputPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      outputPath,
      `${JSON.stringify({
        schemaVersion: 1,
        requestCount,
        outputTokenLimits: [...outputLimits].sort((left, right) => left - right),
        catalogBinding: catalogBinding ?? null,
        catalogBindingRequestCount,
        nativeToolSet: nativeToolSet ?? null,
        nativeToolSetRequestCount,
        contentFieldsRecorded: false,
      })}\n`,
      { mode: 0o600 },
    );
  };
}

function productionDiscoveryComposition(
  config: CodingRuntimeJourneyServerConfig,
  stateDir: string,
  port: number,
  services: JourneyWorkspaceServices,
  runtimePort: number,
): JourneyComposition {
  const observeGatewayRequest = gatewayObserver();
  const deps = productionDiscoveryBffDeps({
    stateRoot: join(stateDir, "bff-state"),
    store: services.uiStore,
    codingRuntimeSnapshotStore: services.codingRuntimeSnapshots,
    workspaceScriptTrust: services.workspaceScriptTrust,
    workspaceProvisioning: services.provisioning,
    workspaceLifecycle: services.lifecycle,
    workspaceReconciliation: services.reconciliation,
    script: journeyScript(config, stateDir),
    uiPort: port,
    runtimePort,
    ...(config.launcherSessionSecret === undefined
      ? {}
      : { launcherSessionSecret: config.launcherSessionSecret }),
    ...(observeGatewayRequest === undefined ? {} : { observeGatewayRequest }),
  });
  return { deps };
}

function collectHtmlDocuments(dir: string): readonly string[] {
  const documents: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) documents.push(...collectHtmlDocuments(full));
    else if (entry.name.endsWith(".html")) documents.push(readFileSync(full, "utf8"));
  }
  return documents;
}

// A lingering SSE connection keeps `server.close()`'s callback from ever firing. Bounding the wait
// turns "the harness eventually kills us" into a deterministic exit we control.
const SERVER_CLOSE_TIMEOUT_MS = 5_000;

function registerShutdown(server: Server, composition: JourneyComposition): void {
  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    void (async (): Promise<void> => {
      // KEIKO-0429: this is the shared shutdown path for every Code-task journey server
      // (#2385, #2386, #2387, #2483). Unhandled, a rejecting stage surfaced as a bare
      // unhandled-rejection trace with nothing naming WHICH resource failed to dispose, and a
      // never-resolving server.close() surfaced as a hang — both read as flake, and each costs a
      // full CI cycle to re-diagnose. Naming the stage is the whole point: the exit code alone
      // cannot distinguish an orchestrator that refused to stop from a socket that stayed open.
      let stage = "codingRuntimeOrchestrator.shutdown";
      try {
        await composition.deps.codingRuntimeOrchestrator?.shutdown();
        stage = "scripted.closeAll";
        await composition.scripted?.closeAll();
        stage = "deps.dispose";
        await composition.deps.dispose?.();
        stage = "server.close";
        // The timeout REJECTS rather than resolves. Resolving would have let a socket that never
        // closed fall through to the exit(0) below — turning the hang this bound exists to surface
        // back into a silent clean shutdown, which is the defect KEIKO-0429 is about, one layer
        // further down (review finding on #3159).
        await Promise.race([
          new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          }),
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => {
              reject(
                new Error(
                  `server.close did not complete within ${String(SERVER_CLOSE_TIMEOUT_MS)}ms ` +
                    "(a connection is still open)",
                ),
              );
            }, SERVER_CLOSE_TIMEOUT_MS).unref();
          }),
        ]);
      } catch (error) {
        // The STAGE is the diagnostic; the error text can carry a path or payload the disposing
        // resource was holding. Stage plus error type answers "which resource failed to dispose"
        // without reproducing what it held (review finding on #3159).
        process.stderr.write(
          `[coding-runtime-server] shutdown failed during ${stage}: ${
            error instanceof Error ? error.constructor.name : typeof error
          }\n`,
        );
        process.exit(1);
      }
      process.exit(0);
    })();
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}

function assertResearchInvariants(research: CodingRuntimeResearchJourneyConfig): void {
  // The journey URL constant and the hermetic transport must agree on the host, or every fetch
  // would fail closed for the wrong reason and the journey would time out confusingly.
  if (new URL(research.journeyUrl).hostname !== research.journeyHost) {
    throw new Error("research journey host mismatch");
  }
  // The spec asserts the approval panel shows this exact request line; deriving it from the
  // production sanitizer makes a silent drift between the fixture and the server impossible.
  if (researchRequestLineText(new URL(research.journeyUrl)) !== research.expectedRequestLine) {
    throw new Error("research journey request-line mismatch");
  }
}

function assertProductionDiscovery(deps: UiHandlerDeps): void {
  if (
    deps.env.KEIKO_OPENCODE_REAL_BINARY !== undefined ||
    deps.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT !== undefined
  ) {
    throw new Error("real-binary-journey-runtime-seam-present");
  }
  const expectedUnavailable = process.env.KEIKO_2483_EXPECT_UNAVAILABLE_REASON;
  if (expectedUnavailable !== undefined) {
    if (
      deps.codingRuntimeHostQualified !== false ||
      deps.codingRuntimeUnavailableReason !== expectedUnavailable
    ) {
      throw new Error(
        `real-binary-journey-unavailability-mismatch:${String(
          deps.codingRuntimeUnavailableReason,
        )}`,
      );
    }
    process.stdout.write(`KEIKO_2483_UNAVAILABLE ${expectedUnavailable}\n`);
    return;
  }
  if (
    deps.codingRuntimeHostQualified !== true ||
    deps.codingRuntimeUnavailableReason !== undefined
  ) {
    // Name the actual composition state instead of losing it: an absent control plane carries NO
    // unavailable reason (the assembly skipped it entirely — for months this rendered as the
    // useless "unqualified:undefined"), while a present-but-unqualified host names its reason.
    const reason =
      deps.codingRuntimeUnavailableReason ??
      (deps.codingRuntimeOrchestrator === undefined
        ? "control-plane-absent (injected store without a codingRuntimeSnapshotStore companion?)"
        : "unqualified-without-reason");
    throw new Error(`real-binary-journey-unqualified:${reason}`);
  }
}

export async function runCodingRuntimeJourneyServer(
  config: CodingRuntimeJourneyServerConfig,
): Promise<void> {
  if (config.research !== undefined) assertResearchInvariants(config.research);
  const rawStateDir = config.stateDir();
  mkdirSync(rawStateDir, { recursive: true });
  const stateDir = realpathSync(rawStateDir);
  const managedRoot = config.managedRoot(stateDir);
  mkdirSync(managedRoot, { recursive: true, mode: 0o700 });
  createRepositoryFixture(config, stateDir);
  const port = Number(process.env.KEIKO_E2E_UI_PORT ?? String(config.defaultPort));
  const services = createWorkspaceServices(managedRoot);
  if (config.issue !== undefined || config.commit === true)
    services.uiStore.createProject(config.repositoryRoot(stateDir), config.fixtureLabel);
  // ADR-0141: the runtime routes' own loopback port, reserved before the composition names it.
  const runtimeLoopback = await listenRuntimeLoopback();
  const composition =
    config.runtime === "scripted"
      ? scriptedComposition(config, stateDir, port, services)
      : productionDiscoveryComposition(config, stateDir, port, services, runtimeLoopback.port);
  if (config.runtime === "production-discovery") {
    assertProductionDiscovery(composition.deps);
    if (process.env.KEIKO_2483_EXPECT_UNAVAILABLE_REASON !== undefined) {
      await composition.deps.dispose?.();
      await runtimeLoopback.close();
      return;
    }
  }
  const staticRoot = join(process.cwd(), "dist", "ui", "static");
  const csp = buildCspHeader(extractInlineScriptHashes(collectHtmlDocuments(staticRoot)));
  const server = createUiServer({
    staticRoot,
    csp,
    port,
    handlerDeps: composition.deps,
    activityLog: processServerLogSink(),
    runtimeLoopback,
  });
  registerShutdown(server, composition);
  await new Promise<void>((resolve) => {
    server.listen(port, UI_HOST, resolve);
  });
}
