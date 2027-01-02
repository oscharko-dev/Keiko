import { buildTextPdf } from "../../packages/keiko-local-knowledge/src/parsers/parser-test-fixtures.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { pairedBrowserStorageState } from "./support/paired-browser-config.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { watchPageErrors } from "./support/page-errors.js";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
import type { AtlassianCredentialPublicMetadata } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { KnowledgeCapsule } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge";
import {
  GATEWAY_RETRIEVAL_SETTINGS_PATH,
  type EmbeddingMigrationStatusResponse,
  type GatewayRetrievalSettings,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { formatViolations, runAxe, seriousOrCritical } from "./support/axe.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { editorM11PairingFragment } from "./support/editor-m11-app-session.js";
import { evidenceArtifactPath, evidenceScreenshotPath } from "./support/evidence.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const JIRA_LAYOUT_POD: AtlassianCredentialPublicMetadata = {
  schemaVersion: "1",
  authRef: "atlassian-cred:AAAAAAAAAAAAAAAAAAAAAA",
  provider: "jira",
  deployment: "data-center",
  authScheme: "bearer-pat",
  generation: 1,
  displayName: "Layout Jira Pod",
  baseUrl: "https://jira.example.invalid",
  createdAt: 1000,
  livePod: {
    kind: "jira-live",
    podId: "b0e5678a-2974-4a6b-a56c-9e74fc989a85",
    authenticationGeneration: 1,
    verificationRevision: 1,
    verificationInProgress: false,
    verificationStatus: "ok",
    capabilities: ["live-read", "live-write"],
  },
};
const EXPECTED_POD_ROW_LAYOUT = {
  rowHeight: 54,
  paddingTop: 10,
  // design-system/knowledge-pods.html .kp-row: padding 10px 14px, name weight 600.
  paddingRight: 14,
  paddingBottom: 10,
  paddingLeft: 14,
  iconWidth: 32,
  iconHeight: 32,
  iconRadius: "8px",
  glyphWidth: 15,
  glyphHeight: 15,
  glyphOffsetX: 8.5,
  glyphOffsetY: 8.5,
  gap: 10,
  fontSize: "13px",
  fontWeight: "600",
};
const CORPUS_ROOT =
  process.env.KEIKO_LK_E2E_CORPUS ?? "/Users/oscharko-dev/Keiko-Test-Data/Local-Knowledge-E2E";
const CORPUS_DATA_ROOT = join(CORPUS_ROOT, "fixtures");
const STATE_DIR = process.env.KEIKO_LK_E2E_STATE_DIR ?? join(CORPUS_ROOT, "state");
const DB_PATH = join(STATE_DIR, "ui", "local-knowledge", "default", "capsules.db");
const RUN_LEDGER = join(CORPUS_ROOT, "runs", "local-knowledge-regression.jsonl");
const PASS_COUNT = Number(process.env.KEIKO_LK_REGRESSION_PASSES ?? "5");
const INCLUDE_LARGE_PDF = process.env.KEIKO_LK_INCLUDE_LARGE_PDF !== "0";
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
// The ceiling the start route's request timeout used to carry while it awaited the whole job.
const INDEXING_JOB_TIMEOUT_MS = 30 * 60_000;
const GROUNDING_EVIDENCE_ROOT = "docs/design-system/evidence/3184";

const GROUNDING_EVIDENCE_MODES = [
  {
    file: "01-dark.png",
    theme: "dark",
    contrast: "no-preference",
    forcedColors: "none",
    reducedMotion: "no-preference",
  },
  {
    file: "02-light.png",
    theme: "light",
    contrast: "no-preference",
    forcedColors: "none",
    reducedMotion: "no-preference",
  },
  {
    file: "03-dark-hc.png",
    theme: "dark",
    contrast: "more",
    forcedColors: "none",
    reducedMotion: "no-preference",
  },
  {
    file: "04-light-hc.png",
    theme: "light",
    contrast: "more",
    forcedColors: "none",
    reducedMotion: "no-preference",
  },
  {
    file: "05-prefers-contrast.png",
    theme: "dark",
    contrast: "more",
    forcedColors: "none",
    reducedMotion: "no-preference",
  },
  {
    file: "06-forced-colors.png",
    theme: "dark",
    contrast: "no-preference",
    forcedColors: "active",
    reducedMotion: "no-preference",
  },
  {
    file: "07-reduced-motion.png",
    theme: "dark",
    contrast: "no-preference",
    forcedColors: "none",
    reducedMotion: "reduce",
  },
] as const;

interface CapsuleListEntry {
  readonly id: string;
  readonly displayName: string;
  readonly lifecycleState: string;
  readonly sourceCount: number;
}

interface CapsuleDetail {
  readonly capsule: CapsuleListEntry;
  readonly health: {
    readonly documentCount: number;
    readonly chunkCount: number;
    readonly vectorCount: number;
    readonly failedDocuments: number;
    readonly skippedDocuments: number;
    readonly unsupportedDocuments: number;
  };
  readonly indexingJobs: readonly {
    readonly id: string;
    readonly status: string;
    readonly totalDocuments: number;
    readonly processedDocuments: number;
    readonly failedDocuments: number;
    readonly skippedDocuments: number;
  }[];
  // Issue #1286: present once a document took the bounded progressive path.
  readonly largeDocumentHealth?: {
    readonly resourcePolicy: { readonly largeFileThresholdBytes: number };
    readonly progress: readonly {
      readonly documentId: string;
      readonly safeDisplayName: string;
      readonly phase: string;
      readonly processedPages: number;
      readonly chunkCount: number;
      readonly embeddedChunkCount: number;
      readonly coverage: string;
      readonly resumable: boolean;
    }[];
    readonly resumableDocuments: readonly string[];
    readonly partialCoverageDocuments: number;
    readonly qualityWarnings: readonly string[];
  };
}

interface CorpusPaths {
  readonly smallFiles: string;
  readonly officeFiles: string;
  readonly pdfSmall: string;
  readonly pdfLarge: string;
  readonly mixedFolder: string;
  readonly refreshCycle: string;
  readonly failureCycle: string;
  readonly oversizePicker: string;
}

function collectPageErrors(page: Page): () => void {
  const errors = watchPageErrors(page);
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return () => {
    expect(errors).toEqual([]);
  };
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function copyIfExists(from: string, to: string): boolean {
  if (!existsSync(from)) return false;
  ensureDir(join(to, ".."));
  if (!existsSync(to)) copyFileSync(from, to);
  return true;
}

// #2485: the campaign's required small PDF was previously copied from an absolute owner-machine
// path, so on CI the copy silently skipped and the corpus assertion failed on every nightly.
// Generate it deterministically instead (same in-repo approach as writeSmallXlsx and the parser
// PDF fixtures): page 1 carries a real extractable text layer (text windows + chunks), page 2 has
// no text layer at all, so extraction raises OCR_CAPABILITY_UNAVAILABLE and the document
// deterministically lands in the partial-coverage + multimodal-warning state the campaign asserts.
// The body stays above the 1024-byte KEIKO_LK_LARGE_DOC_THRESHOLD_BYTES policy so the bounded
// large-document path engages. Pure ASCII, so string offsets are byte-exact xref offsets.
function writeSmallTextLayerPdf(path: string): void {
  if (existsSync(path)) return;
  const textLines = Array.from(
    { length: 18 },
    (_, index) =>
      `(Keiko Local Knowledge persistent regression fixture, text line ${String(index + 1).padStart(2, "0")}.) Tj 0 -14 Td`,
  );
  const pageOneStream = `BT /F1 12 Tf 54 700 Td\n${textLines.join("\n")}\nET`;
  const objects: readonly string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${String(pageOneStream.length)} >> stream\n${pageOneStream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>",
    "<< /Length 0 >> stream\n\nendstream",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${String(index + 1)} 0 obj ${object} endobj\n`;
  });
  const xrefOffset = body.length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `);
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${entries.join("\n")}\n`;
  body += `trailer << /Root 1 0 R /Size ${String(objects.length + 1)} >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  writeFileSync(path, body, "latin1");
}

function writeSmallXlsx(path: string): void {
  if (existsSync(path)) return;
  const script = `
import zipfile
path = ${JSON.stringify(path)}
files = {
  "[Content_Types].xml": """<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>""",
  "_rels/.rels": """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>""",
  "xl/workbook.xml": """<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Ledger" sheetId="1" r:id="rId1"/></sheets>
</workbook>""",
  "xl/_rels/workbook.xml.rels": """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>""",
  "xl/worksheets/sheet1.xml": """<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Keiko Local Knowledge E2E</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Persistent spreadsheet fixture</t></is></c></row>
  </sheetData>
</worksheet>""",
}
with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as z:
    for name, payload in files.items():
        z.writestr(name, payload)
`;
  execFileSync("python3", ["-c", script], { stdio: "pipe" });
}

// Use a curated document when provided. A clean runner still indexes a real multipage PDF
// across progressive extraction windows, without depending on a maintainer's files.
function largePdfName(directory: string): string {
  return existsSync(join(directory, "microsoft-foundry.pdf"))
    ? "microsoft-foundry.pdf"
    : "progressive-pages.pdf";
}

function prepareLargePdf(directory: string): void {
  if (!INCLUDE_LARGE_PDF) return;
  const path = join(directory, largePdfName(directory));
  if (existsSync(path)) return;
  const pages = Array.from(
    { length: 128 },
    (_, i) => `Knowledge Pod regression, indexed page ${String(i + 1)}.`,
  );
  writeFileSync(path, buildTextPdf(pages), { flag: "wx" });
}

function ensureCorpus(): CorpusPaths {
  const paths: CorpusPaths = {
    smallFiles: join(CORPUS_DATA_ROOT, "small-files"),
    officeFiles: join(CORPUS_DATA_ROOT, "office-files"),
    pdfSmall: join(CORPUS_DATA_ROOT, "pdf-small"),
    pdfLarge: join(CORPUS_DATA_ROOT, "pdf-large"),
    mixedFolder: join(CORPUS_DATA_ROOT, "mixed-folder"),
    refreshCycle: join(CORPUS_DATA_ROOT, "refresh-cycle"),
    failureCycle: join(CORPUS_DATA_ROOT, "failure-cycle"),
    oversizePicker: join(CORPUS_DATA_ROOT, "oversize-picker"),
  };
  ensureDir(CORPUS_DATA_ROOT);
  Object.values(paths).forEach(ensureDir);
  ensureDir(join(CORPUS_ROOT, "runs"));
  ensureDir(join(paths.mixedFolder, "nested"));
  for (const entry of readdirSync(paths.refreshCycle)) {
    if (entry.startsWith("added-pass-")) {
      rmSync(join(paths.refreshCycle, entry), { force: true });
    }
  }

  writeFileSync(
    join(paths.smallFiles, "readme.md"),
    "# Local Knowledge E2E\n\nSmall markdown fixture.\n",
    "utf8",
  );
  writeFileSync(join(paths.smallFiles, "notes.txt"), "plain text fixture for indexing\n", "utf8");
  writeFileSync(
    join(paths.smallFiles, "data.json"),
    JSON.stringify({ fixture: true, count: 3 }, null, 2),
    "utf8",
  );
  writeFileSync(join(paths.smallFiles, "records.csv"), "id,name\n1,alpha\n2,beta\n", "utf8");
  writeFileSync(
    join(paths.smallFiles, "page.html"),
    "<h1>HTML fixture</h1><p>Knowledge text.</p>\n",
    "utf8",
  );

  writeFileSync(
    join(paths.mixedFolder, "nested", "nested.md"),
    "# Nested\n\nNested supported fixture.\n",
    "utf8",
  );
  writeFileSync(
    join(paths.mixedFolder, "unsupported.bin"),
    "not a supported document format\n",
    "utf8",
  );
  writeFileSync(
    join(paths.refreshCycle, "source.md"),
    "# Refresh cycle\n\nInitial content.\n",
    "utf8",
  );
  writeFileSync(
    join(paths.refreshCycle, "deleted-before-refresh.md"),
    "This file is deleted during refresh tests.\n",
    "utf8",
  );
  writeFileSync(
    join(paths.failureCycle, "broken.pdf"),
    "%PDF-1.7\nbroken local knowledge fixture\n",
    "utf8",
  );
  writeFileSync(
    join(paths.oversizePicker, "tiny.md"),
    "# Tiny\n\nPicker control fixture.\n",
    "utf8",
  );

  copyIfExists(
    "/Users/oscharko-dev/Keiko-Test-Data/BlogArticle/NeuroAI.docx",
    join(paths.officeFiles, "neuroai.docx"),
  );
  writeSmallXlsx(join(paths.officeFiles, "ledger.xlsx"));
  writeSmallTextLayerPdf(join(paths.pdfSmall, "small-text-layer.pdf"));
  copyIfExists(
    "/Users/oscharko-dev/Keiko-Test-Data/AI-Foundry/img/Was ist Foundry Agent Service.png",
    join(paths.mixedFolder, "foundry-agent-service.png"),
  );
  copyIfExists(
    "/Users/oscharko-dev/Keiko-Test-Data/AI-Foundry/azure-landing-zone-architecture-diagram-hub-spoke.svg",
    join(paths.mixedFolder, "architecture.svg"),
  );
  copyIfExists(
    "/Users/oscharko-dev/Keiko-Test-Data/AI-Foundry/links/Microsoft Foundry.webloc",
    join(paths.mixedFolder, "microsoft-foundry.webloc"),
  );
  copyIfExists(
    "/Users/oscharko-dev/Keiko-Test-Data/AI-Foundry/microsoft-foundry.pdf",
    join(paths.pdfLarge, "microsoft-foundry.pdf"),
  );

  prepareLargePdf(paths.pdfLarge);
  const oversizeFile = join(paths.oversizePicker, "too-large.pdf");
  if (!existsSync(oversizeFile) || statSync(oversizeFile).size <= MAX_FILE_BYTES) {
    writeFileSync(oversizeFile, "%PDF-1.7\nsparse picker limit fixture\n", "utf8");
    truncateSync(oversizeFile, MAX_FILE_BYTES + 1);
  }

  return paths;
}

function resetMutableCorpus(paths: CorpusPaths): void {
  for (const entry of readdirSync(paths.refreshCycle)) {
    if (entry.startsWith("added-pass-")) {
      rmSync(join(paths.refreshCycle, entry), { force: true });
    }
  }
  writeFileSync(
    join(paths.refreshCycle, "source.md"),
    "# Refresh cycle\n\nInitial content.\n",
    "utf8",
  );
  writeFileSync(
    join(paths.refreshCycle, "deleted-before-refresh.md"),
    "This file is deleted during refresh tests.\n",
    "utf8",
  );
  writeFileSync(
    join(paths.failureCycle, "broken.pdf"),
    "%PDF-1.7\nbroken local knowledge fixture\n",
    "utf8",
  );
}

function resetLocalKnowledgeDb(): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${DB_PATH}${suffix}`, { force: true });
  }
}

function sqlScalar(sql: string): number {
  // #2485: the CLI reads the SAME database the live BFF is writing; without a busy timeout a
  // concurrent write lock surfaces as "database is locked (5)". Let sqlite wait it out.
  const output = execFileSync("sqlite3", ["-cmd", ".timeout 10000", DB_PATH, sql], {
    encoding: "utf8",
  }).trim();
  return Number(output);
}

function sqlQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function countRows(table: string, capsuleId?: string): number {
  const where = capsuleId === undefined ? "" : ` WHERE capsule_id = ${sqlQuote(capsuleId)}`;
  return sqlScalar(`SELECT COUNT(*) FROM ${table}${where};`);
}

function markFirstLargeDocumentCheckpointResumable(capsuleId: string): void {
  const now = Date.now();
  const diagnostics = JSON.stringify([
    {
      code: "E2E_INTERRUPTED",
      message: "E2E checkpoint interruption for Resume control coverage",
    },
  ]);
  execFileSync("sqlite3", [
    "-cmd",
    ".timeout 10000",
    DB_PATH,
    `UPDATE extraction_checkpoints
       SET phase = 'cancelled',
           updated_at = ${now.toString()},
           terminal_diagnostics_json = ${sqlQuote(diagnostics)}
       WHERE capsule_id = ${sqlQuote(capsuleId)}
         AND document_id = (
           SELECT document_id
             FROM extraction_checkpoints
            WHERE capsule_id = ${sqlQuote(capsuleId)}
            ORDER BY document_id
            LIMIT 1
         );`,
  ]);
  expect(
    sqlScalar(
      `SELECT COUNT(*) FROM extraction_checkpoints WHERE capsule_id = ${sqlQuote(
        capsuleId,
      )} AND phase = 'cancelled';`,
    ),
  ).toBeGreaterThan(0);
}

function assertNoRowsForCapsule(capsuleId: string): void {
  for (const table of [
    "capsule_sources",
    "documents",
    "document_texts",
    "document_text_windows",
    "extraction_checkpoints",
    "chunks",
    "vectors",
    "parser_diagnostics",
    "indexing_jobs",
    "capsule_set_members",
  ]) {
    expect(countRows(table, capsuleId), `${table} should be empty after delete`).toBe(0);
  }
}

function appendLedger(entry: Record<string, unknown>): void {
  appendFileSync(
    RUN_LEDGER,
    `${JSON.stringify({ ...entry, recordedAt: new Date().toISOString() })}\n`,
    "utf8",
  );
}

async function apiJson<T>(
  request: APIRequestContext,
  method: "get" | "post" | "patch" | "delete",
  path: string,
  data?: unknown,
  expectedStatus?: number,
): Promise<T> {
  const options = {
    data,
    timeout: 30 * 60_000,
    ...(method === "get" ? {} : { headers: MUTATION_HEADERS }),
  };
  const response = await request[method](path, options);
  if (expectedStatus !== undefined) {
    expect(response.status(), await response.text()).toBe(expectedStatus);
  } else {
    expect(response.ok(), await response.text()).toBe(true);
  }
  if (response.status() === 204) return undefined as T;
  return (await response.json()) as T;
}

async function ensureProject(request: APIRequestContext): Promise<void> {
  await apiJson(request, "post", "/api/projects", {
    path: CORPUS_DATA_ROOT,
    name: "Local Knowledge E2E",
  });
}

async function createCapsule(request: APIRequestContext, displayName: string): Promise<string> {
  const body = await apiJson<{ capsule: { id: string } }>(
    request,
    "post",
    "/api/local-knowledge/capsules",
    { displayName },
    201,
  );
  return body.capsule.id;
}

async function connectFolder(
  request: APIRequestContext,
  capsuleId: string,
  rootPath: string,
): Promise<void> {
  await apiJson(
    request,
    "post",
    `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}/connection`,
    { scope: { kind: "folder", rootPath, recursive: true }, displayName: basename(rootPath) },
    201,
  );
}

async function connectFiles(
  request: APIRequestContext,
  capsuleId: string,
  rootPath: string,
  files: readonly string[],
): Promise<void> {
  await apiJson(
    request,
    "post",
    `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}/connection`,
    // Evidence-safe source label: file names are rejected by the Knowledge Pod text policy.
    { scope: { kind: "files", rootPath, files }, displayName: basename(rootPath) },
    201,
  );
}

async function connectRepository(
  request: APIRequestContext,
  capsuleId: string,
  repositoryRoot: string,
): Promise<void> {
  await apiJson(
    request,
    "post",
    `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}/connection`,
    { scope: { kind: "repository", repositoryRoot }, displayName: basename(repositoryRoot) },
    201,
  );
}

async function detail(request: APIRequestContext, capsuleId: string): Promise<CapsuleDetail> {
  return apiJson<CapsuleDetail>(
    request,
    "get",
    `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}`,
  );
}

type TerminalIndexingStatus = "succeeded" | "failed" | "cancelled";
type IndexingJob = CapsuleDetail["indexingJobs"][number];

interface IndexingAdmission {
  readonly ok: boolean;
  readonly capsuleId: string;
  readonly jobId?: string;
}

const TERMINAL_INDEXING_STATUS_PATTERN = /^(succeeded|failed|cancelled)$/u;

// Since #3221 the start route is detached: it answers 202 as soon as the job is admitted and the
// persisted job row is the source of truth (the UI polls the same row). Starting is therefore
// asserted as 202, and the outcome is awaited through the capsule detail's job history — never a
// sleep. The repository pod path mints its job id inside its own refresh flow, so the 202 body
// carries no `jobId` there; the job is then the one row that did not exist before the request.
async function indexCapsule(
  request: APIRequestContext,
  capsuleId: string,
  expectedOutcome: TerminalIndexingStatus = "succeeded",
): Promise<void> {
  const knownJobIds = new Set((await detail(request, capsuleId)).indexingJobs.map((job) => job.id));
  const accepted = await apiJson<IndexingAdmission>(
    request,
    "post",
    `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}/index`,
    { confirm: true },
    202,
  );
  expect(accepted).toMatchObject({ ok: true, capsuleId });
  await expectIndexingOutcome(
    request,
    capsuleId,
    (job) => (accepted.jobId === undefined ? !knownJobIds.has(job.id) : job.id === accepted.jobId),
    expectedOutcome,
  );
}

async function expectIndexingOutcome(
  request: APIRequestContext,
  capsuleId: string,
  matchesJob: (job: IndexingJob) => boolean,
  expectedOutcome: TerminalIndexingStatus = "succeeded",
): Promise<void> {
  const findJob = async (): Promise<IndexingJob | undefined> =>
    (await detail(request, capsuleId)).indexingJobs.find(matchesJob);
  // Admission is bounded by the default expectation timeout; the run itself by the ceiling above.
  await expect
    .poll(async () => (await findJob()) !== undefined, {
      message: "the accepted indexing job never appeared in the capsule job history",
    })
    .toBe(true);
  await expect
    .poll(async () => (await findJob())?.status ?? "missing", {
      message: "the accepted indexing job never reached a terminal status",
      timeout: INDEXING_JOB_TIMEOUT_MS,
      intervals: [250, 500, 1_000, 2_000],
    })
    .toMatch(TERMINAL_INDEXING_STATUS_PATTERN);
  expect((await findJob())?.status).toBe(expectedOutcome);
}

async function reindexCapsule(
  request: APIRequestContext,
  capsuleId: string,
  mode: "changed-files" | "repair-failed",
): Promise<void> {
  await apiJson(
    request,
    "post",
    `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}/reindex`,
    { capsuleId, mode },
    200,
  );
}

async function expectIndexed(
  request: APIRequestContext,
  capsuleId: string,
): Promise<CapsuleDetail> {
  const current = await detail(request, capsuleId);
  expect(current.capsule.lifecycleState).toBe("ready");
  expect(current.health.documentCount).toBeGreaterThan(0);
  expect(current.health.chunkCount).toBeGreaterThan(0);
  expect(current.health.vectorCount).toBe(current.health.chunkCount);
  expect(countRows("documents", capsuleId)).toBe(current.health.documentCount);
  expect(countRows("chunks", capsuleId)).toBe(current.health.chunkCount);
  expect(countRows("vectors", capsuleId)).toBe(current.health.vectorCount);
  return current;
}

// The large-documents section lives inside the one collapsed "Technical details" disclosure on the
// pod page (design-system/knowledge-pods.html#pod) — open it before asserting the region.
// The page remembers that Technical details were open, so a later visit must not click them shut.
async function openAdvancedDiagnostics(page: Page): Promise<void> {
  const details = page.getByTestId("pod-technical-details");
  await expect(details).toBeVisible();
  await expect(async () => {
    if ((await details.getAttribute("open")) === null) {
      await page.getByText("Technical details", { exact: true }).click();
    }
    await expect(details).toHaveAttribute("open", "", { timeout: 1_000 });
  }).toPass();
}

// Inside Technical details every topic is one closed row (Index, Large documents, Maintenance,
// Limits, …); open the named row before asserting what it holds.
async function openTechnicalRow(page: Page, id: string): Promise<void> {
  const row = page.getByTestId(`pod-tech-${id}`);
  if ((await row.getAttribute("open")) === null) await row.locator("summary").first().click();
}

async function assertSmallPdfLargeDocumentEvidence(
  request: APIRequestContext,
  page: Page,
  smallPdfDetail: CapsuleDetail,
  smallPdfId: string,
): Promise<void> {
  expect(smallPdfDetail.largeDocumentHealth).toBeDefined();
  expect(smallPdfDetail.largeDocumentHealth?.progress.length ?? 0).toBeGreaterThan(0);
  expect(smallPdfDetail.largeDocumentHealth?.resourcePolicy.largeFileThresholdBytes).toBe(1024);
  const pdfProgress = smallPdfDetail.largeDocumentHealth?.progress.find((progress) =>
    progress.safeDisplayName.includes("small-text-layer.pdf"),
  );
  expect(pdfProgress).toBeDefined();
  if (pdfProgress === undefined) throw new Error("Missing large-document progress row");
  expect(pdfProgress.phase).toBe("complete");
  expect(pdfProgress.processedPages).toBeGreaterThan(0);
  expect(pdfProgress.chunkCount).toBeGreaterThan(0);
  expect(pdfProgress.embeddedChunkCount).toBe(pdfProgress.chunkCount);
  expect(pdfProgress.coverage).toBe("partial");
  expect(smallPdfDetail.largeDocumentHealth?.partialCoverageDocuments).toBeGreaterThan(0);
  expect(smallPdfDetail.largeDocumentHealth?.qualityWarnings.join("\n")).toContain(
    "multimodal capability",
  );
  expect(countRows("document_text_windows", smallPdfId)).toBeGreaterThan(0);
  expect(countRows("extraction_checkpoints", smallPdfId)).toBeGreaterThan(0);
  await page.goto(`/local-knowledge/capsule?capsuleId=${encodeURIComponent(smallPdfId)}`);
  await openAdvancedDiagnostics(page);
  await openTechnicalRow(page, "large");
  const largeDocuments = page.getByRole("region", { name: "Large documents" });
  await expect(largeDocuments.getByRole("heading", { name: "Large documents" })).toBeVisible();
  await expect(largeDocuments.getByRole("status")).toHaveText("Idle");
  await expect(largeDocuments.getByText("small-text-layer.pdf")).toBeVisible();
  await expect(largeDocuments.getByText("Complete")).toBeVisible();
  await expect(largeDocuments.getByText("partial coverage", { exact: true })).toBeVisible();
  await expect(
    largeDocuments.getByText(
      `${pdfProgress.processedPages.toString()} pages · ${pdfProgress.embeddedChunkCount.toString()}/${pdfProgress.chunkCount.toString()} ${pdfProgress.chunkCount === 1 ? "chunk" : "chunks"} embedded`,
    ),
  ).toBeVisible();
  await expect(
    largeDocuments.getByText(/^1 document processed with partial coverage/u),
  ).toBeVisible();
  await expect(largeDocuments.getByText(/multimodal capability/u)).toBeVisible();
  await assertLargeDocumentResumeControl(request, page, largeDocuments, smallPdfId);
}

async function assertLargeDocumentResumeControl(
  request: APIRequestContext,
  page: Page,
  largeDocuments: ReturnType<Page["getByRole"]>,
  smallPdfId: string,
): Promise<void> {
  markFirstLargeDocumentCheckpointResumable(smallPdfId);
  const interruptedDetail = await detail(request, smallPdfId);
  const interruptedProgress = interruptedDetail.largeDocumentHealth?.progress.find((progress) =>
    progress.safeDisplayName.includes("small-text-layer.pdf"),
  );
  expect(interruptedProgress).toBeDefined();
  expect(interruptedProgress?.phase).toBe("cancelled");
  expect(interruptedProgress?.resumable).toBe(true);
  expect(interruptedDetail.largeDocumentHealth?.resumableDocuments.length ?? 0).toBeGreaterThan(0);
  await page.goto(`/local-knowledge/capsule?capsuleId=${encodeURIComponent(smallPdfId)}`);
  await openAdvancedDiagnostics(page);
  await openTechnicalRow(page, "large");
  await expect(largeDocuments.getByText("Cancelled")).toBeVisible();
  await expect(largeDocuments.getByText(/resumable/u)).toBeVisible();
  await expect(
    largeDocuments.getByRole("button", {
      name: "Resume interrupted large-document processing",
      exact: true,
    }),
  ).toBeVisible();
}

async function openLocalKnowledge(page: Page): Promise<void> {
  await page.goto("/");
  const heading = page.getByRole("heading", { name: "Knowledge Pods", level: 1 });
  // #2485: the rail button TOGGLES the window, and the shell may still be hydrating when the
  // first click lands, so a lost click must be retried — but never tightly, or the retry click
  // closes the freshly opened window again. At most three clicks, each given a bounded window
  // to take effect.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await heading.count()) > 0) break;
    await page.getByRole("button", { name: "Knowledge Pods", exact: true }).click();
    const appeared = await heading
      .waitFor({ state: "attached", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (appeared) break;
  }
  await expect(heading).toBeVisible();
}

async function resetWorkspaceState(page: Page): Promise<void> {
  // Pair the browser through the real launcher-fragment handshake first: the shell's active chat
  // reads its private draft and skill selection on every load, and an unpaired browser answers
  // those 404 (ADR-0114 D1), a console error this pass must not produce. The session cookie then
  // carries every later navigation and reload of the pass.
  await page.goto(`/${editorM11PairingFragment("local-knowledge-regression")}`);
  await page.evaluate(
    ({ storageKeys }) => {
      window.localStorage.removeItem(storageKeys.workspace);
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, undefined),
  );
}

async function captureGroundingCatalogEvidence(
  page: Page,
  chatWindow: ReturnType<Page["getByRole"]>,
): Promise<void> {
  const captures: Record<string, unknown>[] = [];
  const a11yCaptures: Record<string, unknown>[] = [];
  for (const mode of GROUNDING_EVIDENCE_MODES) {
    await page.emulateMedia({
      colorScheme: mode.theme,
      contrast: mode.contrast,
      forcedColors: mode.forcedColors,
      reducedMotion: mode.reducedMotion,
    });
    await page.evaluate(({ theme, contrast }) => {
      document.documentElement.dataset.theme = theme;
      if (contrast === "more") document.documentElement.dataset.hc = "more";
      else delete document.documentElement.dataset.hc;
    }, mode);
    await chatWindow.screenshot({
      path: evidenceScreenshotPath(`${GROUNDING_EVIDENCE_ROOT}/${mode.file}`),
    });
    const violations = await runAxe(
      page,
      '.window[data-window-id="local-knowledge-catalog-refresh-chat"]',
    );
    const serious = seriousOrCritical(violations);
    expect(serious, formatViolations(serious)).toEqual([]);
    captures.push({
      ...mode,
      menuHasFreshPod: await page
        .getByRole("option", { name: "Knowledge Pod: Grounding catalog fresh" })
        .isVisible(),
      selectedUnavailable: await page
        .getByRole("option", { name: "Knowledge Pod (unavailable)" })
        .count(),
    });
    a11yCaptures.push({ file: mode.file, seriousOrCriticalViolations: serious.length });
  }

  await page.setViewportSize({ width: 560, height: 820 });
  await chatWindow.screenshot({
    path: evidenceScreenshotPath(`${GROUNDING_EVIDENCE_ROOT}/08-responsive-560.png`),
  });
  const sourceSha256 = createHash("sha256")
    .update(readFileSync("packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx"))
    .digest("hex");
  const proof = {
    issue: 3184,
    verdict: "PASS",
    proofType: "browser-capture-plus-axe-core",
    sourceSha256,
    captures,
    responsive: { file: "08-responsive-560.png", viewport: { width: 560, height: 820 } },
  };
  writeFileSync(
    evidenceArtifactPath(`${GROUNDING_EVIDENCE_ROOT}/grounding-catalog-fidelity-proof.json`),
    `${JSON.stringify(proof, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    evidenceArtifactPath(`${GROUNDING_EVIDENCE_ROOT}/a11y-proof.json`),
    `${JSON.stringify({ issue: 3184, verdict: "PASS", captures: a11yCaptures }, null, 2)}\n`,
    "utf8",
  );
}

async function uiCreateCapsule(page: Page, displayName: string): Promise<KnowledgeCapsule> {
  await page.getByRole("button", { name: "Create pod", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Documents/u }).click();
  const createDialog = page.getByRole("dialog", { name: "New Knowledge Pod" });
  await expect(createDialog.getByRole("textbox")).toHaveCount(1);
  await expect(createDialog.getByRole("radio")).toHaveCount(0);
  await expect(createDialog.getByRole("checkbox")).toHaveCount(0);
  await expect(createDialog.getByRole("combobox")).toHaveCount(0);
  await expect(createDialog.getByRole("group")).toHaveCount(0);
  await createDialog.getByRole("button", { name: "Create pod", exact: true }).click();
  await expect(createDialog.getByRole("alert")).toHaveText("Pod display name is required.");
  await createDialog.getByLabel("Name", { exact: true }).fill(displayName);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/local-knowledge/capsules",
  );
  await createDialog.getByRole("button", { name: "Create pod", exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({ displayName: displayName.trim() });
  const body = (await response.json()) as { readonly capsule: KnowledgeCapsule };
  const { capsule } = body;
  expect(capsule).toMatchObject({
    id: expect.any(String),
    displayName: displayName.trim(),
    modelUsePolicy: standardPodModelUsePolicy(),
  });
  await expect(page.getByRole("heading", { name: displayName.trim(), exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add documents", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to all Knowledge Pods", exact: true }).click();
  await expect(
    page.getByRole("article", { name: `Knowledge Pod: ${displayName.trim()}` }),
  ).toBeVisible();
  return capsule;
}

async function uiOpenCapsuleMenu(page: Page, displayName: string): Promise<Locator> {
  const row = page.getByRole("article", { name: `Knowledge Pod: ${displayName}` });
  await row.getByRole("button", { name: `More for ${displayName}` }).click();
  return row.getByRole("menu", { name: `More for ${displayName}` });
}

async function uiOpenCapsuleDetails(page: Page, displayName: string): Promise<void> {
  const menu = await uiOpenCapsuleMenu(page, displayName);
  await menu.getByRole("menuitem", { name: "Open", exact: true }).click();
}

async function expectPodRowFits(row: Locator, width: number): Promise<void> {
  await expect
    .poll(
      () =>
        row.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const contained = Array.from(
            element.querySelectorAll("button, .lk-capsule-name, .acx-card-title, .acx-empty, h2"),
          ).every((child) => {
            const control = child.getBoundingClientRect();
            return (
              control.left >= bounds.left - 1 &&
              control.right <= bounds.right + 1 &&
              control.top >= bounds.top - 1 &&
              control.bottom <= bounds.bottom + 1
            );
          });
          return {
            contained,
            overflow: element.scrollWidth > element.clientWidth + 1,
          };
        }),
      { message: `Pod content fits its row at ${String(width)}px` },
    )
    .toEqual({ contained: true, overflow: false });
}

function podRowGeometry(element: Element): Record<string, number | string> | null {
  const icon = element.querySelector(".lk-capsule-icon");
  const glyph = icon?.firstElementChild;
  const info = element.querySelector(".lk-capsule-info");
  const name = element.querySelector(".lk-capsule-name");
  if (icon === null || glyph === null || glyph === undefined || info === null || name === null)
    return null;
  const round = (value: number): number => Math.round(value * 100) / 100;
  const row = element.getBoundingClientRect();
  const iconBox = icon.getBoundingClientRect();
  const glyphBox = glyph.getBoundingClientRect();
  const nameBox = name.getBoundingClientRect();
  const rowStyle = getComputedStyle(element);
  const nameStyle = getComputedStyle(name);
  return {
    rowHeight: round(row.height),
    paddingTop: Number.parseFloat(rowStyle.paddingTop),
    paddingRight: Number.parseFloat(rowStyle.paddingRight),
    paddingBottom: Number.parseFloat(rowStyle.paddingBottom),
    paddingLeft: Number.parseFloat(rowStyle.paddingLeft),
    iconWidth: round(iconBox.width),
    iconHeight: round(iconBox.height),
    iconRadius: getComputedStyle(icon).borderRadius,
    glyphWidth: round(glyphBox.width),
    glyphHeight: round(glyphBox.height),
    glyphOffsetX: round(glyphBox.left - iconBox.left),
    glyphOffsetY: round(glyphBox.top - iconBox.top),
    gap: round(info.getBoundingClientRect().left - iconBox.right),
    fontSize: nameStyle.fontSize,
    fontWeight: nameStyle.fontWeight,
    iconX: round(iconBox.left),
    glyphX: round(glyphBox.left),
    nameX: round(nameBox.left),
  };
}

async function expectPodRowsMatch(page: Page, knowledgeRow: Locator): Promise<void> {
  const jiraSection = page.getByRole("region", { name: "Jira", exact: true });
  const jiraRow = jiraSection.getByTestId("acx-connector");
  await expect
    .poll(async () => {
      const knowledge = await knowledgeRow.evaluate(podRowGeometry);
      const jira = await jiraRow.evaluate(podRowGeometry);
      if (knowledge === null || jira === null) return null;
      const {
        iconX: knowledgeIconX,
        glyphX: knowledgeGlyphX,
        nameX: knowledgeNameX,
        ...knowledgeLayout
      } = knowledge;
      const { iconX: jiraIconX, glyphX: jiraGlyphX, nameX: jiraNameX, ...jiraLayout } = jira;
      // Each group of the one list: its heading to its first row is the same distance.
      const knowledgeGap = await knowledgeRow.evaluate((element) => {
        const header = element.closest('[data-testid="pod-list-frame"]')?.querySelector("h2");
        return header === null || header === undefined
          ? null
          : element.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
      });
      const jiraGap = await jiraSection.evaluate((element) => {
        const header = element.querySelector("h2");
        const row = element.querySelector('[data-testid="acx-connector"]');
        return header === null || row === null
          ? null
          : row.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
      });
      return {
        knowledge: knowledgeLayout,
        jira: jiraLayout,
        aligned:
          knowledgeIconX === jiraIconX &&
          knowledgeGlyphX === jiraGlyphX &&
          knowledgeNameX === jiraNameX,
        equalHeaderSpacing:
          knowledgeGap !== null && jiraGap !== null && Math.abs(knowledgeGap - jiraGap) < 0.1,
      };
    })
    .toEqual({
      knowledge: EXPECTED_POD_ROW_LAYOUT,
      jira: EXPECTED_POD_ROW_LAYOUT,
      aligned: true,
      equalHeaderSpacing: true,
    });
}

// One list (design-system/knowledge-pods.html): Jira Pods are a group of the same list, headed
// "Jira", with the same row as a Knowledge Pod. No Jira Pod means no group and no placeholder; a Jira
// Pod is created from the page's one Create menu.
async function expectJiraPodSection(page: Page, healthy: boolean, width: number): Promise<void> {
  const section = page.getByRole("region", { name: "Jira", exact: true });
  if (!healthy) {
    await expect(section).toHaveCount(0);
    await expect(page.getByText("No Jira Pods yet.", { exact: true })).toHaveCount(0);
    return;
  }
  await expect(section.getByRole("heading")).toHaveCount(1);
  await expect(section.getByRole("heading", { name: "Jira", exact: true })).toBeVisible();
  await expectPodRowFits(section, width);
  const card = section.getByTestId("acx-connector");
  await expect(card.locator(".lk-capsule-name")).toHaveText(JIRA_LAYOUT_POD.displayName);
  await expect
    .poll(() =>
      card
        .getByRole("img", { name: "Jira", exact: true })
        .evaluate(
          (element) =>
            element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0,
        ),
    )
    .toBe(true);
  // The row names the host, never the full address, and says its state in words.
  await expect(card.getByText(JIRA_LAYOUT_POD.baseUrl, { exact: true })).toHaveCount(0);
  await expect(card.getByText("jira.example.invalid", { exact: true })).toBeVisible();
  await expect(card.getByTestId("acx-pod-state")).toHaveText("Connected");
  // Include guidance hidden from assistive technology by the card's single announcement.
  await expect(card.locator("section[data-compact]")).toHaveCount(0);
  // Drag identity, Use in chat, a visible Delete, and More: the same four as a Knowledge Pod row.
  await expect(card.getByRole("button")).toHaveCount(4);
  await expect(
    card.getByRole("button", { name: `Use in chat: ${JIRA_LAYOUT_POD.displayName}`, exact: true }),
  ).toBeVisible();
  await expect(
    card.getByRole("button", { name: `Delete ${JIRA_LAYOUT_POD.displayName}`, exact: true }),
  ).toBeVisible();
  await expectPodRowFits(card, width);
  const actions = card.getByRole("button", {
    name: `More actions: ${JIRA_LAYOUT_POD.displayName}`,
  });
  await actions.click();
  await expect(
    card.getByRole("menuitem", { name: "Verify connection", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
}

async function uiRenameCapsule(page: Page, fromName: string, toName: string): Promise<void> {
  await uiOpenCapsuleDetails(page, fromName);
  await expect(page.getByRole("heading", { name: fromName })).toBeVisible();
  await page.getByRole("button", { name: `Rename Knowledge Pod ${fromName}` }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("heading", { name: fromName })).toBeVisible();
  await page.getByRole("button", { name: `Rename Knowledge Pod ${fromName}` }).click();
  const renameForm = page.getByRole("form", { name: "Rename Knowledge Pod" });
  const input = renameForm.getByLabel("Display name", { exact: true });
  await input.fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Display name is required.")).toBeVisible();
  await input.fill(toName);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: toName })).toBeVisible();
  await page.getByRole("button", { name: "Back to all Knowledge Pods" }).click();
  await expect(page.getByRole("article", { name: `Knowledge Pod: ${toName}` })).toBeVisible();
}

// Repair/re-embed/rebuild live in Technical details › Maintenance and the size limit in
// Technical details › Limits on the pod page; Process changes sits in the header's ⋯ menu and
// Delete in the header itself.
async function openTechnicalDetailsRow(page: Page, id: "limits"): Promise<void> {
  await openAdvancedDiagnostics(page);
  await openTechnicalRow(page, id);
}

// One "Add documents" button. The stubbed capability lists no combined dialog, so the button opens
// the Folder… / Files… menu (the Windows and Linux path).
async function chooseDocuments(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add documents", exact: true }).click();
  await page.getByRole("menuitem", { name: "Files…", exact: true }).click();
}

// Epic #1941 (ADR-0118) — the picker buttons open the NATIVE OS dialog through the BFF. Real OS
// dialogs are
// never allowed in deterministic CI, so both native-dialog endpoints are stubbed at the browser
// network layer: the capability answers "supported" (CI runs on Linux where the real BFF answers
// false), and the open route first reports a user cancellation, then a validated two-file pick.
// This proves the UI contract end-to-end: cancellation mutates nothing, a pick folds into the
// shared root + relative files, and the add connects exactly that source.
// #2485: the capability answer is module-memoized in the UI for the whole session
// (nativeFileDialogSupported caches its first result). On Linux CI the real BFF answers
// unsupported, so the stub MUST be registered before the app's very first capability fetch
// (the rename step already mounts the detail page) — register it at pass start, not inside
// the picker step. On macOS the real answer is true, which previously masked the ordering bug.
async function stubNativeFileDialog(page: Page, smallFilesRoot: string): Promise<void> {
  await page.route("**/api/native-file-dialog/capability", async (route) => {
    await route.fulfill({ json: { supported: true } });
  });
  let openCalls = 0;
  await page.route("**/api/native-file-dialog/open", async (route) => {
    openCalls += 1;
    if (openCalls === 1) {
      await route.fulfill({ json: { cancelled: true, selections: [] } });
      return;
    }
    await route.fulfill({
      json: {
        cancelled: false,
        selections: [
          { path: join(smallFilesRoot, "readme.md"), kind: "file" },
          { path: join(smallFilesRoot, "notes.txt"), kind: "file" },
        ],
      },
    });
  });
}

async function uiExercisePicker(
  page: Page,
  capsuleId: string,
  capsuleName: string,
): Promise<string> {
  const smallFilesRoot = join(CORPUS_DATA_ROOT, "small-files");
  await uiOpenCapsuleDetails(page, capsuleName);
  // The size limit sits in Technical details › Limits. #3687 (501e8d199) pinned the shared byte
  // presenter to exactly one fraction digit ("1.0 GB"; format.test.ts holds the same pin): the
  // row's summary and its body both show it.
  await openTechnicalDetailsRow(page, "limits");
  const limits = page.getByTestId("pod-tech-limits");
  await expect(limits.getByText("1.0 GB per file · no time limit", { exact: true })).toBeVisible();
  await expect(limits.getByText(/A file may be up to 1\.0 GB\./u)).toBeVisible();
  // First pick: the user cancels the native dialog — a non-event that connects nothing.
  let connections = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/connection")) {
      connections += 1;
    }
  });
  await chooseDocuments(page);
  await expect(page.getByRole("button", { name: "Add documents", exact: true })).toBeEnabled();
  expect(connections).toBe(0);

  // Adding the second pick both connects the files and starts a job for this Pod.
  const podRoute = `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}`;
  const [connection, indexed] = await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" && new URL(request.url()).pathname === `${podRoute}/connection`,
    ),
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `${podRoute}/index`,
    ),
    chooseDocuments(page),
  ]);
  const body = connection.postDataJSON() as {
    readonly scope: { readonly rootPath: string; readonly files: readonly string[] };
  };
  expect(body.scope.rootPath).toBe(smallFilesRoot);
  expect([...body.scope.files].sort()).toEqual(["notes.txt", "readme.md"]);
  expect(indexed.status(), await indexed.text()).toBe(202);
  const admitted = (await indexed.json()) as IndexingAdmission;
  expect(admitted).toMatchObject({ ok: true, capsuleId });
  if (typeof admitted.jobId !== "string" || admitted.jobId === "") {
    throw new Error("The document picker did not report its indexing job.");
  }
  await page.getByRole("button", { name: "Back to all Knowledge Pods" }).click();
  await page.unroute("**/api/native-file-dialog/open");
  await page.unroute("**/api/native-file-dialog/capability");
  return admitted.jobId;
}

// Delete sits quietly in the pod page header and opens the shared delete dialog: asked once,
// no typed name.
async function uiDeleteCapsule(page: Page, displayName: string): Promise<void> {
  await uiOpenCapsuleDetails(page, displayName);
  const deleteButton = page.getByRole("button", { name: `Delete Knowledge Pod ${displayName}` });
  await deleteButton.click();
  const dialog = page.getByRole("alertdialog", { name: `Delete “${displayName}”?`, exact: true });
  await expect(
    dialog.getByText("Your files in fixtures › small-files (2 selected files) stay untouched.", {
      exact: true,
    }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("heading", { name: displayName })).toBeVisible();
  await deleteButton.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete pod", exact: true })
    .click();
  // AUDIT-E1821-001: the pod is a set member at this call site, so the affected-sets notice
  // gates navigation back to the list until acknowledged.
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Pods", level: 1 })).toBeVisible();
  await expect(page.getByRole("article", { name: `Knowledge Pod: ${displayName}` })).toHaveCount(0);
}

async function uiCombineCapsules(
  page: Page,
  setName: string,
  firstCapsuleName: string,
  secondCapsuleName: string,
): Promise<void> {
  await expect(
    page.getByRole("article", { name: `Knowledge Pod: ${firstCapsuleName}` }),
  ).toBeVisible();
  await expect(
    page.getByRole("article", { name: `Knowledge Pod: ${secondCapsuleName}` }),
  ).toBeVisible();
  // Collections are created from the one "Create pod" menu (knowledge-pods.html, slice 1).
  await page.getByRole("button", { name: "Create pod", exact: true }).click();
  const combineItem = page.getByRole("menuitem", { name: /^Collection/u });
  await expect(combineItem).not.toHaveAttribute("aria-disabled", "true");
  await combineItem.click();
  const dialog = page.getByRole("dialog", { name: "Create Knowledge Pod Set" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Create Knowledge Pod Set" }).click();
  await expect(page.getByText("Knowledge Pod Set name is required.")).toBeVisible();
  await dialog.getByRole("textbox", { name: "Knowledge Pod Set name" }).fill(setName);
  await dialog.getByRole("button", { name: "Create Knowledge Pod Set" }).click();
  await expect(page.getByText("Select at least one Knowledge Pod to combine.")).toBeVisible();
  await dialog
    .getByRole("checkbox", { name: new RegExp(`^${escapeRegex(firstCapsuleName)}\\b`, "u") })
    .check();
  await dialog
    .getByRole("checkbox", { name: new RegExp(`^${escapeRegex(secondCapsuleName)}\\b`, "u") })
    .check();
  await dialog.getByRole("button", { name: "Create Knowledge Pod Set" }).click();
  await expect(page.getByRole("dialog", { name: "Create Knowledge Pod Set" })).toHaveCount(0);
}

async function uiAddAndDragPayload(page: Page, capsuleName: string): Promise<void> {
  // "Add to workspace" dispatches a connector drop that the desktop turns into a workspace
  // connector window. Requiring the connector-window count to GROW is the click's own completion
  // signal — a condition that becomes true rather than one that already holds, so it cannot pass
  // before the click has landed, and it fails loudly if the add ever stops adding.
  const connectorWindows = page.locator('.window[data-window-id^="connector-"]');
  const connectorWindowsBefore = await connectorWindows.count();
  const menu = await uiOpenCapsuleMenu(page, capsuleName);
  await menu.getByRole("menuitem", { name: "Place on canvas", exact: true }).click();
  await expect(connectorWindows).toHaveCount(connectorWindowsBefore + 1);
  const payload = await page
    .getByRole("button", { name: `Open Knowledge Pod ${capsuleName}` })
    .evaluate((node) => {
      const event = new DragEvent("dragstart", {
        bubbles: true,
        cancelable: true,
        dataTransfer: new DataTransfer(),
      });
      node.dispatchEvent(event);
      return event.dataTransfer?.getData("application/x-keiko-local-knowledge-connector") ?? "";
    });
  expect(payload).toContain(capsuleName);
}

async function runRegressionPass(
  pass: number,
  page: Page,
  request: APIRequestContext,
  corpus: CorpusPaths,
): Promise<void> {
  const passLabel = String(pass);
  resetMutableCorpus(corpus);
  resetLocalKnowledgeDb();
  await ensureProject(request);
  await stubNativeFileDialog(page, join(CORPUS_DATA_ROOT, "small-files"));
  await resetWorkspaceState(page);
  await openLocalKnowledge(page);
  // #2955: this was `expect(page.locator(".lk-pipeline")).toHaveCount(0)` — a class that exists
  // nowhere in the product, so the assertion passed over any state whatsoever. The intent was "a
  // reset pass starts from a clean overview". The empty state is the positive form of that, but it
  // is NOT sufficient on its own: connector-graph renders the same element when the capsule load
  // FAILS, because a failed load leaves the list empty too. The absent alert banner is what
  // separates "empty because the reset worked" from "empty because the backend is down".
  await expect(page.getByTestId("empty-state")).toBeVisible();
  await expect(page.locator("[role='alert'][data-tone='danger']")).toHaveCount(0);
  await page.getByRole("button", { name: "Create pod", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /^Collection/u })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.keyboard.press("Escape");

  const uiCapsule = `E2E Pass ${passLabel} UI`;
  const renamedUiCapsule = `E2E Pass ${passLabel} UI Renamed`;
  const createdUiCapsule = await uiCreateCapsule(page, uiCapsule);
  await uiRenameCapsule(page, uiCapsule, renamedUiCapsule);
  const pickerJobId = await uiExercisePicker(page, createdUiCapsule.id, renamedUiCapsule);

  const listAfterPicker = await apiJson<{ capsules: readonly CapsuleListEntry[] }>(
    request,
    "get",
    "/api/local-knowledge/capsules",
  );
  const pickedCapsule = listAfterPicker.capsules.find(
    (capsule) => capsule.displayName === renamedUiCapsule,
  );
  expect(pickedCapsule?.id).toBe(createdUiCapsule.id);
  await expectIndexingOutcome(request, createdUiCapsule.id, (job) => job.id === pickerJobId);
  await expectIndexed(request, createdUiCapsule.id);

  const smallId = await createCapsule(request, `E2E Pass ${passLabel} Small Files`);
  await connectFolder(request, smallId, corpus.smallFiles);
  await indexCapsule(request, smallId);
  await expectIndexed(request, smallId);

  const officeId = await createCapsule(request, `E2E Pass ${passLabel} Office Files`);
  await connectFolder(request, officeId, corpus.officeFiles);
  await indexCapsule(request, officeId);
  await expectIndexed(request, officeId);

  const repositoryId = await createCapsule(request, `E2E Pass ${passLabel} Repository`);
  await connectRepository(request, repositoryId, corpus.smallFiles);
  await indexCapsule(request, repositoryId);
  await expectIndexed(request, repositoryId);

  const mixedId = await createCapsule(request, `E2E Pass ${passLabel} Mixed Folder`);
  await connectFolder(request, mixedId, corpus.mixedFolder);
  await indexCapsule(request, mixedId);
  const mixedDetail = await expectIndexed(request, mixedId);
  expect(
    mixedDetail.health.skippedDocuments + mixedDetail.health.unsupportedDocuments,
  ).toBeGreaterThan(0);

  const smallPdfId = await createCapsule(request, `E2E Pass ${passLabel} Small PDF`);
  await connectFolder(request, smallPdfId, corpus.pdfSmall);
  await indexCapsule(request, smallPdfId);
  const smallPdfDetail = await expectIndexed(request, smallPdfId);
  // Issue #1286: with the lowered threshold the PDF took the bounded progressive path, so the BFF
  // surfaces large-document health with per-document progress, and the detail UI renders the
  // "Large documents" section + a progress row.
  await assertSmallPdfLargeDocumentEvidence(request, page, smallPdfDetail, smallPdfId);

  let largePdfId: string | null = null;
  if (INCLUDE_LARGE_PDF) {
    largePdfId = await createCapsule(request, `E2E Pass ${passLabel} Large PDF`);
    await connectFiles(request, largePdfId, corpus.pdfLarge, [largePdfName(corpus.pdfLarge)]);
    await indexCapsule(request, largePdfId);
    await expectIndexed(request, largePdfId);
  }

  const refreshId = await createCapsule(request, `E2E Pass ${passLabel} Refresh`);
  await connectFolder(request, refreshId, corpus.refreshCycle);
  await indexCapsule(request, refreshId);
  const beforeRefresh = await expectIndexed(request, refreshId);
  writeFileSync(
    join(corpus.refreshCycle, "source.md"),
    `# Refresh cycle\n\nUpdated during pass ${passLabel}.\n`,
    "utf8",
  );
  writeFileSync(
    join(corpus.refreshCycle, `added-pass-${passLabel}.md`),
    `# Added pass ${passLabel}\n`,
    "utf8",
  );
  rmSync(join(corpus.refreshCycle, "deleted-before-refresh.md"), { force: true });
  await reindexCapsule(request, refreshId, "changed-files");
  const afterRefresh = await expectIndexed(request, refreshId);
  expect(afterRefresh.health.documentCount).toBeGreaterThanOrEqual(
    beforeRefresh.health.documentCount,
  );

  const failureId = await createCapsule(request, `E2E Pass ${passLabel} Repair`);
  await connectFolder(request, failureId, corpus.failureCycle);
  await indexCapsule(request, failureId, "failed");
  expect(countRows("indexing_jobs", failureId)).toBeGreaterThan(0);
  copyFileSync(
    join(corpus.pdfSmall, "small-text-layer.pdf"),
    join(corpus.failureCycle, "broken.pdf"),
  );
  await reindexCapsule(request, failureId, "repair-failed");
  await expectIndexed(request, failureId);

  await openLocalKnowledge(page);
  await expect(
    page.getByRole("article", { name: `Knowledge Pod: ${renamedUiCapsule}` }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Knowledge Pods", level: 1 })).toBeVisible();
  await expect(
    page.getByRole("article", { name: `Knowledge Pod: ${renamedUiCapsule}` }),
  ).toBeVisible();
  await uiCombineCapsules(
    page,
    `E2E Pass ${passLabel} Set`,
    renamedUiCapsule,
    `E2E Pass ${passLabel} Small Files`,
  );
  const sets = await apiJson<{
    capsuleSets: readonly { capsuleCount: number; displayName: string }[];
  }>(request, "get", "/api/local-knowledge/capsule-sets");
  expect(sets.capsuleSets).toContainEqual(
    expect.objectContaining({ displayName: `E2E Pass ${passLabel} Set`, capsuleCount: 2 }),
  );

  await uiAddAndDragPayload(page, renamedUiCapsule);

  const disconnectId = await createCapsule(request, `E2E Pass ${passLabel} Disconnect`);
  await connectFolder(request, disconnectId, corpus.smallFiles);
  await openLocalKnowledge(page);
  const disconnectMenu = await uiOpenCapsuleMenu(page, `E2E Pass ${passLabel} Disconnect`);
  await disconnectMenu
    .getByRole("menuitem", { name: "Remove documents from pod", exact: true })
    .click();
  await expect(page.getByRole("dialog", { name: "Remove documents from pod" })).toBeVisible();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect
    .poll(() => countRows("capsule_sources", disconnectId), {
      timeout: 10_000,
    })
    .toBe(0);
  expect(existsSync(join(corpus.smallFiles, "readme.md"))).toBe(true);

  await openLocalKnowledge(page);
  const originals = ["readme.md", "notes.txt"].map((file) => {
    const path = join(corpus.smallFiles, file);
    return { path, bytes: readFileSync(path) };
  });
  await uiDeleteCapsule(page, renamedUiCapsule);
  assertNoRowsForCapsule(createdUiCapsule.id);
  for (const { path, bytes } of originals) expect(readFileSync(path)).toEqual(bytes);

  const tableCounts = Object.fromEntries(
    [
      "capsules",
      "capsule_sources",
      "knowledge_sources",
      "documents",
      "document_texts",
      "chunks",
      "vectors",
      "parser_diagnostics",
      "indexing_jobs",
      "capsule_set_members",
    ].map((table) => [table, countRows(table)]),
  );
  appendLedger({
    pass,
    corpusRoot: CORPUS_ROOT,
    corpusDataRoot: CORPUS_DATA_ROOT,
    dbPath: DB_PATH,
    includeLargePdf: INCLUDE_LARGE_PDF,
    largePdfId,
    tableCounts,
  });
}

function mountedPodRow(
  element: Awaited<ReturnType<Locator["elementHandle"]>> | null,
): NonNullable<Awaited<ReturnType<Locator["elementHandle"]>>> {
  if (element === null) throw new TypeError("Expected the mounted indexing Pod row.");
  return element;
}

async function uiObserveIndexingOverview(
  page: Page,
  request: APIRequestContext,
  capsule: KnowledgeCapsule,
): Promise<void> {
  await page.getByRole("button", { name: "Back to all Knowledge Pods", exact: true }).click();
  const row = page.getByRole("article", { name: `Knowledge Pod: ${capsule.displayName}` });
  const cancel = row.getByRole("button", {
    name: `Cancel indexing for Knowledge Pod ${capsule.displayName}`,
    exact: true,
  });
  await expect(cancel).toBeVisible();
  expect((await detail(request, capsule.id)).capsule.lifecycleState).toBe("indexing");
  const mountedRow = mountedPodRow(await row.elementHandle());
  await page.screenshot({ path: "/tmp/codex5-g4-indexing.png", fullPage: true });
  await expect
    .poll(async () => (await detail(request, capsule.id)).capsule.lifecycleState)
    .toBe("ready");
  await expect(cancel).toHaveCount(0);
  expect(await mountedRow.evaluate((element) => element.isConnected)).toBe(true);
  const listed = await apiJson<{
    readonly capsules: readonly { readonly id: string; readonly lifecycleState: string }[];
  }>(request, "get", "/api/local-knowledge/capsules?includeKnowledgePods=1");
  expect(listed.capsules.find((entry) => entry.id === capsule.id)?.lifecycleState).toBe("ready");
  await page.screenshot({ path: "/tmp/codex5-g4-ready.png", fullPage: true });
  writeFileSync(
    "/tmp/codex5-g4-browser-proof.json",
    JSON.stringify({
      indexingObserved: true,
      nativeReady: true,
      nativeListedReady: true,
      cancelRemoved: true,
      sameMountedRow: true,
    }),
  );
  // Resume the original journey's unchanged detail/readback and final overview assertions.
  await uiOpenCapsuleDetails(page, capsule.displayName);
}

async function expectPodTextFits(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect
    .poll(() =>
      locator.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const window = element.closest(".window")?.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        return [...range.getClientRects()].every(
          (line) =>
            line.left >= Math.max(bounds.left, window?.left ?? bounds.left) - 1 &&
            line.right <= Math.min(bounds.right, window?.right ?? bounds.right) + 1,
        );
      }),
    )
    .toBe(true);
}

async function uiAddSpecificDocuments(
  page: Page,
  folder: string,
  capsuleId: string,
): Promise<void> {
  const add = page.getByRole("button", { name: "Add documents", exact: true });
  await expect(add).toHaveAttribute("aria-expanded", "false");
  await add.click();
  await page.getByLabel("Folder or file", { exact: true }).fill(folder);
  await page
    .getByText("Options: Only some documents, name, code repository", { exact: true })
    .click();
  await page
    .getByLabel("Process only specific documents", { exact: true })
    .fill("readable.md\nfailed.pdf");
  const connection = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/api/local-knowledge/capsules/${encodeURIComponent(capsuleId)}/connection`,
  );
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const response = await connection;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({
    scope: { rootPath: folder, files: ["readable.md", "failed.pdf"] },
  });
}

async function uiConfirmRepair(page: Page, request: APIRequestContext, id: string): Promise<void> {
  const action = page.getByRole("button", { name: "Try again", exact: true });
  await action.click();
  const dialog = page.getByRole("dialog", { name: "Repair failed files" });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("pod-page-state")).toContainText("Partly read");
  await action.click();
  const finished = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/api/local-knowledge/capsules/${encodeURIComponent(id)}/reindex`,
  );
  await dialog.getByRole("button", { name: "Repair", exact: true }).click();
  const response = await finished;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ capsuleId: id, mode: "repair-failed" });
  await expect(page.getByTestId("pod-page-state")).toContainText("Ready · 2 documents");
  expect((await expectIndexed(request, id)).health.failedDocuments).toBe(0);
}

async function uiUsePodInNewChat(page: Page, name: string, id: string): Promise<Locator> {
  const chats = page.getByRole("region", { name: /^Chat(?: —|$)/u });
  const before = await chats.count();
  const bound = page.waitForResponse((response) => {
    const request = response.request();
    return (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === "/api/chats" &&
      (
        request.postDataJSON() as {
          readonly localKnowledgeScopes?: readonly { kind: string; capsuleId?: string }[];
        }
      ).localKnowledgeScopes?.some(
        (scope) => scope.kind === "capsule" && scope.capsuleId === id,
      ) === true
    );
  });
  await page.getByRole("button", { name: `Use in chat: ${name}` }).click();
  const connection = await bound;
  expect(connection.ok()).toBe(true);
  await expect(chats).toHaveCount(before + 1);
  const boundChat = chats.filter({
    has: page.getByRole("button", { name: `Disconnect ${name} from chat`, exact: true }),
  });
  await expect(boundChat).toHaveCount(1);
  await expect(boundChat.getByRole("textbox", { name: "Chat message" })).toBeFocused();
  return boundChat;
}

test("adds specific documents, repairs them, and opens an independent bound Chat", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  await ensureProject(request);
  await activateChatModel(request);
  const name = "Review documents";
  // Only the native OS capability is simulated. The shipped manual controls use the real Pod API.
  await page.route("**/api/native-file-dialog/capability", (route) =>
    route.fulfill({ json: { supported: false } }),
  );
  await resetWorkspaceState(page);
  await openLocalKnowledge(page);
  const capsule = await uiCreateCapsule(page, "Documents before rename");
  const folder = mkdtempSync(join(CORPUS_DATA_ROOT, "pod-select-repair-"));
  const unreadable = join(folder, "failed.pdf");
  try {
    writeFileSync(join(folder, "readable.md"), "A synthetic instruction with enough text to read.");
    writeFileSync(unreadable, "%PDF-1.7\nThis synthetic PDF is deliberately incomplete.");
    writeFileSync(join(folder, "excluded.md"), "This document was outside the explicit selection.");
    await test.step("rename and process only selected documents", async () => {
      await uiRenameCapsule(page, capsule.displayName, name);
      await uiOpenCapsuleDetails(page, name);
      await uiAddSpecificDocuments(page, folder, capsule.id);
      await expect(page.getByTestId("pod-page-state")).toContainText("Partly read · 2 documents");
      const before = await detail(request, capsule.id);
      expect(before.health).toMatchObject({ documentCount: 2, failedDocuments: 1 });
    });
    await test.step("repair the replaced document from the Pod page", async () => {
      rmSync(unreadable);
      writeSmallTextLayerPdf(unreadable);
      await uiConfirmRepair(page, request, capsule.id);
    });
    await test.step("bind the repaired Pod to a new Chat", () =>
      uiUsePodInNewChat(page, name, capsule.id));
  } finally {
    try {
      await apiJson(
        request,
        "delete",
        `/api/local-knowledge/capsules/${encodeURIComponent(capsule.id)}`,
        {},
      );
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }
});

test("keeps the complete partly read explanation visible in the overview and pod page", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  await ensureProject(request);
  const folder = mkdtempSync(join(CORPUS_DATA_ROOT, "pod-readable-status-"));
  const name = "Partly read display";
  const id = await createCapsule(request, name);
  try {
    writeFileSync(join(folder, "readable.md"), "A synthetic instruction with enough text to read.");
    writeFileSync(
      join(folder, "broken.pdf"),
      "%PDF-1.7\nThis synthetic PDF is deliberately incomplete.",
    );
    await connectFolder(request, id, folder);
    await indexCapsule(request, id);
    expect((await detail(request, id)).health.failedDocuments).toBe(1);

    await resetWorkspaceState(page);
    await openLocalKnowledge(page);
    const row = page.getByRole("article", { name: "Knowledge Pod: " + name });
    await expect(row.getByTestId("pod-row-state")).toHaveText("Partly read");
    const explanation = row.getByText(/^1 of 2 processed · 1 document could not be read$/u);
    for (const width of [1029, 640]) {
      await page.setViewportSize({ width, height: 820 });
      await expectPodTextFits(explanation);
    }

    await uiOpenCapsuleDetails(page, name);
    const detailState = page.getByTestId("pod-page-state");
    await expect(detailState).toContainText("Partly read · 2 documents");
    await expectPodTextFits(detailState.locator("span"));
  } finally {
    try {
      await apiJson(
        request,
        "delete",
        "/api/local-knowledge/capsules/" + encodeURIComponent(id),
        {},
      );
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }
});

test("places a document Pod on the canvas and deletes it without changing its file", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  await ensureProject(request);
  const name = "Canvas deletion fixture";
  const id = await createCapsule(request, name);
  const folder = mkdtempSync(join(CORPUS_DATA_ROOT, "pod-canvas-delete-"));
  const original = join(folder, "independent.md");
  const content = "A synthetic instruction with enough text to read.";
  let removed = false;
  try {
    writeFileSync(original, content);
    await connectFolder(request, id, folder);
    await indexCapsule(request, id);
    await resetWorkspaceState(page);
    await openLocalKnowledge(page);
    await uiAddAndDragPayload(page, name);
    await page.getByRole("button", { name: `Open Knowledge Pod ${name}` }).press("Enter");
    const remove = page.getByRole("button", { name: `Delete Knowledge Pod ${name}` });
    await remove.click();
    const dialog = page.getByRole("alertdialog", { name: `Delete “${name}”?` });
    await expect(dialog.getByText(/^Your files .*stay untouched\.$/u)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    await remove.click();
    await dialog.getByRole("button", { name: "Delete pod", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Knowledge Pods", level: 1 })).toBeVisible();
    await expect(page.getByRole("article", { name: `Knowledge Pod: ${name}` })).toHaveCount(0);
    removed = true;
    assertNoRowsForCapsule(id);
    expect(readFileSync(original, "utf8")).toBe(content);
  } finally {
    try {
      if (!removed)
        await apiJson(
          request,
          "delete",
          `/api/local-knowledge/capsules/${encodeURIComponent(id)}`,
          {},
        );
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }
});

const MIGRATION_PATH = "/api/local-knowledge/embedding-migration";

function seedPreviouslyProcessedPod(
  capsule: KnowledgeCapsule,
  scenario: "change" | "repair",
): void {
  // Model setup is fixture data. The migration itself must be confirmed from the real hub.
  const previous = "synthetic-previous-search-model";
  const id = sqlQuote(capsule.id);
  const active = sqlQuote(
    JSON.stringify({ modelId: previous, provider: capsule.embeddingModelIdentity.provider }),
  );
  expect(
    sqlScalar(
      [
        "BEGIN IMMEDIATE;",
        `UPDATE capsules SET embedding_model_id = ${sqlQuote(previous)} WHERE id = ${id};`,
        `UPDATE vectors SET embedding_model_id = ${sqlQuote(previous)} WHERE capsule_id = ${id};`,
        ...(scenario === "change"
          ? [
              `INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('central_embedding:active', ${active});`,
            ]
          : []),
        "COMMIT;",
        `SELECT COUNT(*) FROM vectors WHERE capsule_id = ${id} AND embedding_model_id = ${sqlQuote(previous)};`,
      ].join("\n"),
    ),
  ).toBeGreaterThan(0);
}

async function captureMigrationChoice(
  page: Page,
  dialog: Locator,
  locale: "en" | "de",
): Promise<void> {
  const theme = await page.locator("html").getAttribute("data-theme");
  if (theme !== "light" && theme !== "dark") throw new Error("Missing migration theme");
  await captureDialog(dialog, `pod-migration-${theme}-${locale}`);
}

async function uiStartPodMigration(
  page: Page,
  capsule: KnowledgeCapsule,
  scenario: "change" | "repair",
  locale: "en" | "de" = "en",
): Promise<void> {
  const choose = locale === "de" ? "Für jeden Pod entscheiden" : "Choose what happens to each pod";
  const action = scenario === "change" ? choose : "Process these pods again";
  await page.getByRole("button", { name: action, exact: true }).click();
  const dialog = page.getByRole("dialog");
  if (scenario === "change") {
    await dialog
      .getByRole("button", { name: locale === "de" ? "Weiter" : "Continue", exact: true })
      .click();
  }
  const start = dialog.getByRole("button", {
    name: locale === "de" ? "Einlesen starten" : /^Start /u,
  });
  const unit = locale === "de" ? "Dokument" : "document";
  const choice = dialog.getByRole("group", { name: `${capsule.displayName} · 1 ${unit}` });
  const reprocess = choice.getByRole("radio").and(choice.locator('input[value="reindex"]'));
  if (scenario === "change") {
    await expect(start).toBeDisabled();
    await reprocess.check();
  } else {
    await expect(reprocess).toBeChecked();
  }
  await expect(start).toBeEnabled();
  if (scenario === "change") {
    await captureMigrationChoice(page, dialog, locale);
  }
  const admitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === MIGRATION_PATH,
  );
  await start.click();
  const response = await admitted;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON()).toEqual({
    targetModelId: capsule.embeddingModelIdentity.modelId,
    targetRevision: expect.stringMatching(/^[0-9a-f]{16}$/u),
    pods: [{ capsuleId: capsule.id, choice: "reindex" }],
  });
}

for (const [locale, theme] of [
  ["en", "light"],
  ["en", "dark"],
  ["de", "light"],
  ["de", "dark"],
] as const) {
  test(`processes a previously indexed document Pod again through the migration panel ${locale} ${theme} @pod-migration`, async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);
    ensureDir(CORPUS_DATA_ROOT);
    await ensureProject(request);
    const folder = mkdtempSync(join(CORPUS_DATA_ROOT, "pod-search-model-change-"));
    const name = `Previously processed documents ${locale} ${theme}`;
    const id = await createCapsule(request, name);
    const capsulePath = `/api/local-knowledge/capsules/${encodeURIComponent(id)}`;
    try {
      writeFileSync(
        join(folder, "old-index.md"),
        "A synthetic instruction with enough text to read.",
      );
      await connectFolder(request, id, folder);
      await indexCapsule(request, id);
      const saved = await apiJson<{ readonly capsule: KnowledgeCapsule }>(
        request,
        "get",
        capsulePath,
      );
      seedPreviouslyProcessedPod(saved.capsule, "change");
      await resetWorkspaceState(page);
      await page.addInitScript(
        (preferences) => {
          localStorage.setItem("keiko.locale", preferences.locale);
          localStorage.setItem("keiko.theme", preferences.theme);
        },
        { locale, theme },
      );
      await openLocalKnowledge(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await uiStartPodMigration(page, saved.capsule, "change", locale);

      await expect
        .poll(async () => apiJson(request, "get", MIGRATION_PATH))
        .toMatchObject({
          active: { modelId: saved.capsule.embeddingModelIdentity.modelId },
          needed: false,
          running: false,
        });
      const indexed = await expectIndexed(request, id);
      expect(indexed.health.documentCount).toBe(1);
      await expect(
        page.getByRole("article", { name: `Knowledge Pod: ${name}` }).getByRole("button", {
          name: `${locale === "de" ? "Im Chat verwenden" : "Use in chat"}: ${name}`,
        }),
      ).toBeVisible();
    } finally {
      try {
        await apiJson(request, "delete", capsulePath, {});
      } finally {
        rmSync(folder, { force: true, recursive: true });
      }
    }
  });
}

async function changePodNoticeLanguage(page: Page, to: "en" | "de"): Promise<void> {
  const german = to === "de";
  const from = german ? "Settings" : "Einstellungen";
  const language = german ? "Interface language" : "Sprache der Oberfläche";
  await page.getByRole("button", { name: from, exact: true }).click();
  await page.getByRole("button", { name: german ? "General" : "Allgemein", exact: true }).click();
  await page.getByRole("combobox", { name: language }).click();
  await page.getByRole("option", { name: german ? "Deutsch" : "English", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", to);
  await page
    .getByRole("button", { name: german ? "Einstellungen" : "Settings", exact: true })
    .click();
}

async function capturePodMismatchNotice(page: Page, chat: Locator): Promise<void> {
  const before = await page.evaluate(() => document.documentElement.dataset.theme);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate((choice) => {
      document.documentElement.dataset.theme = choice;
    }, theme);
    await chat.screenshot({
      path: evidenceScreenshotPath(
        `docs/design-system/evidence/4821/chat-pod-refusal-${theme}-en.png`,
      ),
      animations: "disabled",
    });
  }
  await changePodNoticeLanguage(page, "de");
  const translated = page.getByRole("region", { name: /^Chat(?: —|$)/u }).filter({
    has: page.getByRole("button", { name: "Knowledge Pods öffnen", exact: true }),
  });
  await expect(
    translated.getByText(/muss mit dem aktuellen Suchmodell neu eingelesen werden/u),
  ).toBeVisible();
  await translated.screenshot({
    path: evidenceScreenshotPath("docs/design-system/evidence/4821/chat-pod-refusal-dark-de.png"),
    animations: "disabled",
  });
  await changePodNoticeLanguage(page, "en");
  await page.emulateMedia({ colorScheme: null });
  await page.evaluate((theme) => {
    if (theme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, before);
}

test("opens a mismatched Knowledge Pod from Chat and processes it again", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  await ensureProject(request);
  const readiness = await apiJson<{ readonly probes: readonly { name: string; status: string }[] }>(
    request,
    "post",
    "/api/gateway/readiness",
    { modelId: "e2e-chat-model", options: { probes: ["chat", "tool_calling"] } },
  );
  expect(readiness.probes).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "tool_calling", status: "passed" })]),
  );
  const name = "Previously processed sources";
  const id = await createCapsule(request, name);
  const capsulePath = `/api/local-knowledge/capsules/${encodeURIComponent(id)}`;
  const folder = mkdtempSync(join(CORPUS_DATA_ROOT, "pod-search-model-repair-"));
  try {
    writeFileSync(join(folder, "policy.md"), "The synthetic policy asks visitors to sign the log.");
    await connectFolder(request, id, folder);
    await indexCapsule(request, id);
    const saved = await apiJson<{ readonly capsule: KnowledgeCapsule }>(
      request,
      "get",
      capsulePath,
    );
    await resetWorkspaceState(page);
    await openLocalKnowledge(page);
    await uiOpenCapsuleDetails(page, name);
    const chat = await uiUsePodInNewChat(page, name, id);

    seedPreviouslyProcessedPod(saved.capsule, "repair");
    const composer = chat.getByRole("textbox", { name: "Chat message" });
    await composer.fill("What does the synthetic policy ask visitors to do?");
    await composer.press("Enter");
    await expect(
      chat.getByText(
        `${name} needs to be processed again with the current search model before it can answer.`,
      ),
    ).toBeVisible();
    await capturePodMismatchNotice(page, chat);
    await chat.getByRole("button", { name: "Open Knowledge Pods", exact: true }).click();
    await expect(page.getByRole("article", { name: `Knowledge Pod: ${name}` })).toBeVisible();
    await uiStartPodMigration(page, saved.capsule, "repair");
    await expect
      .poll(async () => apiJson(request, "get", capsulePath))
      .toMatchObject({ capsule: { embeddingModelIdentity: saved.capsule.embeddingModelIdentity } });
  } finally {
    try {
      await apiJson(request, "delete", capsulePath, {});
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }
});

test("keeps document selection and indexing bound to the newly created Knowledge Pod", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const corpus = ensureCorpus();
  await ensureProject(request);
  await resetWorkspaceState(page);
  await stubNativeFileDialog(page, corpus.smallFiles);
  await openLocalKnowledge(page);
  const previous = await uiCreateCapsule(page, "Source ownership previous");
  const current = await uiCreateCapsule(page, "Source ownership current");
  try {
    const currentRow = page.getByRole("article", { name: `Knowledge Pod: ${current.displayName}` });
    await currentRow.getByRole("button", { name: `Add documents: ${current.displayName}` }).click();
    await expect(
      page.getByRole("heading", { name: current.displayName, exact: true }),
    ).toBeVisible();
    // The first pick is cancelled and connects nothing; the second adds the two files.
    await chooseDocuments(page);
    await expect(page.getByRole("button", { name: "Add documents", exact: true })).toBeEnabled();
    const connection = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/connection"),
    );
    await chooseDocuments(page);
    const connected = await connection;
    expect(new URL(connected.url()).pathname).toBe(
      `/api/local-knowledge/capsules/${encodeURIComponent(current.id)}/connection`,
    );
    expect(connected.status()).toBe(201);
    // Processing starts by itself after documents are added; nobody clicks Process now.
    if (Number(process.env.KEIKO_LK_E2E_EMBEDDING_DELAY_MS ?? "0") > 0) {
      await test.step("G4: overview settles native indexing without remount or reload", async () => {
        await uiObserveIndexingOverview(page, request, current);
      });
    }
    await expect
      .poll(async () => (await detail(request, current.id)).capsule.lifecycleState)
      .toBe("ready");
    const indexed = await expectIndexed(request, current.id);
    expect(indexed.health.documentCount).toBe(2);
    expect(indexed.health.vectorCount).toBeGreaterThan(0);
    expect(countRows("capsule_sources", previous.id)).toBe(0);
    expect(countRows("documents", previous.id)).toBe(0);
    await page.getByRole("button", { name: "Back to all Knowledge Pods", exact: true }).click();
    await expect(currentRow.getByRole("button", { name: /^Process now/u })).toHaveCount(0);
    await expect(
      currentRow.getByRole("button", { name: `More for ${current.displayName}` }),
    ).toBeEnabled();
  } finally {
    for (const capsule of [previous, current]) {
      await apiJson(
        request,
        "delete",
        `/api/local-knowledge/capsules/${encodeURIComponent(capsule.id)}`,
        {},
      );
    }
  }
});

test("creates a Knowledge Pod from its name with the normal model-use policy", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  let healthyJira = false;
  let jiraDisplayName = JIRA_LAYOUT_POD.displayName;
  let unexpectedJiraRequests = 0;
  await page.route("**/api/atlassian-connectors/**", async (route) => {
    const request = route.request();
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === "/api/atlassian-connectors/credentials"
    ) {
      await route.fulfill({
        json: {
          credentials: healthyJira ? [{ ...JIRA_LAYOUT_POD, displayName: jiraDisplayName }] : [],
        },
      });
      return;
    }
    unexpectedJiraRequests += 1;
    await route.abort("blockedbyclient");
  });
  await ensureProject(request);
  await resetWorkspaceState(page);
  await openLocalKnowledge(page);
  await expect(page.getByRole("button", { name: "Add HTML manual", exact: true })).toHaveCount(0);
  const capsule = await uiCreateCapsule(page, "  Name-only Knowledge Pod  ");
  try {
    expect(capsule.displayName).toBe("Name-only Knowledge Pod");
    expect(capsule.lifecycleState).toBe("draft");
    expect(capsule.sourceIds).toEqual([]);
    const persisted = await apiJson<{ readonly capsule: KnowledgeCapsule }>(
      request,
      "get",
      `/api/local-knowledge/capsules/${encodeURIComponent(capsule.id)}`,
    );
    expect(persisted.capsule.modelUsePolicy).toEqual(standardPodModelUsePolicy());
    expect(
      sqlScalar(
        `SELECT COUNT(*) FROM capsule_audit_events WHERE capsule_id = ${sqlQuote(capsule.id)} AND kind = 'capsule-created' AND details_json IS NULL;`,
      ),
    ).toBe(1);
    await page.reload();
    await expect(
      page.getByRole("article", { name: "Knowledge Pod: Name-only Knowledge Pod" }),
    ).toBeVisible();
    const row = page.getByRole("article", { name: "Knowledge Pod: Name-only Knowledge Pod" });
    await expect(row).toHaveAccessibleDescription("");
    const name = row.getByRole("button", {
      name: "Open Knowledge Pod Name-only Knowledge Pod",
      exact: true,
    });
    // The open handle carries the name and, beneath it, the row's one meta line (concept: one list
    // with state). The name itself stays exactly the pod's name.
    await expect(name.locator(".lk-capsule-name")).toHaveText("Name-only Knowledge Pod");
    await expect(name).toHaveText("Name-only Knowledge PodNo documents yet");
    await expect(row.getByRole("button", { name: /^(?:Process now|Pause)/u })).toHaveCount(0);
    const addDocuments = row.getByRole("button", {
      name: "Add documents: Name-only Knowledge Pod",
    });
    const actions = row.getByRole("button", { name: "More for Name-only Knowledge Pod" });
    const menu = row.getByRole("menu", { name: "More for Name-only Knowledge Pod" });
    const details = menu.getByRole("menuitem", { name: "Open", exact: true });
    const desktopViewport = page.viewportSize();
    if (desktopViewport === null) throw new TypeError("Expected a configured browser viewport.");
    try {
      for (const healthy of [false, true]) {
        healthyJira = healthy;
        if (healthy) await page.reload();
        for (const width of [1029, 640]) {
          await page.setViewportSize({ ...desktopViewport, width });
          await expect(name).toBeVisible();
          await expect(addDocuments).toBeVisible();
          await expect(actions).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Add HTML manual", exact: true }),
          ).toHaveCount(0);
          await expectPodRowFits(row, width);
          await actions.click();
          await expect(details).toBeFocused();
          await page.keyboard.press("Escape");
          await expect(actions).toBeFocused();
          await expectJiraPodSection(page, healthy, width);
        }
      }
    } finally {
      await page.setViewportSize(desktopViewport);
    }
    await expectPodRowsMatch(page, row);
    const connectorWindows = page.locator('.window[data-window-id^="connector-"]');
    const connectorWindowsBefore = await connectorWindows.count();
    const jiraSection = page.getByRole("region", { name: "Jira", exact: true });
    // A Jira Pod reaches the workspace by dragging its row, like every pod.
    const jiraNode = connectorWindows.last().getByTestId("knowledge-connector-node");
    const dragIdentity = jiraSection.getByRole("button", {
      name: `Drag Jira Pod ${JIRA_LAYOUT_POD.displayName} to the workspace`,
    });
    const dragStart = await dragIdentity.boundingBox();
    const dropPoint = await page.locator("main.workspace").evaluate((workspace) => {
      const bounds = workspace.getBoundingClientRect();
      for (let y = bounds.bottom - 100; y > bounds.top + 100; y -= 80) {
        for (let x = bounds.right - 100; x > bounds.left + 100; x -= 80) {
          const target = document.elementFromPoint(x, y);
          if (target?.closest("main.workspace") !== null && target?.closest(".window") === null)
            return { x, y };
        }
      }
      return null;
    });
    if (dragStart === null || dropPoint === null)
      throw new TypeError("Expected a visible drag handle and free workspace.");
    await page.mouse.move(dragStart.x + 20, dragStart.y + dragStart.height / 2);
    await page.mouse.down();
    await page.mouse.move(dropPoint.x, dropPoint.y, { steps: 12 });
    await page.mouse.up();
    await expect(connectorWindows).toHaveCount(connectorWindowsBefore + 1);
    await expect(jiraNode.getByText(JIRA_LAYOUT_POD.displayName, { exact: true })).toBeVisible();
    await expect(jiraNode.getByText("Verified Jira Pod", { exact: true })).toHaveCount(0);
    await expect(connectorWindows.last().getByRole("img", { name: "Jira" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("pod-workspace.png"), fullPage: true });
    jiraDisplayName = "Renamed Layout Jira Pod";
    await page.reload();
    await expect(connectorWindows).toHaveCount(connectorWindowsBefore + 1);
    await expect(jiraNode.getByText(jiraDisplayName, { exact: true })).toBeVisible();
    await expect(jiraNode.getByText("Verified Jira Pod", { exact: true })).toHaveCount(0);
    await expect(jiraNode.getByText("Live Jira tools", { exact: true })).toHaveCount(0);
    await expect(jiraNode.getByRole("img", { name: "Jira" })).toBeVisible();
    await expect(jiraNode.getByText(JIRA_LAYOUT_POD.displayName, { exact: true })).toHaveCount(0);
    await page.getByRole("heading", { name: "Knowledge Pods", level: 1, exact: true }).click();
    // Keyboard order of a row: the next step, the visible Delete, then More.
    await addDocuments.focus();
    await page.keyboard.press("Tab");
    await expect(
      row.getByRole("button", { name: "Delete Name-only Knowledge Pod", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(actions).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(details).toBeFocused();
    await expect(details).toHaveText("Open");
    await expect(
      menu.getByRole("menuitem", { name: "Remove documents from pod", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Name-only Knowledge Pod", exact: true }),
    ).toBeVisible();
    expect(unexpectedJiraRequests).toBe(0);
  } finally {
    await apiJson(
      request,
      "delete",
      `/api/local-knowledge/capsules/${encodeURIComponent(capsule.id)}`,
      {},
    );
  }
});

test.describe.serial("Local Knowledge full regression campaign", () => {
  // A missing control must fail while there is still time to upload a trace.
  test.use({ actionTimeout: 15_000 });
  let corpus: CorpusPaths;

  test.beforeAll(() => {
    corpus = ensureCorpus();
    resetLocalKnowledgeDb();
    appendLedger({
      event: "setup",
      corpusRoot: CORPUS_ROOT,
      corpusDataRoot: CORPUS_DATA_ROOT,
      stateDir: STATE_DIR,
      passCount: PASS_COUNT,
      includeLargePdf: INCLUDE_LARGE_PDF,
      files: readdirSync(CORPUS_ROOT).sort(),
    });
  });

  test("refreshes the mounted chat grounding catalog when the picker reopens", async ({
    page,
    request,
  }) => {
    // Keep failures inside the extended job so Playwright can save its trace.
    test.setTimeout(120_000);
    resetMutableCorpus(corpus);
    resetLocalKnowledgeDb();
    await ensureProject(request);

    const initialName = "Grounding catalog initial";
    const initialId = await createCapsule(request, initialName);
    await connectFolder(request, initialId, corpus.smallFiles);
    await indexCapsule(request, initialId);
    await expectIndexed(request, initialId);

    const chat = await apiJson<{ readonly chat: { readonly id: string; readonly title: string } }>(
      request,
      "post",
      "/api/chats",
      {
        projectPath: CORPUS_DATA_ROOT,
        selectedModel: "e2e-chat-model",
        title: "Local Knowledge catalog refresh",
      },
      201,
    );
    // Pair first: an unpaired browser only sees "Connect this browser" (ADR-0114 D1).
    await resetWorkspaceState(page);
    await page.addInitScript(
      ({ argument: { chatId, title }, storageKeys }) => {
        window.localStorage.setItem(
          storageKeys.workspace,
          JSON.stringify([
            {
              id: "local-knowledge-catalog-refresh-chat",
              type: "chat",
              x: 64,
              y: 40,
              w: 900,
              h: 760,
              z: 10,
              cfg: { chatId, title },
              max: false,
            },
          ]),
        );
        window.localStorage.removeItem(storageKeys.connections);
      },
      await workspaceStorageArgs(page, { chatId: chat.chat.id, title: chat.chat.title }),
    );
    await page.goto("/");

    const chatWindow = page.getByRole("region", { name: "Chat — Local Knowledge catalog refresh" });
    const grounding = chatWindow.getByLabel("Grounding mode");
    const initialOption = page.getByRole("option", { name: `Knowledge Pod: ${initialName}` });
    await test.step("Open the mounted Chat picker and close it before indexing", async () => {
      await expect(chatWindow).toBeVisible();
      await expect(grounding).toBeEnabled();
      await grounding.click();
      await expect(initialOption).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(initialOption).toBeHidden();
    });

    const freshName = "Grounding catalog fresh";
    const freshId = await createCapsule(request, freshName);
    await connectFolder(request, freshId, corpus.smallFiles);
    await indexCapsule(request, freshId);
    await expectIndexed(request, freshId);

    await test.step("Reopen the same picker and find both indexed Pods", async () => {
      await grounding.click();
      await expect(page.getByRole("option", { name: `Knowledge Pod: ${freshName}` })).toBeVisible();
      await expect(initialOption).toBeVisible();
    });
    await test.step("Check the reopened picker across display modes", () =>
      captureGroundingCatalogEvidence(page, chatWindow));
  });

  test("runs the persistent Local Knowledge regression plan", async ({ page, request }) => {
    // The nightly job has one hour including installation, the preceding journeys and trace upload.
    // Local operators can also supply a much larger corpus and a custom number of passes.
    test.setTimeout(process.env.CI ? 40 * 60_000 : Math.max(90 * 60_000, PASS_COUNT * 25 * 60_000));
    const assertNoPageErrors = collectPageErrors(page);
    // #2485: the webServer readiness URL answers before every BFF route has settled; poll the
    // health route with a bounded budget instead of asserting the very first response.
    await expect
      .poll(async () => (await request.get("/api/health")).status(), { timeout: 30_000 })
      .toBe(200);
    const health = await request.get("/api/health");
    expect(health.ok()).toBe(true);
    await expect(health.json()).resolves.toMatchObject({ status: "ok" });
    expect(existsSync(join(corpus.pdfSmall, "small-text-layer.pdf"))).toBe(true);
    if (INCLUDE_LARGE_PDF) {
      expect(existsSync(join(corpus.pdfLarge, largePdfName(corpus.pdfLarge)))).toBe(true);
    }

    for (let pass = 1; pass <= PASS_COUNT; pass += 1) {
      await test.step(`full regression pass ${String(pass)}`, async () => {
        await runRegressionPass(pass, page, request, corpus);
      });
    }

    appendLedger({
      event: "complete",
      passes: PASS_COUNT,
      corpusRoot: CORPUS_ROOT,
      corpusDataRoot: CORPUS_DATA_ROOT,
      dbPath: DB_PATH,
    });
    assertNoPageErrors();
  });
});

const ORIGINAL = "e2e-embedding-model";
const REPLACEMENT = "e2e-embedding-replacement";
const HEALTHY_RANKER = "e2e-rank-healthy";
const FLAT_RANKER = "e2e-rank-flat";
const SEARCH_MODEL_POD = "Search model journey";

function retrievalFixtureGateway(prefix = ""): string {
  const port = Number(process.env.KEIKO_LK_E2E_MOCK_GATEWAY_PORT ?? "42186");
  return `http://127.0.0.1:${String(port)}${prefix}/v1`;
}

async function openRetrievalSettings(
  page: Page,
  locale: "en" | "de",
  theme: "light" | "dark",
  start: "home" | "overview",
): Promise<void> {
  await page.addInitScript(
    (preferences) => {
      localStorage.setItem("keiko.locale", preferences.locale);
      localStorage.setItem("keiko.theme", preferences.theme);
    },
    { locale, theme },
  );
  if (start === "overview") {
    const read = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === MIGRATION_PATH,
    );
    await openLocalKnowledge(page);
    expect(await (await read).json()).toMatchObject({ needed: false, running: false });
    await expect(
      page.getByRole("article", { name: "Knowledge Pod: " + SEARCH_MODEL_POD }),
    ).toBeVisible();
  } else {
    await page.goto("/");
  }
  const settings = page.getByRole("button", {
    name: locale === "de" ? "Einstellungen" : "Settings",
    exact: true,
  });
  // Another tab can already have persisted this singleton. The rail button toggles it.
  await expect(settings).toBeVisible();
  if ((await settings.getAttribute("aria-pressed")) !== "true") await settings.click();
  await expect(settings).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

async function captureDialog(dialog: Locator, name: string): Promise<void> {
  await dialog.screenshot({
    path: evidenceScreenshotPath(`docs/design-system/evidence/4821/${name}.png`),
    animations: "disabled",
  });
}

async function seedCentralModels(request: APIRequestContext): Promise<void> {
  await apiJson(
    request,
    "post",
    "/api/gateway/setup",
    {
      preserveExisting: true,
      baseUrl: retrievalFixtureGateway(),
      apiKey: "e2e-mock",
      deploymentNames: ["e2e-chat-model", ORIGINAL, REPLACEMENT],
      embeddingModelIds: [ORIGINAL, REPLACEMENT],
    },
    200,
  );
}

async function cancelGatewaySetupSearchChange(page: Page, settings: Locator): Promise<void> {
  const configPath = join(STATE_DIR, "keiko.local-knowledge.e2e.config.json");
  const configDigest = (): string =>
    createHash("sha256").update(readFileSync(configPath)).digest("hex");
  const original = configDigest();
  const editConnection = settings.getByRole("button", { name: "Edit connection" });
  await editConnection.press("Enter");
  const setup = page.getByRole("dialog");
  await setup.getByText("Replace model gateway settings", { exact: true }).click();
  await setup.getByLabel(/^base url/iu).fill(retrievalFixtureGateway("/edited-gateway"));
  await setup.getByLabel(/^api token/iu).fill("e2e-mock");
  const testAndSave = setup.getByRole("button", { name: "Test & save" });
  await testAndSave.press("Enter");
  const review = page.getByRole("dialog", { name: "Change the search model?" });
  await expect(
    review.getByText(`The connection for ${ORIGINAL} will change.`, { exact: false }),
  ).toBeVisible();
  await expect(review.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  expect(configDigest()).toBe(original);
  await captureDialog(review, "gateway-setup-search-confirmation-light-en");
  await page.keyboard.press("Tab");
  await expect(review.getByRole("button", { name: "Change and choose Pods" })).toBeFocused();
  const cancelled = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/gateway/setup",
  );
  await page.keyboard.press("Escape");
  expect((await cancelled).status()).toBe(200);
  await expect(review).toBeHidden();
  expect(configDigest()).toBe(original);
  await expect(testAndSave).toBeFocused();
  await setup.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(setup).toBeHidden();
  await expect(editConnection).toBeFocused();
}

function roles(request: APIRequestContext): Promise<GatewayRetrievalSettings> {
  return apiJson(request, "get", GATEWAY_RETRIEVAL_SETTINGS_PATH);
}

function migration(request: APIRequestContext): Promise<EmbeddingMigrationStatusResponse> {
  return apiJson(request, "get", MIGRATION_PATH);
}

async function chooseReranker(
  page: Page,
  settings: Locator,
  request: APIRequestContext,
): Promise<void> {
  const opener = settings.getByRole("button", { name: /^Reranker: / });
  const dialog = page.getByRole("dialog", { name: "Choose reranker" });
  await opener.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.click();
  const ranker = dialog.getByRole("combobox", { name: "Reranker" });
  await ranker.selectOption(FLAT_RANKER);
  await dialog.getByRole("button", { name: "Save reranker" }).click();
  await expect(dialog.getByText(/did not pass its check/u)).toBeVisible();
  expect((await roles(request)).rerankerModelId).toBeNull();
  await ranker.selectOption(HEALTHY_RANKER);
  await dialog.getByRole("button", { name: "Save reranker" }).click();
  await expect(dialog).toBeHidden();
  expect((await roles(request)).rerankerModelId).toBe(HEALTHY_RANKER);
}

async function verifyTemporaryConnection(page: Page, settings: Locator): Promise<void> {
  const pattern = `**${GATEWAY_RETRIEVAL_SETTINGS_PATH}`;
  await page.route(pattern, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const body: unknown = request.postDataJSON();
    if (typeof body !== "object" || body === null || !("action" in body)) return route.fallback();
    const { action } = body;
    if (action !== "preview-embedding" && action !== "set-reranker") return route.fallback();
    const code =
      action === "preview-embedding"
        ? "EMBEDDING_CONNECTION_UNAVAILABLE"
        : "RERANKER_CONNECTION_UNAVAILABLE";
    await route.fulfill({
      status: 409,
      json: { error: { code, message: "Temporary connection" } },
    });
  });
  try {
    const search = settings.getByRole("combobox", { name: "Search model" });
    const selected = await search.inputValue();
    await search.selectOption(REPLACEMENT);
    await expect(
      settings.getByRole("status").filter({ hasText: /Choose “Edit connection” to save/iu }),
    ).toBeVisible();
    await expect(search).toHaveValue(selected);
    await settings.getByRole("button", { name: /^Reranker: / }).click();
    const dialog = page.getByRole("dialog", { name: "Choose reranker" });
    const ranker = dialog.getByRole("combobox", { name: "Reranker" });
    const save = dialog.getByRole("button", { name: "Save reranker" });
    await ranker.selectOption(HEALTHY_RANKER);
    await save.click();
    const hint = dialog
      .getByRole("status")
      .filter({ hasText: /Choose “Edit connection” to save/iu });
    await expect(hint).toBeVisible();
    await expect(save).toBeDisabled();
    await ranker.selectOption({ label: "Off" });
    await expect(hint).toBeHidden();
    await expect(save).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    await page.unroute(pattern);
  }
}

async function verifyChangedModelFile(page: Page, settings: Locator): Promise<void> {
  const path = join(STATE_DIR, "keiko.local-knowledge.e2e.config.json");
  const original = readFileSync(path);
  const edited = Buffer.concat([original, Buffer.from("\n")]);
  const search = settings.getByRole("combobox", { name: "Search model" });
  const selected = await search.inputValue();
  const opener = settings.getByRole("button", { name: /^Reranker: / });
  const dialog = page.getByRole("dialog", { name: "Choose reranker" });
  writeFileSync(path, edited);
  try {
    await search.selectOption(REPLACEMENT);
    await expect(settings.getByText(/Restart Keiko/)).toBeVisible();
    await expect(search).toHaveValue(selected);
    await opener.click();
    await expect(dialog.getByText(/Restart Keiko/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save reranker" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
  } finally {
    // Restore only the test's own edit to the per-run copy. Never replace a concurrent write.
    expect(readFileSync(path).equals(edited)).toBe(true);
    writeFileSync(path, original);
  }
}

async function confirmSearchModel(
  page: Page,
  settings: Locator,
  request: APIRequestContext,
  previous: EmbeddingMigrationStatusResponse,
): Promise<void> {
  const search = settings.getByRole("combobox", { name: "Search model" });
  const dialog = page.getByRole("dialog", { name: "Change the search model?" });
  const originalSelection = await search.inputValue();
  await search.focus();
  await search.selectOption(REPLACEMENT);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue(originalSelection);
  expect((await roles(request)).effectiveEmbeddingModelId).toBe(ORIGINAL);
  await search.selectOption(REPLACEMENT);
  const podCount = previous.pods.length;
  const documentCount = previous.pods.reduce((sum, pod) => sum + pod.documentCount, 0);
  await expect(
    dialog.getByText(
      `Knowledge Pods affected (${String(podCount)}) · Documents affected (${String(documentCount)})`,
    ),
  ).toBeVisible();
  await captureDialog(dialog, "search-model-confirmation-light-en");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect((await roles(request)).effectiveEmbeddingModelId).toBe(ORIGINAL);
  expect((await migration(request)).needed).toBe(false);

  await search.selectOption(REPLACEMENT);
  await dialog.getByRole("button", { name: "Change and choose Pods" }).click();
  await expect(dialog).toBeHidden();
  expect((await roles(request)).effectiveEmbeddingModelId).toBe(REPLACEMENT);
  expect(await migration(request)).toMatchObject({
    active: { modelId: ORIGINAL },
    target: { modelId: REPLACEMENT },
    needed: true,
    running: false,
  });
}

async function captureGermanConfirmation(page: Page, request: APIRequestContext): Promise<void> {
  // Use the ordinary paired fixture with independent workspace storage. A second tab in the
  // same context can restore the foreground Pods window over the Settings dialog.
  const browser = page.context().browser();
  if (browser === null) throw new Error("Missing browser for the second language");
  const german = await browser.newPage({
    baseURL: new URL(page.url()).origin,
    storageState: pairedBrowserStorageState(),
  });
  try {
    await resetWorkspaceState(german);
    await openRetrievalSettings(german, "de", "dark", "home");
    await german.getByRole("combobox", { name: "Suchmodell" }).selectOption(ORIGINAL);
    const dialog = german.getByRole("dialog", { name: "Suchmodell wechseln?" });
    await dialog.getByRole("button", { name: "Abbrechen" }).click({ trial: true });
    await captureDialog(dialog, "search-model-confirmation-dark-de");
    await dialog.getByRole("button", { name: "Abbrechen" }).click();
    await expect(dialog).toBeHidden();
    expect((await roles(request)).effectiveEmbeddingModelId).toBe(REPLACEMENT);
  } finally {
    await german.close();
  }
}

async function processPodAgain(page: Page, request: APIRequestContext): Promise<void> {
  const hub = page.getByRole("region", { name: /^Knowledge Pods/u });
  await hub.getByRole("button", { name: "Choose what happens to each pod" }).click();
  const confirmation = page.getByRole("dialog", { name: "Change the search model?" });
  await confirmation.getByRole("button", { name: "Continue" }).click();
  const choices = page.getByRole("dialog", { name: "What should happen to each Knowledge Pod?" });
  await choices
    .getByRole("group", { name: "For all pods" })
    .getByRole("radio", { name: "Leave as is" })
    .check();
  await choices
    .getByRole("group", { name: `${SEARCH_MODEL_POD} · 1 document` })
    .getByRole("radio", { name: "Process again" })
    .check();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === MIGRATION_PATH,
  );
  await choices.getByRole("button", { name: "Start processing" }).click();
  expect((await started).status()).toBe(202);
  await expect.poll(async () => (await migration(request)).active?.modelId).toBe(REPLACEMENT);
}

test("Models confirms the search choice and opens the real Pods migration @retrieval-settings", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await seedCentralModels(request);
  mkdirSync(CORPUS_DATA_ROOT, { recursive: true });
  await ensureProject(request);
  const folder = mkdtempSync(join(CORPUS_DATA_ROOT, "pod-settings-search-model-"));
  writeFileSync(
    join(folder, "model-selection.md"),
    "A synthetic document about search model selection.",
  );
  const id = await createCapsule(request, SEARCH_MODEL_POD);
  const path = `/api/local-knowledge/capsules/${encodeURIComponent(id)}`;
  try {
    await connectFolder(request, id, folder);
    await indexCapsule(request, id);
    await expectIndexed(request, id);
    const previous = await migration(request);
    expect(previous.active?.modelId).toBe(ORIGINAL);
    await resetWorkspaceState(page);
    await openRetrievalSettings(page, "en", "light", "overview");
    const settings = page.getByRole("region", { name: /^Settings/u });
    await cancelGatewaySetupSearchChange(page, settings);
    await verifyTemporaryConnection(page, settings);
    await verifyChangedModelFile(page, settings);
    await chooseReranker(page, settings, request);
    await confirmSearchModel(page, settings, request, previous);
    await processPodAgain(page, request);
    await captureGermanConfirmation(page, request);
  } finally {
    await apiJson(request, "delete", path, {});
    rmSync(folder, { recursive: true, force: true });
  }
});
