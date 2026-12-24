// The Coding Workbench folder, the Local checkout and Files refuse one of Keiko's own data folders
// (#4847). The policy is one predicate; these pins fail when one of these paths stops asking it.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFilesTree } from "./files.js";
import { uiDatabaseFolder } from "./launch-directory.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createInMemoryUiStore } from "./store/index.js";
import { runMigrations } from "./store/schema.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "./task-workspace/active-store.js";
import { withLocalCheckout } from "./task-workspace/local-checkout.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./task-workspace/store.js";
import type { WorkspaceLifecycleService } from "./task-workspace/types.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";

let root: string;
let data: string;
let db: DatabaseSync;

const evidenceStore: EvidenceStore = {
  put: (id): string => id,
  list: (): readonly string[] => [],
  get: (): undefined => undefined,
  delete: (): void => undefined,
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-entry-paths-")));
  data = join(root, "state");
  mkdirSync(data);
  vi.stubEnv("KEIKO_STATE_DIR", data);
  db = new DatabaseSync(":memory:");
  runMigrations(db);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// The data folder is registered, as an older Keiko could have left it.
function registered(): ReturnType<typeof createInMemoryUiStore> {
  const store = createInMemoryUiStore();
  store.createProject(data, "older-registration");
  return store;
}

function workbench(
  instances = buildWorkspaceInstanceStoreOverDatabase(db),
): ReturnType<typeof withLocalCheckout> {
  const pointer = buildActiveWorkspacePointerStoreOverDatabase(db);
  const managed = { getActive: (): undefined => undefined } as unknown as WorkspaceLifecycleService;
  return withLocalCheckout(managed, pointer, registered(), instances, {
    activityLog: createBufferedServerLogSink(),
    evidenceStore,
    redactString: (value): string => value,
    now: Date.now,
  });
}

const refusal = expect.objectContaining({
  code: "UNSAFE_PATH",
  message: expect.stringContaining("Keiko keeps its own program or data") as unknown,
}) as unknown as Error;

describe("entry paths refuse Keiko's own data folder (#4847)", () => {
  it("refuses it as the Coding Workbench folder", () => {
    const service = workbench();
    expect(() => service.selectFolder({ root: data, requestedBy: "test" })).toThrow(refusal);
  });

  it("refuses it as the Coding Workbench local checkout", () => {
    const service = workbench();
    expect(() => service.selectLocal({ root: data, branch: "main", requestedBy: "test" })).toThrow(
      refusal,
    );
  });

  it("records a refused read of a bound data folder under the request that asked", () => {
    const log = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: log, level: "info" }));
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    try {
      const service = workbench(instances);
      vi.spyOn(instances, "getById").mockReturnValue({
        workspaceKind: "folder",
        repositoryRoot: data,
      } as never);
      expect(service.getBoundWorkspace?.("folder:bound", "bound-request")).toBeUndefined();
      const lines = log.events.filter((event) => event.op === "workspace.root.denied");
      expect(lines.map((line) => line.correlationId)).toEqual(["bound-request"]);
    } finally {
      resetServerLogger();
    }
  });

  it("does not make the home folder or a folder above it the UI database's data folder", () => {
    const home = join(root, "users", "ada");
    mkdirSync(home, { recursive: true });
    expect(uiDatabaseFolder(join(home, "keiko-ui.db"), home)).toBeUndefined();
    expect(uiDatabaseFolder(join(root, "users", "keiko-ui.db"), home)).toBeUndefined();
    expect(uiDatabaseFolder(join(home, "app", "keiko-ui.db"), home)).toBe(join(home, "app"));
  });

  it("refuses it to Files, as a registered project and as a browsed folder", async () => {
    const denied = { status: 403, code: "DENIED" };
    await expect(readFilesTree(registered(), data, null)).rejects.toMatchObject(denied);
    await expect(readFilesTree(createInMemoryUiStore(), data, null)).rejects.toMatchObject(denied);
  });
});
