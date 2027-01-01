// The regular files a candidate changes against its base. A symlink, a submodule or a mode change is
// refused, so a caller never judges a change it cannot read as plain text.
import { execFileSync } from "node:child_process";
import { resolveHostExecutable } from "./host-executable.mjs";

function git(cwd, ...args) {
  return execFileSync(resolveHostExecutable("git"), args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function recordModeMatches(header) {
  const [before, after] = header.slice(1).split(" ");
  return before === after;
}

export function changedEntries(cwd, base, candidate) {
  const records = git(cwd, "diff", "--raw", "--no-renames", "-z", base, candidate, "--").split(
    "\0",
  );
  if (records.pop() !== "" || records.length % 2 !== 0) throw new Error("Invalid Git diff");
  const entries = [];
  for (let index = 0; index < records.length; index += 2) {
    const match =
      /^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ ([AMD])$/u.exec(
        records[index],
      );
    if (match?.[1] === "M" && !recordModeMatches(records[index]))
      throw new Error("mode change: " + records[index + 1]);
    if (match === null) throw new Error("Change includes a special file");
    entries.push({ status: match[1], path: records[index + 1] });
  }
  return entries;
}
