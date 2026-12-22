import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** The Mac a customer case needs: a standard account, no Keiko extension and no container program. */
export function assertMacHost(path = process.env.PATH ?? "") {
  const groups = execFileSync("/usr/bin/id", ["-Gn"], { encoding: "utf8" }).trim().split(/\s+/u);
  const extensions = execFileSync("/usr/bin/systemextensionsctl", ["list"], { encoding: "utf8" });
  if (
    process.getuid() === 0 ||
    groups.includes("admin") ||
    extensions.includes("com.oscharko.keiko.runtime-monitor")
  ) {
    throw new Error("macOS case requires a standard account and no Keiko system extension");
  }
  const found = path
    .split(delimiter)
    .flatMap((directory) => ["docker", "podman"].map((name) => join(directory, name)))
    .filter((file) => existsSync(file));
  if (found.length > 0) throw new Error("macOS case requires a machine without Docker and Podman");
}
