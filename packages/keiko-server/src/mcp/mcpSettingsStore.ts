import { createHash, randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { join } from "node:path";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  McpServerDefinition,
  McpSettingsImportIssue,
  McpSettingsSnapshot,
  McpSettingsUpdate,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  parseMcpSettingsUpdate,
  mcpServerSecretReferences,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { savePrivateJson, serializePrivateJson } from "../private-json.js";
import {
  createMcpServerSecretStore,
  type McpOAuthCredentialStoreInput,
} from "./mcpOAuthCredentialStore.js";
import {
  loadMcpServerRegistry,
  loadMcpServerRegistryAsync,
  MAX_REGISTRY_BYTES,
  MCP_SERVER_REGISTRY_FILE,
  type McpServerRegistryLoad,
} from "./mcpServerRegistry.js";

const UPDATED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "mcp.settings.updated",
  category: "security",
  owner: "keiko-server",
  emitter: "mcp.mcpSettingsStore.recordMcpSettingsUpdate",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["applied", "conflict", "reconciled", "import-ready", "import-invalid"],
    },
    serverCount: { type: "integer", dataClass: "count", required: true },
    secretCount: { type: "integer", dataClass: "count", required: true },
    importIntent: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["preview", "save"],
    },
    importCount: { type: "integer", dataClass: "count", required: false },
    importIssue: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "syntax",
        "duplicate-key",
        "shape",
        "empty",
        "capacity",
        "name",
        "duplicate",
        "type",
        "options",
        "local",
        "remote",
        "credentials",
        "size",
      ],
    },
    registrySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    credentialContext: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["persistent", "process-scoped"],
    },
    credentialCleanup: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "pending"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["mcp-registry"],
  proofIds: ["mcp.settings.updated.emitted-line"],
  releaseImpact: "minor",
});

interface McpServerAdmission {
  readonly server: McpServerDefinition;
  readonly generation: AbortSignal;
}

export interface McpSettingsStore {
  readonly revoke: (name: string, correlationId: string) => void;
  readonly read: (correlationId: string) => McpSettingsSnapshot;
  /** Select the enabled definition and its generation from the same verified Settings read. */
  readonly admitServer: (name: string, correlationId: string) => McpServerAdmission | undefined;
  /** Revoked synchronously when the committed definition changes, is disabled, or disappears. */
  readonly generation: (server: McpServerDefinition, correlationId: string) => AbortSignal;
  /** Nested generation checks reuse a proof only during this callback's synchronous work. */
  readonly withinConnectionDecision: <Result>(
    server: McpServerDefinition,
    use: () => Result,
  ) => Result;
  /** Whole-catalog authority changes also when an unrelated server is added. */
  readonly revisionSignal: (revision: string, correlationId: string) => AbortSignal;
  readonly update: (
    update: McpSettingsUpdate,
    correlationId: string,
  ) => { readonly ok: boolean; readonly snapshot: McpSettingsSnapshot };
  readonly secret: (reference: string, server: McpServerDefinition) => string | undefined;
  /** Verifies the exact connection definition and resolves its credentials from the same read. */
  readonly withAdmittedConnectionSecrets: <Result>(
    server: McpServerDefinition,
    correlationId: string,
    signal: AbortSignal,
    use: (secrets: ReadonlyMap<string, string>) => Result | Promise<Result>,
  ) => Promise<Result>;
  readonly connectionSecrets: (
    server: McpServerDefinition,
    correlationId: string,
  ) => ReadonlyMap<string, string>;
}

function snapshot(
  servers: readonly McpServerDefinition[],
  generation?: string,
): McpSettingsSnapshot {
  const identity = generation === undefined ? servers : { servers, generation };
  return { servers, revision: createHash("sha256").update(JSON.stringify(identity)).digest("hex") };
}

function recordMcpSettingsUpdate(
  log: ServerLogSink | undefined,
  correlationId: string,
  outcome: "applied" | "conflict" | "reconciled" | "import-ready" | "import-invalid",
  state: McpSettingsSnapshot,
  secretCount: number,
  credentialContext?: "persistent" | "process-scoped",
  imported?: {
    readonly importIntent: "preview" | "save";
    readonly importCount: number;
    readonly importIssue?: McpSettingsImportIssue;
  },
): void {
  log?.write(
    activityLogEvent(
      UPDATED,
      { correlationId },
      {
        outcome,
        serverCount: state.servers.length,
        secretCount,
        registrySha256: state.revision,
        credentialCleanup: state.credentialCleanup ?? "complete",
        ...(credentialContext === undefined ? {} : { credentialContext }),
        ...imported,
      },
    ),
  );
}

export function recordMcpSettingsImport(
  log: ServerLogSink | undefined,
  correlationId: string,
  state: McpSettingsSnapshot,
  importIntent: "preview" | "save",
  outcome: "import-ready" | "import-invalid" | "conflict",
  importCount = 0,
  importIssue?: McpSettingsImportIssue,
): void {
  recordMcpSettingsUpdate(log, correlationId, outcome, state, 0, undefined, {
    importIntent,
    importCount,
    ...(importIssue === undefined ? {} : { importIssue }),
  });
}

function readSettings(
  input: McpOAuthCredentialStoreInput & { readonly activityLog?: ServerLogSink },
  correlationId: string,
): McpSettingsSnapshot {
  return registrySnapshot(loadMcpServerRegistry(settingsLoadInput(input, correlationId)));
}

function settingsLoadInput(
  input: StoreInput,
  correlationId: string,
): Parameters<typeof loadMcpServerRegistry>[0] {
  return {
    stateDir: input.stateDir,
    activityLog: input.activityLog,
    correlationId,
    consumer: "settings",
  };
}

function registrySnapshot(current: McpServerRegistryLoad): McpSettingsSnapshot {
  if (current.state === "refused") throw new TypeError("MCP registry is unavailable");
  return snapshot(current.servers, current.generation);
}

function importEnvironmentFiles(update: McpSettingsUpdate): McpSettingsUpdate {
  const secrets = { ...update.secrets };
  const files = new Map(Object.entries(update.environmentFiles ?? {}));
  const servers = update.servers.map((server) => {
    const file = files.get(server.name);
    if (file === undefined || server.transport.kind !== "local") return server;
    const environment = { ...server.transport.environment };
    const secretEnvironment = { ...server.transport.secretEnvironment };
    for (const [name, value] of Object.entries(parseEnv(file))) {
      if (value === undefined) throw new McpSettingsInputError("MCP environment value is invalid");
      if (value === "") {
        environment[name] = "";
        Reflect.deleteProperty(secretEnvironment, name);
        continue;
      }
      const reference = `KEIKO_MCP_SECRET_${randomUUID().replaceAll("-", "").toUpperCase()}`;
      Reflect.deleteProperty(environment, name);
      secretEnvironment[name] = { secretEnv: reference };
      secrets[reference] = { server: server.name, value };
    }
    return { ...server, transport: { ...server.transport, environment, secretEnvironment } };
  });
  return { expectedRevision: update.expectedRevision, servers, secrets };
}

/** A known configuration refusal, distinct from storage and credential-custody faults. */
export class McpSettingsInputError extends TypeError {}

function registryDocument(
  servers: readonly McpServerDefinition[],
  generation: string,
): Record<string, unknown> {
  return { schemaVersion: 1, generation, servers };
}

export function mcpSettingsFitStorage(servers: readonly McpServerDefinition[]): boolean {
  const document = registryDocument(servers, "00000000-0000-0000-0000-000000000000");
  return Buffer.byteLength(serializePrivateJson(document), "utf8") <= MAX_REGISTRY_BYTES;
}

function validateMcpSettingsStorageSize(servers: readonly McpServerDefinition[]): void {
  if (!mcpSettingsFitStorage(servers))
    throw new McpSettingsInputError("MCP settings exceed the registry size limit");
}

function validUpdate(update: McpSettingsUpdate): McpSettingsUpdate {
  const input = parseMcpSettingsUpdate(update);
  const parsed =
    input === undefined ? undefined : parseMcpSettingsUpdate(importEnvironmentFiles(input));
  const validated =
    parsed === undefined ? undefined : parseMcpSettingsUpdate(sealBearerUrls(parsed));
  if (validated === undefined) throw new McpSettingsInputError("MCP settings are invalid");
  validateMcpSettingsStorageSize(validated.servers);
  return validated;
}

/** Legacy bearer URLs become the existing encrypted Authorization-header configuration. */
function sealBearerUrls(update: McpSettingsUpdate): McpSettingsUpdate {
  const secrets = { ...update.secrets };
  const servers = update.servers.map((server): McpServerDefinition => {
    if (server.transport.kind !== "remote") return server;
    const url = new URL(server.transport.url);
    const values = url.searchParams.getAll("access_token");
    if (values.length === 0) return server;
    const token = values[0];
    if (
      values.length !== 1 ||
      token === undefined ||
      token === "" ||
      Object.keys(server.transport.headers ?? {}).some(
        (name) => name.toLowerCase() === "authorization",
      )
    )
      throw new McpSettingsInputError("MCP URI credentials are ambiguous");
    url.searchParams.delete("access_token");
    if (server.transport.oauth !== undefined)
      return { ...server, transport: { ...server.transport, url: url.href } };
    const reference = `KEIKO_MCP_SECRET_${randomUUID().replaceAll("-", "").toUpperCase()}`;
    secrets[reference] = { server: server.name, value: token };
    return {
      ...server,
      transport: {
        ...server.transport,
        url: url.href,
        headers: {
          ...server.transport.headers,
          Authorization: { secretEnv: reference, prefix: "Bearer " },
        },
      },
    };
  });
  return { ...update, servers, secrets };
}

function secretEntries(
  update: McpSettingsUpdate,
): { reference: string; server: McpServerDefinition; value: string }[] {
  return Object.entries(update.secrets).map(([reference, entry]) => {
    const server = update.servers.find((candidate) => candidate.name === entry.server);
    if (server === undefined) throw new TypeError("MCP secret binding is invalid");
    return { reference, server, value: entry.value };
  });
}

function reconcileSecrets(
  secrets: ReturnType<typeof createMcpServerSecretStore>,
  state: McpSettingsSnapshot,
  log: ServerLogSink | undefined,
  correlationId: string,
): { readonly snapshot: McpSettingsSnapshot; readonly changed: boolean } {
  try {
    const removed = secrets.retain(state.servers.flatMap(mcpServerSecretReferences), state.servers);
    return { snapshot: state, changed: removed > 0 };
  } catch {
    // The committed registry revokes access independently of physical ciphertext cleanup.
    // The next read/update (including a new process) retries against that same durable state.
    const pending = { ...state, credentialCleanup: "pending" as const };
    recordMcpSettingsUpdate(log, correlationId, "reconciled", pending, 0);
    return { snapshot: pending, changed: true };
  }
}

type StoreInput = McpOAuthCredentialStoreInput & { readonly activityLog?: ServerLogSink };
interface ConnectionDecision {
  readonly definition: string;
  proof?: {
    readonly revision: AbortSignal | undefined;
    readonly generation: AbortSignal;
  };
}

class SettingsStore implements McpSettingsStore {
  readonly #secrets: ReturnType<typeof createMcpServerSecretStore>;
  readonly #generations = new Map<string, { definition: string; controller: AbortController }>();
  #revision: { digest: string; controller: AbortController } | undefined;
  readonly #environmentEpoch = randomUUID();
  #credentialContext: { readonly revision: string; readonly scoped: boolean } | undefined;
  #connectionDecision: ConnectionDecision | undefined;
  constructor(private readonly input: StoreInput) {
    this.#secrets = createMcpServerSecretStore(input);
  }
  private processCredentialContext(state: McpSettingsSnapshot): McpSettingsSnapshot {
    return {
      ...state,
      revision: createHash("sha256")
        .update(JSON.stringify([state.revision, this.#environmentEpoch]))
        .digest("hex"),
    };
  }
  private migrateBearerUrls(
    state: McpSettingsSnapshot,
    correlationId: string,
  ): McpSettingsSnapshot {
    const update = sealBearerUrls({
      expectedRevision: state.revision,
      servers: state.servers,
      secrets: {},
    });
    if (JSON.stringify(update.servers) === JSON.stringify(state.servers)) return state;
    const validated = validUpdate(update);
    const entries = secretEntries(validated);
    this.#secrets.put(entries);
    savePrivateJson(
      join(this.input.stateDir, MCP_SERVER_REGISTRY_FILE),
      registryDocument(validated.servers, randomUUID()),
    );
    const migrated = readSettings(this.input, correlationId);
    recordMcpSettingsUpdate(
      this.input.activityLog,
      correlationId,
      "reconciled",
      migrated,
      entries.length,
    );
    return migrated;
  }

  private scopeCredentialContext(
    state: McpSettingsSnapshot,
    correlationId: string,
  ): McpSettingsSnapshot {
    const references = state.servers
      .filter((server) => server.enabled)
      .flatMap(mcpServerSecretReferences);
    let scoped: boolean;
    try {
      scoped = this.#secrets.usesEnvironment(references);
    } catch {
      // An unavailable vault cannot prove that a configured environment credential is shadowed.
      const current = this.processCredentialContext({ ...state, credentialCleanup: "pending" });
      recordMcpSettingsUpdate(
        this.input.activityLog,
        correlationId,
        "reconciled",
        current,
        0,
        "process-scoped",
      );
      this.#credentialContext = { revision: current.revision, scoped: true };
      return current;
    }
    const current = scoped ? this.processCredentialContext(state) : state;
    if (
      (scoped && this.#credentialContext?.revision !== current.revision) ||
      (this.#credentialContext?.scoped === true && !scoped)
    )
      recordMcpSettingsUpdate(
        this.input.activityLog,
        correlationId,
        "reconciled",
        current,
        0,
        scoped ? "process-scoped" : "persistent",
      );
    this.#credentialContext = { revision: current.revision, scoped };
    return current;
  }

  private reconcileGenerations(state: McpSettingsSnapshot): void {
    const { revision: digest, servers } = state;
    if (this.#revision?.digest !== digest) {
      const previous = this.#revision;
      this.#revision = { digest, controller: new AbortController() };
      previous?.controller.abort();
    }
    for (const [name, generation] of this.#generations) {
      const current = servers.find((server) => server.name === name && server.enabled);
      if (current === undefined || JSON.stringify(current) !== generation.definition) {
        this.#generations.delete(name);
        generation.controller.abort();
      }
    }
  }
  readonly revoke = (name: string, correlationId: string): void => {
    const state = this.read(correlationId);
    if (!state.servers.some((server) => server.name === name))
      throw new TypeError("MCP server is unavailable");
    const generation = this.#generations.get(name);
    this.#generations.delete(name);
    generation?.controller.abort();
    const servers = validUpdate({
      expectedRevision: state.revision,
      secrets: {},
      servers: state.servers.map((server) =>
        server.name === name ? { ...server, credentialGeneration: randomUUID() } : server,
      ),
    }).servers;
    savePrivateJson(join(this.input.stateDir, MCP_SERVER_REGISTRY_FILE), {
      schemaVersion: 1,
      generation: randomUUID(),
      servers,
    });
    const next = this.read(correlationId);
    recordMcpSettingsUpdate(this.input.activityLog, correlationId, "reconciled", next, 0);
  };
  readonly read = (correlationId: string): McpSettingsSnapshot =>
    this.reconcileRead(() => readSettings(this.input, correlationId), correlationId);

  private reconcileRead(
    read: () => McpSettingsSnapshot,
    correlationId: string,
  ): McpSettingsSnapshot {
    let current: McpSettingsSnapshot;
    try {
      current = this.scopeCredentialContext(
        this.migrateBearerUrls(read(), correlationId),
        correlationId,
      );
    } catch (error) {
      this.reconcileGenerations(snapshot([]));
      throw error;
    }
    this.reconcileGenerations(current);
    const result = reconcileSecrets(this.#secrets, current, this.input.activityLog, correlationId);
    if (result.changed && result.snapshot.credentialCleanup !== "pending")
      recordMcpSettingsUpdate(
        this.input.activityLog,
        correlationId,
        "reconciled",
        result.snapshot,
        0,
      );
    return result.snapshot;
  }
  readonly revisionSignal = (revision: string, correlationId: string): AbortSignal => {
    this.read(correlationId);
    return this.#revision?.digest === revision
      ? this.#revision.controller.signal
      : AbortSignal.abort();
  };
  readonly admitServer = (name: string, correlationId: string): McpServerAdmission | undefined => {
    const server = this.read(correlationId).servers.find(
      (entry) => entry.name === name && entry.enabled,
    );
    if (server === undefined) return undefined;
    return { server, generation: this.generationForServer(server.name, JSON.stringify(server)) };
  };
  readonly generation = (server: McpServerDefinition, correlationId: string): AbortSignal => {
    const definition = JSON.stringify(server);
    const scope = this.#connectionDecision;
    const decision = scope?.definition === definition ? scope : undefined;
    const known = decision?.proof;
    if (
      known !== undefined &&
      known.revision === this.#revision?.controller.signal &&
      !known.generation.aborted
    )
      return known.generation;
    const state = this.read(correlationId);
    this.requireCurrentDefinition(state, definition);
    const generation = this.generationForServer(server.name, definition);
    if (decision !== undefined)
      decision.proof = { revision: this.#revision?.controller.signal, generation };
    return generation;
  };
  readonly withinConnectionDecision = <Result>(
    server: McpServerDefinition,
    use: () => Result,
  ): Result => this.runConnectionDecision(JSON.stringify(server), use);

  private runConnectionDecision<Result>(
    definition: string,
    use: (decision: ConnectionDecision) => Result,
  ): Result {
    const previous = this.#connectionDecision;
    const decision = previous?.definition === definition ? previous : { definition };
    this.#connectionDecision = decision;
    try {
      return use(decision);
    } finally {
      // An async callback loses the proof as soon as its synchronous part returns.
      this.#connectionDecision = previous;
    }
  }

  private requireCurrentDefinition(state: McpSettingsSnapshot, definition: string): void {
    if (
      state.revision !== this.#revision?.digest ||
      !state.servers.some((current) => current.enabled && JSON.stringify(current) === definition)
    )
      throw new TypeError("MCP server is unavailable");
  }
  private generationForServer(name: string, definition: string): AbortSignal {
    let generation = this.#generations.get(name);
    if (generation === undefined) {
      generation = { definition, controller: new AbortController() };
      this.#generations.set(name, generation);
    }
    return generation.controller.signal;
  }
  readonly secret = (reference: string, server: McpServerDefinition): string | undefined =>
    this.secretValues(this.read(UNKNOWN_CORRELATION_ID), server, [reference]).get(reference);

  readonly withAdmittedConnectionSecrets = async <Result>(
    server: McpServerDefinition,
    correlationId: string,
    signal: AbortSignal,
    use: (secrets: ReadonlyMap<string, string>) => Result | Promise<Result>,
  ): Promise<Result> => {
    signal.throwIfAborted();
    const definition = JSON.stringify(server);
    const accept = (state: McpSettingsSnapshot): Result | Promise<Result> => {
      signal.throwIfAborted();
      this.requireCurrentDefinition(state, definition);
      return this.runConnectionDecision(definition, (decision) => {
        decision.proof = {
          revision: this.#revision?.controller.signal,
          generation: this.generationForServer(server.name, definition),
        };
        return use(this.secretValues(state, server, mcpServerSecretReferences(server)));
      });
    };
    return process.platform === "win32"
      ? this.readWindowsConnectionSettings(correlationId, signal, accept)
      : accept(this.read(correlationId));
  };

  private async readWindowsConnectionSettings<Result>(
    correlationId: string,
    signal: AbortSignal,
    accept: (state: McpSettingsSnapshot) => Result | Promise<Result>,
  ): Promise<Result> {
    const input = settingsLoadInput(this.input, correlationId);
    for (;;) {
      const observed = this.#revision;
      const load = await loadMcpServerRegistryAsync(input, signal);
      signal.throwIfAborted();
      // Another decision may have reconciled a newer registry while inspection was pending.
      if (this.#revision === observed)
        return accept(this.reconcileRead(() => registrySnapshot(load), correlationId));
    }
  }

  readonly connectionSecrets: McpSettingsStore["connectionSecrets"] = (server, correlationId) => {
    const references = mcpServerSecretReferences(server);
    if (references.length === 0) return new Map<string, string>();
    return this.secretValues(this.read(correlationId), server, references);
  };

  private secretValues(
    state: McpSettingsSnapshot,
    server: McpServerDefinition,
    references: readonly string[],
  ): ReadonlyMap<string, string> {
    const values = new Map<string, string>();
    const current = state.servers.find((entry) => entry.name === server.name);
    if (
      current?.enabled !== true ||
      JSON.stringify(current.transport) !== JSON.stringify(server.transport)
    )
      return values;
    const allowed = mcpServerSecretReferences(current);
    for (const reference of references) {
      if (!allowed.includes(reference)) continue;
      const value = this.#secrets.get(reference, current);
      if (value !== undefined) values.set(reference, value);
    }
    return values;
  }
  readonly update = (
    update: McpSettingsUpdate,
    correlationId: string,
  ): { readonly ok: boolean; readonly snapshot: McpSettingsSnapshot } => {
    const validated = validUpdate(update);
    const current = this.read(correlationId);
    if (current.revision !== update.expectedRevision) {
      recordMcpSettingsUpdate(this.input.activityLog, correlationId, "conflict", current, 0);
      return { ok: false, snapshot: current };
    }
    const entries = secretEntries(validated);
    const activeReferences = new Set(current.servers.flatMap(mcpServerSecretReferences));
    for (const entry of entries) {
      if (
        activeReferences.has(entry.reference) &&
        (this.#secrets.usesEnvironment([entry.reference]) ||
          this.#secrets.get(entry.reference, entry.server) !== entry.value)
      )
        throw new McpSettingsInputError("An active MCP credential requires a new reference");
    }
    this.#secrets.put(entries);
    if (JSON.stringify(current.servers) !== JSON.stringify(validated.servers)) {
      // The epoch and definitions commit together: restoring old definitions never restores consent.
      const generation = randomUUID();
      savePrivateJson(
        join(this.input.stateDir, MCP_SERVER_REGISTRY_FILE),
        registryDocument(validated.servers, generation),
      );
    }
    // Resolve the public revision from the committed definitions and current credential custody.
    const committed = this.scopeCredentialContext(
      readSettings(this.input, correlationId),
      correlationId,
    );
    this.reconcileGenerations(committed);
    const next = reconcileSecrets(
      this.#secrets,
      committed,
      this.input.activityLog,
      correlationId,
    ).snapshot;
    recordMcpSettingsUpdate(this.input.activityLog, correlationId, "applied", next, entries.length);
    return { ok: true, snapshot: next };
  };
}

/** One existing registry, one MCP vault and the canonical atomic private-file writer. */
export function createMcpSettingsStore(input: StoreInput): McpSettingsStore {
  return new SettingsStore(input);
}
