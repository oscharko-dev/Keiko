import { describe, expect, it, vi } from "vitest";
import { withDraftDispatchCheck } from "./draftDeliveryDispatch.js";
import { DraftDeliveryFailure } from "./draftDeliveryTypes.js";

// Both gateways translate an adapter rejection into this result before the draft sees it.
async function gateway(send: () => Promise<string>): Promise<string> {
  try {
    return await send();
  } catch {
    return "internal-error";
  }
}

describe("the last check inside a governed delivery", () => {
  it.each(["remote-drift", "approval-invalid", "authority-denied"] as const)(
    "reports %s when local admission stopped the operation",
    async (reason) => {
      const refusal = new DraftDeliveryFailure(reason);
      const verify = vi.fn<() => Promise<void>>().mockRejectedValue(refusal);
      const send = vi.fn<() => Promise<string>>().mockResolvedValue("sent");

      const result = withDraftDispatchCheck(
        () => undefined,
        verify,
        ({ beforeSend }) =>
          gateway(async () => {
            await beforeSend();
            return send();
          }),
      );

      await expect(result).rejects.toBe(refusal);
      expect(verify).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("keeps an expired approval when the outer guard aborts before invoking the adapter", async () => {
    const refusal = new DraftDeliveryFailure("approval-invalid");
    const verify = vi.fn<() => Promise<void>>();
    const noDispatch = vi.fn();
    const result = withDraftDispatchCheck(
      () => {
        throw refusal;
      },
      verify,
      ({ current }) => {
        if (current()) return Promise.resolve("admitted");
        noDispatch();
        return Promise.resolve("aborted");
      },
    );
    await expect(result).rejects.toBe(refusal);
    expect(noDispatch).toHaveBeenCalledOnce();
    expect(verify).not.toHaveBeenCalled();
  });

  it("still blocks a later call without relabelling an operation already entered", async () => {
    const assertCurrent = vi.fn((): void => {
      throw new DraftDeliveryFailure("authority-denied");
    });
    const allowed = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const result = await withDraftDispatchCheck(assertCurrent, allowed, async (gate) => {
      await gate.beforeSend();
      return gate.current() ? "still current" : "uncertain";
    });
    expect(result).toBe("uncertain");
  });

  it("keeps an uncertain result once the remote operation was entered", async () => {
    const verify = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const result = await withDraftDispatchCheck(
      () => undefined,
      verify,
      ({ beforeSend }) =>
        gateway(async () => {
          await beforeSend();
          throw new DraftDeliveryFailure("remote-drift");
        }),
    );
    expect(verify).toHaveBeenCalledOnce();
    expect(result).toBe("internal-error");
  });
});
