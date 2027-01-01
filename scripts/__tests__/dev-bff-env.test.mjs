// The dev BFF's effective environment and state directory (#3557 review findings 1 and 2): this
// merge/default logic is now a small importable module precisely so it can be pinned directly,
// instead of only indirectly through the slow real-process spawn test
// (`scripts/__tests__/dev-bff-activity-log.test.mjs`).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyProcessWideEvidenceEnv,
  buildDevBffEnv,
  resolveDevBffStateDir,
  resolveDevUiStaticRoot,
} from "../lib/dev-bff-env.mjs";

// NEVER touch the real repository `.env`/`.keiko` — every fixture below is its own temp "repo".
const dirs = [];

function tempRepoRoot() {
  // The macOS tmpdir() sits behind /var -> /private/var; the UI store refuses a symlinked path
  // elsewhere in this stack, so realpathSync here keeps every derived path consistent.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-dev-bff-env-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveDevBffStateDir", () => {
  it("uses the checkout default when KEIKO_STATE_DIR is empty", () => {
    const repoRoot = tempRepoRoot();
    const processEnv = { KEIKO_STATE_DIR: "" };
    expect(resolveDevBffStateDir({ repoRoot, processEnv })).toBe(join(repoRoot, ".keiko", "dev"));
  });

  it("defaults to <repoRoot>/.keiko/dev when KEIKO_STATE_DIR is unset", () => {
    const repoRoot = tempRepoRoot();
    const stateDir = resolveDevBffStateDir({ repoRoot, processEnv: {} });
    expect(stateDir).toBe(join(repoRoot, ".keiko", "dev"));
  });

  it("respects an externally set KEIKO_STATE_DIR instead of the dev default", () => {
    const repoRoot = tempRepoRoot();
    const explicit = join(repoRoot, "elsewhere");
    const stateDir = resolveDevBffStateDir({ repoRoot, processEnv: { KEIKO_STATE_DIR: explicit } });
    expect(stateDir).toBe(explicit);
  });
});

// #4123: the browser suites serve the built static export instead of `next dev`.
describe("resolveDevUiStaticRoot", () => {
  it("serves no static export when the variable is unset or empty", () => {
    expect(resolveDevUiStaticRoot({})).toBeUndefined();
    expect(resolveDevUiStaticRoot({ KEIKO_DEV_UI_STATIC_ROOT: "" })).toBeUndefined();
  });

  it("returns an absolute export folder that holds an index.html", () => {
    const root = tempRepoRoot();
    writeFileSync(join(root, "index.html"), "<!doctype html><title>Keiko</title>\n");

    expect(resolveDevUiStaticRoot({ KEIKO_DEV_UI_STATIC_ROOT: `${root}/./` })).toBe(root);
  });

  it("fails closed on a relative path", () => {
    expect(() => resolveDevUiStaticRoot({ KEIKO_DEV_UI_STATIC_ROOT: "dist/ui/static" })).toThrow(
      TypeError,
    );
  });

  it("fails closed on a missing or partial build", () => {
    const root = tempRepoRoot();
    expect(() => resolveDevUiStaticRoot({ KEIKO_DEV_UI_STATIC_ROOT: root })).toThrow(
      /no index\.html/u,
    );
    mkdirSync(join(root, "index.html"));
    expect(() => resolveDevUiStaticRoot({ KEIKO_DEV_UI_STATIC_ROOT: root })).toThrow(
      /no index\.html/u,
    );
    expect(() =>
      resolveDevUiStaticRoot({ KEIKO_DEV_UI_STATIC_ROOT: join(root, "missing") }),
    ).toThrow(/no index\.html/u);
  });
});

describe("buildDevBffEnv", () => {
  it("derives child folders from the dev default when KEIKO_STATE_DIR is empty", () => {
    const repoRoot = tempRepoRoot();
    const processEnv = { KEIKO_STATE_DIR: "" };
    const env = buildDevBffEnv({ repoRoot, processEnv, stateDir: processEnv.KEIKO_STATE_DIR });
    const state = join(repoRoot, ".keiko", "dev");
    expect(env.KEIKO_STATE_DIR).toBe(state);
    expect(env.KEIKO_UI_DATA_DIR).toBe(join(state, "ui"));
    expect(env.KEIKO_MEMORY_DIR).toBe(join(state, "memory"));
    expect(env.KEIKO_EVIDENCE_DIR).toBe(join(state, "evidence"));
  });

  // #3557 review: a `.env` that exists but cannot be read must not pass for a missing one, which
  // would drop its KEIKO_LOG_* settings without a trace.
  it("fails closed when the local .env exists but cannot be read", () => {
    const repoRoot = tempRepoRoot();
    mkdirSync(join(repoRoot, ".env"));
    const stateDir = resolveDevBffStateDir({ repoRoot, processEnv: {} });

    expect(() => buildDevBffEnv({ repoRoot, processEnv: {}, stateDir })).toThrow(/EISDIR/u);
  });

  it("treats a missing .env as no local settings", () => {
    const repoRoot = tempRepoRoot();
    const stateDir = resolveDevBffStateDir({ repoRoot, processEnv: {} });

    expect(buildDevBffEnv({ repoRoot, processEnv: {}, stateDir }).KEIKO_STATE_DIR).toBe(stateDir);
  });

  it("pins KEIKO_STATE_DIR to the resolved stateDir, never the generic CLI default", () => {
    const repoRoot = tempRepoRoot();
    const stateDir = resolveDevBffStateDir({ repoRoot, processEnv: {} });
    const env = buildDevBffEnv({ repoRoot, processEnv: {}, stateDir });
    expect(env.KEIKO_STATE_DIR).toBe(stateDir);
    // The generic CLI default (`resolveRuntimeStateDir`'s own fallback) is `<cwd>/.keiko` — a
    // DIFFERENT directory than the dev BFF's own `<repoRoot>/.keiko/dev` default. Pinning
    // `KEIKO_STATE_DIR` explicitly is what keeps every consumer of this `env` (including
    // `resolveRuntimeStateDir`, given this `env`) off that generic default.
    expect(env.KEIKO_STATE_DIR).not.toBe(join(repoRoot, ".keiko"));
  });

  it.each([
    ["unset", {}],
    ["empty", { KEIKO_UI_DATA_DIR: "", KEIKO_MEMORY_DIR: "" }],
  ])(
    "derives KEIKO_UI_DATA_DIR and KEIKO_MEMORY_DIR from stateDir when %s",
    (_case, processEnv) => {
      const repoRoot = tempRepoRoot();
      const stateDir = join(repoRoot, ".keiko", "dev");
      const env = buildDevBffEnv({ repoRoot, processEnv, stateDir });
      expect(env.KEIKO_UI_DATA_DIR).toBe(join(stateDir, "ui"));
      expect(env.KEIKO_MEMORY_DIR).toBe(join(stateDir, "memory"));
    },
  );

  // #4212: without a configured evidence directory the BFF fell back to `./.keiko/evidence` in the
  // checkout, so dev BFFs with different state directories shared one memory audit. It now lives
  // inside the state, as under `keiko ui`, and a configured one is left alone.
  it.each([
    ["absent", {}, undefined],
    ["empty", { KEIKO_EVIDENCE_DIR: "" }, undefined],
    ["configured", { KEIKO_EVIDENCE_DIR: "/custom/evidence" }, "/custom/evidence"],
    ["relative", { KEIKO_EVIDENCE_DIR: "custom/evidence" }, "custom/evidence"],
  ])(
    "keeps the evidence directory inside stateDir when it is %s",
    (_label, processEnv, expected) => {
      const repoRoot = tempRepoRoot();
      const stateDir = join(repoRoot, ".keiko", "dev");
      const env = buildDevBffEnv({ repoRoot, processEnv, stateDir });
      expect(env.KEIKO_EVIDENCE_DIR).toBe(expected ?? join(stateDir, "evidence"));
    },
  );

  it("takes the evidence directory a repo-local .env configures", () => {
    const repoRoot = tempRepoRoot();
    writeFileSync(join(repoRoot, ".env"), "KEIKO_EVIDENCE_DIR=/from-dotenv/evidence\n");
    const stateDir = join(repoRoot, ".keiko", "dev");
    const env = buildDevBffEnv({ repoRoot, processEnv: {}, stateDir });
    expect(env.KEIKO_EVIDENCE_DIR).toBe("/from-dotenv/evidence");
  });

  it("gives two state directories two evidence directories", () => {
    const repoRoot = tempRepoRoot();
    const first = buildDevBffEnv({ repoRoot, processEnv: {}, stateDir: join(repoRoot, "a") });
    const second = buildDevBffEnv({ repoRoot, processEnv: {}, stateDir: join(repoRoot, "b") });
    expect(first.KEIKO_EVIDENCE_DIR).not.toBe(second.KEIKO_EVIDENCE_DIR);
  });

  it("keeps an already-set KEIKO_UI_DATA_DIR/KEIKO_MEMORY_DIR instead of overriding it", () => {
    const repoRoot = tempRepoRoot();
    const stateDir = join(repoRoot, ".keiko", "dev");
    const env = buildDevBffEnv({
      repoRoot,
      processEnv: { KEIKO_UI_DATA_DIR: "/custom/ui", KEIKO_MEMORY_DIR: "/custom/memory" },
      stateDir,
    });
    expect(env.KEIKO_UI_DATA_DIR).toBe("/custom/ui");
    expect(env.KEIKO_MEMORY_DIR).toBe("/custom/memory");
  });

  // This is the exact scenario review finding 2 names: a repo-local `.env` sets KEIKO_LOG_LEVEL,
  // and nothing else (in particular, not `processEnv` / `process.env` itself) carries it.
  it("folds a repo-local .env's KEIKO_LOG_LEVEL into the effective env when processEnv lacks it", () => {
    const repoRoot = tempRepoRoot();
    writeFileSync(join(repoRoot, ".env"), "KEIKO_LOG_LEVEL=silent\n");
    const stateDir = join(repoRoot, ".keiko", "dev");
    const processEnv = {}; // Deliberately empty: KEIKO_LOG_LEVEL is NOT set here.
    const env = buildDevBffEnv({ repoRoot, processEnv, stateDir });
    expect(env.KEIKO_LOG_LEVEL).toBe("silent");
    expect(processEnv.KEIKO_LOG_LEVEL).toBeUndefined();
  });

  it("lets an already-set processEnv key win over the same key in .env", () => {
    const repoRoot = tempRepoRoot();
    writeFileSync(join(repoRoot, ".env"), "KEIKO_LOG_LEVEL=silent\n");
    const stateDir = join(repoRoot, ".keiko", "dev");
    const env = buildDevBffEnv({ repoRoot, processEnv: { KEIKO_LOG_LEVEL: "debug" }, stateDir });
    expect(env.KEIKO_LOG_LEVEL).toBe("debug");
  });

  it("ignores a non-KEIKO, non-allowlisted .env key", () => {
    const repoRoot = tempRepoRoot();
    writeFileSync(join(repoRoot, ".env"), "SOME_OTHER_TOOL_TOKEN=leaked\n");
    const stateDir = join(repoRoot, ".keiko", "dev");
    const env = buildDevBffEnv({ repoRoot, processEnv: {}, stateDir });
    expect(env.SOME_OTHER_TOOL_TOKEN).toBeUndefined();
  });

  it("folds in the allowlisted FIGMA_ACCESS_TOKEN despite the non-KEIKO_ prefix", () => {
    const repoRoot = tempRepoRoot();
    writeFileSync(join(repoRoot, ".env"), "FIGMA_ACCESS_TOKEN=figd_test\n");
    const stateDir = join(repoRoot, ".keiko", "dev");
    const env = buildDevBffEnv({ repoRoot, processEnv: {}, stateDir });
    expect(env.FIGMA_ACCESS_TOKEN).toBe("figd_test");
  });

  it("returns the same env unchanged when no .env file exists", () => {
    const repoRoot = tempRepoRoot();
    const stateDir = join(repoRoot, ".keiko", "dev");
    const env = buildDevBffEnv({ repoRoot, processEnv: { FOO: "bar" }, stateDir });
    expect(env.FOO).toBe("bar");
    expect(env.KEIKO_STATE_DIR).toBe(stateDir);
  });
});

// The process-wide Activity Log writer resolves its directory and level from process.env. Without
// the effective evidence keys there, a dev BFF launched without an external KEIKO_STATE_DIR wrote
// through two different directories, and a `.env`-only KEIKO_LOG_LEVEL reached readiness but
// not the writer (#3557).
describe("applyProcessWideEvidenceEnv", () => {
  it("copies the state directory and every log setting, and nothing else", () => {
    const target = { PATH: "/usr/bin", KEIKO_STATE_DIR: "/elsewhere" };

    applyProcessWideEvidenceEnv(
      {
        KEIKO_STATE_DIR: "/repo/.keiko/dev",
        KEIKO_LOG_LEVEL: "silent",
        KEIKO_LOG_RETENTION_DAYS: "3",
        KEIKO_OPENAI_API_KEY: "sk-test",
        KEIKO_LOG_TOKEN: "log-token-test",
        KEIKO_LOG_API_KEY: "log-key-test",
        FIGMA_ACCESS_TOKEN: "figd-test",
        KEIKO_UI_DATA_DIR: "/repo/.keiko/dev/ui",
        KEIKO_LOG_SEGMENT_BYTES: undefined,
      },
      target,
    );

    expect(target).toEqual({
      PATH: "/usr/bin",
      KEIKO_STATE_DIR: "/repo/.keiko/dev",
      KEIKO_LOG_LEVEL: "silent",
      KEIKO_LOG_RETENTION_DAYS: "3",
    });
  });
});
