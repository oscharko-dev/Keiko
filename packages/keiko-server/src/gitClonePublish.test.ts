import { describe, expect, it, vi } from "vitest";
import {
  PUBLISH_MAX_ATTEMPTS,
  publishStagedClone,
  withoutTrailingSeparators,
  type PublishPorts,
} from "./gitClonePublish.js";

function refusal(code: string): Error {
  return Object.assign(new Error("refused"), { code });
}

function ports(overrides: Partial<PublishPorts>): PublishPorts & { slept: number[] } {
  const slept: number[] = [];
  return {
    rename: () => Promise.resolve(),
    lstat: () => Promise.reject(refusal("ENOENT")),
    sleep: (ms): Promise<void> => {
      slept.push(ms);
      return Promise.resolve();
    },
    ...overrides,
    slept,
  };
}

describe("publishStagedClone", () => {
  it("publishes on the first attempt without waiting", async () => {
    const p = ports({});
    await expect(publishStagedClone("s", "d", p)).resolves.toEqual({
      kind: "published",
      attempts: 1,
    });
    expect(p.slept).toEqual([]);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])(
    "retries %s with a growing delay and publishes",
    async (code) => {
      const rename = vi
        .fn<PublishPorts["rename"]>()
        .mockRejectedValueOnce(refusal(code))
        .mockRejectedValueOnce(refusal(code))
        .mockResolvedValue(undefined);
      const p = ports({ rename });
      await expect(publishStagedClone("s", "d", p)).resolves.toEqual({
        kind: "published",
        attempts: 3,
      });
      expect(p.slept).toHaveLength(2);
      expect(p.slept[1]).toBeGreaterThan(p.slept[0] ?? 0);
    },
  );

  it("fails after the bounded attempts when the lock never clears, with nothing at the destination", async () => {
    const rename = vi.fn<PublishPorts["rename"]>().mockRejectedValue(refusal("EPERM"));
    const p = ports({ rename });
    const result = await publishStagedClone("s", "d", p);
    expect(result).toMatchObject({
      kind: "failed",
      reason: "busy",
      attempts: PUBLISH_MAX_ATTEMPTS,
    });
    expect(rename).toHaveBeenCalledTimes(PUBLISH_MAX_ATTEMPTS);
    expect(p.slept).toHaveLength(PUBLISH_MAX_ATTEMPTS - 1);
  });

  it("does not retry a failure that is not a lock", async () => {
    const rename = vi.fn<PublishPorts["rename"]>().mockRejectedValue(refusal("ENOSPC"));
    await expect(publishStagedClone("s", "d", ports({ rename }))).resolves.toMatchObject({
      kind: "failed",
      reason: "other",
      attempts: 1,
    });
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("reports a taken destination only when lstat finds something, at once", async () => {
    const rename = vi.fn<PublishPorts["rename"]>().mockRejectedValue(refusal("EPERM"));
    const p = ports({ rename, lstat: () => Promise.resolve({}) });
    await expect(publishStagedClone("s", "d", p)).resolves.toEqual({
      kind: "destination-taken",
      attempts: 1,
    });
    expect(p.slept).toEqual([]);
  });
});

describe("what a failed move proves about the destination", () => {
  it.each(["ENOENT", "ENOTDIR", "ENAMETOOLONG"])(
    "reads %s from lstat as nothing there and keeps the clone",
    async (code) => {
      const rename = vi.fn<PublishPorts["rename"]>().mockRejectedValue(refusal("EXDEV"));
      const p = ports({ rename, lstat: () => Promise.reject(refusal(code)) });
      await expect(publishStagedClone("s", "d", p)).resolves.toMatchObject({
        kind: "failed",
        reason: "other",
        attempts: 1,
      });
    },
  );

  it("stops with the clone kept when lstat cannot read the destination", async () => {
    // No proof of a free destination, and no reason to lose the finished clone: the publication
    // ends as failed (the caller keeps the staged clone) and carries the refusal to be recorded.
    const rename = vi.fn<PublishPorts["rename"]>().mockRejectedValue(refusal("EPERM"));
    const unreadable = refusal("EIO");
    const p = ports({ rename, lstat: () => Promise.reject(unreadable) });
    await expect(publishStagedClone("s", "d", p)).resolves.toEqual({
      kind: "failed",
      reason: "other",
      attempts: 1,
      error: unreadable,
    });
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("carries the refused move itself, unchanged, to the caller", async () => {
    const refused = refusal("EXDEV");
    const p = ports({ rename: () => Promise.reject(refused) });
    await expect(publishStagedClone("s", "d", p)).resolves.toEqual({
      kind: "failed",
      reason: "other",
      attempts: 1,
      error: refused,
    });
  });
});

describe("withoutTrailingSeparators", () => {
  it("strips trailing separators but keeps a filesystem root", () => {
    expect(withoutTrailingSeparators("/a/b/")).toBe("/a/b");
    expect(withoutTrailingSeparators("/a/b//")).toBe("/a/b");
    expect(withoutTrailingSeparators("/a/b")).toBe("/a/b");
    expect(withoutTrailingSeparators("/")).toBe("/");
  });
});
