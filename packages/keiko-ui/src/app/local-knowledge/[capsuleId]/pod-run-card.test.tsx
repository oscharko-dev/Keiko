import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CapsuleLargeDocumentHealth,
  DocumentId,
  LargeDocumentJobProgress,
} from "@oscharko-dev/keiko-contracts";
import type { CapsuleDetail } from "@/lib/local-knowledge-api";
import { PodRunCard } from "./pod-run-card";

const MIN = 60_000;
const NOW = 100 * MIN;

function doc(overrides: Partial<LargeDocumentJobProgress> = {}): LargeDocumentJobProgress {
  return {
    documentId: "doc-big" as DocumentId,
    safeDisplayName: "Annual report 2025.pdf",
    sizeBytes: 812 * 1024 * 1024,
    strategy: "progressive-pdf",
    phase: "embedding",
    processedPages: 1240,
    totalPages: 1240,
    extractedTextBytes: 1,
    chunkCount: 18_400,
    embeddedChunkCount: 11_420,
    retryCount: 0,
    coverage: "complete",
    resumable: true,
    ...overrides,
  };
}

function detail(
  progress: readonly LargeDocumentJobProgress[],
  documents: { readonly total: number; readonly processed: number } = { total: 5, processed: 2 },
  health: Partial<CapsuleDetail["health"]> = {},
  lifecycleState: CapsuleDetail["capsule"]["lifecycleState"] = "indexing",
): CapsuleDetail {
  return {
    capsule: { lifecycleState },
    health,
    indexingJobs: [
      {
        id: "job-1",
        status: "running",
        startedAt: NOW - 18 * MIN,
        totalDocuments: documents.total,
        processedDocuments: documents.processed,
        failedDocuments: 0,
        skippedDocuments: 0,
      },
    ],
    largeDocumentHealth: { progress } as unknown as CapsuleLargeDocumentHealth,
  } as unknown as CapsuleDetail;
}

describe("PodRunCard (knowledge-pods.html#mock-long)", () => {
  it("shows the documents, the large document's three steps with real counts, and the time", async () => {
    const done = doc({
      documentId: "doc-old" as DocumentId,
      safeDisplayName: "2024.pdf",
      phase: "complete",
    });
    const { container } = render(<PodRunCard detail={detail([doc(), done])} now={NOW} />);
    expect(screen.getByRole("img", { name: "Processing 2 of 5 documents" })).toBeInTheDocument();
    const card = screen.getByTestId("pod-run-document");
    expect(card).toHaveTextContent("Annual report 2025.pdf");
    expect(card).toHaveTextContent("812.0 MB");
    expect(card).toHaveTextContent("Read text1,240 of 1,240 pages");
    expect(card).toHaveTextContent("Split into passages18,400 passages");
    expect(card).toHaveTextContent("Make searchable11,420 of 18,400 · 62 %");
    // A freshly opened page has not watched two minutes: no estimate yet, never seconds.
    expect(screen.getByTestId("pod-run-time")).toHaveTextContent("Running for 18 min");
    expect(screen.getByTestId("pod-run-documents")).toHaveTextContent("2024.pdfDone");
    expect(screen.getByText(/this pod answers no questions yet/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("shows pages read without a total for a checkpoint written before the total was stored", () => {
    const { totalPages: _dropped, ...withoutTotal } = doc({
      phase: "extracting",
      processedPages: 320,
    });
    render(<PodRunCard detail={detail([withoutTotal])} now={NOW} />);
    expect(screen.getByTestId("pod-run-document")).toHaveTextContent("Read text320 pages");
  });

  it("shows staged passages instead of a stalled document counter during a model move", () => {
    const run = detail([]);
    const view = render(
      <PodRunCard detail={{ ...run, replacementProgress: { embedded: 2, total: 7 } }} now={NOW} />,
    );
    expect(screen.getByText("Processing: 2 of 7 passages")).toBeVisible();
    expect(screen.queryByText("Document 3 of 5")).toBeNull();
    view.rerender(<PodRunCard detail={run} now={NOW} />);
    expect(screen.getByText("Document 3 of 5")).toBeVisible();
  });

  it("keeps the document position visible without a large-file checkpoint", () => {
    const view = render(<PodRunCard detail={detail([])} now={NOW} />);
    expect(screen.getByText("Document 3 of 5")).toBeInTheDocument();
    expect(screen.getByTestId("pod-run-time")).toHaveTextContent("Running for 18 min");
    view.rerender(<PodRunCard detail={detail([], { total: 1, processed: 0 })} now={NOW} />);
    expect(screen.getByText("Document 1 of 1")).toBeInTheDocument();
    view.rerender(<PodRunCard detail={detail([], { total: 1, processed: 1 })} now={NOW} />);
    expect(screen.queryByText("Document 1 of 1")).not.toBeInTheDocument();
    view.rerender(<PodRunCard detail={null} now={NOW} />);
    expect(screen.queryByText(/Document .* of/u)).not.toBeInTheDocument();
  });

  it("names the small file being read beside its place in the run (#mock-small-files)", () => {
    const run = { ...detail([]), currentDocumentName: "Offer letter.docx" };
    render(<PodRunCard detail={run} now={NOW} />);
    expect(screen.getByText("Offer letter.docx")).toBeVisible();
    expect(screen.getByText("Document 3 of 5")).toBeVisible();
  });

  it("shows the time and the short note while no large document runs", () => {
    render(<PodRunCard detail={detail([])} now={NOW} />);
    expect(screen.queryByTestId("pod-run-document")).not.toBeInTheDocument();
    expect(screen.getByTestId("pod-run-time")).toHaveTextContent("Running for 18 min");
    expect(screen.getByText(/You can close this window/)).toBeInTheDocument();
    expect(screen.queryByText(/this pod answers no questions yet/)).not.toBeInTheDocument();
  });

  it("shows no running time before the run's own start is read, never a guess", () => {
    render(<PodRunCard detail={null} now={NOW} />);
    expect(screen.queryByTestId("pod-run-time")).not.toBeInTheDocument();
    // Nor whether the pod answers meanwhile.
    expect(screen.queryByText(/You can close this window/)).not.toBeInTheDocument();
  });

  it("says that a pod which is processed again keeps answering", () => {
    render(<PodRunCard detail={detail([], undefined, { answersWhileIndexing: true })} now={NOW} />);
    expect(screen.getByText(/this pod keeps answering/)).toBeInTheDocument();
    expect(screen.queryByText(/answers once it is ready/)).not.toBeInTheDocument();
  });

  it("says both for a large document of a pod that keeps answering", () => {
    const again = detail([doc()], undefined, { answersWhileIndexing: true });
    render(<PodRunCard detail={again} now={NOW} />);
    const note = screen.getByText(/this pod keeps answering/);
    expect(note).toHaveTextContent(/you continue from this point next time/);
  });

  // The run checks its model, or waits for another run on the pod, before it touches the index.
  it("says that a pod keeps answering while its admitted run has not begun", () => {
    render(<PodRunCard detail={detail([], undefined, {}, "ready")} now={NOW} />);
    expect(screen.getByText(/this pod keeps answering/)).toBeInTheDocument();
  });
});

describe("PodRunCard — one large document", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("has no 0-of-1 documents bar and shows the estimate from the document's own step", () => {
    // The 13-minute run of 2026-12-18: one document, Make searchable advancing in batches of 64
    // every 90 seconds. The page polls every two seconds; each poll is a new detail object.
    vi.useFakeTimers({ toFake: ["Date"] });
    const one = { total: 1, processed: 0 };
    const start = NOW;
    const at = (ms: number): CapsuleDetail => {
      vi.setSystemTime(start + ms);
      const embedded = 64 * Math.floor((ms + 20_000) / 90_000);
      return detail([doc({ chunkCount: 12_800, embeddedChunkCount: embedded })], one);
    };
    const { rerender } = render(<PodRunCard detail={at(0)} now={start} />);
    expect(screen.queryByRole("img", { name: /of 1 documents/u })).not.toBeInTheDocument();
    expect(screen.getByTestId("pod-run-time")).not.toHaveTextContent("left");
    for (let ms = 2_000; ms <= 17 * MIN; ms += 2_000) {
      rerender(<PodRunCard detail={at(ms)} now={start + ms} />);
    }
    // 704 of 12,800 after 17 minutes: 5.5 %, a steady batch rate, about 4.7 hours left: "5 h".
    expect(screen.getByTestId("pod-run-time")).toHaveTextContent(/about 5 h left$/u);
  });
});
