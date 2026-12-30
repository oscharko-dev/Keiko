"use client";

// Taking a repository off Keiko's list from the Git window. The questions, the request and what
// follows a removal are the Coding Workbench's own (#4666, #4667); this only says what the Git window
// does afterwards.

import type { ReactNode } from "react";
import type { ProjectWithAvailability } from "@/lib/types";
import { useOptionalAnnouncer } from "../../../context/AnnouncerContext";
import { useOptionalChatSessionCatalog } from "../../../context/ChatSessionContext";
import {
  endSessionOfRemovedProject,
  RepositoryRemoveDialog,
  useRepositoryRemoval,
  type RepositoryRemoval,
} from "../../coding-workbench/CodingWorkbenchRepositoryRemove";
import {
  locallyAvailable,
  needsReconnect,
} from "../../coding-workbench/codingWorkbenchRepositoryAvailability";
import { useCodingWorkbenchTranslate } from "../../coding-workbench/coding-workbench-i18n";

function repositoryNameOf(repositories: readonly ProjectWithAvailability[], path: string): string {
  const name = repositories.find((project) => project.path === path)?.name;
  return name === undefined || name === "" ? path : name;
}

export function useGitRepositoryRemoval(
  repositories: readonly ProjectWithAvailability[],
  onRemoved: (path: string) => void,
): RepositoryRemoval {
  const t = useCodingWorkbenchTranslate();
  const announcer = useOptionalAnnouncer();
  const session = useOptionalChatSessionCatalog();
  return useRepositoryRemoval(null, (removed): void => {
    const name = repositoryNameOf(repositories, removed);
    endSessionOfRemovedProject(session, removed);
    onRemoved(removed);
    announcer.announce(t("codingWorkbench.repository.removed", { name }));
  });
}

export function GitRepositoryRemoveDialog({
  removal,
  repositories,
}: {
  readonly removal: RepositoryRemoval;
  readonly repositories: readonly ProjectWithAvailability[];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <RepositoryRemoveDialog
      removal={removal}
      nameOf={(path) => repositoryNameOf(repositories, path)}
      isUnavailable={(path) => {
        const project = repositories.find((candidate) => candidate.path === path);
        return project !== undefined && !locallyAvailable(project) && !needsReconnect(project);
      }}
      t={t}
    />
  );
}
