// Typed reads of a window's persisted configuration and of its root.
import type { WindowRenderContext } from "../windows/WindowsRegistry";

export function str(cfg: Record<string, unknown>, key: string): string | undefined {
  const v = cfg[key];
  return typeof v === "string" ? v : undefined;
}

export function num(cfg: Record<string, unknown>, key: string): number | undefined {
  const value = cfg[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

export function bool(cfg: Record<string, unknown>, key: string): boolean | undefined {
  const v = cfg[key];
  return typeof v === "boolean" ? v : undefined;
}

// Issue #446 (ADR-0090) — the single root-resolution choke point for bound surfaces. When a task
// workspace is active, its managed-worktree root overrides ordinary per-window roots so a switch
// atomically retargets legacy task-bound surfaces. Windows that explicitly carry
// `rootBinding: "coding-repository"` are not task-bound: they are repository control surfaces
// opened from the central Git widget and must keep the configured repository root while a run's
// managed worktree remains internal. In unbound mode an explicit per-window root stays
// authoritative; the Workbench-wide selection is only the default for windows without one.
export function resolveBoundRoot(
  ctx: Pick<WindowRenderContext, "activeRoot" | "selectedRoot" | "linkedRoot">,
  cfgRoot: string | undefined,
): string | undefined {
  return ctx.activeRoot ?? cfgRoot ?? ctx.selectedRoot ?? ctx.linkedRoot ?? undefined;
}
