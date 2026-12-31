// The connected-folder tool on real PDF files (#4757): the model reads and searches their text
// through the shared reader, learns why a file cannot be read, and the activity line says so too.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  createConnectedFolderToolBudget,
  detectWorkspaceAt,
  type SearchScope,
  type WorkspaceFs,
} from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { connectedFolderDocuments } from "./connected-folder-documents.js";
import {
  ConnectedDocumentCache,
  MAX_DOCUMENT_INPUT_BYTES,
  readConnectedDocument,
} from "./connected-document-reader.js";
import {
  CONNECTED_FOLDER_TOOL_TURN_LIMITS,
  createConnectedFolderProvider,
  type ConnectedFolderToolContext,
  type ConnectedFolderToolWindow,
} from "./connectedFolderTool.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { scannedPdf, textPdf } from "../../../tests/support/text-pdf.js";

// The container of a password-protected Office file is a compound binary file, not a ZIP archive.
const ENCRYPTED_OFFICE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);

let root = "";
let sink: BufferedServerLogSink;
let windows: ConnectedFolderToolWindow[] = [];
let diagnostics: ServerDiagnosticRecord[] = [];

function put(relativePath: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(root, relativePath)), { recursive: true });
  writeFileSync(join(root, relativePath), content);
}

function selectedScope(contentRedaction: "preserve" | "redact" = "preserve"): SearchScope {
  return {
    workspace: { ...detectWorkspaceAt(root), contentRedaction },
    scopeId: "folder-documents-test",
    relativePaths: [],
  };
}

async function call(
  args: CatalogJsonObject,
  fs: WorkspaceFs = nodeWorkspaceFs,
): Promise<CatalogJsonObject> {
  const tool = createConnectedFolderProvider<ConnectedFolderToolContext>({
    diagnostics: { record: (record) => diagnostics.push(record) },
  }).tools()[0];
  if (tool === undefined) throw new Error("Expected the folder tool.");
  const scope = selectedScope();
  const result = await tool.execute(args, {
    invocationId: "folder-invocation",
    correlationId: "folder-documents-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    connectedFolder: {
      scope,
      fs,
      budget: createConnectedFolderToolBudget(CONNECTED_FOLDER_TOOL_TURN_LIMITS),
      documents: connectedFolderDocuments(scope, fs),
      recordWindow: (window) => windows.push(window),
    },
  });
  return result.data;
}

function items(data: CatalogJsonObject): readonly CatalogJsonObject[] {
  return data.items as readonly CatalogJsonObject[];
}

function activity(): readonly Record<string, unknown>[] {
  return sink.events
    .filter((event) => event.op === "folder.files.operation")
    .map((event) =>
      expectActivityLogProof("folder.files.operation.line", formatActivityLogProofLine(event)),
    );
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-folder-tool-pdf-")));
  windows = [];
  diagnostics = [];
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  put(
    "handbook.pdf",
    textPdf([["Maintenance manual Northwind pump"], ["The operating pressure is 7.3 bar."]]),
  );
});

afterEach(() => {
  resetServerLogger();
  rmSync(root, { recursive: true, force: true });
});

describe("folder.files on documents (#4757)", () => {
  it("reads a PDF as text the answer may cite", async () => {
    const data = await call({ view: "read", path: "handbook.pdf" });
    expect(data.outcome).toBe("succeeded");
    expect(items(data)[0]?.text).toContain("7.3 bar");
    expect(windows).toHaveLength(1);
    expect(windows[0]?.excerpt.atom.provenance.kind).toBe("document-extract");
  });

  it("finds a word inside a PDF and counts the documents it could not search", async () => {
    put("scan.pdf", scannedPdf());
    const data = await call({ view: "search", query: "operating pressure" });
    expect(items(data)[0]).toMatchObject({ path: "handbook.pdf" });
    expect(data.coverage).toMatchObject({ unreadableDocuments: 1 });
    expect(data.nextStep).toContain("1 document(s) could not be searched");
    expect(activity()).toEqual([
      expect.objectContaining({ view: "search", outcome: "succeeded", unreadableDocumentCount: 1 }),
    ]);
  });

  it.each([
    ["scan.pdf", scannedPdf(), "no-text-layer"],
    ["broken.pdf", "%PDF-1.4\nthe operating pressure\n%%EOF\n", "damaged"],
    ["locked.docx", ENCRYPTED_OFFICE, "encrypted"],
  ] as const)("tells the model why %s cannot be read", async (path, content, reason) => {
    put(path, content);
    const data = await call({ view: "read", path });
    expect(data).toMatchObject({ outcome: "failed", reason });
    expect(data.nextStep).toContain("Tell the person");
    expect(activity()).toEqual([expect.objectContaining({ outcome: "failed", reason })]);
    // The file is the cause, not the tool: no diagnostic failure.
    expect(diagnostics).toEqual([]);
  });

  it("does not claim a password for a protected or old-format Office file", async () => {
    put("locked.docx", ENCRYPTED_OFFICE);
    const data = await call({ view: "read", path: "locked.docx" });
    expect(data.nextStep).toContain(
      "protected (password or certificate) or stored in an old Office format",
    );
    expect(data.nextStep).not.toContain("password-protected");
  });

  it("refuses a document above the input ceiling before reading it", async () => {
    const fs: WorkspaceFs = {
      ...nodeWorkspaceFs,
      stat: (path) => {
        const stat = nodeWorkspaceFs.stat(path);
        return path.endsWith(".pdf") ? { ...stat, size: MAX_DOCUMENT_INPUT_BYTES + 1 } : stat;
      },
      readFileBytes: () => Promise.reject(new Error("must not be read")),
    };
    expect(await call({ view: "read", path: "handbook.pdf" }, fs)).toMatchObject({
      outcome: "failed",
      reason: "too-large",
    });
  });

  it("never reads a denied document", async () => {
    put(".ssh/notes.pdf", textPdf([["private"]]));
    expect(await call({ view: "read", path: ".ssh/notes.pdf" })).toMatchObject({
      outcome: "failed",
      reason: "scope-denied",
    });
  });
});

describe("the shared document reader", () => {
  let cache = new ConnectedDocumentCache();
  let reads = 0;
  const countingFs: WorkspaceFs = {
    ...nodeWorkspaceFs,
    readFileBytes: (...args) => {
      reads += 1;
      return nodeWorkspaceFs.readFileBytes?.(...args) ?? Promise.reject(new Error("no bytes"));
    },
  };

  beforeEach(() => {
    cache = new ConnectedDocumentCache();
    reads = 0;
  });

  function read(
    contentRedaction: "preserve" | "redact" = "preserve",
  ): ReturnType<typeof readConnectedDocument> {
    return readConnectedDocument(
      { searchScope: selectedScope(contentRedaction), fs: countingFs, nowMs: Date.now, cache },
      "handbook.pdf",
    );
  }

  it("parses an unchanged file once per request and a changed file again", async () => {
    const first = await read();
    expect(await read()).toEqual(first);
    expect(reads).toBe(1);
    put("handbook.pdf", textPdf([["A completely different text after the change."]]));
    expect(await read()).toMatchObject({
      ok: true,
      text: expect.stringContaining("completely different") as string,
    });
    expect(reads).toBe(2);
  });

  it("keeps no document text for the next request", async () => {
    await read();
    cache = new ConnectedDocumentCache();
    await read();
    expect(reads).toBe(2);
  });

  it("never serves preserved text to a redacting workspace", async () => {
    put("handbook.pdf", textPdf([["Contact: +49 30 12345678"]]));
    expect(await read()).toMatchObject({
      text: expect.stringContaining("+49 30 12345678") as string,
    });
    expect(JSON.stringify(await read("redact"))).not.toContain("12345678");
  });

  it("drops the oldest text once the request holds too much", () => {
    const half = { ok: true, text: "x".repeat(17 * 1024 * 1024), truncated: false } as const;
    cache.set("first", half);
    cache.set("second", half);
    expect(cache.get("first")).toBeUndefined();
    expect(cache.get("second")).toBe(half);
  });

  it("stops when the caller cancels", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      readConnectedDocument(
        {
          searchScope: selectedScope(),
          fs: nodeWorkspaceFs,
          nowMs: Date.now,
          signal: controller.signal,
        },
        "handbook.pdf",
      ),
    ).rejects.toThrow("cancelled");
  });
});
