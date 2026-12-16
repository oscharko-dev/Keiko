// A connected folder whose content is documents (#4757): the automatic retrieval reads its PDF
// files, cites them, says why one could not be used, and leaves code-first folders alone.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  validateConnectedContextPack,
  type ConnectedContextPack,
  type SelectedScope,
} from "@oscharko-dev/keiko-contracts/connected-context";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { runGroundedExploration, type GroundedAnswerer } from "./grounded-orchestrator.js";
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

const CORRELATION = "folder-documents-correlation";
const OP = "search.connected-context.document-details";
const HANDBOOK = textPdf([
  ["Maintenance manual Northwind pump", "The operating pressure is 7.3 bar."],
  ["Change the oil every 450 hours."],
]);
const CONTRACT = textPdf([["Supply contract Birkenfeld", "The notice period is 45 days."]]);

const answerer: GroundedAnswerer = { answer: () => Promise.resolve("answer") };
let root = "";
let sink: BufferedServerLogSink;

function put(relativePath: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(root, relativePath)), { recursive: true });
  writeFileSync(join(root, relativePath), content);
}

async function ask(
  text: string,
  scope: Partial<SelectedScope> = {},
  connection: Pick<SelectedScope, "explicitConnection"> = { explicitConnection: true },
  fs: WorkspaceFs = nodeWorkspaceFs,
): Promise<ConnectedContextPack> {
  const output = await runGroundedExploration(
    {
      workspaceRoot: root,
      scope: {
        schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
        scopeId: "scope-folder-documents",
        workspaceRoot: root,
        kind: "workspace-root",
        relativePaths: [],
        conversationId: undefined,
        connectedAtMs: 1,
        ...connection,
        ...scope,
      },
      query: {
        kind: "natural-language",
        text,
        caseSensitive: false,
        maxResults: 25,
        emittedAtMs: 1,
      },
    },
    { correlationId: CORRELATION, answerer, fs },
  );
  expect(validateConnectedContextPack(output.pack)).toEqual({ ok: true });
  return output.pack;
}

function textOf(pack: ConnectedContextPack, path: string): string {
  return (
    pack.files
      .find((file) => file.scopePath === path)
      ?.excerpts.map((excerpt) => excerpt.content)
      .join("\n") ?? ""
  );
}

function documentLine(): Readonly<Record<string, unknown>> | undefined {
  return sink.events.find((event) => event.op === OP) as
    Readonly<Record<string, unknown>> | undefined;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-folder-pdf-")));
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
});

afterEach(() => {
  resetServerLogger();
  rmSync(root, { recursive: true, force: true });
});

describe("automatic retrieval in a folder of documents (#4757)", () => {
  it.each([
    ["the connected root", {}],
    ["a connected subfolder", { kind: "directory", relativePaths: ["manuals"] }],
  ] satisfies [string, Partial<SelectedScope>][])(
    "answers from the PDF files of %s",
    async (_label, scope) => {
      put("manuals/handbook.pdf", HANDBOOK);
      put("manuals/contract.pdf", CONTRACT);
      const pack = await ask("What is the operating pressure of the pump?", scope);
      expect(textOf(pack, "manuals/handbook.pdf")).toContain("7.3 bar");
      const file = pack.files.find((entry) => entry.scopePath === "manuals/handbook.pdf");
      expect(
        file?.excerpts.every((excerpt) => excerpt.atom.provenance.kind === "document-extract"),
      ).toBe(true);
    },
  );

  it("summarizes a PDF although no word of the question is in it", async () => {
    put("handbook.pdf", HANDBOOK);
    const pack = await ask("Fasse mir die PDF-Datei zusammen.");
    expect(textOf(pack, "handbook.pdf")).toContain("Northwind");
  });

  it("finds a fact on a late page of a long PDF", async () => {
    const filler = Array.from(
      { length: 40 },
      (_, index) => `Section ${String(index)}: general remarks about the plant without any value.`,
    );
    const pages = Array.from({ length: 60 }, (_, index) =>
      index === 54 ? ["Switch Z-88 disconnects the plant from the mains.", ...filler] : filler,
    );
    put("plant.pdf", textPdf(pages));
    const pack = await ask("What does switch Z-88 disconnect?");
    expect(textOf(pack, "plant.pdf")).toContain("Switch Z-88 disconnects the plant");
    expect(pack.uncertainty.some((marker) => marker.claim.includes("truncated"))).toBe(true);
  });

  it.each([
    ["inside a folder", {}],
    ["connected as a file", { kind: "files", relativePaths: ["report.pdf"] }],
  ] satisfies [string, Partial<SelectedScope>][])(
    "keeps the whole text of a compressed PDF %s, although it is larger than the file",
    async (_label, scope) => {
      const pages = Array.from({ length: 8 }, (_, page) =>
        Array.from(
          { length: 30 },
          (_unused, line) =>
            `Page ${String(page + 1)} line ${String(line)}: remarks about the yearly report of the plant.`,
        ),
      );
      const report = textPdf(pages);
      expect(report.byteLength).toBeLessThan(pages.flat().join("\n").length);
      put("report.pdf", report);
      const text = textOf(await ask("Summarize the PDF.", scope), "report.pdf");
      for (let page = 1; page <= 8; page += 1) {
        expect(text).toContain(`Page ${String(page)} line 29`);
      }
    },
  );

  it("names why documents could not be used and never sends their raw bytes", async () => {
    put("scan.pdf", scannedPdf());
    put("broken.pdf", "%PDF-1.4\nthe operating pressure is written here\n%%EOF\n");
    const pack = await ask("What is the operating pressure?");
    expect(pack.files.flatMap((file) => file.excerpts)).toEqual([]);
    const claims = pack.uncertainty.map((marker) => marker.claim).join("\n");
    expect(claims).toContain("scan.pdf: it has no text layer");
    expect(claims).toContain("broken.pdf: it is damaged");
    expect(documentLine()).toMatchObject({
      correlationId: CORRELATION,
      extra: {
        scopeKind: "workspace-root",
        basis: "documents-lead",
        candidateCount: 2,
        searchedCount: 0,
        usedCount: 0,
        noTextLayerCount: 1,
        damagedCount: 1,
      },
    });
  });

  it("logs counts only, never a file name or content", async () => {
    put("handbook.pdf", HANDBOOK);
    await ask("What is the operating pressure of the pump?");
    const event = sink.events.find((entry) => entry.op === OP);
    if (event === undefined) throw new Error("Expected the document line.");
    const line = formatActivityLogProofLine(event);
    expect(
      expectActivityLogProof("search.connected-context.document-details.line", line),
    ).toMatchObject({
      usedCount: 1,
      selectedCount: 1,
    });
    expect(line).not.toContain("handbook");
    expect(line).not.toContain("pressure");
    expect(line).not.toContain(root);
  });
});

describe("documents beside text files (#4757)", () => {
  beforeEach(() => {
    for (let index = 0; index < 6; index += 1) {
      put(`src/module-${String(index)}.ts`, `export const pumpPressure${String(index)} = 7;\n`);
    }
    put("docs/contract.pdf", CONTRACT);
  });

  it("keeps an unrelated document out of a question the text files answer", async () => {
    const pack = await ask("Where is pumpPressure3 exported?");
    expect(pack.files.map((file) => file.scopePath)).not.toContain("docs/contract.pdf");
    expect(textOf(pack, "src/module-3.ts")).toContain("pumpPressure3");
  });

  it("adds a document that clearly matches the question", async () => {
    const pack = await ask("What is the notice period of the Birkenfeld contract?");
    expect(textOf(pack, "docs/contract.pdf")).toContain("45 days");
  });

  it("reads no document of a folder that was not connected explicitly", async () => {
    const pack = await ask(
      "Where does pumpPressure3 in src/module-3.ts use the Birkenfeld contract?",
      {},
      {},
    );
    expect(textOf(pack, "docs/contract.pdf")).toBe("");
    expect(documentLine()).toBeUndefined();
  });
});

describe("the second look at a folder", () => {
  it("lists no directory again to find the documents the text search walked past", async () => {
    const iterate = nodeWorkspaceFs.iterateDirectory;
    if (iterate === undefined) throw new TypeError("streaming port missing");
    const listings: string[] = [];
    const counting: WorkspaceFs = {
      ...nodeWorkspaceFs,
      iterateDirectory: (path) => {
        listings.push(path);
        return iterate(path);
      },
    };
    const question = "Where does noticePeriod in src/terms.ts use the Birkenfeld contract?";
    put("src/terms.ts", "export const noticePeriod = 1; // Birkenfeld contract\n");
    put("docs/contract.pdf", CONTRACT);
    await ask(question, {}, {}, counting);
    const withoutDocuments = listings.splice(0).filter((path) => path.endsWith("docs")).length;
    const pack = await ask(question, {}, undefined, counting);
    expect(textOf(pack, "docs/contract.pdf")).toContain("45 days");
    expect(withoutDocuments).toBeGreaterThan(0);
    expect(listings.filter((path) => path.endsWith("docs"))).toHaveLength(withoutDocuments);
  });
});
