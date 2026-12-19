import { createHash } from "node:crypto";
import { join } from "node:path";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  OwnerPrivateFileRefused,
  readOwnerPrivateFile,
  readOwnerPrivateFileAsync,
} from "../ownerPrivateStateFile.js";
import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts";
import { parseMcpServerRegistry } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

/**
 * The operator's MCP server registry file (#3903, parity row C04): `<stateDir>/mcp-servers.json`,
 * owned by the user Keiko runs as and writable by nobody else. It is read when a consumer needs it
 * (a native coding run at launch), so an operator's edit applies to the next run without a restart.
 * A missing file is an empty registry; a file Keiko cannot trust or parse admits no server at all
 * rather than a partial set. Nothing of the file's content enters the log: counts, the closed
 * outcome and a digest of what was admitted.
 */
export const MCP_SERVER_REGISTRY_FILE = "mcp-servers.json";
export const MAX_REGISTRY_BYTES = 64 * 1024;

const LOAD_STATES = ["absent", "loaded", "refused"] as const;
type McpRegistryLoadState = (typeof LOAD_STATES)[number];
const LOAD_REASONS = [
  "malformed",
  "schema-version",
  "too-many-servers",
  "server-invalid",
  "duplicate-server",
  "not-regular-file",
  "not-owner-private",
  "too-large",
  "unreadable",
  "not-json",
] as const;
type McpRegistryLoadReason = (typeof LOAD_REASONS)[number];

const MCP_REGISTRY_LOADED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "mcp.registry.loaded",
  category: "process",
  owner: "keiko-server",
  emitter: "mcp.mcpServerRegistry.recordMcpRegistryLoaded",
  fields: {
    consumer: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["coding-run", "settings", "chat"],
    },
    state: { type: "string", dataClass: "closed-enum", required: true, values: [...LOAD_STATES] },
    serverCount: { type: "integer", dataClass: "count", required: true },
    enabledServerCount: { type: "integer", dataClass: "count", required: true },
    remoteServerCount: { type: "integer", dataClass: "count", required: true },
    toolCount: { type: "integer", dataClass: "count", required: true },
    // SHA-256 over the admitted definitions, so the exact registry a run saw is reconstructable.
    registrySha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...LOAD_REASONS],
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["mcp-registry"],
  proofIds: ["mcp.registry.loaded.emitted-line"],
  releaseImpact: "patch",
});

export interface McpServerRegistryLoad {
  readonly state: McpRegistryLoadState;
  readonly servers: readonly McpServerDefinition[];
  readonly reason?: McpRegistryLoadReason | undefined;
  readonly generation?: string;
}

function parsedRegistry(bytes: Buffer | undefined): McpServerRegistryLoad {
  if (bytes === undefined) return { state: "absent", servers: [] };
  const parsed = parseMcpServerRegistry(JSON.parse(bytes.toString("utf8")) as unknown);
  return parsed.ok
    ? {
        state: "loaded",
        servers: parsed.servers,
        ...(parsed.generation === undefined ? {} : { generation: parsed.generation }),
      }
    : { state: "refused", servers: [], reason: parsed.reason };
}

function refusalOf(error: unknown): McpRegistryLoadReason {
  if (error instanceof OwnerPrivateFileRefused) return error.reason;
  if (error instanceof SyntaxError) return "not-json";
  return (error as NodeJS.ErrnoException).code === "ELOOP" ? "not-regular-file" : "unreadable";
}

interface McpRegistryLoadInput {
  readonly stateDir: string;
  readonly activityLog: ServerLogSink | undefined;
  readonly correlationId: string;
  readonly consumer?: "coding-run" | "settings" | "chat";
}

/**
 * Reads the registry for one consumer and records the outcome, once per request and content; never
 * throws.
 */
export function loadMcpServerRegistry(input: McpRegistryLoadInput): McpServerRegistryLoad {
  try {
    const bytes = readOwnerPrivateFile(registryPath(input), MAX_REGISTRY_BYTES);
    return reportLoad(input, parsedRegistry(bytes));
  } catch (error) {
    // A file Keiko cannot trust admits no server; the closed reason and the frames are the evidence.
    return reportLoad(input, { state: "refused", servers: [], reason: refusalOf(error) }, error);
  }
}

export async function loadMcpServerRegistryAsync(
  input: McpRegistryLoadInput,
  signal: AbortSignal,
): Promise<McpServerRegistryLoad> {
  try {
    const bytes = await readOwnerPrivateFileAsync(registryPath(input), MAX_REGISTRY_BYTES, signal);
    signal.throwIfAborted();
    return reportLoad(input, parsedRegistry(bytes));
  } catch (error) {
    signal.throwIfAborted();
    return reportLoad(input, { state: "refused", servers: [], reason: refusalOf(error) }, error);
  }
}

function registryPath(input: McpRegistryLoadInput): string {
  return join(input.stateDir, MCP_SERVER_REGISTRY_FILE);
}

function reportLoad(
  input: McpRegistryLoadInput,
  load: McpServerRegistryLoad,
  error?: unknown,
): McpServerRegistryLoad {
  recordMcpRegistryLoaded(input.activityLog, input.correlationId, load, error, input.consumer);
  return load;
}

function registryDigest(servers: readonly McpServerDefinition[]): string | undefined {
  if (servers.length === 0) return undefined;
  return createHash("sha256").update(JSON.stringify(servers), "utf8").digest("hex");
}

/** Requests whose last recorded registry is remembered; the oldest is forgotten first. */
const RECORDED_READS_MAX = 512;
const recordedReads = new WeakMap<ServerLogSink, Map<string, string>>();

/**
 * Whether this read shows the request the registry its last line already states. One Chat turn reads
 * the registry at every trust decision, more than thirty times with seven servers, and each read
 * wrote the same line (Activity Log, 2026-12-12). The file is still read every time; only the
 * repeated line is left out. A changed registry is a new line, and so is every refused read and
 * every read without a request to tie it to.
 */
function repeatsRecordedRead(
  activityLog: ServerLogSink,
  correlationId: string,
  consumer: string,
  load: McpServerRegistryLoad,
  digest: string | undefined,
): boolean {
  if (correlationId === UNKNOWN_CORRELATION_ID) return false;
  const reads = recordedReads.get(activityLog) ?? new Map<string, string>();
  recordedReads.set(activityLog, reads);
  const request = `${consumer}:${correlationId}`;
  if (load.state === "refused") {
    // The refusal is the request's last line now: the registry it reads next is recorded again.
    reads.delete(request);
    return false;
  }
  const content = `${load.state}:${digest ?? ""}`;
  const repeated = reads.get(request) === content;
  reads.delete(request);
  reads.set(request, content);
  if (reads.size > RECORDED_READS_MAX) {
    const oldest = reads.keys().next();
    if (oldest.done !== true) reads.delete(oldest.value);
  }
  return repeated;
}

export function recordMcpRegistryLoaded(
  activityLog: ServerLogSink | undefined,
  correlationId: string,
  load: McpServerRegistryLoad,
  error?: unknown,
  consumer: "coding-run" | "settings" | "chat" = "coding-run",
): void {
  const enabled = load.servers.filter((server) => server.enabled);
  const digest = registryDigest(load.servers);
  if (activityLog === undefined) return;
  if (repeatsRecordedRead(activityLog, correlationId, consumer, load, digest)) return;
  activityLog.write(
    activityLogEvent(
      MCP_REGISTRY_LOADED_OPERATION,
      { correlationId, ...(load.state === "refused" ? { level: "warn" as const } : {}) },
      {
        consumer,
        state: load.state,
        serverCount: load.servers.length,
        enabledServerCount: enabled.length,
        remoteServerCount: enabled.filter((server) => server.transport.kind === "remote").length,
        toolCount: enabled.reduce((total, server) => total + Object.keys(server.tools).length, 0),
        ...(digest === undefined ? {} : { registrySha256: digest }),
        ...(load.reason === undefined ? {} : { reason: load.reason }),
        ...(error === undefined
          ? {}
          : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
      },
    ),
  );
}
