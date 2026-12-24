/** A diff as `git apply` takes it: it refuses a patch whose last line does not end. */
export function patchText(diff: string): string {
  return diff.endsWith("\n") ? diff : `${diff}\n`;
}

/**
 * One file's bare hunks with the header a whole patch has. A file that was added or removed has no
 * other side: without that header `git apply` refuses the first and leaves the second empty.
 */
export function fileDiff(path: string, hunks: string, status?: string): string {
  const header = [`diff --git a/${path} b/${path}`];
  if (status === "added") header.push("new file mode 100644");
  if (status === "removed") header.push("deleted file mode 100644");
  header.push(
    status === "added" ? "--- /dev/null" : `--- a/${path}`,
    status === "removed" ? "+++ /dev/null" : `+++ b/${path}`,
  );
  return `${header.join("\n")}\n${hunks}`;
}
