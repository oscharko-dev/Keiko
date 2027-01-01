import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pathDenialCause, pathDenialCauseAsync } from "./files-deny.js";
import {
  announceKeikoDataFolders,
  keikoDataFolders,
  windowsUndoParent,
} from "./keiko-data-folders.js";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import {
  holdsKeikoDataFolder,
  insideKeikoDataFolderAsync,
  overlapsKeikoDataFolder,
  overlapsKeikoDataFolderAsync,
  uiDatabaseFolder,
} from "./launch-directory.js";
import { isRegisteredLocalRoot, keikoOwnRootRefused } from "./task-workspace/canonical-root.js";
import { folderView } from "./task-workspace/folder-workspace.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const roots: string[] = [];

afterEach(() => {
  announceKeikoDataFolders([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Layout {
  readonly root: string;
  readonly install: string;
  readonly state: string;
  readonly uiData: string;
  readonly project: string;
}

// An npm folder installation: `install/.keiko` is the runtime state, the UI data lives in its own
// folder, and the person's project sits beside the installation.
function layout(): Layout {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-data-folders-")));
  roots.push(root);
  const install = join(root, "keiko");
  const state = join(install, ".keiko");
  const uiData = join(root, "ui-data");
  const project = join(root, "work", "project");
  for (const folder of [state, uiData, project]) mkdirSync(folder, { recursive: true });
  vi.stubEnv("KEIKO_STATE_DIR", state);
  vi.stubEnv("KEIKO_UI_DATA_DIR", uiData);
  vi.stubEnv("KEIKO_MEMORY_DIR", "");
  return { root, install, state, uiData, project };
}

describe("Keiko's own data folders (#4847)", () => {
  it("names the runtime state, UI data and memory folders from the environment", () => {
    const { state, uiData, root } = layout();
    vi.stubEnv("KEIKO_MEMORY_DIR", join(root, "memory"));
    const expected = [state, uiData, join(root, "memory")];
    if (process.platform === "win32") expected.push(windowsUndoParent(userInfo().homedir));
    expect(keikoDataFolders()).toEqual(expected);
  });

  it("falls back to <cwd>/.keiko and ~/.keiko when nothing is configured", () => {
    const { root } = layout();
    vi.stubEnv("KEIKO_STATE_DIR", "");
    vi.stubEnv("KEIKO_UI_DATA_DIR", "");
    const folders = keikoDataFolders({}, root);
    expect(folders[0]).toBe(join(root, ".keiko"));
    expect(folders[1]?.endsWith(".keiko")).toBe(true);
  });

  it("adds the folders the composition announces, and a new announcement replaces the old", () => {
    const { root } = layout();
    announceKeikoDataFolders([join(root, "a"), undefined, "", "relative"]);
    expect(keikoDataFolders()).toContain(join(root, "a"));
    expect(keikoDataFolders()).not.toContain("relative");
    announceKeikoDataFolders([join(root, "b")]);
    expect(keikoDataFolders()).not.toContain(join(root, "a"));
    expect(keikoDataFolders()).toContain(join(root, "b"));
  });

  it("refuses a data folder, a path inside one, and every folder that holds a foreign one", () => {
    const { root, state, uiData } = layout();
    for (const path of [state, join(state, "logs"), uiData, join(uiData, "memory"), root]) {
      expect(overlapsKeikoDataFolder(path, undefined), path).toBe(true);
      // A `.keiko` segment is already on the deny list; every other spelling is refused here.
      expect(pathDenialCause(path), path).toBe(
        path.includes(".keiko") ? "deny-list" : "keiko-data-folder",
      );
    }
  });

  it("keeps a project usable that holds only its own `.keiko` runtime state", () => {
    // `keiko start` in a project keeps its state in `<project>/.keiko` by default: the project stays
    // a workspace, while `.keiko` itself stays refused to every read and write.
    const { install, state } = layout();
    expect(overlapsKeikoDataFolder(install, undefined)).toBe(false);
    expect(pathDenialCause(install)).toBeUndefined();
    expect(holdsKeikoDataFolder(install)).toBe(true);
    expect(pathDenialCause(state)).toBe("deny-list");
    for (const relative of [".keiko", ".keiko/memory/vault.db", ".keiko/logs/a.jsonl"]) {
      expect(isDenied(relative), relative).toBe(true);
    }
  });

  it("does not seed a launch alias that holds runtime state even when its target can be chosen", () => {
    const { root, install, project, state } = layout();
    const alias = join(root, "launch");
    symlinkSync(install, alias, "junction");
    expect(holdsKeikoDataFolder(alias)).toBe(true);
    expect(holdsKeikoDataFolder(alias, [join(install, "planned")])).toBe(true);
    expect(holdsKeikoDataFolder(install, [join(alias, ".keiko")])).toBe(true);
    expect(holdsKeikoDataFolder(alias, [project])).toBe(false);
    expect(holdsKeikoDataFolder("relative", [state])).toBe(false);
    expect(pathDenialCause(alias)).toBeUndefined();
  });

  it("keeps a repository usable that holds a package started with its own `.keiko`", () => {
    const { root } = layout();
    const repository = join(root, "monorepo");
    const state = join(repository, "packages", "app", ".keiko");
    mkdirSync(state, { recursive: true });
    vi.stubEnv("KEIKO_STATE_DIR", state);
    vi.stubEnv("KEIKO_UI_DATA_DIR", join(state, "ui"));
    expect(pathDenialCause(repository)).toBeUndefined();
    expect(pathDenialCause(join(repository, "packages", "app"))).toBeUndefined();
    expect(isDenied("packages/app/.keiko/memory/vault.db")).toBe(true);
    expect(pathDenialCause(join(state, "ui"))).toBe("deny-list");
  });

  it("recognizes the Windows runtime segment across backslashes and case", () => {
    const { project } = layout();
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const state = join(project, String.raw`nested\.KEIKO\state`);
      expect(overlapsKeikoDataFolder(project, undefined, [state])).toBe(false);
      expect(
        overlapsKeikoDataFolder(project, undefined, [state.replace(".KEIKO", ".KEIKO-old")]),
      ).toBe(true);
    } finally {
      platform.mockRestore();
    }
  });

  it("refuses a project that holds runtime state under another name than `.keiko`", () => {
    const { project } = layout();
    const state = join(project, "keiko-state");
    mkdirSync(state);
    vi.stubEnv("KEIKO_STATE_DIR", state);
    expect(overlapsKeikoDataFolder(project, undefined)).toBe(true);
    expect(pathDenialCause(project)).toBe("keiko-data-folder");
    expect(pathDenialCause(state)).toBe("keiko-data-folder");
  });

  it("keeps a project usable whose `.keiko` folder holds the UI data of another state folder", () => {
    const { project } = layout();
    const uiData = join(project, ".keiko", "ui");
    mkdirSync(uiData, { recursive: true });
    vi.stubEnv("KEIKO_UI_DATA_DIR", uiData);
    // The data still lies in the project's own `.keiko`, so the project stays usable.
    expect(pathDenialCause(project)).toBeUndefined();
    expect(pathDenialCause(uiData)).toBe("deny-list");
  });

  it("leaves the person's own folders, siblings and relative paths alone", () => {
    const { root, project } = layout();
    for (const path of [project, join(root, "work"), join(root, "keiko-projects"), "src/a.ts"]) {
      expect(overlapsKeikoDataFolder(path, undefined), path).toBe(false);
    }
    expect(pathDenialCause(project)).toBeUndefined();
  });

  it("follows links: a link to a folder that holds Keiko's data is refused", () => {
    const { root, uiData } = layout();
    const link = join(root, "work", "link-to-data");
    symlinkSync(uiData, link, "dir");
    expect(pathDenialCause(link)).toBe("keiko-data-folder");
  });

  it("answers the same asynchronously", async () => {
    const { root, install, uiData, project } = layout();
    const link = join(root, "work", "link-to-data");
    symlinkSync(uiData, link, "dir");
    expect(await overlapsKeikoDataFolderAsync(root, undefined)).toBe(true);
    expect(await overlapsKeikoDataFolderAsync(install, undefined)).toBe(false);
    expect(await overlapsKeikoDataFolderAsync(project, undefined)).toBe(false);
    expect(await pathDenialCauseAsync(link)).toBe("keiko-data-folder");
    expect(await pathDenialCauseAsync(root)).toBe("keiko-data-folder");
    expect(await pathDenialCauseAsync(install)).toBeUndefined();
    expect(await pathDenialCauseAsync(project)).toBeUndefined();
  });

  it("is never a registered Coding Workbench root, even when an older Keiko registered it", () => {
    const { root, install, project, state } = layout();
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
    try {
      const store = {
        listProjects: (): { path: string }[] => [
          { path: root },
          { path: install },
          { path: project },
        ],
      };
      expect(isRegisteredLocalRoot(store as never, root, undefined)).toBe(false);
      expect(isRegisteredLocalRoot(store as never, install, undefined)).toBe(true);
      expect(isRegisteredLocalRoot(store as never, project, undefined)).toBe(true);
      expect(keikoOwnRootRefused(state, "bind-correlation")).toBe(true);
      const lines = activityLog.events.filter((event) => event.op === "workspace.root.denied");
      expect(lines.map((line): unknown => line.extra?.reason)).toEqual([
        "keiko-data-folder",
        "keiko-data-folder",
      ]);
      expect(lines[1]?.correlationId).toBe("bind-correlation");
      expect(JSON.stringify(lines)).not.toContain("keiko-data-folders-");
    } finally {
      resetServerLogger();
    }
  });
});

describe("a place beside Keiko's data (#4847)", () => {
  it("is not inside a data folder when it only holds one, and is when it lies within one", async () => {
    const { root, state, project } = layout();
    expect(await insideKeikoDataFolderAsync(root)).toBe(false);
    expect(await insideKeikoDataFolderAsync(project)).toBe(false);
    expect(await insideKeikoDataFolderAsync(state)).toBe(true);
    expect(await insideKeikoDataFolderAsync(join(state, "nested"))).toBe(true);
  });

  it("allows a clone beside a project's own state through either name and protects the state", async () => {
    const { root, project } = layout();
    const state = join(project, ".keiko");
    mkdirSync(state);
    const alias = join(root, "linked-project");
    symlinkSync(project, alias, "junction");
    vi.stubEnv("KEIKO_STATE_DIR", state);
    for (const parent of [project, alias]) {
      expect(await insideKeikoDataFolderAsync(parent)).toBe(false);
      expect(await insideKeikoDataFolderAsync(join(parent, ".keiko"))).toBe(true);
    }
  });

  it("recognizes backslash-delimited clone parents with Windows case folding", async () => {
    const { project } = layout();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const folders = [join(project, String.raw`nested\.keiko`)];
    const parent = join(project, String.raw`nested\.KEIKO`);
    expect(await overlapsKeikoDataFolderAsync(project, undefined, folders)).toBe(false);
    expect(await insideKeikoDataFolderAsync(project, folders)).toBe(false);
    expect(await insideKeikoDataFolderAsync(parent, folders)).toBe(true);
    expect(await insideKeikoDataFolderAsync(join(parent, "state"), folders)).toBe(true);
    expect(await insideKeikoDataFolderAsync(parent + "-old", folders)).toBe(false);
  });

  it("records a refused restore of a data folder under the request that asked (#4847)", () => {
    const { uiData } = layout();
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "info" }));
    try {
      const store = { listProjects: (): { path: string }[] => [{ path: uiData }] };
      const instances = {
        getById: (): unknown => ({ workspaceKind: "folder", repositoryRoot: uiData }),
      };
      const view = folderView(store as never, instances as never, "folder-1", "restore-request");
      expect(view).toEqual({ cause: "root-unregistered" });
      const lines = activityLog.events.filter((event) => event.op === "workspace.root.denied");
      expect(lines.map((line) => line.correlationId)).toEqual(["restore-request"]);
    } finally {
      resetServerLogger();
    }
  });

  it("refuses the new target of a re-pointed data folder link and keeps refusing the old one", async () => {
    const { root } = layout();
    const first = join(root, "first-state");
    const second = join(root, "second-state");
    const third = join(root, "third-state");
    const link = join(root, "state-link");
    for (const folder of [first, second, third]) mkdirSync(folder);
    symlinkSync(first, link, "junction");
    vi.stubEnv("KEIKO_STATE_DIR", link);
    expect(pathDenialCause(first)).toBe("keiko-data-folder");
    unlinkSync(link);
    symlinkSync(second, link, "junction");
    // Each check asks alone after its own change: a name the other one resolved would answer for both.
    expect(await pathDenialCauseAsync(second)).toBe("keiko-data-folder");
    unlinkSync(link);
    symlinkSync(third, link, "junction");
    expect(pathDenialCause(third)).toBe("keiko-data-folder");
    expect(pathDenialCause(second)).toBe("keiko-data-folder");
    // The running server still holds the databases it opened under the first target.
    expect(pathDenialCause(first)).toBe("keiko-data-folder");
  });
});

describe("the folder of the UI database (#4887)", () => {
  it("is a data folder wherever a person put the database", () => {
    const folder = join(sep, "srv", "keiko-db");
    expect(uiDatabaseFolder(join(folder, "keiko-ui.db"), join(sep, "home", "a"))).toBe(folder);
  });

  it("is not named when it is the home folder itself", () => {
    const home = join(sep, "home", "a");
    expect(uiDatabaseFolder(join(home, "keiko-ui.db"), home)).toBeUndefined();
  });

  it("is not named when it is a folder around the home folder", () => {
    const { root, project } = layout();
    expect(uiDatabaseFolder(join(root, "keiko-ui.db"), project)).toBeUndefined();
  });

  it("is not named when it is the home folder under another, linked name", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-linked-home-"));
    roots.push(root);
    const home = join(root, "home");
    const link = join(root, "link");
    mkdirSync(home);
    symlinkSync(home, link, "junction");

    expect(uiDatabaseFolder(join(home, "keiko-ui.db"), link)).toBeUndefined();
    expect(uiDatabaseFolder(join(link, "keiko-ui.db"), home)).toBeUndefined();
  });
});
