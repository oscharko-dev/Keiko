import {
  editSessionId,
  editRunId,
  type EditSessionId,
  type EditRunId,
  type WorkspaceRootDigest,
  type WorkspaceRootPath,
} from "./runtimeIdentifiers.js";
import type {
  EditorAgentAction,
  EditorAgentGovernedAuthorityReference,
} from "@oscharko-dev/keiko-contracts";
import { editorAgentWorkspaceRootDigest } from "../editor/agentAuthorityRegistry.js";
import {
  isProjectedWorkspaceId,
  projectRuntimeAuthorityValue,
  type PrivateWorkspaceId,
  type ProjectedWorkspaceId,
} from "./runtimeAuthorityProjection.js";

interface EditAuthority extends EditorAgentGovernedAuthorityReference {
  readonly runId: Parameters<typeof editRunId>[0];
}

interface EditActionKey {
  readonly sessionId: Parameters<typeof editSessionId>[0];
  readonly actionId: string;
  readonly idempotencyKey: string;
}

export interface EditIdentity extends EditActionKey {
  readonly sessionId: EditSessionId;
  readonly authorityRef: EditAuthority;
  readonly runId: EditRunId;
  readonly envelopeDigest: string;
  readonly workspaceRootDigest: WorkspaceRootDigest;
  readonly workspaceId?: ProjectedWorkspaceId | undefined;
}

export interface RegisteredEditIdentity extends EditIdentity {
  readonly workspaceId: ProjectedWorkspaceId;
}

export function runtimeEditSession(runId: Parameters<typeof editRunId>[0]): EditSessionId {
  return editSessionId("runtime-" + runId);
}

/** Bind even a browser decision to the exact projection in the original registration. */
export function matchesEditWorkspace(
  id: PrivateWorkspaceId,
  request: EditIdentity,
  lease: { readonly matches: (identity: RegisteredEditIdentity) => boolean } | undefined,
): boolean {
  const workspaceId = projectRuntimeAuthorityValue("workspace", id);
  if (request.workspaceId !== undefined && request.workspaceId !== workspaceId) return false;
  return lease?.matches({ ...request, workspaceId }) === true;
}

function editKey(
  action: EditActionKey,
  authorityRef: EditAuthority,
  workspaceRootDigest: WorkspaceRootDigest,
): EditIdentity {
  const { actionId, idempotencyKey, sessionId } = action;
  const { runId, envelopeDigest } = authorityRef;
  return {
    actionId,
    idempotencyKey,
    sessionId: editSessionId(sessionId),
    authorityRef: { runId, envelopeDigest },
    runId: editRunId(runId),
    envelopeDigest,
    workspaceRootDigest,
  };
}

/** Direct requests retain the authority's projected workspace. Never take it from an editor. */
export function runtimeEditIdentity(
  action: EditActionKey,
  binding: EditAuthority & {
    readonly workspaceId: ProjectedWorkspaceId;
    readonly workspaceRootDigest: WorkspaceRootDigest;
  },
): RegisteredEditIdentity {
  const { workspaceId, workspaceRootDigest } = binding;
  if (!isProjectedWorkspaceId(workspaceId))
    throw new TypeError("Expected a projected workspace identity");
  return { ...editKey(action, binding, workspaceRootDigest), workspaceId };
}

/** A browser decision is identified by its server-registered session and root. */
export function reviewedEditIdentity(
  action: EditActionKey,
  authorityRef: EditAuthority,
  root: WorkspaceRootPath,
): EditIdentity {
  return editKey(action, authorityRef, editorAgentWorkspaceRootDigest(root));
}

function sameAuthority(
  left: EditorAgentGovernedAuthorityReference,
  right: EditorAgentGovernedAuthorityReference,
): boolean {
  return left.runId === right.runId && left.envelopeDigest === right.envelopeDigest;
}

export function matchesEditIdentity(
  registered: RegisteredEditIdentity,
  request: EditIdentity,
): boolean {
  return (
    sameAuthority(registered, request) &&
    sameAuthority(request, request.authorityRef) &&
    registered.sessionId === request.sessionId &&
    registered.actionId === request.actionId &&
    registered.idempotencyKey === request.idempotencyKey &&
    registered.workspaceRootDigest === request.workspaceRootDigest &&
    (request.workspaceId === undefined || request.workspaceId === registered.workspaceId)
  );
}

export function matchesServerEdit(
  action: EditorAgentAction,
  request: EditIdentity,
  root: WorkspaceRootPath,
): boolean {
  if (
    !action.authorityRef ||
    !request.workspaceId ||
    request.sessionId !== runtimeEditSession(request.runId)
  )
    return false;
  return (
    matchesEditIdentity(
      { ...request, workspaceId: request.workspaceId },
      reviewedEditIdentity(action, action.authorityRef, root),
    ) && sameAuthority(request, request.authorityRef)
  );
}
