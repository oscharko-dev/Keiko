import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import {
  REPOSITORY_ITEM_REFUSAL_REASONS,
  repositoryAgentWithholding,
  type RepositoryAgentModel,
  repositoryItemNameRefusal,
  sanitizeRepositoryItem,
  SOURCE_DIRECTORIES,
  type RepositoryItemKind,
  type RepositoryItemRefusalReason,
} from "./codingRuntimeRepositoryItemSanitizer.js";
import {
  PROJECT_CONFIG_FILES,
  projectConfigItems,
  type ProjectConfigItem,
  type ProjectConfigRefusal,
} from "./codingRuntimeRepositoryConfig.js";
import {
  exactWorkspaceRead,
  type SecureWorkspaceDirectoryEntriesRead,
  type SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import {
  SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES,
  type SecureWorkspaceNativeDirEntry,
} from "./secureWorkspaceTextReadProtocol.js";
import { CODING_RUNTIME_FAILURE_TRACE_FIELDS } from "./codingRuntimeActivityOperations.js";

/**
 * Repository agents, commands and skills as sanitized items (#3903, ADR-0137). The native profile
 * keeps the producer's whole project layer off (`OPENCODE_DISABLE_PROJECT_CONFIG`): that layer would
 * also import plugin modules before any permission is evaluated and merge a project provider above
 * Keiko's. The items that are only Markdown are admitted one by one instead. Each is read through the
 * same secure, bounded workspace read helper as the repository instructions (never a second file
 * reader), validated and re-rendered by `codingRuntimeRepositoryItemSanitizer.ts`, and written as a
 * copy into the run's private discovery directory, the configuration directory Keiko's own generated
 * plugins already load from. Nothing under the workspace is a configuration layer: `opencode.json`,
 * plugins, a skill's sibling files and `.claude/` (a tool-state path the always-on deny list refuses)
 * stay unadmitted, with one owner-approved exception: `.claude/skills/<name>/SKILL.md`, read through
 * the same helper under that named exception and nothing else of `.claude`.
 *
 * The discovery layout is the one the pinned producer reads from a configuration directory,
 * proven against the original executable: `agents/<name>.md`, `commands/<name>.md` and
 * `skills/<name>/SKILL.md`, loaded after the location is first used.
 */
export const KEIKO_CODING_REPOSITORY_ITEMS_ENABLED_ENV = "KEIKO_CODING_REPOSITORY_ITEMS_ENABLED";

/** Where each kind's copy lives inside the discovery directory. */
const DESTINATION_DIRECTORY: Readonly<Record<RepositoryItemKind, string>> = Object.freeze({
  agent: "agents",
  command: "commands",
  skill: "skills",
});
export const SKILL_FILE_NAME = "SKILL.md";
// The commands listing contract holds 64 entries and the producer's built-ins take two.
const MAX_ADMITTED: Readonly<Record<RepositoryItemKind, number>> = Object.freeze({
  agent: 16,
  command: 32,
  skill: 16,
});
const MAX_CANDIDATES: Readonly<Record<RepositoryItemKind, number>> = Object.freeze({
  agent: 32,
  command: 48,
  skill: 32,
});
const MAX_TOTAL_BYTES = 262_144;
export const ADMISSION_TIMEOUT_MS = 20_000;

const ADMISSION_STATES = ["disabled", "unavailable", "empty", "completed", "failed"] as const;
type AdmissionState = (typeof ADMISSION_STATES)[number];
const ADMISSION_REASONS = [
  "source-unavailable",
  "listing-unavailable",
  "workspace-unavailable",
  "cancelled",
  "deadline",
  "write-failed",
  "exception",
] as const;
export type AdmissionReason = (typeof ADMISSION_REASONS)[number];

const ADMISSION_ERROR_KINDS: Readonly<Record<AdmissionReason, ActivityLogErrorKind>> = {
  "source-unavailable": "unavailable",
  "listing-unavailable": "unavailable",
  "workspace-unavailable": "unavailable",
  cancelled: "cancelled",
  deadline: "timeout",
  "write-failed": "write-failed",
  exception: "internal",
};
// A scan that could not run is `unavailable`; one that ran and broke is `failed`.
const UNAVAILABLE_REASONS: ReadonlySet<AdmissionReason> = new Set([
  "source-unavailable",
  "listing-unavailable",
  "workspace-unavailable",
]);

const COUNT = { type: "integer", dataClass: "count", required: true } as const;

const CODING_RUNTIME_REPOSITORY_ITEMS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.repository-items.admitted",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeRepositoryItems.recordRepositoryItemsAdmission",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...ADMISSION_STATES],
    },
    agentAdmittedCount: COUNT,
    agentRefusedCount: COUNT,
    commandAdmittedCount: COUNT,
    commandRefusedCount: COUNT,
    skillAdmittedCount: COUNT,
    skillRefusedCount: COUNT,
    // Directories the helper could neither list nor prove absent (a link, a file, an unusable root).
    directoryFailureCount: COUNT,
    // #3903 AC2: the project's own configuration files read, and those refused whole because
    // they are malformed or unreadable.
    configFileCount: COUNT,
    configRefusedCount: COUNT,
    // Frontmatter keys dropped from the admitted copies: those that would have registered authority,
    // routed a model, switched a tool or loaded code, and every other unknown key.
    strippedAuthorityKeyCount: COUNT,
    strippedOtherKeyCount: COUNT,
    admittedByteCount: COUNT,
    // SHA-256 over the admitted copies (their destinations and content digests), so the exact set the
    // producer saw is reconstructable without a name, a path or a body in the log.
    contentSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    refusalReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 20,
      values: [...REPOSITORY_ITEM_REFUSAL_REASONS],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...ADMISSION_REASONS],
    },
    ...CODING_RUNTIME_FAILURE_TRACE_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  diagnosticWhen: [{ field: "state", values: ["unavailable", "failed"] }],
  failureClasses: ["coding-runtime-repository-items"],
  proofIds: ["coding-runtime.repository-items.admitted.emitted-line"],
  releaseImpact: "patch",
});

/**
 * Accepts the default (absent) and an explicit `true`; `false` and every other value disable the
 * admission. A typo must never admit repository-authored prompts, so unlike the neighbouring
 * `KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED` an unrecognised value fails closed to off.
 */
export function configuredCodingRuntimeRepositoryItemsEnabled(value: string | undefined): boolean {
  return value === undefined || value.trim().toLowerCase() === "true";
}

export interface AdmittedRepositoryFile {
  readonly kind: RepositoryItemKind;
  /** Relative to the discovery directory, e.g. `agents/reviewer.md`. Built only from validated names. */
  readonly relativePath: string;
  readonly content: string;
}

export interface CodingRuntimeRepositoryItemsRequest {
  readonly runId: string;
  /** The run's private configuration directory (`openCodeConfigDirectory(stateRoot)`), created. */
  readonly discoveryRoot: string;
  readonly signal?: AbortSignal | undefined;
}

export interface CodingRuntimeRepositoryItemsPort {
  /**
   * Reads, sanitizes and writes the run's repository items, and records one line either way. It never
   * rejects: a run must start without them rather than fail because of them, and a failure admits
   * nothing.
   */
  readonly admitForRun: (
    request: CodingRuntimeRepositoryItemsRequest,
  ) => Promise<CodingRuntimeRepositoryItemsAdmission>;
}

export interface RefusedRepositoryAgent {
  /** A validated item name; never a path or a text. */
  readonly name: string;
  readonly reason: RepositoryItemRefusalReason;
}

export interface CodingRuntimeRepositoryItemsAdmission {
  /** The project's agents this run has. No other project agent may exist in it, in any form. */
  readonly agents: ReadonlySet<string>;
  /** The project's agents this run does not have, for the person who wrote them. */
  readonly refusedAgents: readonly RefusedRepositoryAgent[];
  /** Configuration commands the text-only reader cannot supply through Markdown. */
  readonly unsupportedCommands?: readonly string[];
  /** Names a definition restricts or switches off: not even a built-in agent gets a model. */
  readonly withheldAgents: ReadonlySet<string>;
  /** The model each admitted agent names itself: the routed one, or the wish nobody serves. */
  readonly agentModels: ReadonlyMap<string, RepositoryAgentModel>;
}

const NOTHING_ADMITTED: CodingRuntimeRepositoryItemsAdmission = Object.freeze({
  agents: new Set<string>(),
  refusedAgents: [],
  withheldAgents: new Set<string>(),
  agentModels: new Map<string, RepositoryAgentModel>(),
});

export interface CodingRuntimeRepositoryItemsInput {
  readonly enabled: boolean;
  /** The runtime host's secure workspace read port; absent on an unqualified host. */
  readonly source: SecureWorkspaceTextReadPort | undefined;
  /** Whether the workspace the secure read resolves to is still this run's own. */
  readonly isRunWorkspace: () => boolean;
  readonly activityLog: ServerLogSink | undefined;
  /** #3903 AC1: the gateway-bound model an agent's own `model` names; absent drops every one. */
  readonly agentModel?: ((value: string) => string | undefined) | undefined;
}

export function createCodingRuntimeRepositoryItemsPort(
  input: CodingRuntimeRepositoryItemsInput,
): CodingRuntimeRepositoryItemsPort {
  return { admitForRun: (request) => admitForRun(input, request) };
}

type PerKind = Record<RepositoryItemKind, number>;

export interface Tally {
  readonly admitted: PerKind;
  readonly refused: PerKind;
  readonly reasons: Set<RepositoryItemRefusalReason>;
  directoryFailures: number;
  configFiles: number;
  configRefused: number;
  strippedAuthority: number;
  strippedOther: number;
  bytes: number;
}

export interface TextScan {
  readonly source: SecureWorkspaceTextReadPort;
  readonly signal: AbortSignal;
  readonly tally: Tally;
}

export interface WorkspaceScan extends TextScan {
  readonly io: { readonly list: SecureWorkspaceDirectoryEntriesRead };
}

interface Scan extends WorkspaceScan {
  /** The Windows text reader enforces config restrictions and retains only names for the notice. */
  readonly unsupportedConfig?: Record<"agent" | "command", Set<string>>;
  readonly files: AdmittedRepositoryFile[];
  /** Agents admitted as subagents so far: the only agents a command may name. */
  readonly subagents: Set<string>;
  /** Agents an entry restricts in a way no copy can carry: no other definition may stand in. */
  readonly barred: Set<string>;
  readonly refusedAgents: RefusedRepositoryAgent[];
  readonly agentModels: Map<string, RepositoryAgentModel>;
  /** Agents a definition switches off: no other definition may stand in, and nothing is told. */
  readonly disabled: Set<string>;
  /** Markdown definitions another one of the same name replaces. */
  readonly shadowed: Candidate[];
  readonly agentModel?: ((value: string) => string | undefined) | undefined;
}

export const NOTICEABLE_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,79}$/u;

interface Candidate {
  readonly name: string;
  readonly path: string;
  /** An entry of the project's opencode.json, already rendered as a Markdown item. */
  readonly text?: string | undefined;
}

type CandidateOrRefusal =
  | { readonly candidate: Candidate }
  | { readonly refusal: RepositoryItemRefusalReason; readonly name?: string };

/** Ends the scan with a closed reason; nothing it read is written. */
export class RepositoryItemsStop extends Error {
  public constructor(
    public readonly reason: AdmissionReason,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.name = "RepositoryItemsStop";
  }
}

export function newTally(): Tally {
  return {
    admitted: { agent: 0, command: 0, skill: 0 },
    refused: { agent: 0, command: 0, skill: 0 },
    reasons: new Set(),
    directoryFailures: 0,
    configFiles: 0,
    configRefused: 0,
    strippedAuthority: 0,
    strippedOther: 0,
    bytes: 0,
  };
}

async function admitForRun(
  input: CodingRuntimeRepositoryItemsInput,
  request: CodingRuntimeRepositoryItemsRequest,
): Promise<CodingRuntimeRepositoryItemsAdmission> {
  const tally = newTally();
  try {
    // The directory always reflects exactly this admission: a copy a previous prepare of the same run
    // left behind, or one written while the operator switch was still on, never outlives it.
    clearAdmittedDirectories(request.discoveryRoot);
    if (!input.enabled) {
      recordRepositoryItemsAdmission(
        input.activityLog,
        request.runId,
        { state: "disabled" },
        tally,
      );
      return NOTHING_ADMITTED;
    }
    const scan = await scanWorkspace(input, request, tally);
    throwIfStopped(scan.signal);
    if (!input.isRunWorkspace()) throw new RepositoryItemsStop("workspace-unavailable");
    const { files } = scan;
    if (files.length > 0) writeAdmittedRepositoryItems(request.discoveryRoot, files);
    recordRepositoryItemsAdmission(
      input.activityLog,
      request.runId,
      { state: scannedState(tally), contentSha256: admittedSetDigest(files) },
      tally,
    );
    return admissionOf(scan);
  } catch (error) {
    recordFailure(input.activityLog, request, error);
    return NOTHING_ADMITTED;
  }
}

// Something was admitted, refused or unreadable, or a configuration exists: not an empty project.
export function scannedState(tally: Tally): AdmissionState {
  const found =
    sum(tally.admitted) +
    sum(tally.refused) +
    tally.directoryFailures +
    tally.configFiles +
    tally.configRefused;
  return found === 0 ? "empty" : "completed";
}

function admissionOf({
  files,
  refusedAgents,
  unsupportedConfig,
  barred,
  disabled,
  agentModels,
}: Scan): CodingRuntimeRepositoryItemsAdmission {
  const agents = new Set(
    files
      .filter(({ kind }) => kind === "agent")
      .map(({ relativePath }) => itemName("agent", relativePath)),
  );
  // A second definition of an admitted name is no refusal the person has to act on.
  const byName = new Map(refusedAgents.map((refused) => [refused.name, refused]));
  return {
    agents,
    ...(unsupportedConfig === undefined
      ? {}
      : { unsupportedCommands: [...unsupportedConfig.command] }),
    refusedAgents: [...byName.values()].filter(
      ({ name }) => !agents.has(name) && !disabled.has(name),
    ),
    withheldAgents: new Set([...barred, ...disabled]),
    agentModels,
  };
}

function itemName(kind: "agent" | "command", relativePath: string): string {
  return relativePath.slice(`${DESTINATION_DIRECTORY[kind]}/`.length, -".md".length);
}

function sum(counts: PerKind): number {
  return counts.agent + counts.command + counts.skill;
}

/** The run's own workspace behind the secure read, bounded by the caller and one deadline. */
export function openTextScan(
  input: Pick<CodingRuntimeRepositoryItemsInput, "source" | "isRunWorkspace">,
  request: Pick<CodingRuntimeRepositoryItemsRequest, "runId" | "signal">,
  tally: Tally,
  timeoutMs: number,
): TextScan {
  if (input.source === undefined) throw new RepositoryItemsStop("source-unavailable");
  const source = exactWorkspaceRead(
    input.source,
    input.isRunWorkspace,
    "workspace-unavailable",
    request.runId,
  );
  const signal = AbortSignal.any([
    ...(request.signal === undefined ? [] : [request.signal]),
    AbortSignal.timeout(timeoutMs),
  ]);
  return { source, signal, tally };
}

async function listableScan(
  scan: TextScan,
): Promise<WorkspaceScan & Pick<Scan, "unsupportedConfig">> {
  const candidates = await scan.source.repositoryItemCandidates?.(scan.signal);
  if (candidates !== undefined)
    return {
      ...scan,
      source: { readText: candidates.readText },
      io: candidates,
      unsupportedConfig: { agent: new Set<string>(), command: new Set<string>() },
    };
  const io = scan.source.nativeFileIO;
  if (io === undefined) throw new RepositoryItemsStop("listing-unavailable");
  return { ...scan, io };
}

async function scanWorkspace(
  input: CodingRuntimeRepositoryItemsInput,
  request: CodingRuntimeRepositoryItemsRequest,
  tally: Tally,
): Promise<Scan> {
  // A first Windows start check has its own limit; this scan's time begins after it.
  await input.source?.warmStartCheck?.(request.runId, request.signal);
  const scan: Scan = {
    ...(await listableScan(openTextScan(input, request, tally, ADMISSION_TIMEOUT_MS))),
    files: [],
    subagents: new Set(),
    barred: new Set(),
    refusedAgents: [],
    agentModels: new Map(),
    disabled: new Set(),
    shadowed: [],
    ...(input.agentModel === undefined ? {} : { agentModel: input.agentModel }),
  };
  // The listings are independent. Reading is not: the budgets and, for a command, the agents
  // admitted before it are shared state, and the helper answers `busy` beyond eight live reads.
  const [agents, commands, skills] = await Promise.all([
    listCandidates("agent", scan),
    listCandidates("command", scan),
    listCandidates("skill", scan),
  ]);
  const config = await projectConfigCandidates(scan);
  await barByShadowed(scan.shadowed, 0, scan);
  if (scan.tally.configRefused > 0) barEveryAgent([...agents, ...config.agent], scan);
  const unbarred = withoutBarred(joinedCandidates("agent", agents, config.agent, scan), scan);
  await admitFrom("agent", unbarred, 0, scan);
  await admitFrom("command", joinedCandidates("command", commands, config.command, scan), 0, scan);
  await admitFrom("skill", skills, 0, scan);
  noteUnsupportedConfigItems(scan);
  return scan;
}

// A Markdown definition can supply the item or give a more specific reason for an agent's absence.
function noteUnsupportedConfigItems(scan: Scan): void {
  const names = scan.unsupportedConfig;
  if (names === undefined) return;
  for (const { name } of scan.refusedAgents) names.agent.delete(name);
  for (const { kind, relativePath } of scan.files) {
    if (kind !== "skill") names[kind].delete(itemName(kind, relativePath));
  }
  if (names.command.size > 0) refuse(scan, "command", "items-unsupported", names.command.size);
  for (const name of names.agent) {
    if (scan.disabled.has(name)) continue;
    refuse(scan, "agent", "items-unsupported");
    noteRefusedAgent(scan, name, "items-unsupported");
  }
}

// A configuration refused as a whole may restrict any agent, so none is admitted less restricted
// than written.
function barEveryAgent(candidates: readonly Candidate[], scan: Scan): void {
  for (const { name } of candidates) {
    scan.barred.add(name);
    noteRefusedAgent(scan, name, "unreadable");
  }
}

function withoutBarred(candidates: readonly Candidate[], scan: Scan): readonly Candidate[] {
  const kept = candidates.filter(({ name }) => !scan.barred.has(name));
  const dropped = candidates.length - kept.length;
  if (dropped > 0) refuse(scan, "agent", "restriction-unrepresentable", dropped);
  return kept.filter(({ name }) => !scan.disabled.has(name));
}

// A replaced definition is never copied, but what it switches off or restricts still holds.
async function barByShadowed(
  shadowed: readonly Candidate[],
  index: number,
  scan: Scan,
): Promise<void> {
  const candidate = shadowed[index];
  if (candidate === undefined) return;
  throwIfStopped(scan.signal);
  const read = await scan.source.readText({ relativePath: candidate.path, signal: scan.signal });
  if (!read.ok && read.reason === "cancelled") throw new RepositoryItemsStop("cancelled");
  const withholding = read.ok ? repositoryAgentWithholding(read.text) : "restricted";
  if (withholding === "disabled") scan.disabled.add(candidate.name);
  if (withholding === "restricted") {
    scan.barred.add(candidate.name);
    noteRefusedAgent(scan, candidate.name, "restriction-unrepresentable");
  }
  await barByShadowed(shadowed, index + 1, scan);
}

// Only a name in the notice's closed alphabet is ever shown to the person. A reserved name keeps
// Keiko's own agent, whatever else the definition asks for.
function noteRefusedAgent(scan: Scan, name: string, reason: RepositoryItemRefusalReason): void {
  if (!NOTICEABLE_AGENT_NAME.test(name)) return;
  const nameRefusal = repositoryItemNameRefusal(name);
  scan.refusedAgents.push({ name, reason: nameRefusal ?? reason });
}

/**
 * The agents and commands of the project's own JSON/JSONC configuration (#3903 AC2), as Markdown
 * items. Malformed or unreadable files are refused whole.
 */
async function projectConfigCandidates(
  scan: Scan,
): Promise<Readonly<Record<"agent" | "command", readonly Candidate[]>>> {
  const found: Record<"agent" | "command", Candidate[]> = { agent: [], command: [] };
  for (const path of PROJECT_CONFIG_FILES) {
    const text = await readConfigFile(scan, path); // NOSONAR typescript:S9382 -- reads share the scan's stop checks and the helper's eight-live-read limit
    if (text !== undefined) admitConfigFile(scan, path, text, found);
  }
  return found;
}

function admitConfigFile(
  scan: Scan,
  path: string,
  text: string,
  found: Record<"agent" | "command", Candidate[]>,
): void {
  scan.tally.configFiles += 1;
  const parsed = projectConfigItems(text, path.endsWith(".jsonc") ? "jsonc" : "json");
  if (!parsed.ok) {
    refuseConfig(scan, parsed.reason);
    return;
  }
  for (const name of parsed.disabledAgents) scan.disabled.add(name);
  scan.tally.strippedAuthority += parsed.strippedAuthorityKeyCount;
  scan.tally.strippedOther += parsed.strippedOtherKeyCount;
  noteConfigRefusals(scan, parsed.refused);
  for (const item of parsed.items) admitConfigName(scan, path, item, found);
}

function noteConfigRefusals(scan: Scan, refusals: readonly ProjectConfigRefusal[]): void {
  for (const { kind, name, reason } of refusals) {
    refuse(scan, kind, reason);
    if (kind !== "agent" || name === undefined) continue;
    if (reason === "restriction-unrepresentable") scan.barred.add(name);
    noteRefusedAgent(scan, name, reason);
  }
}

function admitConfigName(
  scan: Scan,
  path: string,
  item: ProjectConfigItem,
  found: Record<"agent" | "command", Candidate[]>,
): void {
  const refusal = repositoryItemNameRefusal(item.name);
  if (refusal === undefined) {
    if (scan.unsupportedConfig !== undefined) scan.unsupportedConfig[item.kind].add(item.name);
    else found[item.kind].push({ name: item.name, path, text: item.text });
    return;
  }
  refuse(scan, item.kind, refusal);
  // A built-in agent's mere settings are no definition of the project's own: nothing to tell.
  if (item.kind === "agent" && (refusal !== "reserved-name" || !item.text.endsWith("\n---\n"))) {
    noteRefusedAgent(scan, item.name, refusal);
  }
}

// The file's text, or `undefined` when it is absent; a file that exists but cannot be read is
// refused here so it never counts as read.
export async function readConfigFile(scan: TextScan, path: string): Promise<string | undefined> {
  throwIfStopped(scan.signal);
  const read = await scan.source.readText({ relativePath: path, signal: scan.signal });
  if (read.ok) return read.text;
  if (read.reason === "cancelled") throw new RepositoryItemsStop("cancelled");
  if (read.reason === "workspace-unavailable")
    throw new RepositoryItemsStop("workspace-unavailable");
  // "denied" is a file that is there but linked or not to be opened: it may restrict an agent.
  if (read.reason !== "not-found") refuseConfig(scan, "unreadable");
  return undefined;
}

export function refuseConfig(scan: TextScan, reason: RepositoryItemRefusalReason): void {
  scan.tally.configRefused += 1;
  scan.tally.reasons.add(reason);
}

// The Markdown items come first, as the producer's own discovery would find them; a config entry
// of the same name, or a second config entry of one name, is a duplicate.
function joinedCandidates(
  kind: RepositoryItemKind,
  markdown: readonly Candidate[],
  config: readonly Candidate[],
  scan: Scan,
): readonly Candidate[] {
  const seen = new Set(markdown.map((candidate) => candidate.name));
  const joined = [...markdown];
  for (const candidate of config) {
    if (seen.has(candidate.name)) refuse(scan, kind, "duplicate-name");
    else {
      seen.add(candidate.name);
      joined.push(candidate);
    }
  }
  dropExcess(kind, joined, scan);
  return joined;
}

// Cuts a listing to what one admission reads; an agent cut off is named like any other refusal.
function dropExcess(kind: RepositoryItemKind, candidates: Candidate[], scan: Scan): void {
  const excess = candidates.splice(MAX_CANDIDATES[kind]);
  if (excess.length === 0) return;
  refuse(scan, kind, "limit-exceeded", excess.length);
  if (kind !== "agent") return;
  for (const { name } of excess) noteRefusedAgent(scan, name, "limit-exceeded");
}

function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw new RepositoryItemsStop("cancelled");
}

function refuse(
  scan: Scan,
  kind: RepositoryItemKind,
  reason: RepositoryItemRefusalReason,
  count = 1,
): void {
  scan.tally.refused[kind] += count;
  scan.tally.reasons.add(reason);
}

async function listCandidates(kind: RepositoryItemKind, scan: Scan): Promise<Candidate[]> {
  const listings = await Promise.all(
    SOURCE_DIRECTORIES[kind].map((directory) => listDirectory(scan, directory)),
  );
  const seen = new Set<string>();
  const collected: Candidate[] = [];
  listings.forEach((entries, index) => {
    const directory = SOURCE_DIRECTORIES[kind][index] ?? "";
    for (const outcome of candidatesIn(kind, directory, entries ?? [])) {
      if ("refusal" in outcome) {
        refuse(scan, kind, outcome.refusal);
        if (kind === "agent" && outcome.name !== undefined) {
          // A definition that is never read may restrict: nothing else stands in for its name,
          // and not even a built-in agent of that name gets a model.
          scan.barred.add(outcome.name);
          noteRefusedAgent(scan, outcome.name, outcome.refusal);
        }
      } else if (seen.has(outcome.candidate.name)) {
        refuse(scan, kind, "duplicate-name");
        if (kind === "agent") scan.shadowed.push(outcome.candidate);
      } else {
        seen.add(outcome.candidate.name);
        collected.push(outcome.candidate);
      }
    }
  });
  dropExcess(kind, collected, scan);
  return collected;
}

export async function listDirectory(
  scan: WorkspaceScan,
  path: string,
): Promise<readonly SecureWorkspaceNativeDirEntry[] | undefined> {
  throwIfStopped(scan.signal);
  const result = await scan.io.list({
    relativePath: path,
    signal: scan.signal,
    denyListException: "repository-claude-skill",
  });
  if (result.ok) return result.entries;
  switch (result.reason) {
    case "not-found":
      return undefined;
    case "cancelled":
      throw new RepositoryItemsStop("cancelled");
    case "workspace-unavailable":
      throw new RepositoryItemsStop("workspace-unavailable");
    case "native-io-unavailable":
    case "unsupported-platform":
    case "artifact-unverified":
      throw new RepositoryItemsStop("listing-unavailable");
    default:
      scan.tally.directoryFailures += 1;
      scan.tally.reasons.add("directory-unreadable");
      return undefined;
  }
}

export function compareNames(
  a: SecureWorkspaceNativeDirEntry,
  b: SecureWorkspaceNativeDirEntry,
): number {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

function candidatesIn(
  kind: RepositoryItemKind,
  directory: string,
  entries: readonly SecureWorkspaceNativeDirEntry[],
): CandidateOrRefusal[] {
  const sorted = [...entries].sort(compareNames);
  const outcomes = sorted
    .slice(0, SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES)
    .flatMap((entry) => candidateOf(kind, directory, entry));
  return sorted.length > SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES
    ? [...outcomes, { refusal: "limit-exceeded" }]
    : outcomes;
}

// The producer skips hidden entries, so a name only matters once it could be an item.
function candidateOf(
  kind: RepositoryItemKind,
  directory: string,
  entry: SecureWorkspaceNativeDirEntry,
): CandidateOrRefusal[] {
  if (entry.name.startsWith(".")) return [];
  if (kind === "skill") return skillEntry(directory, entry);
  if (!entry.name.endsWith(".md")) return [];
  return namedCandidate(
    entry.type === "file",
    entry.name.slice(0, -3),
    `${directory}/${entry.name}`,
  );
}

// A skill is a directory holding SKILL.md; a loose file beside the directories is not one here.
function skillEntry(directory: string, entry: SecureWorkspaceNativeDirEntry): CandidateOrRefusal[] {
  if (entry.type === "file") return [];
  return namedCandidate(
    entry.type === "directory",
    entry.name,
    `${directory}/${entry.name}/${SKILL_FILE_NAME}`,
  );
}

function namedCandidate(regular: boolean, name: string, path: string): CandidateOrRefusal[] {
  if (!regular) return [{ refusal: "not-regular-file", name }];
  const refusal = repositoryItemNameRefusal(name);
  return refusal === undefined ? [{ candidate: { name, path } }] : [{ refusal, name }];
}

// Sequential on purpose: each admission spends budgets the next one is checked against.
async function admitFrom(
  kind: RepositoryItemKind,
  candidates: readonly Candidate[],
  index: number,
  scan: Scan,
): Promise<void> {
  const candidate = candidates[index];
  if (candidate === undefined) return;
  throwIfStopped(scan.signal);
  await admitCandidate(kind, candidate, scan);
  await admitFrom(kind, candidates, index + 1, scan);
}

async function admitCandidate(
  kind: RepositoryItemKind,
  candidate: Candidate,
  scan: Scan,
): Promise<void> {
  if (scan.tally.admitted[kind] >= MAX_ADMITTED[kind]) {
    refuseOverLimit(scan, kind, candidate.name);
    return;
  }
  const text = await definitionText(kind, candidate, scan);
  if (text === undefined) return;
  const outcome = sanitizeRepositoryItem(kind, candidate.name, text, {
    admittedSubagents: scan.subagents,
    ...(scan.agentModel === undefined ? {} : { agentModel: scan.agentModel }),
  });
  if (!outcome.ok) {
    refuse(scan, kind, outcome.reason);
    if (kind === "agent") noteRefusedAgent(scan, candidate.name, outcome.reason);
    return;
  }
  const bytes = Buffer.byteLength(outcome.content, "utf8");
  if (scan.tally.bytes + bytes > MAX_TOTAL_BYTES) {
    refuseOverLimit(scan, kind, candidate.name);
    return;
  }
  scan.files.push({
    kind,
    relativePath: destinationOf(kind, candidate.name),
    content: outcome.content,
  });
  scan.tally.admitted[kind] += 1;
  scan.tally.bytes += bytes;
  scan.tally.strippedAuthority += outcome.strippedAuthorityKeyCount;
  scan.tally.strippedOther += outcome.strippedOtherKeyCount;
  // A command naming an agent of mode `all` would switch the session to it.
  if (outcome.mode === "subagent") scan.subagents.add(candidate.name);
  if (outcome.model !== undefined) scan.agentModels.set(candidate.name, outcome.model);
}

// The definition to admit: none when it cannot be read, or when it switches its agent off.
async function definitionText(
  kind: RepositoryItemKind,
  candidate: Candidate,
  scan: Scan,
): Promise<string | undefined> {
  const text = candidate.text ?? (await candidateText(kind, candidate, scan));
  if (kind !== "agent") return text;
  if (text === undefined) noteRefusedAgent(scan, candidate.name, "unreadable");
  if (text === undefined || repositoryAgentWithholding(text) !== "disabled") return text;
  scan.disabled.add(candidate.name);
  return undefined;
}

function refuseOverLimit(scan: Scan, kind: RepositoryItemKind, name: string): void {
  refuse(scan, kind, "limit-exceeded");
  if (kind === "agent") noteRefusedAgent(scan, name, "limit-exceeded");
}

async function candidateText(
  kind: RepositoryItemKind,
  candidate: Candidate,
  scan: Scan,
): Promise<string | undefined> {
  const read = await scan.source.readText({
    relativePath: candidate.path,
    signal: scan.signal,
    denyListException: "repository-claude-skill",
  });
  if (read.ok) return read.text;
  refuseRead(scan, kind, read.reason);
  return undefined;
}

function destinationOf(kind: RepositoryItemKind, name: string): string {
  const directory = DESTINATION_DIRECTORY[kind];
  return kind === "skill" ? `${directory}/${name}/${SKILL_FILE_NAME}` : `${directory}/${name}.md`;
}

function refuseRead(scan: Scan, kind: RepositoryItemKind, reason: string): void {
  if (reason === "cancelled") throw new RepositoryItemsStop("cancelled");
  if (reason === "workspace-unavailable") throw new RepositoryItemsStop("workspace-unavailable");
  // A directory without a SKILL.md is a container, not a skill.
  if (reason === "not-found" && kind === "skill") return;
  refuse(scan, kind, reason === "too-large" ? "oversize" : "unreadable");
}

function clearAdmittedDirectories(discoveryRoot: string): void {
  try {
    for (const directory of Object.values(DESTINATION_DIRECTORY)) {
      rmSync(join(discoveryRoot, directory), { recursive: true, force: true });
    }
  } catch (error) {
    throw new RepositoryItemsStop("write-failed", { cause: error });
  }
}

/**
 * Writes the admitted copies, each below the discovery directory by construction and checked again
 * here, and removes what it wrote if any write fails. Exported for its own containment proof.
 */
export function writeAdmittedRepositoryItems(
  discoveryRoot: string,
  files: readonly AdmittedRepositoryFile[],
): void {
  const written: string[] = [];
  try {
    for (const file of files) {
      const target = join(discoveryRoot, file.relativePath);
      assertInside(discoveryRoot, target);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      // Exclusive: an admitted copy never replaces a file that is already there.
      writeFileSync(target, file.content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      written.push(target);
      chmodSync(target, 0o600);
    }
  } catch (error) {
    for (const target of written) rmSync(target, { force: true });
    throw new RepositoryItemsStop("write-failed", { cause: error });
  }
}

function assertInside(root: string, target: string): void {
  const path = relative(root, target);
  if (path === "" || path.startsWith("..") || isAbsolute(path)) {
    throw new RangeError("repository-item-path-invalid");
  }
}

function admittedSetDigest(files: readonly AdmittedRepositoryFile[]): string | undefined {
  if (files.length === 0) return undefined;
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1))) {
    const content = createHash("sha256").update(file.content, "utf8").digest("hex");
    hash.update(`${file.relativePath}\n${content}\n`, "utf8");
  }
  return hash.digest("hex");
}

interface AdmissionOutcome {
  readonly state: AdmissionState;
  readonly reason?: AdmissionReason;
  readonly contentSha256?: string | undefined;
  readonly error?: unknown;
}

// A scan that stopped never wrote anything, so the line reports no item as admitted. It carries the
// closed reason, for a technical failure the error's frames, and counts only where a caller has them.
export function recordFailure(
  activityLog: ServerLogSink | undefined,
  request: Pick<CodingRuntimeRepositoryItemsRequest, "runId" | "signal">,
  error: unknown,
  tally: Tally = newTally(),
): AdmissionReason {
  const stop = error instanceof RepositoryItemsStop ? error : undefined;
  const reason = stopReasonOf(stop?.reason, request.signal);
  const cause = stop === undefined ? error : stop.cause;
  recordRepositoryItemsAdmission(
    activityLog,
    request.runId,
    {
      state: UNAVAILABLE_REASONS.has(reason) ? "unavailable" : "failed",
      reason,
      ...(cause === undefined ? {} : { error: cause }),
    },
    tally,
  );
  return reason;
}

// A scan stopped by its own deadline reports `deadline`; a caller's abort reports `cancelled`.
function stopReasonOf(
  reason: AdmissionReason | undefined,
  caller: AbortSignal | undefined,
): AdmissionReason {
  if (reason === "cancelled" && caller?.aborted !== true) return "deadline";
  return reason ?? "exception";
}

export function recordRepositoryItemsAdmission(
  activityLog: ServerLogSink | undefined,
  runId: string,
  outcome: AdmissionOutcome,
  tally: Tally,
): void {
  const { state, reason, contentSha256, error } = outcome;
  const errorKind = reason === undefined ? undefined : ADMISSION_ERROR_KINDS[reason];
  activityLog?.write(
    activityLogEvent(
      CODING_RUNTIME_REPOSITORY_ITEMS_OPERATION,
      {
        correlationId: correlationIdOrUnknown(runId),
        ...(errorKind === undefined ? {} : { level: "warn" as const, errorKind }),
      },
      {
        runId,
        state,
        agentAdmittedCount: tally.admitted.agent,
        agentRefusedCount: tally.refused.agent,
        commandAdmittedCount: tally.admitted.command,
        commandRefusedCount: tally.refused.command,
        skillAdmittedCount: tally.admitted.skill,
        skillRefusedCount: tally.refused.skill,
        directoryFailureCount: tally.directoryFailures,
        configFileCount: tally.configFiles,
        configRefusedCount: tally.configRefused,
        strippedAuthorityKeyCount: tally.strippedAuthority,
        strippedOtherKeyCount: tally.strippedOther,
        admittedByteCount: tally.bytes,
        ...(contentSha256 === undefined ? {} : { contentSha256 }),
        ...(tally.reasons.size === 0
          ? {}
          : {
              refusalReasons: [...tally.reasons].sort((left, right) => left.localeCompare(right)),
            }),
        ...(reason === undefined ? {} : { reason }),
        ...(error === undefined
          ? {}
          : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
      },
    ),
  );
}
