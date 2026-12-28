// What the package scripts of a workspace were at one moment, and whether a check that ran later
// still ran the same ones. A script counts with everything it runs: its pre and post scripts and the
// scripts its body calls, each in the package it runs in. An unrelated script never counts, and a
// package that is not known claims nothing.

import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import {
  PACKAGE_DISCOVERY_LIMITS,
  isMissingPackageEntry,
  packageFolders,
  packageScripts,
  probePackageManifest,
  searchedForPackages,
  type PackageDiscoveryLimits,
  type PackageManifestPresence,
  type Probe as PackageProbe,
} from "./package-dir.js";
import {
  conditionalScriptRuns,
  packageScriptCalls,
  UNKNOWN_RUN,
  type PackageScriptRun,
} from "./packageScriptCalls.js";

type Scripts = Readonly<Record<string, string>>;

export type PackageScriptChange = "changed" | "unchanged" | "unknown";

export interface PackageScriptBaseline {
  /** Reads package.json as it is now. One changed script is enough for `changed`. */
  readonly changeOf: (
    runs: readonly PackageScriptRun[],
    reportProbeFailure?: (error: unknown) => void,
  ) => PackageScriptChange;
}

// Read once, before the run starts, so the search stays short: packages lie near the root. What it
// does not reach is `unknown` later, never `unchanged`.
const BASELINE_LIMITS: PackageDiscoveryLimits = Object.freeze({
  ...PACKAGE_DISCOVERY_LIMITS,
  maxDepth: 5,
  maxDirectories: 2_000,
  maxCandidates: 200,
});

export function takePackageScriptBaseline(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  limits: PackageDiscoveryLimits = BASELINE_LIMITS,
  reportBaselineFailure?: (error: unknown) => void,
): PackageScriptBaseline {
  // What is not there is an ordinary unknown; only what cannot be read is a failure.
  // One report a baseline: the search meets the same folder several times.
  let reported = false;
  const onFailure = (error: unknown): void => {
    if (reported || isMissingPackageEntry(error)) return;
    reported = true;
    reportBaselineFailure?.(error);
  };
  const { folders, complete } = packageFolders(workspace, fs, limits, onFailure);
  const atStartProbe = { workspace, fs, onFailure };
  const rootAtStart = probePackageManifest(atStartProbe, "");
  const before = new Map(["", ...folders].map((folder) => [folder, tableOf(atStartProbe, folder)]));
  // A package a complete search did not find is new, and so are its scripts.
  const atStart = (home: string): Scripts | undefined =>
    before.has(home) || !complete || !searchedForPackages(home) ? before.get(home) : {};
  return {
    changeOf: (runs, reportProbeFailure): PackageScriptChange => {
      const probe = { workspace, fs, onFailure: reportProbeFailure };
      const manifestIn = once((folder: string) => probePackageManifest(probe, folder));
      const tables = once((home: string) =>
        tablesOf(atStart(home), tableOf(probe, home, manifestIn(home))),
      );
      // Without a root package.json, then and now, the manager takes one above the workspace.
      const homeOf = once((folder: string | undefined) => {
        const home = packageOf(probe, folder, manifestIn);
        const above = home === "" && rootAtStart === "absent" && manifestIn("") === "absent";
        return above ? undefined : home;
      });
      return changeOfRuns(runs, workspace.root, tables, homeOf);
    },
  };
}

function tableOf(
  probe: PackageProbe,
  home: string,
  presence = probePackageManifest(probe, home),
): Scripts | undefined {
  if (presence === "absent") return {};
  return presence === "present"
    ? packageScripts(probe.workspace, probe.fs, home, probe.onFailure)
    : undefined;
}

/** The scripts of one package when the run started, and as they are now. */
interface Tables {
  readonly first: Scripts;
  readonly last: Scripts;
  /** The names of both, which a `*` is compared with. */
  readonly names: readonly string[];
}

function tablesOf(first: Scripts | undefined, last: Scripts | undefined): Tables | undefined {
  if (first === undefined || last === undefined) return undefined;
  return { first, last, names: [...Object.keys(first), ...Object.keys(last)] };
}

/** `read` for one comparison: it asks the disk once for each folder, however many calls name it. */
function once<K, V>(read: (key: K) => V): (key: K) => V {
  const known = new Map<K, { readonly value: V }>();
  return (key) => {
    const entry = known.get(key) ?? { value: read(key) };
    known.set(key, entry);
    return entry.value;
  };
}

/**
 * What one comparison reads: characters of script text, and names it compares with a `*`. It runs in
 * the server's one thread, and scripts that call each other could otherwise add up to every
 * package.json of the workspace. All the scripts of a large monorepo's root stay well below it.
 */
const MAX_COMPARISON_READS = 65_536;

/** What is too much now is left out alone: a shorter script behind it may still prove a change. */
function readBudget(): (count: number) => boolean {
  let left = MAX_COMPARISON_READS;
  return (count) => {
    if (count > left) return false;
    left -= count;
    return true;
  };
}

function changeOfRuns(
  runs: readonly PackageScriptRun[],
  workspaceRoot: string,
  tablesIn: (home: string) => Tables | undefined,
  homeOf: (folder: string | undefined) => string | undefined,
): PackageScriptChange {
  const seen = new Set<string>();
  const open = [...runs];
  let unknown = false;
  const mayRead = readBudget();
  // A script starts in the folder of its package.
  const callsOf = (home: string, body = ""): readonly PackageScriptRun[] =>
    mayRead(body.length) ? packageScriptCalls(body, workspaceRoot, home) : [UNKNOWN_RUN];
  for (let run = open.pop(); run !== undefined; run = open.pop()) {
    const home = homeOf(run.folder);
    const tables = home === undefined ? undefined : tablesIn(home);
    if (home === undefined || tables === undefined || !mayRead(namesRead(run.script, tables))) {
      unknown = true;
      continue;
    }
    const change = compareScriptParts(run, home, tables, seen, (body, conditional) => {
      const nested = callsOf(home, body);
      open.push(...(conditional ? conditionalScriptRuns(nested) : nested));
    });
    if (change === "changed") return change;
    unknown ||= change === "unknown";
  }
  return unknown ? "unknown" : "unchanged";
}

function compareScriptParts(
  run: PackageScriptRun,
  home: string,
  tables: Tables,
  seen: Set<string>,
  follow: (body: string | undefined, conditional: boolean) => void,
): PackageScriptChange {
  // The definition was read after the check. A missing optional script may have disappeared
  // during the run, and npm can also give start an implicit command.
  if (run.ifPresent === true && bodyOf(tables.last, run.script) === undefined) return "unknown";
  // Without a restart script `npm restart` runs stop and start, which the call does not name.
  let unknown = run.script === "restart" && !hasRestart(tables);
  for (const { name, conditional } of partsOf(run, tables)) {
    const key = `${home}\0${name}\0${conditional ? "possible" : "known"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const body = bodyOf(tables.last, name);
    if (body !== bodyOf(tables.first, name)) {
      if (!conditional) return "changed";
      unknown = true;
    }
    follow(body, conditional);
  }
  return unknown ? "unknown" : "unchanged";
}

/**
 * The folder whose package.json a package manager started in `folder` uses: its own, or the next one
 * above it, up to the workspace root. Links are followed first, as the manager's own working
 * directory is the real folder. A folder that does not exist is not known.
 */
function packageOf(
  { workspace, fs, onFailure }: PackageProbe,
  folder: string | undefined,
  manifestIn: (folder: string) => PackageManifestPresence,
): string | undefined {
  if (folder === undefined) return undefined;
  let current = realFolder(workspace, fs, folder, onFailure);
  while (current !== undefined && current !== "") {
    const presence = manifestIn(current);
    if (presence !== "absent") return presence === "present" ? current : undefined;
    const parent = posix.dirname(current);
    current = parent === "." ? "" : parent;
  }
  return current;
}

function realFolder(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  folder: string,
  reportProbeFailure: ((error: unknown) => void) | undefined,
): string | undefined {
  let root: string | undefined;
  try {
    root = fs.realPath(workspace.root);
    if (folder === "") return "";
    const below = relative(root, fs.realPath(join(workspace.root, folder)));
    const path = below.split(sep).join("/");
    return path === ".." || path.startsWith("../") || isAbsolute(path) ? undefined : path;
  } catch (error) {
    // An absent named folder is an ordinary unknown. The workspace root must remain readable.
    if (root === undefined || !isMissingPackageEntry(error)) reportProbeFailure?.(error);
    return undefined;
  }
}

function hasRestart({ names }: Tables): boolean {
  return names.includes("restart");
}

// A script may be named like a member every object inherits.
function bodyOf(scripts: Scripts, name: string): string | undefined {
  return Object.hasOwn(scripts, name) ? scripts[name] : undefined;
}

function namesRead(script: string, { names }: Tables): number {
  return script.includes("*") ? names.length : 0;
}

/** The scripts a call names, each with its pre and post script. */
function partsOf(
  { script, mainOnly, conditional, conditionalLifecycle }: PackageScriptRun,
  { names: all }: Tables,
): readonly { readonly name: string; readonly conditional: boolean }[] {
  const start = script.indexOf("*");
  const prefix = script.slice(0, Math.max(start, 0));
  const across = script.endsWith("**");
  const names =
    start === -1
      ? [script]
      : all.filter(
          (name) => name.startsWith(prefix) && (across || !name.slice(start).includes(":")),
        );
  const lifecycleMaySkip = conditional === true || conditionalLifecycle === true;
  return names.flatMap((name) => {
    const main = { name, conditional: conditional === true };
    return mainOnly === true
      ? [main]
      : [
          { name: `pre${name}`, conditional: lifecycleMaySkip },
          main,
          { name: `post${name}`, conditional: lifecycleMaySkip },
        ];
  });
}
