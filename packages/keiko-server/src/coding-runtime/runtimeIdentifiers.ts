// Only the owning adapter turns a wire or storage value into an identifier.
// A value already identified as a different field cannot enter that adapter.
// Source fixtures and installed declaration files must agree on each phantom field.
// A module-local unique symbol creates two incompatible copies of the same form.
declare const form: "__keikoRuntimeIdentifierForm";
type Identity<K extends string> = string & { readonly [form]: K };
type Input<K extends string> = string & { readonly [form]?: K };
export type PrivateWorkspaceId = Identity<"private-workspace">;
export type ProjectedWorkspaceId = Identity<"projected-workspace">;
export type WorkspaceRootDigest = Identity<"root-digest">;
export type WorkspaceRootPath = Input<"root-path">;
export type EditRunId = Identity<"edit-run">;
export type EditSessionId = Identity<"edit-session">;

export function privateWorkspaceId(value: Input<"private-workspace">): PrivateWorkspaceId {
  if (!value) throw new TypeError("Missing workspace identity");
  return value as PrivateWorkspaceId;
}

export function editRunId(value: Input<"edit-run">): EditRunId {
  if (!value) throw new TypeError("Missing run identity");
  return value as EditRunId;
}

export function editSessionId(value: Input<"edit-session">): EditSessionId {
  if (!value) throw new TypeError("Missing session identity");
  return value as EditSessionId;
}

export function isProjectedWorkspaceId(value: unknown): value is ProjectedWorkspaceId {
  return typeof value === "string" && /^workspace-(?:0|[1-9][0-9]{0,77})$/u.test(value);
}

export function isWorkspaceRootDigest(value: unknown): value is WorkspaceRootDigest {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export interface ProjectedWorkspace {
  readonly workspaceId: ProjectedWorkspaceId;
  readonly workspaceRootDigest: WorkspaceRootDigest;
}

export function projectedWorkspace({
  workspaceId,
  workspaceRootDigest,
}: {
  readonly workspaceId: Input<"projected-workspace">;
  readonly workspaceRootDigest: Input<"root-digest">;
}): ProjectedWorkspace {
  if (!isProjectedWorkspaceId(workspaceId) || !isWorkspaceRootDigest(workspaceRootDigest))
    throw new TypeError("Invalid runtime workspace binding");
  return { workspaceId, workspaceRootDigest };
}
