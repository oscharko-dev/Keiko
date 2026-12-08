// ADR-0013 D4 — resolveUiDbPath precedence: explicit → KEIKO_UI_DATA_DIR/keiko-ui.db → ~/.keiko/keiko-ui.db.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import {
  assertUiDbOutsideProject,
  resolveUiDbPath,
  uiDbOverlapsProject,
  UiStoreError,
} from "./index.js";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  // Realpath the tmpdir to avoid tripping the (correct) walk-every-ancestor symlink guard on
  // macOS, where /var (and /tmp) are legitimate system-level symlinks. On Linux this is a no-op.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-paths-"));
  cleanup.push(dir);
  return dir;
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(UiStoreError);
    expect((e as UiStoreError).code).toBe(code);
    return;
  }
  expect.unreachable(`expected ${code}`);
}

describe("resolveUiDbPath", () => {
  it("prefers an explicit path when supplied", () => {
    const dbPath = join(makeTempDir(), "x.db");
    expect(resolveUiDbPath(dbPath, { KEIKO_UI_DATA_DIR: "/ignored" })).toBe(dbPath);
  });

  it("uses KEIKO_UI_DATA_DIR + keiko-ui.db when no explicit value", () => {
    const dataDir = makeTempDir();
    expect(resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: dataDir })).toBe(
      join(dataDir, "keiko-ui.db"),
    );
  });

  it("falls back to ~/.keiko/keiko-ui.db when neither is set", () => {
    expect(resolveUiDbPath(undefined, {})).toBe(join(homedir(), ".keiko", "keiko-ui.db"));
  });

  it("treats an empty explicit string as not set", () => {
    const dataDir = makeTempDir();
    expect(resolveUiDbPath("", { KEIKO_UI_DATA_DIR: dataDir })).toBe(join(dataDir, "keiko-ui.db"));
  });

  it("treats an empty env value as not set", () => {
    expect(resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: "" })).toBe(
      join(homedir(), ".keiko", "keiko-ui.db"),
    );
  });

  it("rejects a relative explicit path", () => {
    expectCode(() => resolveUiDbPath("keiko-ui.db", {}), "INVALID_REQUEST");
  });

  it("rejects a relative KEIKO_UI_DATA_DIR value", () => {
    expectCode(() => resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: "." }), "INVALID_REQUEST");
  });

  it("rejects an explicit database path inside the current workspace", () => {
    expectCode(() => resolveUiDbPath(join(process.cwd(), "keiko-ui.db"), {}), "INVALID_REQUEST");
  });

  it("allows the gitignored workspace .keiko runtime root", () => {
    const runtimeDir = join(process.cwd(), ".keiko", "ui");
    expect(resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: runtimeDir })).toBe(
      join(runtimeDir, "keiko-ui.db"),
    );
  });

  it("rejects a symlinked data directory", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const target = makeTempDir();
    const link = join(makeTempDir(), "data-link");
    symlinkSync(target, link, "dir");
    expectCode(() => resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: link }), "INVALID_REQUEST");
  });

  it("rejects an explicit path containing NUL bytes (CWE-22 parity with memory-vault)", () => {
    expectCode(() => resolveUiDbPath("/tmp/legit\0/etc/passwd", {}), "INVALID_REQUEST");
  });

  it("rejects a KEIKO_UI_DATA_DIR value containing NUL bytes (CWE-22 parity)", () => {
    expectCode(
      () => resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: "/tmp/legit\0/etc" }),
      "INVALID_REQUEST",
    );
  });

  // Regression pin (audit KEIKO-0478): hasSymlinkAncestor used to `return` unconditionally at the
  // FIRST existing ancestor and stopped walking. If a real subdirectory has been pre-created inside
  // a symlinked target, the walk for /link/child/grandchild saw /link/child (already existing as a
  // plain directory via the symlink) and reported no symlinked ancestor, bypassing the guard. Parity
  // fix with packages/keiko-memory-vault/src/paths.ts.
  it("rejects a path under a symlinked ancestor when a real subdirectory already exists", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const base = makeTempDir();
    const real = join(base, "real");
    const link = join(base, "link");
    mkdirSync(real);
    mkdirSync(join(real, "child"));
    symlinkSync(real, link, "dir");
    expectCode(
      () => resolveUiDbPath(undefined, { KEIKO_UI_DATA_DIR: join(link, "child", "grandchild") }),
      "INVALID_REQUEST",
    );
  });
});

describe("assertUiDbOutsideProject", () => {
  it("rejects a UI DB path inside a selected project outside process.cwd()", () => {
    const project = join(makeTempDir(), "repo");
    const dbPath = join(project, "state", "keiko-ui.db");
    expect(project.startsWith(process.cwd())).toBe(false);
    expectCode(() => {
      assertUiDbOutsideProject(dbPath, project);
    }, "INVALID_REQUEST");
  });

  it("allows a selected project to contain its own .keiko runtime UI DB", () => {
    const project = makeTempDir();
    const dbPath = join(project, ".keiko", "ui", "keiko-ui.db");
    expect(() => {
      assertUiDbOutsideProject(dbPath, project);
    }).not.toThrow();
  });

  it("rejects a selected project inside the UI DB directory", () => {
    const dbPath = join(makeTempDir(), "app-data", "keiko-ui.db");
    const project = join(dirname(dbPath), "repo");
    expectCode(() => {
      assertUiDbOutsideProject(dbPath, project);
    }, "INVALID_REQUEST");
  });

  it("allows disjoint UI DB and project paths", () => {
    const dbPath = join(makeTempDir(), "app-data", "keiko-ui.db");
    const project = join(makeTempDir(), "repo");
    expect(() => {
      assertUiDbOutsideProject(dbPath, project);
    }).not.toThrow();
  });
});

// #4068 W7: Windows paths name the same file whatever their letter case, and process.cwd() keeps
// the drive letter as the shell spelled it. Every containment rule here must hold for any spelling.
describe.runIf(process.platform === "win32")("UI DB containment on Windows letter case", () => {
  const swapCase = (path: string): string =>
    path === path.toUpperCase() ? path.toLowerCase() : path.toUpperCase();

  it("rejects an explicit database path inside the current workspace in another case", () => {
    expectCode(
      () => resolveUiDbPath(swapCase(join(process.cwd(), "keiko-ui.db")), {}),
      "INVALID_REQUEST",
    );
  });

  it("rejects a UI DB path inside a selected project in another case", () => {
    const project = join(makeTempDir(), "repo");
    expectCode(() => {
      assertUiDbOutsideProject(swapCase(join(project, "state", "keiko-ui.db")), project);
    }, "INVALID_REQUEST");
  });

  it("rejects a selected project inside the UI DB directory in another case", () => {
    const dbPath = join(makeTempDir(), "app-data", "keiko-ui.db");
    expectCode(() => {
      assertUiDbOutsideProject(dbPath, swapCase(join(dirname(dbPath), "repo")));
    }, "INVALID_REQUEST");
  });

  it("still allows the project's own .keiko runtime UI DB in another case", () => {
    const project = makeTempDir();
    expect(() => {
      assertUiDbOutsideProject(swapCase(join(project, ".keiko", "ui", "keiko-ui.db")), project);
    }).not.toThrow();
  });
});

// The runtime-state exception must match the exact `.keiko` spelling on darwin, where a volume may
// be case-sensitive; the workspace test stays case-insensitive.
describe("UI DB runtime-state exception on darwin", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("admits <project>/.keiko and rejects <project>/.KEIKO", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const project = makeTempDir();
    expect(() => {
      assertUiDbOutsideProject(join(project, ".keiko", "x.db"), project);
    }).not.toThrow();
    expectCode(() => {
      assertUiDbOutsideProject(join(project, ".KEIKO", "x.db"), project);
    }, "INVALID_REQUEST");
    expectCode(() => {
      assertUiDbOutsideProject(join(project, ".keikoX", "x.db"), project);
    }, "INVALID_REQUEST");
  });

  it("keeps linux unchanged: only the exact spelling is the state root", (ctx) => {
    // A win32 host's path.relative compares letter case insensitively whatever process.platform
    // reports, so the case-sensitive Linux comparison cannot be reproduced there.
    if (process.platform === "win32") ctx.skip();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const project = makeTempDir();
    expect(() => {
      assertUiDbOutsideProject(join(project, ".keiko", "x.db"), project);
    }).not.toThrow();
    expectCode(() => {
      assertUiDbOutsideProject(join(project, ".KEIKO", "x.db"), project);
    }, "INVALID_REQUEST");
  });
});

describe("uiDbOverlapsProject", () => {
  it.each([
    ["the database inside the project", "repo", join("repo", "state", "keiko-ui.db"), true],
    [
      "the project inside the database's folder",
      join("app-data", "repo"),
      join("app-data", "keiko-ui.db"),
      true,
    ],
    [
      "the database under the project's .keiko runtime root",
      "repo",
      join("repo", ".keiko", "ui", "keiko-ui.db"),
      false,
    ],
    ["disjoint folders", "repo", join("app-data", "keiko-ui.db"), false],
  ])("answers %s as the assertion does", (_name, project, database, overlaps) => {
    const root = makeTempDir();
    const projectPath = join(root, project);
    const dbPath = join(root, database);
    expect(uiDbOverlapsProject(dbPath, projectPath)).toBe(overlaps);
    const asserted = (): void => {
      assertUiDbOutsideProject(dbPath, projectPath);
    };
    if (overlaps) expectCode(asserted, "INVALID_REQUEST");
    else expect(asserted).not.toThrow();
  });

  it.each([undefined, ""])("answers no overlap without a configured database (%j)", (dbPath) => {
    expect(uiDbOverlapsProject(dbPath, makeTempDir())).toBe(false);
  });
});
