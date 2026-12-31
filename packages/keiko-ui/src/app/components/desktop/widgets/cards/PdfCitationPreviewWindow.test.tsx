import { readStylesheet } from "../../../../../../read-stylesheet.mjs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  fetchPdfCitationPreviewDocument,
  openPdfCitationPreviewSession,
} from "@/lib/api";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  clearPdfCitationPreviewWindowRegistryForTests,
  getPdfCitationPreviewSession,
  openPdfCitationPreviewWindow,
  replacePdfCitationPreviewWindowSession,
} from "./pdf-citation-preview-session";
import { PdfCitationPreviewWindow } from "./PdfCitationPreviewWindow";

const renderTask = {
  promise: Promise.resolve(),
  cancel: vi.fn(),
};

function viewportAt(scale: number): {
  width: number;
  height: number;
  convertToViewportPoint: (x: number, y: number) => number[];
} {
  return {
    width: 612 * scale,
    height: 792 * scale,
    convertToViewportPoint: (x: number, y: number): number[] => [x * scale, (792 - y) * scale],
  };
}

/** One text line of the page's text layer at the given baseline. */
function textLine(str: string, baseline: number): Record<string, unknown> {
  return { str, transform: [10, 0, 0, 10, 72, baseline], width: 400, height: 10 };
}

const CITED_PASSAGE =
  "Die Bestandsaufnahme hat gezeigt, dass im Altsystem erhebliche Altlasten liegen.";

const page = {
  getViewport: vi.fn(({ scale }: { scale: number }) => viewportAt(scale)),
  getTextContent: vi.fn(async () => ({
    items: [
      textLine("Kapitel 1", 740),
      textLine("Die Bestandsaufnahme hat gezeigt, dass im", 700),
      textLine("Altsystem erhebliche Altlasten liegen.", 686),
    ],
  })),
  render: vi.fn(() => renderTask),
};

const pdfDocument = {
  numPages: 3,
  getPage: vi.fn(async () => page),
  destroy: vi.fn(async () => {}),
};

const loadingTask = {
  promise: Promise.resolve(pdfDocument),
  destroy: vi.fn(async () => {}),
};

vi.mock("@/lib/api", () => ({
  ApiError: class ApiError extends Error {
    constructor(
      public readonly code: string,
      message: string,
      public readonly status: number,
    ) {
      super(message);
      this.name = "ApiError";
    }
  },
  closePdfCitationPreviewSession: vi.fn().mockResolvedValue({ ok: true }),
  fetchPdfCitationPreviewDocument: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
  openPdfCitationPreviewSession: vi.fn(),
  pdfCitationPreviewDocumentUrl: vi.fn(
    (sessionHandle: string) =>
      `/api/local-knowledge/citation-preview/sessions/${encodeURIComponent(sessionHandle)}/document`,
  ),
}));

vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: vi.fn(() => loadingTask),
}));

const PREVIEW = {
  outcome: "authorized" as const,
  display: {
    documentLabel: "Policy wording.pdf",
    sourceLabel: "Local capsule",
    pageNumber: 2,
    pageLabel: "Page 2",
    anchorQuality: "approximate" as const,
  },
  session: {
    handle: "preview-session-1",
    expiresAt: "2026-06-28T12:00:00.000Z",
    reused: false,
    byteLength: 4096,
    contentType: "application/pdf" as const,
  },
};

describe("PdfCitationPreviewWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pdfDocument.numPages = 3;
    page.getViewport.mockImplementation(({ scale }: { scale: number }) => viewportAt(scale));
    page.render.mockReturnValue(renderTask);
    pdfDocument.getPage.mockResolvedValue(page);
    vi.mocked(fetchPdfCitationPreviewDocument).mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    vi.mocked(openPdfCitationPreviewSession).mockResolvedValue({
      ...PREVIEW,
      session: {
        ...PREVIEW.session,
        handle: "preview-session-2",
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
    Element.prototype.scrollTo ??= (): void => undefined;
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(() => undefined);
  });

  afterEach(() => {
    clearPdfCitationPreviewWindowRegistryForTests();
    vi.restoreAllMocks();
  });

  it("fails closed when no verified preview session is registered", async () => {
    render(
      <PdfCitationPreviewWindow
        cfg={{ documentLabel: "Policy wording.pdf" }}
        updateCfg={vi.fn()}
        windowId="missing-preview-window"
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /restored without an active verified preview session/i,
    );
    expect(screen.queryByRole("button", { name: /reopen preview/i })).not.toBeInTheDocument();
    expect(fetchPdfCitationPreviewDocument).not.toHaveBeenCalled();
  });

  it("reopens a restored viewer from persisted citation context", async () => {
    vi.mocked(openPdfCitationPreviewSession).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const context = {
      activeStableId: "stable-1",
      citations: [
        {
          citation: { stableId: "stable-1", marker: "[1]", label: "Policy wording.pdf" },
          display: PREVIEW.display,
        },
      ],
      origin: {
        assistantMessageId: "msg-a",
        chatId: "chat-1",
        chatWindowId: "chat-window-1",
        marker: "[1]",
        representation: "inline-marker" as const,
      },
    };
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW, { context });
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    clearPdfCitationPreviewWindowRegistryForTests();

    render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/requires re-verification/i);
    fireEvent.click(screen.getByRole("button", { name: /reopen preview/i }));

    expect(openPdfCitationPreviewSession).toHaveBeenCalledWith({
      chatId: "chat-1",
      assistantMessageId: "msg-a",
      marker: "[1]",
      stableId: "stable-1",
      origin: "inline-marker",
    });
    expect(fetchPdfCitationPreviewDocument).not.toHaveBeenCalled();
  });

  it("restores a safe shell without rendering bytes and exposes no PDF controls", async () => {
    const updateCfg = vi.fn();
    render(
      <PdfCitationPreviewWindow
        cfg={{
          documentLabel: "Policy wording.pdf",
          currentPage: 7,
          pageNumber: 7,
          anchorQuality: "page-only",
          zoomMode: "manual",
          zoomValue: 1.2,
          rotation: 90,
        }}
        updateCfg={updateCfg}
        windowId="restored-preview-window"
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/requires re-verification/i);
    expect(fetchPdfCitationPreviewDocument).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: /pdf preview controls/i })).not.toBeInTheDocument();
    expect(updateCfg).not.toHaveBeenCalled();
  });

  it("allows retry when a live verified session document fetch fails transiently", async () => {
    vi.mocked(fetchPdfCitationPreviewDocument).mockRejectedValueOnce(
      new ApiError("PREVIEW_SOURCE_UNREADABLE", "temporary read failure", 503),
    );
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    const cfg = firstCall[1] as Record<string, unknown>;

    render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={vi.fn()} windowId={windowId ?? "missing"} />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /could not read the verified PDF safely/i,
    );
    await userEvent.click(screen.getByRole("button", { name: /retry preview/i }));

    await waitFor(() => {
      expect(fetchPdfCitationPreviewDocument).toHaveBeenCalledTimes(2);
    });
    expect(getDocument).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: /next/i })).toBeInTheDocument();
  });

  // The PDF.js load is shared by every preview: a failed one must not stay the answer for good.
  it("loads PDF.js again on retry after its load failed", async () => {
    vi.resetModules();
    const fresh = await import("./PdfCitationPreviewWindow");
    const session = await import("./pdf-citation-preview-session");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const workerSrc = pdfjs.GlobalWorkerOptions.workerSrc;
    let loads = 0;
    Object.defineProperty(pdfjs.GlobalWorkerOptions, "workerSrc", {
      configurable: true,
      set: () => {
        loads += 1;
        if (loads === 1) throw new TypeError("Failed to fetch dynamically imported module");
      },
    });
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = session.openPdfCitationPreviewWindow(add, PREVIEW);
    render(
      <fresh.PdfCitationPreviewWindow
        cfg={add.mock.calls[0]?.[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    await userEvent.click(await screen.findByRole("button", { name: /retry preview/i }));

    expect(await screen.findByRole("button", { name: /next/i })).toBeInTheDocument();
    expect(loads).toBe(2);
    session.clearPdfCitationPreviewWindowRegistryForTests();
    Object.defineProperty(pdfjs.GlobalWorkerOptions, "workerSrc", {
      configurable: true,
      writable: true,
      value: workerSrc,
    });
  });

  it.each([
    [404, /preview session ended/i, /reopen preview/i],
    [410, /preview session ended/i, /reopen preview/i],
    [409, /preview changed/i, null],
    [413, /preview too large/i, null],
    [416, /preview range failed/i, /reopen preview/i],
    [503, /preview temporarily unavailable/i, /retry preview/i],
  ] as const)(
    "maps pdf.js ResponseException status %i to a concrete failure",
    async (status, title, action) => {
      vi.mocked(getDocument).mockReturnValueOnce({
        promise: Promise.reject({ name: "ResponseException", status }),
        destroy: vi.fn(async () => {}),
      } as never);
      const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
      const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
      const firstCall = add.mock.calls[0];
      if (firstCall === undefined) throw new Error("expected preview window to open");

      render(
        <PdfCitationPreviewWindow
          cfg={firstCall[1] as Record<string, unknown>}
          updateCfg={vi.fn()}
          windowId={windowId ?? "missing"}
        />,
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(title);
      if (action === null) {
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
      } else {
        expect(screen.getByRole("button", { name: action })).toBeInTheDocument();
      }
      expect(
        screen.queryByRole("group", { name: /pdf preview controls/i }),
      ).not.toBeInTheDocument();
    },
  );

  it("attempts one automatic re-open when document fetch reports a lost session", async () => {
    vi.mocked(fetchPdfCitationPreviewDocument)
      .mockRejectedValueOnce(new ApiError("PREVIEW_SESSION_NOT_FOUND", "missing", 404))
      .mockRejectedValueOnce(new ApiError("PREVIEW_SESSION_NOT_FOUND", "missing again", 404));
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW, {
      context: {
        activeStableId: "stable-1",
        citations: [
          {
            citation: { stableId: "stable-1", marker: "[1]", label: "Policy wording.pdf" },
            display: PREVIEW.display,
          },
        ],
        origin: {
          assistantMessageId: "msg-a",
          chatId: "chat-1",
          chatWindowId: "chat-window-1",
          marker: "[1]",
          representation: "inline-marker",
        },
      },
    });
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");

    render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    await waitFor(() => {
      expect(openPdfCitationPreviewSession).toHaveBeenCalledTimes(1);
    });
    expect(openPdfCitationPreviewSession).toHaveBeenCalledWith({
      chatId: "chat-1",
      assistantMessageId: "msg-a",
      marker: "[1]",
      stableId: "stable-1",
      origin: "inline-marker",
    });
    await waitFor(() => {
      expect(fetchPdfCitationPreviewDocument).toHaveBeenCalledTimes(2);
    });
    expect(openPdfCitationPreviewSession).toHaveBeenCalledTimes(1);
    expect(getPdfCitationPreviewSession(windowId ?? "missing")?.session.handle).toBe(
      "preview-session-2",
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/preview session ended/i);
  });

  it("destroys a hanging pdf.js load and exposes a retryable timeout", async () => {
    vi.useFakeTimers();
    try {
      const pendingDestroy = vi.fn(async () => {});
      vi.mocked(getDocument).mockReturnValueOnce({
        promise: new Promise(() => undefined),
        destroy: pendingDestroy,
      } as never);
      const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
      const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
      const firstCall = add.mock.calls[0];
      if (firstCall === undefined) throw new Error("expected preview window to open");

      render(
        <PdfCitationPreviewWindow
          cfg={firstCall[1] as Record<string, unknown>}
          updateCfg={vi.fn()}
          windowId={windowId ?? "missing"}
        />,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(getDocument).toHaveBeenCalledTimes(1);
      expect(pendingDestroy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("alert")).toHaveTextContent(/preview timed out/i);
      expect(screen.getByRole("button", { name: /retry preview/i })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the range URL path for very large preview sessions", async () => {
    const largePreview = {
      ...PREVIEW,
      session: {
        ...PREVIEW.session,
        byteLength: 64 * 1024 * 1024,
      },
    };
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, largePreview);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");

    render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    await waitFor(() => {
      expect(fetchPdfCitationPreviewDocument).not.toHaveBeenCalled();
      expect(getDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          disableRange: false,
          disableStream: false,
          rangeChunkSize: 1024 * 1024,
          url: "/api/local-knowledge/citation-preview/sessions/preview-session-1/document",
        }),
      );
    });
    expect(await screen.findByRole("button", { name: /next/i })).toBeInTheDocument();
    // The service worker keeps the answer of Keiko 1.7.2 to the plain worker address (#4905).
    expect(GlobalWorkerOptions.workerSrc).toMatch(/pdf\.worker\.mjs\?type=module$/u);
  });

  it("windows mounted page sections for large PDF previews", async () => {
    pdfDocument.numPages = 50;
    const largePreview = {
      ...PREVIEW,
      display: {
        ...PREVIEW.display,
        pageNumber: 25,
        pageLabel: "Page 25",
      },
    };
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, largePreview);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");

    const { container } = render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    expect(await screen.findByText("Page 25")).toBeInTheDocument();
    expect(container.querySelectorAll(".pdfv-page")).toHaveLength(7);
    expect(screen.queryByText("Page 1")).not.toBeInTheDocument();
    expect(screen.getByText("Page 22")).toBeInTheDocument();
    expect(screen.getByText("Page 28")).toBeInTheDocument();
  });

  it("uses the range URL path above the server no-range cap", async () => {
    const aboveNoRangeCapPreview = {
      ...PREVIEW,
      session: {
        ...PREVIEW.session,
        byteLength: 4 * 1024 * 1024 + 1,
      },
    };
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, aboveNoRangeCapPreview);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");

    render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    await waitFor(() => {
      expect(fetchPdfCitationPreviewDocument).not.toHaveBeenCalled();
      expect(getDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          disableRange: false,
          disableStream: false,
          url: "/api/local-knowledge/citation-preview/sessions/preview-session-1/document",
        }),
      );
    });
  });

  it("shows canvas render failures inline without discarding the loaded document", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    const cfg = firstCall[1] as Record<string, unknown>;
    const updateCfg = vi.fn();

    const rendered = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={updateCfg} windowId={windowId ?? "missing"} />,
    );

    expect(await screen.findByRole("button", { name: /next/i })).toBeInTheDocument();
    page.render.mockReturnValueOnce({
      promise: Promise.reject(new Error("canvas render failed")),
      cancel: vi.fn(),
    });
    rendered.rerender(
      <PdfCitationPreviewWindow
        cfg={{ ...cfg, rotation: 90 }}
        updateCfg={updateCfg}
        windowId={windowId ?? "missing"}
      />,
    );

    expect(await screen.findByText("Preview failed")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /pdf preview controls/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry page/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry preview/i })).not.toBeInTheDocument();
  });

  // A second citation click replaces the document and moves to another page in one commit. The
  // outgoing document is destroyed in that commit; pdf.js then rejects every page request of it
  // with "Transport destroyed". No page of the outgoing document may start drawing at the new page,
  // or its rejection is shown as a failure of the new document (recorded in the app: pages 3-5
  // failed after a click from page 1 to page 4).
  it("draws no page of the replaced document on a second citation click", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW) ?? "missing";
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    const firstCfg = firstCall[1] as Record<string, unknown>;

    pdfDocument.numPages = 30;
    let outgoingDestroyed = false;
    pdfDocument.getPage.mockImplementation(async () => {
      await Promise.resolve();
      if (outgoingDestroyed) throw new Error("Transport destroyed");
      return page;
    });
    const outgoingTask = {
      promise: Promise.resolve(pdfDocument),
      destroy: vi.fn(async () => {
        outgoingDestroyed = true;
      }),
    };
    const incomingDocument = { ...pdfDocument, getPage: vi.fn(async () => page) };
    vi.mocked(getDocument)
      .mockReturnValueOnce(outgoingTask as unknown as ReturnType<typeof getDocument>)
      .mockReturnValueOnce({
        promise: Promise.resolve(incomingDocument),
        destroy: vi.fn(async () => {}),
      } as unknown as ReturnType<typeof getDocument>);

    let showCfg: (cfg: Record<string, unknown>) => void = () => undefined;
    function Host(): ReactNode {
      const [cfg, setCfg] = useState(firstCfg);
      showCfg = setCfg;
      return <PdfCitationPreviewWindow cfg={cfg} updateCfg={vi.fn()} windowId={windowId} />;
    }
    render(<Host />);
    expect(await screen.findByDisplayValue("2")).toBeInTheDocument();

    // As in the browser, not inside act(): the click commits the new session and page at once, and
    // the document reset follows in a later task.
    const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      flushSync(() => {
        const nextCfg = replacePdfCitationPreviewWindowSession(
          windowId,
          {
            ...PREVIEW,
            display: { ...PREVIEW.display, pageNumber: 20, pageLabel: "Page 20" },
            session: { ...PREVIEW.session, handle: "preview-session-3" },
          },
          { currentPage: 20 },
        );
        showCfg(nextCfg as Record<string, unknown>);
      });
      await waitFor(() => expect(incomingDocument.getPage).toHaveBeenCalledWith(1));
      expect(await screen.findByRole("button", { name: /next/i })).toBeInTheDocument();
    } finally {
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    }

    expect(outgoingTask.destroy).toHaveBeenCalled();
    expect(pdfDocument.getPage).not.toHaveBeenCalledWith(20);
    expect(screen.queryByText("Preview failed")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry page/i })).not.toBeInTheDocument();
    await waitFor(() => expect(incomingDocument.getPage).toHaveBeenCalledWith(20));
  });

  it("frames the cited passage on its page and reports the outcome without the passage", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId =
      openPdfCitationPreviewWindow(add, {
        ...PREVIEW,
        display: { ...PREVIEW.display, passage: CITED_PASSAGE },
      }) ?? "missing";
    const cfg = add.mock.calls[0]?.[1] as Record<string, unknown>;
    // The passage stays in memory with the session; the persisted window cfg never carries it.
    expect(JSON.stringify(cfg)).not.toContain("Altlasten");

    const { container } = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={vi.fn()} windowId={windowId} />,
    );

    await waitFor(() => expect(container.querySelectorAll("[data-citation-box]")).toHaveLength(1));
    const box = container.querySelector<HTMLElement>("[data-citation-box]");
    expect(box?.closest(".pdfv-page")?.textContent).toContain("Page 2");
    expect(box?.getAttribute("aria-hidden")).toBe("true");
    expect(Number.parseFloat(box?.style.top ?? "")).toBeGreaterThan(0);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "PDF citation highlight settled",
      expect.objectContaining({ citationHighlight: { outcome: "framed", boxCount: 1 } }),
    );
    const reports = JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls);
    expect(reports).not.toContain("Altlasten");
  });

  it("draws no frame when the open carried no passage, and says so once", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW) ?? "missing";
    const cfg = add.mock.calls[0]?.[1] as Record<string, unknown>;

    const { container } = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={vi.fn()} windowId={windowId} />,
    );

    await waitFor(() =>
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "PDF citation highlight settled",
        expect.objectContaining({ citationHighlight: { outcome: "no-passage", boxCount: 0 } }),
      ),
    );
    expect(container.querySelector("[data-citation-box]")).toBeNull();
    expect(page.getTextContent).not.toHaveBeenCalled();
    const settled = vi
      .mocked(reportClientDiagnostic)
      .mock.calls.filter(([message]) => message === "PDF citation highlight settled");
    expect(settled).toHaveLength(1);
  });

  it("draws no frame when the passage is not on the cited page", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId =
      openPdfCitationPreviewWindow(add, {
        ...PREVIEW,
        display: {
          ...PREVIEW.display,
          passage: "Ein ganz anderer Absatz über den Zahlungsverkehr und die Depots der Kunden.",
        },
      }) ?? "missing";
    const cfg = add.mock.calls[0]?.[1] as Record<string, unknown>;

    const { container } = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={vi.fn()} windowId={windowId} />,
    );

    await waitFor(() =>
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "PDF citation highlight settled",
        expect.objectContaining({ citationHighlight: { outcome: "not-found", boxCount: 0 } }),
      ),
    );
    expect(container.querySelector("[data-citation-box]")).toBeNull();
  });

  it("shows only the document with page and zoom controls, and stays axe-clean", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    const cfg = firstCall[1] as Record<string, unknown>;
    const updateCfg = vi.fn();

    const { container } = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={updateCfg} windowId={windowId ?? "missing"} />,
    );

    await waitFor(() => {
      expect(fetchPdfCitationPreviewDocument).toHaveBeenCalledWith(
        "preview-session-1",
        expect.any(AbortSignal),
      );
      expect(getDocument).toHaveBeenCalledWith({
        data: new Uint8Array([37, 80, 68, 70]),
      });
    });
    expect(await screen.findByDisplayValue("2")).toBeInTheDocument();
    expect(screen.getByText("/ 3")).toBeInTheDocument();
    // No verification chrome between the reader and the document (#4173).
    expect(screen.queryByText("Near cited passage")).toBeNull();
    expect(screen.queryByText("Active citation")).toBeNull();
    expect(screen.queryByText("Same answer citations")).toBeNull();
    expect(screen.queryByRole("button", { name: /rotate/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /back to chat/i })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(updateCfg).toHaveBeenCalledWith({ currentPage: 3 });

    await userEvent.click(screen.getByRole("button", { name: /zoom in/i }));
    expect(updateCfg).toHaveBeenCalledWith({ zoomMode: "manual", zoomValue: 1.1 });

    await userEvent.click(screen.getByRole("button", { name: /fit width/i }));
    expect(updateCfg).toHaveBeenCalledWith({ zoomMode: "fit-width" });

    const pageInput = screen.getByDisplayValue("2");
    await act(async () => {
      fireEvent.change(pageInput, { target: { value: "1" } });
      fireEvent.keyDown(pageInput, { key: "Enter", code: "Enter" });
    });
    expect(updateCfg).toHaveBeenCalledWith({ currentPage: 1 });

    expect(await axe(container)).toHaveNoViolations();
  });

  // #4173: a citation for page 53 opened on page 3. The page heights were estimated when the
  // viewer jumped, and the scroll position then overwrote the cited page.
  it("keeps the cited page until the person scrolls", async () => {
    pdfDocument.numPages = 56;
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, {
      ...PREVIEW,
      display: { ...PREVIEW.display, pageNumber: 53, pageLabel: "53" },
    });
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    const cfg = firstCall[1] as Record<string, unknown>;
    const updateCfg = vi.fn();

    const { container } = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={updateCfg} windowId={windowId ?? "missing"} />,
    );
    expect(await screen.findByDisplayValue("53")).toBeInTheDocument();
    const scroller = container.querySelector(".pdfv-scroll");
    if (scroller === null) throw new Error("expected the page region");

    // A layout change moves the page region without the person: the cited page holds.
    await act(async () => {
      fireEvent.scroll(scroller);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ currentPage: 1 }));

    // The person's own scrolling releases it, and the page follows the scroll position again.
    await act(async () => {
      fireEvent.wheel(scroller);
      fireEvent.scroll(scroller);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(updateCfg).toHaveBeenCalledWith({ currentPage: 1 });
  });

  // GEN-PERF-WIDGET-001 — a view-only cfg write (scroll page-crossing, zoom, rotate, fit) must
  // NOT reload/re-parse the document. Simulate such a write by rerendering with a fresh
  // updateCfg identity plus a changed currentPage cfg value and assert the document was fetched
  // and parsed exactly once (the load effect no longer depends on updateCfg/reopenPreview).
  it("does not re-fetch or re-parse the document on a view-only cfg write", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");
    const cfg = firstCall[1] as Record<string, unknown>;

    const { rerender } = render(
      <PdfCitationPreviewWindow cfg={cfg} updateCfg={vi.fn()} windowId={windowId ?? "missing"} />,
    );

    await waitFor(() => {
      expect(fetchPdfCitationPreviewDocument).toHaveBeenCalledTimes(1);
      expect(getDocument).toHaveBeenCalledTimes(1);
    });

    // Three successive view-only cfg writes, each with a NEW updateCfg identity (as WindowFrame
    // mints per cfg write) and a changed currentPage — exactly the churn that used to reload.
    for (const page of [2, 3, 2]) {
      rerender(
        <PdfCitationPreviewWindow
          cfg={{ ...cfg, currentPage: page, rotation: page * 90 }}
          updateCfg={vi.fn()}
          windowId={windowId ?? "missing"}
        />,
      );
    }

    // Give any (incorrectly) re-triggered effect a chance to fire.
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchPdfCitationPreviewDocument).toHaveBeenCalledTimes(1);
    expect(getDocument).toHaveBeenCalledTimes(1);
  });

  // GEN-UI-KEYBOARD-002 — the scrollable page region must be keyboard-focusable so arrow/PageUp/
  // PageDown scroll it (WCAG 2.1.1). Assert the region carries tabIndex 0 once bytes render.
  it("exposes the scrollable page region as a keyboard-focusable region", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");

    render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    const region = await screen.findByRole("region", { name: /policy wording\.pdf pdf preview/i });
    expect(region).toHaveClass("pdfv-scroll");
    expect(region).toHaveAttribute("tabindex", "0");
  });

  // KEIKO-0512 — the rendered viewer DOM must not surface secret-shaped tokens (session handle,
  // absolute paths, `file://` URLs, PDF byte prefixes, Bearer tokens). This replaces the previous
  // 1637 harness's "unsafe DOM evidence scan", which scanned the harness's own synthesised HTML
  // template and therefore could never fail.
  it("does not surface preview-session, file paths, or Bearer tokens in the rendered DOM", async () => {
    const add = vi.fn<Parameters<typeof openPdfCitationPreviewWindow>[0]>(() => "pdf-preview-1");
    const windowId = openPdfCitationPreviewWindow(add, PREVIEW);
    const firstCall = add.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected preview window to open");

    const { container } = render(
      <PdfCitationPreviewWindow
        cfg={firstCall[1] as Record<string, unknown>}
        updateCfg={vi.fn()}
        windowId={windowId ?? "missing"}
      />,
    );

    // Wait until the viewer body has rendered so we scan the productive DOM, not the placeholder.
    await screen.findByRole("region", { name: /policy wording\.pdf pdf preview/i });

    const forbidden = ["preview-session-", "/Users/", "file://", "JVBER", "Bearer ", "token="];
    const html = container.innerHTML;
    for (const needle of forbidden) {
      expect(
        html,
        `Rendered DOM must not surface the token "${needle}" (KEIKO-0512).`,
      ).not.toContain(needle);
    }
  });

  // GEN-UI-FOCUS-001 + GEN-UI-VISUAL-001 — the .tm-action chrome and its focus ring must be
  // re-declared under THIS module's scope (the TerminalWidget copy cannot match the PDF window's
  // CSS-module hash). Resolve its composed ancestor and guard both chrome and the local ring.
  it("composes the tm-action chrome and retains the focus ring under the pdf module scope", () => {
    // Resolve the sibling CSS module relative to THIS test file, not process.cwd(): the coverage
    // gate (test:coverage:ui) runs from the repo root, so a cwd-relative path would ENOENT there.
    const css = readStylesheet(
      resolve(dirname(fileURLToPath(import.meta.url)), "PdfCitationPreviewWindow.module.css"),
    );
    expect(css).toMatch(/:global\(\.tm-action\)\s*\{/);
    expect(css).toMatch(/:global\(\.tm-action\):focus-visible\s*\{[^}]*--focus-ring[^}]*\}/);
  });
});
