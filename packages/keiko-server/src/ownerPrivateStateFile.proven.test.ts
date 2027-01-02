import { chmodSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { inspectWindowsOwnerPrivateFiles } from "@oscharko-dev/keiko-security/windows-owner-private";
import { serverDiagnosticFromError } from "./diagnostics-log.js";
import { PROVEN_FILE_KEPT_MS, ownerPrivateReaderFor } from "./ownerPrivateStateFile.js";
import { processServerLogSink } from "./process-log-sink.js";
import * as observability from "./observability/index.js";

// The Windows check with a POSIX temp file: only the drive-path rule is replaced.
vi.mock("./windowsHostPath.js", async (original) => ({
  ...(await original<typeof import("./windowsHostPath.js")>()),
  isWindowsLocalDriveFilePath: (): boolean => true,
}));

const USER = "S-1-5-21-1-2-3-1001";
// Self-relative descriptors, owner and every entry written out: `O:<user>D:P(A;;FA;;;<user>)`, and
// the same with full access for the Users group (S-1-5-32-545).
const PRIVATE =
  "AQAEgBQAAAAAAAAAAAAAADAAAAABBQAAAAAABRUAAAABAAAAAgAAAAMAAADpAwAAAgAsAAEAAAAAACQA/wEfAAEFAAAAAAAFFQAAAAEAAAACAAAAAwAAAOkDAAA=";
const FOREIGN =
  "AQAEgBQAAAAAAAAAAAAAADAAAAABBQAAAAAABRUAAAABAAAAAgAAAAMAAADpAwAAAgBEAAIAAAAAACQA/wEfAAEFAAAAAAAFFQAAAAEAAAACAAAAAwAAAOkDAAAAABgA/wEfAAECAAAAAAAFIAAAACECAAA=";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function file(body = "one"): string {
  const directory = mkdtempSync(join(tmpdir(), "keiko-owner-proven-"));
  roots.push(directory);
  const path = join(directory, "registry.json");
  writeFileSync(path, body, { mode: 0o600 });
  return path;
}

/** Answers from `acl.sddl` for the file as it is when asked; counts every start. */
function inspector(acl: {
  sddl: string;
  fail?: boolean;
}): ReturnType<typeof vi.fn<typeof inspectWindowsOwnerPrivateFiles>> {
  return vi.fn<typeof inspectWindowsOwnerPrivateFiles>((paths) => {
    if (acl.fail === true) throw new Error("powershell blocked");
    return {
      principal: { userSid: USER, tokenOwnerSid: USER },
      files: paths.map((path) => {
        const stat = statSync(path, { bigint: true });
        return {
          kind: "facts",
          attributes: 0x20,
          volumeSerial: stat.dev,
          fileIndex: stat.ino,
          links: 1,
          descriptor: new Uint8Array(Buffer.from(acl.sddl, "base64")),
        };
      }),
    };
  });
}

function read(path: string, inspect: typeof inspectWindowsOwnerPrivateFiles): string | undefined {
  return ownerPrivateReaderFor([path], { platform: "win32", inspect }).read(path, 64)?.toString();
}

// A change time differs only once the file system's clock has moved on.
function changeAcl(path: string): void {
  const before = statSync(path, { bigint: true }).ctimeNs;
  for (let tries = 0; tries < 100_000; tries += 1) {
    chmodSync(path, tries % 2 === 0 ? 0o640 : 0o600);
    if (statSync(path, { bigint: true }).ctimeNs !== before) return;
  }
  throw new Error("the change time never moved");
}

// The refusal the person sees stays one word; the log says which rule refused.
describe("why a file is refused", () => {
  it.each([
    [FOREIGN, "ForeignWriteRefusal"],
    ["", "MalformedDescriptorRefusal"],
  ])("puts the rule on the emitted line, without file or account (%#)", (sddl, rule) => {
    const path = file();
    let refused: unknown;
    try {
      read(path, inspector({ sddl }));
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ reason: "not-owner-private" });
    const line = serverDiagnosticFromError({
      correlationId: "owner-rule",
      operation: "gateway.activation.restore",
      source: "model-activation-memory",
      error: refused,
      redact: () => "refused",
    });
    expect(line.causeChain).toEqual([rule]);
    expect(JSON.stringify(line)).not.toContain(path);
    expect(JSON.stringify(line)).not.toContain(USER);
  });
});

describe("keeping a positive owner check", () => {
  it("inspects an unchanged file once, however often it is read", () => {
    const path = file();
    const inspect = inspector({ sddl: PRIVATE });
    for (let count = 0; count < 20; count += 1) expect(read(path, inspect)).toBe("one");
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it("refuses a file that was given foreign rights after it was proven", () => {
    const path = file();
    const acl = { sddl: PRIVATE };
    const inspect = inspector(acl);
    expect(read(path, inspect)).toBe("one");
    acl.sddl = FOREIGN;
    changeAcl(path);
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  it("inspects another file at the same path again", () => {
    const path = file();
    const acl = { sddl: PRIVATE };
    const inspect = inspector(acl);
    expect(read(path, inspect)).toBe("one");
    writeFileSync(`${path}.next`, "two", { mode: 0o600 });
    renameSync(`${path}.next`, path);
    acl.sddl = FOREIGN;
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
  });

  it("asks again after a minute, though nothing about the file changed", () => {
    const path = file();
    const acl = { sddl: PRIVATE };
    const inspect = inspector(acl);
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    expect(read(path, inspect)).toBe("one");
    acl.sddl = FOREIGN;
    clock.mockReturnValue(1_000 + PROVEN_FILE_KEPT_MS - 1);
    expect(read(path, inspect)).toBe("one");
    clock.mockReturnValue(1_000 + PROVEN_FILE_KEPT_MS);
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
  });

  // A machine with script rules answers by path and judges the folders above (ADR-0182 D8). A folder
  // cannot change which bytes are read without giving the path another file.
  it("keeps an answer under script rules for the same file version, for a minute", () => {
    const path = file();
    const inner = inspector({ sddl: PRIVATE });
    let folder: "private" | "open" = "private";
    const inspect = vi.fn<typeof inspectWindowsOwnerPrivateFiles>((paths, options) => ({
      ...inner(paths, options),
      ...(folder === "open" ? { files: paths.map(() => ({ kind: "unavailable" as const })) } : {}),
    }));
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    for (let count = 0; count < 20; count += 1) expect(read(path, inspect)).toBe("one");
    expect(inspect).toHaveBeenCalledTimes(1);
    folder = "open";
    expect(read(path, inspect)).toBe("one");
    // Another file at the path is inspected at once, within the minute, folders included.
    writeFileSync(`${path}.next`, "two", { mode: 0o600 });
    renameSync(`${path}.next`, path);
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
    clock.mockReturnValue(1_000 + PROVEN_FILE_KEPT_MS);
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  it("answers a batch from what it kept and inspects the rest", () => {
    const first = file("a");
    const second = file("b");
    const inspect = inspector({ sddl: PRIVATE });
    expect(read(first, inspect)).toBe("a");
    const reader = ownerPrivateReaderFor([first, second], { platform: "win32", inspect });
    expect(reader.read(first, 8)?.toString()).toBe("a");
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(reader.read(second, 8)?.toString()).toBe("b");
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("keeps no answer for a file that changed while it was inspected", () => {
    const path = file();
    const inner = inspector({ sddl: PRIVATE });
    const inspect = vi.fn<typeof inspectWindowsOwnerPrivateFiles>((paths, options) => {
      const answer = inner(paths, options);
      changeAcl(path);
      return answer;
    });
    read(path, inspect);
    read(path, inspect);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("asks again after a check that gave no answer", () => {
    const path = file();
    const acl = { sddl: PRIVATE, fail: true };
    const inspect = inspector(acl);
    expect(() => read(path, inspect)).toThrow("owner-private-file-not-owner-private");
    acl.fail = false;
    expect(read(path, inspect)).toBe("one");
  });

  it("records one line for each inspection that ran", () => {
    const events: Parameters<ReturnType<typeof processServerLogSink>["write"]>[0][] = [];
    vi.spyOn(observability, "getServerLogger").mockReturnValue({
      log: (_level: unknown, event: (typeof events)[number]) => void events.push(event),
      isLevelEnabled: () => true,
    } as unknown as ReturnType<typeof observability.getServerLogger>);
    const path = file();
    const inspect = inspector({ sddl: PRIVATE });
    read(path, inspect);
    read(path, inspect);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "security.windows-owner-private.inspected",
      extra: { fileCount: 1 },
    });
    expect(JSON.stringify(events)).not.toContain(path);
  });
});
