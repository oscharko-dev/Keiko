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

describe("withoutTrailingSeparators", () => {
  it("strips trailing separators but keeps a filesystem root", () => {
    expect(withoutTrailingSeparators("/a/b/")).toBe("/a/b");
    expect(withoutTrailingSeparators("/a/b//")).toBe("/a/b");
    expect(withoutTrailingSeparators("/a/b")).toBe("/a/b");
    expect(withoutTrailingSeparators("/")).toBe("/");
  });
});
