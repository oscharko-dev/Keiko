import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import {
  resetProtectionNoticeForTests,
  useProtectionNotice,
} from "@/app/components/desktop/widgets/coding-workbench/protectionNoticeState";
import { bffFetchJson } from "./http";
import { closeProtectionNotice } from "./protection-notice-api";

vi.mock("./http", () => ({ bffFetchJson: vi.fn() }));

it("allows an in-flight close to finish when the page unloads", async () => {
  await closeProtectionNotice();
  expect(bffFetchJson).toHaveBeenCalledWith(
    "/api/coding-workbench/protection-notice",
    expect.objectContaining({
      method: "PUT",
      keepalive: true,
      body: JSON.stringify({ closed: true }),
    }),
  );
});

it("dispatches the close before a reload can interrupt a second read", async () => {
  resetProtectionNoticeForTests();
  vi.mocked(bffFetchJson).mockReset().mockResolvedValueOnce({ start: "one", closed: false });
  const { result, unmount } = renderHook(() => useProtectionNotice("run"));
  await waitFor(() => expect(result.current.open).toBe(true));
  act(() => result.current.close());
  unmount();
  expect(bffFetchJson).toHaveBeenNthCalledWith(
    2,
    "/api/coding-workbench/protection-notice",
    expect.objectContaining({ method: "PUT", keepalive: true }),
  );
});
