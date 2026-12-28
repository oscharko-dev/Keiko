export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
}

/**
 * Parses `pid ppid command` lines, as `ps` and a PowerShell listing print them. PowerShell ends a
 * line with CRLF.
 */
export function parseProcessListing(
  stdout: string,
): readonly (ProcessEntry & { readonly command: string })[] {
  return stdout.split(/\r?\n/u).flatMap((line) => {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line) ?? [];
    if (command === undefined) return [];
    const processId = Number(pid);
    const parentId = Number(ppid);
    if (!Number.isSafeInteger(processId) || !Number.isSafeInteger(parentId)) return [];
    return [{ pid: processId, ppid: parentId, command }];
  });
}
