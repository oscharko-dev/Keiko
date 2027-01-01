import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  codingWorkbenchRequestDraftTask,
  codingWorkbenchReviewDraftTask,
  parseCodingWorkbenchHandoffSource,
  type ChatDraft,
  type ChatDraftComposerWrite,
  type ChatDraftUpdate,
  type CodingWorkbenchDraftUpdate,
  type CodingWorkbenchHandoffResolution,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { readJsonRequestBodyOutcome } from "./bounded-request-body.js";
import {
  logChatDraftOperation,
  type PrivateDraftOwner,
  type PrivateDraftSurface,
  type WorkbenchCloseDecision,
} from "./chat-draft-log.js";
import type { UiHandlerDeps } from "./deps.js";
import { runFilesHandler } from "./files.js";
import {
  gitCommitDraftOwner,
  gitHttpReadOptions,
  operationStateReporter,
  optionsWithDefaults,
  resolveRepository,
} from "./gitRoutes.js";
import { errorBody, unhandledFailure } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { invalidRequest, notFound, UiStoreError } from "./store/errors.js";

type DraftDeps = Pick<UiHandlerDeps, "store" | "codingAppSessionChannel">;
type DraftAuthority = NonNullable<ReturnType<typeof resolveAppSessionReadAuthority>>;
// JSON can represent every one-byte control character as six bytes (\u0000).
const MAX_DRAFT_BODY_BYTES = MAX_DESKTOP_CHAT_INPUT_BYTES * 6 + 1024;

function draftInput(body: Record<string, unknown>, surface: PrivateDraftSurface): ChatDraftUpdate {
  if (typeof body.text !== "string" || typeof body.expectedRevision !== "number")
    throw invalidRequest("Provide draft text and its current revision.");
  const draft = { text: body.text, expectedRevision: body.expectedRevision };
  if (body.composerWrite === undefined) return draft;
  if (surface !== "chat") throw invalidRequest("Invalid composer draft write.");
  return { ...draft, composerWrite: composerWriteInput(body.composerWrite) };
}

function composerWriteInput(write: unknown): ChatDraftComposerWrite {
  if (
    typeof write !== "object" ||
    write === null ||
    !("id" in write) ||
    typeof write.id !== "string" ||
    !("retainedChars" in write) ||
    typeof write.retainedChars !== "number"
  )
    throw invalidRequest("Invalid composer draft write.");
  return { id: write.id, retainedChars: write.retainedChars };
}

function handoffInput(value: unknown): CodingWorkbenchHandoffResolution {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalidRequest("Provide the Chat handoff binding and its current review revision.");
  const { binding, expectedReviewRevision, action } = value as Record<string, unknown>;
  if (
    typeof binding !== "string" ||
    typeof expectedReviewRevision !== "number" ||
    (action !== "add" && action !== "dismiss")
  )
    throw invalidRequest("Provide the Chat handoff binding, action and current review revision.");
  return { binding, expectedReviewRevision, action };
}

function codingDraftInput(body: Record<string, unknown>): CodingWorkbenchDraftUpdate {
  const closeHandoff = body.closeHandoff;
  if (closeHandoff !== undefined && closeHandoff !== true)
    throw invalidRequest("Invalid Chat handoff close.");
  const draft = draftInput(body, "coding-workbench");
  const update: CodingWorkbenchDraftUpdate =
    closeHandoff === undefined ? draft : { ...draft, closeHandoff };
  if (body.handoffClaim !== undefined) {
    const source = parseCodingWorkbenchHandoffSource(body.handoffClaim);
    if (source === undefined || body.handoff !== undefined)
      throw invalidRequest("Invalid Chat handoff claim.");
    return { ...update, handoffClaim: source };
  }
  return body.handoff === undefined ? update : { ...update, handoff: handoffInput(body.handoff) };
}

function assertAuthority(
  ctx: RouteContext,
  deps: DraftDeps,
  expected?: DraftAuthority,
): DraftAuthority {
  const authority = resolveAppSessionReadAuthority(deps, ctx.req);
  if (
    authority === undefined ||
    (expected !== undefined &&
      (authority.sessionId !== expected.sessionId ||
        authority.rotationCount !== expected.rotationCount))
  )
    throw notFound("Private draft");
  return authority;
}

function operationPhase(status: number): "failed" | "rejected" | "completed" {
  if (status >= 500) return "failed";
  if (status >= 400) return "rejected";
  return "completed";
}

function refusedCloseDecision(error: UiStoreError): WorkbenchCloseDecision {
  const reason = error.refusal?.reason;
  if (reason === "stale-revision" || reason === "pending-review") return reason;
  return error.status >= 500 ? "failed" : "rejected";
}

function draftOwner(ctx: RouteContext, surface: PrivateDraftSurface): PrivateDraftOwner {
  const id = ctx.params.id ?? "";
  if (surface !== "coding-workbench") return { surface };
  if (codingWorkbenchRequestDraftTask(id) !== undefined) return { surface, taskDraft: "request" };
  return codingWorkbenchReviewDraftTask(id) === undefined
    ? { surface }
    : { surface, taskDraft: "review" };
}

function responseSettledSubmission(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "submissionSettled" in body &&
    body.submissionSettled === true
  );
}

async function withDraftAccess(
  ctx: RouteContext,
  deps: DraftDeps,
  draft: { readonly action: "read" | "save"; readonly surface: PrivateDraftSurface },
  operation: (
    authority: DraftAuthority,
    markClose: () => void,
  ) => RouteResult | Promise<RouteResult>,
): Promise<RouteResult> {
  const { action, surface } = draft;
  const owner = draftOwner(ctx, surface);
  logChatDraftOperation(ctx.correlationId, action, "started", 0, owner);
  let result: RouteResult;
  const lifecycle = { closing: false };
  let closeDecision: WorkbenchCloseDecision = "acknowledged";
  try {
    result = await operation(assertAuthority(ctx, deps), () => {
      lifecycle.closing = true;
    });
  } catch (error) {
    if (!(error instanceof UiStoreError)) {
      logChatDraftOperation(
        ctx.correlationId,
        action,
        "failed",
        unhandledFailure(error).status,
        owner,
        lifecycle.closing ? "failed" : undefined,
      );
      throw error;
    }
    if (lifecycle.closing) closeDecision = refusedCloseDecision(error);
    result = {
      status: error.status,
      body: errorBody(error.code, error.message, ctx.correlationId),
    };
  }
  logChatDraftOperation(
    ctx.correlationId,
    action,
    operationPhase(result.status),
    result.status,
    owner,
    lifecycle.closing ? closeDecision : undefined,
    responseSettledSubmission(result.body),
  );
  return { ...result, headers: { "Cache-Control": "no-store" } };
}

type ComposerSurface = Exclude<PrivateDraftSurface, "git-commit">;

interface DraftStore {
  readonly read: (store: DraftDeps["store"], key: string) => ChatDraft;
  readonly update: (store: DraftDeps["store"], key: string, update: ChatDraftUpdate) => ChatDraft;
}

const DRAFT_STORES: Readonly<Record<ComposerSurface, DraftStore>> = {
  chat: {
    read: (store, key) => store.readChatDraft(key),
    update: (store, key, update) => store.updateChatDraft(key, update),
  },
  "coding-workbench": {
    read: (store, key) => store.readCodingWorkbenchDraft(key),
    update: (store, key, update) => store.updateCodingWorkbenchDraft(key, update),
  },
};

function readDraft(
  ctx: RouteContext,
  deps: DraftDeps,
  surface: ComposerSurface,
): Promise<RouteResult> {
  return withDraftAccess(ctx, deps, { action: "read", surface }, () => ({
    status: 200,
    body: DRAFT_STORES[surface].read(deps.store, ctx.params.id ?? ""),
  }));
}

function saveDraft(
  ctx: RouteContext,
  deps: DraftDeps,
  surface: ComposerSurface,
): Promise<RouteResult> {
  return withDraftAccess(ctx, deps, { action: "save", surface }, async (authority, markClose) => {
    const body = await readJsonRequestBodyOutcome(ctx.req, MAX_DRAFT_BODY_BYTES, ctx.correlationId);
    assertAuthority(ctx, deps, authority);
    if (body.kind === "rejected") return body.response;
    const update =
      surface === "coding-workbench"
        ? codingDraftInput(body.value)
        : draftInput(body.value, surface);
    if ("closeHandoff" in update && update.closeHandoff === true) markClose();
    return {
      status: 200,
      body: DRAFT_STORES[surface].update(deps.store, ctx.params.id ?? "", update),
    };
  });
}

export function handleReadChatDraft(ctx: RouteContext, deps: DraftDeps): Promise<RouteResult> {
  return readDraft(ctx, deps, "chat");
}

export function handleSaveChatDraft(ctx: RouteContext, deps: DraftDeps): Promise<RouteResult> {
  return saveDraft(ctx, deps, "chat");
}

export function handleReadCodingWorkbenchDraft(
  ctx: RouteContext,
  deps: DraftDeps,
): Promise<RouteResult> {
  return readDraft(ctx, deps, "coding-workbench");
}

export function handleSaveCodingWorkbenchDraft(
  ctx: RouteContext,
  deps: DraftDeps,
): Promise<RouteResult> {
  return saveDraft(ctx, deps, "coding-workbench");
}

// Neither the opaque status owner nor a path from the browser grants access. Prove the same
// checkout on each request, after reading the body, then recheck pairing before touching SQLite.
async function withCommitOwner(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  authority: DraftAuthority,
  access: (owner: string) => ChatDraft,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const options = optionsWithDefaults(gitHttpReadOptions(undefined, deps), ctx.correlationId);
    const repo = await resolveRepository(ctx, deps, options);
    if ("available" in repo) throw notFound("Git commit draft");
    const report = operationStateReporter(ctx, deps, "/api/git/commit-drafts/:id");
    const owner = await gitCommitDraftOwner(repo.repositoryRoot, report);
    assertAuthority(ctx, deps, authority);
    if (owner === undefined || owner !== ctx.params.id) throw notFound("Git commit draft");
    return { status: 200, body: access(owner) };
  });
}

export function handleReadGitCommitDraft(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return withDraftAccess(ctx, deps, { action: "read", surface: "git-commit" }, (authority) =>
    withCommitOwner(ctx, deps, authority, deps.store.readGitCommitDraft),
  );
}

export function handleSaveGitCommitDraft(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const surface = "git-commit";
  return withDraftAccess(ctx, deps, { action: "save", surface }, async (authority) => {
    const body = await readJsonRequestBodyOutcome(ctx.req, MAX_DRAFT_BODY_BYTES, ctx.correlationId);
    assertAuthority(ctx, deps, authority);
    if (body.kind === "rejected") return body.response;
    const update = draftInput(body.value, surface);
    return withCommitOwner(ctx, deps, authority, (owner) =>
      deps.store.updateGitCommitDraft(owner, update),
    );
  });
}
