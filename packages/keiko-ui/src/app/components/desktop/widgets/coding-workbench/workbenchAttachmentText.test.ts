import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";

const readTextMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, readAttachmentText: readTextMock };
});

import { workbenchTextOf } from "./workbenchAttachmentText";

// Owner decision 2026-11-29: a Workbench file that is no image or PDF the model reads goes as its
// text; these pin the cases the composer tests do not reach.

beforeEach(() => {
  readTextMock.mockReset();
});

describe("workbenchTextOf", () => {
  it("refuses a file above the attachment bound before reading any of it", async () => {
    const file = new File(["x"], "huge.log", { type: "text/plain" });
    Object.defineProperty(file, "size", { value: MAX_ATTACHMENT_BYTES + 1 });
    expect(await workbenchTextOf(file)).toBe("too-large");
    expect(readTextMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a NUL byte under a text type", "a\u0000b", "unsupported"],
    ["only white space", " \n\t", "empty"],
    ["nothing at all", "", "empty"],
  ])("refuses %s read in the browser", async (_label, content, reason) => {
    expect(await workbenchTextOf(new File([content], "a.txt", { type: "text/plain" }))).toBe(
      reason,
    );
  });

  it("keeps the name of a file the reader found to be plain text", async () => {
    readTextMock.mockResolvedValue({ outcome: "extracted", format: "text", text: "const a = 1;" });
    expect(await workbenchTextOf(new File(["const a = 1;"], "main.ts"))).toEqual({
      text: "const a = 1;",
      plain: true,
      truncated: false,
    });
    expect(readTextMock.mock.calls[0]?.[0]).toMatchObject({ mimeType: "application/octet-stream" });
  });

  it.each([
    ["unsupported-format", "unsupported"],
    ["oversized", "too-large"],
    ["timed-out", "unreadable"],
  ])("names a reader's %s answer as %s", async (outcome, reason) => {
    readTextMock.mockResolvedValue({ outcome });
    expect(await workbenchTextOf(new File(["x"], "a.docx"))).toBe(reason);
  });
});
