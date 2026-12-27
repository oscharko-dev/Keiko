import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "./client-diagnostics";
import { getCodingAppSessionSentPicture } from "./coding-app-session-channel-api";
import {
  readCodingWorkbenchSentPicture,
  reportSentPictureNotDrawn,
} from "./codingWorkbenchSentPicture";

vi.mock("./coding-app-session-channel-api", () => ({ getCodingAppSessionSentPicture: vi.fn() }));
vi.mock("./client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportClientDiagnostic: vi.fn(),
}));

const read = vi.mocked(getCodingAppSessionSentPicture);

function answer(messageId: string, index: number): void {
  read.mockResolvedValueOnce({
    schemaVersion: "1",
    picture: {
      schemaVersion: "1",
      runId: "run-pictures",
      messageId,
      index,
      mime: "image/png",
      base64: "iVBORw0KGgo=",
    },
  });
}

describe("readCodingWorkbenchSentPicture", () => {
  beforeEach(() => {
    read.mockReset();
    vi.mocked(reportClientDiagnostic).mockReset();
  });

  it("reads a picture once, however often it is shown", async () => {
    answer("once", 0);
    const ref = { runId: "run-pictures", messageId: "once", index: 0 };
    const shown = await Promise.all([
      readCodingWorkbenchSentPicture(ref),
      readCodingWorkbenchSentPicture(ref),
    ]);
    expect(shown).toEqual(Array(2).fill("data:image/png;base64,iVBORw0KGgo="));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("asks again after an answer without a picture", async () => {
    const ref = { runId: "run-pictures", messageId: "late", index: 1 };
    read.mockResolvedValueOnce({ schemaVersion: "1", picture: null });
    await expect(readCodingWorkbenchSentPicture(ref)).resolves.toBeUndefined();
    answer("late", 1);
    await expect(readCodingWorkbenchSentPicture(ref)).resolves.toContain("data:image/png");
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
  });

  it("reports a failed read by its run, without the message or a name, and asks again", async () => {
    read.mockRejectedValueOnce(new Error("offline"));
    const ref = { runId: "run-pictures", messageId: "secret-message", index: 0 };
    await expect(readCodingWorkbenchSentPicture(ref)).rejects.toThrow("offline");
    answer("secret-message", 0);
    await expect(readCodingWorkbenchSentPicture(ref)).resolves.toContain("data:image/png");
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "Keiko Coding Workbench could not read a sent picture.",
      expect.objectContaining({ correlationId: "run-pictures", errorKind: "unavailable" }),
    );
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain("secret");
  });

  it("reports a picture it read and could not draw by its run", () => {
    reportSentPictureNotDrawn("run-pictures");
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "Keiko Coding Workbench could not show a sent picture it read.",
      { correlationId: "run-pictures", errorKind: "unavailable" },
    );
  });

  it("keeps a newer read when an older one of the same picture fails late", async () => {
    let fail: (error: Error) => void = () => undefined;
    read.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const ref = { runId: "run-pictures", messageId: "twice", index: 0 };
    const first = readCodingWorkbenchSentPicture(ref);
    for (let index = 0; index < 24; index += 1) {
      answer("between", index);
      await readCodingWorkbenchSentPicture({ ...ref, messageId: "between", index });
    }
    answer("twice", 0);
    await readCodingWorkbenchSentPicture(ref);
    fail(new Error("offline"));
    await expect(first).rejects.toThrow("offline");
    const reads = read.mock.calls.length;
    await expect(readCodingWorkbenchSentPicture(ref)).resolves.toContain("data:image/png");
    expect(read).toHaveBeenCalledTimes(reads);
  });

  it("holds a bounded number of pictures", async () => {
    for (let index = 0; index < 25; index += 1) {
      answer("many", index);
      await readCodingWorkbenchSentPicture({ runId: "run-pictures", messageId: "many", index });
    }
    answer("many", 0);
    await readCodingWorkbenchSentPicture({ runId: "run-pictures", messageId: "many", index: 0 });
    expect(read).toHaveBeenCalledTimes(26);
  });
});
