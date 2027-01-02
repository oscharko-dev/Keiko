/**
 * The complete service inventory of the pinned OpenCode producer (#3899 AC3, #3907 AC2, #3908 AC4).
 *
 * `opencodeProtocolSurface.ts` pins only the subset of the producer's HTTP API that Keiko admits;
 * an allowlist of existing endpoints is not an inventory. This module closes the other half. The
 * committed fixture `opencodeServiceInventory.opencode-<version>.fixture.json` lists EVERY operation
 * the shipped executable serves (derived from its own `/openapi.json`, never typed by hand) and its
 * CLI commands, and the tables below give each one a closed disposition: admitted, covered by an
 * admitted operation, provided by a named Keiko product operation, or refused for a closed reason
 * with the open issue that owns it. Nothing here executes: it grants no authority and changes no
 * runtime behaviour. The tests fail closed when an operation has no disposition, when a disposition
 * names an operation the producer no longer serves, and when the admitted set stops equalling the
 * pinned protocol surface; the real-binary test detects drift of the live document against the
 * fixture, and `diffOpenCodeServiceOperations` names what an upgrade added, removed or moved.
 *
 * The same holds for the producer's configuration (#3903 AC5, #3908 AC2): the fixture lists every
 * setting path its configuration schema declares, and `OPENCODE_CONFIGURATION_DISPOSITIONS` says
 * of each one whether Keiko composes it, a named Keiko product owner provides it, or it stays
 * unavailable for a closed reason with its owning issue. An unavailable setting keeps the
 * producer's own default, because no configuration layer the runtime loads can set it. The same
 * fixture lists the producer's built-in plugins (`GET /api/plugin`), and
 * `OPENCODE_PLUGIN_DISPOSITIONS` says of each whether it runs natively, only applies settings of
 * the configuration inventory, or offers nothing a Keiko run can use, for a closed reason.
 */
import { OPENCODE_V2_APPROVED_ENDPOINTS } from "./opencodeProtocolSurface.js";

/** One operation of the producer's OpenAPI document. */
export interface OpenCodeServiceOperation {
  readonly operationId: string;
  /** Upper-case HTTP method. */
  readonly method: string;
  readonly path: string;
}

/** The committed, producer-derived inventory of one pinned version. */
export interface OpenCodeServiceInventory {
  readonly version: string;
  readonly operations: readonly OpenCodeServiceOperation[];
  /** Leaf CLI command paths (`auth login`); absent for a version whose binary was not captured. */
  readonly cliCommands?: readonly string[];
  /** Every setting path of the configuration schema (`extractOpenCodeConfigurationPaths`). */
  readonly configurationPaths?: readonly string[];
  /** The ids of the producer's built-in plugins (`extractOpenCodeBuiltinPlugins`). */
  readonly plugins?: readonly string[];
}

const OPERATION_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function describeOperation(operation: OpenCodeServiceOperation): string {
  return `${operation.method} ${operation.path}`;
}

function indexByOperationId(
  operations: readonly OpenCodeServiceOperation[],
): ReadonlyMap<string, OpenCodeServiceOperation> {
  const index = new Map<string, OpenCodeServiceOperation>();
  for (const operation of operations) {
    if (index.has(operation.operationId)) {
      throw new TypeError("opencode-service-operation-id-duplicate");
    }
    index.set(operation.operationId, operation);
  }
  return index;
}

/**
 * Every operation of an OpenAPI document, ordered by `operationId`. A document without `paths`, an
 * operation without an `operationId` or a repeated `operationId` throws: an inventory that could
 * silently drop an operation would hide exactly the drift it exists to detect.
 */
export function extractOpenCodeServiceOperations(
  document: unknown,
): readonly OpenCodeServiceOperation[] {
  const paths = record(record(document)?.paths);
  if (paths === undefined) throw new TypeError("opencode-openapi-paths-missing");
  const operations: OpenCodeServiceOperation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    for (const method of OPERATION_METHODS) {
      const operation = record(record(item)?.[method]);
      if (operation === undefined) continue;
      const operationId = operation.operationId;
      if (typeof operationId !== "string" || operationId === "") {
        throw new TypeError("opencode-openapi-operation-id-missing");
      }
      operations.push({ operationId, method: method.toUpperCase(), path });
    }
  }
  indexByOperationId(operations);
  return operations.sort((a, b) => compareCodeUnits(a.operationId, b.operationId));
}

function isOperation(value: unknown): value is OpenCodeServiceOperation {
  const item = record(value);
  return (
    typeof item?.operationId === "string" &&
    typeof item.method === "string" &&
    typeof item.path === "string"
  );
}

const INVENTORY_MALFORMED = "opencode-service-inventory-malformed";

function optionalNames(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new TypeError(INVENTORY_MALFORMED);
  }
  return value;
}

/** Parses a committed inventory fixture, refusing any shape other than the one written. */
export function parseOpenCodeServiceInventory(json: string): OpenCodeServiceInventory {
  const parsed = record(JSON.parse(json) as unknown);
  const operations = parsed?.operations;
  if (typeof parsed?.version !== "string" || !Array.isArray(operations)) {
    throw new TypeError(INVENTORY_MALFORMED);
  }
  if (!operations.every(isOperation)) throw new TypeError(INVENTORY_MALFORMED);
  const cliCommands = optionalNames(parsed.cliCommands);
  const configurationPaths = optionalNames(parsed.configurationPaths);
  const plugins = optionalNames(parsed.plugins);
  return {
    version: parsed.version,
    operations,
    ...(cliCommands === undefined ? {} : { cliCommands }),
    ...(configurationPaths === undefined ? {} : { configurationPaths }),
    ...(plugins === undefined ? {} : { plugins }),
  };
}

/**
 * The ids of the built-in plugins in the producer's own plugin listing (`GET /api/plugin`),
 * ordered. Keiko's generated plugins and any other source are not built-in and are left out. An
 * entry without an id, or an id listed twice, throws: the inventory must not drop a plugin.
 */
export function extractOpenCodeBuiltinPlugins(
  listing: readonly Readonly<Record<string, unknown>>[],
): readonly string[] {
  const ids = listing
    .filter((entry) => record(entry.source)?.type === "builtin")
    .map((entry) => {
      if (typeof entry.id !== "string" || entry.id === "")
        throw new TypeError("opencode-plugin-id-missing");
      return entry.id;
    });
  if (new Set(ids).size !== ids.length) throw new TypeError("opencode-plugin-id-duplicate");
  return ids.sort(compareCodeUnits);
}

const CONFIGURATION_ROOT_SCHEMA = "Config.InfoEncoded";
const SCHEMA_REFERENCE_PREFIX = "#/components/schemas/";
const SCHEMA_UNIONS = ["anyOf", "oneOf", "allOf"] as const;

interface SchemaWalk {
  readonly schemas: Readonly<Record<string, unknown>>;
  readonly paths: Set<string>;
}

interface ResolvedSchema {
  readonly schema: Readonly<Record<string, unknown>>;
  /** The references expanded on the way here: a reference is expanded once per path. */
  readonly expanded: readonly string[];
}

function resolveSchema(
  node: unknown,
  expanded: readonly string[],
  walk: SchemaWalk,
): ResolvedSchema | undefined {
  const value = record(node);
  if (value === undefined) return undefined;
  const reference = value.$ref;
  if (typeof reference !== "string") return { schema: value, expanded };
  if (expanded.includes(reference)) return undefined;
  const target = reference.startsWith(SCHEMA_REFERENCE_PREFIX)
    ? record(walk.schemas[reference.slice(SCHEMA_REFERENCE_PREFIX.length)])
    : undefined;
  if (target === undefined) throw new TypeError("opencode-configuration-reference-unresolved");
  return { schema: target, expanded: [...expanded, reference] };
}

/** The alternatives and the array items of a schema: each declares settings at the same path. */
function schemaBranches(schema: Readonly<Record<string, unknown>>): readonly unknown[] {
  const unions = SCHEMA_UNIONS.flatMap((key) => {
    const branches = schema[key];
    return Array.isArray(branches) ? (branches as readonly unknown[]) : [];
  });
  return schema.items === undefined ? unions : [...unions, schema.items];
}

function settingPath(prefix: string, key: string): string {
  return prefix === "" ? key : `${prefix}.${key}`;
}

function visitSetting(
  node: unknown,
  path: string,
  expanded: readonly string[],
  walk: SchemaWalk,
): void {
  walk.paths.add(path);
  visitSchema(node, path, expanded, walk);
}

function visitSchema(
  node: unknown,
  prefix: string,
  expanded: readonly string[],
  walk: SchemaWalk,
): void {
  const resolved = resolveSchema(node, expanded, walk);
  if (resolved === undefined) return;
  const { schema } = resolved;
  for (const branch of schemaBranches(schema)) visitSchema(branch, prefix, resolved.expanded, walk);
  for (const [key, child] of Object.entries(record(schema.properties) ?? {}))
    visitSetting(child, settingPath(prefix, key), resolved.expanded, walk);
  const named = record(schema.additionalProperties);
  if (named !== undefined) visitSetting(named, settingPath(prefix, "*"), resolved.expanded, walk);
}

/**
 * Every setting the producer's configuration schema declares (#3903 AC5, #3908 AC2): the dotted
 * path of each named property, with `*` where the configuration names its own key (an agent, a
 * provider, a header). It follows `$ref`, unions and array items, so an array of rules declares
 * `permissions.action` and a union declares the settings of every alternative; a reference is
 * expanded once per path, so a recursive schema ends. Derived from the producer's own
 * `/openapi.json`, never typed by hand, and ordered by code unit.
 */
export function extractOpenCodeConfigurationPaths(document: unknown): readonly string[] {
  const schemas = record(record(record(document)?.components)?.schemas);
  if (schemas?.[CONFIGURATION_ROOT_SCHEMA] === undefined)
    throw new TypeError("opencode-configuration-schema-missing");
  const walk: SchemaWalk = { schemas, paths: new Set() };
  visitSchema({ $ref: `${SCHEMA_REFERENCE_PREFIX}${CONFIGURATION_ROOT_SCHEMA}` }, "", [], walk);
  return [...walk.paths].sort(compareCodeUnits);
}

/** The setting paths an upgrade added and removed; a removal can break a setting Keiko writes. */
export function diffOpenCodeConfigurationPaths(
  previous: readonly string[],
  next: readonly string[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const before: ReadonlySet<string> = new Set(previous);
  const after: ReadonlySet<string> = new Set(next);
  return {
    added: next.filter((path) => !before.has(path)),
    removed: previous.filter((path) => !after.has(path)),
  };
}

/** An operation whose `operationId` stayed but whose method or path moved. */
export interface OpenCodeServiceOperationChange {
  readonly operationId: string;
  readonly previous: string;
  readonly next: string;
}

export interface OpenCodeServiceOperationDiff {
  /** `operationId`s the newer producer serves and the older did not; each needs a disposition. */
  readonly added: readonly string[];
  /** `operationId`s the older producer served and the newer does not. */
  readonly removed: readonly string[];
  readonly changed: readonly OpenCodeServiceOperationChange[];
  /** A removed or moved operation breaks a client written against the older version. */
  readonly breaking: boolean;
}

/** What an upgrade added, removed or moved, keyed by `operationId`. */
export function diffOpenCodeServiceOperations(
  previous: readonly OpenCodeServiceOperation[],
  next: readonly OpenCodeServiceOperation[],
): OpenCodeServiceOperationDiff {
  const before = indexByOperationId(previous);
  const after = indexByOperationId(next);
  const added = [...after.keys()].filter((id) => !before.has(id)).sort(compareCodeUnits);
  const removed = [...before.keys()].filter((id) => !after.has(id)).sort(compareCodeUnits);
  const changed: OpenCodeServiceOperationChange[] = [];
  for (const [operationId, operation] of after) {
    const earlier = before.get(operationId);
    if (earlier === undefined || describeOperation(earlier) === describeOperation(operation)) {
      continue;
    }
    changed.push({
      operationId,
      previous: describeOperation(earlier),
      next: describeOperation(operation),
    });
  }
  changed.sort((a, b) => compareCodeUnits(a.operationId, b.operationId));
  return { added, removed, changed, breaking: removed.length > 0 || changed.length > 0 };
}

/**
 * The command names of a `--help` SUBCOMMANDS section, first spelling only (`upgrade, update`
 * yields `upgrade`). A help text without that section names no subcommand.
 */
export function parseOpenCodeCliSubcommands(help: string): readonly string[] {
  const lines = help.split("\n");
  const start = lines.findIndex((line) => line.trim() === "SUBCOMMANDS");
  if (start < 0) return [];
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || /^\S/u.test(line)) break;
    const name = /^ {2}([^\s,]+)/u.exec(line)?.[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/**
 * Why an original surface is not offered. A reason is a statement about the surface, never a
 * permanent veto: `refused` always names the open issue that owns the decision or the work.
 */
export const OPENCODE_SERVICE_REFUSAL_REASONS = [
  "leaves-machine",
  "keiko-owns-workspace-binding",
  "keiko-owns-authority",
  "keiko-owns-configuration",
  "keiko-owns-credentials",
  "experimental-unadmitted",
  "host-surface",
  "not-yet-implemented",
  "producer-inert",
] as const;

export type OpenCodeServiceRefusalReason = (typeof OPENCODE_SERVICE_REFUSAL_REASONS)[number];

export type OpenCodeServiceDisposition =
  /** In the digest-pinned protocol surface; derived, never listed here. */
  | { readonly kind: "admitted" }
  /** Nothing is missing: an admitted operation returns the same facts (`by` is its operationId). */
  | { readonly kind: "covered"; readonly by: string }
  /** A Keiko product operation provides the capability; `source` is relative to `src/`. */
  | { readonly kind: "keiko-operation"; readonly operation: string; readonly source: string }
  | {
      readonly kind: "refused";
      readonly reason: OpenCodeServiceRefusalReason;
      /** The epic #3897 issue that owns the decision or the implementation. */
      readonly owner: number;
    };

type KeikoOperationDisposition = Extract<
  OpenCodeServiceDisposition,
  { readonly kind: "keiko-operation" }
>;
type RefusedDisposition = Extract<OpenCodeServiceDisposition, { readonly kind: "refused" }>;

/**
 * Of one configuration setting: Keiko composes it for every native run (`keiko-set`, the value
 * `createFixedOpenCodeV2Config` writes), a named Keiko product owner provides what it configures,
 * or it is refused for a closed reason with its owner and keeps the producer's default.
 */
export type OpenCodeConfigurationDisposition =
  { readonly kind: "keiko-set" } | KeikoOperationDisposition | RefusedDisposition;

interface OpenCodeDispositionEntry<D> {
  /** An `operationId`, a leaf command path, or a configuration setting path. */
  readonly name: string;
  readonly disposition: D;
  /** Capability-matrix rows (`docs/qa/opencode-capability-parity.md`) that carry the status. */
  readonly rows: readonly string[];
}

export type OpenCodeServiceDispositionEntry = OpenCodeDispositionEntry<
  Exclude<OpenCodeServiceDisposition, { readonly kind: "admitted" }>
>;

export type OpenCodeConfigurationDispositionEntry =
  OpenCodeDispositionEntry<OpenCodeConfigurationDisposition>;

/**
 * Of one built-in plugin, which the producer loads in every run: it runs as in standalone OpenCode
 * (`native`; where it acts on the workspace, the machine or the network, that effect passes
 * `keiko.native-policy` and the native sandbox), it only applies a setting of the configuration
 * inventory, whose disposition then decides (`configuration`), or what it offers is unavailable in
 * a Keiko run for a closed reason with its owner (`refused`).
 */
export type OpenCodePluginDisposition =
  | { readonly kind: "native" }
  | { readonly kind: "configuration"; readonly setting: string }
  | RefusedDisposition;

export type OpenCodePluginDispositionEntry = OpenCodeDispositionEntry<OpenCodePluginDisposition>;

interface DispositionGroup<D> {
  readonly disposition: D;
  readonly rows: readonly string[];
  readonly names: readonly string[];
}

function covered(
  by: string,
  rows: string[],
  names: string[],
): DispositionGroup<OpenCodeServiceDispositionEntry["disposition"]> {
  return { disposition: { kind: "covered", by }, rows, names };
}

function keikoOperation(
  operation: string,
  source: string,
  rows: string[],
  names: string[],
): DispositionGroup<KeikoOperationDisposition> {
  return { disposition: { kind: "keiko-operation", operation, source }, rows, names };
}

function refused(
  reason: OpenCodeServiceRefusalReason,
  owner: number,
  rows: string[],
  names: string[],
): DispositionGroup<RefusedDisposition> {
  return { disposition: { kind: "refused", reason, owner }, rows, names };
}

function keikoSet(
  rows: string[],
  names: string[],
): DispositionGroup<OpenCodeConfigurationDisposition> {
  return { disposition: { kind: "keiko-set" }, rows, names };
}

function nativePlugin(
  rows: string[],
  names: string[],
): DispositionGroup<OpenCodePluginDisposition> {
  return { disposition: { kind: "native" }, rows, names };
}

function configurationPlugin(
  setting: string,
  rows: string[],
  names: string[],
): DispositionGroup<OpenCodePluginDisposition> {
  return { disposition: { kind: "configuration", setting }, rows, names };
}

function flatten<D>(
  groups: readonly DispositionGroup<D>[],
): readonly OpenCodeDispositionEntry<D>[] {
  return groups.flatMap(({ disposition, rows, names }) =>
    names.map((name) => ({ name, disposition, rows })),
  );
}

/**
 * Every pinned HTTP operation Keiko does not admit, by `operationId`. Admitted operations are not
 * listed: `openCodeServiceDisposition` derives them from the pinned protocol surface, so this table
 * cannot restate (and drift from) it.
 */
export const OPENCODE_SERVICE_DISPOSITIONS = flatten<
  OpenCodeServiceDispositionEntry["disposition"]
>([
  covered("session.list", ["S01"], ["session.get"]),
  covered("session.message.list", ["S01"], ["session.message.get"]),
  covered("form.list", ["T18"], ["session.form.list", "session.form.get"]),
  covered(
    "permission.request.list",
    ["S16"],
    ["session.permission.list", "session.permission.get"],
  ),
  keikoOperation(
    "Model Gateway model catalog",
    "read-handlers.ts",
    ["S11"],
    ["model.list", "model.default"],
  ),
  keikoOperation(
    "Model Gateway readiness and provider settings",
    "gateway-readiness.ts",
    ["S11"],
    ["provider.list", "provider.get"],
  ),
  keikoOperation(
    "Files and Editor, human-operated",
    "files.ts",
    [],
    ["fs.read", "fs.list", "fs.find"],
  ),
  refused(
    "host-surface",
    3899,
    ["S18"],
    [
      "server.pair",
      "server.connect",
      "debug.heapDump",
      "debug.location.list",
      "debug.location.evict",
    ],
  ),
  refused("host-surface", 3899, ["S01"], ["session.synthetic", "session.generate", "session.view"]),
  refused("host-surface", 3899, ["T18"], ["session.form.create"]),
  refused(
    "host-surface",
    3899,
    ["C04"],
    ["experimental.mcp.client.token", "experimental.mcp.client"],
  ),
  refused("host-surface", 3899, ["C05"], ["rpc.call"]),
  refused(
    "host-surface",
    3901,
    ["T13"],
    [
      "pty.list",
      "pty.create",
      "pty.get",
      "pty.update",
      "pty.remove",
      "pty.connect.token",
      "pty.connect",
    ],
  ),
  refused(
    "experimental-unadmitted",
    3901,
    ["T13"],
    [
      "experimental.persistentPty.read",
      "experimental.persistentPty.list",
      "experimental.persistentPty.create",
      "experimental.persistentPty.shutdown",
      "experimental.persistentPty.handoff",
      "experimental.persistentPty.get",
      "experimental.persistentPty.update",
      "experimental.persistentPty.remove",
      "experimental.persistentPty.snapshot",
      "experimental.persistentPty.connectToken",
      "experimental.persistentPty.connect",
    ],
  ),
  refused("experimental-unadmitted", 3899, ["S18"], ["experimental.session.stats"]),
  refused(
    "experimental-unadmitted",
    3908,
    ["S01"],
    ["experimental.session.wait", "experimental.session.log"],
  ),
  refused(
    "experimental-unadmitted",
    3908,
    [],
    [
      "experimental.generate.text",
      "experimental.generate.textLegacy",
      "experimental.generate.decisions",
      "experimental.generate.image",
      "experimental.migration.v1.status",
      "experimental.usage.limits",
    ],
  ),
  // #4271: the 2.2.x artifact and media surfaces stay closed until each has an owner and a proof;
  // their plugins are withheld (`OPENCODE_WITHHELD_BUILT_IN_PLUGINS`).
  refused(
    "experimental-unadmitted",
    4271,
    [],
    [
      "experimental.artifacts.create",
      "experimental.artifacts.delete",
      "experimental.artifacts.get",
      "experimental.artifacts.list",
      "experimental.artifacts.providers",
      "experimental.artifacts.update",
      "experimental.artifacts.view",
      "experimental.media.get",
    ],
  ),
  // #4271, #4546: the model creates a scheduled wake with the native automation tool (a prompt into
  // its own session on a time, an interval or a cron); the human lists, pauses, resumes and deletes
  // a task's wakes in the Workbench, and Keiko wakes the task at the due time. 2.3.1 replaced the
  // schedule operations with these.
  keikoOperation(
    "Coding Workbench scheduled wakes",
    "coding-runtime/codingScheduledWakes.ts",
    ["C09"],
    [
      "experimental.automation.create",
      "experimental.automation.delete",
      "experimental.automation.get",
      "experimental.automation.list",
      "experimental.automation.pause",
      "experimental.automation.resume",
    ],
  ),
  // #4546: 2.4.x surfaces with no owner in Keiko yet; their plugins are withheld and their
  // experimental switches stated off (`opencodeLaunchProfile.ts`).
  refused(
    "experimental-unadmitted",
    4546,
    ["S14"],
    [
      "experimental.blob.get",
      "experimental.generate.video.create",
      "experimental.generate.video.get",
    ],
  ),
  // #4546: a background subagent or shell job of the run. Keiko settles a run only after its jobs
  // ended or it stopped them; the hardening pull request owns that proof.
  refused(
    "not-yet-implemented",
    4546,
    ["T13", "T16"],
    ["experimental.job.cancel", "experimental.job.list"],
  ),
  // #4546: links the runtime to another machine.
  refused(
    "leaves-machine",
    4546,
    ["S18"],
    [
      "experimental.machine.add",
      "experimental.machine.link",
      "experimental.machine.list",
      "experimental.machine.remove",
    ],
  ),
  // #4546: 2.4.2 registers devices with the producer's push service and lets it notify them about
  // sessions. Every operation reaches an external service and carries session identity, so none is
  // admitted; the `push` plugin state stays unreachable because no Keiko surface calls these.
  refused(
    "leaves-machine",
    4546,
    ["S18"],
    [
      "experimental.push.device.register",
      "experimental.push.device.remove",
      "experimental.push.device.session.remove",
      "experimental.push.device.session.set",
      "experimental.push.device.update",
      "experimental.push.get",
      "experimental.push.session.remove",
      "experimental.push.session.set",
      "experimental.push.settings.set",
    ],
  ),
  // #4546: serves a file of a skill's bundle by relative path, which includes the bundles an MCP
  // server lists. Keiko admits skills only as sanitized copies (`GET /api/skill`, S15) and withholds
  // the MCP skill plugin, so a raw bundle read has no owner and stays closed.
  refused("experimental-unadmitted", 4546, ["T17"], ["experimental.skill.file"]),
  // #4679: 2.4.3 to 2.5.1 surfaces with no owner in Keiko yet. The blob catalog, feature flags, MCP
  // apps, the raw session context and synchronized spaces stay closed until each has an owner and a
  // proof; their experimental switches are stated off (`opencodeLaunchProfile.ts`).
  refused(
    "experimental-unadmitted",
    4679,
    ["S14"],
    [
      "experimental.blob.content",
      "experimental.blob.create",
      "experimental.blob.list",
      "experimental.blob.remove",
      "experimental.blob.update",
    ],
  ),
  refused("experimental-unadmitted", 4679, ["C05"], ["experimental.flag.get"]),
  refused(
    "experimental-unadmitted",
    4679,
    ["C04"],
    ["experimental.mcp.app.call", "experimental.mcp.app.resource"],
  ),
  refused(
    "experimental-unadmitted",
    4679,
    ["S01"],
    ["experimental.session.contextRaw", "experimental.session.contextUsage"],
  ),
  refused(
    "experimental-unadmitted",
    4679,
    ["S18"],
    [
      "experimental.space.reset",
      "experimental.space.subscribe",
      "experimental.space.sync",
      "experimental.space.unsubscribe",
      "experimental.space.write",
    ],
  ),
  // #4679: "Run now" of an automation starts a turn outside Keiko's scheduled wake, which alone
  // releases the scheduler lease.
  refused("not-yet-implemented", 4679, ["C09"], ["experimental.automation.run"]),
  // #4679: files of and updates to linked machines, and the browser stream tunnel, reach beyond the
  // run's machine or its host.
  refused(
    "leaves-machine",
    4679,
    ["S18"],
    [
      "experimental.machine.file.list",
      "experimental.machine.file.read",
      "experimental.machine.file.ticket",
      "experimental.machine.update",
    ],
  ),
  refused("host-surface", 4679, ["T21"], ["experimental.browser.tunnel"]),
  // #4940: 2.6 operations. Speech and transcription are model calls of their own.
  refused(
    "experimental-unadmitted",
    4940,
    ["S14"],
    [
      "experimental.generate.speech",
      "experimental.generate.transcription",
      "experimental.session.asset",
    ],
  ),
  refused("experimental-unadmitted", 4940, ["C09"], ["experimental.automation.update"]),
  refused("keiko-owns-workspace-binding", 4940, ["S18"], ["experimental.location.scratch"]),
  refused(
    "experimental-unadmitted",
    3900,
    ["C03"],
    [
      "experimental.session.instructions.entry.list",
      "experimental.session.instructions.entry.put",
      "experimental.session.instructions.entry.remove",
    ],
  ),
  refused(
    "keiko-owns-workspace-binding",
    3902,
    ["S17"],
    ["location.get", "project.list", "project.update", "vcs.init"],
  ),
  refused(
    "keiko-owns-workspace-binding",
    3902,
    ["S17", "T22"],
    ["worktree.list", "worktree.create", "worktree.remove", "worktree.refresh"],
  ),
  refused(
    "keiko-owns-configuration",
    3903,
    ["C06"],
    ["location.reload", "config.get", "config.shells", "experimental.config.update"],
  ),
  refused("keiko-owns-configuration", 3905, ["S11", "S12"], ["session.switchModel"]),
  refused(
    "keiko-owns-authority",
    3899,
    ["S16"],
    [
      "session.permission.create",
      "permission.saved.list",
      "permission.saved.update",
      "permission.saved.remove",
    ],
  ),
  refused("keiko-owns-authority", 3901, ["T11"], ["session.environment"]),
  refused(
    "keiko-owns-authority",
    3900,
    ["T06"],
    ["experimental.fs.write", "experimental.fs.watch", "experimental.fs.unwatch"],
  ),
  refused(
    "keiko-owns-credentials",
    3905,
    ["S11"],
    [
      "integration.list",
      "integration.get",
      "integration.connect.key",
      "integration.connect.external",
      // `integration.oauth.connect`, `.status` and `.cancel` are admitted (#3903 AC3) for an
      // admitted MCP server's own OAuth; `complete` would take a code pasted outside that flow.
      "integration.oauth.complete",
      "integration.command.connect",
      "integration.command.status",
      "integration.command.cancel",
      // `credential.create` is admitted (#3903 AC3): Keiko seeds the MCP credential it keeps.
      "credential.list",
      "credential.update",
      "credential.remove",
      "credential.activate",
    ],
  ),
  refused("leaves-machine", 3905, ["S11"], ["experimental.integration.wellknown.add"]),
  refused("leaves-machine", 3903, ["C05"], ["plugin.check", "plugin.update", "plugin.gui"]),
  refused("leaves-machine", 3903, ["T15"], ["websearch.providers", "websearch.query"]),
  refused("leaves-machine", 3899, [], ["experimental.voice.models", "experimental.voice.session"]),
  refused("not-yet-implemented", 3903, ["C01"], ["agent.get"]),
  refused("not-yet-implemented", 3903, ["T17"], ["experimental.session.skill"]),
  refused(
    "not-yet-implemented",
    3903,
    ["C04"],
    // `mcp.list` is admitted (#3903 AC3): an admitted server's status and its integration.
    [
      "experimental.mcp.add",
      "experimental.mcp.remove",
      "experimental.mcp.connect",
      "experimental.mcp.disconnect",
      "mcp.resource.catalog",
    ],
  ),
  refused("not-yet-implemented", 3904, ["S02"], ["session.update"]),
  keikoOperation(
    "Coding History task export (local, redacted)",
    "coding-runtime/codingTaskExport.ts",
    ["S05"],
    ["experimental.session.export"],
  ),
  keikoOperation(
    "Coding History task import (local, redacted)",
    "coding-runtime/codingTaskImport.ts",
    ["S05"],
    ["experimental.session.import"],
  ),
  refused("not-yet-implemented", 3904, ["S08"], ["session.compact", "session.context"]),
  refused("not-yet-implemented", 3901, ["T11"], ["session.shell"]),
  refused(
    "not-yet-implemented",
    3901,
    ["T13"],
    // `shell.list` and `shell.remove` are admitted (#3901 AC3): the run is held while its
    // background jobs run and stops them with its turn.
    ["session.background", "shell.create", "shell.get", "shell.output"],
  ),
  refused("not-yet-implemented", 3900, ["C08"], ["reference.list"]),
  refused(
    "not-yet-implemented",
    3902,
    ["T12"],
    ["vcs.get", "vcs.base", "vcs.status", "vcs.branch.list", "vcs.diff"],
  ),
]);

/**
 * Every pinned CLI leaf command (`opencode --help`, walked recursively), by command path. `serve` is
 * the one surface Keiko starts; the rest are reached, if at all, through Keiko's own operations.
 */
export const OPENCODE_CLI_DISPOSITIONS = flatten<OpenCodeServiceDispositionEntry["disposition"]>([
  keikoOperation(
    "Coding runtime host starts the service",
    "coding-runtime/opencodeLaunchProfile.ts",
    ["S18"],
    ["serve"],
  ),
  keikoOperation(
    "Coding Workbench task run",
    "coding-runtime/codingRuntimeOrchestrator.ts",
    ["S01"],
    ["run"],
  ),
  keikoOperation(
    "Coding History",
    "coding-runtime/codingHistoryRoutes.ts",
    ["S02"],
    ["session list"],
  ),
  keikoOperation("Model Gateway model catalog", "read-handlers.ts", ["S11"], ["models"]),
  refused(
    "host-surface",
    3899,
    ["S18"],
    [
      "acp",
      "api",
      "mini",
      "pair",
      "stats",
      "debug agents",
      "debug config",
      "debug heap-dump",
      "debug paths",
      "service get",
      "service restart",
      "service set",
      "service start",
      "service status",
      "service stop",
      "service unset",
    ],
  ),
  refused("host-surface", 3898, ["S06"], ["uninstall"]),
  refused("keiko-owns-configuration", 3903, ["C06"], ["reload"]),
  refused(
    "keiko-owns-credentials",
    3905,
    ["S11"],
    ["auth export", "auth import", "auth list", "auth login", "auth logout", "auth switch"],
  ),
  refused("not-yet-implemented", 3903, ["C04"], ["mcp add", "mcp auth", "mcp list", "mcp logout"]),
  refused("not-yet-implemented", 3903, ["C05"], ["plugin list", "plugin remove"]),
  refused("leaves-machine", 3903, ["C05"], ["plugin add", "plugin check", "plugin update"]),
  keikoOperation(
    "Coding History task export (local, redacted)",
    "coding-runtime/codingTaskExport.ts",
    ["S05"],
    ["session export"],
  ),
  keikoOperation(
    "Coding History task import (local, redacted)",
    "coding-runtime/codingTaskImport.ts",
    ["S05"],
    ["session import"],
  ),
  refused("not-yet-implemented", 3904, ["S02"], ["session delete"]),
  refused("leaves-machine", 3904, ["S06"], ["upgrade"]),
  refused("leaves-machine", 4546, ["S18"], ["machine add", "machine list", "machine remove"]),
  refused("leaves-machine", 4679, ["S18"], ["machine update"]),
]);

/**
 * Every setting path of the pinned configuration schema, by name. `keiko-set` is exactly what the
 * native profile composes (the inventory test derives it from `createFixedOpenCodeV2Config` and the
 * MCP admission, so this table cannot claim a setting the runtime is not given). A refused setting
 * keeps the producer's own default: the runtime loads no configuration layer that could set it
 * (`OPENCODE_DISABLE_PROJECT_CONFIG`, a private `HOME`), and the owner issue holds the decision.
 */
export const OPENCODE_CONFIGURATION_DISPOSITIONS = flatten<OpenCodeConfigurationDisposition>([
  keikoSet(["S06"], ["update"]),
  // The gateway-only provider policy (`OPENCODE_GATEWAY_PROVIDER_POLICIES`).
  keikoSet(["S11"], ["policies", "policies.action", "policies.effect", "policies.resource"]),
  keikoSet(["S05"], ["share"]),
  keikoSet(["S04"], ["snapshots"]),
  keikoSet(["C07"], ["formatter"]),
  keikoSet(["C01"], ["default_agent"]),
  keikoSet(
    ["S08"],
    [
      "compaction",
      "compaction.auto",
      "compaction.background",
      "compaction.buffer",
      "compaction.keep",
      "compaction.keep.tokens",
    ],
  ),
  keikoSet(["S09"], ["tool_output", "tool_output.max_bytes", "tool_output.max_lines"]),
  keikoSet(["T19"], ["experimental", "experimental.todo"]),
  // #4271: Keiko alone bounds the runtime's lifetime, so a quiet hour unloads nothing under a run.
  keikoSet(["S01"], ["experimental.location_idle_timeout"]),
  // #4271: stated closed, so a changed producer default cannot open one; the plugins are withheld.
  keikoSet(
    ["C05"],
    ["experimental.artifacts", "experimental.image_generate", "experimental.media_blob", "plugins"],
  ),
  // #4546: stated closed, so a changed producer default cannot open one; the plugins are withheld.
  keikoSet(["C05"], ["experimental.all_flags"]),
  // #4546: a background compaction summary nothing uses (stated off in every profile), and the
  // skills of an MCP server, which Keiko does not admit (the plugin is withheld; 2.6 has no switch).
  keikoSet(["S08"], ["experimental.compaction_jobs"]),
  keikoSet(
    ["T21"],
    ["experimental.codemode_vm", "experimental.full_codemode", "experimental.opencode_api"],
  ),
  keikoSet(["C06"], ["experimental.console_watches", "experimental.project_overlay"]),
  keikoSet(["C03"], ["experimental.home_memory"]),
  keikoSet(["S18"], ["experimental.machines"]),
  keikoSet(["S11"], ["experimental.model_speeds"]),
  keikoSet(["S01"], ["experimental.sqlite_fts"]),
  keikoSet(["S14"], ["experimental.video_generate"]),
  // #4679: the switches 2.4.3 to 2.5.1 added, stated closed so a changed producer default cannot
  // open one.
  keikoSet(["T21"], ["experimental.browser_stream_tunnel"]),
  keikoSet(["T16", "T21"], ["experimental.codemode_agents", "experimental.codemode_repl"]),
  keikoSet(
    ["S11"],
    [
      "experimental.bifrost",
      "experimental.litellm_gateways",
      "experimental.portkey",
      "experimental.session_tools",
    ],
  ),
  // #4940: the switches 2.6 added, stated closed.
  keikoSet(
    ["C05"],
    [
      "experimental.codemode_shell_timeout",
      "experimental.no_project",
      "experimental.session_asset",
      "experimental.sidebar_multi_select",
      "experimental.subagent_join",
    ],
  ),
  keikoSet(["S11"], ["experimental.model_promotions"]),
  keikoSet(["S18"], ["experimental.machine_relays"]),
  keikoSet(["C04"], ["experimental.mcp_apps"]),
  keikoSet(["S14"], ["experimental.rich_media"]),
  // #4271, #4546: on for the native profile, whose wake run alone releases the scheduler lease, and
  // off in every other profile.
  keikoSet(["C09"], ["automations"]),
  keikoSet(
    ["C04"],
    [
      "mcp",
      "mcp.servers",
      "mcp.servers.*",
      "mcp.servers.*.command",
      // #3903 AC3: a credentialed server's relay capability and the request guard, never its
      // credential, which Keiko's relay adds.
      "mcp.servers.*.headers",
      "mcp.servers.*.headers.*",
      "mcp.servers.*.oauth",
      // #3903 AC3: the validated metadata document of the operator's expected issuer, with the
      // operator's public client id and scope from the registry.
      "mcp.servers.*.oauth.auth_server_metadata_url",
      "mcp.servers.*.oauth.client_id",
      "mcp.servers.*.oauth.scope",
      // #4546: one connection per run, never shared across projects.
      "mcp.servers.*.pool",
      "mcp.servers.*.type",
      "mcp.servers.*.url",
      // Owner decision 2026-12-12: patient start and listing bounds for every server, so a slow
      // customer MCP server is not dropped from the run (`OPENCODE_MCP_TIMEOUT`).
      "mcp.timeout",
      "mcp.timeout.catalog",
      "mcp.timeout.startup",
    ],
  ),
  keikoSet(
    ["S16", "C08"],
    ["permissions", "permissions.action", "permissions.effect", "permissions.resource"],
  ),
  keikoSet(
    ["S11"],
    [
      "model",
      "providers",
      "providers.*",
      "providers.*.headers",
      "providers.*.headers.*",
      "providers.*.models",
      "providers.*.models.*",
      "providers.*.models.*.capabilities",
      "providers.*.models.*.capabilities.input",
      "providers.*.models.*.capabilities.output",
      "providers.*.models.*.capabilities.tools",
      "providers.*.models.*.cost",
      "providers.*.models.*.cost.input",
      "providers.*.models.*.cost.output",
      "providers.*.models.*.limit",
      "providers.*.models.*.limit.context",
      "providers.*.models.*.limit.input",
      "providers.*.models.*.limit.output",
      "providers.*.models.*.name",
      "providers.*.name",
      "providers.*.package",
      "providers.*.settings",
      "providers.*.settings.*",
      "providers.*.settings.chunkTimeout",
      "providers.*.settings.headerTimeout",
    ],
  ),
  keikoOperation(
    "Repository items, sanitized Markdown subagents",
    "coding-runtime/codingRuntimeRepositoryItems.ts",
    ["C01", "C06"],
    ["agents", "agents.*", "agents.*.description", "agents.*.mode", "agents.*.system"],
  ),
  keikoOperation(
    "Repository items, sanitized Markdown commands",
    "coding-runtime/codingRuntimeRepositoryItems.ts",
    ["C02", "C06"],
    [
      "commands",
      "commands.*",
      "commands.*.agent",
      "commands.*.description",
      "commands.*.subagent",
      "commands.*.subtask",
      "commands.*.template",
    ],
  ),
  keikoOperation(
    "Operator MCP server registry",
    "coding-runtime/opencodeNativeMcp.ts",
    ["C04"],
    ["mcp.servers.*.disabled", "mcp.servers.*.environment", "mcp.servers.*.environment.*"],
  ),
  refused("keiko-owns-configuration", 3903, ["C06"], ["$schema"]),
  // #4679: identity providers sign a run into services with credentials of their own; Keiko alone
  // owns credentials, so none is configured and no server or provider names one.
  refused(
    "keiko-owns-credentials",
    4679,
    ["S11", "C04"],
    [
      "identities",
      "identities.*",
      "identities.*.callback_port",
      "identities.*.client_id",
      "identities.*.client_secret",
      "identities.*.command",
      "identities.*.issuer",
      "identities.*.name",
      "identities.*.redirect_uri",
      "identities.*.scope",
      "identities.*.token",
      "identities.*.type",
      "mcp.servers.*.identity",
      "providers.*.identity",
    ],
  ),
  // #4679: the producer's compatibility defaults for a provider's signed reasoning and system
  // updates; Keiko's one gateway provider keeps them.
  refused(
    "keiko-owns-configuration",
    4679,
    ["S11"],
    [
      "providers.*.compatibility.requireSignature",
      "providers.*.models.*.compatibility.requireSignature",
      "providers.*.models.*.compatibility.supportsSystemUpdates",
    ],
  ),
  refused("keiko-owns-configuration", 3901, ["T10", "T11"], ["shell"]),
  refused(
    "keiko-owns-configuration",
    3905,
    ["S11", "S12"],
    ["model.model", "model.providerID", "model.variant"],
  ),
  refused("leaves-machine", 3904, ["S05"], ["enterprise", "enterprise.url"]),
  refused("keiko-owns-configuration", 3906, ["C06"], ["username"]),
  refused(
    "keiko-owns-authority",
    3903,
    ["S16", "C06"],
    [
      "experimental.policies",
      "experimental.policies.action",
      "experimental.policies.effect",
      "experimental.policies.resource",
    ],
  ),
  refused(
    "not-yet-implemented",
    3903,
    ["C01"],
    ["agents.*.color", "agents.*.disabled", "agents.*.hidden", "agents.*.steps"],
  ),
  refused(
    "keiko-owns-configuration",
    3905,
    ["C01", "S11"],
    [
      "agents.*.model",
      "agents.*.model.model",
      "agents.*.model.providerID",
      "agents.*.model.variant",
      "agents.*.request",
      "agents.*.request.body",
      "agents.*.request.headers",
      "agents.*.request.headers.*",
    ],
  ),
  refused(
    "keiko-owns-authority",
    3903,
    ["C01", "S16"],
    [
      "agents.*.permissions",
      "agents.*.permissions.action",
      "agents.*.permissions.effect",
      "agents.*.permissions.resource",
    ],
  ),
  refused(
    "keiko-owns-configuration",
    3905,
    ["C02", "S11"],
    [
      "commands.*.model",
      "commands.*.model.model",
      "commands.*.model.providerID",
      "commands.*.model.variant",
    ],
  ),
  refused(
    "not-yet-implemented",
    3900,
    ["C07"],
    [
      "formatter.*",
      "formatter.*.command",
      "formatter.*.disabled",
      "formatter.*.environment",
      "formatter.*.environment.*",
      "formatter.*.extensions",
    ],
  ),
  refused(
    "producer-inert",
    3900,
    ["T20"],
    [
      "lsp",
      "lsp.*",
      "lsp.*.command",
      "lsp.*.disabled",
      "lsp.*.env",
      "lsp.*.env.*",
      "lsp.*.extensions",
      "lsp.*.initialization",
    ],
  ),
  // Keiko sets no configured source; its bounded AGENTS.md copy is the global file (#3900 AC3).
  keikoSet(["C03"], ["instructions"]),
  refused("keiko-owns-configuration", 3903, ["T17", "C06"], ["skills"]),
  refused("not-yet-implemented", 3903, ["C04", "T21"], ["mcp.servers.*.codemode"]),
  refused("keiko-owns-workspace-binding", 3903, ["C04"], ["mcp.servers.*.cwd"]),
  refused(
    "keiko-owns-credentials",
    3903,
    ["C04"],
    [
      "mcp.servers.*.oauth.callback_port",
      "mcp.servers.*.oauth.client_secret",
      "mcp.servers.*.oauth.redirect_uri",
    ],
  ),
  refused(
    "not-yet-implemented",
    3903,
    ["C04"],
    [
      "mcp.servers.*.protocol",
      "mcp.servers.*.timeout",
      "mcp.servers.*.timeout.catalog",
      "mcp.servers.*.timeout.execution",
      "mcp.servers.*.timeout.startup",
      "mcp.timeout.execution",
    ],
  ),
  refused(
    "keiko-owns-configuration",
    3906,
    ["S14"],
    [
      "media",
      "media.image",
      "media.image.auto_resize",
      "media.image.max_base64_bytes",
      "media.image.max_height",
      "media.image.max_width",
    ],
  ),
  refused("keiko-owns-authority", 3903, ["C05"], ["plugins.options", "plugins.package"]),
  // #3900 AC5: Keiko writes the operator's accepted external roots as local references; a
  // repository reference (and its branch) would leave the machine, and no layer hides one.
  keikoSet(
    ["C08"],
    ["references", "references.*", "references.*.description", "references.*.path"],
  ),
  refused("keiko-owns-configuration", 3900, ["C08"], ["references.*.hidden"]),
  refused("leaves-machine", 3902, ["C08"], ["references.*.branch", "references.*.repository"]),
  refused(
    "keiko-owns-configuration",
    3905,
    ["S10"],
    ["warming", "warming.duration", "warming.interval", "warming.prompt"],
  ),
  refused("keiko-owns-configuration", 3900, ["C06"], ["watcher", "watcher.ignore"]),
  refused("leaves-machine", 3900, ["T15"], ["websearch", "websearch.provider"]),
  refused("keiko-owns-workspace-binding", 3902, ["S17"], ["worktree", "worktree.directory"]),
  // #4546: the producer's storage format for assistant parts, not a capability; its default stands.
  refused("experimental-unadmitted", 4546, ["S01"], ["experimental.part_rows"]),
  // #4546: video generation is closed (`experimental.video_generate`), so its model has no owner.
  refused(
    "keiko-owns-configuration",
    4546,
    ["S11"],
    [
      "experimental.video_generate.model",
      "experimental.video_generate.model.model",
      "experimental.video_generate.model.providerID",
      "experimental.video_generate.model.variant",
      // The gateway binding states the model's capabilities; cache warming would spend tokens on
      // requests no run made.
      "providers.*.models.*.capabilities.freeform",
      "providers.*.models.*.settings.cache.warming",
      "providers.*.models.*.settings.cache.warming.duration",
      "providers.*.models.*.settings.cache.warming.interval",
      "providers.*.settings.cache.warming",
      "providers.*.settings.cache.warming.duration",
      "providers.*.settings.cache.warming.interval",
    ],
  ),
  // #4546: a client certificate and its key are credentials; the gateway binding carries none.
  refused(
    "keiko-owns-credentials",
    4546,
    ["S11"],
    [
      "providers.*.settings.tls",
      "providers.*.settings.tls.cert",
      "providers.*.settings.tls.key",
      "providers.*.settings.tls.passphrase",
    ],
  ),
  refused("experimental-unadmitted", 3901, ["S16"], ["experimental.portable_shell_scanner"]),
  keikoSet(["T16"], ["experimental.subagent_depth"]),
  refused("experimental-unadmitted", 4940, ["S14"], ["experimental.video_generate.duration"]),
  // #4940: model discovery is withheld with its plugin, and Keiko serves no realtime model.
  refused(
    "keiko-owns-configuration",
    4940,
    ["S11"],
    [
      "providers.*.discovery",
      "providers.*.discovery.format",
      "providers.*.discovery.path",
      "providers.*.models.*.realtime",
      "providers.*.models.*.realtime.auth",
      "providers.*.models.*.realtime.protocol",
      "providers.*.models.*.realtime.transports",
    ],
  ),
  refused(
    "keiko-owns-credentials",
    3905,
    ["S11"],
    [
      "providers.*.env",
      "providers.*.models.*.headers",
      "providers.*.models.*.headers.*",
      "providers.*.models.*.variants.headers",
      "providers.*.models.*.variants.headers.*",
    ],
  ),
  refused(
    "keiko-owns-configuration",
    3905,
    ["S12"],
    [
      "providers.*.compatibility.reasoningField",
      "providers.*.models.*.capabilities.reasoning",
      "providers.*.models.*.capabilities.reasoning.budget",
      "providers.*.models.*.capabilities.reasoning.budget.max",
      "providers.*.models.*.capabilities.reasoning.budget.min",
      "providers.*.models.*.capabilities.reasoning.effort",
      "providers.*.models.*.capabilities.reasoning.supported",
      "providers.*.models.*.capabilities.reasoning.toggle",
      "providers.*.models.*.compatibility.reasoningField",
      "providers.*.models.*.variants",
      "providers.*.models.*.variants.body",
      "providers.*.models.*.variants.id",
      "providers.*.models.*.variants.settings",
      "providers.*.models.*.variants.settings.*",
      "providers.*.models.*.variants.settings.compaction",
      "providers.*.models.*.variants.settings.compaction.type",
      "providers.*.models.*.variants.settings.encoding",
    ],
  ),
  refused(
    "keiko-owns-configuration",
    3905,
    ["S11"],
    [
      "providers.*.body",
      "providers.*.canonical",
      "experimental.image_generate.model",
      "experimental.image_generate.model.model",
      "experimental.image_generate.model.providerID",
      "experimental.image_generate.model.variant",
      "timezone",
      "providers.*.compatibility",
      "providers.*.compatibility.mediaInput",
      "providers.*.models.*.compatibility.mediaInput",
      "providers.*.models.*.settings.cache",
      "providers.*.models.*.settings.cache.ttl",
      "providers.*.models.*.type",
      "providers.*.settings.cache",
      "providers.*.settings.cache.ttl",
      "providers.*.compatibility.cacheFormat",
      "providers.*.compatibility.maxTokensField",
      "providers.*.compatibility.requireAssistantAfterTool",
      "providers.*.compatibility.requireFinishReason",
      "providers.*.compatibility.requireReasoning",
      "providers.*.compatibility.streamUsage",
      "providers.*.compatibility.supportsPromptCacheKey",
      "providers.*.models.*.body",
      "providers.*.models.*.capabilities.temperature",
      "providers.*.models.*.compatibility",
      "providers.*.models.*.compatibility.cacheFormat",
      "providers.*.models.*.compatibility.maxTokensField",
      "providers.*.models.*.compatibility.requireAssistantAfterTool",
      "providers.*.models.*.compatibility.requireFinishReason",
      "providers.*.models.*.compatibility.requireReasoning",
      "providers.*.models.*.compatibility.streamUsage",
      "providers.*.models.*.compatibility.supportsEffortUpdates",
      "providers.*.models.*.compatibility.supportsPromptCacheKey",
      "providers.*.models.*.compatibility.supportsThinkingBlockBinding",
      "providers.*.models.*.cost.cache",
      "providers.*.models.*.cost.cache.read",
      "providers.*.models.*.cost.cache.write",
      "providers.*.models.*.cost.tier",
      "providers.*.models.*.cost.tier.size",
      "providers.*.models.*.cost.tier.type",
      "providers.*.models.*.disabled",
      "providers.*.models.*.family",
      "providers.*.models.*.modelID",
      "providers.*.models.*.package",
      "providers.*.models.*.releaseDate",
      "providers.*.models.*.settings",
      "providers.*.models.*.settings.*",
      "providers.*.models.*.settings.compaction",
      "providers.*.models.*.settings.compaction.type",
      "providers.*.models.*.settings.encoding",
      "providers.*.settings.compaction",
      "providers.*.settings.compaction.type",
      "providers.*.settings.encoding",
      "providers.*.settings.timeout",
      "providers.*.settings.transport",
    ],
  ),
]);

/**
 * Every built-in plugin of the pinned producer, by id. Every provider plugin but the one that
 * loads the gateway binding's own SDK package (`opencode.provider.dynamic`) serves a provider the
 * gateway-only provider policy refuses (`OPENCODE_GATEWAY_PROVIDER_POLICIES`). The runtime reads no
 * Claude-compatible skill directory under the launch profile: that plugin is withheld
 * (`OPENCODE_WITHHELD_BUILT_IN_PLUGINS`), and Keiko admits a workspace's skills itself as sanitized
 * copies (`codingRuntimeRepositoryItems.ts`).
 */
export const OPENCODE_PLUGIN_DISPOSITIONS = flatten<OpenCodePluginDisposition>([
  nativePlugin(["S01"], ["opencode.tool.input.repair"]),
  nativePlugin(["T01", "T02"], ["opencode.tool.read"]),
  nativePlugin(["T03"], ["opencode.tool.glob"]),
  nativePlugin(["T04"], ["opencode.tool.grep"]),
  nativePlugin(["T05"], ["opencode.tool.edit"]),
  nativePlugin(["T06", "T07"], ["opencode.tool.write"]),
  nativePlugin(["T08"], ["opencode.tool.patch"]),
  nativePlugin(["T10", "T11", "T12", "T13"], ["opencode.tool.shell"]),
  nativePlugin(["T14"], ["opencode.tool.webfetch"]),
  nativePlugin(["T15"], ["opencode.tool.websearch"]),
  nativePlugin(["T16"], ["opencode.tool.subagent"]),
  nativePlugin(["T17"], ["opencode.tool.skill"]),
  nativePlugin(["T18"], ["opencode.tool.question"]),
  nativePlugin(["T19"], ["opencode.tool.todo"]),
  nativePlugin(["T21", "T22"], ["opencode.tools"]),
  nativePlugin(["C04", "T21"], ["opencode.tools.mcp-resources"]),
  nativePlugin(["C01"], ["opencode.agent", "opencode.plan"]),
  nativePlugin(["C02"], ["opencode.command"]),
  nativePlugin(["T12", "S17"], ["opencode.vcs.git", "opencode.vcs.hg"]),
  nativePlugin(
    ["S11"],
    [
      "opencode.provider.dynamic",
      "opencode.prompt.anthropic",
      "opencode.prompt.arcee",
      "opencode.prompt.identity",
      "opencode.prompt.kimi",
      "opencode.prompt.meta",
      "opencode.prompt.openai",
      "opencode.prompt.verbosity",
    ],
  ),
  configurationPlugin("worktree", ["S17"], ["opencode.config.worktree"]),
  configurationPlugin("mcp", ["C04"], ["opencode.config.mcp"]),
  configurationPlugin("mcp.servers.*.codemode", ["C04", "T21"], ["opencode.mcp.codemode.defaults"]),
  configurationPlugin("instructions", ["C03"], ["opencode.config.instruction"]),
  configurationPlugin("references", ["C08"], ["opencode.config.reference"]),
  configurationPlugin("agents", ["C01"], ["opencode.config.agent"]),
  configurationPlugin("commands", ["C02"], ["opencode.config.command"]),
  configurationPlugin("compaction", ["S08"], ["opencode.config.compaction"]),
  configurationPlugin("formatter", ["C07"], ["opencode.config.formatter"]),
  configurationPlugin("media", ["S14"], ["opencode.config.image"]),
  configurationPlugin("watcher", ["C06"], ["opencode.config.location-watcher"]),
  configurationPlugin("shell", ["T10", "T11"], ["opencode.config.shell"]),
  configurationPlugin("snapshots", ["S04"], ["opencode.config.snapshot"]),
  configurationPlugin("tool_output", ["S09"], ["opencode.config.tool-output"]),
  configurationPlugin("skills", ["T17"], ["opencode.config.skill"]),
  configurationPlugin("providers", ["S11"], ["opencode.config.provider"]),
  configurationPlugin("websearch", ["T15"], ["opencode.config.websearch"]),
  configurationPlugin("policies", ["S11"], ["opencode.config.policy"]),
  configurationPlugin("warming", ["S10"], ["opencode.warming"]),
  configurationPlugin(
    "providers.*.compatibility.supportsPromptCacheKey",
    ["S11"],
    ["opencode.provider.prompt-cache-key"],
  ),
  refused("keiko-owns-configuration", 3903, ["T17", "C06"], ["opencode.config.compatibility"]),
  refused("host-surface", 3899, ["T21", "T22"], ["opencode.browser"]),
  // #4271: withheld at the source (`OPENCODE_WITHHELD_BUILT_IN_PLUGINS`). `/goal` keeps a run going
  // on its own for up to 50 rounds, so it waits for its own step with proof.
  refused("not-yet-implemented", 4271, ["C02"], ["opencode.goal"]),
  refused(
    "experimental-unadmitted",
    4271,
    ["C05"],
    ["opencode.tool.artifact", "opencode.tool.image-generate"],
  ),
  // #4271, #4546: native profile only; its create, pause, resume and delete pass
  // `keiko.native-policy`, which admits only a prompt into the run's own session on a time, an
  // interval or a cron.
  nativePlugin(["C09"], ["opencode.tool.automation"]),
  // #4546: starts the full-text session index when `experimental.sqlite_fts` is on (stated off).
  configurationPlugin("experimental.sqlite_fts", ["S01"], ["opencode.config.session-search"]),
  // #4546: withheld at the source (`OPENCODE_WITHHELD_BUILT_IN_PLUGINS`) until each has an owner
  // and a proof. Home memory writes a persistent memory outside the workspace; MCP events are
  // automation triggers. A fork notice tells the model it runs in a fork; Keiko offers governed
  // forks through the Workbench (S03), and the notice stays withheld until it has an owner and a
  // proof of what it adds to such a fork.
  refused("experimental-unadmitted", 4546, ["S03"], ["opencode.fork-notice"]),
  refused("experimental-unadmitted", 4546, ["C03"], ["opencode.home-memory"]),
  refused(
    "experimental-unadmitted",
    4546,
    ["S01"],
    ["opencode.tool.session-interrupt", "opencode.tool.session-search"],
  ),
  refused("experimental-unadmitted", 4546, ["S14"], ["opencode.tool.video-generate"]),
  refused("experimental-unadmitted", 4546, ["C04", "C09"], ["opencode.tools.mcp-events"]),
  // The producer's own skills: `report` publishes an issue through the GitHub CLI. A later release
  // can add more, so the whole source is refused; the skill tool stays for project and Keiko skills.
  refused("leaves-machine", 4546, ["T17"], ["opencode.skill"]),
  refused("leaves-machine", 4546, ["S18"], ["opencode.tool.machine"]),
  // #4546: `cd` moves a session's working directory, also onto another computer. Keiko binds a run
  // to its workspace, so the tool stays withheld (and its `machines` switch stated off); the
  // real-binary workspace proof shows no run offers it in any mode.
  refused("keiko-owns-workspace-binding", 4546, ["S18"], ["opencode.tool.cd"]),
  // #4546: lists and loads the skills of a connected MCP server (`experimental.mcp_skills`, stated
  // off). Keiko admits skills only as sanitized copies, so remote skill text stays out of a run.
  refused("experimental-unadmitted", 4546, ["C04", "T17"], ["opencode.mcp.skill"]),
  refused("keiko-owns-configuration", 4271, ["S11"], ["opencode.provider.claude-agent"]),
  // #4679: withheld at the source (`OPENCODE_WITHHELD_BUILT_IN_PLUGINS`). `cancel` ends background
  // work, which Keiko stops through the job operations; `classify` makes model calls of its own;
  // Code Mode agents start child agents from a program.
  refused("not-yet-implemented", 4679, ["T13", "T16"], ["opencode.tool.cancel"]),
  refused("experimental-unadmitted", 4679, ["S11"], ["opencode.tool.classify"]),
  refused("experimental-unadmitted", 4679, ["T16", "T21"], ["opencode.tool.codemode-agents"]),
  configurationPlugin("identities", ["S11"], ["opencode.config.identity"]),
  // #4940: withheld at the source (`OPENCODE_WITHHELD_BUILT_IN_PLUGINS`): a session that creates and
  // messages sessions, model discovery and a mode that works against a 24-hour deadline.
  refused("experimental-unadmitted", 4940, ["S03", "T16"], ["opencode.tool.cross-session"]),
  refused("keiko-owns-configuration", 4940, ["S11"], ["opencode.provider.discovery"]),
  refused("keiko-owns-authority", 4940, ["S11"], ["opencode.provider.openai.persistent-reminders"]),
  refused(
    "leaves-machine",
    3905,
    ["S11"],
    ["opencode.wellknown", "opencode.models.dev", "opencode.provider.opencode"],
  ),
  refused(
    "leaves-machine",
    3900,
    ["T15"],
    [
      "opencode.websearch.exa",
      "opencode.websearch.firecrawl",
      "opencode.websearch.parallel",
      "opencode.websearch.perplexity",
      "opencode.websearch.tavily",
      "opencode.websearch.tinyfish",
    ],
  ),
  refused(
    "keiko-owns-configuration",
    3905,
    ["S11"],
    [
      "opencode.provider.amazon.bedrock",
      "opencode.provider.azure",
      "opencode.provider.bifrost",
      "opencode.provider.cerebras",
      "opencode.provider.chatgpt",
      "opencode.provider.claude-context-caps",
      "opencode.provider.cloudflare.ai.gateway",
      "opencode.provider.cloudflare.workers.ai",
      "opencode.provider.databricks",
      "opencode.provider.digitalocean",
      "opencode.provider.github.copilot",
      "opencode.provider.google-ai-plan",
      "opencode.provider.gitlab",
      "opencode.provider.google.vertex",
      "opencode.provider.kilo",
      "opencode.provider.kong",
      "opencode.provider.litellm",
      "opencode.provider.llmgateway",
      "opencode.provider.lmstudio",
      "opencode.provider.modal",
      "opencode.provider.neon",
      "opencode.provider.nvidia",
      "opencode.provider.ollama",
      "opencode.provider.openai",
      "opencode.provider.openai-context-caps",
      "opencode.provider.openrouter",
      "opencode.provider.poe",
      "opencode.provider.portkey",
      "opencode.provider.sap.ai.core",
      "opencode.provider.snowflake.cortex",
      "opencode.provider.vllm",
      "opencode.provider.xai",
      "opencode.provider.zenmux",
    ],
  ),
]);

const PLUGIN_DISPOSITIONS: ReadonlyMap<string, OpenCodePluginDisposition> = new Map(
  OPENCODE_PLUGIN_DISPOSITIONS.map((entry) => [entry.name, entry.disposition]),
);

/** The disposition of one built-in plugin id, or `undefined` when none exists. */
export function openCodePluginDisposition(id: string): OpenCodePluginDisposition | undefined {
  return PLUGIN_DISPOSITIONS.get(id);
}

const CONFIGURATION_DISPOSITIONS: ReadonlyMap<string, OpenCodeConfigurationDisposition> = new Map(
  OPENCODE_CONFIGURATION_DISPOSITIONS.map((entry) => [entry.name, entry.disposition]),
);

/** The disposition of one configuration setting path, or `undefined` when none exists. */
export function openCodeConfigurationDisposition(
  path: string,
): OpenCodeConfigurationDisposition | undefined {
  return CONFIGURATION_DISPOSITIONS.get(path);
}

const ADMITTED_ENDPOINTS: ReadonlySet<string> = new Set(OPENCODE_V2_APPROVED_ENDPOINTS);
const EXPLICIT_DISPOSITIONS: ReadonlyMap<string, OpenCodeServiceDispositionEntry> = new Map(
  OPENCODE_SERVICE_DISPOSITIONS.map((entry) => [entry.name, entry]),
);

/**
 * The disposition of one inventory operation: `admitted` exactly when its method and path are in
 * the digest-pinned protocol surface, otherwise the explicit entry, or `undefined` when none
 * exists (which the inventory test refuses).
 */
export function openCodeServiceDisposition(
  operation: OpenCodeServiceOperation,
): OpenCodeServiceDisposition | undefined {
  if (ADMITTED_ENDPOINTS.has(describeOperation(operation))) return { kind: "admitted" };
  return EXPLICIT_DISPOSITIONS.get(operation.operationId)?.disposition;
}
