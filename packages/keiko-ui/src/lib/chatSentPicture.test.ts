import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CORRELATION_HEADER } from "./bff-correlation";
import { chatPictureAddress, chatPictureHeld } from "./chatSentPicture";
import { reportClientDiagnostic } from "./client-diagnostics";

vi.mock("./client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportClientDiagnostic: vi.fn(),
}));

const address = chatPictureAddress("question/1", "image-1");
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  vi.unstubAllGlobals();
  request.mockReset();
  vi.mocked(reportClientDiagnostic).mockReset();
});

describe("chatPictureHeld", () => {
  it.each([
    [200, true, 1],
    [404, false, 0],
  ])("takes the answer %d as held: %s, with %d reports", async (status, held, reports) => {
    request.mockResolvedValue(new Response("x", { status }));
    await expect(chatPictureHeld(address)).resolves.toBe(held);
    expect(request).toHaveBeenCalledWith(
      "/api/desktop/chat/images?message=question%2F1&image=image-1",
      {
        cache: "no-store",
        headers: { "X-Keiko-Correlation-Id": expect.stringMatching(/^[\w-]{8,128}$/u) as string },
      },
    );
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(reports);
    for (const call of vi.mocked(reportClientDiagnostic).mock.calls)
      expect(call).toEqual([
        "Keiko could not show a picture that the server still holds.",
        {
          correlationId: new Headers(request.mock.calls[0]?.[1]?.headers).get(CORRELATION_HEADER),
          errorKind: "unavailable",
        },
      ]);
  });

  it.each([
    [
      "a refusing server",
      (): Promise<Response> => Promise.resolve(new Response("x", { status: 503 })),
    ],
    ["no connection", (): Promise<Response> => Promise.reject(new TypeError("offline"))],
  ])("reports %s once, without the message or the picture", async (_label, answer) => {
    request.mockImplementation(answer);
    await expect(chatPictureHeld(address)).rejects.toThrow();
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "Keiko could not read a picture sent with a question.",
      expect.objectContaining({
        correlationId: new Headers(request.mock.calls[0]?.[1]?.headers).get(CORRELATION_HEADER),
        errorKind: "unavailable",
      }),
    );
    const told = JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls);
    expect(told).not.toMatch(/question(?:\/|%2F)1/u);
    expect(told).not.toContain("image-1");
  });
});
