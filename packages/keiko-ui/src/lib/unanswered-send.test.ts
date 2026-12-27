import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api-shared-primitives";
import { sendOnce, UnansweredSendError } from "./unanswered-send";

describe("sendOnce", () => {
  it("passes the answer on", async () => {
    await expect(sendOnce(() => Promise.resolve("sent"))).resolves.toBe("sent");
  });

  it.each([400, 401, 409, 499])("keeps a refusal with status %i as it is", async (status) => {
    const refusal = new ApiError("REFUSED", "refused", status);
    await expect(sendOnce(() => Promise.reject(refusal))).rejects.toBe(refusal);
  });

  it.each([
    new ApiError("INTERNAL", "broken", 500),
    new ApiError("GATEWAY", "gone", 504),
    new TypeError("Failed to fetch"),
    undefined,
  ])("calls %s unanswered, keeps its cause and never sends again", async (cause) => {
    const send = vi.fn(() => Promise.reject(cause));
    const failure = await sendOnce(send).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UnansweredSendError);
    expect(failure).toHaveProperty("cause", cause);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
