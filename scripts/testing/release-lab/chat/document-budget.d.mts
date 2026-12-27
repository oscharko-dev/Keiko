import type { Buffer } from "node:buffer";
interface DocumentFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}
interface Scenario {
  files: DocumentFile[];
  expected: DocumentFile[];
  truncated: boolean;
}
export const marker: string;
export function countScenario(offset: number): Scenario;
export function byteScenario(offset: number): Scenario;
export function utf8EdgeScenario(): Scenario;
export function exactBudget(documents: unknown[], scenario: Scenario): void;
