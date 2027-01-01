import type { Buffer } from "node:buffer";

export function failureCode(error: unknown): string;
export function primaryCaseError(error: unknown): unknown;
export function check(
  condition: unknown,
  code: string,
  options?: ErrorOptions & { readonly facts?: Readonly<Record<string, string | number>> },
): asserts condition;
export function failureFacts(failure: unknown): string;
export function mustReject(code: string, operation: () => unknown): Promise<void>;
export function withCaseCleanup<T>(operation: Promise<T>, cleanup: () => unknown): Promise<T>;
export function settleCaseCleanup(
  cleanups: readonly (() => unknown)[],
  code: string,
  message: string,
): Promise<void>;
export function assertRestored(observed: {
  workspace: boolean;
  alert: boolean;
  theme: string;
  expectedTheme: string;
}): void;
interface Shell {
  html: string;
  chunks: readonly string[];
}
export function assertShell(current: Shell, observed: Shell & { controlled: boolean }): void;
type Layout = readonly { id: string; x: number; cfg: { chatId?: string; root?: string } }[];
export function assertScopedLayout(expected: Layout, windows: Layout): void;
export function assertOwners(
  expected: readonly string[],
  actual: readonly (string | undefined)[],
): void;
interface Attempt {
  scope: string;
  correlationId: string;
}
interface ExportLine {
  op: string;
  correlationId: string;
  extra: Readonly<Record<string, string>>;
}
export function assertHeldReportWorker(
  thread: number | undefined,
  exited: number | undefined,
): void;
export function assertPendingExport(lines: readonly ExportLine[], attempt: Attempt): void;
export function assertTransientExport(
  lines: readonly ExportLine[],
  attempt: Attempt,
  report: { supportId: string; digest: string },
): void;
interface History {
  messages: readonly string[];
  pending: readonly string[];
  revision: number;
  checkpoint: { record: { conversationCoverage: { historyRevision: number } } };
}
export function assertHistory(expected: History, actual: History): void;
export function assertAnalyzer(
  result: { status: number; stdout: string },
  version: string,
  digest: string,
): unknown;
interface HistoricalAnalysis {
  sourceArtifactDigest: string;
  incident: {
    defectFingerprint: string;
    build: {
      productVersion: string;
      registryVersion: number;
      schemaDigest: string;
      catalogDigest: string;
    };
  };
}
export function assertHistoricalReplay(
  old: HistoricalAnalysis,
  replay: HistoricalAnalysis,
  current: HistoricalAnalysis,
  previousVersion: string,
  currentVersion: string,
): void;
export function sizedTransport(canonical: Buffer, length: number): Buffer;
export function assertBudgetRefusal(result: {
  status: number;
  stderr: string;
  stdout: string;
}): void;
export function parsePrivateLabConfig(text: string, code: string): Record<string, unknown>;
