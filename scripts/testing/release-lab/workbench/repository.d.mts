export function assertMarker(
  working: string,
  base: string,
  peer: string,
  marker: string,
  location: "local" | "worktree",
): void;
export function assertRepositoryOrigins(rows: readonly object[], paths: readonly string[]): void;
export function assertUnchangedPeer(before: unknown, after: unknown): void;
