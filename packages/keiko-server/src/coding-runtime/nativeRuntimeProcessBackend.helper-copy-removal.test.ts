// Windows keeps an exited helper's file open for a moment, so removing its private copy can be
// refused transiently (EPERM, EBUSY). The removal retries within a fixed bound; only a copy that
// stays is a failure.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { deferred } from "../_support.js";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";
import {
  discardVerifiedHelperCopy,
  onFirstCall,
  prepareVerifiedHelperExecutionCopy,
  removeHelperCopyDirectory,
  verifiedHelperExecutionCopy,
} from "./nativeRuntimeProcessBackend.js";
import type { WindowsHelperCopyCustody } from "./windowsHelperCopyCustody.js";

const windowsHelperCopyCustody = vi.hoisted(() => vi.fn<() => WindowsHelperCopyCustody>());
const prepareWindowsHelperCopyCustody = vi.hoisted(() =>
  vi.fn<() => Promise<WindowsHelperCopyCustody<Promise<void>>>>(),
);
vi.mock("./windowsHelperCopyCustody.js", () => ({
  windowsHelperCopyCustody,
  prepareWindowsHelperCopyCustody,
}));

const SOURCE = { path: "helper-source", identity: "helper-identity" };

function refusal(code: string): Error {
  return Object.assign(new Error("refused"), { code });
}

describe("removeHelperCopyDirectory", () => {
  it.each(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])(
    "retries a transient %s refusal and then succeeds",
    async (code) => {
      const waits: number[] = [];
      let attempts = 0;
      await removeHelperCopyDirectory("copy", {
        remove: () => {
          attempts += 1;
          return attempts === 1 ? Promise.reject(refusal(code)) : Promise.resolve();
        },
        sleep: (milliseconds) => {
          waits.push(milliseconds);
          return Promise.resolve();
        },
      });
      expect(attempts).toBe(2);
      expect(waits).toEqual([50]);
    },
  );

  it("gives up with the original error after a bounded number of attempts", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const error = refusal("EPERM");
    await expect(
      removeHelperCopyDirectory("copy", {
        remove: () => {
          attempts += 1;
          return Promise.reject(error);
        },
        sleep: (milliseconds) => {
          waits.push(milliseconds);
          return Promise.resolve();
        },
      }),
    ).rejects.toBe(error);
    expect(attempts).toBe(6);
    expect(waits).toEqual([50, 100, 200, 400, 800]);
  });

  it("does not retry a refusal that is not transient", async () => {
    let attempts = 0;
    const error = refusal("EIO");
    await expect(
      removeHelperCopyDirectory("copy", {
        remove: () => {
          attempts += 1;
          return Promise.reject(error);
        },
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toBe(error);
    expect(attempts).toBe(1);
  });
});

// A helper reports its end through its exit, its error or both. Two removals of the same copy
// would race on one folder, and a copy that stays would be recorded twice.
describe("onFirstCall", () => {
  it("runs the action once, however often the end is reported", () => {
    let runs = 0;
    const discard = onFirstCall(() => {
      runs += 1;
    });
    discard();
    discard();
    discard();
    expect(runs).toBe(1);
  });
});

describe("discardVerifiedHelperCopy", () => {
  const FAILURE = { operation: "coding.runtime.native-helper.cleanup", source: "test" } as const;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function recorded(): ServerDiagnosticRecord[] {
    const records: ServerDiagnosticRecord[] = [];
    vi.spyOn(defaultServerDiagnosticSink, "record").mockImplementation((record) => {
      records.push(record);
    });
    return records;
  }

  it("records a copy that stays under the run that owns the helper, without its path", async () => {
    const records = recorded();
    const error = Object.assign(
      new Error("EPERM: operation not permitted, rmdir 'C:\\Users\\Jo\\private-folder'"),
      { code: "EPERM" },
    );
    await discardVerifiedHelperCopy(
      {
        path: "C:\\Users\\Jo\\private-folder\\helper.exe",
        source: SOURCE,
        cleanup: () => Promise.reject(error),
      },
      { ...FAILURE, correlationId: "run-native-helper-01" },
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: "run-native-helper-01",
      operation: FAILURE.operation,
      code: "EPERM",
    });
    // The error's text names the folder; the record keeps the closed code and no part of the path.
    const line = JSON.stringify(records[0]);
    for (const part of ["private-folder", "Users", "rmdir"]) expect(line).not.toContain(part);
  });

  it("records nothing for a copy that was removed, and never rejects", async () => {
    const records = recorded();
    await expect(
      discardVerifiedHelperCopy(
        { path: "copy", source: SOURCE, cleanup: () => Promise.resolve() },
        FAILURE,
      ),
    ).resolves.toBeUndefined();
    expect(records).toEqual([]);
  });
});

describe("the shared verified Windows execution copy", () => {
  afterEach(() => {
    vi.mocked(windowsHelperCopyCustody).mockReset();
    vi.mocked(prepareWindowsHelperCopyCustody).mockReset();
  });

  function copyFixture(): {
    directory: string;
    parent: string;
    source: string;
    hash: string;
  } {
    const directory = mkdtempSync(join(tmpdir(), "keiko-copy-test-"));
    const parent = join(directory, "approved-parent");
    const source = join(directory, "supervisor.exe");
    mkdirSync(parent);
    writeFileSync(source, "verified fixture bytes");
    const hash = createHash("sha256").update(readFileSync(source)).digest("hex");
    return { directory, parent, source, hash };
  }

  function copyWindows(
    fixture: Pick<ReturnType<typeof copyFixture>, "source" | "hash">,
  ): ReturnType<typeof verifiedHelperExecutionCopy> {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      return verifiedHelperExecutionCopy(fixture.source, fixture.hash, {
        correlationId: "copy-fixture",
      });
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  }

  async function prepareCopyWindows(
    fixture: Pick<ReturnType<typeof copyFixture>, "source" | "hash">,
    signal: AbortSignal,
    maxSourceBytes: number,
  ): ReturnType<typeof prepareVerifiedHelperExecutionCopy> {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      return await prepareVerifiedHelperExecutionCopy(fixture.source, fixture.hash, {
        correlationId: "copy-fixture",
        signal,
        maxSourceBytes,
      });
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  }

  function custodyFixture(
    root: string,
    refuse?: "protect" | "attest",
  ): ReturnType<typeof windowsHelperCopyCustody> {
    return {
      root,
      protect: vi.fn(({ path }: Parameters<WindowsHelperCopyCustody["protect"]>[0]): void => {
        expect(dirname(path)).toBe(root);
        expect(readdirSync(path)).toEqual([]);
        if (refuse === "protect") throw new Error("fixture directory protection refused");
      }),
      attest: vi.fn((...args: Parameters<WindowsHelperCopyCustody["attest"]>): void => {
        const [directory, path, opened] = args;
        expect(dirname(path)).toBe(directory.path);
        expect(readFileSync(path, "utf8")).toBe("verified fixture bytes");
        expect(lstatSync(path, { bigint: true }).ino).toBe(opened.ino);
        if (refuse === "attest") throw new Error("fixture executable attestation refused");
      }),
    };
  }

  it("uses the attested parent and never returns a Windows copy before protection and attestation", async () => {
    const fixture = copyFixture();
    const custody = custodyFixture(fixture.parent);
    vi.mocked(windowsHelperCopyCustody).mockReturnValueOnce(custody);
    try {
      const copy = copyWindows(fixture);
      try {
        expect(dirname(dirname(copy.path))).toBe(fixture.parent);
        expect(windowsHelperCopyCustody).toHaveBeenCalledExactlyOnceWith("copy-fixture");
        expect(custody.protect).toHaveBeenCalledTimes(1);
        expect(custody.attest).toHaveBeenCalledTimes(1);
      } finally {
        await copy.cleanup();
      }
      expect(existsSync(dirname(copy.path))).toBe(false);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("removes a Windows copy cancelled while the written image awaits attestation", async () => {
    const fixture = copyFixture();
    const controller = new AbortController();
    const entered = deferred<undefined>();
    const finish = deferred<undefined>();
    const custody = custodyFixture(fixture.parent);
    prepareWindowsHelperCopyCustody.mockResolvedValueOnce({
      root: custody.root,
      protect(directory): Promise<void> {
        custody.protect(directory);
        return Promise.resolve();
      },
      attest: (...args): Promise<void> => {
        custody.attest(...args);
        entered.resolve(undefined);
        return finish.promise;
      },
    });
    const pending = prepareCopyWindows(fixture, controller.signal, 1024);
    try {
      await Promise.race([entered.promise, pending]);
      expect(readdirSync(fixture.parent)).toHaveLength(1);
      controller.abort(new Error("fixture cancellation"));
      finish.resolve(undefined);
      await expect(pending).rejects.toThrow("fixture cancellation");
      expect(readdirSync(fixture.parent)).toEqual([]);
    } finally {
      finish.resolve(undefined);
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("refuses an oversized opened source before applying Windows custody", async () => {
    const fixture = copyFixture();
    try {
      await expect(prepareCopyWindows(fixture, new AbortController().signal, 1)).rejects.toThrow();
      expect(prepareWindowsHelperCopyCustody).not.toHaveBeenCalled();
      expect(readdirSync(fixture.parent)).toEqual([]);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it.each(["protect", "attest"] as const)(
    "removes the staging directory after a %s refusal",
    async (phase) => {
      const fixture = copyFixture();
      const custody = custodyFixture(fixture.parent, phase);
      vi.mocked(windowsHelperCopyCustody).mockReturnValueOnce(custody);
      let admitted: ReturnType<typeof copyWindows> | undefined;
      try {
        expect(() => {
          admitted = copyWindows(fixture);
        }).toThrow();
        expect(readdirSync(fixture.parent)).toEqual([]);
        expect(custody.attest).toHaveBeenCalledTimes(phase === "protect" ? 0 : 1);
      } finally {
        await admitted?.cleanup();
        rmSync(fixture.directory, { recursive: true, force: true });
      }
    },
  );

  it("refuses to remove an unrelated directory substituted at the copy path", async () => {
    const fixture = copyFixture();
    vi.mocked(windowsHelperCopyCustody).mockReturnValueOnce(custodyFixture(fixture.parent));
    try {
      const copy = copyWindows(fixture);
      const directory = dirname(copy.path);
      renameSync(directory, join(fixture.parent, "original-directory"));
      mkdirSync(directory);
      const marker = join(directory, "unrelated-fixture");
      writeFileSync(marker, "keep");
      await expect(copy.cleanup()).rejects.toMatchObject({
        code: "native-helper-copy-directory-replaced",
      });
      expect(readFileSync(marker, "utf8")).toBe("keep");
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("preserves a partial preparation failure and the substitute", async () => {
    const fixture = copyFixture();
    const custody = custodyFixture(fixture.parent);
    const error = new Error("fixture preparation refused");
    let marker: string | undefined;
    vi.mocked(custody.protect).mockImplementationOnce(({ path }): never => {
      renameSync(path, join(fixture.parent, "original-directory"));
      mkdirSync(path);
      marker = join(path, "unrelated-fixture");
      writeFileSync(marker, "keep");
      throw error;
    });
    const diagnostic = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation(() => undefined);
    vi.mocked(windowsHelperCopyCustody).mockReturnValueOnce(custody);
    try {
      expect(() => copyWindows(fixture)).toThrow(error);
      if (marker === undefined) throw new Error("expected the substitute fixture");
      expect(readFileSync(marker, "utf8")).toBe("keep");
      await vi.waitFor(() => {
        expect(diagnostic).toHaveBeenCalledWith(
          expect.objectContaining({
            correlationId: "copy-fixture",
            code: "native-helper-copy-directory-replaced",
          }),
        );
      });
    } finally {
      diagnostic.mockRestore();
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });
});
