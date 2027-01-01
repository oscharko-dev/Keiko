// Closing the repository a Git window shows. The window keeps that decision in its own configuration:
// without it the desktop would fall back to the globally selected repository and show it again.

import type { WindowCfgValue } from "../../../windows/types";

/** What the window forgets when its repository is closed, and the marker that it was. */
export const CLOSED_REPOSITORY_CFG: Readonly<Record<string, WindowCfgValue>> = {
  projectPath: undefined,
  workspaceRoot: undefined,
  rootBinding: undefined,
  connectRepository: undefined,
  path: undefined,
  commit: undefined,
  repositoryClosed: true,
};

/** Whether the person closed the repository; a configured repository always wins over the marker. */
export function isRepositoryClosed(
  cfg: Readonly<Record<string, unknown>>,
  configuredRoot: string | undefined,
): boolean {
  return cfg["repositoryClosed"] === true && (configuredRoot ?? "") === "";
}

// Closing replaces the window's content (the desktop keys it by its repository), so the focus that sat
// on the closed content is handed to the start page the next content shows.
let focusStartPageOnNextMount = false;

export function requestStartPageFocus(): void {
  focusStartPageOnNextMount = true;
}

/** Answers the request once, and only while the focus really dropped to the page. */
export function takeStartPageFocus(): boolean {
  if (!focusStartPageOnNextMount) return false;
  focusStartPageOnNextMount = false;
  const active = document.activeElement;
  return active === null || active === document.body;
}
