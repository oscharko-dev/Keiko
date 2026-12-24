interface Entry {
  id: string;
  vector: Float32Array;
}
interface Candidate {
  id: string;
  score: number;
}
interface Observation {
  ok: boolean;
  reason?: string;
  mode: string;
  estimatedIndexBytes: number;
  candidates: Candidate[];
}
export function corpus(rows: number, dimensions: number): Entry[];
export function nearest(
  entries: readonly Entry[],
  queryVector: Float32Array,
  limit: number,
): Candidate[];
export function assertSearch(
  actual: Observation,
  reference: readonly Candidate[],
  mode: "exact" | "ann",
): void;
export function assertEviction(first: number, second: number, loads: readonly number[]): void;
export function assertRss(deltaBytes: number): void;
