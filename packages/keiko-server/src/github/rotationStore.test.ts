import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_GITHUB_POD_REPOSITORIES } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { MAX_GITHUB_PODS } from "./podStore.js";
import {
  createGitHubRotationStore,
  isGitHubTokenRotationKey,
  MAX_GITHUB_ROTATION_RECORDS,
  type GitHubRotationRecord,
} from "./rotationStore.js";

const KEY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CANDIDATE = "github:66666666-7777-4888-9999-aaaaaaaaaaaa";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function configPath(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-rotations-"));
  roots.push(root);
  return join(root, "keiko.config.json");
}

const recordFile = (path: string): string =>
  join(path, "..", "credentials", "github-token-rotations.metadata.json");

function record(overrides: Readonly<Record<string, unknown>> = {}): unknown {
  return {
    key: KEY,
    ownerDigest: "a".repeat(64),
    source: { id: "github:11111111-2222-4333-8444-555555555555", generation: 2 },
    candidate: { id: CANDIDATE, generation: 1 },
    state: "paused",
    atomic: false,
    pods: [{ id: "12345678-1234-4123-8123-123456789abc", revision: 3, outcome: "moved" }],
    refusal: { status: "failed", reason: "primary-rate-limit", resetAt: 1_900_000_000 },
    ...overrides,
  };
}

describe("GitHub token rotation records", () => {
  it.each([
    ["a random UUID", KEY, true],
    ["an upper-case UUID", KEY.toUpperCase(), false],
    ["a UUID with text after it", `${KEY}x`, false],
    ["a number", 5, false],
  ])("reads %s as a key: %s", (_label, value, expected) => {
    expect(isGitHubTokenRotationKey(value)).toBe(expected);
  });

  it("keeps what it was given and reads nothing from a missing file", () => {
    const store = createGitHubRotationStore(configPath());
    expect(store.list()).toEqual([]);
    store.write([record() as GitHubRotationRecord]);
    expect(store.list()).toEqual([record()]);
  });

  it("keeps the process of a running record, and reads one without it as one to settle", () => {
    const store = createGitHubRotationStore(configPath());
    const running = record({ state: "running", owner: { pid: 4242 } }) as GitHubRotationRecord;
    const ownerless = record({ key: CANDIDATE.slice(7), state: "running" });
    store.write([running, ownerless as GitHubRotationRecord]);
    expect(store.list()).toEqual([running, ownerless]);
  });

  it("keeps the repositories a paused rotation proved", () => {
    const store = createGitHubRotationStore(configPath());
    const paused = record({
      state: "paused",
      atomic: true,
      proven: [
        { at: 1_800_000_000_000, ids: [3, 17] },
        { at: 1_800_000_060_000, ids: [900] },
      ],
      renewed: true,
    });
    store.write([paused as GitHubRotationRecord]);
    expect(store.list()).toEqual([paused]);
  });

  it.each([
    ["an unknown field", { note: "private" }],
    ["a key that is no UUID", { key: "attempt-1" }],
    ["an owner that is no digest", { ownerDigest: "local-owner" }],
    ["a connection without its generation", { source: { id: "github:x" } }],
    ["a generation of zero", { candidate: { id: CANDIDATE, generation: 0 } }],
    ["an unknown state", { state: "stopped" }],
    ["a running record with a process of id zero", { state: "running", owner: { pid: 0 } }],
    [
      "a running record with a field more on its process",
      { state: "running", owner: { pid: 7, host: "h" } },
    ],
    ["a paused record that names a process", { owner: { pid: 7 } }],
    ["an atomic flag that is no boolean", { atomic: "yes" }],
    ["proofs that are no batches", { proven: [3] }],
    ["proofs that are one batch, not a list", { proven: { at: 1, ids: [3] } }],
    ["proofs without their time", { proven: [{ ids: [3] }] }],
    ["proofs dated zero", { proven: [{ at: 0, ids: [3] }] }],
    ["proofs with a field more", { proven: [{ at: 1, ids: [3], by: "x" }] }],
    ["proofs that are no list", { proven: [{ at: 1, ids: 3 }] }],
    ["an empty batch of proofs", { proven: [{ at: 1, ids: [] }] }],
    ["a proof of repository zero", { proven: [{ at: 1, ids: [0] }] }],
    ["a proof that is no whole number", { proven: [{ at: 1, ids: [1.5] }] }],
    ["one repository proved twice in a batch", { proven: [{ at: 1, ids: [4, 4] }] }],
    [
      "one repository proved in two batches",
      {
        proven: [
          { at: 1, ids: [4] },
          { at: 2, ids: [4] },
        ],
      },
    ],
    ["a renewal mark that is no true", { renewed: false }],
    [
      "more proofs than Pods hold repositories",
      {
        proven: [
          {
            at: 1,
            ids: Array.from(
              { length: MAX_GITHUB_PODS * MAX_GITHUB_POD_REPOSITORIES + 1 },
              (_, index) => index + 1,
            ),
          },
        ],
      },
    ],
    ["an unknown Pod outcome", { pods: [{ id: KEY, revision: 1, outcome: "lost" }] }],
    ["a Pod with a field more", { pods: [{ id: KEY, revision: 1, outcome: "kept", x: 1 }] }],
    [
      "one Pod twice",
      {
        pods: [
          { id: KEY, revision: 1, outcome: "kept" },
          { id: KEY, revision: 2, outcome: "moved" },
        ],
      },
    ],
    ["a refusal with a free text", { refusal: { status: "failed", reason: "x", message: "m" } }],
    ["a refusal with an unknown permission", { refusal: refusalWith(["delete_repo"]) }],
    [
      "a negative reset time",
      { refusal: { status: "failed", reason: "unreachable", resetAt: -1 } },
    ],
  ])("refuses a stored record with %s", (_label, overrides) => {
    const path = configPath();
    const store = createGitHubRotationStore(path);
    store.write([]);
    writeFileSync(recordFile(path), JSON.stringify({ version: 1, rotations: [record(overrides)] }));
    expect(() => store.list()).toThrow();
  });

  it("refuses a file of another version, two records of one key and too many records", () => {
    const path = configPath();
    const store = createGitHubRotationStore(path);
    store.write([]);
    const file = recordFile(path);
    writeFileSync(file, JSON.stringify({ version: 2, rotations: [] }));
    expect(cause(store.list)).toMatch(/unsupported version/u);
    writeFileSync(file, JSON.stringify({ version: 1, rotations: [record(), record()] }));
    expect(cause(store.list)).toMatch(/duplicate/u);
    const many = Array.from({ length: MAX_GITHUB_ROTATION_RECORDS + 1 }, (_, index) =>
      record({ key: `aaaaaaaa-bbbb-4ccc-8ddd-${String(index).padStart(12, "0")}` }),
    );
    expect(() => {
      store.write(many as GitHubRotationRecord[]);
    }).toThrow();
  });
});

function refusalWith(permissions: readonly string[]): unknown {
  return { status: "failed", reason: "missing-permission", permissions };
}

/** What a refused read was refused for: the storage error carries the validation error. */
function cause(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    if (error instanceof Error && error.cause instanceof Error) return error.cause.message;
    throw error;
  }
  throw new Error("Expected the read to be refused.");
}
