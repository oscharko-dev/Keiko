// The shared scenario table (ADR-0188 D1): one list of cases — calls, expected results and expected
// log lines — that every composition runs against its own store. Keiko and the standalone MCP
// server (#4955) prove with it that they apply the same rules and write the same lines as the
// in-memory composition. A composition supplies only "create an owner over my store" and "restart".

import { deepStrictEqual } from "node:assert/strict";
import type { AskHumanSurface } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanOwner } from "./owner.js";
import type {
  AskHumanClock,
  AskHumanIds,
  AskHumanLogSink,
  AskHumanWithdrawReason,
  HumanChannel,
} from "./ports.js";
import {
  createManualClock,
  createRecordingAskHumanLogSink,
  createRecordingHumanChannel,
  createSequenceIds,
  type RecordedAskHumanLine,
  type RecordingHumanChannel,
} from "./testing.js";

export { ASK_HUMAN_MODEL_CASES, type AskHumanModelCase } from "./model-cases.js";
export { ASK_HUMAN_SCENARIOS } from "./scenario-table.js";
export {
  ASK_HUMAN_STORE_CHECKS,
  runAskHumanStoreContract,
  type AskHumanStoreCheck,
  type AskHumanStoreContractSubject,
} from "./store-contract.js";

/**
 * What a composition provides. Every owner it creates must share one durable state. Every scenario
 * needs an empty store: the caller passes a fresh composition, over an empty store, to each run of
 * a scenario. The scenarios run with the default limits, so a composition creates its owner exactly
 * as in production.
 */
export interface AskHumanScenarioComposition {
  /** Creates an owner over the composition's store, as a separate process would. */
  readonly createOwner: (ports: {
    readonly channel: HumanChannel;
    readonly log: AskHumanLogSink;
    readonly clock: AskHumanClock;
    readonly ids: AskHumanIds;
  }) => Promise<AskHumanOwner>;
  /** Drops everything but the durable state, as a process restart does. */
  readonly restart: () => Promise<void>;
}

/** A request created earlier in the scenario: `request:1` is the first. */
export type ScenarioRequestRef = `request:${string}`;

/** A card the step takes away and why: `request:1 settled`. */
export type ScenarioWithdrawal = `${ScenarioRequestRef} ${AskHumanWithdrawReason}`;

/**
 * A card the step shows, as the channel received it: `requestId` as `request:N` and `createdAt` as
 * `<createdAt>`. Every call step states the cards it shows; a step that names none shows none.
 */
export type ScenarioCard = Readonly<Record<string, unknown>>;

/** What every call step states besides its result: its log lines and the cards it shows and takes. */
interface CallExpectations {
  readonly lines: readonly ExpectedLine[];
  readonly shown?: readonly ScenarioCard[];
  readonly withdrawn?: readonly ScenarioWithdrawal[];
}

export type AskHumanScenarioStep =
  | (CallExpectations & {
      readonly step: "ask";
      readonly run: string;
      readonly surface?: AskHumanSurface;
      readonly input: unknown;
      readonly asker?: unknown;
      readonly result: unknown;
    })
  | (CallExpectations & {
      readonly step: "respond";
      readonly request: ScenarioRequestRef;
      readonly surface?: AskHumanSurface;
      readonly response: unknown;
      readonly result: unknown;
    })
  | (CallExpectations & {
      readonly step: "resume";
      readonly request: ScenarioRequestRef;
      readonly surface?: AskHumanSurface;
      readonly result: unknown;
    })
  | (CallExpectations & {
      readonly step: "stop_asking" | "end_run";
      readonly run: string;
      readonly surface?: AskHumanSurface;
    })
  | (CallExpectations & {
      readonly step: "recover";
      readonly surface?: AskHumanSurface;
      readonly result: unknown;
    })
  | { readonly step: "restart" }
  | { readonly step: "use_owner"; readonly owner: "first" | "second" }
  | { readonly step: "advance"; readonly ms: number }
  | { readonly step: "channel_fails"; readonly present: boolean };

/** A log line, projected to the fields every composition must write identically. */
export type ExpectedLine = Readonly<Record<string, string | number | boolean>>;

export interface AskHumanScenario {
  readonly name: string;
  readonly steps: readonly AskHumanScenarioStep[];
}

const PROJECTED_FIELDS = [
  "op",
  "phase",
  "failureKind",
  "kind",
  "surface",
  "requestId",
  "repeat",
  "savedToPod",
  "openCount",
  "requestCount",
  "unshownCount",
  "refusal",
  "issueCount",
  "questionChars",
  "attachmentCount",
  "redactedAttachmentCount",
  "waitMs",
] as const;

interface RunState {
  readonly composition: AskHumanScenarioComposition;
  readonly scenario: AskHumanScenario;
  readonly channel: RecordingHumanChannel;
  readonly log: ReturnType<typeof createRecordingAskHumanLogSink>;
  readonly clock: ReturnType<typeof createManualClock>;
  readonly ids: AskHumanIds;
  owners: { first: AskHumanOwner; second?: AskHumanOwner };
  current: "first" | "second";
  step: number;
}

const REQUEST_ID = /^scenario-request-(\d+)$/u;

/** The scenario's sequential request ids map to `request:N` and back. */
function refOf(value: string): string {
  const match = REQUEST_ID.exec(value);
  return match === null ? value : `request:${match[1] ?? ""}`;
}

function idOf(ref: ScenarioRequestRef): string {
  return `scenario-request-${ref.slice("request:".length)}`;
}

const PLACEHOLDER_KEYS: ReadonlySet<string> = new Set([
  "digest",
  "suppliedAt",
  "materialId",
  "createdAt",
]);
const REQUEST_ID_FIELDS: ReadonlySet<string> = new Set(["requestId", "openRequestId"]);

function requestField(key: string, value: string): string {
  return REQUEST_ID_FIELDS.has(key) ? refOf(value) : value;
}

/** Replaces ids, digests and times with stable placeholders so results compare across stores. */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).map(([key, item]) => {
    if (PLACEHOLDER_KEYS.has(key)) return [key, `<${key}>`];
    return [key, typeof item === "string" ? requestField(key, item) : normalize(item)];
  });
  return Object.fromEntries(entries);
}

function project(line: RecordedAskHumanLine): ExpectedLine {
  const projected: Record<string, string | number | boolean> = {};
  const source: Readonly<Record<string, unknown>> = { ...line.extra, op: line.op };
  for (const key of PROJECTED_FIELDS) {
    const value = source[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      projected[key] = typeof value === "string" ? requestField(key, value) : value;
    }
  }
  return projected;
}

function where(state: RunState): string {
  return `Ask Human scenario "${state.scenario.name}", step ${String(state.step + 1)}`;
}

function context(
  state: RunState,
  run: string,
  surface?: AskHumanSurface,
): {
  readonly surface: AskHumanSurface;
  readonly runId: string;
  readonly correlationId: string;
} {
  return {
    surface: surface ?? "chat",
    runId: run,
    correlationId: `scenario-${String(state.step + 1).padStart(4, "0")}`,
  };
}

function owner(state: RunState): AskHumanOwner {
  const chosen = state.current === "second" ? state.owners.second : state.owners.first;
  if (chosen === undefined) throw new Error(`${where(state)}: no second owner exists.`);
  return chosen;
}

async function newOwner(state: RunState): Promise<AskHumanOwner> {
  return state.composition.createOwner({
    channel: state.channel,
    log: state.log,
    clock: state.clock,
    ids: state.ids,
  });
}

async function runCall(state: RunState, step: AskHumanScenarioStep): Promise<unknown> {
  const current = owner(state);
  switch (step.step) {
    case "ask":
      return current.ask(
        { ...context(state, step.run, step.surface), asker: step.asker },
        step.input,
      );
    case "respond":
      return current.respond(
        { ...context(state, "", step.surface), requestId: idOf(step.request) },
        step.response,
      );
    case "resume":
      return current.resume({ ...context(state, "", step.surface), requestId: idOf(step.request) });
    case "stop_asking":
      return current.stopAsking(context(state, step.run, step.surface));
    case "end_run":
      return current.endRun(context(state, step.run, step.surface));
    case "recover":
      return current.recover(context(state, "", step.surface));
    default:
      return undefined;
  }
}

async function runControl(state: RunState, step: AskHumanScenarioStep): Promise<boolean> {
  switch (step.step) {
    case "restart":
      await state.composition.restart();
      state.owners = { first: await newOwner(state) };
      state.current = "first";
      return true;
    case "use_owner":
      if (step.owner === "second" && state.owners.second === undefined) {
        state.owners.second = await newOwner(state);
      }
      state.current = step.owner;
      return true;
    case "advance":
      state.clock.advance(step.ms);
      return true;
    case "channel_fails":
      state.channel.failPresentWith = step.present ? new Error("present failed") : undefined;
      return true;
    default:
      return false;
  }
}

/** Where the log and the cards stood before a step, so a step sees only its own effects. */
interface StepMark {
  readonly lines: number;
  readonly shown: number;
  readonly withdrawn: number;
}

function checkStep(
  state: RunState,
  step: AskHumanScenarioStep,
  result: unknown,
  from: StepMark,
): void {
  if ("result" in step) {
    deepStrictEqual(normalize(result), step.result, `${where(state)}: result`);
  }
  if ("lines" in step) {
    const lines = state.log.lines.slice(from.lines).map(project);
    deepStrictEqual(lines, step.lines, `${where(state)}: log lines`);
  }
  // Every call step states the cards it shows and withdraws; a step that names none has none.
  const shown = normalize(state.channel.presented.slice(from.shown));
  const expectedShown = "shown" in step ? (step.shown ?? []) : [];
  deepStrictEqual(shown, [...expectedShown], `${where(state)}: shown`);
  const withdrawn = state.channel.withdrawn
    .slice(from.withdrawn)
    .map((entry) => `${refOf(entry.requestId)} ${entry.reason}`);
  const expected = "withdrawn" in step ? (step.withdrawn ?? []) : [];
  deepStrictEqual(withdrawn, [...expected], `${where(state)}: withdrawn`);
}

/**
 * Runs one scenario against a composition whose store is empty; throws an assertion error at the
 * first difference.
 */
export async function runAskHumanScenario(
  composition: AskHumanScenarioComposition,
  scenario: AskHumanScenario,
): Promise<void> {
  const channel = createRecordingHumanChannel();
  const log = createRecordingAskHumanLogSink();
  const clock = createManualClock();
  const ids = createSequenceIds("scenario");
  const partial = { composition, scenario, channel, log, clock, ids };
  const first = await composition.createOwner({ channel, log, clock, ids });
  const state: RunState = { ...partial, owners: { first }, current: "first", step: 0 };
  for (const [index, step] of scenario.steps.entries()) {
    state.step = index;
    // Steps run one after another: each one checks the state the previous one left.
    if (await runControl(state, step)) continue; // NOSONAR typescript:S9382 -- sequential by design
    const from = {
      lines: log.lines.length,
      shown: channel.presented.length,
      withdrawn: channel.withdrawn.length,
    };
    const result = await runCall(state, step); // NOSONAR typescript:S9382 -- sequential by design
    checkStep(state, step, result, from);
  }
}
