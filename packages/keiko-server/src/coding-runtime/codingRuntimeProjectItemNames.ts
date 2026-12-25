import {
  PROJECT_CONFIG_FILES,
  projectConfigItems,
  type ProjectConfigItems,
} from "./codingRuntimeRepositoryConfig.js";
import {
  compareNames,
  listDirectory,
  newTally,
  NOTICEABLE_AGENT_NAME,
  openTextScan,
  readConfigFile,
  recordFailure,
  recordRepositoryItemsAdmission,
  refuseConfig,
  RepositoryItemsStop,
  scannedState,
  SKILL_FILE_NAME,
  SOURCE_DIRECTORIES,
  type AdmissionReason,
  type CodingRuntimeRepositoryItemsInput,
  type CodingRuntimeRepositoryItemsRequest,
  type Tally,
  type TextScan,
  type WorkspaceScan,
} from "./codingRuntimeRepositoryItems.js";
import {
  REPOSITORY_ITEM_KINDS,
  repositoryAgentWithholding,
  repositoryItemNameRefusal,
  type RepositoryItemKind,
} from "./codingRuntimeRepositoryItemSanitizer.js";
import type { SecureWorkspaceNativeDirEntry } from "./secureWorkspaceTextReadProtocol.js";

/**
 * The names of the project's own agents, commands and skills, for a run whose tool profile takes
 * none of them (Windows and Linux): the person is told once what such a run leaves out. It only
 * reads, through the same secure, bounded reader as the admission of a native run, and it returns
 * names alone, so nothing of the repository can join the run through it.
 */
export interface ProjectItemName {
  readonly kind: RepositoryItemKind;
  /** A name in the notice's closed alphabet; never a path or a text. */
  readonly name: string;
}

type NamesRequest = Pick<CodingRuntimeRepositoryItemsRequest, "runId" | "signal">;

export interface CodingRuntimeProjectItemNamesPort {
  /** Never rejects and records one line; a scan that could not run names nothing. */
  readonly namesForRun: (request: NamesRequest) => Promise<readonly ProjectItemName[]>;
}

export type CodingRuntimeProjectItemNamesInput = Omit<
  CodingRuntimeRepositoryItemsInput,
  "agentModel"
>;

/** Definitions looked for per kind; the notice names no more of one kind either. */
const MAX_NAMES = 32;
/** The run waits for the names before it starts, so the lookup ends well before an admission does. */
const NAMES_TIMEOUT_MS = 5_000;

const PARTIAL_REASONS: ReadonlySet<AdmissionReason> = new Set(["deadline", "listing-unavailable"]);

interface FoundItems {
  readonly names: Readonly<Record<RepositoryItemKind, Set<string>>>;
  /** Agents a definition switches off: nobody misses them, so nothing is told. */
  readonly disabledAgents: Set<string>;
}

export function createCodingRuntimeProjectItemNamesPort(
  input: CodingRuntimeProjectItemNamesInput,
): CodingRuntimeProjectItemNamesPort {
  return { namesForRun: (request) => namesForRun(input, request) };
}

async function namesForRun(
  input: CodingRuntimeProjectItemNamesInput,
  request: NamesRequest,
): Promise<readonly ProjectItemName[]> {
  const { activityLog } = input;
  const { runId } = request;
  const tally = newTally();
  const found: FoundItems = {
    names: { agent: new Set(), command: new Set(), skill: new Set() },
    disabledAgents: new Set(),
  };
  try {
    if (!input.enabled) {
      recordRepositoryItemsAdmission(activityLog, runId, { state: "disabled" }, tally);
      return [];
    }
    // A first Windows start check has its own limit; this scan's time begins after it.
    await input.source?.warmStartCheck?.(runId, request.signal);
    await findItems(openTextScan(input, request, tally, NAMES_TIMEOUT_MS), found);
    countFound(tally, found);
    recordRepositoryItemsAdmission(activityLog, runId, { state: scannedState(tally) }, tally);
    return shownNames(found);
  } catch (error) {
    countFound(tally, found);
    // A slow read or a reader that lists no folder costs only the names behind it: what was found
    // before is still told.
    const reason = recordFailure(activityLog, request, error, tally);
    return PARTIAL_REASONS.has(reason) ? shownNames(found) : [];
  }
}

// Nothing joins the run, so the line counts every item found as refused.
function countFound(tally: Tally, { names, disabledAgents }: FoundItems): void {
  for (const name of disabledAgents) names.agent.delete(name);
  for (const kind of REPOSITORY_ITEM_KINDS) {
    tally.refused[kind] = names[kind].size;
    if (names[kind].size > 0) tally.reasons.add("items-unsupported");
  }
}

function shownNames({ names }: FoundItems): readonly ProjectItemName[] {
  return REPOSITORY_ITEM_KINDS.flatMap((kind) =>
    [...names[kind]]
      .filter((name) => NOTICEABLE_AGENT_NAME.test(name))
      .map((name) => ({ kind, name })),
  );
}

async function findItems(scan: TextScan, found: FoundItems): Promise<void> {
  for (const path of PROJECT_CONFIG_FILES) {
    const text = await readConfigFile(scan, path); // NOSONAR typescript:S9382 -- reads share the scan's stop checks and the helper's live-read limit
    if (text !== undefined) findConfigItems(scan, path, text, found);
  }
  // Nothing found here joins the run, so the port may list where the Windows reader cannot (#4974).
  const list = scan.source.listNames;
  if (list === undefined) throw new RepositoryItemsStop("listing-unavailable");
  const listable: WorkspaceScan = { ...scan, io: { list } };
  for (const kind of REPOSITORY_ITEM_KINDS) {
    for (const directory of SOURCE_DIRECTORIES[kind]) {
      await findListedItems(listable, kind, directory, found); // NOSONAR typescript:S9382 -- as above
    }
  }
}

function findConfigItems(scan: TextScan, path: string, text: string, found: FoundItems): void {
  scan.tally.configFiles += 1;
  const parsed = projectConfigItems(text, path.endsWith(".jsonc") ? "jsonc" : "json");
  if (!parsed.ok) {
    refuseConfig(scan, parsed.reason);
    return;
  }
  for (const name of parsed.disabledAgents) found.disabledAgents.add(name);
  for (const { kind, name } of definedItems(parsed)) {
    if (found.names[kind].size < MAX_NAMES) found.names[kind].add(name);
  }
}

// Mere settings of a built-in agent, such as its model or its permissions, are no definition of the
// project's own.
function definedItems(
  parsed: Extract<ProjectConfigItems, { readonly ok: true }>,
): readonly { readonly kind: "agent" | "command"; readonly name: string }[] {
  const items = parsed.items.filter(
    ({ kind, name, text }) => kind === "command" || !isReserved(name) || !text.endsWith("\n---\n"),
  );
  const refused = parsed.refused.flatMap(({ kind, name, settingsOnly }) =>
    name === undefined || (settingsOnly === true && isReserved(name)) ? [] : [{ kind, name }],
  );
  return [...items, ...refused];
}

function isReserved(name: string): boolean {
  return repositoryItemNameRefusal(name) === "reserved-name";
}

async function findListedItems(
  scan: WorkspaceScan,
  kind: RepositoryItemKind,
  directory: string,
  found: FoundItems,
): Promise<void> {
  const names = found.names[kind];
  const entries = (await listDirectory(scan, directory)) ?? [];
  for (const entry of [...entries].sort(compareNames)) {
    if (names.size >= MAX_NAMES) return;
    const name = itemName(kind, entry);
    // Another definition of an agent may switch it off, so an agent is read even when it is known.
    if (name === undefined || (kind !== "agent" && names.has(name))) continue;
    if (await isDefined(scan, kind, `${directory}/${entry.name}`, name, found)) names.add(name); // NOSONAR typescript:S9382 -- as above
  }
}

function itemName(
  kind: RepositoryItemKind,
  entry: SecureWorkspaceNativeDirEntry,
): string | undefined {
  if (entry.name.startsWith(".")) return undefined;
  // A skill is a folder or a link to one; a loose file beside the folders is none.
  if (kind === "skill" && entry.type !== "directory" && entry.name.endsWith(".md"))
    return undefined;
  if (kind === "skill") return entry.type === "file" ? undefined : entry.name;
  return entry.type !== "directory" && entry.name.endsWith(".md")
    ? entry.name.slice(0, -3)
    : undefined;
}

// A command's file is enough; a skill's folder may hold no SKILL.md, and an agent may be off.
async function isDefined(
  scan: WorkspaceScan,
  kind: RepositoryItemKind,
  path: string,
  name: string,
  found: FoundItems,
): Promise<boolean> {
  if (kind === "command") return true;
  const read = await scan.source.readText({
    relativePath: kind === "skill" ? `${path}/${SKILL_FILE_NAME}` : path,
    signal: scan.signal,
    denyListException: "repository-claude-skill",
  });
  if (!read.ok) {
    if (read.reason === "cancelled" || read.reason === "workspace-unavailable")
      throw new RepositoryItemsStop(read.reason);
    return kind === "agent" || read.reason !== "not-found";
  }
  if (kind === "skill" || repositoryAgentWithholding(read.text) !== "disabled") return true;
  found.disabledAgents.add(name);
  return false;
}
