import { bffFetchJson } from "./http";

const DAMAGED_DATA_PATH = "/api/workspace/damaged-data";
const DAMAGED_DATA_STORES = ["chats", "knowledge", "memory", "editor"] as const;

export type DamagedDataStore = (typeof DAMAGED_DATA_STORES)[number];

const KNOWN_STORES: ReadonlySet<unknown> = new Set(DAMAGED_DATA_STORES);

/** A database Keiko could not read, put aside and replaced with an empty one. */
export interface DamagedDataFile {
  readonly store: DamagedDataStore;
  /** When Keiko put it aside. */
  readonly at: string;
  /** Where the original lies now. */
  readonly path: string;
}

function isDamagedDataFile(value: unknown): value is DamagedDataFile {
  if (typeof value !== "object" || value === null) return false;
  if (!("store" in value) || !("at" in value) || !("path" in value)) return false;
  return (
    KNOWN_STORES.has(value.store) && typeof value.at === "string" && typeof value.path === "string"
  );
}

function filesOf(answer: { readonly files?: unknown }): readonly DamagedDataFile[] {
  if (!Array.isArray(answer.files) || !answer.files.every(isDamagedDataFile))
    throw new TypeError("The list of damaged data has an unknown shape.");
  return answer.files;
}

/** The files whose message nobody has closed, the latest first. */
export async function fetchDamagedData(): Promise<readonly DamagedDataFile[]> {
  return filesOf(
    await bffFetchJson<{ readonly files?: unknown }>(
      DAMAGED_DATA_PATH,
      { signal: AbortSignal.timeout(15_000) },
      // A browser that is not connected is told so elsewhere; it asks again once it is.
      { unpairedProjection: () => ({ files: [] }) },
    ),
  );
}

/** Closes the message about the store of `latest`, for that file and the ones before it. */
export async function closeDamagedDataMessage(
  latest: DamagedDataFile,
): Promise<readonly DamagedDataFile[]> {
  return filesOf(
    await bffFetchJson<{ readonly files?: unknown }>(DAMAGED_DATA_PATH, {
      method: "PUT",
      body: JSON.stringify({ store: latest.store, through: latest.at }),
      keepalive: true,
      signal: AbortSignal.timeout(15_000),
    }),
  );
}
