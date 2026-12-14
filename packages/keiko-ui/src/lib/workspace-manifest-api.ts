import type {
  WorkspaceManifest,
  WorkspaceManifestAccess,
  WorkspaceRootDescriptor,
  WorkspaceRootDispatch,
  WorkspaceRootDispatchOperationClass,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import {
  parseWorkspaceManifestAccess,
  validateWorkspaceManifest,
  workspaceManifestAccessResponse,
} from "@oscharko-dev/keiko-contracts/runtime/workspace-manifest";
import { bffFetchJson } from "./http";
import {
  codingAppSessionPairingSettled,
  ensureLocalCodingAppSession,
  notifyCodingAppSessionEstablished,
} from "./coding-app-session-client";

const WORKSPACES_URL = "/api/workspaces";
const UNPAIRED_WORKSPACE_ACCESS = workspaceManifestAccessResponse("unpaired", []);

export const WORKSPACE_MANIFEST_CHANGED_EVENT = "keiko:workspace-manifest-changed";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidManifestResponse(path: string): Error {
  return new Error(`Workspace manifest response invalid for ${path}.`);
}

function assertManifest(path: string, value: unknown): WorkspaceManifest {
  if (!validateWorkspaceManifest(value).ok) {
    throw invalidManifestResponse(path);
  }
  return value as WorkspaceManifest;
}

// The wire shape, the pairing union, and the fail-closed marker resolution are owned by
// keiko-contracts (ADR-0019), so this client cannot drift from what the server route asserts. An
// absent marker resolves to "unknown" there and is NOT read as a pairing.
function manifestListValidator(path: string, value: unknown): WorkspaceManifestAccess {
  const parsed = parseWorkspaceManifestAccess(value);
  if (!parsed.ok) throw invalidManifestResponse(path);
  return parsed.access;
}

// What an ingress refusal reads once the shared client's repair could not pair the browser. Only a
// refusal answers with this very object, so it tells the refusal apart from a server's `unpaired`.
const REFUSED_WORKSPACE_ACCESS = manifestListValidator(WORKSPACES_URL, UNPAIRED_WORKSPACE_ACCESS);

function manifestMutationValidator(path: string, value: unknown): WorkspaceManifest {
  if (!isRecord(value)) throw invalidManifestResponse(path);
  return assertManifest(path, value["manifest"]);
}

function workspaceUrl(manifest: WorkspaceManifest, suffix = ""): string {
  return `${WORKSPACES_URL}/${encodeURIComponent(manifest.workspaceId)}${suffix}`;
}

function publishManifest(manifest: WorkspaceManifest): WorkspaceManifest {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(WORKSPACE_MANIFEST_CHANGED_EVENT, { detail: { manifest } }),
    );
  }
  return manifest;
}

export function workspaceManifestEventValue(event: Event): WorkspaceManifest | null {
  if (!(event instanceof CustomEvent) || !isRecord(event.detail)) return null;
  const manifest = event.detail["manifest"];
  return validateWorkspaceManifest(manifest).ok ? (manifest as WorkspaceManifest) : null;
}

export async function fetchWorkspaceManifestAccess(): Promise<WorkspaceManifestAccess> {
  await codingAppSessionPairingSettled();
  const access = await readWorkspaceManifestAccess();
  // An ingress refusal was already repaired once by the shared client (#4673); only an explicit
  // `200 unpaired` answer still gets this compatibility repair.
  if (access.session !== "unpaired" || access === REFUSED_WORKSPACE_ACCESS) return access;
  if (!(await ensureLocalCodingAppSession())) return access;
  const retried = await readWorkspaceManifestAccess();
  if (retried.session === "paired") notifyCodingAppSessionEstablished();
  return retried;
}

function readWorkspaceManifestAccess(): Promise<WorkspaceManifestAccess> {
  return bffFetchJson(WORKSPACES_URL, undefined, {
    validator: manifestListValidator,
    parseFailureMessage: () => "workspace manifest request rejected",
    unpairedProjection: () => REFUSED_WORKSPACE_ACCESS,
  });
}

export async function fetchWorkspaceManifests(): Promise<readonly WorkspaceManifest[]> {
  return (await fetchWorkspaceManifestAccess()).manifests;
}

export function workspaceRootDispatch(
  manifest: WorkspaceManifest,
  actorRootRef: WorkspaceRootRef,
  operationClass: WorkspaceRootDispatchOperationClass = "mutating",
): WorkspaceRootDispatch {
  const root = manifest.roots.find((candidate) => candidate.rootRef === actorRootRef);
  if (root === undefined) throw new Error("workspace root is not a current member");
  return {
    kind: "workspace-root-dispatch",
    schemaVersion: manifest.schemaVersion,
    workspaceId: manifest.workspaceId,
    manifestRef: manifest.manifestRef,
    manifestRevision: manifest.revision,
    manifestDigest: manifest.manifestDigest,
    rootRef: root.rootRef,
    rootIdentityDigest: root.identityDigest,
    operationClass,
  };
}

async function mutateManifest(
  manifest: WorkspaceManifest,
  actor: WorkspaceRootDescriptor,
  suffix: string,
  method: "DELETE" | "POST" | "PUT",
  body: Record<string, unknown>,
): Promise<WorkspaceManifest> {
  const path = workspaceUrl(manifest, suffix);
  const next = await bffFetchJson(
    path,
    {
      method,
      body: JSON.stringify({
        dispatch: workspaceRootDispatch(manifest, actor.rootRef),
        ...body,
      }),
    },
    {
      validator: manifestMutationValidator,
      parseFailureMessage: () => "workspace manifest request rejected",
    },
  );
  return publishManifest(next);
}

export function addWorkspaceRoot(
  manifest: WorkspaceManifest,
  actor: WorkspaceRootDescriptor,
  projectPath: string,
): Promise<WorkspaceManifest> {
  return mutateManifest(manifest, actor, "/roots", "POST", { projectPath });
}

export function removeWorkspaceRoot(
  manifest: WorkspaceManifest,
  actor: WorkspaceRootDescriptor,
  targetRootRef: WorkspaceRootRef,
): Promise<WorkspaceManifest> {
  return mutateManifest(
    manifest,
    actor,
    `/roots/${encodeURIComponent(targetRootRef)}`,
    "DELETE",
    {},
  );
}

export function reorderWorkspaceRoots(
  manifest: WorkspaceManifest,
  actor: WorkspaceRootDescriptor,
  orderedRootRefs: readonly WorkspaceRootRef[],
): Promise<WorkspaceManifest> {
  return mutateManifest(manifest, actor, "/roots/order", "PUT", { orderedRootRefs });
}

export function focusWorkspaceRoot(
  manifest: WorkspaceManifest,
  actor: WorkspaceRootDescriptor,
  focusedRootRef: WorkspaceRootRef,
): Promise<WorkspaceManifest> {
  return mutateManifest(manifest, actor, "/focus", "PUT", { focusedRootRef });
}
