import { rm } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SOCKET_PATH_LIMIT,
  socketPath,
  socketRoot,
} from "../../native/runtime-supervisor/macos/system-extension/socket-root.mjs";

describe.skipIf(process.platform === "win32")("the sockets of the monitor qualification", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fit a unix socket path however long TMPDIR is", async () => {
    vi.stubEnv("TMPDIR", `/tmp/${"a-long-result-folder/".repeat(8)}`);
    const root = await socketRoot();
    try {
      const path = socketPath(root, "starting");
      expect(Buffer.byteLength(path)).toBeLessThanOrEqual(SOCKET_PATH_LIMIT);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("are refused with their length when they would not fit", () => {
    expect(() => socketPath(`/tmp/${"x".repeat(96)}`, "starting")).toThrow(
      "the socket path has 110 bytes, a unix socket takes 103",
    );
  });
});
