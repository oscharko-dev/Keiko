/** Retire each server registration before deleting its workspace, even after earlier failures. */
export async function cleanChatProjects(
  roots: readonly string[],
  unregister: (root: string) => Promise<void>,
  remove: (root: string) => void,
): Promise<void> {
  const failures: unknown[] = [];
  for (const root of roots) {
    try {
      await unregister(root);
    } catch (error) {
      failures.push(error);
    }
    try {
      remove(root);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Chat project cleanup failed");
}
