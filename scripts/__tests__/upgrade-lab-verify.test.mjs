// Unit tests for the upgrade lab's verification, planted damage and seed fixtures
// (scripts/testing/upgrade-lab, #4956): a fake adapter stands in for the browser, real SQLite files
// stand in for the old version's stores, and the fixture repository is a real local git repository.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STORE_DAMAGE, changeOne } from "../testing/upgrade-lab/adapters/store-damage.mjs";
import {
  copyProtectedAcls,
  plantDamage,
  restoreSnapshot,
  takeSnapshot,
} from "../testing/upgrade-lab/damage.mjs";
import {
  CHECK_IDS,
  SEED,
  SEEDED,
  readExpected,
  readItem,
  seedThroughUi,
  seededNames,
  writeFixtures,
} from "../testing/upgrade-lab/seed.mjs";
import { settles } from "../testing/upgrade-lab/adapters/workspace-ui.mjs";
import { createSandbox } from "../testing/upgrade-lab/session/sandbox.mjs";
import { judge, recordDigest, pageGone, verifyThroughUi } from "../testing/upgrade-lab/verify.mjs";

const require = createRequire(import.meta.url);
const roots = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "upgrade-lab-verify-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RECORDS = Object.freeze({
  "model-connection": { connected: true, model: "e2e-chat-model", active: true, tools: true },
  "settings-server": {
    fontSize: { value: "17", scope: "user" },
    tabSize: { value: "4", scope: "user" },
  },
  "settings-browser": { theme: "light", grid: "32" },
  chat: {
    title: SEED.chatTitle,
    turns: SEED.turns.flatMap((turn, index) => [turn, `answer ${String(index)}`]),
  },
  repository: { name: "sample-repo", branch: "main", head: "init abc1234" },
  "knowledge-pod": { name: SEED.podName, documents: 3 },
});

/**
 * A fake adapter: reads answer from `records`, uses succeed unless named in `broken`. A continued
 * chat carries the attachment to the model (`marked.count`) unless `broken` names "attachment".
 */
function fakeAdapter({ records = RECORDS, broken = [], throwing = [], references = 3 } = {}) {
  const calls = [];
  const marked = { count: 0 };
  const read = (check) => async () => {
    calls.push(`read:${check}`);
    if (throwing.includes(check)) throw new Error("window did not open");
    return structuredClone(records[check]);
  };
  const ui = {
    readModelConnection: read("model-connection"),
    readServerSettings: read("settings-server"),
    readBrowserSettings: read("settings-browser"),
    readChat: read("chat"),
    readRepository: read("repository"),
    readPod: read("knowledge-pod"),
    activateModel: async () => calls.push("activate"),
    useModelConnection: async () => !broken.includes("model-connection"),
    useServerSettings: async () => !broken.includes("settings-server"),
    useBrowserSettings: async () => !broken.includes("settings-browser"),
    useChat: async (_page, { text }) => {
      if (broken.includes("chat")) return undefined;
      if (!broken.includes("attachment")) marked.count += 1;
      return { ...records.chat, turns: [...records.chat.turns, text, "answer"] };
    },
    useRepository: async () => !broken.includes("repository"),
    usePod: async () => ({ answered: !broken.includes("knowledge-pod"), references }),
  };
  return { adapter: { ui, missing: {}, marked }, calls };
}

function context(adapter, overrides = {}) {
  let clock = 0;
  return {
    page: {},
    adapter,
    expected: structuredClone(RECORDS),
    readinessRequests: () => 5,
    readinessAtStart: 5,
    chatRequests: () => 7,
    chatAtStart: 7,
    markedRequests: () => adapter.marked?.count ?? 0,
    now: () => (clock += 10),
    ...overrides,
  };
}

const statusOf = (checks) =>
  Object.fromEntries(
    checks.map((check) => [
      check.id,
      check.status === "lost" ? `lost:${check.part}` : check.status,
    ]),
  );

describe("judge", () => {
  it("tells missing, changed, unusable and kept apart", () => {
    expect(judge({ expected: { a: 1 }, observed: undefined, usable: false })).toEqual({
      status: "lost",
      part: "missing",
    });
    expect(judge({ expected: { a: 1 }, observed: { a: 2 }, usable: true })).toEqual({
      status: "lost",
      part: "changed",
    });
    expect(judge({ expected: { a: 1 }, observed: { a: 1 }, usable: false })).toEqual({
      status: "lost",
      part: "unusable",
    });
    expect(judge({ expected: { a: 1, b: 2 }, observed: { b: 2, a: 1 }, usable: true })).toEqual({
      status: "kept",
      part: null,
    });
  });

  it("digests records by content, not key order, and an absent record as null", () => {
    expect(recordDigest({ a: 1, b: 2 })).toBe(recordDigest({ b: 2, a: 1 }));
    expect(recordDigest(undefined)).toBeNull();
  });
});

describe("verifyThroughUi", () => {
  it("keeps every item that reads the same and still works, in the bench's order", async () => {
    const { adapter, calls } = fakeAdapter();
    const { checks, nextExpected } = await verifyThroughUi(context(adapter));
    expect(checks.map((check) => check.id)).toEqual(CHECK_IDS);
    expect(Object.values(statusOf(checks))).toEqual(Array(CHECK_IDS.length).fill("kept"));
    expect(calls[0]).toBe("read:model-connection");
    expect(nextExpected.chat.turns).toEqual([...RECORDS.chat.turns, SEED.continueText, "answer"]);
    expect(nextExpected.repository).toEqual(RECORDS.repository);
    expect(
      checks.every(
        (check) => check.expectedDigest === check.observedDigest && check.durationMs === 10,
      ),
    ).toBe(true);
  });

  it("does not use a record that changed", async () => {
    const records = {
      ...RECORDS,
      "settings-server": { ...RECORDS["settings-server"], tabSize: { value: "2", scope: "user" } },
    };
    const { adapter } = fakeAdapter({ records });
    const useSettings = vi.spyOn(adapter.ui, "useServerSettings");
    const { checks } = await verifyThroughUi(context(adapter));
    expect(statusOf(checks)["settings-server"]).toBe("lost:changed");
    expect(useSettings).not.toHaveBeenCalled();
  });

  it("names a changed, a missing and an unusable item, and keeps the rest", async () => {
    const records = {
      ...RECORDS,
      "settings-server": {
        ...RECORDS["settings-server"],
        tabSize: { value: "2", scope: "default" },
      },
      repository: undefined,
    };
    const { adapter } = fakeAdapter({ records, broken: ["knowledge-pod"] });
    const { checks, nextExpected } = await verifyThroughUi(context(adapter));
    expect(statusOf(checks)).toEqual({
      "model-connection": "kept",
      "settings-server": "lost:changed",
      "settings-browser": "kept",
      chat: "kept",
      repository: "lost:missing",
      "knowledge-pod": "lost:unusable",
    });
    expect(checks.find((check) => check.id === "repository").observedDigest).toBeNull();
    expect(nextExpected["knowledge-pod"]).toEqual(RECORDS["knowledge-pod"]);
  });

  it("counts a read that throws as unreadable and a use that throws as unusable", async () => {
    const { adapter } = fakeAdapter({ throwing: ["chat"] });
    adapter.ui.useRepository = async () => {
      throw new Error("preview did not open");
    };
    const heard = [];
    const report = async (check, phase, detail) =>
      heard.push(`${check} ${phase} ${detail instanceof Error ? "error" : String(detail)}`);
    const { checks } = await verifyThroughUi(context(adapter, { report }));
    expect(statusOf(checks)).toMatchObject({
      chat: "lost:unreadable",
      repository: "lost:unusable",
    });
    expect(heard).toEqual([
      "chat read error",
      "chat lost unreadable",
      "repository use error",
      "repository lost unusable",
    ]);
  });

  it("counts a use on a page that closed or crashed as unreadable, never as a loss", async () => {
    const { adapter } = fakeAdapter();
    adapter.ui.usePod = async () => {
      throw Object.assign(new Error("Target page, context or browser has been closed"), {
        name: "TargetClosedError",
      });
    };
    const { checks } = await verifyThroughUi(context(adapter));
    expect(statusOf(checks)["knowledge-pod"]).toBe("lost:unreadable");
  });

  it("knows a gone page by its state, its error name or its message", () => {
    expect(pageGone({ isClosed: () => true }, new Error("x"))).toBe(true);
    expect(pageGone({}, Object.assign(new Error("x"), { name: "TargetClosedError" }))).toBe(true);
    expect(pageGone({}, new Error("page.click: Target crashed"))).toBe(true);
    expect(pageGone({ isClosed: () => false }, new Error("preview did not open"))).toBe(false);
    expect(pageGone(undefined, undefined)).toBe(false);
  });

  it("loses the model connection when the gateway setup shows, sets it up again and reads the rest", async () => {
    // Without the rail the model connection's window does not open.
    const { adapter, calls } = fakeAdapter({ throwing: ["model-connection"] });
    let probes = 5;
    adapter.ui.gatewaySetupShown = async () => true;
    // Test & save and the activation each run a readiness check: those are the repair's.
    adapter.ui.setupGateway = async (_page, gateway) => {
      calls.push(`setup:${gateway.baseUrl}`);
      probes += 1;
    };
    adapter.ui.activateModel = async () => {
      calls.push("activate");
      probes += 1;
    };
    adapter.ui.waitForWorkspace = async () => calls.push("workspace");
    adapter.ui.closeAllWindows = async () => calls.push("close");
    const report = async (check, phase) => calls.push(`report:${check} ${phase}`);
    const { checks } = await verifyThroughUi(
      context(adapter, { mockBaseUrl: "http://mock/v1", readinessRequests: () => probes, report }),
    );
    expect(statusOf(checks)).toEqual({
      "model-connection": "lost:missing",
      "settings-server": "kept",
      "settings-browser": "kept",
      chat: "kept",
      repository: "kept",
      "knowledge-pod": "kept",
    });
    expect(checks[0].recovery).toBe("set-up-again");
    expect(checks[0].reason).toBeUndefined();
    // The read, the probe and the repair took time: the fake clock ticks once per call.
    expect(checks[0].durationMs).toBeGreaterThan(0);
    expect(calls.slice(0, 8)).toEqual([
      "read:model-connection",
      "report:model-connection read",
      "report:model-connection before-recovery",
      "setup:http://mock/v1",
      "workspace",
      "close",
      "activate",
      "report:model-connection lost",
    ]);
  });

  it("names a failed gateway setup, and keeps an unreadable model connection without the setup", async () => {
    const broken = fakeAdapter({ throwing: ["model-connection"] });
    broken.adapter.ui.gatewaySetupShown = async () => true;
    broken.adapter.ui.setupGateway = async () => {
      throw new Error("Test & save did not answer");
    };
    const failed = await verifyThroughUi(context(broken.adapter));
    expect(failed.checks[0]).toMatchObject({ status: "lost", part: "missing", recovery: "failed" });
    const unreadable = fakeAdapter({ throwing: ["model-connection"] });
    unreadable.adapter.ui.gatewaySetupShown = async () => false;
    const plain = await verifyThroughUi(context(unreadable.adapter));
    expect(plain.checks[0]).toMatchObject({ status: "lost", part: "unreadable" });
    expect(plain.checks[0].recovery).toBeUndefined();
  });

  it("treats a pod answer without every document as unusable", async () => {
    const { adapter } = fakeAdapter({ references: 2 });
    const { checks } = await verifyThroughUi(context(adapter));
    expect(statusOf(checks)["knowledge-pod"]).toBe("lost:unusable");
  });

  it("loses the model connection when the new version asked the model again on restore", async () => {
    let probes = 5;
    const { adapter } = fakeAdapter();
    // The readiness check comes late in the start, after the model connection was read.
    adapter.ui.usePod = async () => {
      probes += 1;
      return { answered: true, references: 3 };
    };
    const heard = [];
    const report = async (check, phase, detail) =>
      heard.push(`${check} ${phase} ${String(detail)}`);
    const { checks } = await verifyThroughUi(
      context(adapter, { readinessRequests: () => probes, report }),
    );
    expect(checks[0]).toMatchObject({
      status: "lost",
      part: "changed",
      reason: "model-asked-again",
    });
    expect(heard).toEqual(["model-connection lost changed"]);
  });

  it("names the readiness check on a model connection that was already lost, and skips a missing one", async () => {
    let probes = 5;
    const records = { ...RECORDS, "model-connection": undefined };
    const { adapter } = fakeAdapter({ records });
    adapter.ui.readServerSettings = async () => {
      probes += 1;
      return structuredClone(RECORDS["settings-server"]);
    };
    const { checks } = await verifyThroughUi(context(adapter, { readinessRequests: () => probes }));
    expect(checks[0]).toMatchObject({
      status: "lost",
      part: "missing",
      reason: "model-asked-again",
    });
    const skipped = await verifyThroughUi(
      context(fakeAdapter().adapter, {
        readinessRequests: () => 9,
        missing: { "model-connection": "none" },
      }),
    );
    expect(skipped.checks[0]).toMatchObject({ status: "not-applicable", reason: "none" });
  });

  it("activates a model that is no longer active again, so the later checks keep a model", async () => {
    const records = {
      ...RECORDS,
      "model-connection": { ...RECORDS["model-connection"], active: false },
    };
    let probes = 5;
    const { adapter, calls } = fakeAdapter({ records });
    // The activation itself runs a readiness check: that one is the recovery's, not the restore's.
    adapter.ui.activateModel = async () => {
      calls.push("activate");
      probes += 1;
    };
    const heard = [];
    const report = async (check, phase) => {
      heard.push(`${check} ${phase}`);
      if (phase === "before-recovery") expect(calls).not.toContain("activate");
    };
    const { checks } = await verifyThroughUi(
      context(adapter, { readinessRequests: () => probes, report }),
    );
    expect(checks[0]).toMatchObject({
      status: "lost",
      part: "changed",
      recovery: "activated-again",
    });
    expect(checks[0].reason).toBeUndefined();
    expect(heard).toEqual(["model-connection before-recovery", "model-connection lost"]);
    expect(calls).toContain("activate");
    expect(statusOf(checks).chat).toBe("kept");
  });

  it("keeps the model connection lost and names a recovery that failed", async () => {
    const records = {
      ...RECORDS,
      "model-connection": { ...RECORDS["model-connection"], active: false },
    };
    const { adapter } = fakeAdapter({ records });
    adapter.ui.activateModel = async () => {
      throw new Error("Activate button missing");
    };
    const heard = [];
    const report = async (check, phase) => heard.push(`${check} ${phase}`);
    const { checks } = await verifyThroughUi(context(adapter, { report }));
    expect(checks[0]).toMatchObject({ status: "lost", part: "changed", recovery: "failed" });
    expect(heard.slice(0, 3)).toEqual([
      "model-connection before-recovery",
      "model-connection recovery",
      "model-connection lost",
    ]);
  });

  it("loses a chat whose continuation no longer carries its attachment, and keeps its new turn", async () => {
    const { adapter } = fakeAdapter({ broken: ["attachment"] });
    const heard = [];
    const report = async (check, phase, detail) =>
      heard.push(`${check} ${phase} ${String(detail)}`);
    const { checks, nextExpected } = await verifyThroughUi(context(adapter, { report }));
    expect(statusOf(checks)).toMatchObject({ chat: "lost:unusable", repository: "kept" });
    // The chat shows the continued turn either way: a later start must show it again.
    expect(nextExpected.chat.turns.slice(-2)).toEqual([SEED.continueText, "answer"]);
    expect(heard).toContain("chat use the continuation did not carry the attachment");
    const carried = fakeAdapter();
    const kept = await verifyThroughUi(context(carried.adapter));
    expect(statusOf(kept.checks).chat).toBe("kept");
    expect(carried.adapter.marked.count).toBe(1);
  });

  it("loses a chat whose continuation rewrote an earlier turn, and keeps expecting the old one", async () => {
    const { adapter } = fakeAdapter();
    const [first, ...rest] = RECORDS.chat.turns;
    for (const turns of [[`${first} rewritten`, ...rest], rest, [first, "inserted", ...rest]]) {
      adapter.ui.useChat = async (_page, { text }) => {
        adapter.marked.count += 1;
        return { ...RECORDS.chat, turns: [...turns, text, "answer"] };
      };
      const heard = [];
      const report = async (check, phase, detail) =>
        heard.push(`${check} ${phase} ${String(detail)}`);
      const { checks, nextExpected } = await verifyThroughUi(context(adapter, { report }));
      expect(statusOf(checks).chat).toBe("lost:unusable");
      expect(nextExpected.chat).toEqual(RECORDS.chat);
      expect(heard).toContain("chat use the continuation changed an earlier turn");
    }
  });

  it("keeps the checks body-free: no record, text or name of an item reaches them", async () => {
    const records = {
      ...RECORDS,
      chat: { title: "Changed title", turns: ["a changed turn"] },
      repository: undefined,
    };
    const { adapter } = fakeAdapter({
      records,
      broken: ["knowledge-pod"],
      throwing: ["settings-browser"],
    });
    const { checks } = await verifyThroughUi(context(adapter));
    const text = JSON.stringify(checks);
    for (const body of [
      SEED.chatTitle,
      ...SEED.turns,
      "Changed title",
      "a changed turn",
      SEED.podName,
      "sample-repo",
      "e2e-chat-model",
      "window did not open",
    ]) {
      expect(text).not.toContain(body);
    }
    const allowed = new Set([
      "id",
      "status",
      "part",
      "reason",
      "recovery",
      "expectedDigest",
      "observedDigest",
      "durationMs",
    ]);
    for (const check of checks)
      for (const key of Object.keys(check)) expect(allowed.has(key)).toBe(true);
  });

  it("loses a chat that no longer answers, and keeps the seeded record as the next expectation", async () => {
    const { adapter } = fakeAdapter({ broken: ["chat"] });
    const { checks, nextExpected } = await verifyThroughUi(context(adapter));
    expect(statusOf(checks).chat).toBe("lost:unusable");
    expect(nextExpected.chat).toEqual(RECORDS.chat);
  });

  it("counts any model request before the first use as asked again, but not the uses' own", async () => {
    let chats = 7;
    const { adapter } = fakeAdapter();
    const send = adapter.ui.useModelConnection;
    adapter.ui.useModelConnection = async (...args) => {
      chats += 2;
      return send(...args);
    };
    const quiet = await verifyThroughUi(context(adapter, { chatRequests: () => chats }));
    expect(quiet.checks[0]).toMatchObject({ status: "kept" });
    expect(quiet.checks[0].reason).toBeUndefined();
    // A request without the readiness tool while the new version restores, before any use.
    const restore = fakeAdapter().adapter;
    restore.ui.readModelConnection = async () => {
      chats += 1;
      return structuredClone(RECORDS["model-connection"]);
    };
    const asked = await verifyThroughUi(
      context(restore, { chatRequests: () => chats, chatAtStart: chats }),
    );
    expect(asked.checks[0]).toMatchObject({
      status: "lost",
      part: "changed",
      reason: "model-asked-again",
    });
  });

  it("counts the model requests only until the first repair, which makes requests of its own", async () => {
    let chats = 7;
    const records = {
      ...RECORDS,
      "model-connection": { ...RECORDS["model-connection"], active: false },
    };
    const { adapter } = fakeAdapter({ records });
    adapter.ui.activateModel = async () => {
      chats += 3;
    };
    const { checks } = await verifyThroughUi(context(adapter, { chatRequests: () => chats }));
    expect(checks[0]).toMatchObject({ status: "lost", recovery: "activated-again" });
    expect(checks[0].reason).toBeUndefined();
  });

  it("marks a function the start version did not have as not applicable, without reading it", async () => {
    const { adapter, calls } = fakeAdapter();
    const { checks, nextExpected } = await verifyThroughUi(
      context(adapter, { missing: { "knowledge-pod": "no Knowledge Pods before 1.6" } }),
    );
    expect(checks.at(-1)).toMatchObject({
      id: "knowledge-pod",
      status: "not-applicable",
      reason: "no Knowledge Pods before 1.6",
    });
    expect(calls).not.toContain("read:knowledge-pod");
    expect(nextExpected["knowledge-pod"]).toBeUndefined();
  });
});

describe("seed", () => {
  it("drives every seeding step in order, and only the applicable ones", async () => {
    const calls = [];
    let marked = 0;
    const ui = new Proxy(
      {
        seedChat: async (_page, { beforeFirstTurn, afterTurn }) => {
          calls.push("seedChat");
          await beforeFirstTurn();
          for (const _turn of SEED.turns) {
            marked += 1;
            await afterTurn();
          }
        },
      },
      { get: (target, name) => target[name] ?? (async () => calls.push(name)) },
    );
    const adapter = { ui, missing: {} };
    await seedThroughUi({
      page: {},
      adapter,
      mockBaseUrl: "http://127.0.0.1:1/v1",
      fixtures: { attachment: "a", repositoryPath: "r", podFiles: [] },
      markedRequests: () => marked,
    });
    expect(calls).toEqual([
      "setupGateway",
      "waitForWorkspace",
      "closeAllWindows",
      "seedServerSettings",
      "seedBrowserSettings",
      "readBrowserSettings",
      "reloadWorkspace",
      "settles",
      "seedChat",
      "seedRepository",
      "seedPod",
    ]);
    calls.length = 0;
    await seedThroughUi({
      page: {},
      adapter: {
        ui,
        missing: {
          repository: "x",
          "knowledge-pod": "y",
          chat: "z",
          "settings-server": "w",
          "settings-browser": "v",
        },
      },
      mockBaseUrl: "",
      fixtures: {},
    });
    expect(calls).toEqual(["setupGateway", "waitForWorkspace", "closeAllWindows"]);
  });

  it("fails the seed when the first turn or a later turn does not carry the attachment", async () => {
    const seed = (carriedBy, attachingSends = false) => {
      let marked = 0;
      const seen = [];
      const ui = new Proxy(
        {
          seedChat: async (_page, options) => {
            seen.push(options);
            // The attaching itself sends the file once: that request is not the first turn's.
            if (attachingSends) marked += 1;
            await options.beforeFirstTurn();
            for (const [index] of SEED.turns.entries()) {
              if (carriedBy.includes(index)) marked += 1;
              await options.afterTurn();
            }
          },
        },
        { get: (target, name) => target[name] ?? (async () => undefined) },
      );
      const missing = {
        repository: "x",
        "knowledge-pod": "x",
        "settings-server": "x",
        "settings-browser": "x",
      };
      return {
        seen,
        done: seedThroughUi({
          page: {},
          adapter: { ui, missing },
          mockBaseUrl: "",
          fixtures: { attachment: "notes.txt" },
          markedRequests: () => marked,
        }),
      };
    };
    const carried = seed([0, 1, 2]);
    await carried.done;
    expect(carried.seen[0]).toMatchObject({
      title: SEED.chatTitle,
      attachment: "notes.txt",
      turns: SEED.turns,
    });
    await expect(seed([1, 2]).done).rejects.toThrow(/with the first turn/u);
    await expect(seed([0, 1]).done).rejects.toThrow(/with a later turn/u);
    await expect(seed([0]).done).rejects.toMatchObject({ reason: "seed" });
    // A request the attaching itself made does not stand in for the first turn.
    await expect(seed([1, 2], true).done).rejects.toThrow(/with the first turn/u);
  });

  it("keeps browser settings that survive a reload, and fails the seed when they do not", async () => {
    let stored = "40";
    let reads = 0;
    const calls = [];
    const ui = new Proxy(
      {
        seedBrowserSettings: async () => undefined,
        // Before the reload the page shows 40; after it, what was stored.
        readBrowserSettings: async () => {
          reads += 1;
          return { theme: "light", grid: reads === 1 ? "40" : stored };
        },
        settles: async (_page, probe) => probe(),
      },
      { get: (target, name) => target[name] ?? (async () => calls.push(name)) },
    );
    const seed = () =>
      seedThroughUi({
        page: {},
        adapter: { ui, missing: { chat: "x", repository: "x", "knowledge-pod": "x" } },
        mockBaseUrl: "",
        fixtures: {},
      });
    await seed();
    expect(calls).toContain("reloadWorkspace");
    stored = "24";
    reads = 0;
    await expect(seed()).rejects.toMatchObject({ reason: "seed" });
  });

  it("waits for the stored theme after the reload, and fails a seed whose theme never comes back", async () => {
    const reads = [];
    // Before the reload Settings shows light; right after it the page paints dark first.
    const sequence = (after) => async () => {
      reads.push(reads.length);
      if (reads.length === 1) return { theme: "light", grid: "32" };
      return { theme: after(reads.length), grid: "32" };
    };
    const seed = (readBrowserSettings, page) =>
      seedThroughUi({
        page,
        adapter: {
          ui: new Proxy(
            { readBrowserSettings, settles },
            { get: (target, name) => target[name] ?? (async () => undefined) },
          ),
          missing: { chat: "x", repository: "x", "knowledge-pod": "x" },
        },
        mockBaseUrl: "",
        fixtures: {},
      });
    const waits = [];
    await seed(
      sequence((count) => (count === 2 ? "dark" : "light")),
      { waitForTimeout: async (ms) => waits.push(ms) },
    );
    expect(waits.length).toBeGreaterThan(0);
    reads.length = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await expect(
        seed(
          sequence(() => "dark"),
          { waitForTimeout: async (ms) => vi.setSystemTime(Date.now() + ms) },
        ),
      ).rejects.toMatchObject({ reason: "seed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the expected record of every applicable item", async () => {
    const { adapter } = fakeAdapter();
    adapter.missing = { repository: "x" };
    const expected = await readExpected({ page: {}, adapter });
    expect(Object.keys(expected)).toEqual(CHECK_IDS.filter((id) => id !== "repository"));
    expect(await readItem("chat", adapter, {})).toEqual(RECORDS.chat);
  });

  it("fails the seed when the old version does not show what was seeded", async () => {
    const wrong = {
      "model-connection": { ...RECORDS["model-connection"], active: false },
      "settings-server": {
        ...RECORDS["settings-server"],
        tabSize: { value: "4", scope: "default" },
      },
      "settings-browser": { theme: "dark", grid: "32" },
      chat: { title: SEED.chatTitle, turns: [SEED.turns[0], "Turn cancelled"] },
      repository: { ...RECORDS.repository, branch: "No branch" },
      "knowledge-pod": { name: SEED.podName, documents: 2 },
    };
    for (const check of CHECK_IDS) {
      const { adapter } = fakeAdapter({ records: { ...RECORDS, [check]: wrong[check] } });
      await expect(readExpected({ page: {}, adapter })).rejects.toMatchObject({
        reason: "seed",
        message: expect.stringContaining(check),
      });
      const absent = fakeAdapter({ records: { ...RECORDS, [check]: undefined } });
      await expect(readExpected({ page: {}, adapter: absent.adapter })).rejects.toMatchObject({
        reason: "seed",
      });
    }
    const cancelled = RECORDS.chat.turns.with(5, "answer [Turn cancelled]");
    expect(SEEDED.chat({ ...RECORDS.chat, turns: cancelled })).toBe(false);
  });

  it("writes the attachment, a git repository with a fixed commit and the pod documents", () => {
    const one = writeFixtures(
      createSandbox({ root: tempRoot(), label: "one", source: process.env }),
    );
    const two = writeFixtures(
      createSandbox({ root: tempRoot(), label: "two", source: process.env }),
    );
    expect(readFileSync(one.attachment, "utf8")).toContain("UPGRADE_LAB_ATTACHMENT_7F3A");
    expect(one.podFiles.map((file) => readFileSync(file, "utf8").length > 0)).toEqual([
      true,
      true,
      true,
    ]);
    const head = (path) =>
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: path,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
    expect(head(one.repositoryPath)).toBe(head(two.repositoryPath));
    // The id is the same because author, committer and both dates are fixed, not by chance.
    expect(
      execFileSync("git", ["log", "-1", "--format=%an <%ae> %at | %cn <%ce> %ct"], {
        cwd: one.repositoryPath,
        encoding: "utf8",
        windowsHide: true,
      }).trim(),
    ).toBe(
      `Upgrade Lab <upgrade-lab@example.invalid> ${String(Date.UTC(2026, 0, 1) / 1000)} | ` +
        `Upgrade Lab <upgrade-lab@example.invalid> ${String(Date.UTC(2026, 0, 1) / 1000)}`,
    );
    expect(readFileSync(join(one.repositoryPath, "src", "marker.txt"), "utf8")).toContain(
      SEED.repositoryMarker,
    );
    expect(seededNames(one)).toEqual({
      chatTitle: SEED.chatTitle,
      repositoryPath: one.repositoryPath,
      podDamagedDocument: "tides.md",
    });
  }, 30_000);
});

function sqlite(file, statements) {
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(file);
  database.exec(statements);
  database.close();
}

function count(file, sql) {
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(file);
  const value = database.prepare(sql).get().n;
  database.close();
  return value;
}

/** A stopped data folder with the store layout of 1.5.15 to 1.7.x, reduced to what the damage touches. */
function stoppedStores() {
  const sandbox = createSandbox({ root: tempRoot(), label: "stores", source: {} });
  const ui = join(sandbox.dataDir, "ui");
  mkdirSync(join(ui, "local-knowledge", "default"), { recursive: true });
  sqlite(
    join(ui, "keiko-ui.db"),
    `CREATE TABLE projects (path TEXT PRIMARY KEY);
     CREATE TABLE chats (id TEXT PRIMARY KEY, project_path TEXT REFERENCES projects(path) ON DELETE CASCADE, title TEXT);
     CREATE TABLE chat_messages (id TEXT PRIMARY KEY, chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE);
     CREATE TABLE workspace_manifest_roots (project_path TEXT REFERENCES projects(path) ON DELETE RESTRICT);
     INSERT INTO projects VALUES ('/start'), ('/repo');
     INSERT INTO chats VALUES ('c1', '/start', '${SEED.chatTitle}'), ('c2', '/start', 'Other');
     INSERT INTO chat_messages VALUES ('m1', 'c1'), ('m2', 'c2');
     INSERT INTO workspace_manifest_roots VALUES ('/repo');`,
  );
  sqlite(
    join(ui, "local-knowledge", "default", "capsules.db"),
    `CREATE TABLE documents (id TEXT PRIMARY KEY, safe_display_name TEXT);
     CREATE TABLE chunks (id TEXT PRIMARY KEY, document_id TEXT REFERENCES documents(id) ON DELETE CASCADE);
     INSERT INTO documents VALUES ('d1', 'tides.md'), ('d2', 'ferry.md');
     INSERT INTO chunks VALUES ('k1', 'd1'), ('k2', 'd2');`,
  );
  for (const name of ["editor-settings-user.json", "model-activations.json"])
    writeFileSync(join(ui, name), "{}");
  mkdirSync(join(sandbox.profileDir, "Default", "Local Storage"), { recursive: true });
  writeFileSync(join(sandbox.profileDir, "Default", "Local Storage", "000003.log"), "x");
  return {
    sandbox,
    ui,
    seeded: { chatTitle: SEED.chatTitle, repositoryPath: "/repo", podDamagedDocument: "tides.md" },
  };
}

describe("planted damage", () => {
  const adapter = { damage: STORE_DAMAGE };

  it("removes only the seeded chat, with its messages", () => {
    const { sandbox, ui, seeded } = stoppedStores();
    expect(plantDamage({ kind: "chat", adapter, sandbox, seeded })).toBe(1);
    const db = join(ui, "keiko-ui.db");
    expect(count(db, "SELECT count(*) AS n FROM chats")).toBe(1);
    expect(count(db, "SELECT count(*) AS n FROM chat_messages")).toBe(1);
  });

  it("removes only the seeded repository and the seeded pod document", () => {
    const { sandbox, ui, seeded } = stoppedStores();
    expect(plantDamage({ kind: "repository", adapter, sandbox, seeded })).toBe(2);
    expect(count(join(ui, "keiko-ui.db"), "SELECT count(*) AS n FROM projects")).toBe(1);
    expect(plantDamage({ kind: "knowledge-pod", adapter, sandbox, seeded })).toBe(1);
    const pod = join(ui, "local-knowledge", "default", "capsules.db");
    expect([
      count(pod, "SELECT count(*) AS n FROM documents"),
      count(pod, "SELECT count(*) AS n FROM chunks"),
    ]).toEqual([1, 1]);
  });

  it("removes the stored settings, activation and browser storage", () => {
    const { sandbox, ui, seeded } = stoppedStores();
    for (const kind of ["settings-server", "model-connection", "settings-browser"]) {
      expect(plantDamage({ kind, adapter, sandbox, seeded })).toBe(1);
    }
    expect(existsSync(join(ui, "editor-settings-user.json"))).toBe(false);
    expect(existsSync(join(ui, "model-activations.json"))).toBe(false);
    expect(existsSync(join(sandbox.profileDir, "Default", "Local Storage"))).toBe(false);
  });

  it("refuses a damage that found nothing, and an unknown kind", () => {
    const { sandbox, seeded } = stoppedStores();
    expect(() =>
      plantDamage({ kind: "chat", adapter, sandbox, seeded: { ...seeded, chatTitle: "absent" } }),
    ).toThrow(expect.objectContaining({ reason: "negative-control" }));
    expect(() => plantDamage({ kind: "memory", adapter, sandbox, seeded })).toThrow(
      expect.objectContaining({ reason: "negative-control" }),
    );
  });

  it("rolls a failed damage back", () => {
    const { sandbox, ui, seeded } = stoppedStores();
    sqlite(join(ui, "keiko-ui.db"), "DROP TABLE workspace_manifest_roots;");
    expect(() => plantDamage({ kind: "repository", adapter, sandbox, seeded })).toThrow();
    expect(count(join(ui, "keiko-ui.db"), "SELECT count(*) AS n FROM projects")).toBe(2);
    // A statement that already removed rows is undone when a later one fails.
    expect(() =>
      changeOne(join(ui, "keiko-ui.db"), [["DELETE FROM projects"], ["DELETE FROM no_such_table"]]),
    ).toThrow(/no_such_table/u);
    expect(count(join(ui, "keiko-ui.db"), "SELECT count(*) AS n FROM projects")).toBe(2);
    expect(
      changeOne(join(ui, "keiko-ui.db"), [
        ["DELETE FROM projects WHERE rowid = (SELECT min(rowid) FROM projects)"],
      ]),
    ).toBe(1);
  });

  it("keeps a locked database's own error, and a failed rollback beside the first error", () => {
    const fakeDatabase = (fail) => {
      const calls = [];
      return {
        calls,
        open: () => ({
          isTransaction: true,
          exec: (sql) => {
            calls.push(sql);
            if (fail[sql] !== undefined) throw fail[sql];
          },
          prepare: () => ({
            run: () => {
              throw new Error("disk I/O error");
            },
          }),
          close: () => calls.push("close"),
        }),
      };
    };
    const locked = fakeDatabase({ "BEGIN IMMEDIATE": new Error("database is locked") });
    expect(() => changeOne("x.db", [["DELETE FROM projects"]], locked.open)).toThrow(
      "database is locked",
    );
    expect(locked.calls).toEqual(["BEGIN IMMEDIATE", "close"]);
    const stuck = fakeDatabase({ ROLLBACK: new Error("cannot rollback") });
    let thrown;
    try {
      changeOne("x.db", [["DELETE FROM projects"]], stuck.open);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect(thrown.errors.map((error) => error.message)).toEqual([
      "disk I/O error",
      "cannot rollback",
    ]);
    expect(stuck.calls).toEqual(["BEGIN IMMEDIATE", "ROLLBACK", "close"]);
  });
});

describe("snapshot", () => {
  // The access-list copy is pinned on its own below; these cases copy the trees only.
  const treesOnly = { platform: "linux" };

  it("restores the data folder and browser profile exactly, and leaves the work folder", () => {
    const { sandbox, ui } = stoppedStores();
    const snapshot = join(tempRoot(), "snap");
    mkdirSync(sandbox.workDir, { recursive: true });
    const kept = join(sandbox.workDir, "repo.txt");
    writeFileSync(kept, "same object");
    const identity = statSync(kept).ino;
    takeSnapshot(sandbox, snapshot, treesOnly);
    rmSync(join(ui, "model-activations.json"));
    writeFileSync(join(sandbox.dataDir, "new.txt"), "x");
    restoreSnapshot(sandbox, snapshot, treesOnly);
    expect(existsSync(join(ui, "model-activations.json"))).toBe(true);
    expect(existsSync(join(sandbox.dataDir, "new.txt"))).toBe(false);
    // A repository is bound to its folder's object identity: the work folder is never copied back.
    expect(statSync(kept).ino).toBe(identity);
    expect(existsSync(join(snapshot, "work"))).toBe(false);
    expect(existsSync(join(sandbox.profileDir, "Default", "Local Storage", "000003.log"))).toBe(
      true,
    );
  });

  it("names a snapshot that cannot be copied", () => {
    const { sandbox } = stoppedStores();
    rmSync(sandbox.profileDir, { recursive: true, force: true });
    expect(() => takeSnapshot(sandbox, join(tempRoot(), "snap"), treesOnly)).toThrow(
      expect.objectContaining({
        reason: "negative-control",
        message: "the snapshot could not be copied",
      }),
    );
  });

  it("refuses a link inside the sandbox", () => {
    const { sandbox } = stoppedStores();
    const outside = tempRoot();
    symlinkSync(outside, join(sandbox.dataDir, "escape"), "junction");
    expect(() => takeSnapshot(sandbox, join(tempRoot(), "snap"), treesOnly)).toThrow(
      expect.objectContaining({ reason: "negative-control" }),
    );
    expect(existsSync(outside)).toBe(true);
  });

  it("gives every copy on Windows the source's protected access lists, hidden", () => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    };
    copyProtectedAcls("D:\\from", "D:\\to", { platform: "win32", spawn });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("powershell.exe");
    expect(calls[0].args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(calls[0].options).toMatchObject({
      windowsHide: true,
      env: expect.objectContaining({ LAB_ACL_FROM: "D:\\from", LAB_ACL_TO: "D:\\to" }),
    });
    copyProtectedAcls("/from", "/to", { platform: "darwin", spawn });
    expect(calls).toHaveLength(1);
  });

  it("keeps why the access lists could not be copied: the spawn error or PowerShell's last words", () => {
    const failed = (result) => {
      try {
        copyProtectedAcls("D:\\from", "D:\\to", { platform: "win32", spawn: () => result });
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const spawnError = new Error("spawnSync powershell.exe ENOENT");
    expect(failed({ status: null, error: spawnError })).toMatchObject({
      reason: "negative-control",
      cause: spawnError,
    });
    expect(failed({ status: 1, stderr: "Access is denied.\r\n" }).cause.message).toBe(
      "Access is denied.",
    );
    expect(failed({ status: 1, stderr: "" }).cause.message).toBe("exit 1");
  });

  it("refuses a snapshot whose access lists could not be copied", () => {
    const { sandbox } = stoppedStores();
    const spawn = () => ({ status: 1 });
    expect(() =>
      takeSnapshot(sandbox, join(tempRoot(), "snap"), { platform: "win32", spawn }),
    ).toThrow(expect.objectContaining({ reason: "negative-control" }));
  });

  // The defect this pins: a plain copy inherits the folder's list, and Keiko refuses its
  // owner-private files after a restore (OwnerPrivateFileRefused).
  it.runIf(process.platform === "win32")(
    "keeps an owner-private file owner-private through snapshot and restore",
    () => {
      const { sandbox, ui } = stoppedStores();
      const file = join(ui, "model-activations.json");
      const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      const icacls = (...args) =>
        spawnSync("icacls", args, { windowsHide: true, encoding: "utf8" });
      expect(icacls(file, "/inheritance:r", "/grant:r", `${user}:(F)`).status).toBe(0);
      const snapshot = join(tempRoot(), "snap");
      takeSnapshot(sandbox, snapshot);
      rmSync(file);
      restoreSnapshot(sandbox, snapshot);
      const list = icacls(file).stdout;
      expect(list).toContain(":(F)");
      expect(list).not.toContain("(I)");
    },
    60_000,
  );
});
