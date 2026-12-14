import { nullSecurityLogSink } from "./log-port.js";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "./log-port.js";
import {
  KEYCHAIN_SPAWN_TIMEOUT_MS,
  createKeychainSecretMemo,
  createMacosKeychainSecret,
  emitKeychainFallback,
  readMacosKeychainSecret,
  writeMacosKeychainSecret,
} from "./macos-keychain.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const fakeDirs: string[] = [];

// A stand-in for `/usr/bin/security` whose behaviour each test chooses. No test may reach the host
// keychain: its state and policy are not ours, and reading it is the very thing that can raise the
// modal prompt under test.
function fakeSecurity(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "keiko-keychain-"));
  fakeDirs.push(dir);
  const path = join(dir, "security");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o700);
  return path;
}

afterAll(() => {
  for (const dir of fakeDirs) rmSync(dir, { recursive: true, force: true });
});

// The stand-ins are `#!/bin/sh` scripts spawned exactly as `/usr/bin/security` would be. A Windows
// host cannot spawn a shebang script (execFileSync reports ENOENT), so there every darwin-platform
// spawn degrades to `unavailable` / `false` for that reason alone — an outcome that proves nothing
// about the keychain tier, whether the assertion happens to match it or not. Tests whose claim
// depends on the stand-in actually running are skipped there with this reason; the off-darwin and
// sink-degrade tests below still run on every host.
function requirePosixShellStandIn(context: TestContext): void {
  if (process.platform === "win32") {
    context.skip("POSIX shell stand-in for /usr/bin/security cannot be spawned on a Windows host");
  }
}

// `sleep` stands for a real `security` blocked on a macOS unlock dialog: it returns nothing until a
// human acts. The bounded spawn kills it, so no child outlives the test.
// `exec` REPLACES the shell with sleep, so the spawn timeout's kill reaches the hanging process
// itself — a plain `sleep 30` would fork a child the timeout cannot reach, leaking an orphaned
// sleep across later suites (review finding on #3037).
const HANGS = fakeSecurity("exec sleep 30");
const ANSWERS = fakeSecurity("printf %s AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
const STORES = fakeSecurity("cat >/dev/null");
// Measured against the shipped binary: 44 is errSecItemNotFound, 1 is an unknown subcommand.
const REFUSES = fakeSecurity("exit 44");
const DENIES = fakeSecurity("exit 1");

describe("readMacosKeychainSecret", () => {
  it("gives up on a keychain that never answers instead of waiting for it", (context) => {
    requirePosixShellStandIn(context);
    const started = process.hrtime.bigint();
    const read = readMacosKeychainSecret("svc", "acct", {
      sink: nullSecurityLogSink(),
      executable: HANGS,
      timeoutMs: 250,
      platform: "darwin",
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    // The load-bearing assertion is the elapsed time: against an unbounded spawn this call blocks
    // for the full 30s and the test fails on the suite timeout instead of here.
    expect(elapsedMs).toBeLessThan(5_000);
    expect(read).toEqual({ kind: "unavailable" });
  }, 15_000);

  it("distinguishes a keychain that answers 'no such item' from one that does not answer", (context) => {
    requirePosixShellStandIn(context);
    // `absent` invites the caller to store a key; `unavailable` must not, or the caller spends a
    // second timeout on the boot path.
    expect(
      readMacosKeychainSecret("svc", "acct", {
        sink: nullSecurityLogSink(),
        executable: REFUSES,
        platform: "darwin",
        timeoutMs: 30_000,
      }),
    ).toEqual({
      kind: "absent",
    });
  });

  it("treats an immediate refusal that is not 'no such item' as unavailable, not absent", (context) => {
    requirePosixShellStandIn(context);
    // A locked, denied or policy-withheld keychain can fail FAST rather than time out. Classifying
    // that as `absent` sends the caller into a write it cannot complete, which is the second
    // bounded wait on the boot path that `unavailable` exists to prevent — so only the measured
    // item-not-found status may mean "store one".
    expect(
      readMacosKeychainSecret("svc", "acct", {
        sink: nullSecurityLogSink(),
        executable: DENIES,
        platform: "darwin",
        timeoutMs: 30_000,
      }),
    ).toEqual({ kind: "unavailable" });
  });

  it("returns the stored secret without surrounding whitespace", (context) => {
    requirePosixShellStandIn(context);
    const read = readMacosKeychainSecret("svc", "acct", {
      sink: nullSecurityLogSink(),
      executable: ANSWERS,
      platform: "darwin",
      timeoutMs: 30_000,
    });
    expect(read).toEqual({
      kind: "found",
      secret: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    });
  });

  it("reports the tier unavailable off darwin without spawning anything", () => {
    // HANGS would block for 30s if it were spawned, so returning promptly is the proof.
    const started = process.hrtime.bigint();
    const read = readMacosKeychainSecret("svc", "acct", {
      sink: nullSecurityLogSink(),
      executable: HANGS,
      platform: "linux",
    });
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1_000);
    expect(read).toEqual({ kind: "unavailable" });
  });

  it("bounds the production call without a caller-supplied timeout", () => {
    expect(KEYCHAIN_SPAWN_TIMEOUT_MS).toBeGreaterThan(0);
    expect(Number.isFinite(KEYCHAIN_SPAWN_TIMEOUT_MS)).toBe(true);
  });

  it("refuses a caller-supplied timeout that would disable the bound", (context) => {
    requirePosixShellStandIn(context);
    // execFileSync reads `timeout: 0` as "no timeout". Honouring a caller's 0 would restore the
    // unbounded spawn this module exists to remove — so the production bound applies instead, and
    // the call still returns rather than waiting for the 30s fixture.
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const started = process.hrtime.bigint();
      const read = readMacosKeychainSecret("svc", "acct", {
        sink: nullSecurityLogSink(),
        executable: HANGS,
        timeoutMs,
        platform: "darwin",
      });
      expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(10_000);
      expect(read).toEqual({ kind: "unavailable" });
    }
  }, 60_000);

  it("defaults the platform when the platform option is omitted", () => {
    // Exercises the production platform default against a controlled fixture (the bound comes
    // from the load-proof test budget), so no test ever reaches the host keychain. On darwin the
    // fixture answers "no such item"; on any other host the tier reports itself unavailable
    // without spawning at all.
    const read = readMacosKeychainSecret("svc", "acct", {
      sink: nullSecurityLogSink(),
      executable: REFUSES,
      timeoutMs: 30_000,
    });
    expect(read.kind).toBe(process.platform === "darwin" ? "absent" : "unavailable");
  });

  it("resolves the default executable path itself when none is supplied, off darwin", () => {
    // `resolveSpawn` computes the `options.executable ?? MACOS_SECURITY_EXECUTABLE` default
    // unconditionally, before the darwin check short-circuits — so this exercises that default
    // branch without ever spawning the real `/usr/bin/security` (the early non-darwin return fires
    // first, exactly as the equivalent-executable HANGS-off-darwin test above proves for the
    // caller-supplied path).
    const started = process.hrtime.bigint();
    const read = readMacosKeychainSecret("svc", "acct", {
      sink: nullSecurityLogSink(),
      platform: "linux",
    });
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1_000);
    expect(read).toEqual({ kind: "unavailable" });
  });

  it("applies the production spawn bound when timeoutMs is omitted", (context) => {
    requirePosixShellStandIn(context);
    // The one call that really omits timeoutMs runs against the HANGING fixture on purpose: a
    // fast fixture would flake on a saturated runner (the incident this file hardens against),
    // while the hang deterministically proves the production bound fires — the call returns
    // unavailable after ~KEYCHAIN_SPAWN_TIMEOUT_MS instead of waiting 30s for the fixture.
    const started = process.hrtime.bigint();
    const read = readMacosKeychainSecret("svc", "acct", {
      sink: nullSecurityLogSink(),
      executable: HANGS,
      platform: "darwin",
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(elapsedMs).toBeGreaterThanOrEqual(KEYCHAIN_SPAWN_TIMEOUT_MS - 100);
    expect(elapsedMs).toBeLessThan(15_000);
    expect(read).toEqual({ kind: "unavailable" });
  }, 20_000);
});

// A key item does not change while Keiko runs, yet every vault open used to spawn `security` for it
// again. The release-install walk-through counted the same item read twice within 24 ms.
describe("keychain secret memo", () => {
  function countingSecurity(): { readonly executable: string; readonly count: () => number } {
    const dir = mkdtempSync(join(tmpdir(), "keiko-keychain-count-"));
    fakeDirs.push(dir);
    const executable = join(dir, "security");
    writeFileSync(
      executable,
      `#!/bin/sh\necho "$1" >> "${dir}/calls"\ncase "$1" in\n` +
        "  find-generic-password) printf %s STORED ;;\n" +
        "  add-generic-password) cat > /dev/null ;;\nesac\n",
    );
    chmodSync(executable, 0o700);
    const count = (): number => {
      try {
        return readFileSync(join(dir, "calls"), "utf8").trim().split("\n").length;
      } catch {
        return 0;
      }
    };
    return { executable, count };
  }

  it("answers a repeated read of the same item without spawning the keychain again", (context) => {
    requirePosixShellStandIn(context);
    const security = countingSecurity();
    const options = {
      sink: nullSecurityLogSink(),
      executable: security.executable,
      platform: "darwin" as const,
      timeoutMs: 30_000,
      memo: createKeychainSecretMemo(),
    };
    expect(readMacosKeychainSecret("svc", "acct", options)).toEqual({
      kind: "found",
      secret: "STORED",
    });
    expect(readMacosKeychainSecret("svc", "acct", options)).toEqual({
      kind: "found",
      secret: "STORED",
    });
    expect(security.count()).toBe(1);
    readMacosKeychainSecret("other", "acct", options);
    expect(security.count()).toBe(2);
  });

  it("asks the keychain again after a write instead of serving the replaced value", (context) => {
    requirePosixShellStandIn(context);
    const security = countingSecurity();
    const options = {
      sink: nullSecurityLogSink(),
      executable: security.executable,
      platform: "darwin" as const,
      timeoutMs: 30_000,
      memo: createKeychainSecretMemo(),
    };
    readMacosKeychainSecret("svc", "acct", options);
    expect(writeMacosKeychainSecret("svc", "acct", "NEW", options)).toBe(true);
    readMacosKeychainSecret("svc", "acct", options);
    expect(security.count()).toBe(3);
  });

  it("never remembers a keychain that did not answer", (context) => {
    requirePosixShellStandIn(context);
    const memo = createKeychainSecretMemo();
    const options = {
      sink: nullSecurityLogSink(),
      executable: DENIES,
      platform: "darwin" as const,
      timeoutMs: 30_000,
      memo,
    };
    expect(readMacosKeychainSecret("svc", "acct", options)).toEqual({ kind: "unavailable" });
    expect(memo.get("svc", "acct")).toBeUndefined();
  });

  it("keeps a fake executable without a memo of its own uncached", (context) => {
    requirePosixShellStandIn(context);
    const security = countingSecurity();
    const options = {
      sink: nullSecurityLogSink(),
      executable: security.executable,
      platform: "darwin" as const,
    };
    readMacosKeychainSecret("svc", "acct", options);
    readMacosKeychainSecret("svc", "acct", options);
    expect(security.count()).toBe(2);
  });
});

describe("writeMacosKeychainSecret", () => {
  it("gives up on a keychain that never answers instead of waiting for it", (context) => {
    requirePosixShellStandIn(context);
    const started = process.hrtime.bigint();
    const stored = writeMacosKeychainSecret("svc", "acct", "secret", {
      sink: nullSecurityLogSink(),
      executable: HANGS,
      timeoutMs: 250,
      platform: "darwin",
    });
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(5_000);
    expect(stored).toBe(false);
  }, 15_000);

  it("reports a refused store as not stored rather than throwing", (context) => {
    requirePosixShellStandIn(context);
    expect(
      writeMacosKeychainSecret("svc", "acct", "secret", {
        sink: nullSecurityLogSink(),
        executable: REFUSES,
        platform: "darwin",
        timeoutMs: 30_000,
      }),
    ).toBe(false);
  });

  it("reports a successful store", (context) => {
    requirePosixShellStandIn(context);
    expect(
      writeMacosKeychainSecret("svc", "acct", "secret", {
        sink: nullSecurityLogSink(),
        executable: STORES,
        platform: "darwin",
        timeoutMs: 30_000,
      }),
    ).toBe(true);
  });

  it("never puts the secret in the argument vector", (context) => {
    requirePosixShellStandIn(context);
    // `ps` exposes a process's arguments to every process of the same user, which is the audience
    // this tier exists to keep the key away from. The secret must arrive over stdin instead.
    const dir = mkdtempSync(join(tmpdir(), "keiko-keychain-argv-"));
    fakeDirs.push(dir);
    const recorder = join(dir, "security");
    writeFileSync(
      recorder,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\n`,
    );
    chmodSync(recorder, 0o700);

    const secret = "SENTINEL-KEY-MATERIAL";
    expect(
      writeMacosKeychainSecret("svc", "acct", secret, {
        sink: nullSecurityLogSink(),
        executable: recorder,
        platform: "darwin",
        timeoutMs: 30_000,
      }),
    ).toBe(true);

    expect(readFileSync(join(dir, "argv"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toContain(secret);
  });

  it("writes from a session without a controlling terminal, so the piped key is what it reads", (context) => {
    requirePosixShellStandIn(context);
    // `security` asks with `getpass`, which prefers the controlling terminal over stdin: under a
    // foreground terminal launch it would wait there and time out. The stand-in refuses unless it
    // leads a session of its own (Linux: session id; elsewhere: process group).
    const executable = fakeSecurity(
      `if [ -r /proc/$$/stat ]; then set -- $(cat /proc/$$/stat); leader=$6; else leader=$(ps -o pgid= -p $$ | tr -d " "); fi\n[ "$leader" = "$$" ] || exit 9\ncat > /dev/null`,
    );

    expect(
      writeMacosKeychainSecret("svc", "acct", "secret", {
        sink: nullSecurityLogSink(),
        executable,
        platform: "darwin",
        timeoutMs: 30_000,
      }),
    ).toBe(true);
  });

  it("updates an existing item rather than being refused as a duplicate", (context) => {
    requirePosixShellStandIn(context);
    // Without `-U`, `security` rejects an add whose item already exists (status 45, measured), so
    // the documented "replace an undecodable stored key" path would silently never replace.
    const dir = mkdtempSync(join(tmpdir(), "keiko-keychain-update-"));
    fakeDirs.push(dir);
    const recorder = join(dir, "security");
    writeFileSync(recorder, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > /dev/null\n`);
    chmodSync(recorder, 0o700);

    writeMacosKeychainSecret("svc", "acct", "secret", {
      sink: nullSecurityLogSink(),
      executable: recorder,
      platform: "darwin",
      timeoutMs: 30_000,
    });
    expect(readFileSync(join(dir, "argv"), "utf8").split("\n")).toContain("-U");
  });

  it("does not spawn off darwin", () => {
    const started = process.hrtime.bigint();
    expect(
      writeMacosKeychainSecret("svc", "acct", "secret", {
        sink: nullSecurityLogSink(),
        executable: HANGS,
        platform: "linux",
      }),
    ).toBe(false);
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1_000);
  });

  it("honours a caller-supplied executable while defaulting the platform", () => {
    // Only `executable` (plus the load-proof test budget) is supplied, so the platform comes
    // from the production default. On darwin the fake answers and the store reports success;
    // elsewhere the tier is unavailable and reports failure. Either way it returns a boolean
    // promptly and never throws.
    const started = process.hrtime.bigint();
    const stored = writeMacosKeychainSecret("svc", "acct", "secret", {
      sink: nullSecurityLogSink(),
      executable: STORES,
      timeoutMs: 30_000,
    });
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(5_000);
    expect(stored).toBe(process.platform === "darwin");
  });

  it("applies the production spawn bound to writes when timeoutMs is omitted", (context) => {
    requirePosixShellStandIn(context);
    // Same rationale as the read-side omitted-timeout pin: the hanging fixture makes the
    // production default deterministic — the write gives up after ~KEYCHAIN_SPAWN_TIMEOUT_MS.
    const started = process.hrtime.bigint();
    const stored = writeMacosKeychainSecret("svc", "acct", "secret", {
      sink: nullSecurityLogSink(),
      executable: HANGS,
      platform: "darwin",
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(elapsedMs).toBeGreaterThanOrEqual(KEYCHAIN_SPAWN_TIMEOUT_MS - 100);
    expect(elapsedMs).toBeLessThan(15_000);
    expect(stored).toBe(false);
  }, 20_000);
});

// The wiring the 0.3.0 boot-hang incident (file header) was missing: a fallback now emits ONE
// event, carrying only closed-vocabulary/duration fields — never the service/account name, and
// never the executable path or the OS error's message.
describe("readMacosKeychainSecret sink wiring", () => {
  function recordingSink(): { sink: SecurityLogSink; events: SecurityLogEvent[] } {
    const events: SecurityLogEvent[] = [];
    return {
      sink: {
        write: (event): void => {
          events.push(event);
        },
      },
      events,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits one security.keychain.fallback event, with only the documented fields, when the keychain refuses immediately", (context) => {
    requirePosixShellStandIn(context);
    const { sink, events } = recordingSink();

    const read = readMacosKeychainSecret("svc", "acct", {
      executable: DENIES,
      platform: "darwin",
      timeoutMs: 30_000,
      sink,
    });

    expect(read).toEqual({ kind: "unavailable" });
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      level: "warn",
      category: "security",
      op: "security.keychain.fallback",
      errorKind: "unavailable",
      extra: { reasonKind: "Error", boundedExitKind: "exit-status" },
    });
    expect(typeof event?.durationMs).toBe("number");
    expect(event?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Object.keys(event ?? {}).sort()).toEqual([
      "category",
      "durationMs",
      "errorKind",
      "extra",
      "level",
      "op",
    ]);
    // Never the service/account this call was made with, never a path.
    expect(JSON.stringify(event)).not.toContain("svc");
    expect(JSON.stringify(event)).not.toContain("acct");
    const persisted = expectActivityLogProof(
      "security.keychain.fallback.bounded-exit",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(persisted).toMatchObject({ reasonKind: "Error", boundedExitKind: "exit-status" });
  });

  it("classifies a timed-out spawn distinctly from an immediate refusal", (context) => {
    requirePosixShellStandIn(context);
    const { sink, events } = recordingSink();

    readMacosKeychainSecret("svc", "acct", {
      executable: HANGS,
      platform: "darwin",
      timeoutMs: 250,
      sink,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "security.keychain.fallback",
      errorKind: "timeout",
      extra: { reasonKind: "ETIMEDOUT", boundedExitKind: "timeout" },
    });
  }, 15_000);

  it("does not emit for the ordinary first-run case (item not found)", (context) => {
    requirePosixShellStandIn(context);
    const { sink, events } = recordingSink();

    const read = readMacosKeychainSecret("svc", "acct", {
      executable: REFUSES,
      platform: "darwin",
      timeoutMs: 30_000,
      sink,
    });

    expect(read).toEqual({ kind: "absent" });
    expect(events).toHaveLength(0);
  });

  it("does not emit when the call succeeds", (context) => {
    requirePosixShellStandIn(context);
    const { sink, events } = recordingSink();

    readMacosKeychainSecret("svc", "acct", {
      executable: ANSWERS,
      platform: "darwin",
      timeoutMs: 30_000,
      sink,
    });

    expect(events).toHaveLength(0);
  });

  it("degrades a throwing sink without ever failing the read (degrade-once idiom)", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const dead: SecurityLogSink = {
      write: (): never => {
        throw new Error("sink transport is down");
      },
    };

    const read = readMacosKeychainSecret("svc", "acct", {
      executable: DENIES,
      platform: "darwin",
      timeoutMs: 30_000,
      sink: dead,
    });

    expect(read).toEqual({ kind: "unavailable" });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays exactly as silent as before when no sink is wired", () => {
    expect(() => {
      readMacosKeychainSecret("svc", "acct", {
        sink: nullSecurityLogSink(),
        executable: DENIES,
        platform: "darwin",
        timeoutMs: 30_000,
      });
    }).not.toThrow();
  });
});

// classifyBoundedExit's closed vocabulary end to end: readMacosKeychainSecret's own fixtures only
// ever reach "timeout" (HANGS) and "exit-status" (DENIES/REFUSES). The other two members —
// "signal" and "spawn-error" — describe spawn shapes `execFileSync` can produce that this suite's
// shell-script fixtures cannot fabricate on demand, so they are exercised directly through
// `emitKeychainFallback`, the exported reporter both keychain surfaces in this package share
// [GEN-MAINT-COUPLING-006]. "unknown" covers a thrown value that is not even an object.
describe("emitKeychainFallback — boundedExitKind classification", () => {
  function recordingSink(): { sink: SecurityLogSink; events: SecurityLogEvent[] } {
    const events: SecurityLogEvent[] = [];
    return {
      sink: {
        write: (event): void => {
          events.push(event);
        },
      },
      events,
    };
  }

  it("classifies a thrown non-object value as unknown", () => {
    const { sink, events } = recordingSink();
    emitKeychainFallback(sink, "plain string throw", () => 0);
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ boundedExitKind: "unknown" });
  });

  it("classifies a thrown null as unknown", () => {
    const { sink, events } = recordingSink();
    emitKeychainFallback(sink, null, () => 0);
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ boundedExitKind: "unknown" });
  });

  it("classifies a spawn killed by signal as signal", () => {
    const { sink, events } = recordingSink();
    emitKeychainFallback(sink, { signal: "SIGKILL" }, () => 0);
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ boundedExitKind: "signal" });
  });

  it("classifies a spawn failure carrying a string code other than ETIMEDOUT as spawn-error", () => {
    const { sink, events } = recordingSink();
    emitKeychainFallback(sink, { code: "ENOENT" }, () => 0);
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ boundedExitKind: "spawn-error" });
  });
});

describe("createMacosKeychainSecret", () => {
  const options = (executable: string): Parameters<typeof createMacosKeychainSecret>[3] => ({
    sink: nullSecurityLogSink(),
    executable,
    platform: "darwin",
    timeoutMs: 30_000,
  });

  it("stores a new item without asking the keychain to replace one", (context) => {
    requirePosixShellStandIn(context);
    const dir = mkdtempSync(join(tmpdir(), "keiko-keychain-create-"));
    fakeDirs.push(dir);
    const recorder = join(dir, "security");
    writeFileSync(
      recorder,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\n`,
    );
    chmodSync(recorder, 0o700);
    const secret = "SENTINEL-CREATE-KEY";
    expect(createMacosKeychainSecret("svc", "acct", secret, options(recorder))).toBe("created");
    const argv = readFileSync(join(dir, "argv"), "utf8").split("\n");
    expect(argv).toContain("add-generic-password");
    expect(argv).not.toContain("-U");
    expect(argv).not.toContain(secret);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toContain(secret);
  });

  it("reports an item that already exists and leaves it alone", (context) => {
    requirePosixShellStandIn(context);
    // 45 is errSecDuplicateItem, what `security add-generic-password` without `-U` exits with.
    const duplicate = fakeSecurity("cat >/dev/null; exit 45");
    expect(createMacosKeychainSecret("svc", "acct", "secret", options(duplicate))).toBe("exists");
  });

  it("reports any other refusal, and a keychain that never answers, as failed", (context) => {
    requirePosixShellStandIn(context);
    expect(createMacosKeychainSecret("svc", "acct", "secret", options(DENIES))).toBe("failed");
    expect(
      createMacosKeychainSecret("svc", "acct", "secret", { ...options(HANGS), timeoutMs: 250 }),
    ).toBe("failed");
  }, 15_000);

  it("fails off darwin without spawning anything", () => {
    expect(
      createMacosKeychainSecret("svc", "acct", "secret", { ...options(STORES), platform: "linux" }),
    ).toBe("failed");
  });

  it("records a refusal as the body-free fallback line, and an existing item as nothing", (context) => {
    requirePosixShellStandIn(context);
    const events: SecurityLogEvent[] = [];
    const sink: SecurityLogSink = {
      write: (event): void => {
        events.push(event);
      },
    };
    const duplicate = fakeSecurity("cat >/dev/null; exit 45");
    createMacosKeychainSecret("svc", "acct", "secret", { ...options(duplicate), sink });
    expect(events).toEqual([]);
    createMacosKeychainSecret("svc", "acct", "SENTINEL-SECRET", { ...options(DENIES), sink });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ op: "security.keychain.fallback" });
    const logged = JSON.stringify(events);
    expect(logged).not.toContain("SENTINEL-SECRET");
    expect(logged).not.toContain("svc");
  });
});
