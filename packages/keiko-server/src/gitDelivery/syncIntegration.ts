// How a pull joins the commits its fetch brought in, once the fetch is done: Git is handed the
// local remote-tracking branch the fetch updated, never the remote again. The integration runs with
// the person's own Git configuration and hooks off, never overwrites a file Git ignores, and a
// rebase keeps Git's fork-point detection, so a commit the remote removed after the branch pulled it
// is not replayed (#4659 review).
import { gitOperationInProgressKind } from "@oscharko-dev/keiko-workspace/internal/git-index";
import {
  GIT_BASE_ARGS,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import type { PullJoinWitness } from "./syncPullRecovery.js";

/** How a pull joins the branch: a fast-forward only, a merge commit, or a rebase of the commits. */
export type PullIntegration = "fast-forward" | "merge" | "rebase";

const REMOTES = "refs/remotes/";

// A full remote-tracking ref Git can be given by name: never an option, a pattern or a refspec.
const TRACKING_REF = /^refs\/remotes\/[^\s:*?[\\^~-][^\s:*?[\\^~]*$/u;

/** The remote-tracking ref an upstream (`origin/main`) names, or none when it is not a safe one. */
export function trackingRef(upstream: string | undefined): string | undefined {
  if (upstream === undefined || upstream === "") return undefined;
  const ref = `${REMOTES}${upstream}`;
  return TRACKING_REF.test(ref) && !ref.includes("..") && !ref.endsWith("/") ? ref : undefined;
}

// What Git prints when a file it does not track would be overwritten; with `--no-overwrite-ignore`
// that includes a file `.gitignore` names.
export const UNTRACKED_OVERWRITE_PHRASE = "untracked working tree files would be overwritten";

/** The flags of a merge; its commit message is Git's own wording for a remote-tracking branch. */
function mergeFlags(integration: "fast-forward" | "merge", tracking: string): readonly string[] {
  // `--no-stat`: the diffstat of a large join would fill the output cap and turn a finished join
  // into a stop that only looks like a failure.
  if (integration === "fast-forward") return ["--ff-only", "--no-stat"];
  // `--no-autostash`: a person's `merge.autostash` would stash their changes, merge, and reapply
  // them over the merge's own conflict markers, which a pull must not report as a success.
  const name = tracking.startsWith(REMOTES) ? tracking.slice(REMOTES.length) : tracking;
  return [
    "--ff",
    "--no-edit",
    "--no-stat",
    "--no-autostash",
    "-m",
    `Merge remote-tracking branch '${name}'`,
  ];
}

// What a join says when a merge or rebase of the person's is already in progress: Keiko starts none.
const OPERATION_REFUSAL = "error: a merge or rebase is already in progress";

function refusal(stderr: string): GitProcessResult {
  return { exitCode: 1, signal: null, stdout: "", stderr, truncated: false };
}

const UNREADABLE: GitProcessResult = {
  exitCode: 128,
  signal: null,
  stdout: "",
  stderr: "",
  truncated: false,
};

/**
 * Whether `result` is the stop made because the ignored-file read before a merge or rebase was not
 * whole, so the caller can record that stage rather than a generic Git failure.
 */
export function ignoredFileCheckUnavailable(result: GitProcessResult): boolean {
  return result === UNREADABLE;
}

function git(options: GitProcessOptions, ...args: string[]): readonly string[] {
  return [...GIT_BASE_ARGS, "-C", options.cwd, ...args];
}

function bounded(options: GitProcessOptions): GitProcessOptions {
  return { ...options, maxBytes: 1_048_576, expectedExitCodes: [0, 1] };
}

/**
 * What a listing of paths (the ignored files, the incoming files) may hold. It protects memory only:
 * a repository with tens of thousands of ignored build products beside its sources is healthy work,
 * and a 1 MiB cap ended every merge or rebase pull there. A listing beyond it still fails closed.
 */
export const PATH_LISTING_MAX_BYTES = 32 * 1024 * 1024;

function listed(options: GitProcessOptions): GitProcessOptions {
  return { ...options, maxBytes: PATH_LISTING_MAX_BYTES, expectedExitCodes: [0, 1] };
}

// Every path is named from the top of the repository (`--full-name`, the `:/` pathspec), as `diff`
// names its own, so a pull from a subdirectory compares like with like and sees the whole tree.
const IGNORED_LISTING = [
  "ls-files",
  "-z",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
  "--full-name",
  "--",
  ":/",
];

/** What the ignored-file listing holds, indexed so each incoming path is met by lookups alone. */
interface IgnoredIndex {
  /** Ignored files, and ignored directories listed whole, as paths without a trailing slash. */
  readonly entries: ReadonlySet<string>;
  /**
   * The ignored directories listed whole (`.idea/`), each with the name Git printed for it: their
   * content is not read one by one.
   */
  readonly wholeDirectories: ReadonlyMap<string, string>;
  /** Every directory that has an ignored file or directory somewhere below it. */
  readonly parents: ReadonlySet<string>;
}

/**
 * How a path is compared when `core.ignorecase` is on: composed, then mapped through upper and
 * lower case, so every two names a case-insensitive file system (APFS, NTFS) stores as one file
 * compare equal, `Übergabe.env` and `übergabe.env` as much as `Local.cfg` and `local.cfg`. The
 * mapping is coarser than either file system (`ß` meets `ss`), which can only stop a join, never
 * let one write over a file. Git's own `icase` cannot stand in for it: it folds ASCII letters only.
 */
const foldCase = (path: string): string =>
  path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
const samePath = (path: string): string => path;

function indexIgnored(listing: string, fold: (path: string) => string): IgnoredIndex {
  const entries = new Set<string>();
  const wholeDirectories = new Map<string, string>();
  const parents = new Set<string>();
  for (const raw of listing.split("\0")) {
    if (raw.length === 0) continue;
    const whole = raw.endsWith("/");
    const name = whole ? raw.slice(0, -1) : raw;
    const entry = fold(name);
    entries.add(entry);
    if (whole) wholeDirectories.set(entry, name);
    for (let cut = entry.lastIndexOf("/"); cut > 0; cut = entry.lastIndexOf("/", cut - 1))
      parents.add(entry.slice(0, cut));
  }
  return { entries, wholeDirectories, parents };
}

/** How an incoming path meets what is ignored: not at all, for certain, or only if a file exists. */
type Meeting = "clear" | "in-the-way" | "inside-ignored-directory";

/**
 * Where an incoming file would be written: an ignored file or directory at that path, ignored files
 * below it (a directory the file would replace) or an ignored file at one of its parents (which a
 * directory would replace) are in the way. An ignored directory that merely contains it is not: the
 * file is written into it, and only an ignored file of that very name would be overwritten.
 */
function meetIgnored(path: string, ignored: IgnoredIndex): Meeting {
  if (ignored.entries.has(path) || ignored.parents.has(path)) return "in-the-way";
  let inside = false;
  for (let cut = path.indexOf("/"); cut > 0; cut = path.indexOf("/", cut + 1)) {
    const parent = path.slice(0, cut);
    if (ignored.entries.has(parent)) {
      if (!ignored.wholeDirectories.has(parent)) return "in-the-way";
      inside = true;
    }
  }
  return inside ? "inside-ignored-directory" : "clear";
}

/** How many paths one exact existence check names; Git's argument list stays far below its limit. */
const EXACT_CHECK_CHUNK = 200;

/**
 * Whether an ignored file exists at any of these exact paths, each below an ignored directory that
 * was listed whole, when Git compares names byte for byte. Undefined when a read is not whole.
 */
async function ignoredFileExists(
  run: GitProcessRunner,
  paths: readonly string[],
  options: GitProcessOptions,
): Promise<boolean | undefined> {
  for (let from = 0; from < paths.length; from += EXACT_CHECK_CHUNK) {
    const chunk = paths
      .slice(from, from + EXACT_CHECK_CHUNK)
      .map((path) => `:(top,literal)${path}`);
    // The chunks are read one after another: the first hit ends the check.
    const found = await run(
      git(
        options,
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--full-name",
        "--",
        ...chunk,
      ),
      listed(options),
    );
    if (found.exitCode !== 0 || found.truncated) return undefined;
    if (found.stdout.length > 0) return true;
  }
  return false;
}

/** The name Git printed for the ignored directory, listed whole, that holds `path` (folded). */
function wholeDirectoryOf(path: string, ignored: IgnoredIndex): string | undefined {
  for (let cut = path.indexOf("/"); cut > 0; cut = path.indexOf("/", cut + 1)) {
    const name = ignored.wholeDirectories.get(path.slice(0, cut));
    if (name !== undefined) return name;
  }
  return undefined;
}

/**
 * Whether an ignored file exists at any of these paths, each below an ignored directory listed
 * whole, when `core.ignorecase` is on: each such directory's ignored files are listed under the
 * name Git printed for it and met by `foldCase`, so a name differing in a non-ASCII letter's case
 * (`Ärzte.env`, `ärzte.env`) is found as well. Undefined when a read is not whole.
 */
async function ignoredFileExistsFolded(
  run: GitProcessRunner,
  paths: readonly string[],
  ignored: IgnoredIndex,
  options: GitProcessOptions,
): Promise<boolean | undefined> {
  const wanted = new Map<string, Set<string>>();
  for (const path of paths) {
    const folded = foldCase(path);
    const directory = wholeDirectoryOf(folded, ignored);
    if (directory === undefined) return undefined;
    const names = wanted.get(directory) ?? new Set<string>();
    wanted.set(directory, names);
    names.add(folded);
  }
  for (const [directory, names] of wanted) {
    // One directory after another: the first hit ends the check.
    const found = await run(
      git(
        options,
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--full-name",
        "--",
        `:(top,literal)${directory}/`,
      ),
      listed(options),
    );
    if (found.exitCode !== 0 || found.truncated) return undefined;
    if (found.stdout.split("\0").some((name) => names.has(foldCase(name)))) return true;
  }
  return false;
}

/**
 * What a join may need beyond the runner that writes the checkout: the pull's own witness, and a
 * read runner for the two reads the write runner does not allow (`config`, `log`).
 */
export interface JoinContext {
  readonly witness?: PullJoinWitness | undefined;
  readonly read?: GitProcessRunner | undefined;
}

/**
 * The pathspecs, in groups Git is handed one at a time, that select among the incoming files only
 * those that can meet what is ignored: a path at or below an ignored entry, and a path that is
 * exactly a directory holding one (its own pathspec, everything below it excluded). The parents
 * are grouped by depth, so no exclusion of one parent hides another. The reads then grow with what
 * meets the ignored files, never with how many files arrive (#4659 review). Only where Git compares
 * names byte for byte, as `meetIgnored` then does: with `core.ignorecase`, see `EVERY_INCOMING_PATH`.
 */
function meetingPathspecs(ignored: IgnoredIndex): readonly string[][] {
  const literal = ":(top,literal)";
  const below = ":(top,exclude,literal)";
  const groups: string[][] = [];
  const entries = [...ignored.entries].map((entry) => `${literal}${entry}`);
  for (let from = 0; from < entries.length; from += EXACT_CHECK_CHUNK)
    groups.push(entries.slice(from, from + EXACT_CHECK_CHUNK));
  const byDepth = new Map<number, string[]>();
  for (const parent of ignored.parents) {
    const depth = parent.split("/").length;
    const specs = byDepth.get(depth) ?? [];
    byDepth.set(depth, specs);
    specs.push(`${literal}${parent}`, `${below}${parent}/`);
  }
  for (const specs of byDepth.values())
    for (let from = 0; from < specs.length; from += EXACT_CHECK_CHUNK)
      groups.push(specs.slice(from, from + EXACT_CHECK_CHUNK));
  return groups;
}

/**
 * With `core.ignorecase`, every incoming path is read and met by `foldCase`: Git's `icase` folds
 * ASCII letters only, so a pathspec would pass over `Übergabe.env` when `übergabe.env` is ignored,
 * and over a name a file system folds to ASCII (`ſecret.env`). The read stays bounded by
 * `PATH_LISTING_MAX_BYTES`; beyond it the join does not run (#4659 review).
 */
const EVERY_INCOMING_PATH: readonly string[][] = [[":/"]];

/**
 * The files a rebase writes that HEAD does not hold, among those the pathspecs select: the
 * upstream's additions and the replayed commits'.
 */
async function incomingPaths(
  run: GitProcessRunner,
  tracking: string,
  replayed: boolean,
  options: GitProcessOptions,
  read: GitProcessRunner,
  pathspecs: readonly string[],
): Promise<readonly string[] | undefined> {
  const added = await run(
    git(
      options,
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      "-z",
      "HEAD",
      tracking,
      "--",
      ...pathspecs,
    ),
    listed(options),
  );
  if (added.exitCode !== 0 || added.truncated) return undefined;
  const paths = added.stdout.split("\0").filter((path) => path.length > 0);
  if (!replayed) return paths;
  // Each commit the rebase replays writes what it adds again, also a file a later commit stopped
  // tracking: HEAD no longer lists it, yet an ignored file of that name is overwritten or removed.
  const own = await read(
    git(
      options,
      "log",
      // A person's `log.showSignature` would print each signed commit's verification ahead of its
      // paths, and the list would no longer name the files the rebase writes.
      "--no-show-signature",
      "--no-renames",
      "--no-merges",
      "--diff-filter=A",
      "--name-only",
      "-z",
      "--format=",
      "--end-of-options",
      `${tracking}..HEAD`,
      "--",
      ...pathspecs,
    ),
    listed(options),
  );
  if (own.exitCode !== 0 || own.truncated) return undefined;
  return [...paths, ...own.stdout.split("\0").filter((path) => path.length > 0)];
}

/** The incoming files that can meet an ignored one, read group by group; undefined when one is not whole. */
async function meetingIncoming(
  run: GitProcessRunner,
  tracking: string,
  replayed: boolean,
  options: GitProcessOptions,
  read: GitProcessRunner,
  groups: readonly string[][],
): Promise<readonly string[] | undefined> {
  const incoming: string[] = [];
  // One group after another: each read stays small, and the processes never pile up.
  for (const pathspecs of groups) {
    const paths = await incomingPaths(run, tracking, replayed, options, read, pathspecs);
    if (paths === undefined) return undefined;
    incoming.push(...paths);
  }
  return incoming;
}

/** Whether `core.ignorecase` is on, so a path differing only in case is the same file. */
async function ignoresCase(
  read: GitProcessRunner,
  options: GitProcessOptions,
): Promise<boolean | undefined> {
  const result = await read(
    git(options, "config", "--type=bool", "--get", "core.ignorecase"),
    bounded(options),
  );
  if (result.truncated || result.exitCode === null || result.exitCode > 1) return undefined;
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

/** What the incoming files meet in an ignored-file listing: a certain collision, or paths to check. */
export interface IncomingMeeting {
  readonly inTheWay: boolean;
  /** Incoming paths below an ignored directory listed whole: in the way only if that file exists. */
  readonly inside: readonly string[];
}

/** Meets every incoming path with the listing by lookups, so the work grows with their sum. */
export function meetIncoming(
  incoming: readonly string[],
  listing: string,
  ignoreCase: boolean,
): IncomingMeeting {
  const fold = ignoreCase ? foldCase : samePath;
  return meetIgnoredIndex(incoming, indexIgnored(listing, fold), fold);
}

/**
 * How names are met: byte for byte, or, with `core.ignorecase`, folded as a case-insensitive file
 * system stores them. Each way also says which incoming paths to read and how to find a file inside
 * an ignored directory listed whole.
 */
interface NameComparison {
  readonly fold: (path: string) => string;
  readonly incomingGroups: (ignored: IgnoredIndex) => readonly string[][];
  readonly insideExists: (
    run: GitProcessRunner,
    inside: readonly string[],
    ignored: IgnoredIndex,
    options: GitProcessOptions,
  ) => Promise<boolean | undefined>;
}

const BYTE_EXACT_NAMES: NameComparison = {
  fold: samePath,
  incomingGroups: meetingPathspecs,
  insideExists: (run, inside, _ignored, options) => ignoredFileExists(run, inside, options),
};

const CASE_FOLDED_NAMES: NameComparison = {
  fold: foldCase,
  incomingGroups: () => EVERY_INCOMING_PATH,
  insideExists: ignoredFileExistsFolded,
};

function meetIgnoredIndex(
  incoming: readonly string[],
  ignored: IgnoredIndex,
  fold: (path: string) => string,
): IncomingMeeting {
  const inside: string[] = [];
  for (const path of incoming) {
    const meeting = meetIgnored(fold(path), ignored);
    if (meeting === "in-the-way") return { inTheWay: true, inside: [] };
    if (meeting === "inside-ignored-directory") inside.push(path);
  }
  return { inTheWay: false, inside };
}

/**
 * A rebase or merge cannot be told to keep ignored files, so what it would write is read first: the
 * files the tracking branch has that HEAD has not (and, for a rebase, the files the replayed commits
 * add), against the ignored files present. Undefined when a read is not whole; the join then does
 * not run.
 */
async function ignoredFileInTheWay(
  run: GitProcessRunner,
  tracking: string,
  replayed: boolean,
  options: GitProcessOptions,
  read: GitProcessRunner,
): Promise<boolean | undefined> {
  const ignoreCase = await ignoresCase(read, options);
  if (ignoreCase === undefined) return undefined;
  const listing = await run(git(options, ...IGNORED_LISTING), listed(options));
  if (listing.exitCode !== 0 || listing.truncated) return undefined;
  const names = ignoreCase ? CASE_FOLDED_NAMES : BYTE_EXACT_NAMES;
  const ignored = indexIgnored(listing.stdout, names.fold);
  if (ignored.entries.size === 0) return false;
  const groups = names.incomingGroups(ignored);
  const incoming = await meetingIncoming(run, tracking, replayed, options, read, groups);
  if (incoming === undefined) return undefined;
  const meeting = meetIgnoredIndex(incoming, ignored, names.fold);
  if (meeting.inTheWay) return true;
  if (meeting.inside.length === 0) return false;
  return names.insideExists(run, meeting.inside, ignored, options);
}

/**
 * Whether moving the checkout to `target` (a switch or a fast-forward) writes a file over an ignored
 * file present now. Undefined when a read is not whole.
 */
export function ignoredFileWouldBeWritten(
  run: GitProcessRunner,
  target: string,
  options: GitProcessOptions,
): Promise<boolean | undefined> {
  return ignoredFileInTheWay(run, target, false, options, run);
}

/**
 * Whether the join may start now: no merge, rebase, cherry-pick or revert is in progress. Recorded
 * on the witness, so a recovery undoes only what a join that started here created.
 */
async function mayJoin(
  options: GitProcessOptions,
  witness: PullJoinWitness | undefined,
): Promise<boolean> {
  if (witness === undefined) return true;
  return witness.beforeJoin(
    async () => (await gitOperationInProgressKind(options.cwd)) !== undefined,
  );
}

/**
 * The time a join gets, whatever is left of the pull's own bound: a merge or rebase killed while it
 * writes the checkout leaves half the incoming files untracked behind it. A hung Git still ends.
 */
export const JOIN_TIMEOUT_MS = 600_000;

/**
 * What a join runs with: the time it needs, and the person's own cancel only. The transport
 * deadline (`joinAbortSignal`, set where it was merged into `abortSignal`) bounds the network phase;
 * a join it killed would leave half the incoming files behind.
 */
function joinProcessOptions(options: GitProcessOptions): GitProcessOptions {
  const timeoutMs = Math.max(options.timeoutMs, JOIN_TIMEOUT_MS);
  if (!("joinAbortSignal" in options)) return { ...options, timeoutMs };
  return { ...options, timeoutMs, abortSignal: personsCancel(options) };
}

/** The person's own cancel of a pull, set apart from the transport deadline; none when not set. */
export function personsCancel(options: GitProcessOptions): AbortSignal | undefined {
  const signal = (options as { readonly joinAbortSignal?: unknown }).joinAbortSignal;
  return signal instanceof AbortSignal ? signal : undefined;
}

/**
 * The stop a join makes when HEAD is no longer the branch the pull was reviewed for: the fetch ran
 * for that branch, so joining another one would rewrite a branch nobody reviewed.
 */
const HEAD_CHANGED = refusal("");

/** Whether `result` is the stop made because HEAD left the reviewed branch before the join. */
export function headChangedBeforeJoin(result: GitProcessResult): boolean {
  return result === HEAD_CHANGED;
}

function headChanged(context: JoinContext): GitProcessResult {
  context.witness?.headChanged?.();
  return HEAD_CHANGED;
}

/** Whether HEAD is still the branch the pull was reviewed for; true when no branch was recorded. */
async function headIsReviewed(
  run: GitProcessRunner,
  options: GitProcessOptions,
  context: JoinContext,
): Promise<boolean> {
  const reviewed = context.witness?.reviewedBranch;
  if (reviewed === undefined) return true;
  const head = await (context.read ?? run)(
    git(options, "symbolic-ref", "--quiet", "HEAD"),
    bounded(options),
  );
  // The full ref: `--short` prints `heads/<name>` when a tag carries the branch's name.
  return head.exitCode === 0 && !head.truncated && head.stdout.trim() === `refs/heads/${reviewed}`;
}

/** What a join says when an ignored file is in the way: only Keiko's own check says it. */
export const IGNORED_FILE_IN_THE_WAY = "an ignored file is in the way";

function ignoredRefusal(what: "merge" | "rebase"): GitProcessResult {
  return refusal(
    `error: ${IGNORED_FILE_IN_THE_WAY}: the following ${UNTRACKED_OVERWRITE_PHRASE} by ${what}`,
  );
}

/**
 * Reads what a merge or rebase would write against the ignored files present, and that no operation
 * of the person's is in progress. A refusal result stops the join; undefined lets it run.
 */
async function joinRefusal(
  run: GitProcessRunner,
  integration: "merge" | "rebase",
  tracking: string,
  options: GitProcessOptions,
  context: JoinContext,
): Promise<GitProcessResult | undefined> {
  const replayed = integration === "rebase";
  const inTheWay = await ignoredFileInTheWay(run, tracking, replayed, options, context.read ?? run);
  if (inTheWay === undefined) return UNREADABLE;
  if (inTheWay) return ignoredRefusal(integration);
  if (!(await mayJoin(options, context.witness))) return refusal(OPERATION_REFUSAL);
  // The reads above take seconds on a large repository, so HEAD is read again immediately before the
  // join spawns: a branch the person switched to meanwhile must not receive the merge commit.
  if (await headIsReviewed(run, options, context)) return undefined;
  context.witness?.refusedToStart();
  return headChanged(context);
}

/**
 * What Git's own refusal of a fast-forward means. With `--no-overwrite-ignore` Git stops for a file
 * it does not track as well as for one it ignores, and says the same words; only when an ignored
 * file is among what comes in is the stop reported as one.
 */
async function toldApart(
  run: GitProcessRunner,
  tracking: string,
  options: GitProcessOptions,
  context: JoinContext,
  stopped: GitProcessResult,
): Promise<GitProcessResult> {
  if (!stopped.stderr.toLowerCase().includes(UNTRACKED_OVERWRITE_PHRASE)) return stopped;
  const inTheWay = await ignoredFileInTheWay(run, tracking, false, options, context.read ?? run);
  return inTheWay === true ? ignoredRefusal("merge") : stopped;
}

/**
 * Joins the fetched tracking branch into the checked-out branch the way the card said. `run` is a
 * runner for the person's checkout with hooks off.
 */
export async function integrateTracking(
  run: GitProcessRunner,
  integration: PullIntegration,
  tracking: string,
  options: GitProcessOptions,
  context: JoinContext = {},
): Promise<GitProcessResult> {
  const joinOptions = joinProcessOptions(options);
  if (!(await headIsReviewed(run, joinOptions, context))) return headChanged(context);
  if (integration !== "fast-forward") {
    // Git's merge machinery replaces an ignored file when it merges rather than fast-forwards, and a
    // rebase cannot be told to keep one, so what the join would write is read first.
    const refused = await joinRefusal(run, integration, tracking, joinOptions, context);
    if (refused !== undefined) return refused;
  }
  // Git's own pull rebases from the fork point of the tracking branch's reflog, so a commit the
  // remote removed after this branch pulled it is not replayed.
  const args =
    integration === "rebase"
      ? ["rebase", "--fork-point", "--no-autostash", "--no-stat", "--end-of-options", tracking]
      : [
          "merge",
          "--no-overwrite-ignore",
          ...mergeFlags(integration, tracking),
          "--end-of-options",
          tracking,
        ];
  const joined = await run(git(joinOptions, ...args), joinOptions);
  if (integration === "fast-forward") return toldApart(run, tracking, joinOptions, context, joined);
  // Git refuses to start a merge or rebase while another is in progress. One the person began
  // between the check and this join is theirs, so the recovery must not undo it.
  if (refusedToStart(joined)) context.witness?.refusedToStart();
  return joined;
}

/** The exit code of a Git command that stopped with `die()`. */
const GIT_DIED = 128;

// Git's own words (LC_ALL=C) when it refuses to start a merge or rebase because another operation is
// in progress. Exit 128 alone proves nothing: a merge whose commit cannot be signed also ends with
// 128, after it wrote the index, and that merge is Keiko's to undo.
const OPERATION_IN_PROGRESS_REFUSALS = [
  "Exiting because of an unresolved conflict.",
  "(MERGE_HEAD exists)",
  "(CHERRY_PICK_HEAD exists)",
  "there is already a rebase-merge directory",
  "there is already a rebase-apply directory",
] as const;

function refusedToStart(joined: GitProcessResult): boolean {
  return (
    joined.exitCode === GIT_DIED &&
    OPERATION_IN_PROGRESS_REFUSALS.some((phrase) => joined.stderr.includes(phrase))
  );
}
