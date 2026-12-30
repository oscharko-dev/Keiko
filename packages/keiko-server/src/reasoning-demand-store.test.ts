import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atomicPublishRename } from "@oscharko-dev/keiko-security/fs-atomic-rename";
import type { ServerDiagnosticSink } from "./diagnostics-log.js";
import { createReasoningDemandStore } from "./reasoning-demand-store.js";

// The real rename, so that one test can let it fail as a program holding the file does.
vi.mock("@oscharko-dev/keiko-security/fs-atomic-rename", async (load) => {
  const actual = await load<typeof import("@oscharko-dev/keiko-security/fs-atomic-rename")>();
  return { ...actual, atomicPublishRename: vi.fn(actual.atomicPublishRename) };
});

const directories: string[] = [];
function directory(): string {
  const created = mkdtempSync(join(tmpdir(), "keiko-demands-"));
  directories.push(created);
  return created;
}
afterEach(() => {
  for (const created of directories.splice(0)) rmSync(created, { recursive: true, force: true });
});

const FILE = "reasoning-demands.json";
const DEPLOYMENT = "a".repeat(64);
const OTHER = "b".repeat(64);
const WITHDRAWN = "c".repeat(64);

function stored(state: string): unknown {
  return JSON.parse(readFileSync(join(state, FILE), "utf8"));
}

/** Each reported failure as operation and correlation. */
function recorder(): { readonly records: string[][]; readonly sink: ServerDiagnosticSink } {
  const records: string[][] = [];
  return {
    records,
    sink: { record: (entry) => void records.push([entry.operation, entry.correlationId]) },
  };
}

describe("reasoning demand store", () => {
  it("remembers a deployment beyond a restart and forgets it again", () => {
    const state = directory();
    createReasoningDemandStore(state).add(DEPLOYMENT);
    const restarted = createReasoningDemandStore(state);
    expect(restarted.has(DEPLOYMENT)).toBe(true);
    restarted.delete(DEPLOYMENT);
    expect(createReasoningDemandStore(state).has(DEPLOYMENT)).toBe(false);
  });

  it("writes fingerprints only", () => {
    const state = directory();
    createReasoningDemandStore(state).add(DEPLOYMENT);
    expect(stored(state)).toEqual([DEPLOYMENT]);
  });

  it("starts empty without a file, and says nothing about it", () => {
    const { records, sink } = recorder();
    expect(createReasoningDemandStore(directory(), sink).has(DEPLOYMENT)).toBe(false);
    expect(records).toEqual([]);
  });

  it("leaves out what is no fingerprint and keeps the rest", () => {
    const state = directory();
    writeFileSync(join(state, FILE), JSON.stringify(["../../etc", OTHER, 7, "A".repeat(64)]));
    const store = createReasoningDemandStore(state);
    expect(store.has(OTHER)).toBe(true);
    store.add(DEPLOYMENT);
    expect(stored(state)).toEqual([OTHER, DEPLOYMENT]);
  });

  it.each(["not json", '{"a":1}', '["../../etc", 7]'])("starts empty from %s", (content) => {
    const state = directory();
    writeFileSync(join(state, FILE), content);
    expect(createReasoningDemandStore(state).has(DEPLOYMENT)).toBe(false);
  });

  it.each(["not json", '{"a":1}', "null", '"text"'])(
    "reports %s as damaged before the next change replaces it",
    (content) => {
      const state = directory();
      writeFileSync(join(state, FILE), content);
      const { records, sink } = recorder();
      const store = createReasoningDemandStore(state, sink);
      store.add(DEPLOYMENT, "request-1");
      expect(records).toEqual([["reasoning-demands.read", "request-1"]]);
      expect(stored(state)).toEqual([DEPLOYMENT]);
    },
  );

  // The folder in the file's place is a file that is there and cannot be read.
  it("never replaces a file it cannot read, and saves the demand once it can", () => {
    const state = directory();
    const file = join(state, FILE);
    mkdirSync(file);
    const { records, sink } = recorder();
    const store = createReasoningDemandStore(state, sink);
    store.add(DEPLOYMENT, "request-1");
    expect(store.has(DEPLOYMENT, "request-2")).toBe(true);
    expect(records).toEqual([["reasoning-demands.read", "request-1"]]);
    expect(readdirSync(state)).toEqual([FILE]);

    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify([OTHER]));
    expect(store.has(OTHER)).toBe(true);
    store.add(DEPLOYMENT);
    expect(stored(state)).toEqual([OTHER, DEPLOYMENT]);
  });

  it("keeps what another process stored or withdrew since it read the file", () => {
    const state = directory();
    createReasoningDemandStore(state).add(WITHDRAWN);
    const first = createReasoningDemandStore(state);
    const second = createReasoningDemandStore(state);
    expect([first.has(WITHDRAWN), second.has(WITHDRAWN)]).toEqual([true, true]);

    first.add(OTHER);
    first.delete(WITHDRAWN);
    second.add(DEPLOYMENT);

    expect(stored(state)).toEqual([OTHER, DEPLOYMENT]);
  });

  it("applies a change the file needs although this process read it before another one", () => {
    const state = directory();
    const first = createReasoningDemandStore(state);
    const second = createReasoningDemandStore(state);
    expect(first.has(DEPLOYMENT)).toBe(false);
    second.add(DEPLOYMENT);
    first.delete(DEPLOYMENT);
    expect(stored(state)).toEqual([]);

    first.add(OTHER);
    expect(second.has(OTHER)).toBe(false);
    second.add(OTHER);
    first.delete(OTHER);
    second.add(OTHER);
    expect(stored(state)).toEqual([OTHER]);
  });

  it("refreshes the cache without publishing when a peer already saved the change", () => {
    const state = directory();
    const first = createReasoningDemandStore(state);
    const second = createReasoningDemandStore(state);
    expect(first.has(OTHER)).toBe(false);
    second.add(OTHER);
    second.add(DEPLOYMENT);
    const publish = vi.mocked(atomicPublishRename);
    const writes = publish.mock.calls.length;

    first.add(DEPLOYMENT);
    expect(publish).toHaveBeenCalledTimes(writes);
    expect(first.has(OTHER)).toBe(true);
    second.delete(DEPLOYMENT);
    first.delete(OTHER);
    expect(stored(state)).toEqual([]);
  });

  it("saves what a failed write left behind with the next change, and leaves no other file", () => {
    const state = directory();
    const { records, sink } = recorder();
    const store = createReasoningDemandStore(state, sink);
    expect(store.has(DEPLOYMENT)).toBe(false);
    vi.mocked(atomicPublishRename).mockImplementationOnce(() => {
      throw Object.assign(new Error("held by another program"), { code: "EPERM" });
    });

    store.add(DEPLOYMENT, "request-1");
    expect(records).toEqual([["reasoning-demands.write", "request-1"]]);
    expect(store.has(DEPLOYMENT)).toBe(true);
    expect(readdirSync(state)).toEqual([]);

    store.add(DEPLOYMENT, "request-2");
    expect(stored(state)).toEqual([DEPLOYMENT]);
    expect(records).toHaveLength(1);
  });

  it("names a correlation of its own where the caller has none", () => {
    const state = directory();
    mkdirSync(join(state, FILE));
    const { records, sink } = recorder();
    createReasoningDemandStore(state, sink).has(DEPLOYMENT);
    expect(records).toEqual([
      ["reasoning-demands.read", expect.stringMatching(/^[0-9a-f-]{36}$/u)],
    ]);
  });

  it("keeps the newest 256 deployments", () => {
    const state = directory();
    const store = createReasoningDemandStore(state);
    const deployments = Array.from({ length: 257 }, (_, index) =>
      index.toString(16).padStart(64, "0"),
    );
    for (const deployment of deployments) store.add(deployment);
    expect(stored(state)).toEqual(deployments.slice(1));
  });
});
