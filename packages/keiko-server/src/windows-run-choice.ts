import { realpathSync } from "node:fs";

import { reportServerLogFailure } from "@oscharko-dev/keiko-activity-log";
import type {
  UpdateWindowsRunChoiceWire,
  WindowsRunChoiceWire,
} from "@oscharko-dev/keiko-contracts";
import {
  parseUpdateWindowsRunChoiceWire,
  UNKNOWN_REPOSITORY_ERROR_CODE,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { isWithinWorkspace } from "@oscharko-dev/keiko-workspace";
import {
  registeredRepositoryRoot,
  requestedRepositoryPath,
} from "./coding-context/githubAuthorizationRoutes.js";
import { githubIssueReaderGrantRoot } from "./coding-context/githubIssueReaderAuthorization.js";
import {
  WINDOWS_RUN_CHOICE_RELEASED,
  type OpenCodeRunProject,
  type OpenCodeToolIsolation,
} from "./coding-runtime/opencodeToolIsolation.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { readJsonObject } from "./files.js";
import { processServerLogSink } from "./process-log-sink.js";
import { registeredProjectPathFor } from "./project-removal-cleanup.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";
import type { UiStore, WindowsRunChoiceRecord } from "./store/index.js";
import type { WindowsRunChoiceUpdate } from "./store/types.js";
import { keikoOwnRootRefused, presentRepositoryId } from "./task-workspace/canonical-root.js";
import { deriveRepositoryId } from "./task-workspace/naming.js";
import {
  deriveWorkspaceRootRef,
  findRegisteredWorkspaceProjectPath,
  inspectWorkspaceRootIdentity,
} from "./workspace-root-identity.js";
import {
  resolveCurrentWorkspaceRootMembership,
  type CurrentWorkspaceRootMembership,
  WorkspaceRootMembershipError,
} from "./workspace-root-membership.js";

/**
 * The person's choice for one project on Windows: Keiko's sandbox, or the same conditions as OpenCode
 * alone. It is stored under the repository's id, so a managed worktree of the project shares it, and
 * it counts from the next run. Nothing stored means the sandbox. It also names the registered project
 * it was made for, with which the store ends it, and the folder itself, the only one it counts for.
 */

const MAX_BODY_BYTES = 8_192;

const WINDOWS_RUN_CHOICE_CHANGED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.windows-run-choice.changed",
  category: "security",
  owner: "keiko-server",
  emitter: "windows-run-choice.handlePutWindowsRunChoice",
  fields: {
    repositoryId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
    choice: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["sandbox", "standalone"],
    },
    revision: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["runtime.windows-run-choice.changed.line"],
  releaseImpact: "patch",
});

type ChoiceDeps = Pick<
  UiHandlerDeps,
  "store" | "activityLog" | "diagnostics" | "windowsRunChoiceOffered" | "workspaceLifecycle"
>;

/** The folder a choice is about: the id it is stored under and the root that led there. */
interface ChoiceFolder {
  readonly id: string;
  readonly root: string;
  readonly verifiedFolderIdentity?: string | undefined;
}

interface OpenedChoiceProject {
  readonly registration: string;
  readonly folder: ChoiceFolder | undefined;
  readonly offlineCheckoutChoice?: WindowsRunChoiceRecord;
}

/**
 * The one id a choice is stored, shown and read under, for the panel and for a run alike: that of the
 * project's folder as the operating system names it now, so no typed spelling and no earlier name
 * splits what a person sees from what a run gets. A managed worktree stands for its repository. A
 * folder that is gone has no id: the same answer as a project nobody opened.
 */
function choiceFolder(
  deps: Pick<UiHandlerDeps, "workspaceLifecycle">,
  opened: string,
  verified?: CurrentWorkspaceRootMembership,
): ChoiceFolder | undefined {
  const { root, inherited } = githubIssueReaderGrantRoot(deps, opened, verified?.realRoot);
  const verifiedFolderIdentity = inherited ? undefined : verified?.objectIdentityDigest;
  const id =
    verifiedFolderIdentity === undefined ? presentRepositoryId(root) : deriveRepositoryId(root);
  return id === undefined ? undefined : { id, root, verifiedFolderIdentity };
}

/** An offline Workbench may retain the exact checkout name from its registered workspace. */
function offlineCheckoutProject(deps: ChoiceDeps, path: string): OpenedChoiceProject | undefined {
  const rootRef = deriveWorkspaceRootRef(path);
  const manifest = deps.store.findWorkspaceManifestRecordByRoot(rootRef);
  const registration = manifest?.rootProjects.find((root) => root.rootRef === rootRef)?.projectPath;
  if (registration === undefined || registeredRepositoryRoot(deps, registration) === undefined)
    return undefined;
  if (presentRepositoryId(path) !== undefined || presentRepositoryId(registration) !== undefined)
    return undefined;
  const saved = deps.store.readWindowsRunChoiceForRegisteredProject(
    registration,
    deriveRepositoryId(path),
  );
  if (saved === undefined) return undefined;
  return { registration, folder: undefined, offlineCheckoutChoice: saved };
}

function openedChoiceProject(
  deps: ChoiceDeps,
  path: string,
  correlationId: string | undefined,
): OpenedChoiceProject | undefined {
  const opened = registeredRepositoryRoot(deps, path);
  if (opened !== undefined) return { registration: opened, folder: choiceFolder(deps, opened) };
  // The Workbench binds a verified checkout using its physical root. The alternate route to a
  // registered project must still prove the exact root and its current filesystem identity.
  const registration = findRegisteredWorkspaceProjectPath(deps.store, path);
  if (registration === undefined) return offlineCheckoutProject(deps, path);
  if (keikoOwnRootRefused(path, correlationId)) return undefined;
  try {
    const membership = resolveCurrentWorkspaceRootMembership(deps.store, path);
    if (membership.realRoot !== path) return undefined;
    const folder = choiceFolder(deps, path, membership);
    return folder === undefined ? undefined : { folder, registration };
  } catch (error) {
    if (error instanceof WorkspaceRootMembershipError) return undefined;
    throw error;
  }
}

/** The folder itself, whatever it is called: the identity a workspace registration records too. */
function folderIdentity(root: string): string | undefined {
  return inspectWorkspaceRootIdentity(realpathSync.native(root)).objectIdentityDigest;
}

function requireChosenFolder(stored: WindowsRunChoiceRecord, folder: ChoiceFolder): void {
  const live = folder.verifiedFolderIdentity ?? folderIdentity(folder.root);
  if (live === undefined || live !== stored.folderIdentity)
    throw new Error("the choice was made for another folder than the one here now");
}

function reportUnusedChoice(
  deps: Pick<UiHandlerDeps, "diagnostics">,
  correlationId: string | undefined,
  source: string,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "runtime.windows-run-choice.read",
      source,
      error,
      redact: (summary) => summary,
    }),
  );
}

/**
 * The stored choice as it counts now, for the panel and for a run alike. The way out of the sandbox
 * counts only in the very folder it was made for; in any other, or one that cannot be proven to be
 * it, the sandbox does, and the report says so.
 */
function countingChoice(
  deps: Pick<RunChoiceDeps, "store" | "diagnostics">,
  folder: ChoiceFolder,
  correlationId: string | undefined,
): WindowsRunChoiceRecord | undefined {
  const stored = deps.store.readWindowsRunChoice(folder.id);
  if (stored?.choice !== "standalone") return stored;
  try {
    requireChosenFolder(stored, folder);
    return stored;
  } catch (error) {
    reportUnusedChoice(deps, correlationId, "windows-run-choice.countingChoice", error);
    return { ...stored, choice: "sandbox" };
  }
}

/** The registered project a choice ends with: for a managed worktree its repository, if opened. */
function choiceProject(deps: ChoiceDeps, registration: string, folder: ChoiceFolder): string {
  if (folder.verifiedFolderIdentity !== undefined) return registration;
  return (
    registeredRepositoryRoot(deps, registeredProjectPathFor(deps, folder.root)) ?? registration
  );
}

type RunChoiceDeps = Pick<UiHandlerDeps, "diagnostics"> & {
  readonly store: Pick<UiStore, "readWindowsRunChoice" | "listProjects">;
  // Named even when absent: without it no managed worktree finds its project.
  readonly workspaceLifecycle: UiHandlerDeps["workspaceLifecycle"];
};

/**
 * A worktree made for a project below the repository's root is the repository's, and nothing in it
 * names that project. So while the panel of such a project shows the sandbox, no worktree of the
 * repository leaves it.
 */
function projectBelowShowsSandbox(
  deps: RunChoiceDeps,
  repository: ChoiceFolder,
  runId: string | undefined,
): boolean {
  const top = realpathSync.native(repository.root);
  return deps.store.listProjects().some(({ path }) => {
    const below = choiceFolder(deps, path);
    if (below === undefined || below.id === repository.id) return false;
    if (!isWithinWorkspace(top, realpathSync.native(path))) return false;
    return countingChoice(deps, below, runId)?.choice !== "standalone";
  });
}

/** The choice stored for a run's project; "standalone" only while nothing speaks against it. */
function runChoice(
  deps: RunChoiceDeps,
  { runId, projectId, workspaceRoot }: OpenCodeRunProject,
): OpenCodeToolIsolation | undefined {
  const { root, inherited } = githubIssueReaderGrantRoot(deps, workspaceRoot);
  const id = presentRepositoryId(root);
  if (id === undefined) return undefined;
  const choice = countingChoice(deps, { id, root }, runId)?.choice;
  if (choice !== "standalone") return choice;
  if (id !== projectId)
    throw new Error("the project's folder has another name than when this workspace was made");
  if (inherited && projectBelowShowsSandbox(deps, { id, root }, runId))
    throw new Error("a project opened below this repository's folder shows the sandbox");
  return choice;
}

/**
 * Answers the backend for one new run; without a readable choice the run stays in the sandbox. A
 * run leaves it only in the folder the choice was made for, and only if the id its workspace was made
 * under is still the project's: after a rename or a move, a workspace made before stays in the
 * sandbox, and so does a worktree while a project opened below the repository's folder shows the
 * sandbox. Each of these is reported.
 */
export function storedWindowsRunIsolation(
  deps: RunChoiceDeps,
  released: boolean = WINDOWS_RUN_CHOICE_RELEASED,
): (project: OpenCodeRunProject) => OpenCodeToolIsolation | undefined {
  return (project) => {
    if (!released) return undefined;
    try {
      return runChoice(deps, project);
    } catch (error) {
      const source = "windows-run-choice.storedWindowsRunIsolation";
      reportUnusedChoice(deps, project.runId, source, error);
      return undefined;
    }
  };
}

function answer(body: WindowsRunChoiceWire): RouteResult {
  return { status: 200, body, headers: { "Cache-Control": "no-store" } };
}

function choiceAnswer(
  record: Omit<WindowsRunChoiceRecord, "folderIdentity">,
  folder: string | undefined,
): RouteResult {
  const { repositoryId, choice, revision } = record;
  const shown = folder === undefined ? {} : { folder };
  return answer({ offered: true, repositoryId, choice, revision, ...shown });
}

function refused(ctx: RouteContext, status: number, code: string, message: string): RouteResult {
  return { status, body: errorBody(code, message, ctx.correlationId) };
}

function changedMeanwhile(ctx: RouteContext): RouteResult {
  return refused(ctx, 409, "CONFLICT", "The choice changed meanwhile. Reload and retry.");
}

function unknownRepository(ctx: RouteContext): RouteResult {
  const message = "Open the repository before you choose how its runs work.";
  return refused(ctx, 409, UNKNOWN_REPOSITORY_ERROR_CODE, message);
}

function unprovenFolder(ctx: RouteContext): RouteResult {
  const message = "Keiko cannot tell this project's folder from a later one at its place.";
  return refused(ctx, 409, "WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN", message);
}

export function handleGetWindowsRunChoice(ctx: RouteContext, deps: ChoiceDeps): RouteResult {
  if (deps.windowsRunChoiceOffered !== true) return answer({ offered: false });
  const requested = requestedRepositoryPath(ctx);
  const project =
    requested === undefined ? undefined : openedChoiceProject(deps, requested, ctx.correlationId);
  if (project === undefined) return unknownRepository(ctx);
  const { registration, folder, offlineCheckoutChoice } = project;
  if (folder === undefined) {
    // The panel can display the saved setting for withdrawal. A run still resolves a live folder.
    const saved =
      offlineCheckoutChoice ?? deps.store.readWindowsRunChoiceForRegisteredProject(registration);
    return saved === undefined ? unknownRepository(ctx) : choiceAnswer(saved, undefined);
  }
  return choiceAnswer(
    countingChoice(deps, folder, ctx.correlationId) ?? {
      repositoryId: folder.id,
      choice: "sandbox",
      revision: 0,
    },
    provableFolder(ctx, deps, folder.root, "windows-run-choice.handleGetWindowsRunChoice"),
  );
}

async function readUpdate(ctx: RouteContext): Promise<UpdateWindowsRunChoiceWire | undefined> {
  // An unreadable or oversized body comes back as the reader's own refusal, which is no update.
  return parseUpdateWindowsRunChoiceWire(await readJsonObject(ctx.req, MAX_BODY_BYTES));
}

function logChange(ctx: RouteContext, deps: ChoiceDeps, stored: WindowsRunChoiceRecord): void {
  const { repositoryId, choice, revision } = stored;
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  try {
    (deps.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        WINDOWS_RUN_CHOICE_CHANGED_OPERATION,
        { correlationId },
        { repositoryId, choice, revision, completeness: "complete", loss: "none" },
      ),
    );
  } catch (error) {
    reportServerLogFailure(error, {
      op: WINDOWS_RUN_CHOICE_CHANGED_OPERATION.op,
      correlationId,
      loss: "event-dropped",
    });
  }
}

/** The way back to the sandbox needs no provable folder, so a failure here never stops it. */
function provableFolder(
  ctx: RouteContext,
  deps: ChoiceDeps,
  root: string,
  source: string,
): string | undefined {
  try {
    return folderIdentity(root);
  } catch (error) {
    reportUnusedChoice(deps, ctx.correlationId, source, error);
    return undefined;
  }
}

interface ChoiceTarget {
  readonly repositoryId: string;
  readonly projectPath: string;
  readonly folder?: ChoiceFolder;
}

/** An unavailable project can withdraw its own stored preference by its exact registration. */
function choiceTarget(
  deps: ChoiceDeps,
  { registration, folder, offlineCheckoutChoice }: OpenedChoiceProject,
  choice: UpdateWindowsRunChoiceWire["choice"],
): ChoiceTarget | undefined {
  if (folder !== undefined) {
    return {
      repositoryId: folder.id,
      projectPath: choiceProject(deps, registration, folder),
      folder,
    };
  }
  if (choice !== "sandbox") return undefined;
  const saved =
    offlineCheckoutChoice ?? deps.store.readWindowsRunChoiceForRegisteredProject(registration);
  return saved === undefined
    ? undefined
    : { repositoryId: saved.repositoryId, projectPath: registration };
}

function admittedChoiceUpdate(
  ctx: RouteContext,
  deps: ChoiceDeps,
  update: UpdateWindowsRunChoiceWire,
): WindowsRunChoiceUpdate | RouteResult {
  const { repositoryPath, choice, expectedRevision } = update;
  const project = openedChoiceProject(deps, repositoryPath, ctx.correlationId);
  if (project === undefined) return unknownRepository(ctx);
  const target = choiceTarget(deps, project, choice);
  if (target === undefined) {
    return choice === "standalone" ? unprovenFolder(ctx) : unknownRepository(ctx);
  }
  const { repositoryId, projectPath, folder } = target;
  const source = "windows-run-choice.handlePutWindowsRunChoice";
  const identity =
    folder === undefined ? undefined : provableFolder(ctx, deps, folder.root, source);
  if (folder?.verifiedFolderIdentity !== undefined && identity !== folder.verifiedFolderIdentity)
    return unknownRepository(ctx);
  const unbound = choice === "standalone" ? refusedStandalone(ctx, update, identity) : undefined;
  if (unbound !== undefined) return unbound;
  return {
    repositoryId,
    projectPath,
    folderIdentity: identity,
    choice,
    expectedRevision,
  };
}

/** The way out of the sandbox is stored only for the provable folder the person was shown. */
function refusedStandalone(
  ctx: RouteContext,
  update: UpdateWindowsRunChoiceWire,
  identity: string | undefined,
): RouteResult | undefined {
  if (identity === undefined) return unprovenFolder(ctx);
  return update.folder === identity ? undefined : changedMeanwhile(ctx);
}

export async function handlePutWindowsRunChoice(
  ctx: RouteContext,
  deps: ChoiceDeps,
): Promise<RouteResult> {
  const update = await readUpdate(ctx);
  if (update === undefined) {
    return refused(ctx, 400, "BAD_REQUEST", "Invalid choice for this project's runs.");
  }
  if (deps.windowsRunChoiceOffered !== true) {
    const message = "This installation has one way to run projects.";
    return refused(ctx, 409, "WINDOWS_RUN_CHOICE_NOT_OFFERED", message);
  }
  const admitted = admittedChoiceUpdate(ctx, deps, update);
  if ("status" in admitted) return admitted;
  const stored = deps.store.updateWindowsRunChoice(admitted);
  if (stored === undefined) return changedMeanwhile(ctx);
  logChange(ctx, deps, stored);
  return choiceAnswer(stored, admitted.folderIdentity);
}
