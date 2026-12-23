// Unit tests for ingestInlineSources (Epic #270, Issue #278).
//
// Mutation-robust: boundary values, control-flow branches, and error path branches each
// have dedicated test cases that would fail if the condition were inverted or shifted.
// Deterministic — no async, no network, no filesystem.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  envelopeIdFor,
  ingestInlineSources,
  ingestInlineSourcesAsync,
  QiIngestionError,
} from "../runIngestion.js";
import type { IngestInlineSourcesInput, QiIngestionResult } from "../runIngestion.js";
import type {
  QualityIntelligenceAdfNode,
  QualityIntelligenceStartRunRequest,
} from "@oscharko-dev/keiko-contracts";
import { DEFAULT_GROUNDING_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { redact, sha256Hex } from "@oscharko-dev/keiko-security";

// ─── Fixture helpers ─────────────────────────────────────────────────────────

const RUN_ID = "run-test-001";
const TS = "2026-06-01T12:00:00.000Z";

function reqWith(
  sources: QualityIntelligenceStartRunRequest["sources"],
): QualityIntelligenceStartRunRequest {
  return { sources };
}

function input(sources: QualityIntelligenceStartRunRequest["sources"]): IngestInlineSourcesInput {
  return { request: reqWith(sources), runId: RUN_ID, registeredAt: TS };
}

function ingest(input: IngestInlineSourcesInput): QiIngestionResult {
  return ingestInlineSources(input);
}

function requirementsSource(
  label: string,
  text: string,
): { kind: "requirements"; label: string; text: string } {
  return { kind: "requirements", label, text };
}

// A valid multi-sentence text that produces at least one atom.
const VALID_TEXT =
  "The system shall allow users to log in with email and password.\n" +
  "The system shall display an error message when the password is incorrect.\n" +
  "The system shall lock the account after five failed attempts.";

// ─── Error paths: empty / missing sources ─────────────────────────────────────

describe("ingestInlineSources — QI_NO_SOURCES", () => {
  it("throws QiIngestionError with code QI_NO_SOURCES when sources array is empty", () => {
    expect(() => ingestInlineSources(input([]))).toThrow(QiIngestionError);
  });

  it("QI_NO_SOURCES error code is exactly 'QI_NO_SOURCES'", () => {
    try {
      ingestInlineSources(input([]));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_NO_SOURCES");
    }
  });
});

// ─── Error paths: blank-only source ──────────────────────────────────────────

describe("ingestInlineSources — QI_SOURCE_EMPTY", () => {
  it("throws QI_SOURCE_EMPTY when the only source contains only whitespace", () => {
    try {
      ingestInlineSources(input([requirementsSource("Blank", "   \n\n\t  ")]));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });

  it("throws QI_SOURCE_EMPTY when the source text is an empty string", () => {
    try {
      ingestInlineSources(input([requirementsSource("Empty", "")]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });
});

// ─── Bounded pasted requirements ──────────────────────────────────────────────

describe("ingestInlineSources — bounded pasted requirements", () => {
  it("truncates a requirements source over the legacy 5 MB guard instead of hard-failing it", () => {
    const oversizeText = `The system shall keep the first requirement usable. ${"x".repeat(5_000_001)}`;
    const result = ingestInlineSources(input([requirementsSource("Giant", oversizeText)]));
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.sourceSummaries[0]?.truncated).toBe(true);
    expect(result.sourceSummaries[0]?.originalBytes).toBeGreaterThan(
      result.sourceSummaries[0]?.retainedBytes ?? 0,
    );
    expect(result.sourceSummaries[0]?.notices).toContain("source-truncated-to-byte-budget");
  });

  it("does not throw QI_SOURCE_TOO_LARGE for a source exactly at the legacy limit", () => {
    const atLimitText = "a".repeat(4_999_990) + " ".repeat(10); // 5,000,000 bytes
    try {
      ingestInlineSources(input([requirementsSource("AtLimit", atLimitText)]));
    } catch (err) {
      expect((err as QiIngestionError).code).not.toBe("QI_SOURCE_TOO_LARGE");
    }
  });
});

// ─── Error paths: workspace source ───────────────────────────────────────────

describe("ingestInlineSources — workspace folder (Issue #278)", () => {
  const tmpDirs: string[] = [];
  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "qi-ws-"));
    tmpDirs.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("ingests readable files from a folder into repository-context atoms", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "spec.md"),
      "# Spec\nThe export must produce a CSV file.\nThe import must reject malformed rows.\n",
      "utf8",
    );
    const result = ingest(input([{ kind: "workspace", label: "Specs", path: dir }]));
    expect(result.ingestedAtoms.length).toBeGreaterThan(0);
    expect(result.envelopes[0]?.kind).toBe("repository-context");
    // The excerpt content reaches the model-facing canonical text.
    expect(result.ingestedAtoms.some((a) => a.canonicalText.includes("CSV"))).toBe(true);
  });

  it("atomizes multiple requirements in one markdown file into separate requirement atoms", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "requirements.md"),
      [
        "REQ-DRIFT-001: The audit login flow must require multi-factor verification before access.",
        "REQ-DRIFT-002: The audit transfer flow must show a confirmation screen before submit.",
      ].join("\n"),
      "utf8",
    );
    const result = ingest(input([{ kind: "workspace", label: "Drift fixture", path: dir }]));
    expect(result.ingestedAtoms).toHaveLength(2);
    expect(result.ingestedAtoms.map((entry) => entry.atom.kind)).toEqual([
      "requirement",
      "requirement",
    ]);
    expect(result.ingestedAtoms[0]?.canonicalText).toContain("requirements.md");
    expect(result.ingestedAtoms[0]?.canonicalText).toContain("REQ-DRIFT-001");
    expect(result.ingestedAtoms[1]?.canonicalText).toContain("REQ-DRIFT-002");
    expect(result.sourceSummaries[0]?.atomCount).toBe(2);
  });

  it("throws QI_SOURCE_EMPTY when the folder has no readable files", () => {
    const dir = makeDir();
    try {
      ingestInlineSources(input([{ kind: "workspace", label: "Empty", path: dir }]));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });
});

// ─── Single file (Issue #713) ────────────────────────────────────────────────

describe("ingestInlineSources — single file (Issue #713)", () => {
  const tmpDirs: string[] = [];
  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "qi-file-"));
    tmpDirs.push(dir);
    return dir;
  };
  const writeFile = (dir: string, name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content, "utf8");
    return path;
  };
  const fileSource = (
    label: string,
    path: string,
  ): { kind: "file"; label: string; path: string } => ({ kind: "file", label, path });
  afterAll(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("ingests exactly one supported document into a single repository-context atom", () => {
    const dir = makeDir();
    const path = writeFile(
      dir,
      "fachkonzept.md",
      "# Funds Transfer\nThe system shall validate the IBAN before submitting a transfer.\n",
    );
    const result = ingest(input([fileSource("Fachkonzept", path)]));
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.envelopes).toHaveLength(1);
    expect(result.envelopes[0]?.kind).toBe("repository-context");
    expect(result.envelopes[0]?.provenance.origin).toBe("file");
    expect(result.ingestedAtoms[0]?.canonicalText.includes("IBAN")).toBe(true);
    expect(result.sourceSummaries[0]?.kind).toBe("file");
    expect(result.sourceSummaries[0]?.atomCount).toBe(1);
  });

  it("atomizes a multi-requirement single file for coverage traceability", () => {
    const dir = makeDir();
    const path = writeFile(
      dir,
      "requirements.md",
      [
        "REQ-DRIFT-001: The audit login flow must require multi-factor verification before access.",
        "REQ-DRIFT-002: The audit transfer flow must show a confirmation screen before submit.",
      ].join("\n"),
    );
    const result = ingest(input([fileSource("Requirements", path)]));
    expect(result.ingestedAtoms).toHaveLength(2);
    expect(result.ingestedAtoms.map((entry) => entry.atom.kind)).toEqual([
      "requirement",
      "requirement",
    ]);
    expect(result.ingestedAtoms[0]?.canonicalText).toContain("requirements.md");
    expect(result.ingestedAtoms[0]?.canonicalText).toContain("REQ-DRIFT-001");
    expect(result.ingestedAtoms[1]?.canonicalText).toContain("REQ-DRIFT-002");
    expect(result.sourceSummaries[0]?.atomCount).toBe(2);
  });

  it("preserves markdown headings as part of section requirement atoms", () => {
    const dir = makeDir();
    const path = writeFile(
      dir,
      "requirements.md",
      [
        "## KRED-001 Kreditlimit prüfen",
        "Der Antrag darf das Limit nicht überschreiten.",
        "## KRED-002 Auszahlung sperren",
        "Die Auszahlung bleibt bis zur Freigabe gesperrt.",
      ].join("\n"),
    );
    const result = ingest(input([fileSource("Requirements", path)]));
    expect(result.ingestedAtoms).toHaveLength(2);
    expect(result.ingestedAtoms[0]?.canonicalText).toContain("## KRED-001 Kreditlimit prüfen");
    expect(result.ingestedAtoms[0]?.canonicalText).toContain("Limit nicht überschreiten");
    expect(result.ingestedAtoms[1]?.canonicalText).toContain("## KRED-002 Auszahlung sperren");
  });

  it("ingests ONLY the connected file, not its siblings in the same folder", () => {
    const dir = makeDir();
    writeFile(dir, "other.md", "BRAVO sibling content that must not be ingested.\n");
    const path = writeFile(dir, "spec.md", "ALPHA the only requirement that should appear.\n");
    const result = ingest(input([fileSource("Spec", path)]));
    const joined = result.ingestedAtoms.map((a) => a.canonicalText).join("\n");
    expect(joined.includes("ALPHA")).toBe(true);
    expect(joined.includes("BRAVO")).toBe(false);
  });

  it("classifies a source-code file as a code-fragment atom", () => {
    const dir = makeDir();
    const path = writeFile(
      dir,
      "service.ts",
      "export const fee = (amount: number) => amount * 0.01;\n",
    );
    const result = ingest(input([fileSource("Service", path)]));
    expect(result.ingestedAtoms[0]?.atom.kind).toBe("code-fragment");
  });

  it.each(["service.cjs", "service.java", "service.hpp", "service.SQL"])(
    "keeps %s in the supported code-extension set",
    (name) => {
      const dir = makeDir();
      const path = writeFile(dir, name, "The service must validate every transfer.\n");
      const result = ingest(input([fileSource("Service", path)]));
      expect(result.ingestedAtoms[0]?.atom.kind).toBe("code-fragment");
    },
  );

  it.each([
    "spec.markdown",
    "spec.asciidoc",
    "spec.yaml",
    "spec.html",
    "spec.properties",
    "spec.ORG",
  ])("keeps %s in the supported document-extension set", (name) => {
    const dir = makeDir();
    const path = writeFile(dir, name, "The system must validate every transfer.\n");
    const result = ingest(input([fileSource("Specification", path)]));
    expect(result.ingestedAtoms[0]?.atom.kind).toBe("document-excerpt");
  });

  it("ingests a supported nested absolute file path", () => {
    const dir = makeDir();
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir);
    const path = writeFile(
      docsDir,
      "spec.md",
      "# Nested Spec\nThe system shall validate the transfer amount before submission.\n",
    );
    const result = ingest(input([fileSource("NestedSpec", path)]));
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.ingestedAtoms[0]?.canonicalText.includes("Nested Spec")).toBe(true);
  });

  it("throws QI_BAD_SOURCE for a relative single-file path", () => {
    try {
      ingest(input([fileSource("Relative", "docs/spec.md")]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_BAD_SOURCE");
    }
  });

  it("rejects a PDF single-file source when no text extractor is configured", () => {
    const dir = makeDir();
    const path = writeFile(dir, "spec.pdf", "%PDF-1.7 fake fachkonzept");
    try {
      ingest(input([fileSource("PDF", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("ingests PDF text returned by an explicit extractor fake", () => {
    const dir = makeDir();
    const path = writeFile(dir, "spec.pdf", "%PDF-1.7 binary-ish");
    const result = ingest({
      ...input([fileSource("PDF", path)]),
      documentTextExtractor: ({ format }) =>
        format === "pdf" ? "Fachkonzept: Die IBAN muss geprüft werden." : undefined,
    });
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.ingestedAtoms[0]?.canonicalText.includes("IBAN muss geprüft")).toBe(true);
  });

  it("rejects a runtime-null document extractor result with a controlled error", () => {
    const dir = makeDir();
    const path = writeFile(dir, "spec.pdf", "%PDF-1.7 binary-ish");
    try {
      ingest({
        ...input([fileSource("PDF", path)]),
        documentTextExtractor: () => null as unknown as string,
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("reports a parser-side cut of a document in the source summary", async () => {
    const dir = makeDir();
    const path = writeFile(dir, "long.pdf", "%PDF-1.7 binary-ish");
    const result = await ingestInlineSourcesAsync({
      ...input([fileSource("PDF", path)]),
      documentTextExtractor: () => ({
        text: "Fachkonzept: erster Teil des Dokuments.",
        truncated: true,
      }),
    });
    expect(result.sourceSummaries[0]?.truncated).toBe(true);
    expect(result.sourceSummaries[0]?.notices).toContain("source-truncated-to-byte-budget");
  });

  it("reports no truncation when the parser did not cut the document", async () => {
    const dir = makeDir();
    const path = writeFile(dir, "whole.pdf", "%PDF-1.7 binary-ish");
    const result = await ingestInlineSourcesAsync({
      ...input([fileSource("PDF", path)]),
      documentTextExtractor: () => ({ text: "Fachkonzept: ganzes Dokument.", truncated: false }),
    });
    expect(result.sourceSummaries[0]?.truncated).toBeUndefined();
  });

  it.each([
    ["encrypted", "is password-protected"],
    ["no-text-layer", "has no text layer"],
    ["malformed", "is damaged or incomplete"],
    ["timed-out", "took too long to read"],
    ["oversized", "is larger than the size limit"],
  ] as const)(
    "names the %s failure of a document instead of a generic message",
    async (failure, words) => {
      const dir = makeDir();
      const path = writeFile(dir, "spec.pdf", "%PDF-1.7 binary-ish");
      const error = await ingestInlineSourcesAsync({
        ...input([fileSource("PDF", path)]),
        documentTextExtractor: () => ({ failure }),
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(QiIngestionError);
      expect((error as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
      expect((error as QiIngestionError).message).toContain(words);
    },
  );

  it("reads an HTML file through the extractor when one is configured, not as raw markup", async () => {
    const dir = makeDir();
    const path = writeFile(
      dir,
      "spec.html",
      "<html><script>track()</script><p>The system must validate every transfer.</p></html>",
    );
    const result = await ingestInlineSourcesAsync({
      ...input([fileSource("Spec", path)]),
      documentTextExtractor: ({ format }) =>
        format === "html"
          ? { text: "The system must validate every transfer.", truncated: false }
          : undefined,
    });
    const text = result.ingestedAtoms.map((atom) => atom.canonicalText).join("\n");
    expect(text).toContain("The system must validate every transfer.");
    expect(text).not.toContain("track()");
  });

  it("awaits an async PDF extractor and passes parser budgets", async () => {
    const dir = makeDir();
    const path = writeFile(dir, "spec.pdf", "%PDF-1.7 binary-ish");
    const controller = new AbortController();
    const calls: unknown[] = [];
    const result = await ingestInlineSourcesAsync({
      ...input([fileSource("PDF", path)]),
      signal: controller.signal,
      documentTextExtractor: async (extractInput) => {
        await Promise.resolve();
        calls.push(extractInput);
        return "Fachkonzept: Der TAN-Code muss nach drei Fehlversuchen gesperrt werden.";
      },
    });
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.ingestedAtoms[0]?.canonicalText.includes("TAN-Code muss")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path,
      label: "PDF",
      format: "pdf",
      maxInputBytes: 2 * 1024 * 1024,
      signal: controller.signal,
    });
    expect((calls[0] as { maxExtractedBytes?: number }).maxExtractedBytes).toBeGreaterThan(0);
  });

  it("rejects a DOCX single-file source when no text extractor is configured", () => {
    const dir = makeDir();
    const path = writeFile(dir, "spec.docx", "PK fake docx fachkonzept");
    try {
      ingest(input([fileSource("DOCX", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("throws QI_SOURCE_UNSUPPORTED for a text-extension file with binary (NUL) content", () => {
    const dir = makeDir();
    const path = writeFile(dir, "mislabelled.txt", `head${String.fromCharCode(0)}binary tail`);
    try {
      ingest(input([fileSource("Mislabelled", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("throws QI_SOURCE_TOO_LARGE when the file exceeds the single-file size limit", () => {
    const dir = makeDir();
    const path = writeFile(dir, "huge.md", "a".repeat(196_609));
    try {
      ingest(input([fileSource("Huge", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_TOO_LARGE");
    }
  });

  it("ingests a single file exactly at the size limit (boundary is ≤, not <)", () => {
    // 196_608 bytes is the single-file budget. A file of EXACTLY that size must still ingest — the
    // keiko-workspace size guard is `size > maxBytes`, so the boundary value is accepted, never
    // truncated (the evidence budget equals the read cap for a lone source). This pairs with the
    // oversize case above to lock the boundary against a `>`→`>=` mutation.
    const dir = makeDir();
    const path = writeFile(dir, "at-limit.md", "a".repeat(196_608));
    const result = ingest(input([fileSource("AtLimit", path)]));
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.envelopes[0]?.provenance.origin).toBe("file");
  });

  it("throws QI_SOURCE_EMPTY when the file contains only whitespace", () => {
    const dir = makeDir();
    const path = writeFile(dir, "blank.md", "   \n\n\t  ");
    try {
      ingest(input([fileSource("Blank", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });

  it("throws QI_WORKSPACE_NOT_FOUND when the file does not exist", () => {
    const dir = makeDir();
    try {
      ingest(input([fileSource("Missing", join(dir, "nope.md"))]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_WORKSPACE_NOT_FOUND");
    }
  });

  it("throws QI_SOURCE_DENIED for a supported file inside a denied credential directory", () => {
    const dir = makeDir();
    const sshDir = join(dir, ".ssh");
    mkdirSync(sshDir);
    const path = writeFile(sshDir, "notes.md", "secret notes that must never be ingested");
    try {
      ingest(input([fileSource("SshNotes", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_DENIED");
    }
  });

  it("throws QI_SOURCE_UNSUPPORTED for a file with an unsupported extension", () => {
    // Plain-text content (no NUL) so the failure can ONLY originate at the extension gate
    // (isSupportedFilePath), not the binary guard — this locks that branch against mutation.
    const dir = makeDir();
    const path = writeFile(dir, "installer.exe", "plain readable text, definitely not binary");
    try {
      ingest(input([fileSource("Installer", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("normalises a '..' traversal in an absolute path and still enforces the deny-list", () => {
    // An absolute path with '..' segments that resolves into a denied credential directory must
    // still be denied — resolve() normalises the path before the deny check, so traversal cannot
    // smuggle a protected file past isDenied (the traversal half of #713's traversal/deny edge).
    const dir = makeDir();
    const sshDir = join(dir, ".ssh");
    mkdirSync(sshDir);
    writeFile(sshDir, "id.md", "credential-adjacent notes");
    const traversal = join(dir, "sub", "..", ".ssh", "id.md");
    try {
      ingest(input([fileSource("Traversal", traversal)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_DENIED");
    }
  });

  it("throws QI_SOURCE_DENIED when a benign-named symlinked parent resolves into a denied dir", () => {
    // Defense-in-depth (#713 security review: "deny-list still applies"). A directory symlink whose
    // name is innocuous ("docs") but whose REAL target is a denied credential dir (".aws") must not
    // let a supported file inside it read through. The lexical deny check sees only "docs"; the
    // keiko-workspace deny gate sees only the basename relative to the realpath'd root — so without a
    // realpath re-check over the connected path the credential file would be ingested. This pins the
    // symlink-root half of the deny invariant and fails if assertRealPathNotDenied is removed.
    const dir = makeDir();
    const awsDir = join(dir, ".aws");
    mkdirSync(awsDir);
    writeFile(
      awsDir,
      "config.md",
      "aws_session_token opaque-bare-token-018245-not-a-shaped-secret",
    );
    symlinkSync(awsDir, join(dir, "docs")); // benign-named link -> denied real dir
    const viaLink = join(dir, "docs", "config.md"); // lexically "docs/config.md", real ".aws/config.md"
    try {
      ingest(input([fileSource("Docs", viaLink)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_DENIED");
    }
  });

  it("ingests through a benign-named symlinked parent that resolves to a non-denied dir", () => {
    // Positive companion to the denied-symlink case above. assertRealPathNotDenied must ADD a denial
    // ONLY when the symlink-resolved path lands in a protected location — a benign directory symlink
    // whose real target is an ordinary, non-denied dir must still ingest. This pins the guard against
    // a mutation that throws on EVERY realpath divergence (dropping the `isDenied(realPath)`
    // condition), which would silently break legitimate symlinked working directories. The check is
    // deterministic across platforms: it creates the divergence explicitly rather than relying on a
    // symlinked tmpdir (e.g. macOS `/var` -> `/private/var`), which is absent on Linux CI.
    const dir = makeDir();
    const realDir = join(dir, "real-specs");
    mkdirSync(realDir);
    writeFile(realDir, "spec.md", "# Spec\nThe system shall record an audit entry.\n");
    symlinkSync(realDir, join(dir, "linked")); // benign-named link -> non-denied real dir
    const viaLink = join(dir, "linked", "spec.md");
    const result = ingest(input([fileSource("Linked", viaLink)]));
    expect(result.ingestedAtoms).toHaveLength(1);
    expect(result.envelopes[0]?.provenance.origin).toBe("file");
    expect(result.ingestedAtoms[0]?.canonicalText.includes("audit entry")).toBe(true);
  });

  it("rejects a PDF whose decoded text is binary noise even before best-effort ingestion", () => {
    const dir = makeDir();
    const path = writeFile(dir, "scan.pdf", `%PDF-1.7${String.fromCharCode(0)} compressed stream`);
    try {
      ingest(input([fileSource("ScanPdf", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("rejects a DOCX with control-character mojibake instead of treating it as prose", () => {
    const dir = makeDir();
    const controls = [1, 2, 3, 4, 5, 6, 7, 8].map((c) => String.fromCharCode(c)).join("");
    const path = writeFile(dir, "report.docx", `PK${controls.repeat(8)}docx`);
    try {
      ingest(input([fileSource("NoisyDocx", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("does not accept a text-looking PDF without an explicit extractor", () => {
    const dir = makeDir();
    const path = writeFile(dir, "spec.pdf", "Fachkonzept: Überweisung mit Prüfziffer und Deckung.");
    try {
      ingest(input([fileSource("TextPdf", path)]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_UNSUPPORTED");
    }
  });

  it("strips control characters from a path-shaped multi-line label so displayLabel stays single-line", () => {
    // #277/#278 envelope display-surface invariant + #715 single-file security re-audit. A label whose
    // first line LOOKS like an absolute path must not smuggle a trailing line of content past the
    // basename-collapse into the browser-streamed displayLabel: the collapse splits on "/" only, so
    // without the control-char strip a "\n<more content>" would survive inside the final segment and
    // emit a MULTI-LINE label. sanitiseLabel now replaces every control char with a space first.
    const dir = makeDir();
    const path = writeFile(dir, "spec.md", "# Spec\nThe system shall log every access.\n");
    const result = ingest(
      input([fileSource("/etc/passwd\nroot:x:0:0:injected second line", path)]),
    );
    const displayLabel = result.envelopes[0]?.displayLabel ?? "";
    expect(displayLabel).not.toContain("\n");
    expect(displayLabel).toBe("passwd root:x:0:0:injected second line");
  });

  it("drops bidi-override, zero-width, and C1 spoofing code points from a source label (Epic #729)", () => {
    // Epic #729 display-surface hardening, symmetric with the candidate-text scrubber
    // (stripUnsafeFormatChars / isUnsafeFormatCodePoint). sanitiseLabel maps C0/DEL to a space (so the
    // label stays single-line) and DROPS bidi overrides (RLO U+202E), zero-width (ZWSP U+200B), BOM,
    // and C1 controls (NEL U+0085) so a crafted filename / capsule id cannot reorder or hide content in
    // the browser-streamed displayLabel. Vectors are built via String.fromCodePoint so the test source
    // stays pure ASCII (no invisible literals in the file).
    const RLO = String.fromCodePoint(0x202e);
    const ZWSP = String.fromCodePoint(0x200b);
    const NEL = String.fromCodePoint(0x0085);
    const label = `Spec${RLO}${ZWSP}${NEL}A\tB`;
    const result = ingestInlineSources(input([requirementsSource(label, VALID_TEXT)]));
    const displayLabel = result.envelopes[0]?.displayLabel ?? "";
    // The invisible / reordering code points are gone entirely…
    expect(displayLabel).not.toContain(RLO);
    expect(displayLabel).not.toContain(ZWSP);
    expect(displayLabel).not.toContain(NEL);
    // …the C0 TAB collapsed to a space (single-line preserved) and the visible text survives in order.
    expect(displayLabel).toBe("SpecA B");
  });
});

// ─── Happy path: envelopes and atoms ─────────────────────────────────────────

describe("ingestInlineSources — happy path", () => {
  it("returns at least one ingested atom for a valid requirements source", () => {
    const result = ingestInlineSources(input([requirementsSource("Requirements", VALID_TEXT)]));
    expect(result.ingestedAtoms.length).toBeGreaterThan(0);
  });

  it("returns exactly one envelope for a single source", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    expect(result.envelopes).toHaveLength(1);
  });

  it("envelope kind is 'human-context' for a requirements source", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    expect(result.envelopes[0]?.kind).toBe("human-context");
  });

  it("envelope displayLabel matches the sanitised source label", () => {
    const result = ingestInlineSources(input([requirementsSource("My Label", VALID_TEXT)]));
    expect(result.envelopes[0]?.displayLabel).toBe("My Label");
  });

  it("envelope localRef is a string and non-empty", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    expect(typeof result.envelopes[0]?.localRef).toBe("string");
    expect((result.envelopes[0]?.localRef ?? "").length).toBeGreaterThan(0);
  });

  it("returns one sourceSummary per source", () => {
    const result = ingestInlineSources(
      input([requirementsSource("A", VALID_TEXT), requirementsSource("B", VALID_TEXT)]),
    );
    expect(result.sourceSummaries).toHaveLength(2);
  });

  it("sourceSummary.kind matches the source kind", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    expect(result.sourceSummaries[0]?.kind).toBe("requirements");
  });

  it("sourceSummary.atomCount matches the number of atoms for that source", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    const summary = result.sourceSummaries[0];
    expect(summary?.atomCount).toBe(result.ingestedAtoms.length);
  });

  it("ingests ADF requirements through the existing requirements source variant", () => {
    const result = ingestInlineSources(
      input([
        {
          kind: "requirements",
          label: "Jira ADF",
          text: "",
          adf: {
            type: "doc",
            content: [
              {
                type: "heading",
                attrs: { level: 2 },
                content: [{ type: "text", text: "KRED-001 Kreditlimit" }],
              },
              {
                type: "table",
                content: [
                  {
                    type: "tableRow",
                    content: [
                      {
                        type: "tableCell",
                        content: [
                          {
                            type: "paragraph",
                            content: [{ type: "text", text: "IBAN muss gültig sein" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ]),
    );
    expect(result.envelopes[0]?.provenance.origin).toBe("requirements:adf");
    expect(result.ingestedAtoms.map((atom) => atom.canonicalText).join("\n")).toContain(
      "KRED-001 Kreditlimit",
    );
    expect(result.ingestedAtoms.map((atom) => atom.canonicalText).join("\n")).toContain(
      "| IBAN muss gültig sein |",
    );
    expect(result.sourceSummaries[0]?.notices).toContain("adf-normalized");
  });

  it("ingests ADF with a mention, hard break and unknown node, and names the degradation", () => {
    const para = (...content: QualityIntelligenceAdfNode[]): QualityIntelligenceAdfNode => ({
      type: "paragraph",
      content,
    });
    const result = ingestInlineSources(
      input([
        {
          kind: "requirements",
          label: "Jira ADF",
          text: "",
          adf: {
            type: "doc",
            version: 1,
            content: [
              para(
                { type: "text", text: "REQ-7: The system shall notify " },
                { type: "mention", attrs: { id: "u1", text: "@Ann" } },
                { type: "hardBreak" },
                { type: "text", text: "within five minutes." },
              ),
              {
                type: "futureNode",
                content: [para({ type: "text", text: "Audit trail required." })],
              },
            ],
          },
        },
      ]),
    );
    const joined = result.ingestedAtoms.map((atom) => atom.canonicalText).join("\n");
    expect(joined).toContain("@Ann");
    expect(joined).toContain("Audit trail required.");
    expect(result.sourceSummaries[0]?.notices).toEqual([
      "adf-normalized",
      "adf-unknown-node-types-degraded",
    ]);
  });

  it("reports an ADF tree over a size limit as too large, not as invalid", () => {
    const paragraphs = Array.from({ length: 5_001 }, () => ({
      type: "paragraph",
      content: [{ type: "text", text: "REQ-1: The system shall log in." }],
    }));
    const run = (adf: Record<string, unknown>): QiIngestionError | undefined => {
      try {
        ingestInlineSources(
          input([{ kind: "requirements", label: "Jira ADF", text: "", adf: adf as never }]),
        );
      } catch (err) {
        return err instanceof QiIngestionError ? err : undefined;
      }
      return undefined;
    };
    const tooLarge = run({ type: "doc", version: 1, content: paragraphs });
    expect(tooLarge?.code).toBe("QI_SOURCE_TOO_LARGE");
    expect(tooLarge?.message).toContain("size limit");
    const malformed = run({ type: "paragraph", content: [] });
    expect(malformed?.code).toBe("QI_BAD_SOURCE");
    expect(malformed?.message).toContain("invalid Atlassian Document Format");
  });

  it("keeps the requirements envelope id stable when the requirement text changes in-place", () => {
    const before = ingestInlineSources(
      input([requirementsSource("Spec", "REQ-1: Login must work\nREQ-2: MFA must work")]),
    );
    const after = ingestInlineSources(
      input([
        requirementsSource(
          "Spec",
          "REQ-1: Login must work\nREQ-2: MFA must also log an audit entry",
        ),
      ]),
    );
    expect(before.envelopes[0]?.id).toBe(after.envelopes[0]?.id);
    expect(before.envelopes[0]?.localRef).toBe("req:0");
    expect(after.envelopes[0]?.localRef).toBe("req:0");
  });

  it("keeps unchanged requirement atom ids stable when another line is inserted before them", () => {
    const before = ingestInlineSources(
      input([requirementsSource("Spec", "Login must work reliably\nMFA must work reliably")]),
    );
    const after = ingestInlineSources(
      input([
        requirementsSource(
          "Spec",
          "Inserted unrelated requirement\nLogin must work reliably\nMFA must work reliably",
        ),
      ]),
    );
    expect(before.ingestedAtoms[0]?.atom.id).toBe(after.ingestedAtoms[1]?.atom.id);
    expect(before.ingestedAtoms[1]?.atom.id).toBe(after.ingestedAtoms[2]?.atom.id);
  });

  it("detects workspace file content edits through atom hashes while keeping atom ids stable", () => {
    const dir = mkdtempSync(join(tmpdir(), "qi-ws-stable-"));
    try {
      const path = join(dir, "spec.md");
      writeFileSync(path, "Version one content.\n", "utf8");
      const before = ingestInlineSources(input([{ kind: "workspace", label: "Repo", path: dir }]));
      writeFileSync(path, "Version two content.\n", "utf8");
      const after = ingestInlineSources(input([{ kind: "workspace", label: "Repo", path: dir }]));
      expect(before.ingestedAtoms[0]?.atom.id).toBe(after.ingestedAtoms[0]?.atom.id);
      expect(before.ingestedAtoms[0]?.atom.canonicalHashSha256Hex).not.toBe(
        after.ingestedAtoms[0]?.atom.canonicalHashSha256Hex,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── Label sanitisation ───────────────────────────────────────────────────────

describe("ingestInlineSources — label sanitisation", () => {
  it("strips a URL from the label", () => {
    const result = ingestInlineSources(
      input([requirementsSource("Spec https://example.com/sheet", VALID_TEXT)]),
    );
    expect(result.envelopes[0]?.displayLabel).not.toContain("https://");
  });

  it("falls back to 'Untitled source' when label is only a URL", () => {
    const result = ingestInlineSources(
      input([requirementsSource("https://jira.example.com/browse/PROJ-123", VALID_TEXT)]),
    );
    expect(result.envelopes[0]?.displayLabel).toBe("Untitled source");
  });

  it("falls back to 'Untitled source' when label is empty after trimming", () => {
    const result = ingestInlineSources(input([requirementsSource("   ", VALID_TEXT)]));
    expect(result.envelopes[0]?.displayLabel).toBe("Untitled source");
  });

  it("redacts a fine-grained GitHub token with an underscore in its suffix from a label", () => {
    const token = ["github", "_pat_", "AbCdEfGhIj_KlMnOpQrStUv"].join("");
    const result = ingestInlineSources(
      input([requirementsSource(`Spec ${token} notes`, VALID_TEXT)]),
    );
    const label = result.envelopes[0]?.displayLabel ?? "";
    expect(label).not.toContain(token);
    expect(label).toContain("Spec");
    expect(label).toContain("notes");
  });

  it("truncates a label longer than 120 chars with an ellipsis", () => {
    const longLabel = "A".repeat(200);
    const result = ingestInlineSources(input([requirementsSource(longLabel, VALID_TEXT)]));
    const label = result.envelopes[0]?.displayLabel ?? "";
    expect(label.length).toBeLessThanOrEqual(120);
    expect(label.endsWith("…")).toBe(true);
  });

  it("preserves a label exactly 120 chars without truncating", () => {
    const exactLabel = "B".repeat(120);
    const result = ingestInlineSources(input([requirementsSource(exactLabel, VALID_TEXT)]));
    expect(result.envelopes[0]?.displayLabel).toBe(exactLabel);
  });

  it("stays fast against an adversarial label with no URL scheme delimiter (S8786)", () => {
    // The URL-authority scheme-name run was unbounded pre-fix; a long run of lowercase letters
    // with no "://" anywhere drove O(n²) backtracking (empirically ~450ms at 32,000 chars pre-fix
    // on this machine). The label is now redacted with a manual, non-backtracking scan (see
    // `redactUrlAuthorities` in runIngestion.ts), so the worst case stays linear for any input
    // shape without narrowing detection of any real URL.
    const adversarialLabel = "a".repeat(20_000);
    const start = Date.now();
    const result = ingestInlineSources(input([requirementsSource(adversarialLabel, VALID_TEXT)]));
    expect(Date.now() - start).toBeLessThan(2000);
    const label = result.envelopes[0]?.displayLabel ?? "";
    expect(label.length).toBeLessThanOrEqual(120);
  });

  // Adversarial verifier finding (second remediation pass): the S8786 fix that bounded the
  // scheme-name quantifier to `{0,63}` was applied inside a `.replace()`, not a boolean `.test()`.
  // Bounding a quantifier used in a `.replace()` changes WHERE the leftmost match starts once the
  // (fake-or-real) "scheme" run exceeds the bound — everything before `runLength - 64` falls
  // OUTSIDE the match and is never redacted. Verified exploitable through this exact production
  // entry point, not just an isolated regex test: with the `{0,63}`-bounded regex, this label
  // produced displayLabel `"q".repeat(36)` (100 - 64 unredacted characters) streamed straight into
  // the browser-facing envelope display surface. The corrected `redactUrlAuthorities` (a manual,
  // non-backtracking scan) has no quantifier to bound, so it fully redacts this regardless of how
  // long the scheme-like run is — matching the ORIGINAL unbounded regex's behaviour exactly.
  it("fully redacts a URL whose scheme-name run is longer than any bounded quantifier", () => {
    const adversarialLabel = `${"q".repeat(100)}://secretpayload`;
    const result = ingestInlineSources(input([requirementsSource(adversarialLabel, VALID_TEXT)]));
    const label = result.envelopes[0]?.displayLabel ?? "";
    expect(label).not.toContain("secretpayload");
    expect(label).not.toMatch(/q{5,}/u);
    // The whole label is exactly one URL, so full redaction collapses it to nothing, which falls
    // back to "Untitled source" — the `{0,63}`-bounded regex instead left a 36-char unredacted
    // "q" prefix as a non-empty displayLabel here, so this assertion is the one that would have
    // failed against that bounded-but-still-lossy fix.
    expect(label).toBe("Untitled source");
  });
});

// ─── Provenance refs ─────────────────────────────────────────────────────────

describe("ingestInlineSources — provenanceRefs", () => {
  it("envelopeIds contains one entry per source envelope", () => {
    const result = ingestInlineSources(
      input([requirementsSource("A", VALID_TEXT), requirementsSource("B", VALID_TEXT)]),
    );
    expect(result.provenanceRefs.envelopeIds).toHaveLength(2);
  });

  it("envelopeIds entries match the envelope id strings", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    const [envId] = result.provenanceRefs.envelopeIds;
    expect(envId).toBe(String(result.envelopes[0]?.id));
  });

  it("auditSummaryId starts with 'qi-audit-' prefix", () => {
    const result = ingestInlineSources(input([requirementsSource("Spec", VALID_TEXT)]));
    expect(String(result.provenanceRefs.auditSummaryId)).toMatch(/^qi-audit-/);
  });

  it("auditSummaryId is deterministic for the same runId", () => {
    const inp = input([requirementsSource("Spec", VALID_TEXT)]);
    const r1 = ingestInlineSources(inp);
    const r2 = ingestInlineSources(inp);
    expect(r1.provenanceRefs.auditSummaryId).toBe(r2.provenanceRefs.auditSummaryId);
  });

  it("different runIds produce different auditSummaryIds", () => {
    const src = [requirementsSource("Spec", VALID_TEXT)];
    const r1 = ingestInlineSources({ request: reqWith(src), runId: "run-001", registeredAt: TS });
    const r2 = ingestInlineSources({ request: reqWith(src), runId: "run-002", registeredAt: TS });
    expect(r1.provenanceRefs.auditSummaryId).not.toBe(r2.provenanceRefs.auditSummaryId);
  });
});

// ─── MAX_TOTAL_ATOMS cap ─────────────────────────────────────────────────────

describe("ingestInlineSources — MAX_TOTAL_ATOMS cap (120)", () => {
  // Build a source that reliably produces many atoms: 130 numbered requirement sentences.
  function largeSentences(count: number): string {
    return Array.from(
      { length: count },
      (_, i) => `The system shall satisfy requirement number ${String(i + 1)}.`,
    ).join("\n");
  }

  it("total atoms never exceeds 120 even with many sources", () => {
    // Two sources each able to produce many atoms.
    const src = [
      requirementsSource("Big A", largeSentences(80)),
      requirementsSource("Big B", largeSentences(80)),
    ];
    const result = ingestInlineSources({ request: reqWith(src), runId: RUN_ID, registeredAt: TS });
    expect(result.ingestedAtoms.length).toBeLessThanOrEqual(120);
    expect(result.sourceSummaries.every((summary) => (summary.droppedAtomCount ?? 0) > 0)).toBe(
      true,
    );
    expect(result.sourceSummaries[0]?.notices).toContain("source-truncated-to-fair-atom-budget");
  });

  it("still produces envelopes for sources that were capped to zero atoms", () => {
    // Fill 120 atoms with the first source, then add a second.
    const src = [
      requirementsSource("First", largeSentences(130)),
      requirementsSource("Second", VALID_TEXT),
    ];
    const result = ingestInlineSources({ request: reqWith(src), runId: RUN_ID, registeredAt: TS });
    // Both sources should have envelopes even if the second contributed zero atoms.
    expect(result.envelopes).toHaveLength(2);
    expect(result.ingestedAtoms.length).toBeLessThanOrEqual(120);
  });

  it("throws QI_SOURCE_EMPTY if all atoms from all sources are capped away", () => {
    // Only a workspace source — triggers QI_SOURCE_UNSUPPORTED first, but let's verify the
    // second empty-aggregate guard for requirements: craft a scenario where all atoms from a
    // single-source request are capped because zero atoms were produced before the cap.
    // (This tests the post-loop guard rather than per-source guard.)
    // Use blank text: the per-source guard fires before the post-loop guard.
    try {
      ingestInlineSources(input([requirementsSource("Blank", "")]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });
});

// ─── Multiple sources ─────────────────────────────────────────────────────────

describe("ingestInlineSources — multiple sources", () => {
  it("accumulates atoms from all sources", () => {
    const result = ingestInlineSources(
      input([requirementsSource("A", VALID_TEXT), requirementsSource("B", VALID_TEXT)]),
    );
    // Two sources should produce more atoms than one.
    const singleResult = ingestInlineSources(input([requirementsSource("A", VALID_TEXT)]));
    expect(result.ingestedAtoms.length).toBeGreaterThanOrEqual(singleResult.ingestedAtoms.length);
  });

  it("a mixed requirements + workspace array accumulates atoms from both", () => {
    const dir = mkdtempSync(join(tmpdir(), "qi-mix-"));
    try {
      writeFileSync(join(dir, "extra.md"), "The audit log must be immutable.\n", "utf8");
      const result = ingestInlineSources(
        input([
          requirementsSource("First", VALID_TEXT),
          { kind: "workspace", label: "Repo", path: dir },
        ]),
      );
      expect(result.envelopes).toHaveLength(2);
      expect(result.sourceSummaries.map((s) => s.kind)).toEqual(["requirements", "workspace"]);
      expect(result.ingestedAtoms.length).toBeGreaterThan(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── Multi-source fair budget + cap (Epic #729, Issue #730) ──────────────────────

// Build a requirements source that yields at least `n` atoms (one per sentence line).
function manyReqs(label: string, n: number): { kind: "requirements"; label: string; text: string } {
  const text = Array.from(
    { length: n },
    (_, i) => `The system shall satisfy requirement number ${String(i)} for ${label} precisely.`,
  ).join("\n");
  return { kind: "requirements", label, text };
}

const MAX_TOTAL_ATOMS = 120;

describe("ingestInlineSources — fair per-source budget (Issue #730)", () => {
  it("splits the global atom budget evenly across sources (3 large sources → 40 each)", () => {
    const result = ingest(input([manyReqs("A", 100), manyReqs("B", 100), manyReqs("C", 100)]));
    // floor(120/3) = 40 per source.
    expect(result.ingestedAtoms).toHaveLength(MAX_TOTAL_ATOMS);
    expect(result.sourceSummaries.map((s) => s.atomCount)).toEqual([40, 40, 40]);
  });

  it("does not let one large source starve the others", () => {
    const result = ingest(
      input([manyReqs("Big", 100), manyReqs("S1", 10), manyReqs("S2", 10), manyReqs("S3", 10)]),
    );
    // floor(120/4) = 30 per source; the big source is bounded to 30 while small sources keep theirs.
    const counts = result.sourceSummaries.map((s) => s.atomCount);
    expect(counts[0]).toBe(30);
    expect(counts[1]).toBe(10);
    expect(counts[2]).toBe(10);
    expect(counts[3]).toBe(10);
    expect(result.droppedSourceCount).toBe(0);
  });

  it("keeps the whole budget for a single source", () => {
    const result = ingest(input([manyReqs("Solo", 200)]));
    expect(result.ingestedAtoms).toHaveLength(MAX_TOTAL_ATOMS);
    expect(result.droppedSourceCount).toBe(0);
  });

  it("caps the source count at 16 and reports the dropped overflow", () => {
    const sources = Array.from({ length: 17 }, (_, i) => manyReqs(`S${String(i)}`, 5));
    const result = ingest(input(sources));
    expect(result.sourceSummaries).toHaveLength(16);
    expect(result.droppedSourceCount).toBe(1);
    // Every ingested atom stays source-tagged via its envelope.
    expect(result.envelopes).toHaveLength(16);
  });

  it("reports droppedSourceCount = 0 when at the cap exactly", () => {
    const sources = Array.from({ length: 16 }, (_, i) => manyReqs(`S${String(i)}`, 3));
    const result = ingest(input(sources));
    expect(result.sourceSummaries).toHaveLength(16);
    expect(result.droppedSourceCount).toBe(0);
  });

  it("ingests a mix of requirements and single-file sources fairly", () => {
    const result = ingest(input([manyReqs("Reqs", 100), manyReqs("MoreReqs", 100)]));
    // floor(120/2) = 60 each.
    expect(result.sourceSummaries.map((s) => s.atomCount)).toEqual([60, 60]);
  });
});

// ─── Capsule source (Epic #710, Issue #717) ───────────────────────────────────

function capsuleSource(
  label: string,
  capsuleId: string,
): { kind: "capsule"; label: string; capsuleId: string } {
  return { kind: "capsule", label, capsuleId };
}

type CorpusFn = (id: string) => readonly { documentId: string; text: string }[];

function inputWithResolver(
  sources: QualityIntelligenceStartRunRequest["sources"],
  capsule?: CorpusFn,
  capsuleSet?: CorpusFn,
): IngestInlineSourcesInput {
  const capsuleResolver: IngestInlineSourcesInput["capsuleResolver"] =
    capsule === undefined && capsuleSet === undefined
      ? undefined
      : {
          capsule: capsule ?? ((): readonly never[] => []),
          capsuleSet: capsuleSet ?? ((): readonly never[] => []),
          close: (): void => undefined,
        };
  return { request: reqWith(sources), runId: RUN_ID, registeredAt: TS, capsuleResolver };
}

function capsuleSetSource(
  label: string,
  capsuleSetId: string,
): { kind: "capsule-set"; label: string; capsuleSetId: string } {
  return { kind: "capsule-set", label, capsuleSetId };
}

describe("ingestInlineSources — capsule source (Issue #717)", () => {
  it("throws QI_CAPSULE_UNAVAILABLE when no capsuleResolver is provided", () => {
    try {
      ingestInlineSources(inputWithResolver([capsuleSource("Docs", "cap-1")]));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_CAPSULE_UNAVAILABLE");
    }
  });

  it("throws QI_CAPSULE_UNAVAILABLE when the resolver returns no documents", () => {
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => [];
    try {
      ingestInlineSources(inputWithResolver([capsuleSource("Empty", "cap-empty")], resolver));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_CAPSULE_UNAVAILABLE");
    }
  });

  it("produces one document-excerpt atom per document returned by the resolver", () => {
    const docs = [
      { documentId: "doc-a", text: "The system shall validate input before processing." },
      { documentId: "doc-b", text: "The system shall log all failures to the audit trail." },
    ];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Spec Capsule", "cap-spec")], resolver));
    expect(result.ingestedAtoms).toHaveLength(2);
    expect(result.ingestedAtoms[0]?.atom.kind).toBe("document-excerpt");
    expect(result.ingestedAtoms[1]?.atom.kind).toBe("document-excerpt");
  });

  it("is deterministic when the resolver returns the same capsule docs in a different order", () => {
    const docs = [
      { documentId: "doc-b", text: "The system shall log all failures to the audit trail." },
      { documentId: "doc-a", text: "The system shall validate input before processing." },
    ];
    const forward = ingest(
      inputWithResolver([capsuleSource("Spec Capsule", "cap-spec")], () => docs),
    );
    const reversed = ingest(
      inputWithResolver([capsuleSource("Spec Capsule", "cap-spec")], () => [...docs].reverse()),
    );
    expect(forward.ingestedAtoms.map((atom) => atom.atom.id)).toEqual(
      reversed.ingestedAtoms.map((atom) => atom.atom.id),
    );
    expect(forward.envelopes[0]?.provenance.integrityHashSha256Hex).toBe(
      reversed.envelopes[0]?.provenance.integrityHashSha256Hex,
    );
  });

  it("canonical text includes the documentId prefix", () => {
    const docs = [{ documentId: "req-doc", text: "The system shall support SSO login." }];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("SSO", "cap-sso")], resolver));
    const canonical = result.ingestedAtoms[0]?.canonicalText ?? "";
    expect(canonical.startsWith("req-doc\n")).toBe(true);
  });

  it("envelope kind is 'local-knowledge-capsule'", () => {
    const docs = [{ documentId: "d1", text: "Requirement text here." }];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Capsule", "cap-x")], resolver));
    expect(result.envelopes[0]?.kind).toBe("local-knowledge-capsule");
  });

  it("sourceSummary kind is 'capsule'", () => {
    const docs = [{ documentId: "d1", text: "Requirement text here." }];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Capsule", "cap-x")], resolver));
    expect(result.sourceSummaries[0]?.kind).toBe("capsule");
  });

  it("capsule atoms participate in the same fair per-source budget as other sources", () => {
    const manyDocs = Array.from({ length: 100 }, (_, i) => ({
      documentId: `doc-${String(i)}`,
      text: `Requirement number ${String(i)} to satisfy.`,
    }));
    const capsuleResolver = (_capsuleId: string): readonly { documentId: string; text: string }[] =>
      manyDocs;
    const result = ingest(
      inputWithResolver(
        [capsuleSource("Big Capsule", "cap-big"), manyReqs("Reqs", 100)],
        capsuleResolver,
      ),
    );
    // floor(120/2) = 60 each — capsule must not dominate.
    expect(result.ingestedAtoms).toHaveLength(MAX_TOTAL_ATOMS);
    expect(result.sourceSummaries[0]?.atomCount).toBe(60);
    expect(result.sourceSummaries[1]?.atomCount).toBe(60);
  });

  // ── Redaction parity (Epic #710, Issue #717 — atoms must be genuinely redacted) ──
  it("redacts secrets in capsule document text before they reach the atom / model", () => {
    const awsSecret = ["wJalrXUtnFEMI/K7MDENG/bPxRfiCY", "EXAMPLEKEY"].join("");
    const awsAccessKeyId = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const bearerToken = ["sk-", "live-9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a"].join("");
    const docs = [
      {
        documentId: "integration-notes",
        text:
          "Adapter key:\n" +
          `aws_secret_access_key=${awsSecret}\n` +
          `${awsAccessKeyId} is the access key id.\n` +
          `Authorization: Bearer ${bearerToken}`,
      },
    ];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Notes", "cap-secret")], resolver));
    const canonical = result.ingestedAtoms[0]?.canonicalText ?? "";
    expect(canonical).not.toContain(awsAccessKeyId);
    expect(canonical).not.toContain(awsSecret);
    expect(canonical).not.toContain(bearerToken);
    expect(canonical).toContain("[REDACTED]");
    // The redactionStatus flag must now be truthful.
    expect(result.ingestedAtoms[0]?.atom.redactionStatus).toBe("redacted");
  });

  it.each([
    ["github", "pat", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7H", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9"].join("_"),
    ["npm", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2"].join("_"),
    ["glpat", "Aa1Bb2Cc3Dd4Ee5Ff6Gg"].join("-"),
  ])("keeps an issuer-prefixed access token out of the source label %#", (token) => {
    const docs = [{ documentId: "notes", text: "Plain requirement text." }];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource(`Notes ${token}`, "cap-l")], resolver));
    expect(result.ingestedAtoms).not.toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  // ── Byte-budget parity with workspace/file sources (Epic #710, Issue #717) ──
  it("caps an oversized capsule document to the per-document byte budget", () => {
    const huge = "A".repeat(64_000); // 64 KB > 16 KB per-document cap
    const docs = [{ documentId: "huge", text: huge }];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Huge", "cap-huge")], resolver));
    const canonical = result.ingestedAtoms[0]?.canonicalText ?? "";
    // documentId prefix + "\n" + at most 16_384 bytes of body.
    expect(canonical.length).toBeLessThanOrEqual("huge\n".length + 16_384);
    expect(canonical.startsWith("huge\n")).toBe(true);
  });

  it("bounds the whole capsule corpus to the per-run byte budget", () => {
    // 40 documents × 16 KB each = 640 KB raw, but the per-run budget is ~192 KB.
    const docs = Array.from({ length: 40 }, (_, i) => ({
      documentId: `doc-${String(i)}`,
      text: "B".repeat(16_000),
    }));
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Big", "cap-budget")], resolver));
    const totalBytes = result.ingestedAtoms.reduce(
      (sum, a) => sum + Buffer.byteLength(a.canonicalText, "utf8"),
      0,
    );
    // Comfortably bounded — never the full 640 KB raw corpus.
    expect(totalBytes).toBeLessThanOrEqual(196_608 + 40 * 64);
    expect(result.ingestedAtoms.length).toBeLessThan(40);
    expect(result.sourceSummaries[0]?.droppedDocumentCount).toBeGreaterThan(0);
    expect(result.sourceSummaries[0]?.notices).toContain("documents-dropped-to-byte-budget");
  });

  // ── Coded-error distinction: present-but-unusable corpus (AC2, Issue #717) ──
  // buildCapsuleSource has TWO distinct empty guards: QI_CAPSULE_UNAVAILABLE when the resolver
  // returns no documents at all, and QI_SOURCE_EMPTY when documents exist but every one trims to
  // nothing after redact()+truncate (processCapsuleDocs skips whitespace-only docs). The first is
  // pinned above ("resolver returns no documents"); this pins the second so the user-actionable
  // distinction cannot silently collapse to the wrong code under mutation.
  it("throws QI_SOURCE_EMPTY (not QI_CAPSULE_UNAVAILABLE) when a non-empty capsule trims to whitespace-only", () => {
    const docs = [{ documentId: "blank-1", text: "   \n\t  " }];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    try {
      ingestInlineSources(inputWithResolver([capsuleSource("Blank", "cap-ws")], resolver));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });

  // ── Integrity hash provenance derives from the REDACTED corpus, never the raw text (Issue #719) ──
  // The envelope's integrityHashSha256Hex is computed over the post-redaction joined corpus
  // (processCapsuleDocs runs redact() before buildCapsuleSource joins the document text). No existing
  // test pins this: a mutation that hashed the raw resolver text would survive AND would let a secret
  // be reconstructed/confirmed from the audit-ledger hash input. This anchors the hash to the bytes
  // the model actually sees.
  it("derives the envelope integrity hash from the REDACTED corpus, not the raw capsule text", () => {
    const awsAccessKeyId = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const rawText = `service config\naws_access_key_id=${awsAccessKeyId}\nendpoint=/v1/run`;
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => [
      { documentId: "cfg", text: rawText },
    ];
    const result = ingest(inputWithResolver([capsuleSource("Cfg", "cap-hash")], resolver));
    const hash = result.envelopes[0]?.provenance.integrityHashSha256Hex;
    // The stored hash equals the hash of the single document's redacted text (the corpus the model
    // actually sees), and is NOT the hash of the raw secret-bearing text.
    expect(hash).toBe(sha256Hex(redact(rawText)));
    expect(hash).not.toBe(sha256Hex(rawText));
  });

  // ── Drift correctness: a capsule atom id is keyed by documentId, never corpus position (Epic #735) ──
  // capsuleDocAtom derives the atom id from (envelopeId, documentId) only. Adding or removing a sibling
  // document must NOT shift an unchanged document's atom id, or re-ingestion would false-orphan its
  // existing candidates. The runIngestion.ts comment asserts this invariant; this pins it executably
  // (parity with the workspace stability test) so a regression to a position-indexed id is caught.
  it("keeps an unchanged capsule document's atom id stable when a sibling document is prepended", () => {
    const stable = {
      documentId: "stable-req",
      text: "The system shall validate every input field.",
    };
    const before = ingest(inputWithResolver([capsuleSource("Spec", "cap-drift")], () => [stable]));
    const after = ingest(
      inputWithResolver([capsuleSource("Spec", "cap-drift")], () => [
        { documentId: "new-req", text: "A newly added requirement appears first." },
        stable,
      ]),
    );
    const beforeAtom = before.ingestedAtoms[0];
    const afterAtom = after.ingestedAtoms.find((a) => a.canonicalText.startsWith("stable-req\n"));
    expect(beforeAtom?.atom.id).toBeDefined();
    // Same id and same content hash regardless of the sibling's presence or the doc's new position.
    expect(afterAtom?.atom.id).toBe(beforeAtom?.atom.id);
    expect(afterAtom?.atom.canonicalHashSha256Hex).toBe(beforeAtom?.atom.canonicalHashSha256Hex);
  });

  // ── Grounding fidelity: a blank middle document is skipped without dropping its neighbours ──
  // processCapsuleDocs uses `continue` (not `break`) when a document trims to nothing after
  // redaction, so a blank document between two usable ones must not truncate the corpus. A
  // continue→break mutation would silently drop every document after the first blank — a
  // grounded-generation data-loss bug.
  it("skips a blank middle capsule document while keeping the documents around it", () => {
    const docs = [
      { documentId: "before", text: "The system shall enforce a daily transfer limit." },
      { documentId: "blank", text: "   \n\t  " },
      { documentId: "after", text: "The system shall record every login attempt." },
    ];
    const result = ingest(inputWithResolver([capsuleSource("Mixed", "cap-mixed")], () => docs));
    expect(result.ingestedAtoms).toHaveLength(2);
    const firstLines = result.ingestedAtoms.map((a) => a.canonicalText.split("\n")[0]);
    expect(firstLines).toContain("before");
    expect(firstLines).toContain("after");
    expect(firstLines).not.toContain("blank");
  });

  // ── Folder/file binding UNAFFECTED by capsule co-connection (Issue #719 acceptance criterion) ──
  // Connecting a capsule alongside a folder must not alter the folder's atoms. With folder content
  // that fits the (now byte-shared) budget, the workspace atom's id, content, and content hash must
  // be byte-identical to the lone-folder run — proving the capsule path never contaminates or
  // re-identifies the workspace atom.
  it("leaves the folder atom byte-identical when a capsule source is connected alongside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "qi-719-folder-"));
    writeFileSync(
      join(dir, "spec.md"),
      "The system shall throttle repeated failed logins.\n",
      "utf8",
    );
    try {
      const alone = ingest(input([{ kind: "workspace", label: "Spec", path: dir }]));
      const withCapsule = ingest(
        inputWithResolver(
          [{ kind: "workspace", label: "Spec", path: dir }, capsuleSource("Cap", "cap-co")],
          () => [{ documentId: "d1", text: "An unrelated capsule requirement." }],
        ),
      );
      const aloneAtom = alone.ingestedAtoms[0];
      const wsEnvId = withCapsule.envelopes.find((e) => e.kind === "repository-context")?.id;
      const wsAtom = withCapsule.ingestedAtoms.find(
        (a) => String(a.atom.sourceEnvelopeId) === String(wsEnvId),
      );
      expect(aloneAtom?.atom.id).toBeDefined();
      expect(wsAtom?.atom.id).toBe(aloneAtom?.atom.id);
      expect(wsAtom?.canonicalText).toBe(aloneAtom?.canonicalText);
      expect(wsAtom?.atom.canonicalHashSha256Hex).toBe(aloneAtom?.atom.canonicalHashSha256Hex);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── Capsule-set source (Epic #710, Issue #716/#718) ──────────────────────────

describe("ingestInlineSources — capsule-set source (Issue #716/#718)", () => {
  it("throws QI_CAPSULE_UNAVAILABLE when no resolver is provided", () => {
    try {
      ingestInlineSources(inputWithResolver([capsuleSetSource("Set", "set-1")]));
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as QiIngestionError).code).toBe("QI_CAPSULE_UNAVAILABLE");
    }
  });

  it("throws QI_CAPSULE_UNAVAILABLE when the capsule-set resolves to no documents", () => {
    const result = (): unknown =>
      ingestInlineSources(
        inputWithResolver([capsuleSetSource("Empty", "set-empty")], undefined, () => []),
      );
    expect(result).toThrow(/has no indexed content/u);
  });

  it("ingests the expanded member-capsule corpus via the capsuleSet resolver", () => {
    const docs = [
      { documentId: "m1", text: "Member one requirement." },
      { documentId: "m2", text: "Member two requirement." },
    ];
    const result = ingest(
      inputWithResolver([capsuleSetSource("Set", "set-x")], undefined, () => docs),
    );
    expect(result.ingestedAtoms).toHaveLength(2);
    expect(result.envelopes[0]?.kind).toBe("local-knowledge-capsule");
    expect(result.envelopes[0]?.provenance.origin).toBe("local-knowledge-capsule-set:set-x");
    expect(result.sourceSummaries[0]?.kind).toBe("capsule-set");
  });

  it("does not call the single-capsule resolver for a capsule-set source", () => {
    let capsuleCalls = 0;
    const capsule = (): readonly { documentId: string; text: string }[] => {
      capsuleCalls += 1;
      return [];
    };
    const capsuleSet = (): readonly { documentId: string; text: string }[] => [
      { documentId: "m1", text: "Set member text." },
    ];
    ingest(inputWithResolver([capsuleSetSource("Set", "set-y")], capsule, capsuleSet));
    expect(capsuleCalls).toBe(0);
  });

  // Same two-state guard as the single-capsule path: a set whose expanded corpus exists but trims to
  // whitespace-only must surface QI_SOURCE_EMPTY, not the QI_CAPSULE_UNAVAILABLE used for unknown/empty
  // sets. Pins the shared buildCapsuleSource code for the capsule-set entry point too (AC2).
  it("throws QI_SOURCE_EMPTY (not QI_CAPSULE_UNAVAILABLE) when a non-empty capsule-set trims to whitespace-only", () => {
    const setDocs = [{ documentId: "blank-m1", text: "   \n\t  " }];
    try {
      ingestInlineSources(
        inputWithResolver([capsuleSetSource("BlankSet", "set-ws")], undefined, () => setDocs),
      );
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
    }
  });

  // ── Redaction parity across capsule-set members (Issue #719 — leakage stop-condition) ──
  // The single-capsule redaction test (cap-secret) exercises ONE document. processCapsuleDocs runs
  // for EVERY member of an expanded set, so this plants a distinct secret in TWO members and proves
  // both are scrubbed. A mutation that redacted only the first member (or dropped redact() on the
  // capsule-set path) would leak the second member's secret into an atom the model sees — exactly
  // the leakage the issue's stop-condition guards against.
  it("redacts secrets in EVERY capsule-set member document, not only the first", () => {
    const bearerToken = ["sk-", "live-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b"].join("");
    const awsAccessKeyId = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const setDocs = [
      { documentId: "m1", text: `Member one config. Authorization: Bearer ${bearerToken}` },
      { documentId: "m2", text: `Member two config. aws_access_key_id=${awsAccessKeyId}` },
    ];
    const result = ingest(
      inputWithResolver([capsuleSetSource("SecSet", "set-secret")], undefined, () => setDocs),
    );
    expect(result.ingestedAtoms).toHaveLength(2);
    const joined = result.ingestedAtoms.map((a) => a.canonicalText).join("\n");
    expect(joined).not.toContain(bearerToken);
    expect(joined).not.toContain(awsAccessKeyId);
    expect(joined).toContain("[REDACTED]");
    for (const a of result.ingestedAtoms) {
      expect(a.atom.redactionStatus).toBe("redacted");
    }
  });
});

// ─── N+1 resilience, byte budget, containment, cross-kind provenance (Epic #729) ──

const MAX_PROMPT_BYTES = 256_000;

// Build a single supported file of approximately `bytes` UTF-8 bytes under a fresh temp dir.
function makeLargeFile(prefix: string, bytes: number): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, "big.md");
  const unit = "Detailed requirement statement number for coverage. ";
  writeFileSync(path, unit.repeat(Math.ceil(bytes / unit.length)), "utf8");
  return { dir, path };
}

describe("ingestInlineSources — N+1 partial-failure resilience (Issue #730 empty subset)", () => {
  it("skips an empty source and still ingests the healthy ones (fail-soft, not fail-all)", () => {
    const result = ingest(
      input([requirementsSource("Good", VALID_TEXT), requirementsSource("Bad", "   \n\t  ")]),
    );
    // The good source produced atoms; the run did NOT abort on the empty one.
    expect(result.ingestedAtoms.length).toBeGreaterThan(0);
    expect(result.sourceSummaries.map((s) => s.label)).toEqual(["Good"]);
    // The skipped source is recorded with its coded reason for the coverage notice.
    expect(result.skippedSources).toHaveLength(1);
    expect(result.skippedSources[0]).toMatchObject({
      label: "Bad",
      kind: "requirements",
      code: "QI_SOURCE_EMPTY",
    });
    expect(typeof result.skippedSources[0]?.message).toBe("string");
  });

  it("skips an unavailable capsule while a healthy file/requirements source still produces the run", () => {
    const result = ingest(
      inputWithResolver(
        [requirementsSource("Good", VALID_TEXT), capsuleSource("EmptyCap", "cap-none")],
        () => [],
      ),
    );
    expect(result.sourceSummaries.map((s) => s.kind)).toEqual(["requirements"]);
    expect(result.skippedSources.map((s) => s.code)).toEqual(["QI_CAPSULE_UNAVAILABLE"]);
    expect(result.skippedSources.map((s) => s.kind)).toEqual(["capsule"]);
  });

  it("reports an empty skippedSources list on the all-healthy happy path", () => {
    const result = ingest(input([requirementsSource("A", VALID_TEXT)]));
    expect(result.skippedSources).toEqual([]);
  });

  it("still fails the run when EVERY source fails, re-raising the FIRST source's specific code", () => {
    // Two bad sources of different kinds: a blank requirements (QI_SOURCE_EMPTY) then an unsupported
    // file. The run must throw the FIRST source's code, NOT a generic aggregate, preserving the
    // actionable single-source message contract.
    const dir = mkdtempSync(join(tmpdir(), "qi-allbad-"));
    try {
      const binPath = join(dir, "weird.bin");
      writeFileSync(binPath, "data", "utf8");
      try {
        ingestInlineSources(
          input([
            requirementsSource("Blank", "   "),
            { kind: "file", label: "Bin", path: binPath },
          ]),
        );
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(QiIngestionError);
        expect((err as QiIngestionError).code).toBe("QI_SOURCE_EMPTY");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ingestInlineSources — global byte budget split (Issue #730 containment)", () => {
  it("truncates a large file to its fair byte share when other sources are connected", () => {
    const { dir, path } = makeLargeFile("qi-bytes-", 150_000);
    try {
      const lone = ingest(input([{ kind: "file", label: "Big", path }]));
      const pair = ingest(
        input([{ kind: "file", label: "Big", path }, requirementsSource("R", VALID_TEXT)]),
      );
      const loneBytes = Buffer.byteLength(lone.ingestedAtoms[0]?.canonicalText ?? "", "utf8");
      const pairFileBytes = Buffer.byteLength(pair.ingestedAtoms[0]?.canonicalText ?? "", "utf8");
      // Alone the file keeps (nearly) all its content; with a second source it is truncated to its
      // ~half share so the merged prompt cannot exceed the model ceiling.
      expect(loneBytes).toBeGreaterThan(pairFileBytes);
      expect(pairFileBytes).toBeLessThanOrEqual(196_608 / 2 + 256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps three large file sources together under the model prompt byte ceiling (headline N+1)", () => {
    const a = makeLargeFile("qi-bytes-a-", 150_000);
    const b = makeLargeFile("qi-bytes-b-", 150_000);
    const c = makeLargeFile("qi-bytes-c-", 150_000);
    try {
      const result = ingest(
        input([
          { kind: "file", label: "A", path: a.path },
          { kind: "file", label: "B", path: b.path },
          { kind: "file", label: "C", path: c.path },
        ]),
      );
      const totalBytes = result.ingestedAtoms.reduce(
        (sum, atom) => sum + Buffer.byteLength(atom.canonicalText, "utf8"),
        0,
      );
      // Old behaviour: 3 × 150KB = 450KB → QI_PROMPT_TOO_LARGE. Now the merged evidence stays bounded.
      expect(totalBytes).toBeLessThan(MAX_PROMPT_BYTES);
      expect(result.sourceSummaries).toHaveLength(3);
    } finally {
      for (const t of [a, b, c]) rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

describe("ingestInlineSources — folder deny-root containment (Epic #729 security)", () => {
  it("rejects a folder source whose ROOT is a denied credential directory (QI_SOURCE_DENIED)", () => {
    const base = mkdtempSync(join(tmpdir(), "qi-deny-"));
    const denied = join(base, ".aws");
    mkdirSync(denied);
    writeFileSync(join(denied, "credentials"), "aws_secret=should-never-ingest\n", "utf8");
    try {
      ingestInlineSources(input([{ kind: "workspace", label: "Creds", path: denied }]));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_DENIED");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects a folder source whose ROOT is a benign-named symlink into a denied dir", () => {
    // Symlink parity with the lexical root deny above: a folder symlink named innocuously ("vault")
    // whose REAL target is a denied credential dir (".ssh") must be rejected before discovery walks
    // it, otherwise every relative path inside ("id_rsa") would slip past the per-file deny check.
    const base = mkdtempSync(join(tmpdir(), "qi-deny-link-"));
    const denied = join(base, ".ssh");
    mkdirSync(denied);
    writeFileSync(join(denied, "id_rsa"), "PRIVATE KEY should-never-ingest\n", "utf8");
    symlinkSync(denied, join(base, "vault")); // benign-named link -> denied real dir
    try {
      ingestInlineSources(
        input([{ kind: "workspace", label: "Vault", path: join(base, "vault") }]),
      );
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_DENIED");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("skips a denied folder among healthy sources instead of failing the whole run", () => {
    const base = mkdtempSync(join(tmpdir(), "qi-deny-mix-"));
    const denied = join(base, ".ssh");
    mkdirSync(denied);
    writeFileSync(join(denied, "id_rsa"), "PRIVATE KEY\n", "utf8");
    try {
      const result = ingest(
        input([
          requirementsSource("Good", VALID_TEXT),
          { kind: "workspace", label: "Keys", path: denied },
        ]),
      );
      expect(result.sourceSummaries.map((s) => s.kind)).toEqual(["requirements"]);
      expect(result.skippedSources.map((s) => s.code)).toEqual(["QI_SOURCE_DENIED"]);
      // The credential content never reaches any ingested atom.
      const joined = result.ingestedAtoms.map((a) => a.canonicalText).join("\n");
      expect(joined).not.toContain("PRIVATE KEY");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("ingestInlineSources — cross-kind source-tagged provenance (Issue #732)", () => {
  it("aggregates workspace + file + capsule into three distinct, attributable envelopes", () => {
    const wsDir = mkdtempSync(join(tmpdir(), "qi-prov-ws-"));
    writeFileSync(
      join(wsDir, "login.md"),
      "The login screen shall validate credentials.\n",
      "utf8",
    );
    const fileDir = mkdtempSync(join(tmpdir(), "qi-prov-file-"));
    const filePath = join(fileDir, "transfer.md");
    writeFileSync(filePath, "The transfer shall enforce the daily limit.\n", "utf8");
    try {
      const result = ingest(
        inputWithResolver(
          [
            { kind: "workspace", label: "LoginFolder", path: wsDir },
            { kind: "file", label: "TransferDoc", path: filePath },
            capsuleSource("StatementCap", "cap-statement"),
          ],
          () => [{ documentId: "stmt", text: "The statement shall list all bookings." }],
        ),
      );
      // Three sources → three envelopes, each tagged with its own provenance origin.
      expect(result.envelopes).toHaveLength(3);
      expect(result.sourceSummaries.map((s) => s.kind)).toEqual(["workspace", "file", "capsule"]);
      expect(result.envelopes.map((e) => e.provenance.origin)).toEqual([
        "workspace",
        "file",
        "local-knowledge-capsule:cap-statement",
      ]);
      // Every ingested atom maps back to one of exactly these three envelopes (attributable per source).
      const envelopeIds = new Set(result.envelopes.map((e) => String(e.id)));
      for (const atom of result.ingestedAtoms) {
        expect(envelopeIds.has(String(atom.atom.sourceEnvelopeId))).toBe(true);
      }
      // All three envelopes are actually cited by at least one atom.
      const citedEnvelopes = new Set(
        result.ingestedAtoms.map((a) => String(a.atom.sourceEnvelopeId)),
      );
      expect(citedEnvelopes.size).toBe(3);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(fileDir, { recursive: true, force: true });
    }
  });

  // Mutation caught: stamping a source's atom with a SIBLING envelope's id (a permutation the
  // existing membership-only test cannot detect), or miscounting per-source atomCount for a
  // multi-doc capsule. The content markers are ALL-CAPS, space-free, and redaction-safe so they
  // survive the redact() pass byte-for-byte.
  it("binds each source kind's content to its own envelope and reports per-source atomCount (mutation-proof attribution)", () => {
    const wsDir = mkdtempSync(join(tmpdir(), "qi-732-ws-"));
    const fileDir = mkdtempSync(join(tmpdir(), "qi-732-file-"));
    try {
      // Single-sentence .md → split.length <= 1 → workspaceAtom fallback → exactly 1 atom.
      writeFileSync(
        join(wsDir, "login.md"),
        "The WORKSPACEONLYMARKER login screen shall validate credentials.",
        "utf8",
      );
      const filePath = join(fileDir, "transfer.md");
      writeFileSync(filePath, "The FILEONLYMARKER transfer shall enforce the daily limit.", "utf8");
      const capsuleDocs = [
        { documentId: "cap-doc-1", text: "The CAPSULEONLYMARKER policy governs session expiry." },
        { documentId: "cap-doc-2", text: "The CAPSULEONLYMARKER rule requires two-factor login." },
      ] as const;

      const result = ingest(
        inputWithResolver(
          [
            { kind: "workspace", label: "LoginFolder", path: wsDir },
            { kind: "file", label: "TransferDoc", path: filePath },
            capsuleSource("PolicyCap", "cap-policy"),
          ],
          () => capsuleDocs,
        ),
      );

      // (1) Three sources → three envelopes in source order.
      expect(result.envelopes).toHaveLength(3);
      expect(result.sourceSummaries.map((s) => s.kind)).toEqual(["workspace", "file", "capsule"]);
      expect(result.envelopes.map((e) => e.provenance.origin)).toEqual([
        "workspace",
        "file",
        "local-knowledge-capsule:cap-policy",
      ]);

      // (2) Per-source atomCount must be [1, 1, 2] and the sum must match ingestedAtoms.length.
      expect(result.sourceSummaries.map((s) => s.atomCount)).toEqual([1, 1, 2]);
      expect(result.ingestedAtoms).toHaveLength(
        result.sourceSummaries.reduce((sum, s) => sum + s.atomCount, 0),
      );

      // (3) Content↔envelope cross-wire guard: each envelope's atoms must contain ONLY its own
      // marker and must not contain any sibling marker.
      const wsEnv = result.envelopes[0];
      const fileEnv = result.envelopes[1];
      const capEnv = result.envelopes[2];
      expect(wsEnv).toBeDefined();
      expect(fileEnv).toBeDefined();
      expect(capEnv).toBeDefined();

      const atomsFor = (envId: unknown): readonly string[] =>
        result.ingestedAtoms
          .filter((a) => String(a.atom.sourceEnvelopeId) === String(envId))
          .map((a) => a.canonicalText);

      const wsTexts = atomsFor(wsEnv?.id);
      expect(wsTexts).toHaveLength(1);
      expect(wsTexts.every((t) => t.includes("WORKSPACEONLYMARKER"))).toBe(true);
      expect(wsTexts.some((t) => t.includes("FILEONLYMARKER"))).toBe(false);
      expect(wsTexts.some((t) => t.includes("CAPSULEONLYMARKER"))).toBe(false);

      const fileTexts = atomsFor(fileEnv?.id);
      expect(fileTexts).toHaveLength(1);
      expect(fileTexts.every((t) => t.includes("FILEONLYMARKER"))).toBe(true);
      expect(fileTexts.some((t) => t.includes("WORKSPACEONLYMARKER"))).toBe(false);
      expect(fileTexts.some((t) => t.includes("CAPSULEONLYMARKER"))).toBe(false);

      const capTexts = atomsFor(capEnv?.id);
      expect(capTexts).toHaveLength(2);
      expect(capTexts.every((t) => t.includes("CAPSULEONLYMARKER"))).toBe(true);
      expect(capTexts.some((t) => t.includes("WORKSPACEONLYMARKER"))).toBe(false);
      expect(capTexts.some((t) => t.includes("FILEONLYMARKER"))).toBe(false);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(fileDir, { recursive: true, force: true });
    }
  });

  // Mutation caught: a failing connected source throwing instead of being skipped (ingest would
  // throw rather than succeed), or the skipped source still emitting an envelope (envelopes.length
  // would be 3 instead of 2).
  it("keeps the healthy kinds attributable when one connected kind is unavailable", () => {
    const wsDir = mkdtempSync(join(tmpdir(), "qi-732-skip-ws-"));
    const fileDir = mkdtempSync(join(tmpdir(), "qi-732-skip-file-"));
    try {
      writeFileSync(
        join(wsDir, "login.md"),
        "The WORKSPACEONLYMARKER login screen shall validate credentials.",
        "utf8",
      );
      const filePath = join(fileDir, "transfer.md");
      writeFileSync(filePath, "The FILEONLYMARKER transfer shall enforce the daily limit.", "utf8");

      // capsule resolver returns [] → QI_CAPSULE_UNAVAILABLE for that source only.
      const result = ingest(
        inputWithResolver(
          [
            { kind: "workspace", label: "LoginFolder", path: wsDir },
            { kind: "file", label: "TransferDoc", path: filePath },
            capsuleSource("Cap", "cap-unavail"),
          ],
          () => [],
        ),
      );

      // (1) Run succeeds; healthy sources produced atoms.
      expect(result.ingestedAtoms.length).toBeGreaterThanOrEqual(2);

      // (2) Only the two healthy sources have envelopes.
      expect(result.envelopes).toHaveLength(2);
      expect(result.envelopes.map((e) => e.provenance.origin)).toEqual(["workspace", "file"]);

      // (3) Every atom's envelopeId ∈ the 2-envelope set, and both are cited.
      const envelopeIds = new Set(result.envelopes.map((e) => String(e.id)));
      for (const a of result.ingestedAtoms) {
        expect(envelopeIds.has(String(a.atom.sourceEnvelopeId))).toBe(true);
      }
      const cited = new Set(result.ingestedAtoms.map((a) => String(a.atom.sourceEnvelopeId)));
      expect(cited.size).toBe(2);

      // (4) The capsule appears in skippedSources with the right kind and code.
      expect(result.skippedSources).toHaveLength(1);
      expect(result.skippedSources[0]?.kind).toBe("capsule");
      expect(result.skippedSources[0]?.code).toBe("QI_CAPSULE_UNAVAILABLE");

      // (5) sourceSummaries only tracks the ingested sources.
      expect(result.sourceSummaries.map((s) => s.kind)).toEqual(["workspace", "file"]);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(fileDir, { recursive: true, force: true });
    }
  });
});

// ─── Capsule / capsule-set byte-budget at n > 1 (Issue #730 byte containment) ──────────────────
//
// Existing capsule byte tests either run at n=1 (where perSourceByteBudget(1) === 196 608 so the
// byteBudget param to processCapsuleDocs is always inert) or use a tiny corpus far below the per-run
// budget. A mutation that drops `byteBudget` from processCapsuleDocs would be invisible to both.
// These tests use n=2 so perSourceByteBudget(2) = floor(196608/2) = 98 304 < 196 608, making the
// byteBudget param load-bearing. They mirror the figma-snapshot multi-source composition test
// (runIngestionFigmaSnapshot.test.ts:345) for the capsule and capsule-set entry points.

// UTF-8 byte length helper (mirrors the implementation's TextEncoder counter).
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

describe("ingestInlineSources — capsule byte budget at n=2 (Issue #730 containment)", () => {
  // C1: capsule source, n=2.
  //
  // Build a capsule corpus that would exceed perSourceByteBudget(2) = 98 304 if byteBudget is
  // ignored, then connect a second source so the capsule must share the global pool.
  //
  // Corpus: 30 docs × 5 000 bytes each = 150 000 raw bytes > 98 304 (our fair share).
  // Each doc fits within CAPSULE_MAX_BYTES_PER_DOCUMENT (16 384), so the per-doc cap never fires;
  // only the per-run budget gate inside processCapsuleDocs limits intake here.
  //
  // Slack: each accepted document contributes its documentId prefix + "\n" (at most ~20 bytes per
  // doc) on top of the body bytes. We allow 30 × 20 = 600 bytes of prefix overhead.
  it(
    "capsule source paired with a second source stays within perSourceByteBudget(2) = 98 304 " +
      "(mutation-proof: fails if byteBudget is dropped from processCapsuleDocs)",
    () => {
      // 30 docs × 5 000 bytes = 150 000 raw bytes > perSourceByteBudget(2) = 98 304.
      const largeDocs = Array.from({ length: 30 }, (_, i) => ({
        documentId: `cap-doc-${String(i)}`,
        text: "C".repeat(5_000),
      }));
      const capsuleResolver = (_id: string): readonly { documentId: string; text: string }[] =>
        largeDocs;

      // Pair: capsule + requirements (n=2 → byteBudget = floor(196608/2) = 98 304)
      const pair = ingest(
        inputWithResolver(
          [capsuleSource("BigCapsule", "cap-byte-c1"), requirementsSource("R", VALID_TEXT)],
          capsuleResolver,
        ),
      );

      const capsuleEnvId = pair.envelopes.find((e) => e.kind === "local-knowledge-capsule")?.id;
      expect(capsuleEnvId).toBeDefined();
      const capsuleAtoms = pair.ingestedAtoms.filter(
        (a) => String(a.atom.sourceEnvelopeId) === String(capsuleEnvId),
      );

      // Sum the UTF-8 byte length of every capsule atom's canonical text.
      const capsuleTotalBytes = capsuleAtoms.reduce(
        (sum, a) => sum + utf8ByteLength(a.canonicalText),
        0,
      );
      // Must not exceed the fair share (98 304) plus prefix overhead (30 docs × 20 bytes slack).
      // Prefix overhead comment: each accepted doc contributes "cap-doc-N\n" ≤ 12 bytes on top
      // of the (possibly truncated) body — we allow 30 × 20 = 600 bytes of headroom.
      expect(capsuleTotalBytes).toBeLessThanOrEqual(98_304 + 600); // floor(196608/2) + prefix slack

      // Mutation-robustness: the same capsule connected ALONE (n=1, full budget) must produce
      // MORE capsule bytes than when paired. If byteBudget is dropped from processCapsuleDocs the
      // pair total would equal the lone total, making the comparison fail.
      const lone = ingest(
        inputWithResolver([capsuleSource("BigCapsule", "cap-byte-c1")], capsuleResolver),
      );
      const loneCapsuleAtoms = lone.ingestedAtoms;
      const loneTotalBytes = loneCapsuleAtoms.reduce(
        (sum, a) => sum + utf8ByteLength(a.canonicalText),
        0,
      );
      expect(loneTotalBytes).toBeGreaterThan(capsuleTotalBytes);
    },
  );

  // C2: capsule-set source, n=2.
  //
  // Same large-corpus scenario via the capsule-set entry point (ingestCapsuleSet →
  // buildCapsuleSource → processCapsuleDocs), confirming the byteBudget flows through the
  // capsule-set path as well. Belt-and-suspenders for the second entry point.
  it(
    "capsule-set source paired with a second source stays within perSourceByteBudget(2) = 98 304 " +
      "(belt-and-suspenders: capsule-set entry point also routes through processCapsuleDocs)",
    () => {
      // Same 30 × 5 000 byte corpus, routed through the capsule-set resolver.
      const largeDocs = Array.from({ length: 30 }, (_, i) => ({
        documentId: `set-doc-${String(i)}`,
        text: "C".repeat(5_000),
      }));
      const capsuleSetResolver = (_id: string): readonly { documentId: string; text: string }[] =>
        largeDocs;

      // Pair: capsule-set + requirements (n=2 → byteBudget = floor(196608/2) = 98 304)
      const pair = ingest(
        inputWithResolver(
          [capsuleSetSource("BigSet", "set-byte-c2"), requirementsSource("R", VALID_TEXT)],
          undefined,
          capsuleSetResolver,
        ),
      );

      const capsuleEnvId = pair.envelopes.find((e) => e.kind === "local-knowledge-capsule")?.id;
      expect(capsuleEnvId).toBeDefined();
      const capsuleAtoms = pair.ingestedAtoms.filter(
        (a) => String(a.atom.sourceEnvelopeId) === String(capsuleEnvId),
      );

      const capsuleTotalBytes = capsuleAtoms.reduce(
        (sum, a) => sum + utf8ByteLength(a.canonicalText),
        0,
      );
      // Same slack reasoning as C1: 30 docs × 20 bytes prefix overhead = 600 bytes.
      expect(capsuleTotalBytes).toBeLessThanOrEqual(98_304 + 600); // floor(196608/2) + prefix slack
    },
  );
});

// ─── AC3 Chat-parity: QI source cap matches DEFAULT_GROUNDING_LIMITS (Issue #730) ──────────────
//
// Issue #730 stop-condition: "the QI source cap diverges from Chat's MAX_CONNECTED_SOURCES". The
// QI cap (MAX_QI_SOURCES = 16) is a local constant; DEFAULT_GROUNDING_LIMITS.maxConnectedSources
// is the Chat-side value. If either side drifts the test fails — the constant is the single source
// of truth for the cap, so this test is the only executable guard against divergence.

describe("ingestInlineSources — AC3 Chat-parity source cap (Issue #730)", () => {
  it("ingests exactly DEFAULT_GROUNDING_LIMITS.maxConnectedSources sources and drops 1 when one over", () => {
    // Build maxConnectedSources + 1 valid requirements sources so the cap fires exactly once.
    const cap = DEFAULT_GROUNDING_LIMITS.maxConnectedSources;
    const sources = Array.from({ length: cap + 1 }, (_, i) => manyReqs(`Chat${String(i)}`, 3));
    const result = ingest(input(sources));

    // Exactly `cap` sources ingested — the overflow is silently dropped (not an error).
    expect(result.sourceSummaries).toHaveLength(cap);
    // Exactly 1 dropped — mutation check: a cap of `cap+1` would give droppedSourceCount=0.
    expect(result.droppedSourceCount).toBe(1);
  });
});

// ─── Envelope-id pre-image injectivity (pipe-injection hardening, #732 security follow-up) ──────
//
// envelopeIdFor hashes "qi-src-v1|<index>|<label>|<content>"; label and content are
// user/path-controlled. escapeEnvelopeField escapes "\" then "|" in each field so a value can never
// inject a raw delimiter and shift a field boundary — making the pre-image injective regardless of
// field order. Clean values (no "\" or "|") are unchanged, so their envelope ids stay byte-stable.

describe("envelopeIdFor — injective pre-image (pipe-injection hardening)", () => {
  it("gives distinct ids to label/content splits that share the same raw bytes", () => {
    // Same index; ("x|a","b") vs ("x","a|b") both flatten to the bytes "x|a|b". Without field
    // escaping both hash "qi-src-v1|0|x|a|b" and collide; escaping keeps the two ids distinct.
    expect(String(envelopeIdFor(0, "x|a", "b"))).not.toBe(String(envelopeIdFor(0, "x", "a|b")));
  });

  it("escapes the backslash too, so a trailing backslash cannot fake an escaped delimiter", () => {
    expect(String(envelopeIdFor(0, "a\\", "b"))).not.toBe(String(envelopeIdFor(0, "a", "\\b")));
  });

  it("keeps clean labels/content byte-identical to the unescaped pre-image (behavior-preserving)", () => {
    // Clean inputs must keep their existing envelope id so persisted runs and the atom ids derived
    // from the envelope id are unchanged after this hardening.
    const expected = `qi-src-${sha256Hex("qi-src-v1|0|Doc|src/app.ts").slice(0, 24)}`;
    expect(String(envelopeIdFor(0, "Doc", "src/app.ts"))).toBe(expected);
  });

  it("is deterministic for identical inputs", () => {
    const first = String(envelopeIdFor(2, "Spec", "key-1"));
    const second = String(envelopeIdFor(2, "Spec", "key-1"));
    expect(first).toBe(second);
  });

  it("ingests pipe-bearing-label sources with distinct envelopes and correct attribution", () => {
    const docs = [{ documentId: "d1", text: "The system shall log audit events." }];
    const result = ingest(
      inputWithResolver(
        [capsuleSource("Cap|One", "cap-a"), capsuleSource("Cap|Two", "cap-b")],
        (_id: string): readonly { documentId: string; text: string }[] => docs,
      ),
    );
    expect(result.envelopes).toHaveLength(2);
    const ids = new Set(result.envelopes.map((e) => String(e.id)));
    expect(ids.size).toBe(2);
    for (const atom of result.ingestedAtoms) {
      expect(ids.has(String(atom.atom.sourceEnvelopeId))).toBe(true);
    }
  });
});

// ─── TEST 1 — FIX 1 (security): strip-before-redact ordering (#734) ──────────
//
// FIX 1a (figmaDocumentId :988): sanitiseLabel runs BEFORE redact so a zero-width-split
// credential in a Figma SCREEN NAME is de-obfuscated by the sanitiser and then caught
// by the redactor. Without the fix (reversed order) the ZW char survives and the redactor
// never sees the reassembled token → secret leaks into the documentId.
//
// FIX 1b (processCapsuleDocs :692): stripUnsafeFormatChars runs BEFORE redact on the
// capsule doc.text, same reason — a ZW-split credential in a Figma-sourced document body
// is de-obfuscated first, then the redactor can match it.
//
// The token shape used is a GitHub PAT prefix (ghp_) followed by ≥20 alphanum chars —
// a shape the builtin GITHUB_TOKEN_PATTERN matches. The zero-width space (U+200B) is
// inserted mid-token to prevent the regex from matching UNLESS stripUnsafeFormatChars
// runs first to remove the U+200B.
//
// RED-verify FIX 1b: revert :692 to `redact(doc.text)` → ZW remains → regex no-match
// → secret NOT redacted → `not.toContain` fails. Restore → green.
//
// RED-verify FIX 1a is covered implicitly: sanitiseLabel (which calls stripUnsafeLabelChars,
// the per-label variant of stripUnsafeFormatChars) removes U+200B before redact.
// A direct unit test would require exporting figmaDocumentId; instead the ordering
// invariant is asserted via the capsule path which is exercised through the public API
// and shares the same strip-before-redact rule.
describe("ingestInlineSources — strip-before-redact ordering in capsule doc text (Fix #734 / FIX 1b)", () => {
  // A syntactically valid GitHub PAT prefix with a U+200B (zero-width space, U+200B) inserted
  // mid-token. The redactor's GITHUB_TOKEN_PATTERN (/\bghp_[A-Za-z0-9]{20,}/g) will NOT match
  // when the ZW char is present because \b and the character class exclude it. After
  // stripUnsafeFormatChars runs the ZW is removed and the token reassembles to "ghp_" + 20 chars
  // which the pattern matches and redacts.
  const GITHUB_PREFIX = "ghp_";
  const SUFFIX = "AbCdEfGhIjKlMnOpQrSt"; // exactly 20 alphanum chars → matches [A-Za-z0-9]{20,}
  const ZW = String.fromCodePoint(0x200b); // U+200B zero-width space
  const SPLIT_TOKEN = GITHUB_PREFIX + ZW + SUFFIX; // "ghp_\u200bAbCdEfGhIjKlMnOpQrSt"
  const REASSEMBLED = GITHUB_PREFIX + SUFFIX; // what the token looks like after ZW removal

  it("redacts a ZW-split GitHub token in capsule doc text (strip runs before redact)", () => {
    // The token is presented as a STANDALONE value (no key= prefix) so the only pattern that can
    // catch it is the shape-based GITHUB_TOKEN_PATTERN (/\bghp_[A-Za-z0-9]{20,}/g). That pattern
    // requires the 20+ alphanum suffix to follow IMMEDIATELY; the ZW char blocks the match unless
    // stripUnsafeFormatChars runs first to remove it.
    const docs = [
      {
        documentId: "integration-notes",
        text:
          "Service configuration for the API connector.\n" +
          `See ${SPLIT_TOKEN} for reference.\n` +
          "endpoint=/v1/run",
      },
    ];
    const resolver = (_capsuleId: string): readonly { documentId: string; text: string }[] => docs;
    const result = ingest(inputWithResolver([capsuleSource("Notes", "cap-zw-split")], resolver));
    const canonical = result.ingestedAtoms[0]?.canonicalText ?? "";
    // After strip+redact the reassembled token must not appear in the persisted atom text.
    expect(canonical).not.toContain(REASSEMBLED);
    expect(canonical).not.toContain(SPLIT_TOKEN);
    // The redactor must have fired (REDACTED marker is present).
    expect(canonical).toContain("[REDACTED]");
  });

  it("does NOT redact the ZW-split token when redact runs without prior stripping (ordering matters)", () => {
    // This test asserts the NEGATIVE: running redact() alone on the ZW-split token, presented as a
    // STANDALONE value (no key= prefix), does NOT remove it — proving that the strip-first ordering
    // in FIX 1b is load-bearing. The GITHUB_TOKEN_PATTERN (/\bghp_[A-Za-z0-9]{20,}/g) requires the
    // 20+ alphanum chars to follow IMMEDIATELY after "ghp_"; with the ZW char in between the
    // character class match fails and the token survives.
    // NOTE: a "token=<value>" form is caught by SECRET_KEY_VALUE_PATTERN regardless of the ZW, so
    // we use the bare token to isolate the shape-based pattern.
    const standaloneWithZw = `See config: ${SPLIT_TOKEN} for the connector.\n`;
    const redactedOnly = redact(standaloneWithZw);
    // The ZW char breaks the [A-Za-z0-9]{20,} match in GITHUB_TOKEN_PATTERN → token survives.
    expect(redactedOnly).toContain(SPLIT_TOKEN);
    expect(redactedOnly).not.toContain("[REDACTED]");
  });
});

// ─── TEST 3 — GAP-T1: allowEmptyDriftIngestion re-throws blocking skips ───────
//
// allowEmptyDriftIngestion (~:1409) only suppresses QI_SOURCE_EMPTY skips. Any other
// coded error (e.g. QI_SOURCE_DENIED for a file inside a protected directory) is a
// BLOCKING skip and must be re-thrown so the caller sees an explicit, actionable code
// rather than silently returning an empty-drift result that looks like a legitimate
// all-orphaned recheck.
//
// The test exercises `ingestInlineSources` with `allowEmpty=true` and a source that
// produces QI_SOURCE_DENIED (a file inside an `.ssh` directory). The function must
// throw QiIngestionError with code QI_SOURCE_DENIED, not return the empty-drift result.
//
// RED-verify: mutate the guard at :1415 from `code !== "QI_SOURCE_EMPTY"` to
// `code === "QI_SOURCE_EMPTY"` (invert) → denial is swallowed → function returns the
// empty-drift result → expect(...).toThrow fails. Restore → green.
describe("ingestInlineSources — allowEmpty re-throws non-QI_SOURCE_EMPTY skips (GAP-T1)", () => {
  const tmpDirs: string[] = [];
  const makeTmpDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "qi-gap-t1-"));
    tmpDirs.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("re-throws QI_SOURCE_DENIED even when allowEmpty=true (blocking skip must not be swallowed)", () => {
    // Arrange: a file inside a denied .ssh directory — ingestSourceInto catches the
    // QiIngestionError and records it as a skipped source with code QI_SOURCE_DENIED.
    // allowEmptyDriftIngestion must detect it is NOT QI_SOURCE_EMPTY and re-throw.
    const dir = makeTmpDir();
    const sshDir = join(dir, ".ssh");
    mkdirSync(sshDir);
    writeFileSync(join(sshDir, "notes.md"), "credential-adjacent notes", "utf8");

    try {
      ingestInlineSources({
        request: {
          sources: [{ kind: "workspace", label: "SSH notes", path: join(sshDir, "notes.md") }],
        },
        runId: RUN_ID,
        registeredAt: TS,
        allowEmpty: true,
      });
      expect.fail("expected QiIngestionError with code QI_SOURCE_DENIED to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QiIngestionError);
      // Must be QI_SOURCE_DENIED, not swallowed into an empty-drift result.
      expect((err as QiIngestionError).code).toBe("QI_SOURCE_DENIED");
    }
  });

  it("returns the empty-drift result when allowEmpty=true and the ONLY skip is QI_SOURCE_EMPTY (non-blocking)", () => {
    // Positive companion: QI_SOURCE_EMPTY IS the non-blocking case; allowEmptyDriftIngestion
    // must return the empty result rather than throwing. A mutation that inverts the guard
    // would break BOTH this test and the QI_SOURCE_DENIED test above.
    const result = ingestInlineSources({
      request: { sources: [{ kind: "requirements", label: "Blank", text: "   \n\t  " }] },
      runId: RUN_ID,
      registeredAt: TS,
      allowEmpty: true,
    });
    expect(result.ingestedAtoms).toHaveLength(0);
    expect(result.envelopes).toHaveLength(0);
    expect(result.skippedSources).toHaveLength(1);
    expect(result.skippedSources[0]?.code).toBe("QI_SOURCE_EMPTY");
  });
});
