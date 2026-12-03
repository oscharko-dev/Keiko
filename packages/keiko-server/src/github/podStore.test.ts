import { mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createGitHubPodStore,
  GitHubPodStorageError,
  type GitHubStoredPod,
  type LoadedPods,
} from "./podStore.js";

function pod(index: number, displayName = "Fixture alpha"): GitHubStoredPod {
  return {
    id: `aaaaaaaa-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    displayName,
    ownerDigest: "a".repeat(64),
    generation: 1,
    revision: 1,
    connection: { id: "github:bbbbbbbb-0000-4000-8000-000000000001", generation: 1 },
    repositories: [
      {
        id: 101,
        owner: "fixture-org",
        name: "example",
        permissions: {
          metadata: "verified-read",
          pull_requests: "verified-read",
          contents: "not-yet-verified",
          checks: "not-yet-verified",
          statuses: "not-yet-verified",
          pullRequestWrite: "not-yet-verified",
        },
      },
    ],
    defaultRepositoryId: 101,
    templateSource: { kind: "repository" },
  };
}

function fixture(cleanup: (fn: () => void) => void): {
  readonly configPath: string;
  readonly metadataPath: string;
  readonly store: ReturnType<typeof createGitHubPodStore>;
} {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-pod-store-"));
  cleanup(() => {
    rmSync(root, { force: true, recursive: true });
  });
  const configPath = join(root, "keiko.config.json");
  return {
    configPath,
    metadataPath: join(root, "credentials", "github-pods.metadata.json"),
    store: createGitHubPodStore(configPath),
  };
}

/** A file with these Pods and nothing started on them. */
function loaded(active: readonly GitHubStoredPod[]): LoadedPods {
  return { active, removals: [], retiring: [] };
}

describe("GitHub Pod metadata bounds and cache", () => {
  it("includes all 128 valid records and refuses a 129th on write and read", ({
    onTestFinished,
  }) => {
    const f = fixture(onTestFinished);
    expect(f.store.read()).toEqual([]);
    const first = Array.from({ length: 128 }, (_, index) => pod(index));
    f.store.write(loaded(first));
    expect(f.store.read()).toEqual(first);
    const overflow = [...first, pod(128)];
    expect(() => {
      f.store.write(loaded(overflow));
    }).toThrow(GitHubPodStorageError);
    expect(f.store.read()).toEqual(first);
    writeFileSync(f.metadataPath, JSON.stringify({ version: 1, pods: overflow }));
    expect(() => f.store.read()).toThrow(GitHubPodStorageError);
  });

  it("refuses oversized, corrupt and duplicate persisted files without returning cached rows", ({
    onTestFinished,
  }) => {
    const f = fixture(onTestFinished);
    const first = pod(1);
    f.store.write(loaded([first]));
    expect(f.store.read()).toEqual([first]);
    writeFileSync(f.metadataPath, JSON.stringify({ version: 1, pods: [first, first] }));
    expect(() => f.store.read()).toThrow(expect.objectContaining({ phase: "read" }));
    writeFileSync(f.metadataPath, "{broken-file");
    expect(() => f.store.read()).toThrow(expect.objectContaining({ phase: "read" }));
    f.store.write(loaded([first]));
    expect(f.store.read()).toEqual([first]);
    truncateSync(f.metadataPath, 5_000_001);
    expect(() => f.store.read()).toThrow(expect.objectContaining({ phase: "read" }));
  });

  it("reuses an unchanged parsed file and notices same-length writes from another store", ({
    onTestFinished,
  }) => {
    const f = fixture(onTestFinished);
    const first = pod(1);
    f.store.write(loaded([first]));
    const cached = f.store.read();
    expect(f.store.read()).toBe(cached);
    const second = pod(1, "Fixture bravo");
    const anotherWriter = createGitHubPodStore(f.configPath);
    anotherWriter.write(loaded([second]));
    expect(f.store.read()).toEqual([second]);
    f.store.write(loaded([first]));
    expect(f.store.read()).toEqual([first]);
  });
});
