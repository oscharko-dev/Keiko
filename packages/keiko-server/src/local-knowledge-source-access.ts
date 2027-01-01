// Which connected sources Keiko still reads. A source is refused like any other root: the deny list,
// an installation's own folders and Keiko's data folders (#4847), judged by the same predicate as
// every other path. A pod with a refused source is not offered and not searched until that source is
// reconnected or removed. Nothing is stored: a folder that is out of reach for a moment answers again
// once it is back.
import { existsSync } from "node:fs";
import { join } from "node:path";

import type {
  CapsuleSetId,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgePodSummary,
  KnowledgeSource,
  KnowledgeSourceScope,
} from "@oscharko-dev/keiko-contracts";
import {
  KnowledgeStoreError,
  getCapsule,
  getCapsuleSet,
  listCapsuleSources,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";

import { pathDenialCause, pathDenialReason } from "./files-deny.js";
import { installationDenialCause } from "./launch-directory.js";
import { recordWorkspaceRootDenied } from "./workspace-root-denial-log.js";

type SourceDenial = NonNullable<ReturnType<typeof pathDenialCause>>;

// A path that is not there (or may not be looked at) is judged by its spelling.
function canonicalPath(path: string): string {
  return existsSync(path) ? nodeWorkspaceFs.realPath(path) : path;
}

function filesDenial(root: string, files: readonly string[]): SourceDenial | undefined {
  if (isDenied(root)) return "deny-list";
  // A connector pod's pages live under a root that is not on disk: the root answers for all of them.
  if (!existsSync(root)) return installationDenialCause(root);
  // Only the listed files are read, so a folder that merely holds one of Keiko's folders is fine.
  for (const file of files) {
    const cause = installationDenialCause(join(root, file));
    if (cause !== undefined) return cause;
  }
  return undefined;
}

/** Why Keiko does not read this source, or undefined when it does. */
export function sourceScopeDenial(scope: KnowledgeSourceScope): SourceDenial | undefined {
  const stored: unknown = scope.kind === "repository" ? scope.repositoryRoot : scope.rootPath;
  if (typeof stored !== "string") return undefined;
  const root = canonicalPath(stored);
  return scope.kind === "files" ? filesDenial(root, scope.files) : pathDenialCause(root);
}

function recordDenial(cause: SourceDenial, correlationId: string | undefined): void {
  recordWorkspaceRootDenied(
    { reason: pathDenialReason(cause), failureKind: "DENIED", errorKind: "authority-denied" },
    { correlationId },
  );
}

/** `sourceScopeDenial` that leaves a refusal on the body-free workspace-root denial line. */
export function recordedSourceDenial(
  scope: KnowledgeSourceScope,
  correlationId: string | undefined,
): SourceDenial | undefined {
  const cause = sourceScopeDenial(scope);
  if (cause !== undefined) recordDenial(cause, correlationId);
  return cause;
}

/**
 * Whether the deny list refuses one of the selected files itself, a credential file for example, in a
 * folder that is allowed. A link is judged by its own name and by the file it leads to, as indexing
 * does. A refusal is recorded like that of a location; neither names the file.
 */
export function recordedSelectedFileDenial(
  root: string,
  files: readonly string[],
  correlationId: string | undefined,
): boolean {
  const denied = files.some((file) => {
    const selected = join(root, file);
    return isDenied(selected) || isDenied(canonicalPath(selected));
  });
  if (denied) recordDenial("deny-list", correlationId);
  return denied;
}

// Undefined when the stored form of a source cannot be read, so none can be judged.
function judgeableSources(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): readonly KnowledgeSource[] | undefined {
  try {
    return listCapsuleSources(store, capsuleId);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof KnowledgeStoreError) return undefined;
    throw error;
  }
}

function hasDeniedSource(
  sources: readonly KnowledgeSource[],
  correlationId: string | undefined,
  sourceId?: string,
): boolean {
  return sources.some(
    (source) =>
      (sourceId === undefined || String(source.id) === sourceId) &&
      recordedSourceDenial(source.scope, correlationId) !== undefined,
  );
}

/**
 * Whether the pod, or the one source of it that is named, may hand out nothing. Fails closed on
 * sources that cannot be read; records a refusal.
 */
export function refusesPodSource(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  correlationId?: string,
  sourceId?: string,
): boolean {
  const sources = judgeableSources(store, capsuleId);
  return sources === undefined || hasDeniedSource(sources, correlationId, sourceId);
}

/** Whether any member of the pod set is refused. A question to the set searches every member. */
export function refusesPodSetSource(
  store: KnowledgeStore,
  capsuleSetId: CapsuleSetId,
  correlationId?: string,
): boolean {
  const members = getCapsuleSet(store, capsuleSetId)?.capsuleIds ?? [];
  return members.some((id) => refusesPodSource(store, id, correlationId));
}

// For what only offers a pod: unreadable sources take no list down, the pod's own page and its
// processing report them.
function offeredPodRefused(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  correlationId: string | undefined,
): boolean {
  return hasDeniedSource(judgeableSources(store, capsuleId) ?? [], correlationId);
}

/**
 * The pod as it may be offered: one with a refused source waits like a stale pod, so no list calls it
 * ready and no question searches it.
 */
export function withRefusedSources(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  correlationId?: string,
): KnowledgeCapsule {
  if (capsule.lifecycleState === "draft" || capsule.lifecycleState === "stale") return capsule;
  if (!offeredPodRefused(store, capsule.id, correlationId)) return capsule;
  return { ...capsule, lifecycleState: "stale" };
}

// A list returns two views of the same pods. Judge each once for this synchronous projection.
// Retrieval, later requests and any summary without a corresponding row still check their own sources.
export function projectPodList(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
  summaries: readonly KnowledgePodSummary[],
  correlationId?: string,
): {
  readonly capsules: readonly KnowledgeCapsule[];
  readonly summaries: readonly KnowledgePodSummary[];
} {
  const refusals = new Map<KnowledgeCapsuleId, boolean>();
  const rows = capsules.map((stored) => {
    const row = withRefusedSources(store, stored, correlationId);
    if (stored.lifecycleState !== "draft" && stored.lifecycleState !== "stale") {
      refusals.set(stored.id, row !== stored);
    }
    return row;
  });
  return {
    capsules: rows,
    summaries: projectSummaries(
      summaries,
      (id) => refusals.get(id) ?? offeredPodRefused(store, id, correlationId),
    ),
  };
}

export function withRefusedPods(
  store: KnowledgeStore,
  summaries: readonly KnowledgePodSummary[],
  correlationId?: string,
): readonly KnowledgePodSummary[] {
  const refusedIds = new Set<KnowledgeCapsuleId>();
  return projectSummaries(summaries, (id) => {
    if (refusedIds.has(id)) return true;
    if (getCapsule(store, id) === undefined || !offeredPodRefused(store, id, correlationId))
      return false;
    refusedIds.add(id);
    return true;
  });
}

function projectSummaries(
  summaries: readonly KnowledgePodSummary[],
  refusedPod: (id: KnowledgeCapsuleId) => boolean,
): readonly KnowledgePodSummary[] {
  return summaries.map((summary) => {
    const offered =
      summary.readiness === "ready" ||
      summary.readiness === "degraded" ||
      summary.readiness === "indexing";
    if (!offered) return summary;
    const refused = summary.compatibility.capsuleIds.some(refusedPod);
    if (!refused) return summary;
    const { answersWhileIndexing: _withheld, ...rest } = summary;
    return { ...rest, readiness: "stale" as const };
  });
}
