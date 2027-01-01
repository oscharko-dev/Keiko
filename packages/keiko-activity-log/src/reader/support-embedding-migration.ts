import type { ServerLogLineView } from "./support-analyze.js";
import { CURRENT_SUPPORT_REGISTRY } from "./support-registry.js";

// The reader knows only these phases. A partial log is still useful, but a missing end never
// implies success or failure. Each ordinal points back into this same ordered correlation.
interface EmbeddingMigrationStep {
  readonly ordinal: number;
  readonly phase: string;
  readonly fields: Readonly<Record<string, string | number>>;
}

const PHASES = new Map([
  ["embedding-migration.started", "started"],
  ["embedding-migration.round", "round"],
  ["embedding-migration.waiting", "waiting"],
  ["embedding-migration.pod-settled", "pod-settled"],
  ["embedding-migration.cut-over", "cut-over"],
  ["embedding-migration.cancelled", "cancelled"],
  ["embedding-migration.refused", "refused"],
  ["embedding-migration.run-failed", "run-failed"],
]);

const KNOWN_FAILURES = new Set([
  "chunk-text-unavailable",
  "incomplete",
  "changed-during-migration",
  "shadow-identity-mismatch",
  "interrupted",
  "target-changed",
  "target-not-configured",
  "unexpected",
  "cancelled",
  "policy-denied",
  "source-refused",
  "TypeError",
  "RangeError",
  "Error",
  "unknown",
]);

// A report can be supplied by anyone. Use the installed catalog, never its claimed schema or
// text. The summary has no free-text fields, stack frames, model names, paths or query text.
function stepFields(line: ServerLogLineView): Record<string, string | number> {
  const values: Record<string, string | number> = {};
  const operation = CURRENT_SUPPORT_REGISTRY.operations.get(line.op);
  if (line.extra === undefined || operation === undefined) return values;
  for (const [name, field] of Object.entries(operation.fields)) {
    const value = line.extra[name];
    if (field.dataClass === "count") {
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        values[name] = value;
      }
    } else if (typeof value === "string" && allowedText(field, value)) {
      values[name] = value;
    }
  }
  return values;
}

function allowedText(
  field: { readonly dataClass: string; readonly values?: readonly string[] | undefined },
  value: string,
): boolean {
  if (field.dataClass === "digest") return /^[a-f0-9]{16}$/u.test(value);
  if (field.dataClass === "closed-enum") return field.values?.includes(value) === true;
  return field.dataClass === "error-kind" && KNOWN_FAILURES.has(value);
}

export interface MigrationProjection {
  readonly embeddingMigration?: readonly EmbeddingMigrationStep[];
}

function describeStep(step: EmbeddingMigrationStep): string {
  const values = Object.entries(step.fields).map(([name, value]) => `${name}=${String(value)}`);
  return [`  #${String(step.ordinal)}`, step.phase, ...values].join(" ");
}

export function renderEmbeddingMigration(view: MigrationProjection): string | undefined {
  if (view.embeddingMigration === undefined) return undefined;
  return ["embeddingMigration:", ...view.embeddingMigration.map(describeStep)].join("\n");
}

export function embeddingMigrationFields(lines: readonly ServerLogLineView[]): MigrationProjection {
  const steps: EmbeddingMigrationStep[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.category !== "indexing") continue;
    const phase = PHASES.get(line.op);
    if (phase === undefined) continue;
    // The operation is also used when deleting a single Pod failed but the run continued.
    const fields = stepFields(line);
    const deletion = phase === "run-failed" && fields.capsuleIdDigest !== undefined;
    steps.push({
      ordinal: index + 1,
      phase: deletion ? "delete-failed" : phase,
      fields,
    });
  }
  return steps.length === 0 ? {} : { embeddingMigration: steps };
}
