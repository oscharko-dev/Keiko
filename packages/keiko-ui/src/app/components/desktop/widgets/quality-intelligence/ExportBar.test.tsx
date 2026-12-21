// Issue #280 (Epic #270) — ExportBar component tests.
//
// Tests cover:
//   - Renders adapter select with all expected options (csv / json / spreadsheet-safe-csv
//     and jira-issues / qtest / xray / polarion).
//   - "Download" label for local adapters (csv, json, spreadsheet-safe-csv).
//   - "Preview" label for TMS adapters (jira-issues, qtest, xray, polarion).
//   - Local adapter: clicking Download calls exportImpl(runId, adapter, {dryRun:false,...}).
//   - Local adapter: mock returning a local result; asserts exportImpl called dryRun:false.
//   - TMS adapter: clicking Preview calls exportImpl(runId, adapter, {dryRun:true,...}).
//   - TMS adapter: mock returns preview result; qi-export-preview renders preview text.
//   - exportImpl throwing surfaces qi-export-error.
//   - Error from local export surfaces qi-export-error.
//   - After an error the UI allows retrying (button is not disabled).

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportBar } from "./ExportBar";
import type { QiExportResult } from "@/lib/quality-intelligence-api";

let anchorClickSpy: ReturnType<typeof vi.spyOn>;
let objectUrlSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // jsdom has no browser object-URL store; Vitest's adapter uses pre-jsdom-30 private Blob fields.
  objectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:qi-export-fixture");
  anchorClickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
});

afterEach(() => {
  objectUrlSpy.mockRestore();
  anchorClickSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// exportImpl seam — bound to the real exportQiRun contract.
//
// exportQiRun(runId, adapter, options?) resolves a QiExportResult: a local-download result for the
// CSV/JSON adapters, or a dry-run preview result for the TMS adapters. The fakes below mirror that
// exact signature and resolve real-shaped results.
// ---------------------------------------------------------------------------

type ExportQiRunFn = (
  runId: string,
  adapter: string,
  options?: { readonly dryRun?: boolean; readonly approvedOnly?: boolean },
) => Promise<QiExportResult>;

const ADAPTER_LABELS = {
  csv: "CSV",
  json: "JSON",
  "spreadsheet-safe-csv": "Spreadsheet-safe CSV",
  markdown: "Markdown",
  "plain-text": "Plain text",
  pdf: "PDF",
  "zip-bundle": "ZIP bundle (all formats)",
  "traceability-csv": "Traceability matrix (CSV)",
  "traceability-markdown": "Traceability matrix (Markdown)",
  "jira-issues": "Jira (preview)",
  qtest: "qTest (preview)",
  xray: "Xray (preview)",
  polarion: "Polarion (preview)",
  "quality-center": "Quality Center (preview)",
} as const;

type AdapterId = keyof typeof ADAPTER_LABELS;

function getExportPicker(): HTMLElement {
  return screen.getByRole("combobox", { name: /adapter|format|export/i });
}

async function selectExportAdapter(
  user: ReturnType<typeof userEvent.setup>,
  adapter: string,
): Promise<void> {
  const label = ADAPTER_LABELS[adapter as AdapterId];
  if (label === undefined) throw new Error(`Unknown adapter in test: ${adapter}`);
  await user.click(getExportPicker());
  await user.click(await screen.findByRole("option", { name: label }));
}

async function expectExportAdapterOption(adapter: string): Promise<void> {
  const label = ADAPTER_LABELS[adapter as AdapterId];
  if (label === undefined) throw new Error(`Unknown adapter in test: ${adapter}`);
  const user = userEvent.setup();
  await user.click(getExportPicker());
  expect(await screen.findByRole("option", { name: label })).toBeInTheDocument();
  await user.keyboard("{Escape}");
}

/**
 * A fake for a local (non-TMS) export. Returns a resolved local-download result.
 */
function makeLocalExportFake(
  overrides: Partial<{ filename: string; contentType: string; body: string }> = {},
): ExportQiRunFn {
  const body = overrides.body ?? "id,title\n1,Test login";
  return vi.fn().mockResolvedValue({
    dryRun: false,
    adapter: "csv",
    filename: overrides.filename ?? "export.csv",
    contentType: overrides.contentType ?? "text/csv",
    byteLen: body.length,
    body,
  }) as unknown as ExportQiRunFn;
}

/**
 * A fake for a TMS dry-run (Preview) export. Returns a resolved preview result.
 */
function makeTmsPreviewFake(previewText: string): ExportQiRunFn {
  return vi.fn().mockResolvedValue({
    dryRun: true,
    adapter: "jira-issues",
    candidateCount: 3,
    byteLen: previewText.length,
    preview: previewText,
  }) as unknown as ExportQiRunFn;
}

/**
 * A fake that always rejects with the given error.
 */
function makeRejectingFake(error: Error): ExportQiRunFn {
  return vi.fn().mockRejectedValue(error) as unknown as ExportQiRunFn;
}

// ---------------------------------------------------------------------------
// Tests — adapter select contents
// ---------------------------------------------------------------------------

describe("ExportBar — adapter select options", () => {
  it("renders a select for choosing the export adapter", () => {
    render(<ExportBar runId="run-001" />);
    expect(screen.getByRole("combobox", { name: /adapter|format|export/i })).toBeInTheDocument();
    // The section's title is what a guide step marks for "Under Export" (#4710).
    expect(screen.getByText("Export", { selector: "p" })).toHaveAttribute(
      "data-help-target",
      "qi.export.title",
    );
  });

  it.each(["csv", "json", "spreadsheet-safe-csv"])(
    "includes local adapter option '%s'",
    async (adapter) => {
      render(<ExportBar runId="run-001" />);
      await expectExportAdapterOption(adapter);
    },
  );

  it.each(["jira-issues", "qtest", "xray", "polarion"])(
    "includes TMS adapter option '%s'",
    async (adapter) => {
      render(<ExportBar runId="run-001" />);
      await expectExportAdapterOption(adapter);
    },
  );
});

// ---------------------------------------------------------------------------
// Tests — button label changes with adapter type
// ---------------------------------------------------------------------------

describe("ExportBar — button label by adapter type", () => {
  it("shows a 'Download' button when a local adapter (csv) is selected", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    // csv should be the default or we select it explicitly.
    await selectExportAdapter(user, "csv");
    expect(screen.getByRole("button", { name: /download/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /preview/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download" })).toHaveAttribute(
      "data-help-target",
      "qi.export.download",
    );
  });

  it("shows a 'Download' button when 'json' adapter is selected", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "json");
    expect(screen.getByRole("button", { name: /download/i })).toBeInTheDocument();
  });

  it("shows a 'Download' button when 'spreadsheet-safe-csv' adapter is selected", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "spreadsheet-safe-csv");
    expect(screen.getByRole("button", { name: /download/i })).toBeInTheDocument();
  });

  it("shows a 'Preview' button when the 'jira-issues' TMS adapter is selected", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "jira-issues");
    expect(screen.getByRole("button", { name: /preview/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /download/i })).not.toBeInTheDocument();
    // One button, two labels: it keeps the target of its Download label (#4710).
    expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute(
      "data-help-target",
      "qi.export.download",
    );
  });

  it.each(["qtest", "xray", "polarion"])(
    "shows a 'Preview' button when the '%s' TMS adapter is selected",
    async (adapter) => {
      const user = userEvent.setup();
      render(<ExportBar runId="run-001" />);
      await selectExportAdapter(user, adapter);
      expect(screen.getByRole("button", { name: /preview/i })).toBeInTheDocument();
    },
  );
});

// ---------------------------------------------------------------------------
// Tests — local adapter export (Download)
// ---------------------------------------------------------------------------

describe("ExportBar — local adapter export", () => {
  it("calls exportImpl with the runId, adapter, and dryRun:false when Download is clicked", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake();
    render(<ExportBar runId="run-xyz" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "csv");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });

    const [calledRunId, calledAdapter, calledOptions] = (exportImpl as ReturnType<typeof vi.fn>)
      .mock.calls[0] as [string, string, { dryRun: boolean }];

    expect(calledRunId).toBe("run-xyz");
    expect(calledAdapter).toBe("csv");
    expect(calledOptions.dryRun).toBe(false);
  });

  it("calls exportImpl with dryRun:false for the 'json' adapter", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake();
    render(<ExportBar runId="run-json" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "json");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });
    const [, , options] = (exportImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      string,
      { dryRun: boolean },
    ];
    expect(options.dryRun).toBe(false);
  });

  it("calls exportImpl with dryRun:false for the 'spreadsheet-safe-csv' adapter", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake();
    render(<ExportBar runId="run-ssc" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "spreadsheet-safe-csv");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });
    const [, , options] = (exportImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      string,
      { dryRun: boolean },
    ];
    expect(options.dryRun).toBe(false);
  });

  it("does not render qi-export-preview after a successful local export", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake({ body: "id,title\n1,TC-001" });
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "csv");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });

    expect(screen.queryByTestId("qi-export-preview")).not.toBeInTheDocument();
  });

  it("creates an object URL for the download and revokes it after a deferred delay", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake({ filename: "run-001.csv" });
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      render(<ExportBar runId="run-001" exportImpl={exportImpl} />);
      await selectExportAdapter(user, "csv");
      await user.click(screen.getByRole("button", { name: /download/i }));

      await waitFor(() => {
        expect(exportImpl).toHaveBeenCalledOnce();
      });
      // The blob URL is created for the synthetic anchor download…
      expect(createSpy).toHaveBeenCalledOnce();
      // …and released via the deferred-revoke timer (no leak). The revoke is scheduled on a later
      // task than the click, so we assert it eventually fires with the same URL rather than racing
      // the wall-clock delay (which flaked under parallel load).
      await waitFor(() => {
        expect(revokeSpy).toHaveBeenCalledWith("blob:mock");
      });
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("posts through the real export API client when no export seam is injected", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        dryRun: false,
        adapter: "csv",
        filename: "qi-run-export-885.csv",
        contentType: "text/csv",
        byteLen: 17,
        body: "id,title\n1,Export",
      }),
    } as Response);
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<ExportBar runId="qi-run-export-885" />);
      await user.click(screen.getByRole("button", { name: /download/i }));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledOnce();
      });
      const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(path).toBe("/api/quality-intelligence/runs/qi-run-export-885/export");
      expect(init.method).toBe("POST");
      expect(init.headers).toMatchObject({
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Keiko-CSRF": "1",
      });
      expect(JSON.parse(String(init.body))).toEqual({
        adapter: "csv",
        dryRun: false,
        approvedOnly: true,
      });
      expect(await screen.findByTestId("qi-export-success")).toHaveTextContent(
        /qi-run-export-885\.csv/,
      );
    } finally {
      vi.unstubAllGlobals();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Tests — TMS adapter preview (Preview)
// ---------------------------------------------------------------------------

describe("ExportBar — TMS adapter preview", () => {
  it("calls exportImpl with dryRun:true when Preview is clicked for jira-issues", async () => {
    const user = userEvent.setup();
    const exportImpl = makeTmsPreviewFake("3 candidates would be created in Jira.");
    render(<ExportBar runId="run-jira" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "jira-issues");
    await user.click(screen.getByRole("button", { name: /preview/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });

    const [calledRunId, calledAdapter, calledOptions] = (exportImpl as ReturnType<typeof vi.fn>)
      .mock.calls[0] as [string, string, { dryRun: boolean }];

    expect(calledRunId).toBe("run-jira");
    expect(calledAdapter).toBe("jira-issues");
    expect(calledOptions.dryRun).toBe(true);
  });

  it("renders the preview text in qi-export-preview after a successful TMS preview", async () => {
    const user = userEvent.setup();
    const previewText = "3 candidates would be created in Jira.";
    const exportImpl = makeTmsPreviewFake(previewText);
    render(<ExportBar runId="run-jira" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "jira-issues");
    await user.click(screen.getByRole("button", { name: /preview/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-preview")).toBeInTheDocument();
    });
    expect(screen.getByTestId("qi-export-preview")).toHaveTextContent(previewText);
  });

  it("renders candidateCount information in the preview region", async () => {
    const user = userEvent.setup();
    const exportImpl = makeTmsPreviewFake("2 test cases queued for xray.");
    render(<ExportBar runId="run-xray" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "xray");
    await user.click(screen.getByRole("button", { name: /preview/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-preview")).toBeInTheDocument();
    });
  });

  it("clears a previous preview when the adapter is changed and Preview clicked again", async () => {
    const user = userEvent.setup();
    const firstPreview = "First preview result.";
    const secondPreview = "Second preview result.";
    const exportImpl = vi
      .fn()
      .mockResolvedValueOnce({
        dryRun: true,
        candidateCount: 1,
        byteLen: 20,
        preview: firstPreview,
      })
      .mockResolvedValueOnce({
        dryRun: true,
        candidateCount: 2,
        byteLen: 21,
        preview: secondPreview,
      }) as unknown as ExportQiRunFn;

    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "jira-issues");
    await user.click(screen.getByRole("button", { name: /preview/i }));
    await waitFor(() => {
      expect(screen.getByTestId("qi-export-preview")).toHaveTextContent(firstPreview);
    });

    // Switch adapter and click Preview again.
    await selectExportAdapter(user, "xray");
    await user.click(screen.getByRole("button", { name: /preview/i }));
    await waitFor(() => {
      expect(screen.getByTestId("qi-export-preview")).toHaveTextContent(secondPreview);
    });

    expect(screen.queryByText(firstPreview)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Tests — error path
// ---------------------------------------------------------------------------

describe("ExportBar — error handling", () => {
  it("surfaces qi-export-error when exportImpl rejects during a local export", async () => {
    const user = userEvent.setup();
    const exportImpl = makeRejectingFake(new Error("S3 upload failed"));
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "csv");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("qi-export-error")).toHaveTextContent(/S3 upload failed|error/i);
  });

  it("surfaces qi-export-error when exportImpl rejects during a TMS preview", async () => {
    const user = userEvent.setup();
    const exportImpl = makeRejectingFake(new Error("Jira auth failed: 401"));
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "jira-issues");
    await user.click(screen.getByRole("button", { name: /preview/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("qi-export-error")).toHaveTextContent(/Jira auth|401|error/i);
  });

  it("does not render qi-export-preview when exportImpl rejects", async () => {
    const user = userEvent.setup();
    const exportImpl = makeRejectingFake(new Error("network error"));
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "jira-issues");
    await user.click(screen.getByRole("button", { name: /preview/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-error")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("qi-export-preview")).not.toBeInTheDocument();
  });

  it("re-enables the export button after an error so the user can retry", async () => {
    const user = userEvent.setup();
    const exportImpl = makeRejectingFake(new Error("timeout"));
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "csv");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-error")).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: /download/i })).not.toBeDisabled();
  });

  it("clears a previous error when a subsequent export succeeds", async () => {
    const user = userEvent.setup();
    const exportImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("first attempt failed"))
      .mockResolvedValueOnce({
        dryRun: false,
        filename: "export.csv",
        contentType: "text/csv",
        body: "ok",
      }) as unknown as ExportQiRunFn;

    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "csv");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-error")).toBeInTheDocument();
    });

    // Second attempt succeeds.
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("qi-export-error")).not.toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Tests — runId prop is forwarded correctly
// ---------------------------------------------------------------------------

describe("ExportBar — runId forwarding", () => {
  it("passes the correct runId to exportImpl regardless of which adapter is selected", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake();
    const specificRunId = "run-deadbeef-1234";
    render(<ExportBar runId={specificRunId} exportImpl={exportImpl} />);

    await selectExportAdapter(user, "json");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });

    const [calledRunId] = (exportImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(calledRunId).toBe(specificRunId);
  });
});

// ---------------------------------------------------------------------------
// Tests — Epic #711 multi-format adapters (Markdown / plain-text / PDF / ZIP / Quality Center)
// ---------------------------------------------------------------------------

describe("ExportBar — Epic #711 multi-format adapters", () => {
  it.each(["markdown", "plain-text", "pdf", "zip-bundle"])(
    "includes the new local format option '%s'",
    async (adapter) => {
      render(<ExportBar runId="run-001" />);
      await expectExportAdapterOption(adapter);
    },
  );

  it("offers Quality Center as a disabled, preview-only (TMS) adapter", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await expectExportAdapterOption("quality-center");
    await selectExportAdapter(user, "quality-center");
    expect(screen.getByRole("button", { name: /preview/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /download/i })).not.toBeInTheDocument();
  });

  it("downloads a PDF through the binary (base64) path without surfacing an error", async () => {
    const user = userEvent.setup();
    const exportImpl = vi.fn().mockResolvedValue({
      dryRun: false,
      adapter: "pdf",
      filename: "run-001.pdf",
      contentType: "application/pdf",
      byteLen: 16,
      encoding: "base64",
      body: btoa("%PDF-1.4 minimal"),
    }) as unknown as ExportQiRunFn;
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);
    await selectExportAdapter(user, "pdf");
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledWith(
        "run-001",
        "pdf",
        expect.objectContaining({ dryRun: false }),
      );
    });
    expect(screen.queryByTestId("qi-export-error")).not.toBeInTheDocument();
  });

  // The download Blob is built inside the component; capture it via URL.createObjectURL so we can
  // assert the DECODED bytes. If res.encoding is dropped, the Blob holds the base64 TEXT and the
  // magic-byte assertions below fail — exactly the corruption these tests guard against.
  async function captureDownloadBytes(
    adapterId: string,
    result: Record<string, unknown>,
  ): Promise<Uint8Array> {
    const blobs: Blob[] = [];
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation((b: Blob | MediaSource) => {
        blobs.push(b as Blob);
        return "blob:mock";
      });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const exportImpl = vi.fn().mockResolvedValue(result) as unknown as ExportQiRunFn;
      render(<ExportBar runId="run-001" exportImpl={exportImpl} />);
      await selectExportAdapter(user, adapterId);
      await user.click(screen.getByRole("button", { name: /download/i }));
      await waitFor(() => {
        expect(createSpy).toHaveBeenCalled();
      });
      const blob = blobs[0] as Blob;
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  }

  it("decodes the base64 PDF body so the Blob holds real %PDF- bytes (not the base64 text)", async () => {
    const bytes = await captureDownloadBytes("pdf", {
      dryRun: false,
      adapter: "pdf",
      filename: "run-001.pdf",
      contentType: "application/pdf",
      byteLen: 16,
      encoding: "base64",
      body: btoa("%PDF-1.4 minimal body"),
    });
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
  });

  it("decodes the base64 ZIP body so the Blob holds the PK signature (not the base64 text)", async () => {
    const zipText = "PKrest-of-archive";
    const bytes = await captureDownloadBytes("zip-bundle", {
      dryRun: false,
      adapter: "zip-bundle",
      filename: "run-001.zip",
      contentType: "application/zip",
      byteLen: zipText.length,
      encoding: "base64",
      body: btoa(zipText),
    });
    expect(bytes[0]).toBe(0x50); // 'P'
    expect(bytes[1]).toBe(0x4b); // 'K'
  });

  it("shows a download-success confirmation after a local export", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake({ filename: "run-001.csv" });
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);
    await selectExportAdapter(user, "csv");
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(screen.getByTestId("qi-export-success")).toBeInTheDocument();
    });
    expect(screen.getByTestId("qi-export-success")).toHaveTextContent(/run-001\.csv/);
  });

  it("surfaces a configure-connector affordance for the disabled Quality Center option", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "quality-center");
    const hint = screen.getByTestId("qi-export-connector-hint");
    expect(hint).toBeInTheDocument();
    expect(hint).toHaveTextContent(/configure a connector/i);
  });

  it("does not show the connector hint for a local format", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "markdown");
    expect(screen.queryByTestId("qi-export-connector-hint")).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Tests — Epic #734 requirement<->test traceability matrix export (Issue #740)
// ---------------------------------------------------------------------------

describe("ExportBar — traceability matrix export", () => {
  function makeTraceabilityFake(): typeof import("@/lib/quality-intelligence-api").exportQiRunTraceability {
    return vi.fn().mockResolvedValue({
      format: "csv",
      filename: "run-001-traceability.csv",
      contentType: "text/csv",
      byteLen: 42,
      body: "Requirements to tests\r\nRequirement ID,Status,Confidence,Covering Tests,Test Count\r\n",
    }) as unknown as typeof import("@/lib/quality-intelligence-api").exportQiRunTraceability;
  }

  it.each(["traceability-csv", "traceability-markdown"])(
    "offers the '%s' traceability option",
    async (adapter) => {
      render(<ExportBar runId="run-001" />);
      await expectExportAdapterOption(adapter);
    },
  );

  it("calls the traceability route (not the generic export) with the CSV format on Download", async () => {
    const user = userEvent.setup();
    const traceabilityImpl = makeTraceabilityFake();
    const exportImpl = makeLocalExportFake();
    render(
      <ExportBar runId="run-trace" exportImpl={exportImpl} traceabilityImpl={traceabilityImpl} />,
    );
    await selectExportAdapter(user, "traceability-csv");
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      // The user-visible scope MUST travel with the request: the scope notice above the picker
      // renders for traceability formats too, and the default is the approved-only scope.
      expect(traceabilityImpl).toHaveBeenCalledWith("run-trace", "csv", { approvedOnly: true });
    });
    expect(exportImpl).not.toHaveBeenCalled();
    expect(await screen.findByTestId("qi-export-success")).toHaveTextContent(
      /run-001-traceability\.csv/,
    );
  });

  it("requests the markdown format for the Markdown traceability option", async () => {
    const user = userEvent.setup();
    const traceabilityImpl = makeTraceabilityFake();
    render(<ExportBar runId="run-trace" traceabilityImpl={traceabilityImpl} />);
    await selectExportAdapter(user, "traceability-markdown");
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(traceabilityImpl).toHaveBeenCalledWith("run-trace", "markdown", {
        approvedOnly: true,
      });
    });
  });

  // 0.3.0 release audit: the scope notice and the "Approved only" checkbox render for the
  // traceability formats, but the matrix used to be requested unscoped — the download contradicted
  // the promise the notice made, on a compliance-shaped artifact. Both checkbox states must reach
  // the route, or the control is decoration.
  it("forwards the user's unchecked approved-only scope to the traceability route", async () => {
    const user = userEvent.setup();
    const traceabilityImpl = makeTraceabilityFake();
    render(<ExportBar runId="run-trace" traceabilityImpl={traceabilityImpl} />);
    await selectExportAdapter(user, "traceability-csv");
    await user.click(screen.getByTestId("qi-export-approved-only"));
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(traceabilityImpl).toHaveBeenCalledWith("run-trace", "csv", { approvedOnly: false });
    });
  });
});

// ---------------------------------------------------------------------------
// Tests — "Approved only" scope control (Issue #282 A11y-3 / AC3)
// ---------------------------------------------------------------------------
//
// The ExportBar shows an "Approved only" checkbox for local (non-TMS) adapters that controls
// whether the export is scoped to approved candidates only. Default is checked so ordinary downloads
// use the reviewed deliverable scope. TMS adapters hide the checkbox (server forces approvedOnly).
//
// Contract: approvedOnly is forwarded to exportImpl as the third argument's approvedOnly key.

describe("ExportBar — approvedOnly scope control (Issue #282 A11y-3)", () => {
  it("renders an 'Approved only' checkbox for local adapters", () => {
    render(<ExportBar runId="run-001" />);
    // csv is the default local adapter.
    expect(screen.getByRole("checkbox", { name: /approved only/i })).toBeInTheDocument();
    // A guide step marks the labelled box around the checkbox (#4710).
    expect(
      screen.getByRole("checkbox", { name: "Approved only" }).closest("label"),
    ).toHaveAttribute("data-help-target", "qi.export.approvedOnly");
  });

  it("defaults the 'Approved only' checkbox to checked (deliverable-safe scope)", () => {
    render(<ExportBar runId="run-001" />);
    expect(screen.getByRole("checkbox", { name: /approved only/i })).toBeChecked();
  });

  it("shows an 'approved only' scope notice by default", () => {
    render(<ExportBar runId="run-001" />);
    expect(screen.getByTestId("qi-export-scope-notice")).toHaveTextContent(
      /approved test cases only/i,
    );
  });

  it("shows an 'all test cases' scope notice when explicitly unchecked", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await user.click(screen.getByRole("checkbox", { name: /approved only/i }));
    expect(screen.getByTestId("qi-export-scope-notice")).toHaveTextContent(
      /all test cases.*unapproved/i,
    );
  });

  it("passes approvedOnly:true to exportImpl by default", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake();
    render(<ExportBar runId="run-scope-on" exportImpl={exportImpl} />);
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });
    const [, , opts] = (exportImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      string,
      { approvedOnly: boolean },
    ];
    expect(opts.approvedOnly).toBe(true);
  });

  it("passes approvedOnly:false to exportImpl when checkbox is explicitly unchecked", async () => {
    const user = userEvent.setup();
    const exportImpl = makeLocalExportFake();
    render(<ExportBar runId="run-scope-off" exportImpl={exportImpl} />);
    await user.click(screen.getByRole("checkbox", { name: /approved only/i }));
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });
    const [, , opts] = (exportImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      string,
      { approvedOnly: boolean },
    ];
    expect(opts.approvedOnly).toBe(false);
  });

  it("hides the 'Approved only' checkbox for TMS adapters", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "jira-issues");
    expect(screen.queryByRole("checkbox", { name: /approved only/i })).not.toBeInTheDocument();
  });

  it("shows the 'Approved only' checkbox again when switching back from TMS to a local adapter", async () => {
    const user = userEvent.setup();
    render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "jira-issues");
    expect(screen.queryByRole("checkbox", { name: /approved only/i })).not.toBeInTheDocument();
    await selectExportAdapter(user, "csv");
    expect(screen.getByRole("checkbox", { name: /approved only/i })).toBeInTheDocument();
  });

  it("clears the omission alert when the operator toggles the 'Approved only' scope", async () => {
    // PR-review follow-up (Codex thread 3772192299): omittedCount belongs to the export
    // whose scope produced it. Before this fix, toggling the scope preserved a stale alert
    // that would claim the newly-selected scope caused the omission — misleading. Now the
    // scope-toggle handler clears result state alongside the scope change.
    const user = userEvent.setup();
    const exportImpl = vi.fn().mockResolvedValue({
      dryRun: false,
      adapter: "csv",
      filename: "run.csv",
      contentType: "text/csv",
      byteLen: 10,
      body: "id\n1",
      omittedByQualityGate: 3,
    }) as unknown as ExportQiRunFn;
    render(<ExportBar runId="run-omit" exportImpl={exportImpl} />);
    // First: run an all-candidate export that surfaces the omission alert.
    await user.click(screen.getByRole("checkbox", { name: /approved only/i }));
    await user.click(screen.getByRole("button", { name: /download/i }));
    await waitFor(() => {
      expect(screen.getByTestId("qi-export-omitted")).toBeInTheDocument();
    });
    // Toggling the scope back MUST clear the alert — the count no longer describes the
    // currently-selected scope.
    await user.click(screen.getByRole("checkbox", { name: /approved only/i }));
    expect(screen.queryByTestId("qi-export-omitted")).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Tests — Issue #723 audit hardening (mutation-proven regression guards)
//
// Closes mutation-blind spots found auditing #723 against its ACs + Stop Conditions:
//   - AC1 names Markdown and plain text explicitly, but only their *option presence* was tested —
//     not that they trigger a real text download (routes to the generic export, not a dry run, not
//     the traceability route).
//   - SC2 ("the QC option must not imply a live write") was only guarded for jira-issues at the
//     API-call level; the quality-center adapter that #723 added had no test proving it sends
//     dryRun:true.
//   - SC1 ("no corrupted binary downloads") was tested with ASCII magic bytes only; nothing pinned
//     full 0–255 byte fidelity or the malformed-base64 error path.
//   - The a11y ACs had no automated axe assertion.
// ---------------------------------------------------------------------------

describe("ExportBar — Issue #723 audit hardening", () => {
  // AC1: Markdown and plain text must download via the text (non-base64, non-traceability) path.
  it.each([
    { adapter: "markdown", filename: "run-001.md", contentType: "text/markdown" },
    { adapter: "plain-text", filename: "run-001.txt", contentType: "text/plain" },
  ])(
    "downloads the '$adapter' format through the text path (dryRun:false, success shown)",
    async ({ adapter, filename, contentType }) => {
      const user = userEvent.setup();
      const exportImpl = makeLocalExportFake({ filename, contentType, body: "# cases\n\n- TC-1" });
      const traceabilityImpl =
        vi.fn() as unknown as typeof import("@/lib/quality-intelligence-api").exportQiRunTraceability;
      render(
        <ExportBar runId="run-001" exportImpl={exportImpl} traceabilityImpl={traceabilityImpl} />,
      );

      await selectExportAdapter(user, adapter);
      await user.click(screen.getByRole("button", { name: /download/i }));

      await waitFor(() => {
        expect(exportImpl).toHaveBeenCalledOnce();
      });
      const [, calledAdapter, opts] = (exportImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        string,
        { dryRun: boolean },
      ];
      // Routed to the generic export (not the traceability route) with the right id and not a dry run.
      expect(calledAdapter).toBe(adapter);
      expect(opts.dryRun).toBe(false);
      expect(traceabilityImpl).not.toHaveBeenCalled();
      expect(await screen.findByTestId("qi-export-success")).toHaveTextContent(filename);
    },
  );

  // SC2: the Quality Center adapter must run a dry-run preview — never a live (non-dry-run) write.
  it("calls exportImpl with dryRun:true for the quality-center adapter (SC2 — no live write)", async () => {
    const user = userEvent.setup();
    const exportImpl = makeTmsPreviewFake("0 test cases would be written to Quality Center.");
    render(<ExportBar runId="run-qc" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "quality-center");
    await user.click(screen.getByRole("button", { name: /preview/i }));

    await waitFor(() => {
      expect(exportImpl).toHaveBeenCalledOnce();
    });
    const [calledRunId, calledAdapter, opts] = (exportImpl as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, string, { dryRun: boolean }];
    expect(calledRunId).toBe("run-qc");
    expect(calledAdapter).toBe("quality-center");
    expect(opts.dryRun).toBe(true);
  });

  // SC1: a malformed base64 binary body (truncated/corrupted response) must surface an error — not
  // crash with an unhandled rejection nor silently "succeed" with a corrupt file.
  it("surfaces qi-export-error when a base64 binary body is malformed (SC1 robustness)", async () => {
    const user = userEvent.setup();
    const exportImpl = vi.fn().mockResolvedValue({
      dryRun: false,
      adapter: "pdf",
      filename: "run-001.pdf",
      contentType: "application/pdf",
      byteLen: 0,
      encoding: "base64",
      body: "@@@not-valid-base64@@@",
    }) as unknown as typeof import("@/lib/quality-intelligence-api").exportQiRun;
    render(<ExportBar runId="run-001" exportImpl={exportImpl} />);

    await selectExportAdapter(user, "pdf");
    await user.click(screen.getByRole("button", { name: /download/i }));

    await waitFor(() => {
      expect(screen.getByTestId("qi-export-error")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("qi-export-success")).not.toBeInTheDocument();
  });

  // SC1: the base64 -> byte decode must preserve the FULL 0–255 range. The existing magic-byte tests
  // only exercise ASCII (P, K, %); a high-bit-dropping mutation (e.g. `& 0x7f`) would corrupt real
  // PDFs/ZIPs yet survive those. This pins exact bytes including 0x00, 0x80, 0xfe, 0xff.
  it("decodes base64 binary bodies across the full 0–255 byte range without truncation", async () => {
    const raw = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x7f, 0x80, 0xfe, 0xff]);
    const blobs: Blob[] = [];
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation((b: Blob | MediaSource) => {
        blobs.push(b as Blob);
        return "blob:mock";
      });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const exportImpl = vi.fn().mockResolvedValue({
        dryRun: false,
        adapter: "zip-bundle",
        filename: "run-001.zip",
        contentType: "application/zip",
        byteLen: raw.length,
        encoding: "base64",
        body: btoa(String.fromCharCode(...raw)),
      }) as unknown as typeof import("@/lib/quality-intelligence-api").exportQiRun;
      render(<ExportBar runId="run-001" exportImpl={exportImpl} />);
      await selectExportAdapter(user, "zip-bundle");
      await user.click(screen.getByRole("button", { name: /download/i }));
      await waitFor(() => {
        expect(createSpy).toHaveBeenCalled();
      });
      const bytes = new Uint8Array(await (blobs[0] as Blob).arrayBuffer());
      expect(Array.from(bytes)).toEqual(Array.from(raw));
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  // a11y ACs (#723): "format picker labelled" + "disabled QC option communicates its disabled state
  // accessibly". Automated axe guard for the default (local) state and the quality-center state —
  // the QC case also pins the aria-describedby -> connector-hint reference (no dangling reference).
  it("has no axe violations in the default (local CSV) state", async () => {
    const { container } = render(<ExportBar runId="run-001" />);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no axe violations when the disabled Quality Center option is selected", async () => {
    const user = userEvent.setup();
    const { container } = render(<ExportBar runId="run-001" />);
    await selectExportAdapter(user, "quality-center");
    // The connector hint (the aria-describedby target on the picker) is now rendered.
    expect(screen.getByTestId("qi-export-connector-hint")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});
