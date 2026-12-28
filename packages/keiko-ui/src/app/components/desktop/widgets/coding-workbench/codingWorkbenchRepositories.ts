import type { ProjectWithAvailability } from "@/lib/types";
import { fetchGitSummary, fetchProjects } from "@/lib/api";
import { listedRegistration } from "../../windows/listedRegistration";
import { locallyAvailable, repositoryRegistration } from "./codingWorkbenchRepositoryAvailability";

async function gitAvailable(root: string): Promise<boolean> {
  const summary = await fetchGitSummary(root);
  return summary.available && summary.state === "available";
}

/**
 * The registered repositories the Workbench offers, as the Git window lists them: a folder that is
 * gone, or whose parent became inaccessible, stays listed so it can be removed, but a folder the read
 * surface refuses as Keiko's own (its program folder or state area, ADR-0121 D9) is never offered.
 * Such a row only holds a folderless Chat; nobody chose it as a repository, so it is neither
 * selectable nor removable here (`listedRegistration`).
 */
export async function selectableRepositories(): Promise<readonly ProjectWithAvailability[]> {
  const { projects } = await fetchProjects();
  return projects.filter(listedRegistration);
}

/**
 * #H review: only the Git-availability half of this check (`gitAvailable`, a live
 * `fetchGitSummary` — no caching found in api.ts) is actually revalidated here. Catalog membership
 * (`fetchProjects`, api.ts) is served from that function's own 2-second TTL cache
 * (`PROJECTS_CACHE_TTL_MS`), so a root registered or removed within that window can still read
 * stale here. This is only an early client-side UX gate, not the authority boundary: the server
 * independently revalidates the repository with a live `git` process at run start regardless of
 * anything this function returns — `CodingRuntimeOrchestrator.startFresh` ->
 * `resolveLaunch`/`GitPreparation.prepare` -> `readIdentity`
 * (packages/keiko-server/src/coding-runtime/productionRuntimeGitPreparation.ts) rejects a
 * workspace root mismatch or a failed `readVerifiedRepositoryIdentity`
 * (packages/keiko-server/src/gitDelivery/verifiedRepositoryIdentity.ts), which runs a real `git
 * remote` read (packages/keiko-tools/src/git-worktree-snapshot-node.ts) and refuses the launch on
 * a non-Git or otherwise unavailable root.
 */
export async function repositorySelectable(root: string): Promise<boolean> {
  const { projects } = await fetchProjects();
  const project = repositoryRegistration(projects, root);
  if (project === undefined || !locallyAvailable(project)) return false;
  return gitAvailable(root);
}

/**
 * An ordinary folder (not a Git repository) is selectable when it is a registered, locally available
 * project: the same catalog and availability gate as a repository, without the Git half (owner
 * decision 2026-10-30). The server independently refuses a folder that is a repository.
 */
export async function folderSelectable(root: string): Promise<boolean> {
  const { projects } = await fetchProjects();
  const project = repositoryRegistration(projects, root);
  return project !== undefined && locallyAvailable(project);
}
