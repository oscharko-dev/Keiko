import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EvidenceAtom } from "@oscharko-dev/keiko-contracts/connected-context";
import {
  CONNECTED_FOLDER_TOOL_LIMITS,
  type ConnectedFolderToolFailureReason,
  type ConnectedFolderToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/connected-folder-tool";
import {
  connectedDocumentLines,
  rankConnectedDocumentLines,
  searchScopeDocuments,
  type ConnectedDocumentRead,
  type ConnectedFolderDocuments,
} from "./connectedFolderDocuments.js";
import {
  executeConnectedFolderToolRequest,
  type ConnectedFolderToolOptions,
} from "./connectedFolderTool.js";
import { detectWorkspaceAt } from "./detect.js";
import { PathDeniedError, WorkspaceReadError } from "./errors.js";
import { nodeWorkspaceFs, type WorkspaceDirEntry, type WorkspaceFs } from "./fs.js";
import type { SearchScope } from "./repoSearch.js";

const LONG_LINES = 500;
const TEXTS: Readonly<Record<string, ConnectedDocumentRead>> = {
  "handbuch.pdf": {
    ok: true,
    text: "Wartungshandbuch Pumpe Nordwind\nDer Betriebsdruck beträgt 7,3 bar.\nÖlwechsel alle 450 Stunden.",
    truncated: false,
  },
  "archiv/lang.pdf": {
    ok: true,
    text: Array.from({ length: LONG_LINES }, (_, index) =>
      index === 480
        ? "Der Schalter Z-88 trennt die Anlage vom Netz."
        : `Abschnitt ${String(index + 1)}: allgemeine Hinweise ohne besondere Angaben zum Werk.`,
    ).join("\n"),
    truncated: false,
  },
  "scan.pdf": { ok: false, reason: "no-text-layer" },
  "kaputt.pdf": { ok: false, reason: "damaged" },
};

let root = "";
let scope: SearchScope;
let reads: string[] = [];

const documents: ConnectedFolderDocuments = {
  extensions: ["pdf"],
  read: (path) => {
    reads.push(path);
    return Promise.resolve(TEXTS[path] ?? { ok: false, reason: "unreadable" });
  },
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-folder-documents-"));
  for (const path of Object.keys(TEXTS)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    // No NUL byte: without the document reader these bytes would pass as plain text.
    writeFileSync(join(root, path), "%PDF-1.4 rohe Bytes mit Betriebsdruck\n%%EOF\n");
  }
  mkdirSync(join(root, "notizen"));
  writeFileSync(join(root, "notizen/druck.txt"), "Der Betriebsdruck wurde am Montag geprüft.\n");
  scope = {
    workspace: { ...detectWorkspaceAt(root), contentRedaction: "preserve" },
    scopeId: "connected-folder-documents-test",
    relativePaths: [],
  };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(
  request: unknown,
  options: ConnectedFolderToolOptions = {},
): Promise<ConnectedFolderToolResult> {
  reads = [];
  return executeConnectedFolderToolRequest(scope, request, { documents, ...options });
}

function read(path: string, startLine = 1, maxLines = 120): Promise<ConnectedFolderToolResult> {
  return run({ view: "read", path, startLine, maxLines });
}

function search(
  query: string,
  extra: Readonly<Record<string, unknown>> = {},
  options: ConnectedFolderToolOptions = {},
): Promise<ConnectedFolderToolResult> {
  return run(
    { view: "search", mode: "keywords", query, directory: "", maxResults: 8, ...extra },
    options,
  );
}

type Success<View extends string> = Extract<
  ConnectedFolderToolResult,
  { readonly ok: true; readonly view: View }
>;

function succeeded<View extends "search" | "read">(
  result: ConnectedFolderToolResult,
  view: View,
): Success<View> {
  if (!result.ok || result.view !== view) {
    throw new Error(`expected a successful ${view}, got ${JSON.stringify(result)}`);
  }
  return result as Success<View>;
}

describe("connected folder tool: reading a document (#4757)", () => {
  it("returns the document's text with document evidence", async () => {
    const atoms: EvidenceAtom[] = [];
    const result = succeeded(
      await run(
        { view: "read", path: "handbuch.pdf", startLine: 1, maxLines: 120 },
        { onExcerpt: (_excerpt, atom) => atoms.push(atom) },
      ),
      "read",
    );
    expect(result.excerpt).toMatchObject({ path: "handbuch.pdf", startLine: 1, endLine: 3 });
    expect(result.excerpt.text).toContain("7,3 bar");
    expect(result.nextStartLine).toBeUndefined();
    expect(atoms).toHaveLength(1);
    expect(atoms[0]).toMatchObject({
      scopePath: "handbuch.pdf",
      lineRange: { startLine: 1, endLine: 3 },
      provenance: { kind: "document-extract", tool: "repo.documentExtract" },
    });
  });

  it("pages through a long document without losing or repeating a line", async () => {
    const lines: string[] = [];
    let startLine = 1;
    for (let page = 0; page < 50; page += 1) {
      const result = succeeded(await read("archiv/lang.pdf", startLine, 200), "read");
      expect(Buffer.byteLength(result.excerpt.text, "utf8")).toBeLessThanOrEqual(
        CONNECTED_FOLDER_TOOL_LIMITS.readBytes,
      );
      lines.push(...result.excerpt.text.split("\n"));
      expect(result.excerpt.endLine).toBe(lines.length);
      if (result.nextStartLine === undefined) break;
      startLine = result.nextStartLine;
    }
    expect(lines).toHaveLength(LONG_LINES);
    expect(lines[480]).toContain("Z-88");
  });

  it.each([
    ["scan.pdf", "no-text-layer"],
    ["kaputt.pdf", "damaged"],
  ] satisfies [string, ConnectedFolderToolFailureReason][])(
    "names why %s cannot be read",
    async (path, reason) => {
      expect(await read(path)).toEqual({ ok: false, reason });
    },
  );

  it("refuses a start line after the last line", async () => {
    expect(await read("handbuch.pdf", 400)).toEqual({ ok: false, reason: "out-of-range" });
  });

  it("never asks the reader for a document outside the connected scope", async () => {
    reads = [];
    const result = await executeConnectedFolderToolRequest(
      { ...scope, relativePaths: ["archiv"] },
      { view: "read", path: "handbuch.pdf", startLine: 1, maxLines: 10 },
      { documents },
    );
    expect(result).toEqual({ ok: false, reason: "scope-denied" });
    expect(reads).toEqual([]);
  });
});

describe("connected folder tool: searching documents (#4757)", () => {
  it("finds a fact deep inside a long document", async () => {
    const result = succeeded(await search("Schalter Z-88"), "search");
    expect(result.hits[0]).toMatchObject({ path: "archiv/lang.pdf" });
    expect(result.hits[0]?.text).toContain("Z-88");
    expect(result.hits[0]?.startLine).toBeLessThanOrEqual(481);
    expect(result.hits[0]?.endLine).toBeGreaterThanOrEqual(481);
  });

  it("returns text files and documents together, never a document's raw bytes", async () => {
    const result = succeeded(await search("Betriebsdruck"), "search");
    const paths = result.hits.map((hit) => hit.path);
    expect(paths).toContain("handbuch.pdf");
    expect(paths).toContain("notizen/druck.txt");
    expect(result.hits.some((hit) => hit.text.includes("%PDF"))).toBe(false);
  });

  it("finds a document by its file name", async () => {
    const result = succeeded(await search("handbuch"), "search");
    expect(result.hits[0]?.path).toBe("handbuch.pdf");
  });

  it("matches a literal query exactly", async () => {
    const found = succeeded(await search("7,3 BAR", { mode: "literal" }), "search");
    expect(found.hits.map((hit) => hit.path)).toEqual(["handbuch.pdf"]);
    const missing = succeeded(await search("bar 7,3", { mode: "literal" }), "search");
    expect(missing.hits).toEqual([]);
  });

  it("searches only the named directory", async () => {
    const result = succeeded(await search("Schalter", { directory: "notizen" }), "search");
    expect(result.hits).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("counts the documents it could not read instead of hiding them", async () => {
    const result = succeeded(await search("Betriebsdruck"), "search");
    expect(result.unreadableDocuments).toBe(2);
  });

  it("stays within the requested number of hits", async () => {
    const result = succeeded(await search("allgemeine Hinweise", { maxResults: 3 }), "search");
    expect(result.hits).toHaveLength(3);
    expect(result.truncated).toBe(true);
  });

  it("leaves a folder without a document reader on the text path", async () => {
    const result = succeeded(await search("Betriebsdruck", {}, { documents: undefined }), "search");
    expect(result.hits.map((hit) => hit.path)).toContain("notizen/druck.txt");
    expect(result.unreadableDocuments).toBe(0);
  });
});

describe("connectedDocumentLines", () => {
  it("splits one unbroken page into bounded lines without losing text", () => {
    const page = Array.from({ length: 900 }, (_, index) => `Wort${String(index)}`).join(" ");
    const lines = connectedDocumentLines(page);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((line) => line.length <= 1023)).toBe(true);
    expect(lines.join("")).toBe(page);
  });

  it("cuts after the last space of the second half of a window, later windows included", () => {
    const early = "a".repeat(100);
    const late = "b".repeat(899);
    const tail = "d".repeat(100);
    const lines = connectedDocumentLines(`${early} ${late} ${early} ${late} ${tail}`);
    expect(lines).toEqual([`${early} ${late} `, `${early} ${late} `, tail]);
    // A space in the first half only is no place to cut.
    expect(connectedDocumentLines(`${early} ${"c".repeat(2000)}`)[0]).toHaveLength(1023);
  });

  // Sixteen million characters without a space. Looking back through the whole text for each of the
  // sixteen thousand cuts takes far longer than the test limit; one window at a time takes a moment.
  it("splits a long document without spaces in time that grows with its length", () => {
    const text = "\u6587".repeat(16 * 1024 * 1024);
    const lines = connectedDocumentLines(text);
    expect(lines).toHaveLength(Math.ceil(text.length / 1023));
    expect(lines.at(-1)).toHaveLength(text.length % 1023);
  });

  it("never cuts a surrogate pair", () => {
    const lines = connectedDocumentLines("😀".repeat(1500));
    expect(lines.join("")).toBe("😀".repeat(1500));
    expect(lines.every((line) => line.length % 2 === 0 && /^\p{Emoji}+$/u.test(line))).toBe(true);
  });
});

describe("connectedDocumentLines on a page without spaces", () => {
  it("looks for a space only inside the line it cuts, however long the page is", () => {
    const search = vi.spyOn(String.prototype, "lastIndexOf");
    try {
      expect(connectedDocumentLines("x".repeat(20_000))).toHaveLength(20);
      const searched = search.mock.contexts.map((text) => String(text).length);
      expect(Math.max(0, ...searched)).toBeLessThanOrEqual(1023);
    } finally {
      search.mockRestore();
    }
  });

  it.each([
    ["the last space of its second half", 1022, 1023],
    ["the first place of its second half", 512, 513],
    ["the bound when the space is in its first half", 511, 1023],
    ["the bound when the space is behind it", 1023, 1023],
  ])("cuts after %s", (_label, space, length) => {
    const page = `${"x".repeat(space)} ${"y".repeat(2000)}`;
    expect(connectedDocumentLines(page)[0]).toHaveLength(length);
  });
});

describe("rankConnectedDocumentLines", () => {
  it("puts the line with the rarer word first", () => {
    const ranked = rankConnectedDocumentLines(
      [
        { path: "a.pdf", lines: ["Pumpe läuft", "Pumpe steht", "Pumpe und Ventil"] },
        { path: "b.pdf", lines: ["Pumpe", "x", "x", "x"] },
      ],
      { mode: "keywords", query: "Pumpe Ventil" },
    );
    expect(ranked[0]).toMatchObject({ path: "a.pdf", line: 3 });
  });

  it("returns nothing for documents without a match", () => {
    expect(
      rankConnectedDocumentLines([{ path: "a.pdf", lines: ["nichts"] }], {
        mode: "keywords",
        query: "Ventil",
      }),
    ).toEqual([]);
  });
});

describe("searchScopeDocuments", () => {
  const request = { mode: "keywords", query: "Betriebsdruck" } as const;
  const control = { nowMs: (): number => 0, deadlineAtMs: 60_000 };

  it("keeps the documents it found when a later directory cannot be listed", async () => {
    const iterate = nodeWorkspaceFs.iterateDirectory;
    if (iterate === undefined) throw new TypeError("streaming port missing");
    const fs: WorkspaceFs = {
      ...nodeWorkspaceFs,
      iterateDirectory: async function* (path): AsyncIterable<WorkspaceDirEntry> {
        if (path.endsWith("notizen")) throw new WorkspaceReadError("controlled failure", "notizen");
        yield* iterate(path);
      },
    };
    // The walk is remembered per reader, so each case brings its own.
    const reader = { ...documents };
    const found = await searchScopeDocuments({ scope, documents: reader, request, fs, control });
    expect(found.ranked[0]?.path).toBe("handbuch.pdf");
    expect(found.incomplete).toBe(true);
    const retried = { scope, documents: reader, request, fs: nodeWorkspaceFs, control };
    expect((await searchScopeDocuments(retried)).incomplete).toBe(false);
  });

  // Windows also spells a folder by its short name (RUNNER~1), which resolves to another path.
  it("finds the documents below a root that is spelled by an alias", async () => {
    const links = mkdtempSync(join(tmpdir(), "keiko-folder-alias-"));
    try {
      const alias = join(links, "alias");
      symlinkSync(scope.workspace.root, alias, "junction");
      const aliased = { ...scope, workspace: { ...scope.workspace, root: alias } };
      const inputs = { documents: { ...documents }, request, fs: nodeWorkspaceFs, control };
      const found = await searchScopeDocuments({ ...inputs, scope: aliased });
      expect(found.ranked[0]?.path).toBe("handbuch.pdf");
      expect(found.incomplete).toBe(false);
    } finally {
      rmSync(links, { recursive: true, force: true });
    }
  });

  it("does not hide any other failure of the walk", async () => {
    const fs: WorkspaceFs = {
      ...nodeWorkspaceFs,
      iterateDirectory: () => {
        throw new PathDeniedError("controlled denial", "notizen");
      },
    };
    await expect(
      searchScopeDocuments({ scope, documents: { ...documents }, request, fs, control }),
    ).rejects.toBeInstanceOf(PathDeniedError);
  });
});
