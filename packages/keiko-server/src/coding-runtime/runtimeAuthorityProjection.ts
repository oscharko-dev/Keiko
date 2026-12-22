import { createHash } from "node:crypto";
import { editorAgentWorkspaceRootDigest } from "../editor/agentAuthorityRegistry.js";

export type RuntimeAuthorityProjectionDomain =
  "operator" | "task" | "workspace" | "project" | "branch" | "profile";

const PREFIX: Readonly<Record<RuntimeAuthorityProjectionDomain, string>> = {
  operator: "operator",
  task: "task",
  workspace: "workspace",
  project: "id",
  branch: "branch",
  profile: "profile",
};

declare const workspaceForm: unique symbol;
/** Only the private form can select a workspace from the server ledger. */
export type PrivateWorkspaceId = string & { readonly [workspaceForm]?: "private" };
export type ProjectedWorkspaceId = string & { readonly [workspaceForm]: "authority" };

export function isProjectedWorkspaceId(value: string): value is ProjectedWorkspaceId {
  return /^workspace-(?:0|[1-9][0-9]{0,77})$/u.test(value);
}

/** Produces the only evidence-safe representation of a server-private authority value. */
export function projectRuntimeAuthorityValue(
  domain: "workspace",
  rawValue: PrivateWorkspaceId,
): ProjectedWorkspaceId;
export function projectRuntimeAuthorityValue(
  domain: Exclude<RuntimeAuthorityProjectionDomain, "workspace">,
  rawValue: string,
): string;
export function projectRuntimeAuthorityValue(
  domain: RuntimeAuthorityProjectionDomain,
  rawValue: string,
): string {
  const hex = createHash("sha256").update(`${domain}\0${rawValue}`, "utf8").digest("hex");
  const decimal = BigInt(`0x${hex}`).toString(10);
  return `${PREFIX[domain]}-${decimal}`;
}

/** The mint and subsequent checks must project the same immutable workspace pair. */
export function projectRuntimeWorkspace({
  workspaceId,
  workspaceRoot,
}: {
  readonly workspaceId: PrivateWorkspaceId;
  readonly workspaceRoot: string;
}): { readonly workspaceId: ProjectedWorkspaceId; readonly workspaceRootDigest: string } {
  return {
    workspaceId: projectRuntimeAuthorityValue("workspace", workspaceId),
    workspaceRootDigest: editorAgentWorkspaceRootDigest(workspaceRoot),
  };
}
