#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.js";

export function standaloneVersion(): string {
  const directory = dirname(fileURLToPath(import.meta.url));
  const published = join(directory, "package.json");
  const manifest = existsSync(published) ? published : join(directory, "..", "package.json");
  const data: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  if (
    typeof data !== "object" ||
    data === null ||
    !("version" in data) ||
    typeof data.version !== "string"
  )
    throw new Error("Missing the Ask Human package version.");
  return data.version;
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), standaloneVersion(), {
    input: process.stdin,
    output: process.stdout,
    diagnostic: process.stderr,
  });
}
