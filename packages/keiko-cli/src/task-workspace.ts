import { Buffer } from "node:buffer";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type {
  WorkspaceCleanupMode,
  WorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts";
import {
  isWorkspaceCleanupMode,
  isWorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OPERATOR_CAPABILITY_HEADER,
  operatorCapabilityFileName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { resolveLoopbackEndpoint, type LoopbackEndpointOptions } from "./loopback-endpoint.js";
import { resolveStateDir } from "./state-paths.js";
import type { CliIo } from "./runner.js";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
type ValueOption = "--root" | "--host" | "--port" | "--strategy" | "--mode" | "--state-dir";

const VALUE_OPTIONS: ReadonlySet<string> = new Set<ValueOption>([
  "--root",
  "--host",
  "--port",
  "--strategy",
  "--mode",
  "--state-dir",
]);
const ENDPOINT_OPTIONS: ReadonlySet<string> = new Set(["--host", "--port", "--state-dir"]);
const OPERATOR_CAPABILITY_MAX_BYTES = 1024;
const OPERATOR_CAPABILITY_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const RESPONSE_MAX_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const REQUESTED_BY = "keiko-cli";
const RESERVED_WORKSPACE_IDS: ReadonlySet<string> = new Set<string>(["", ".", ".."]);
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

const USAGE = `Usage:
  keiko task-workspace reconciliation [--root PATH] [--host HOST] [--port PORT]
  keiko task-workspace health [--root PATH] [--host HOST] [--port PORT]
  keiko task-workspace repair <workspaceId> --strategy <strategy> --approve [--host HOST] [--port PORT]
  keiko task-workspace cleanup <workspaceId> --mode request|complete --approve [--host HOST] [--port PORT]
  keiko task-workspace cleanup-orphans [--root PATH] --approve [--host HOST] [--port PORT]

Reconciliation reads its persisted report. Health performs a live, read-only filesystem and Git
probe. Neither command starts recovery. Mutating commands require the explicit --approve flag.
The local server is resolved from
--host/--port, KEIKO_UI_HOST/KEIKO_UI_PORT, or the standard loopback defaults. The commands present
the operator capability that the running UI keeps in its state directory (--state-dir,
KEIKO_STATE_DIR, or ./.keiko, as for keiko start).
`;

interface ParsedTokens {
  readonly positionals: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly approved: boolean;
}

interface TaskWorkspaceRequest {
  readonly endpoint: LoopbackEndpointOptions;
  readonly stateDir: string | undefined;
  readonly path: string;
  readonly init: Omit<RequestInit, "headers"> & {
    readonly headers: Readonly<Record<string, string>>;
  };
}

interface ParsedJsonResponse {
  readonly valid: boolean;
  readonly value: unknown;
}

export interface TaskWorkspaceCliDeps {
  readonly fetchImpl?: FetchFn | undefined;
  readonly cwd?: string | undefined;
  readonly createTimeoutSignal?: ((timeoutMs: number) => AbortSignal) | undefined;
}

function parseTokens(args: readonly string[]): ParsedTokens | null {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  let approved = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) return null;
    if (arg === "--approve") {
      if (approved) return null;
      approved = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (!VALUE_OPTIONS.has(arg) || values.has(arg)) return null;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return null;
    values.set(arg, value);
    index += 1;
  }
  return { positionals, values, approved };
}

function usesOnlyOptions(tokens: ParsedTokens, allowed: ReadonlySet<string>): boolean {
  return Array.from(tokens.values.keys()).every(
    (option) => ENDPOINT_OPTIONS.has(option) || allowed.has(option),
  );
}

function endpointOptions(tokens: ParsedTokens): LoopbackEndpointOptions {
  return { host: tokens.values.get("--host"), port: tokens.values.get("--port") };
}

function hasInvalidExplicitRoot(tokens: ParsedTokens): boolean {
  const root = tokens.values.get("--root");
  return root?.trim().length === 0;
}

function reportRequest(
  kind: "reconciliation" | "health",
  tokens: ParsedTokens,
): TaskWorkspaceRequest | null {
  if (tokens.approved || tokens.positionals.length !== 0) return null;
  if (!usesOnlyOptions(tokens, new Set(["--root"]))) return null;
  if (hasInvalidExplicitRoot(tokens)) return null;
  const search = new URLSearchParams();
  const root = tokens.values.get("--root");
  if (root !== undefined) search.set("root", root);
  const query = search.size === 0 ? "" : `?${search.toString()}`;
  return {
    endpoint: endpointOptions(tokens),
    stateDir: tokens.values.get("--state-dir"),
    path: `/api/task-workspaces/${kind}${query}`,
    init: { method: "GET", headers: { accept: "application/json" } },
  };
}

function mutationInit(body: unknown): TaskWorkspaceRequest["init"] {
  return {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-keiko-csrf": "1",
    },
    body: JSON.stringify(body),
  };
}

function repairRequest(tokens: ParsedTokens): TaskWorkspaceRequest | null {
  const strategy = tokens.values.get("--strategy");
  const workspaceId = tokens.positionals[0];
  if (
    !tokens.approved ||
    tokens.positionals.length !== 1 ||
    workspaceId === undefined ||
    RESERVED_WORKSPACE_IDS.has(workspaceId) ||
    !usesOnlyOptions(tokens, new Set(["--strategy"])) ||
    !isWorkspaceRecoveryStrategy(strategy)
  ) {
    return null;
  }
  return approvedWorkspaceMutation(tokens, workspaceId, "repair", { strategy });
}

function approvedWorkspaceMutation(
  tokens: ParsedTokens,
  workspaceId: string,
  action: "repair" | "cleanup",
  detail:
    { readonly strategy: WorkspaceRecoveryStrategy } | { readonly mode: WorkspaceCleanupMode },
): TaskWorkspaceRequest {
  return {
    endpoint: endpointOptions(tokens),
    stateDir: tokens.values.get("--state-dir"),
    path: `/api/task-workspaces/${encodeURIComponent(workspaceId)}/${action}`,
    init: mutationInit({ requestedBy: REQUESTED_BY, ...detail, operatorApproved: true }),
  };
}

function cleanupRequest(tokens: ParsedTokens): TaskWorkspaceRequest | null {
  const mode = tokens.values.get("--mode");
  const workspaceId = tokens.positionals[0];
  if (
    !tokens.approved ||
    tokens.positionals.length !== 1 ||
    workspaceId === undefined ||
    RESERVED_WORKSPACE_IDS.has(workspaceId) ||
    !usesOnlyOptions(tokens, new Set(["--mode"])) ||
    !isWorkspaceCleanupMode(mode)
  ) {
    return null;
  }
  return approvedWorkspaceMutation(tokens, workspaceId, "cleanup", { mode });
}

function cleanupOrphansRequest(tokens: ParsedTokens): TaskWorkspaceRequest | null {
  if (!tokens.approved || tokens.positionals.length !== 0) return null;
  if (!usesOnlyOptions(tokens, new Set(["--root"]))) return null;
  if (hasInvalidExplicitRoot(tokens)) return null;
  const root = tokens.values.get("--root");
  return {
    endpoint: endpointOptions(tokens),
    stateDir: tokens.values.get("--state-dir"),
    path: "/api/task-workspaces/cleanup/orphans",
    init: mutationInit({
      requestedBy: REQUESTED_BY,
      ...(root === undefined ? {} : { root }),
      operatorApproved: true,
    }),
  };
}

function parseRequest(args: readonly string[]): TaskWorkspaceRequest | "help" | null {
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h") return "help";
  const tokens = parseTokens(args.slice(1));
  if (tokens === null) return null;
  if (command === "reconciliation" || command === "health") return reportRequest(command, tokens);
  if (command === "repair") return repairRequest(tokens);
  if (command === "cleanup") return cleanupRequest(tokens);
  if (command === "cleanup-orphans") return cleanupOrphansRequest(tokens);
  return null;
}

async function readBoundedResponseBody(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      totalBytes += chunk.value.byteLength;
      if (totalBytes > RESPONSE_MAX_BYTES) {
        await reader.cancel();
        throw new RangeError("task-workspace response exceeds the size limit");
      }
      chunks.push(Buffer.from(chunk.value));
      chunk = await reader.read();
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function readJsonResponse(response: Response): Promise<ParsedJsonResponse> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > RESPONSE_MAX_BYTES) {
    await response.body?.cancel();
    throw new RangeError("task-workspace response exceeds the size limit");
  }
  const body = await readBoundedResponseBody(response);
  if (body.trim().length === 0) return { valid: true, value: null };
  try {
    return { valid: true, value: JSON.parse(body) as unknown };
  } catch {
    return { valid: false, value: null };
  }
}

function responseErrorCode(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return undefined;
  const error = payload.error;
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" && SAFE_ERROR_CODE.test(error.code)
    ? error.code
    : undefined;
}

/**
 * The operator capability the UI on `port` published in `stateDir`, or none when that UI published
 * none. A file that is not the expected small JSON document fails the command instead.
 */
function readOperatorCapability(stateDir: string, port: number): string | undefined {
  const path = join(stateDir, operatorCapabilityFileName(port));
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, "utf8");
  if (Buffer.byteLength(raw) > OPERATOR_CAPABILITY_MAX_BYTES)
    throw new RangeError("operator capability file exceeds the size limit");
  const parsed = JSON.parse(raw) as unknown;
  const token =
    typeof parsed === "object" && parsed !== null && "token" in parsed ? parsed.token : undefined;
  if (typeof token !== "string" || !OPERATOR_CAPABILITY_TOKEN.test(token))
    throw new TypeError("operator capability file is malformed");
  return token;
}

async function executeRequest(
  request: TaskWorkspaceRequest,
  io: CliIo,
  env: EnvSource,
  cwd: string,
  fetchImpl: FetchFn,
  createTimeoutSignal: (timeoutMs: number) => AbortSignal,
): Promise<number> {
  const endpoint = resolveLoopbackEndpoint(request.endpoint, env);
  if (endpoint === null) {
    io.err(USAGE);
    return 2;
  }
  try {
    const capability = readOperatorCapability(
      resolveStateDir(cwd, env, request.stateDir),
      endpoint.port,
    );
    const response = await fetchImpl(`${endpoint.baseUrl}${request.path}`, {
      ...request.init,
      headers:
        capability === undefined
          ? request.init.headers
          : { ...request.init.headers, [OPERATOR_CAPABILITY_HEADER]: capability },
      redirect: "error",
      signal: createTimeoutSignal(REQUEST_TIMEOUT_MS),
    });
    const parsed = await readJsonResponse(response);
    if (!response.ok) {
      const code = parsed.valid
        ? (responseErrorCode(parsed.value) ?? "UNSPECIFIED_ERROR")
        : "UNSPECIFIED_ERROR";
      io.err(`keiko task-workspace: HTTP ${String(response.status)} (${code}).\n`);
      return 1;
    }
    if (!parsed.valid) {
      io.err("keiko task-workspace: invalid JSON response.\n");
      return 1;
    }
    io.out(`${JSON.stringify(parsed.value, null, 2)}\n`);
    return 0;
  } catch (error: unknown) {
    const kind = error instanceof Error ? error.name : "UnknownError";
    io.err(`keiko task-workspace: request failed (${kind}).\n`);
    return 1;
  }
}

export async function runTaskWorkspaceCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource = {},
  deps: TaskWorkspaceCliDeps = {},
): Promise<number> {
  const request = parseRequest(args);
  if (request === "help") {
    io.out(USAGE);
    return 0;
  }
  if (request === null) {
    io.err(USAGE);
    return 2;
  }
  return executeRequest(
    request,
    io,
    env,
    deps.cwd ?? process.cwd(),
    deps.fetchImpl ?? fetch,
    deps.createTimeoutSignal ?? ((timeoutMs): AbortSignal => AbortSignal.timeout(timeoutMs)),
  );
}
