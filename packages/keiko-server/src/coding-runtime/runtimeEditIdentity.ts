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

interface EditActionKey {
  readonly sessionId: string;
  readonly actionId: string;
  readonly idempotencyKey: string;
}

export interface EditIdentity extends EditActionKey {
  readonly authorityRef: EditorAgentGovernedAuthorityReference;
  readonly runId: string;
  readonly envelopeDigest: string;
  readonly workspaceRootDigest: string;
  readonly workspaceId?: ProjectedWorkspaceId | undefined;
}

export interface RegisteredEditIdentity extends EditIdentity {
  readonly workspaceId: ProjectedWorkspaceId;
}

export function runtimeEditSession(runId: string): string {
  return "runtime-" + runId;
}

export function matchesEditWorkspace(
  id: PrivateWorkspaceId,
  projected: ProjectedWorkspaceId | undefined,
): boolean {
  // A browser decision does not supply a workspace. Only its original registration can do that.
  return projected === undefined || projected === projectRuntimeAuthorityValue("workspace", id);
}

function editKey(
  action: EditActionKey,
  authorityRef: EditorAgentGovernedAuthorityReference,
  workspaceRootDigest: string,
): EditIdentity {
  const { actionId, idempotencyKey, sessionId } = action;
  const { runId, envelopeDigest } = authorityRef;
  return {
    actionId,
    idempotencyKey,
    sessionId,
    authorityRef: { runId, envelopeDigest },
    runId,
    envelopeDigest,
    workspaceRootDigest,
  };
}

/** Direct requests retain the authority's projected workspace. Never take it from an editor. */
export function runtimeEditIdentity(
  action: EditActionKey,
  binding: EditorAgentGovernedAuthorityReference & {
    readonly workspaceId: ProjectedWorkspaceId;
    readonly workspaceRootDigest: string;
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
  authorityRef: EditorAgentGovernedAuthorityReference,
  root: string,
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
  root: string,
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
