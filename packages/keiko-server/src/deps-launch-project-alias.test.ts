import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { buildUiHandlerDeps } from "./deps.js";
import { restoreV13SchemaFixture } from "./store/legacySchemaTestFixture.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const ROOTS: string[] = [];

afterEach(() => {
  resetServerLogger();
  vi.restoreAllMocks();
  for (const root of ROOTS.splice(0)) rmSync(root, { force: true, recursive: true });
});

interface LaunchFixture {
  readonly root: string;
  readonly dbPath: string;
  readonly original: string;
  readonly workedIn: string;
  readonly boot: (
    initialProjectPath: string,
    explicit?: boolean,
  ) => ReturnType<typeof buildUiHandlerDeps>;
}

function launchFixture(): LaunchFixture {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-launch-alias-"));
  ROOTS.push(root);
  const original = join(root, "Original");
  const workedIn = join(root, "worked-in");
  const dbPath = join(root, "state", "ui", "keiko-ui.db");
  mkdirSync(original);
  mkdirSync(workedIn);
  return {
    root,
    dbPath,
    original,
    workedIn,
    boot: (initialProjectPath, explicit) =>
      buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: join(root, "state", "evidence"),
        env: {
          KEIKO_STATE_DIR: join(root, "state"),
          KEIKO_MEMORY_DIR: join(root, "state", "memory"),
          KEIKO_OS_KEYCHAIN: "off",
        },
        uiDbPath: dbPath,
        initialProjectPath,
        ...(explicit === true ? { initialProjectTrustSource: "explicit-launcher-selection" } : {}),
      }),
  };
}

// Windows refuses to follow a junction that a session without elevation made over SSH (its
// redirection guard, "untrusted mount point", reported as UNKNOWN). Such a host cannot run the case.
function skipUnlessWalkable(context: TestContext, path: string): void {
  try {
    statSync(path);
  } catch (error) {
    if (process.platform === "win32" && Reflect.get(error as Error, "code") === "UNKNOWN") {
      context.skip("this Windows session cannot follow a junction it made");
    }
    throw error;
  }
}

function aliasFor(context: TestContext, fixture: LaunchFixture, spelling: "link" | "case"): string {
  const path = join(fixture.root, spelling === "link" ? "link" : "original");
  if (spelling === "link") {
    symlinkSync(fixture.original, path, "junction");
    skipUnlessWalkable(context, path);
  } else if (!existsSync(path)) mkdirSync(path);
  return path;
}

describe("launch project recency through directory aliases", () => {
  it.for([
    { spelling: "link", legacy: false },
    { spelling: "case", legacy: false },
    { spelling: "link", legacy: true },
    { spelling: "case", legacy: true },
  ] as const)(
    "keeps the prior opening time through $spelling (older database: $legacy)",
    async ({ spelling, legacy }, context) => {
      const fixture = launchFixture();
      const alias = aliasFor(context, fixture, spelling);
      const originalObject = statSync(fixture.original, { bigint: true });
      const aliasObject = statSync(alias, { bigint: true });
      const sameDirectory =
        originalObject.dev === aliasObject.dev && originalObject.ino === aliasObject.ino;
      const expected = sameDirectory
        ? { preferredPath: fixture.original, count: 2, outcome: "kept" }
        : { preferredPath: alias, count: 3, outcome: "registered" };
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const first = fixture.boot(fixture.original);
      try {
        clock.mockReturnValue(2_000);
        first.store.createProject(fixture.workedIn);
      } finally {
        await first.dispose?.();
      }

      if (legacy) {
        const db = new DatabaseSync(fixture.dbPath);
        try {
          restoreV13SchemaFixture(db);
        } finally {
          db.close();
        }
      }
      clock.mockReturnValue(3_000);
      const second = fixture.boot(alias);
      try {
        const projects = second.store.listProjects();
        expect(projects.find(({ path }) => path === fixture.original)?.lastOpenedAt).toBe(1_000);
        expect(projects.find(({ path }) => path === fixture.workedIn)?.lastOpenedAt).toBe(2_000);
        expect(second.preferredProjectPath).toBe(expected.preferredPath);
        expect(projects).toHaveLength(expected.count);
        const seeded = sink.events
          .filter(({ op }) => op === "project.launch-directory.seeded")
          .at(-1);
        expect(typeof seeded?.correlationId).toBe("string");
        expect(seeded?.extra).toMatchObject({
          outcome: expected.outcome,
          unreadableFolderCount: 0,
        });
      } finally {
        await second.dispose?.();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts a stored folder it cannot read in the launch line",
    async () => {
      const fixture = launchFixture();
      const other = join(fixture.root, "other");
      mkdirSync(other);
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const first = fixture.boot(fixture.original);
      try {
        clock.mockReturnValue(2_000);
        first.store.createProject(fixture.workedIn);
      } finally {
        await first.dispose?.();
      }
      const db = new DatabaseSync(fixture.dbPath);
      try {
        restoreV13SchemaFixture(db);
      } finally {
        db.close();
      }
      // A link to itself cannot be resolved (ELOOP), and needs no permission change.
      rmSync(fixture.original, { recursive: true });
      symlinkSync(fixture.original, fixture.original);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));

      const second = fixture.boot(other);
      try {
        const seeded = sink.events.find(({ op }) => op === "project.launch-directory.seeded");
        expect(seeded?.extra).toMatchObject({ outcome: "registered", unreadableFolderCount: 1 });
      } finally {
        await second.dispose?.();
      }
    },
  );

  it("counts an explicit launch-folder selection through a link as opened", async (context) => {
    const fixture = launchFixture();
    const link = aliasFor(context, fixture, "link");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    await fixture.boot(fixture.original).dispose?.();
    clock.mockReturnValue(2_000);
    const second = fixture.boot(link, true);
    try {
      expect(second.store.listProjects()).toEqual([
        expect.objectContaining({ path: fixture.original, lastOpenedAt: 2_000 }),
      ]);
    } finally {
      await second.dispose?.();
    }
  });
});
