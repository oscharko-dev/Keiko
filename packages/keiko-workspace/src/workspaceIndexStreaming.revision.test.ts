import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { detectWorkspaceAt } from "./detect.js";
import { nodeWorkspaceFs } from "./fs.js";
import { DEFAULT_SEARCH_LIMITS, searchText } from "./repoSearch.js";
import { createFileWorkspaceIndexStore, createWorkspaceIndex } from "./workspaceIndex.js";

// The revision a search runs under; undefined means the one the redactor ships with.
const revision = vi.hoisted((): { override: number | undefined } => ({ override: undefined }));
vi.mock("@oscharko-dev/keiko-security/redaction", async (importOriginal) => {
  const original = await importOriginal<typeof import("@oscharko-dev/keiko-security/redaction")>();
  return {
    ...original,
    get CODE_REDACTION_REVISION(): number {
      return revision.override ?? original.CODE_REDACTION_REVISION;
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  revision.override = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

// ADR-0022: a redaction revision leaves every earlier stored text unreachable. Revision 8 stored its
// text before the redactor read the shared list of issuer-prefixed access tokens.
it("reads a file again whose stored text was projected under redaction revision 8", async () => {
  const root = temporary("keiko-index-revision-");
  const runtimeDir = temporary("keiko-index-revision-store-");
  writeFileSync(join(root, "vesper.md"), "The Vesper furnace keeps its temperature.\n");
  const reads = vi.fn(nodeWorkspaceFs.readFileBytes);
  const workspace = detectWorkspaceAt(root, undefined, { scanSourceFilesForLanguages: false });
  const search = async (text: string): Promise<number> => {
    reads.mockClear();
    await searchText(
      { workspace, scopeId: "revision", relativePaths: [] },
      {
        kind: "natural-language",
        text,
        caseSensitive: false,
        maxResults: 20,
        emittedAtMs: 0,
      },
      { ...DEFAULT_SEARCH_LIMITS, maxFilesScanned: null, elapsedMsMax: null },
      {
        fs: { ...nodeWorkspaceFs, readFileBytes: reads },
        nowMs: () => 0,
        workspaceIndex: createWorkspaceIndex(
          createFileWorkspaceIndexStore({ runtimeDir, encryptionKey: Buffer.alloc(32, 7) }),
        ),
      },
    );
    return reads.mock.calls.length;
  };

  revision.override = 8;
  expect(await search("Which temperature does the furnace keep?")).toBeGreaterThan(0);
  expect(await search("Where is the Vesper furnace?")).toBe(0);
  revision.override = undefined;
  expect(await search("What does Vesper keep?")).toBeGreaterThan(0);
});
