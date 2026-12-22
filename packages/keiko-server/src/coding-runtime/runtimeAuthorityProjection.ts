import type {
  PrivateWorkspaceId,
  ProjectedWorkspaceId,
  ProjectedWorkspace,
  WorkspaceRootPath,
} from "./runtimeIdentifiers.js";
export type { PrivateWorkspaceId, ProjectedWorkspaceId } from "./runtimeIdentifiers.js";
export { isProjectedWorkspaceId } from "./runtimeIdentifiers.js";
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
  readonly workspaceRoot: WorkspaceRootPath;
}): ProjectedWorkspace {
  return {
    workspaceId: projectRuntimeAuthorityValue("workspace", workspaceId),
    workspaceRootDigest: editorAgentWorkspaceRootDigest(workspaceRoot),
  };
}
