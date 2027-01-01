import { closeSync, openSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { resolveKnowledgeStorePath } from "@oscharko-dev/keiko-local-knowledge";
import { MEMORY_DB_FILENAME, resolveMemoryDir } from "@oscharko-dev/keiko-memory-vault";
import { FILE_MODE } from "@oscharko-dev/keiko-security/fs-hardening";
import { editorSettingsUserRecordPath } from "./editor/settings/editorSettingsStore.js";
import { newCorrelationId } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { readJsonObject } from "./files.js";
import { processServerLogSink } from "./process-log-sink.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

/**
 * Tells the person that Keiko could not read one of its databases, put it aside and started with an
 * empty one. The databases put aside are themselves the record: every store renames a damaged file to
 * `<database>.corrupt.<time>` before it opens a new one, so nothing that ends the process in between
 * can lose the message. A person who has read it leaves a mark beside the file; the file stays.
 */

export const DAMAGED_DATA_STORES = ["chats", "knowledge", "memory", "editor"] as const;
export type DamagedDataStore = (typeof DAMAGED_DATA_STORES)[number];

/** Starts with the name of the database put aside, so `keiko-cli` state-paths.ts owns it too. */
export const DAMAGED_DATA_SEEN_SUFFIX = ".acknowledged";

export interface DamagedDataFile {
  readonly store: DamagedDataStore;
  /** When Keiko put the file aside, as an ISO time. */
  readonly at: string;
  /** Where the original lies now. */
  readonly path: string;
}

type DamagedDataDeps = Pick<UiHandlerDeps, "uiDbPath" | "env" | "activityLog" | "diagnostics">;

const MAX_BODY_BYTES = 256;
const TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/u;

const NOTICE_CLOSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.damaged-notice-closed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "damaged-data.closeDamagedDataNotice",
  fields: {
    store: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: DAMAGED_DATA_STORES,
    },
    fileCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["ui-store-corruption"],
  proofIds: ["store.damaged-notice-closed.line"],
  releaseImpact: "patch",
});

/** `undefined` for a name that is not a database put aside: its sidecars, its report, any other file. */
function putAsideAt(database: string, name: string): string | undefined {
  const prefix = `${database}.corrupt.`;
  if (!name.startsWith(prefix)) return undefined;
  const parts = TIME.exec(name.slice(prefix.length));
  if (parts === null) return undefined;
  const at = `${parts[1] ?? ""}T${parts[2] ?? ""}:${parts[3] ?? ""}:${parts[4] ?? ""}.${parts[5] ?? ""}Z`;
  return Number.isNaN(Date.parse(at)) ? undefined : at;
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/** A folder that does not exist holds nothing. One that cannot be read is an error, never "nothing". */
function filesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function databaseOf(store: DamagedDataStore, deps: DamagedDataDeps): string | undefined {
  if (store === "memory") return join(resolveMemoryDir(undefined, deps.env), MEMORY_DB_FILENAME);
  if (deps.uiDbPath === undefined || store === "chats") return deps.uiDbPath;
  if (store === "editor") return editorSettingsUserRecordPath(dirname(deps.uiDbPath));
  return resolveKnowledgeStorePath({ runtimeStateDir: dirname(deps.uiDbPath) });
}

function putAside(store: DamagedDataStore, deps: DamagedDataDeps): readonly DamagedDataFile[] {
  const database = databaseOf(store, deps);
  if (database === undefined) return [];
  const folder = dirname(database);
  const names = filesIn(folder);
  const seen = new Set(names.filter((name) => name.endsWith(DAMAGED_DATA_SEEN_SUFFIX)));
  return names.flatMap((name) => {
    const at = putAsideAt(basename(database), name);
    if (at === undefined || seen.has(`${name}${DAMAGED_DATA_SEEN_SUFFIX}`)) return [];
    return [{ store, at, path: join(folder, name) }];
  });
}

/**
 * Every database put aside whose message the person has not closed, the latest first. A folder that
 * cannot be looked at is reported and does not hide what the others say.
 */
export function unreadDamagedData(
  deps: DamagedDataDeps,
  correlationId = newCorrelationId(),
): readonly DamagedDataFile[] {
  return DAMAGED_DATA_STORES.flatMap((store) => {
    try {
      return putAside(store, deps);
    } catch (error) {
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId,
          operation: "store.damaged-data.read",
          source: `damaged-data.${store}`,
          error,
          summary: "server-operation-failed",
          redact: (): string => "server-operation-failed",
        }),
      );
      return [];
    }
  }).sort((a, b) => b.at.localeCompare(a.at));
}

function answer(ctx: RouteContext, deps: DamagedDataDeps): RouteResult {
  return {
    status: 200,
    body: { files: unreadDamagedData(deps, ctx.correlationId) },
    headers: { "Cache-Control": "no-store" },
  };
}

export function readDamagedData(ctx: RouteContext, deps: DamagedDataDeps): RouteResult {
  return answer(ctx, deps);
}

function markSeen(file: DamagedDataFile): void {
  try {
    closeSync(openSync(`${file.path}${DAMAGED_DATA_SEEN_SUFFIX}`, "wx", FILE_MODE));
  } catch (error) {
    // Another window closed the same message first.
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

interface CloseRequest {
  readonly store: DamagedDataStore;
  readonly through: string;
}

function closeRequest(body: object): CloseRequest | undefined {
  if (!("store" in body) || !("through" in body) || Object.keys(body).length !== 2)
    return undefined;
  const store = DAMAGED_DATA_STORES.find((known) => known === body.store);
  const { through } = body;
  if (store === undefined || typeof through !== "string" || Number.isNaN(Date.parse(through)))
    return undefined;
  return { store, through };
}

const REFUSED: RouteResult = {
  status: 400,
  body: errorBody("BAD_REQUEST", "Name the data and the time of the message that was read."),
};

/** Closes the message about one store, up to the file the person was shown and none after it. */
export async function closeDamagedDataNotice(
  ctx: RouteContext,
  deps: DamagedDataDeps,
): Promise<RouteResult> {
  const request = closeRequest(await readJsonObject(ctx.req, MAX_BODY_BYTES));
  if (request === undefined) return REFUSED;
  const read = unreadDamagedData(deps, ctx.correlationId).filter(
    ({ store, at }) => store === request.store && at <= request.through,
  );
  for (const file of read) markSeen(file);
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NOTICE_CLOSED_OPERATION,
      { correlationId: ctx.correlationId ?? newCorrelationId() },
      { store: request.store, fileCount: read.length, completeness: "complete", loss: "none" },
    ),
  );
  return answer(ctx, deps);
}
