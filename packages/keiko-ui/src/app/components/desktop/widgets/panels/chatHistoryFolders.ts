import type { Chat, ProjectWithAvailability } from "@/lib/types";
import { scopePathBasename } from "../../connectedScopePresentation";

// Names that a page shows, and a screen reader says, the same way count as the same.
function shown(name: string): string {
  return name
    .replaceAll(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize("NFC")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function withParentFolder(path: string): string {
  const segments = path.split(/[\\/]/u).filter((segment) => segment.length > 0);
  return segments.length < 2 ? path : segments.slice(-2).join("/");
}

/** The paths whose current name another path shows too. */
function sharedNames(names: ReadonlyMap<string, string>): readonly string[] {
  const uses = new Map<string, number>();
  for (const name of names.values()) uses.set(shown(name), (uses.get(shown(name)) ?? 0) + 1);
  return [...names].filter(([, name]) => (uses.get(shown(name)) ?? 0) > 1).map(([path]) => path);
}

/**
 * The name each folder of the history goes by. Two folders of the same name are told apart by the
 * folder that holds them, and by the whole path when that is the same too, until no name that can
 * still grow is shared. Whole paths that only look the same stay as they are.
 */
export function chatFolderNames(
  chats: readonly Chat[],
  projects: readonly ProjectWithAvailability[],
): ReadonlyMap<string, string> {
  const listed = new Map(projects.map((project) => [project.path, project.name]));
  const paths = [...new Set(chats.map((chat) => chat.projectPath))];
  const names = new Map(paths.map((path) => [path, listed.get(path) || scopePathBasename(path)]));
  const longer = new Map(paths.map((path) => [path, [withParentFolder(path), path]]));
  let grew = true;
  while (grew) {
    grew = false;
    for (const path of sharedNames(names)) {
      const next = longer.get(path)?.shift();
      if (next === undefined) continue;
      names.set(path, next);
      grew = true;
    }
  }
  return names;
}

/**
 * What a chat is called where its row is not in sight, for a screen reader or in the question before
 * it is deleted. A title that repeats carries the detail given for it. Chats whose detail repeats
 * too still share a name.
 */
export function chatNames(
  chats: readonly Chat[],
  detail: (chat: Chat) => string,
): ReadonlyMap<string, string> {
  const uses = new Map<string, number>();
  for (const title of chats.map((chat) => shown(chat.title)))
    uses.set(title, (uses.get(title) ?? 0) + 1);
  return new Map(
    chats.map((chat) => [
      chat.id,
      (uses.get(shown(chat.title)) ?? 0) > 1 ? `${chat.title} (${detail(chat)})` : chat.title,
    ]),
  );
}
