import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  MODEL_ACTIVATION_FILE,
  createModelActivationMemory,
  activatedModelsOf,
  type ActivatedModel,
  type ModelActivationMemory,
} from "./model-activation-memory.js";

// A write the disk refuses, injected at the private-JSON writer the memory saves through.
const writer = vi.hoisted(() => ({ failures: 0, calls: 0 }));
vi.mock("./private-json.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./private-json.js")>();
  return {
    ...actual,
    savePrivateJson: (...args: Parameters<typeof actual.savePrivateJson>): void => {
      writer.calls += 1;
      if (writer.failures > 0) {
        writer.failures -= 1;
        throw new Error("disk refused the write");
      }
      actual.savePrivateJson(...args);
    },
  };
});

// Counts the memory-hard derivations; `fake` swaps in a cheap stand-in for tests of volume.
const kdf = vi.hoisted(() => ({ calls: 0, fake: false }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    scryptSync: (...args: Parameters<typeof actual.scryptSync>): Buffer => {
      kdf.calls += 1;
      if (!kdf.fake) return actual.scryptSync(...args);
      const password = args[0] as string;
      const salt = args[1] as string;
      return actual.createHash("sha256").update(password).update(salt).digest();
    },
  };
});

const SECRET = "sk-test-secret-value-0001";

function provider(overrides: Partial<ModelProviderConfig> = {}): ModelProviderConfig {
  return {
    modelId: "chat-a",
    baseUrl: "http://127.0.0.1:4000/v1",
    apiKey: SECRET,
    timeoutMs: 1000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
    ...overrides,
  };
}

const ACTIVATED_AT = "2026-11-28T10:00:00.000Z";

describe("model activation memory (owner decisions 2026-11-28, 2026-12-18)", () => {
  let dir: string;
  let events: ServerLogEvent[];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-activation-")));
    events = [];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function memory(
    overrides: { installationId?: string; productVersion?: string } = {},
  ): ModelActivationMemory {
    return createModelActivationMemory({
      path: join(dir, MODEL_ACTIVATION_FILE),
      installationId: overrides.installationId ?? "installation-1",
      productVersion: overrides.productVersion ?? "1.5.10",
      log: { write: (event): void => void events.push(event) },
    });
  }

  function activate(target: ModelActivationMemory, ...providers: ModelProviderConfig[]): void {
    target.sync(
      providers.map((entry) => ({ provider: entry, activatedAt: ACTIVATED_AT })),
      "invalidated",
      "corr-activate",
    );
  }

  function restoredIds(
    target: ModelActivationMemory,
    ...providers: ModelProviderConfig[]
  ): readonly string[] {
    return target.restore(providers, "corr-restore").map((entry) => entry.modelId);
  }

  function changeLines(): readonly Record<string, unknown>[] {
    return events
      .filter((event) => event.op === "gateway.activation.persistence")
      .map((event) => ({ ...event, ...(event.extra as Record<string, unknown>) }));
  }

  it("restores an activation after a restart when the whole binding still matches", () => {
    activate(memory(), provider());
    expect(restoredIds(memory(), provider())).toEqual(["chat-a"]);
    const restored = changeLines().find((line) => line.change === "restored");
    expect(restored).toMatchObject({ count: 1, correlationId: "corr-restore" });
  });

  it("keeps the activation time it stored", () => {
    activate(memory(), provider());
    expect(memory().restore([provider()], "corr-restore")[0]?.activatedAt).toBe(ACTIVATED_AT);
  });

  it("never writes the credential, endpoint or model id to the file or the log", () => {
    activate(memory(), provider());
    restoredIds(memory(), provider());
    const text = readFileSync(join(dir, MODEL_ACTIVATION_FILE), "utf8");
    const logged = JSON.stringify(events);
    for (const body of [text, logged]) {
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain("127.0.0.1");
      // The model id is as private as the endpoint: only a salted digest of it is stored.
      expect(body).not.toContain("chat-a");
    }
  });

  // Owner decision 2026-12-18: only a new installation forgets an activation, an update keeps it.
  it("keeps every activation across an update and restamps the record", () => {
    activate(memory(), provider());
    expect(restoredIds(memory({ productVersion: "1.5.11" }), provider())).toEqual(["chat-a"]);
    expect(changeLines().filter((line) => line.change === "discarded")).toEqual([]);
    const record = readFileSync(join(dir, MODEL_ACTIVATION_FILE), "utf8");
    expect(record).toContain("1.5.11");
    // A downgrade keeps it too; only the installation, connection and credential bind it.
    expect(restoredIds(memory({ productVersion: "1.5.10" }), provider())).toEqual(["chat-a"]);
  });

  it("still discards an activation across an update when its connection changed", () => {
    activate(memory(), provider());
    const changed = provider({ baseUrl: "http://127.0.0.1:4001/v1" });
    expect(restoredIds(memory({ productVersion: "1.5.11" }), changed)).toEqual([]);
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ change: "discarded", reason: "configuration-changed", count: 1 }),
    );
  });

  it("discards the record when the endpoint changed", () => {
    activate(memory(), provider());
    const changed = provider({ baseUrl: "http://127.0.0.1:4001/v1" });
    expect(restoredIds(memory(), changed)).toEqual([]);
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ change: "discarded", reason: "configuration-changed", count: 1 }),
    );
  });

  it("discards the record when the model left the configuration", () => {
    activate(memory(), provider());
    expect(restoredIds(memory(), provider({ modelId: "chat-b" }))).toEqual([]);
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ reason: "configuration-changed" }),
    );
  });

  it("discards a record of the previous format whose credential was a plain hash", () => {
    activate(memory(), provider());
    const file = join(dir, MODEL_ACTIVATION_FILE);
    const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...stored, schemaVersion: 1 }), { mode: 0o600 });
    expect(restoredIds(memory(), provider())).toEqual([]);
    // The reason is the exact, closed one: an older format is not an unreadable file.
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ change: "discarded", reason: "format-changed", count: 1 }),
    );
    expect(changeLines().map((line) => line.reason)).not.toContain("unreadable");
  });

  it("reports the full entry count of an over-limit record it discards whole", () => {
    activate(memory(), provider());
    const file = join(dir, MODEL_ACTIVATION_FILE);
    const stored = JSON.parse(readFileSync(file, "utf8")) as { entries: unknown[] };
    const entries = Array.from({ length: 540 }, () => stored.entries[0]);
    const rewrite = (patch: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify({ ...stored, entries, ...patch }), { mode: 0o600 });
    };
    rewrite({ schemaVersion: 1 });
    events.length = 0;
    restoredIds(memory(), provider());
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ reason: "format-changed", count: 540 }),
    );
    rewrite({});
    events.length = 0;
    restoredIds(memory({ installationId: "installation-2" }), provider());
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ reason: "foreign-installation", count: 540 }),
    );
  });

  it("derives a stable credential value that differs per installation and per key", () => {
    const valueOf = (installationId: string, apiKey: string): string => {
      const file = join(dir, `${installationId}-${apiKey}.json`);
      createModelActivationMemory({
        path: file,
        installationId,
        productVersion: "1.5.10",
        log: { write: (): void => undefined },
      }).sync([{ provider: provider({ apiKey }), activatedAt: ACTIVATED_AT }], "invalidated", "c");
      const stored = JSON.parse(readFileSync(file, "utf8")) as {
        entries: { credentialDigest: string }[];
      };
      return stored.entries[0]?.credentialDigest ?? "";
    };
    const base = valueOf("installation-1", "sk-1234");
    expect(base).toMatch(/^[a-f0-9]{64}$/u);
    expect(valueOf("installation-1", "sk-1234")).toBe(base);
    expect(valueOf("installation-2", "sk-1234")).not.toBe(base);
    expect(valueOf("installation-1", "sk-12345")).not.toBe(base);
  });

  it("discards the record when the credential digest changed", () => {
    activate(memory(), provider());
    expect(restoredIds(memory(), provider({ apiKey: "sk-test-other-credential" }))).toEqual([]);
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ change: "discarded", reason: "credential-changed", count: 1 }),
    );
  });

  it("restores only the models whose own binding matches", () => {
    activate(memory(), provider(), provider({ modelId: "chat-b" }));
    const restored = restoredIds(
      memory(),
      provider(),
      provider({ modelId: "chat-b", baseUrl: "http://127.0.0.1:9/v1" }),
    );
    expect(restored).toEqual(["chat-a"]);
  });

  it("treats a missing file as a first start", () => {
    expect(restoredIds(memory(), provider())).toEqual([]);
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ change: "discarded", reason: "first-start", count: 0 }),
    );
  });

  it("names a record of another installation foreign, not a first start", () => {
    activate(memory(), provider());
    events.length = 0;
    expect(restoredIds(memory({ installationId: "installation-2" }), provider())).toEqual([]);
    // The discarded count is the number of entries the record held, not an unknown 0.
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ change: "discarded", reason: "foreign-installation", count: 1 }),
    );
    const reasons = changeLines().map((line) => line.reason);
    expect(reasons).toContain("foreign-installation");
    expect(reasons).not.toContain("first-start");
  });

  it("names a malformed record unreadable, not a first start", () => {
    writeFileSync(join(dir, MODEL_ACTIVATION_FILE), "{not json", { mode: 0o600 });
    expect(restoredIds(memory(), provider())).toEqual([]);
    const reasons = changeLines().map((line) => line.reason);
    expect(reasons).toContain("unreadable");
    expect(reasons).not.toContain("first-start");
  });

  it("names a record of an unknown schema unreadable", () => {
    writeFileSync(join(dir, MODEL_ACTIVATION_FILE), JSON.stringify({ schemaVersion: 99 }), {
      mode: 0o600,
    });
    expect(restoredIds(memory(), provider())).toEqual([]);
    expect(changeLines().map((line) => line.reason)).toContain("unreadable");
  });

  it.skipIf(process.platform === "win32")(
    "keeps a record that is not owner-private and restores nothing from it",
    () => {
      activate(memory(), provider());
      chmodSync(join(dir, MODEL_ACTIVATION_FILE), 0o666);
      events.length = 0;
      expect(restoredIds(memory(), provider())).toEqual([]);
      expect(changeLines()).toContainEqual(
        expect.objectContaining({ change: "kept", count: 0, completeness: "unknown" }),
      );
      chmodSync(join(dir, MODEL_ACTIVATION_FILE), 0o600);
      expect(restoredIds(memory(), provider())).toEqual(["chat-a"]);
    },
  );

  it("removes the record on an explicit deactivation", () => {
    activate(memory(), provider());
    const running = memory();
    running.restore([provider()], "corr-restore");
    running.sync([], "deactivated", "corr-deactivate");
    expect(changeLines()).toContainEqual(
      expect.objectContaining({
        change: "discarded",
        reason: "deactivated",
        count: 1,
        correlationId: "corr-deactivate",
      }),
    );
    expect(restoredIds(memory(), provider())).toEqual([]);
  });

  it("removes the record when a failure invalidated the observation", () => {
    activate(memory(), provider());
    const running = memory();
    running.restore([provider()], "corr-restore");
    running.sync([], "invalidated", "corr-failure");
    expect(changeLines()).toContainEqual(
      expect.objectContaining({ reason: "invalidated", count: 1 }),
    );
    expect(restoredIds(memory(), provider())).toEqual([]);
  });

  describe("a write the disk refuses", () => {
    afterEach(() => {
      writer.failures = 0;
    });

    it("keeps a failed activation outstanding and writes it with the next sync", () => {
      const running = memory();
      writer.failures = 1;
      activate(running, provider());
      expect(running.recorded()).toBe(false);
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
      // The same set again is not "nothing to persist": the durable record still lacks it.
      activate(running, provider());
      expect(running.recorded()).toBe(true);
      expect(restoredIds(memory(), provider())).toEqual(["chat-a"]);
    });

    it("never lets a deactivation whose write failed come back after a restart", () => {
      activate(memory(), provider());
      const running = memory();
      running.restore([provider()], "corr-restore");
      writer.failures = 1;
      running.sync([], "deactivated", "corr-deactivate");
      // The old record could not be rewritten, so it is withdrawn whole: unusable, never restored.
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
      expect(running.recorded()).toBe(true);
      expect(changeLines()).toContainEqual(
        expect.objectContaining({ change: "discarded", reason: "deactivated", count: 1 }),
      );
      // The retry of the same inactive set neither fails nor resurrects the model.
      running.sync([], "deactivated", "corr-retry");
      expect(restoredIds(memory(), provider())).toEqual([]);
    });

    it("writes the models that stay activated right after withdrawing the record", () => {
      const second = provider({ modelId: "chat-b" });
      activate(memory(), provider(), second);
      const running = memory();
      running.restore([provider(), second], "corr-restore");
      writer.failures = 1;
      running.sync([{ provider: second, activatedAt: ACTIVATED_AT }], "deactivated", "corr-deact");
      expect(running.recorded()).toBe(true);
      // The withdrawn record is rewritten with the remaining model at once, not at the next change.
      expect(restoredIds(memory(), provider(), second)).toEqual(["chat-b"]);
    });

    it("retries a removal of a withheld sync through settle", () => {
      const second = provider({ modelId: "chat-b" });
      activate(memory(), provider(), second);
      const running = memory();
      running.restore([provider(), second], "corr-restore");
      // A directory where the record belongs refuses the rewrite and the withdrawal alike.
      const record = join(dir, MODEL_ACTIVATION_FILE);
      rmSync(record);
      mkdirSync(join(record, "blocker"), { recursive: true });
      running.sync(
        [{ provider: second, activatedAt: ACTIVATED_AT }],
        "invalidated",
        "corr-failed-change",
        undefined,
        "withheld",
      );
      expect(running.recorded()).toBe(false);
      rmSync(record, { recursive: true });
      // The settle replays what the failed change left, not the models it had removed.
      expect(running.settle("invalidated", "corr-settle")).toBe(true);
      expect(restoredIds(memory(), provider(), second)).toEqual(["chat-b"]);
    });

    it("keeps a live model whose binding changed inside a failed change", () => {
      const running = memory();
      activate(running, provider());
      events.length = 0;
      const rotated = provider({ apiKey: "sk-test-rotated-in-failed-change" });
      running.sync(
        [{ provider: rotated, activatedAt: ACTIVATED_AT }],
        "invalidated",
        "corr-failed-change",
        undefined,
        "withheld",
      );
      expect(changeLines().filter((line) => line.change === "discarded")).toEqual([]);
      expect(running.recorded()).toBe(true);
      // The stored entry survives unchanged, so the original binding still restores...
      expect(restoredIds(memory(), provider())).toEqual(["chat-a"]);
      // ...and a restart with the changed binding discards it.
      events.length = 0;
      expect(restoredIds(memory(), rotated)).toEqual([]);
      expect(changeLines()).toContainEqual(
        expect.objectContaining({ change: "discarded", reason: "credential-changed", count: 1 }),
      );
    });

    it("adds a model that was past the capacity back once removals free it", () => {
      const all = Array.from({ length: 513 }, (_, index) =>
        provider({ modelId: `chat-${String(index)}` }),
      );
      const running = memory();
      activate(running, ...all);
      // chat-0 leaves in a change that failed midway; the settle must also store chat-512.
      running.sync(
        all.slice(1).map((entry) => ({ provider: entry, activatedAt: ACTIVATED_AT })),
        "invalidated",
        "corr-failed-change",
        undefined,
        "withheld",
      );
      expect(running.settle("invalidated", "corr-settle")).toBe(true);
      const restored = restoredIds(memory(), ...all);
      expect(restored).toHaveLength(512);
      expect(restored).toContain("chat-512");
      expect(restored).not.toContain("chat-0");
    });

    it("never stores an addition that a failed change carried past the capacity", () => {
      const stored = Array.from({ length: 512 }, (_, index) =>
        provider({ modelId: `chat-${String(index)}` }),
      );
      const unseen = provider({ modelId: "chat-unseen" });
      const running = memory();
      activate(running, ...stored);
      const withheld = (models: readonly ModelProviderConfig[], correlationId: string): void => {
        running.sync(
          models.map((entry) => ({ provider: entry, activatedAt: ACTIVATED_AT })),
          "invalidated",
          correlationId,
          undefined,
          "withheld",
        );
      };
      // A failed change carries an unseen model past the capacity, a second one frees a slot.
      withheld([...stored, unseen], "corr-failed-add");
      withheld([...stored.slice(1), unseen], "corr-failed-remove");
      expect(running.settle("invalidated", "corr-settle")).toBe(true);
      const restored = restoredIds(memory(), ...stored, unseen);
      expect(restored).not.toContain("chat-unseen");
      expect(restored).not.toContain("chat-0");
      expect(restored).toHaveLength(511);
    });

    it("keeps the bindings of restored models when the startup rewrite had to withdraw", () => {
      const keyed = (modelId: string, apiKey = `sk-test-bound-${modelId}`): ModelProviderConfig =>
        provider({ modelId, apiKey });
      const models = [keyed("chat-a"), keyed("chat-b")];
      activate(memory(), ...models);
      writer.failures = 1;
      const running = memory();
      // chat-b's credential changed, so the record needs a real rewrite that the disk refuses.
      const first = keyed("chat-a");
      expect(restoredIds(running, first, keyed("chat-b", "sk-test-rotated-b"))).toEqual(["chat-a"]);
      events.length = 0;
      running.sync([{ provider: first, activatedAt: ACTIVATED_AT }], "invalidated", "corr-after");
      expect(changeLines()).toEqual([]);
      expect(restoredIds(memory(), ...models)).toEqual(["chat-a"]);
    });

    it("leaves a valid record in place when the redundant startup write fails", () => {
      activate(memory(), provider());
      writer.failures = 2;
      const running = memory();
      expect(restoredIds(running, provider())).toEqual(["chat-a"]);
      expect(running.recorded()).toBe(true);
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(true);
      expect(restoredIds(memory(), provider())).toEqual(["chat-a"]);
    });

    it("keeps a withheld replacement binding out of a later settle and restart", () => {
      const running = memory();
      activate(running, provider());
      const rotated = provider({ apiKey: "sk-test-rotated-in-failed-change" });
      running.sync(
        [{ provider: rotated, activatedAt: ACTIVATED_AT }],
        "invalidated",
        "corr-failed-change",
        undefined,
        "withheld",
      );
      expect(running.settle("deactivated", "corr-settle")).toBe(true);
      expect(restoredIds(memory(), provider())).toEqual(["chat-a"]);
      expect(restoredIds(memory(), rotated)).toEqual([]);
    });

    it("keeps a withheld replacement out of two settles after its record was withdrawn", () => {
      const second = provider({ modelId: "chat-b" });
      activate(memory(), provider(), second);
      const running = memory();
      running.restore([provider(), second], "corr-restore");
      const rotated = provider({ apiKey: "sk-test-rotated-in-withdrawn-change" });
      // The rewrite and the rewrite after the withdrawal both fail: the record is gone.
      writer.failures = 2;
      running.sync(
        [{ provider: rotated, activatedAt: ACTIVATED_AT }],
        "deactivated",
        "corr-failed-change",
        undefined,
        "withheld",
      );
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
      running.settle("deactivated", "corr-settle-1");
      running.settle("deactivated", "corr-settle-2");
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
      expect(restoredIds(memory(), rotated)).toEqual([]);
      // A regular sync recomputes what is withheld, so an accepted binding is written again.
      activate(running, rotated);
      expect(restoredIds(memory(), rotated)).toEqual(["chat-a"]);
    });

    it("keeps a withheld replacement out after a further withheld change and a settle", () => {
      const second = provider({ modelId: "chat-b" });
      activate(memory(), provider(), second);
      const running = memory();
      running.restore([provider(), second], "corr-restore");
      const rotated = provider({ apiKey: "sk-test-rotated-twice-withheld" });
      const withheld = (correlationId: string): void => {
        running.sync(
          [{ provider: rotated, activatedAt: ACTIVATED_AT }],
          "deactivated",
          correlationId,
          undefined,
          "withheld",
        );
      };
      writer.failures = 2;
      withheld("corr-failed-change-1");
      withheld("corr-failed-change-2");
      running.settle("deactivated", "corr-settle-1");
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
      // An allowed sync in between makes the accepted binding durable; later settles keep it.
      activate(running, rotated);
      running.settle("deactivated", "corr-settle-2");
      expect(restoredIds(memory(), rotated)).toEqual(["chat-a"]);
    });

    it("keeps a changed binding outstanding after its write failed", () => {
      const running = memory();
      activate(running, provider());
      const rotated = provider({ apiKey: "sk-test-rotated-credential" });
      writer.failures = 1;
      activate(running, rotated);
      expect(running.recorded()).toBe(false);
      // The same set again is still a change: the file holds the old binding.
      activate(running, rotated);
      expect(running.recorded()).toBe(true);
      expect(restoredIds(memory(), rotated)).toEqual(["chat-a"]);
    });

    it("reports a removal that neither the write nor the withdrawal could record, then settles it", () => {
      activate(memory(), provider());
      const running = memory();
      running.restore([provider()], "corr-restore");
      // A directory where the record belongs refuses both the rewrite and the removal.
      const record = join(dir, MODEL_ACTIVATION_FILE);
      rmSync(record);
      mkdirSync(join(record, "blocker"), { recursive: true });
      running.sync([], "deactivated", "corr-deactivate");
      expect(running.recorded()).toBe(false);
      expect(running.settle("deactivated", "corr-retry-blocked")).toBe(false);
      rmSync(record, { recursive: true });
      expect(running.settle("deactivated", "corr-retry")).toBe(true);
      expect(running.recorded()).toBe(true);
      expect(restoredIds(memory(), provider())).toEqual([]);
    });
  });

  it("keeps the restored activations when it settles before any sync", () => {
    const second = provider({ modelId: "chat-b" });
    activate(memory(), provider(), second);
    const running = memory();
    expect(restoredIds(running, provider(), second)).toEqual(["chat-a", "chat-b"]);
    expect(running.settle("deactivated", "corr-settle")).toBe(true);
    expect(restoredIds(memory(), provider(), second)).toEqual(["chat-a", "chat-b"]);
  });

  it("logs each removal under its own reason when one change removed models for different ones", () => {
    const second = provider({ modelId: "chat-b" });
    const running = memory();
    activate(running, provider(), second);
    events.length = 0;
    running.sync([], "configuration-changed", "corr-mixed", new Map([["chat-a", "deactivated"]]));
    const lines = changeLines().filter((line) => line.change === "discarded");
    expect(lines).toContainEqual(expect.objectContaining({ reason: "deactivated", count: 1 }));
    expect(lines).toContainEqual(
      expect.objectContaining({ reason: "configuration-changed", count: 1 }),
    );
  });

  describe("capacity", () => {
    const capacityLines = (): readonly Record<string, unknown>[] =>
      changeLines().filter((line) => line.reason === "capacity");
    const providersOf = (count: number): ModelProviderConfig[] =>
      Array.from({ length: count }, (_, index) => provider({ modelId: `chat-${String(index)}` }));

    it("round-trips exactly the bound it stores", () => {
      activate(memory(), ...providersOf(512));
      expect(restoredIds(memory(), ...providersOf(512))).toHaveLength(512);
      expect(changeLines().filter((line) => line.reason === "capacity")).toEqual([]);
    });

    it("reports what it cannot store instead of saving it and losing it at the restart", () => {
      activate(memory(), ...providersOf(513));
      expect(changeLines()).toContainEqual(
        expect.objectContaining({ change: "discarded", reason: "capacity", count: 1 }),
      );
      // What was reported saved is exactly what comes back.
      expect(restoredIds(memory(), ...providersOf(513))).toHaveLength(512);
    });

    it("reports one more activation at the bound even when no file write is needed", () => {
      kdf.fake = true;
      try {
        const running = memory();
        activate(running, ...providersOf(512));
        events.length = 0;
        activate(running, ...providersOf(513));
        expect(capacityLines()).toEqual([
          expect.objectContaining({ count: 1, correlationId: "corr-activate" }),
        ]);
        // The same refusal again is not repeated; a different count is reported.
        activate(running, ...providersOf(513));
        expect(capacityLines()).toHaveLength(1);
        activate(running, ...providersOf(514));
        expect(capacityLines()).toHaveLength(2);
      } finally {
        kdf.fake = false;
      }
    });

    it("reports the refusal when the write of a change at the bound fails", () => {
      kdf.fake = true;
      try {
        const running = memory();
        activate(running, ...providersOf(511));
        events.length = 0;
        writer.failures = 1;
        activate(running, ...providersOf(513));
        expect(running.recorded()).toBe(false);
        expect(capacityLines()).toHaveLength(1);
      } finally {
        kdf.fake = false;
        writer.failures = 0;
      }
    });

    it("keeps a withheld binding withheld while it is past the bound", () => {
      kdf.fake = true;
      try {
        const running = memory();
        activate(running, provider());
        const rotated = provider({ apiKey: "sk-test-rotated-past-the-bound" });
        const at = (entries: ModelProviderConfig[]): ActivatedModel[] =>
          entries.map((entry) => ({ provider: entry, activatedAt: ACTIVATED_AT }));
        writer.failures = 1;
        activate(running, provider(), ...providersOf(512));
        running.sync(
          at([...providersOf(512), rotated]),
          "invalidated",
          "corr-w1",
          undefined,
          "withheld",
        );
        // The settle fills the bound, so the withheld model is counted past it.
        running.settle("invalidated", "corr-settle-1");
        running.sync(
          at([...providersOf(511), rotated]),
          "invalidated",
          "corr-w2",
          undefined,
          "withheld",
        );
        // Freed capacity never writes the binding a failed change withheld.
        running.settle("invalidated", "corr-settle-2");
        expect(restoredIds(memory(), rotated)).toEqual([]);
      } finally {
        kdf.fake = false;
        writer.failures = 0;
      }
    });

    it("never writes anything for a missing record", () => {
      writer.calls = 0;
      expect(restoredIds(memory(), provider())).toEqual([]);
      expect(writer.calls).toBe(0);
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
    });

    it("counts entries it drops and rewrites the record without them", () => {
      kdf.fake = true;
      try {
        activate(memory(), ...providersOf(512));
        const record = join(dir, MODEL_ACTIVATION_FILE);
        const stored = JSON.parse(readFileSync(record, "utf8")) as { entries: unknown[] };
        // 512 valid + garbage + a copy = 514; then garbage at index 10 makes 515. The first 512
        // hold 1 garbage entry (malformed 1); the last 3 lie past the bound (overflow 3).
        stored.entries.push({ garbage: true }, ...stored.entries.slice(0, 1));
        stored.entries.splice(10, 0, { garbage: true });
        writeFileSync(record, JSON.stringify(stored), { mode: 0o600 });
        events.length = 0;
        expect(restoredIds(memory(), ...providersOf(512))).toHaveLength(511);
        const dropped = changeLines().filter((line) => line.change === "discarded");
        expect(dropped).toEqual([
          expect.objectContaining({ reason: "unreadable", count: 1 }),
          expect.objectContaining({ reason: "capacity", count: 3 }),
        ]);
        const rewritten = JSON.parse(readFileSync(record, "utf8")) as { entries: unknown[] };
        expect(rewritten.entries).toHaveLength(511);
        expect(rewritten.entries.every((entry) => !("garbage" in (entry as object)))).toBe(true);
      } finally {
        kdf.fake = false;
      }
    });

    it("keeps the valid entries of a record with a dropped entry when the rewrite fails", () => {
      kdf.fake = true;
      try {
        activate(memory(), ...providersOf(511));
        const record = join(dir, MODEL_ACTIVATION_FILE);
        const stored = JSON.parse(readFileSync(record, "utf8")) as { entries: unknown[] };
        stored.entries.push({ garbage: true });
        writeFileSync(record, JSON.stringify(stored), { mode: 0o600 });
        writer.failures = 2;
        const running = memory();
        expect(restoredIds(running, ...providersOf(511))).toHaveLength(511);
        expect(existsSync(record)).toBe(true);
        writer.failures = 0;
        expect(restoredIds(memory(), ...providersOf(511))).toHaveLength(511);
      } finally {
        kdf.fake = false;
        writer.failures = 0;
      }
    });

    describe("a pending rewrite of a record with a dropped entry", () => {
      const withGarbage = (...models: ModelProviderConfig[]): string => {
        activate(memory(), ...models);
        const record = join(dir, MODEL_ACTIVATION_FILE);
        const stored = JSON.parse(readFileSync(record, "utf8")) as { entries: unknown[] };
        stored.entries.push({ garbage: true });
        writeFileSync(record, JSON.stringify(stored), { mode: 0o600 });
        return record;
      };
      const wanted = (
        ...models: ModelProviderConfig[]
      ): { provider: ModelProviderConfig; activatedAt: string }[] =>
        models.map((entry) => ({ provider: entry, activatedAt: ACTIVATED_AT }));
      const a = provider({ modelId: "chat-a" });
      const b = provider({ modelId: "chat-b" });

      afterEach(() => {
        writer.failures = 0;
      });

      it("stays recorded when a sync that changes nothing cannot write either", () => {
        const record = withGarbage(a, b);
        writer.failures = 1;
        const running = memory();
        expect(restoredIds(running, a, b)).toEqual(["chat-a", "chat-b"]);
        writer.failures = 1;
        // Deactivating a model that was never stored removes nothing from the record.
        running.sync(wanted(a, b), "deactivated", "corr-noop");
        expect(running.recorded()).toBe(true);
        expect(existsSync(record)).toBe(true);
        expect(restoredIds(memory(), a, b)).toEqual(["chat-a", "chat-b"]);
      });

      it("keeps the protection on a later sync and rewrites once the disk allows it", () => {
        const record = withGarbage(a, b);
        writer.failures = 1;
        const running = memory();
        restoredIds(running, a, b);
        running.sync(wanted(a, b), "invalidated", "corr-later");
        expect(running.recorded()).toBe(true);
        expect(readFileSync(record, "utf8")).not.toContain("garbage");
        expect(restoredIds(memory(), a, b)).toEqual(["chat-a", "chat-b"]);
      });

      it("still withdraws when a real discard accompanies the dropped entry", () => {
        const record = withGarbage(a, b);
        writer.failures = 2;
        const running = memory();
        const rotated = provider({ modelId: "chat-b", apiKey: "sk-test-rotated-b" });
        expect(restoredIds(running, a, rotated)).toEqual(["chat-a"]);
        expect(running.recorded()).toBe(true);
        expect(existsSync(record)).toBe(false);
        expect(restoredIds(memory(), a, b)).toEqual([]);
      });

      it("withdraws on a later removal so the removed model never comes back", () => {
        withGarbage(a, b);
        writer.failures = 1;
        const running = memory();
        restoredIds(running, a, b);
        writer.failures = 1;
        running.sync(wanted(a), "deactivated", "corr-removal");
        expect(running.recorded()).toBe(true);
        expect(restoredIds(memory(), a, b)).toEqual(["chat-a"]);
      });
    });

    it("keeps the valid entries of an older version's record and drops only the malformed", () => {
      activate(memory({ productVersion: "1.5.9" }), provider());
      const record = join(dir, MODEL_ACTIVATION_FILE);
      const stored = JSON.parse(readFileSync(record, "utf8")) as { entries: unknown[] };
      stored.entries.push({ garbage: true });
      writeFileSync(record, JSON.stringify(stored), { mode: 0o600 });
      events.length = 0;
      expect(restoredIds(memory({ productVersion: "1.5.10" }), provider())).toEqual(["chat-a"]);
      expect(changeLines()).toContainEqual(
        expect.objectContaining({ change: "discarded", reason: "unreadable", count: 1 }),
      );
      expect(readFileSync(record, "utf8")).not.toContain("garbage");
    });

    it("reports a refusal again after the overflow dropped to zero and returned", () => {
      kdf.fake = true;
      try {
        const running = memory();
        activate(running, ...providersOf(513));
        activate(running, ...providersOf(512));
        activate(running, ...providersOf(513));
        expect(capacityLines()).toHaveLength(2);
      } finally {
        kdf.fake = false;
      }
    });

    it("restamps an empty record of another product version", () => {
      activate(memory({ productVersion: "1.5.9" }), provider());
      const record = join(dir, MODEL_ACTIVATION_FILE);
      const stored = JSON.parse(readFileSync(record, "utf8")) as { entries: unknown[] };
      stored.entries = [];
      writeFileSync(record, JSON.stringify(stored), { mode: 0o600 });
      restoredIds(memory({ productVersion: "1.5.10" }), provider());
      expect(readFileSync(record, "utf8")).toContain("1.5.10");
    });
  });

  describe("an update restamp that could not be written", () => {
    afterEach(() => {
      writer.failures = 0;
    });

    it("keeps the record restorable and withdraws nothing", () => {
      activate(memory(), provider());
      writer.failures = 1;
      const upgraded = memory({ productVersion: "1.5.11" });
      expect(restoredIds(upgraded, provider())).toEqual(["chat-a"]);
      expect(upgraded.recorded()).toBe(true);
      expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(true);
      // The next start restamps again and still restores the activation.
      expect(restoredIds(memory({ productVersion: "1.5.11" }), provider())).toEqual(["chat-a"]);
      expect(readFileSync(join(dir, MODEL_ACTIVATION_FILE), "utf8")).toContain("1.5.11");
    });
  });

  describe("a startup discard that could not be written", () => {
    afterEach(() => {
      writer.failures = 0;
    });

    it("withdraws the incompatible record so the old connection cannot restore it", () => {
      activate(memory(), provider());
      writer.failures = 1;
      const moved = memory();
      expect(restoredIds(moved, provider({ baseUrl: "http://127.0.0.1:4001/v1" }))).toEqual([]);
      expect(moved.recorded()).toBe(true);
      expect(restoredIds(memory(), provider())).toEqual([]);
    });

    it("stays pending while neither the rewrite nor the withdrawal lands, then settles", () => {
      activate(memory(), provider());
      const record = join(dir, MODEL_ACTIVATION_FILE);
      const saved = readFileSync(record, "utf8");
      // A directory where the record belongs refuses the rewrite and the removal alike.
      rmSync(record);
      mkdirSync(join(record, "blocker"), { recursive: true });
      const upgraded = memory();
      expect(restoredIds(upgraded, provider({ baseUrl: "http://127.0.0.1:4001/v1" }))).toEqual([]);
      expect(upgraded.recorded()).toBe(false);
      expect(upgraded.settle("invalidated", "corr-blocked")).toBe(false);
      rmSync(record, { recursive: true });
      writeFileSync(record, saved, { mode: 0o600 });
      expect(upgraded.settle("invalidated", "corr-retry")).toBe(true);
      expect(restoredIds(memory(), provider())).toEqual([]);
    });
  });

  describe("an unchanged activated set", () => {
    afterEach(() => {
      kdf.fake = false;
    });

    it("derives no credential again, however many models are active", () => {
      kdf.fake = true;
      const providers = Array.from({ length: 300 }, (_, index) =>
        provider({ modelId: `chat-${String(index)}`, apiKey: `sk-test-key-${String(index)}` }),
      );
      const running = memory();
      activate(running, ...providers);
      const before = kdf.calls;
      activate(running, ...providers);
      activate(running, ...providers);
      expect(kdf.calls).toBe(before);
    });
  });

  it("writes nothing when the activated set did not change", () => {
    const running = memory();
    activate(running, provider());
    const before = events.length;
    activate(running, provider());
    expect(events).toHaveLength(before);
  });

  it("does not create a file when nothing was ever activated", () => {
    memory().sync([], "invalidated", "corr-none");
    expect(existsSync(join(dir, MODEL_ACTIVATION_FILE))).toBe(false);
  });
});

describe("activatedModelsOf", () => {
  const observation = (
    ready: boolean | undefined,
    generation = 3,
  ): {
    modelId: string;
    generation: number;
    checkedAt: string;
    fields: { conversationReady?: boolean };
  } => ({
    modelId: "chat-a",
    generation,
    checkedAt: ACTIVATED_AT,
    fields: ready === undefined ? {} : { conversationReady: ready },
  });

  it("lists only current-generation, ready, still configured models", () => {
    const observations = new Map([
      ["chat-a", observation(true)],
      ["chat-b", { ...observation(true), modelId: "chat-b" }],
      ["chat-c", { ...observation(false), modelId: "chat-c" }],
      ["chat-d", { ...observation(true, 2), modelId: "chat-d" }],
    ]);
    const providers = ["chat-a", "chat-c", "chat-d"].map((modelId) => provider({ modelId }));
    expect(activatedModelsOf(observations, 3, providers).map((m) => m.provider.modelId)).toEqual([
      "chat-a",
    ]);
  });
});
