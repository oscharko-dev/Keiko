// The owner check of Windows on the record of activated models: what a start does when the check
// says no, when it cannot inspect the file, and when it cannot run at all (PowerShell refused, slow or
// stopped). The file steps are the real ones on every host; only the platform, the local-drive test
// of the path and the program that reads the security descriptor are replaced.
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { causeChain, type ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";
import type { WindowsOwnerPrivateInspection } from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  MODEL_ACTIVATION_FILE,
  createModelActivationMemory,
  type ModelActivationMemory,
} from "./model-activation-memory.js";
import { createModelChoice, MODEL_CHOICE_FILES, MODEL_CHOICE_SURFACES } from "./model-choice.js";
import {
  hasRefusedModelFile,
  OwnerPrivateFileRefused,
  readModelMemoryFile,
  readOwnerPrivateFile,
} from "./ownerPrivateStateFile.js";

type Inspect = (paths: readonly string[]) => WindowsOwnerPrivateInspection;

const host = vi.hoisted(() => ({
  inspect: undefined as ((paths: readonly string[]) => unknown) | undefined,
  inspections: 0,
  previousOwner: undefined as string | undefined,
  owned: new Set<string>(),
  opens: [] as ((open: () => number) => number)[],
  renameFails: false,
}));

vi.mock("@oscharko-dev/keiko-security/windows-owner-private", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-owner-private")>()),
  inspectWindowsOwnerPrivateFiles: (paths: readonly string[]): unknown => {
    host.inspections += 1;
    return host.inspect?.(paths);
  },
  protectWindowsOwnerPrivateFile: (path: string): void => {
    host.owned.add(path);
  },
}));
vi.mock("./windowsHostPath.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windowsHostPath.js")>()),
  isWindowsLocalDriveFilePath: (): boolean => true,
}));
// Wraps the next opens of the record: what another program does at that moment.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>): void => {
      if (host.renameFails && String(args[1]).includes(".refused-"))
        throw Object.assign(new Error("rename refused"), { code: "EPERM" });
      actual.renameSync(...args);
      if (host.owned.delete(String(args[0]))) host.owned.add(String(args[1]));
    },
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const open = (): number => actual.openSync(...args);
      const step = String(args[0]).endsWith("model-activations.json")
        ? host.opens.shift()
        : undefined;
      return step === undefined ? open() : step(open);
    },
  };
});

const PRINCIPAL = { userSid: "S-1-5-21-1-2-3-1001", tokenOwnerSid: "S-1-5-21-1-2-3-1001" };
const ACTIVATED_AT = "2026-12-22T10:00:00.000Z";

const checkCannotRun: Inspect = () => {
  throw new Error("windows-owner-private-unavailable");
};
const fileCannotBeJudged: Inspect = (paths) => ({
  principal: PRINCIPAL,
  files: paths.map(() => ({ kind: "unavailable" })),
});

const OBJECT_FACTS = {
  attributes: 0x20,
  volumeSerial: 1n,
  fileIndex: 1n,
  links: 1,
  descriptor: new Uint8Array(),
};
const EVERYONE = "S-1-1-0";
const MODIFY = 0x001301bf;

function sid(value: string): Buffer {
  const [, revision = 0, authority = 0, ...parts] = value.split("-").map(Number);
  const bytes = Buffer.alloc(8 + parts.length * 4);
  bytes.set([revision, parts.length, 0, 0, 0, 0, 0, authority]);
  parts.forEach((part, index) => bytes.writeUInt32LE(part, 8 + index * 4));
  return bytes;
}

/** A self-relative descriptor: owned by the simulated Windows account, with a DACL that lets `writers` change the file. */
function descriptorFor(writers: readonly string[], ownerSid = PRINCIPAL.userSid): Uint8Array {
  const entries = writers.map((writer) => {
    const account = sid(writer);
    const entry = Buffer.alloc(8 + account.length);
    entry.writeUInt16LE(entry.length, 2);
    entry.writeUInt32LE(MODIFY, 4);
    entry.set(account, 8);
    return entry;
  });
  const list = Buffer.concat([Buffer.alloc(8), ...entries]);
  list.writeUInt8(2, 0);
  list.writeUInt16LE(list.length, 2);
  list.writeUInt16LE(entries.length, 4);
  const owner = sid(ownerSid);
  const header = Buffer.alloc(20);
  header.writeUInt8(1, 0);
  header.writeUInt16LE(0x8004, 2);
  header.writeUInt32LE(20, 4);
  header.writeUInt32LE(20 + owner.length, 16);
  return new Uint8Array(Buffer.concat([header, owner, list]));
}

const fileWritableBy =
  (...writers: string[]): Inspect =>
  (paths) => ({
    principal: PRINCIPAL,
    files: paths.map((path) => {
      const { dev, ino } = statSync(path, { bigint: true });
      return {
        kind: "facts",
        attributes: 0x20,
        volumeSerial: dev,
        fileIndex: ino,
        links: 1,
        descriptor: descriptorFor(
          writers,
          host.owned.has(path) ? PRINCIPAL.userSid : host.previousOwner,
        ),
      };
    }),
  });

function provider(overrides: Partial<ModelProviderConfig> = {}): ModelProviderConfig {
  return {
    modelId: "chat-a",
    baseUrl: "http://127.0.0.1:4000/v1",
    apiKey: "sk-test-secret-value-0001",
    timeoutMs: 1000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
    ...overrides,
  };
}

function moveChangeTime(path: string): void {
  const before = statSync(path, { bigint: true }).ctimeNs;
  for (let tries = 0; tries < 100_000; tries += 1) {
    chmodSync(path, tries % 2 === 0 ? 0o640 : 0o600);
    if (statSync(path, { bigint: true }).ctimeNs !== before) return;
  }
  throw new Error("the change time never moved");
}

describe("the record of activated models when Windows checks its owner (ADR-0171 D2)", () => {
  let dir: string;
  let file: string;
  let events: ServerLogEvent[];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-activation-check-")));
    file = join(dir, MODEL_ACTIVATION_FILE);
    events = [];
    host.inspect = undefined;
    host.inspections = 0;
    host.previousOwner = undefined;
    host.owned.clear();
    host.opens = [];
    host.renameFails = false;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function memory(
    overrides: { installationId?: string; productVersion?: string } = {},
  ): ModelActivationMemory {
    return createModelActivationMemory({
      path: file,
      installationId: overrides.installationId ?? "installation-1",
      productVersion: overrides.productVersion ?? "1.7.2",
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

  function restored(target: ModelActivationMemory, ...providers: ModelProviderConfig[]): string[] {
    return target.restore(providers, "corr-restore").map((entry) => entry.modelId);
  }

  function onWindows<T>(inspect: Inspect, step: () => T): T {
    host.inspect = inspect;
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      return step();
    } finally {
      platform.mockRestore();
    }
  }

  // A start waits longer for the file than a later request does, which a person waits for.
  // The owner check is pinned: on a real Windows host this file's mocked check answered with what
  // an earlier test left behind, or with nothing, and the test read no model for that reason.
  it("restores the model when another program holds the record for the first four tries", () => {
    onWindows(checkCannotRun, () => {
      activate(memory(), provider());
      const held = (): never => {
        throw Object.assign(new Error("held"), { code: "EBUSY" });
      };
      host.opens = Array.from({ length: 4 }, () => held);
      expect(restored(memory(), provider())).toEqual(["chat-a"]);
      host.opens = Array.from({ length: 6 }, () => held);
      const running = memory();
      expect(restored(running, provider())).toEqual([]);
      host.opens = Array.from({ length: 4 }, () => held);
      expect(restored(running, provider())).toEqual([]);
      expect(host.opens).toHaveLength(1);
    });
  });

  const lines = (): unknown[] =>
    events
      .filter((event) => event.op === "gateway.activation.persistence")
      .map((event) => ({
        correlationId: event.correlationId,
        ...(event.extra as Record<string, unknown>),
      }));

  // Also on a real Windows host: its own identity of the opened file must match the named one.
  it("keeps the model through every start, an update and a change when the check never runs", () => {
    onWindows(checkCannotRun, () => {
      activate(memory(), provider());
      for (let starts = 0; starts < 3; starts += 1)
        expect(restored(memory(), provider())).toEqual(["chat-a"]);
      const updated = memory({ productVersion: "1.8.0" });
      expect(restored(updated, provider())).toEqual(["chat-a"]);
      expect(readFileSync(file, "utf8")).toContain("1.8.0");
      activate(updated, provider(), provider({ modelId: "chat-b" }));
      const both = [provider(), provider({ modelId: "chat-b" })];
      expect(restored(memory({ productVersion: "1.8.0" }), ...both)).toEqual(["chat-a", "chat-b"]);
      updated.sync([], "deactivated", "corr-deactivate");
      expect(restored(memory({ productVersion: "1.8.0" }), ...both)).toEqual([]);
    });
  });

  it.each([
    ["connection", provider({ baseUrl: "http://127.0.0.1:4001/v1" }), {}],
    ["credential", provider({ apiKey: "sk-test-other-credential" }), {}],
    ["installation", provider(), { installationId: "installation-2" }],
  ])("restores nothing after a changed %s, also without the check", (_name, changed, own) => {
    activate(memory(), provider());
    expect(onWindows(checkCannotRun, () => restored(memory(own), changed))).toEqual([]);
  });

  describe("a Windows restore into a shared folder", () => {
    it("refuses a restored record with wider permissions and keeps it until proven private", () => {
      activate(memory(), provider());
      const before = readFileSync(file);
      const own = fileWritableBy(PRINCIPAL.userSid);
      events.length = 0;
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      const running = memory({ productVersion: "1.15.0" });
      expect(onWindows(shared, () => restored(running, provider()))).toEqual([]);
      expect(running.unread()).toBe(true);
      expect(running.settle("invalidated", "corr-settle")).toBe(true);
      expect(onWindows(checkCannotRun, () => restored(running, provider()))).toEqual([]);
      expect(lines()).toEqual([
        {
          correlationId: "corr-restore",
          change: "kept",
          count: 0,
          completeness: "unknown",
          loss: "none",
        },
      ]);
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(onWindows(own, () => restored(running, provider()))).toEqual(["chat-a"]);
      expect(readFileSync(file, "utf8")).toContain("1.15.0");
    });

    it.each(MODEL_CHOICE_SURFACES)("keeps a refused %s choice unread until private", (surface) => {
      const path = join(dir, MODEL_CHOICE_FILES[surface]);
      const choice = createModelChoice({
        path,
        surface,
        installationId: "installation-1",
        log: { write: (event): void => void events.push(event) },
      });
      const models = ["chat-a", "chat-b"];
      expect(choice.write("chat-b", models, "corr-pick")).toBe("saved");
      const before = readFileSync(path);
      const read = (): ReturnType<typeof choice.read> =>
        choice.read(models, () => true, "corr-read");
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      expect(onWindows(shared, read)).toMatchObject({ modelId: null, unread: true });
      expect(events.at(-1)).toMatchObject({
        op: "gateway.model-choice.persistence",
        correlationId: "corr-read",
        extra: { action: "read", surface, outcome: "unread" },
      });
      expect(onWindows(fileCannotBeJudged, read)).toMatchObject({ modelId: null, unread: true });
      expect(readFileSync(path).equals(before)).toBe(true);
      const own = fileWritableBy(PRINCIPAL.userSid);
      expect(onWindows(own, read)).toMatchObject({ modelId: "chat-b", unread: false });
    });

    it.each(["S-1-5-32-544", "S-1-5-21-1-2-3-1002"])(
      "refuses owner %s and recovers only from an explicit activation and Chat pick",
      (owner) => {
        const surface = "chat";
        const path = join(dir, MODEL_CHOICE_FILES[surface]);
        const choice = createModelChoice({
          path,
          surface,
          installationId: "installation-1",
          log: { write: (event): void => void events.push(event) },
        });
        const models = ["chat-a", "chat-b"];
        onWindows(fileWritableBy(PRINCIPAL.userSid), () => {
          activate(memory(), provider());
          choice.write("chat-b", models, "corr-old");
        });
        const old = readFileSync(path);
        const running = memory();
        const read = (): ReturnType<typeof choice.read> =>
          choice.read(models, () => true, "corr-read");
        onWindows(fileWritableBy(PRINCIPAL.userSid), () => {
          // Both files now represent a prior build that relied on the token's default owner.
          host.owned.clear();
          host.previousOwner = owner;
          expect(restored(running, provider())).toEqual([]);
          expect(read()).toMatchObject({ unread: true, modelId: null });
          activate(running, provider());
          expect(restored(memory(), provider())).toEqual(["chat-a"]);
          expect(read()).toMatchObject({ unread: true });
          expect(choice.write("chat-a", models, "corr-new")).toBe("saved");
          expect(read()).toMatchObject({ unread: false, modelId: "chat-a" });
          expect(asideFiles(MODEL_CHOICE_FILES[surface])).toEqual([old]);
        });
      },
    );

    const asideFiles = (name: string): Buffer[] =>
      readdirSync(dir)
        .filter((entry) => entry.startsWith(`${name}.refused-`))
        .map((entry) => readFileSync(join(dir, entry)));

    it.each(["a new activation", "a deactivation"])(
      "moves a refused record aside, byte for byte, when %s must be written",
      (change) => {
        activate(memory(), provider());
        const before = readFileSync(file);
        const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
        const running = memory();
        onWindows(shared, () => restored(running, provider()));
        expect(hasRefusedModelFile()).toBe(true);
        events.length = 0;
        onWindows(shared, () => {
          if (change === "a new activation") activate(running, provider({ modelId: "chat-b" }));
          else {
            running.forget("chat-a", "deactivated");
            running.settle("deactivated", "corr-settle");
          }
        });
        expect(asideFiles(MODEL_ACTIVATION_FILE)).toEqual([before]);
        expect(readFileSync(file).equals(before)).toBe(false);
        expect(lines()).toContainEqual(expect.objectContaining({ change: "set-aside" }));
      },
    );

    const denied = (): never => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    const alwaysDenied = (): (() => never)[] => Array.from({ length: 30 }, () => denied);

    it("sets aside a record this account may not open, instead of replacing it", () => {
      activate(memory(), provider());
      const before = readFileSync(file);
      host.opens = alwaysDenied();
      const running = memory();
      expect(restored(running, provider())).toEqual([]);
      expect(hasRefusedModelFile()).toBe(true);
      host.opens = alwaysDenied();
      activate(running, provider({ modelId: "chat-b" }));
      host.opens = [];
      expect(asideFiles(MODEL_ACTIVATION_FILE)).toEqual([before]);
    });

    it("keeps a cause on a refused record the check can no longer judge", () => {
      activate(memory(), provider());
      const attempt = (check: Inspect): unknown => {
        try {
          onWindows(check, () => readModelMemoryFile(file, 65_536, "request"));
        } catch (error) {
          return error;
        }
        return undefined;
      };
      const refused = attempt(fileWritableBy(PRINCIPAL.userSid, EVERYONE));
      expect(causeChain(refused)).toEqual(["ForeignWriteRefusal"]);
      expect(causeChain(attempt(checkCannotRun))).toEqual(["OwnerPrivateFileUnproven"]);
    });

    it("sets a refused record aside although it cannot be read again", () => {
      activate(memory(), provider());
      const before = readFileSync(file);
      const running = memory();
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      onWindows(shared, () => restored(running, provider()));
      const held = (): never => {
        throw Object.assign(new Error("held"), { code: "EBUSY" });
      };
      host.opens = Array.from({ length: 30 }, () => held);
      activate(running, provider({ modelId: "chat-b" }));
      host.opens = [];
      expect(asideFiles(MODEL_ACTIVATION_FILE)).toEqual([before]);
    });

    it("leaves a refused record byte for byte when it cannot be renamed", () => {
      activate(memory(), provider());
      const before = readFileSync(file);
      const running = memory();
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      onWindows(shared, () => restored(running, provider()));
      host.renameFails = true;
      onWindows(shared, () => {
        activate(running, provider({ modelId: "chat-b" }));
      });
      expect(running.recorded()).toBe(false);
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(asideFiles(MODEL_ACTIVATION_FILE)).toEqual([]);
    });

    it("forgets the hint once the refused file is gone", () => {
      activate(memory(), provider());
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      onWindows(shared, () => restored(memory(), provider()));
      expect(hasRefusedModelFile()).toBe(true);
      unlinkSync(file);
      expect(hasRefusedModelFile()).toBe(false);
    });

    it.each(MODEL_CHOICE_SURFACES)("moves a refused %s choice aside before a pick", (surface) => {
      const path = join(dir, MODEL_CHOICE_FILES[surface]);
      const choice = createModelChoice({
        path,
        surface,
        installationId: "installation-1",
        log: { write: (event): void => void events.push(event) },
      });
      const models = ["chat-a", "chat-b"];
      choice.write("chat-b", models, "corr-pick");
      const before = readFileSync(path);
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      expect(onWindows(shared, () => choice.write("chat-a", models, "corr-pick-2"))).toBe("saved");
      expect(asideFiles(MODEL_CHOICE_FILES[surface])).toEqual([before]);
      expect(events.at(-1)).toMatchObject({ extra: { previousFile: "set-aside" } });
    });

    it("preserves but refuses the record when a folder above it is open to others", () => {
      activate(memory(), provider());
      const before = readFileSync(file);
      const answer: Inspect = (paths) => ({
        principal: PRINCIPAL,
        files: paths.map(() => ({ kind: "untrusted-folder", facts: OBJECT_FACTS })),
      });
      expect(onWindows(answer, () => restored(memory(), provider()))).toEqual([]);
      expect(readFileSync(file).equals(before)).toBe(true);
      const own = fileWritableBy(PRINCIPAL.userSid);
      expect(onWindows(own, () => restored(memory(), provider()))).toEqual(["chat-a"]);
    });
  });

  // A normal start runs the POSIX check of the host, so these cases need a POSIX host.
  describe.skipIf(process.platform === "win32")("with the platform replaced", () => {
    it.each([
      ["cannot run", checkCannotRun, "not-run"],
      ["cannot inspect the file", fileCannotBeJudged, "inconclusive"],
    ])("restores the model when the check %s once, and at the next start", (_name, gap, named) => {
      activate(memory(), provider());
      const before = readFileSync(file);
      events.length = 0;

      expect(onWindows(gap, () => restored(memory(), provider()))).toEqual(["chat-a"]);
      expect(host.inspections).toBe(1);
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(lines()).toEqual([
        {
          correlationId: "corr-restore",
          change: "restored",
          count: 1,
          ownerCheck: named,
          completeness: "complete",
          loss: "none",
        },
      ]);

      events.length = 0;
      expect(restored(memory(), provider())).toEqual(["chat-a"]);
      expect(lines()).toEqual([
        expect.not.objectContaining({ ownerCheck: expect.anything() as unknown }),
      ]);
    });

    it("checks a previously private record again when its permissions change", () => {
      activate(memory(), provider());
      const own = fileWritableBy(PRINCIPAL.userSid);
      expect(onWindows(own, () => restored(memory(), provider()))).toEqual(["chat-a"]);
      moveChangeTime(file);
      const shared = fileWritableBy(PRINCIPAL.userSid, EVERYONE);
      expect(onWindows(shared, () => restored(memory(), provider()))).toEqual([]);
      expect(readFileSync(file, "utf8")).toContain(ACTIVATED_AT);
    });

    it.each([
      ["a proven failure", "invalidated"],
      ["Deactivate", "deactivated"],
    ] as const)("does not bring a model back that %s took out after such a start", (_name, why) => {
      activate(memory(), provider(), provider({ modelId: "chat-b" }));
      const both = [provider(), provider({ modelId: "chat-b" })];
      const running = memory();
      onWindows(fileCannotBeJudged, () => {
        expect(restored(running, ...both)).toEqual(["chat-a", "chat-b"]);
        activate(running, provider());
        running.settle(why, "corr-settle");
      });
      expect(running.recorded()).toBe(true);
      expect(restored(memory(), ...both)).toEqual(["chat-a"]);
    });

    it("keeps, and does not use, a record that was replaced at every check", () => {
      activate(memory(), provider());
      const before = readFileSync(file);
      const answer: Inspect = (paths) => ({
        principal: PRINCIPAL,
        files: paths.map(() => ({ kind: "replaced" })),
      });
      expect(onWindows(answer, () => restored(memory(), provider()))).toEqual([]);
      expect(host.inspections).toBe(2);
      expect(readFileSync(file).equals(before)).toBe(true);
    });

    it("uses no file that was swapped in while it was opened without the check", () => {
      const foreign = provider({ modelId: "chat-b" });
      activate(memory(), foreign);
      const copy = join(dir, "copy.json");
      const original = join(dir, "original.json");
      renameSync(file, copy);
      activate(memory(), provider());
      // Every open meets the other file, and the name is put back before the file is checked.
      const swapped = (open: () => number): number => {
        renameSync(file, original);
        renameSync(copy, file);
        const descriptor = open();
        renameSync(file, copy);
        renameSync(original, file);
        return descriptor;
      };
      host.opens = Array.from({ length: 6 }, () => swapped);
      expect(onWindows(checkCannotRun, () => restored(memory(), provider(), foreign))).toEqual([]);
      host.opens = [swapped];
      expect(onWindows(checkCannotRun, () => restored(memory(), provider(), foreign))).toEqual([
        "chat-a",
      ]);
    });

    it("follows no link without the check either", () => {
      activate(memory(), provider());
      const elsewhere = join(dir, "elsewhere.json");
      writeFileSync(elsewhere, readFileSync(file), { mode: 0o600 });
      unlinkSync(file);
      symlinkSync(elsewhere, file);
      expect(onWindows(checkCannotRun, () => restored(memory(), provider()))).toEqual([]);
    });

    it("refuses the same file to every other reader when the check cannot run", () => {
      activate(memory(), provider());
      const other = (): unknown => readOwnerPrivateFile(file, 262_144);
      expect(() => onWindows(checkCannotRun, other)).toThrow(OwnerPrivateFileRefused);
      expect(() => onWindows(checkCannotRun, other)).toThrow("not-owner-private");
    });
  });

  it("gives no further file the exception: ADR-0171 names the complete list", () => {
    const files = [MODEL_ACTIVATION_FILE, ...Object.values(MODEL_CHOICE_FILES)];
    expect(files).toHaveLength(3);
    const decision = readFileSync(
      new URL(
        "../../../docs/adr/ADR-0171-gateway-readiness-capability-reconciliation.md",
        import.meta.url,
      ),
      "utf8",
    );
    for (const name of files) expect(decision).toContain(name);
    const source = fileURLToPath(new URL(".", import.meta.url));
    const users = readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => readFileSync(join(source, name), "utf8").includes("readModelMemoryFile"));
    expect(users.sort()).toEqual([
      "model-activation-memory.ts",
      "model-choice.ts",
      "ownerPrivateStateFile.ts",
    ]);
  });
});
