import { reportModuleLoadFailure } from "@/lib/unavailable-module";

type HelpModule = typeof import("./helpModule");

let pending: Promise<HelpModule | null> | undefined;

/**
 * The help feature's one lazy module, loaded once (#4650, ADR-0042 D3.6): opening a guide and
 * recording a closed Help window wait for it instead of growing the first page load. A module that
 * cannot load is recorded and resolves to null, and the next call tries again.
 */
export function loadHelpModule(): Promise<HelpModule | null> {
  pending ??= import("./helpModule").catch((error: unknown) => {
    pending = undefined;
    reportModuleLoadFailure("Window help module could not load.", "window-help-button", error);
    return null;
  });
  return pending;
}
