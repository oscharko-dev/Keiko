// The cases of the shared scenario table. Results use `request:N` for the N-th request and
// `<digest>`, `<suppliedAt>`, `<materialId>` for values that differ between stores. Expected log
// lines are projected to the fields every composition must write identically.

import {
  ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
  ASK_HUMAN_LIMITS,
  ASK_HUMAN_PERMISSION_ASSUMPTIONS_INSTRUCTION,
  ASK_HUMAN_PERMISSION_INSTRUCTION,
  ASK_HUMAN_REFUSAL_MESSAGE,
  type AskHumanKind,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { redactContent } from "@oscharko-dev/keiko-security";
import type {
  AskHumanScenario,
  AskHumanScenarioStep,
  ExpectedLine,
  ScenarioCard,
  ScenarioRequestRef,
  ScenarioWithdrawal,
} from "./scenarios.js";
import { codePointCount } from "./validation.js";

const OP = "ask-human.request";
const FAILED = "ask-human.request.failed";

const GUIDE = {
  kind: "needs_internet",
  question: "Please paste the migration guide for foo 5.2.",
  why: "My knowledge ends before foo 5.2 was released, and the API changed.",
  reference: "foo 5.2",
} as const;

const FACT = {
  kind: "missing_knowledge",
  question: "Which team owns the billing service?",
  why: "The Knowledge Pod and the repository do not name an owner.",
} as const;

const READING = {
  kind: "unclear_request",
  question: "Should the report cover only this quarter?",
  why: "The request can mean this quarter or the whole year.",
  options: ["This quarter", "The whole year"],
} as const;

const PERMISSION = {
  kind: "needs_permission",
  question: "May I delete the generated folder?",
  why: "Deleting files is outside the current mode.",
} as const;

// Built from parts so no scanner mistakes the synthetic credential for a real one.
const SYNTHETIC_TOKEN = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123";
const CREDENTIAL_TEXT = `Use token ${SYNTHETIC_TOKEN} for the mirror.`;
const encoder = new TextEncoder();

function requested(
  ref: ScenarioRequestRef,
  input: {
    readonly kind: AskHumanKind;
    readonly question: string;
    readonly options?: readonly string[];
  },
  requestCount: number,
  surface: "chat" | "workbench" = "chat",
): ExpectedLine {
  return {
    op: OP,
    phase: "requested",
    kind: input.kind,
    surface,
    requestId: ref,
    openCount: 1,
    requestCount,
    optionCount: input.options?.length ?? 0,
    questionChars: codePointCount(input.question),
  };
}

/** The card a request shows: the text as stored (after the floor), with stable placeholders. */
function card(
  ref: ScenarioRequestRef,
  input: {
    readonly kind: AskHumanKind;
    readonly question: string;
    readonly why: string;
    readonly reference?: string;
    readonly options?: readonly string[];
  },
  extra: { readonly surface?: "chat" | "workbench"; readonly asker?: unknown } = {},
): ScenarioCard {
  return {
    requestId: ref,
    surface: extra.surface ?? "chat",
    kind: input.kind,
    question: input.question,
    why: input.why,
    ...(input.reference === undefined ? {} : { reference: input.reference }),
    ...(input.options === undefined ? {} : { options: [...input.options] }),
    ...(extra.asker === undefined ? {} : { asker: extra.asker }),
    createdAt: "<createdAt>",
  };
}

function settled(
  phase: "answered" | "declined" | "dismissed" | "run-ended",
  ref: ScenarioRequestRef,
  kind: AskHumanKind,
  waitMs: number,
  attachments?: { readonly count: number; readonly redacted: number },
): ExpectedLine {
  return {
    op: OP,
    phase,
    kind,
    surface: "chat",
    requestId: ref,
    openCount: 0,
    waitMs,
    ...(attachments === undefined
      ? {}
      : { attachmentCount: attachments.count, redactedAttachmentCount: attachments.redacted }),
  };
}

function resumed(ref: ScenarioRequestRef, kind: AskHumanKind, waitMs: number): ExpectedLine {
  return { op: OP, phase: "resumed", kind, surface: "chat", requestId: ref, waitMs };
}

function responseRefused(
  ref: ScenarioRequestRef,
  kind: AskHumanKind,
  refusal: "already_settled" | "invalid_response",
): ExpectedLine {
  return { op: OP, phase: "response-refused", kind, surface: "chat", requestId: ref, refusal };
}

function requestRef(index: number): ScenarioRequestRef {
  return `request:${String(index)}`;
}

/** `count` requests in one run, each dismissed at once, starting at request `first`. */
function dismissedRequests(run: string, first: number, count: number): AskHumanScenarioStep[] {
  const steps: AskHumanScenarioStep[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const ref = requestRef(first + offset);
    const input = { ...FACT, question: `Which team owns service ${String(offset + 1)}?` };
    steps.push(
      {
        step: "ask",
        run,
        input,
        result: { status: "pending", requestId: ref },
        shown: [card(ref, input)],
        lines: [requested(ref, input, offset + 1)],
      },
      {
        step: "respond",
        request: ref,
        response: { action: "dismiss" },
        result: { accepted: true },
        withdrawn: [`${ref} settled`],
        lines: [settled("dismissed", ref, FACT.kind, 0)],
      },
    );
  }
  return steps;
}

const LIMIT = ASK_HUMAN_LIMITS.defaultRequestsPerRun;

function recovered(
  openCount: number,
  unshownCount: number,
  surface: "chat" | "workbench" = "chat",
): ExpectedLine {
  return { op: OP, phase: "recovered", surface, openCount, unshownCount };
}

function unknownRequest(
  phase: "response-refused" | "resume-refused",
  surface: "chat" | "workbench",
): ExpectedLine {
  return { op: OP, phase, surface, refusal: "unknown_request" };
}

const CREDENTIAL_OPTION = `Use token ${SYNTHETIC_TOKEN}`;

const MIRROR = {
  kind: "unclear_request",
  question: "Which mirror should the build use?",
  why: "Two mirrors are configured and they serve different versions.",
  options: ["The public mirror", CREDENTIAL_OPTION],
} as const;

function failed(failureKind: string, ref: ScenarioRequestRef, kind: AskHumanKind): ExpectedLine {
  return { op: FAILED, failureKind, kind, surface: "chat", requestId: ref };
}

function answered(
  ref: ScenarioRequestRef,
  kind: Exclude<AskHumanKind, "needs_permission">,
  answer: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return { status: "answered", requestId: ref, kind, answer, authority: "none" };
}

function declined(
  ref: ScenarioRequestRef,
  reason: "person_declined" | "stopped_asking",
): Readonly<Record<string, unknown>> {
  return {
    status: "declined",
    requestId: ref,
    reason,
    instruction: ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
  };
}

/** Every outcome of a `needs_permission` request without an answer: no permission, go on. */
const NO_PERMISSION_GO_ON = {
  permission: "not_granted",
  instruction: ASK_HUMAN_PERMISSION_ASSUMPTIONS_INSTRUCTION,
} as const;

/** The notice an outcome without its own instruction carries for `needs_permission`. */
const NO_PERMISSION = {
  permission: "not_granted",
  instruction: ASK_HUMAN_PERMISSION_INSTRUCTION,
} as const;

const STOPPED = {
  status: "declined",
  reason: "stopped_asking",
  instruction: ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
} as const;

const REDUCED_TEXT = redactContent(CREDENTIAL_TEXT, "preserve");

/** The mirror request as the card shows it: its option labels after the credential floor. */
const FLOORED_MIRROR = {
  ...MIRROR,
  options: MIRROR.options.map((option) => redactContent(option, "preserve")),
};

/** One request in its own run: asked, settled by the person, then collected once by `resume`. */
function settledRequest(
  run: string,
  ref: ScenarioRequestRef,
  input: typeof GUIDE | typeof FACT | typeof PERMISSION,
  settlement: {
    readonly response: Readonly<Record<string, unknown>>;
    readonly phase: "declined" | "dismissed";
    readonly withdrawn: ScenarioWithdrawal;
    readonly outcome: Readonly<Record<string, unknown>>;
  },
): AskHumanScenarioStep[] {
  return [
    {
      step: "ask",
      run,
      input,
      result: { status: "pending", requestId: ref },
      shown: [card(ref, input)],
      lines: [requested(ref, input, 1)],
    },
    {
      step: "respond",
      request: ref,
      response: settlement.response,
      result: { accepted: true },
      withdrawn: [settlement.withdrawn],
      lines: [settled(settlement.phase, ref, input.kind, 0)],
    },
    {
      step: "resume",
      request: ref,
      result: { resumed: true, result: settlement.outcome },
      lines: [resumed(ref, input.kind, 0)],
    },
  ];
}

export const ASK_HUMAN_SCENARIOS: readonly AskHumanScenario[] = [
  {
    name: "an answered request resumes exactly once",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "resume",
        request: "request:1",
        result: { resumed: false, result: { status: "pending", requestId: "request:1" } },
        lines: [],
      },
      { step: "advance", ms: 60_000 },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "See the guide below." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 60_000, { count: 0, redacted: 0 })],
      },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: answered("request:1", GUIDE.kind, { text: "See the guide below.", material: [] }),
        },
        lines: [resumed("request:1", GUIDE.kind, 60_000)],
      },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: false,
          result: answered("request:1", GUIDE.kind, { text: "See the guide below.", material: [] }),
        },
        lines: [],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "decline" },
        result: { accepted: false, reason: "already_settled" },
        withdrawn: ["request:1 settled"],
        lines: [responseRefused("request:1", GUIDE.kind, "already_settled")],
      },
    ],
  },
  {
    name: "declined and dismissed requests return their closed results",
    steps: [
      ...settledRequest("run-a", "request:1", GUIDE, {
        response: { action: "decline" },
        phase: "declined",
        withdrawn: "request:1 settled",
        outcome: declined("request:1", "person_declined"),
      }),
      ...settledRequest("run-b", "request:2", FACT, {
        response: { action: "dismiss" },
        phase: "dismissed",
        withdrawn: "request:2 settled",
        outcome: { status: "dismissed", requestId: "request:2" },
      }),
    ],
  },
  {
    name: "a run has at most one open request",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: { status: "duplicate", openRequestId: "request:1" },
        lines: [{ op: OP, phase: "duplicate", kind: FACT.kind, surface: "chat", openCount: 1 }],
      },
      {
        step: "ask",
        run: "run-b",
        input: FACT,
        result: { status: "pending", requestId: "request:2" },
        shown: [card("request:2", FACT)],
        lines: [requested("request:2", FACT, 1)],
      },
    ],
  },
  {
    name: "a repeated question gets the earlier answer, a changed one is asked again",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "Version 5.2 renamed open() to connect()." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 0, { count: 0, redacted: 0 })],
      },
      {
        step: "ask",
        run: "run-a",
        input: { ...GUIDE, question: "  Please paste the migration guide\nfor foo 5.2. " },
        result: {
          ...answered("request:1", GUIDE.kind, {
            text: "Version 5.2 renamed open() to connect().",
            material: [],
          }),
          repeat: true,
        },
        lines: [
          {
            op: OP,
            phase: "answered",
            kind: GUIDE.kind,
            surface: "chat",
            requestId: "request:1",
            repeat: true,
          },
        ],
      },
      // The repeat handed the answer over: the run continues on it, never a second time.
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: false,
          result: answered("request:1", GUIDE.kind, {
            text: "Version 5.2 renamed open() to connect().",
            material: [],
          }),
        },
        lines: [],
      },
      {
        step: "ask",
        run: "run-a",
        input: { ...GUIDE, reference: "bar 2.0" },
        result: { status: "pending", requestId: "request:2" },
        shown: [card("request:2", { ...GUIDE, reference: "bar 2.0" })],
        lines: [requested("request:2", GUIDE, 2)],
      },
    ],
  },
  {
    name: "the request limit ends asking for the run",
    steps: [
      ...dismissedRequests("run-a", 1, LIMIT),
      {
        step: "ask",
        run: "run-a",
        input: READING,
        result: {
          status: "budget_exhausted",
          limit: LIMIT,
          instruction: ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
        },
        lines: [
          {
            op: OP,
            phase: "budget-exhausted",
            kind: READING.kind,
            surface: "chat",
            requestCount: LIMIT,
          },
        ],
      },
      {
        step: "ask",
        run: "run-a",
        input: PERMISSION,
        result: { ...NO_PERMISSION_GO_ON, status: "budget_exhausted", limit: LIMIT },
        lines: [
          {
            op: OP,
            phase: "budget-exhausted",
            kind: PERMISSION.kind,
            surface: "chat",
            requestCount: LIMIT,
          },
        ],
      },
      {
        step: "ask",
        run: "run-b",
        input: READING,
        result: { status: "pending", requestId: requestRef(LIMIT + 1) },
        shown: [card(requestRef(LIMIT + 1), READING)],
        lines: [requested(requestRef(LIMIT + 1), READING, 1)],
      },
    ],
  },
  {
    name: "stop asking from the card declines this and every later request of the run",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "stop_asking" },
        result: { accepted: true },
        withdrawn: ["request:1 stopped_asking"],
        lines: [settled("declined", "request:1", GUIDE.kind, 0)],
      },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: STOPPED,
        lines: [{ op: OP, phase: "declined", kind: FACT.kind, surface: "chat", requestCount: 1 }],
      },
      {
        step: "resume",
        request: "request:1",
        result: { resumed: true, result: declined("request:1", "stopped_asking") },
        lines: [resumed("request:1", GUIDE.kind, 0)],
      },
    ],
  },
  {
    name: "stop asking for a run withdraws its open request",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "stop_asking",
        run: "run-a",
        lines: [settled("declined", "request:1", GUIDE.kind, 0)],
        withdrawn: ["request:1 stopped_asking"],
      },
      { step: "stop_asking", run: "run-a", lines: [] },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: STOPPED,
        lines: [{ op: OP, phase: "declined", kind: FACT.kind, surface: "chat", requestCount: 1 }],
      },
    ],
  },
  {
    name: "a stopped run ends its open request and every later call",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "end_run",
        run: "run-a",
        lines: [settled("run-ended", "request:1", GUIDE.kind, 0)],
        withdrawn: ["request:1 run_ended"],
      },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: { status: "run_ended" },
        lines: [{ op: OP, phase: "run-ended", kind: FACT.kind, surface: "chat", requestCount: 1 }],
      },
      {
        step: "resume",
        request: "request:1",
        result: { resumed: true, result: { status: "run_ended", requestId: "request:1" } },
        lines: [resumed("request:1", GUIDE.kind, 0)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "Too late." },
        result: { accepted: false, reason: "already_settled" },
        withdrawn: ["request:1 run_ended"],
        lines: [responseRefused("request:1", GUIDE.kind, "already_settled")],
      },
      { step: "end_run", run: "run-a", lines: [] },
      {
        step: "end_run",
        run: "run-b",
        lines: [{ op: OP, phase: "run-ended", surface: "chat", openCount: 0 }],
      },
    ],
  },
  {
    name: "a malformed call is refused and never counts",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: { kind: "guess", question: "   ", extra: true },
        result: {
          status: "refused",
          issues: [
            { field: "input", problem: "unknown-field" },
            { field: "kind", problem: "wrong-type" },
            { field: "question", problem: "empty" },
            { field: "why", problem: "missing" },
          ],
          message: ASK_HUMAN_REFUSAL_MESSAGE,
        },
        lines: [{ op: OP, phase: "refused", surface: "chat", issueCount: 4 }],
      },
      {
        step: "ask",
        run: "run-a",
        input: { ...FACT, question: "Which team owns \ud800 billing?", why: "Rows\u202Eeman" },
        result: {
          status: "refused",
          issues: [
            { field: "question", problem: "malformed-text" },
            { field: "why", problem: "control-character" },
          ],
          message: ASK_HUMAN_REFUSAL_MESSAGE,
        },
        lines: [{ op: OP, phase: "refused", surface: "chat", issueCount: 2 }],
      },
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
    ],
  },
  {
    name: "an answer to needs_permission grants nothing",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: { ...PERMISSION, options: ["Yes, go ahead", "No"] },
        result: {
          status: "refused",
          issues: [{ field: "options", problem: "not-for-kind" }],
          message: ASK_HUMAN_REFUSAL_MESSAGE,
        },
        lines: [{ op: OP, phase: "refused", surface: "chat", issueCount: 1 }],
      },
      {
        step: "ask",
        run: "run-a",
        input: PERMISSION,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", PERMISSION)],
        lines: [requested("request:1", PERMISSION, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", optionIndex: 0 },
        result: { accepted: false, reason: "invalid_response" },
        lines: [responseRefused("request:1", PERMISSION.kind, "invalid_response")],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "Yes, delete it." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", PERMISSION.kind, 0, { count: 0, redacted: 0 })],
      },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: {
            status: "answered",
            requestId: "request:1",
            kind: "needs_permission",
            answer: { text: "Yes, delete it.", material: [] },
            authority: "none",
            permission: "not_granted",
            instruction: ASK_HUMAN_PERMISSION_INSTRUCTION,
          },
        },
        lines: [resumed("request:1", PERMISSION.kind, 0)],
      },
    ],
  },
  {
    name: "an option answer names the option the model offered",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: READING,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", READING)],
        lines: [requested("request:1", READING, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", optionIndex: 2 },
        result: { accepted: false, reason: "invalid_response" },
        lines: [responseRefused("request:1", READING.kind, "invalid_response")],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", optionIndex: 1, text: "And add last year." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", READING.kind, 0, { count: 0, redacted: 0 })],
      },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: answered("request:1", READING.kind, {
            text: "And add last year.",
            option: { index: 1, label: "The whole year" },
            material: [],
          }),
        },
        lines: [resumed("request:1", READING.kind, 0)],
      },
    ],
  },
  {
    name: "a pending request survives a restart and resumes once",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      { step: "restart" },
      {
        step: "recover",
        result: { presented: 1, failed: 0 },
        shown: [card("request:1", GUIDE)],
        lines: [recovered(1, 0)],
      },
      { step: "advance", ms: 5_000 },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "Here it is." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 5_000, { count: 0, redacted: 0 })],
      },
      { step: "restart" },
      { step: "recover", result: { presented: 0, failed: 0 }, lines: [recovered(0, 0)] },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: answered("request:1", GUIDE.kind, { text: "Here it is.", material: [] }),
        },
        lines: [resumed("request:1", GUIDE.kind, 5_000)],
      },
      { step: "restart" },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: false,
          result: answered("request:1", GUIDE.kind, { text: "Here it is.", material: [] }),
        },
        lines: [],
      },
    ],
  },
  {
    name: "an owner in another process answers a request",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      { step: "use_owner", owner: "second" },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "From the command line." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 0, { count: 0, redacted: 0 })],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "dismiss" },
        result: { accepted: false, reason: "already_settled" },
        withdrawn: ["request:1 settled"],
        lines: [responseRefused("request:1", GUIDE.kind, "already_settled")],
      },
      { step: "use_owner", owner: "first" },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: answered("request:1", GUIDE.kind, {
            text: "From the command line.",
            material: [],
          }),
        },
        lines: [resumed("request:1", GUIDE.kind, 0)],
      },
    ],
  },
  {
    name: "a request the channel could not show is shown again",
    steps: [
      { step: "channel_fails", present: true },
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        lines: [
          requested("request:1", GUIDE, 1),
          failed("channel-present", "request:1", GUIDE.kind),
        ],
      },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: { status: "duplicate", openRequestId: "request:1" },
        lines: [
          failed("channel-present", "request:1", GUIDE.kind),
          { op: OP, phase: "duplicate", kind: FACT.kind, surface: "chat", openCount: 1 },
        ],
      },
      {
        step: "recover",
        result: { presented: 0, failed: 1 },
        lines: [failed("channel-present", "request:1", GUIDE.kind), recovered(1, 1)],
      },
      {
        step: "resume",
        request: "request:1",
        result: { resumed: false, result: { status: "pending", requestId: "request:1" } },
        lines: [failed("channel-present", "request:1", GUIDE.kind)],
      },
      { step: "channel_fails", present: false },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: { status: "duplicate", openRequestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [{ op: OP, phase: "duplicate", kind: FACT.kind, surface: "chat", openCount: 1 }],
      },
      {
        step: "recover",
        result: { presented: 1, failed: 0 },
        shown: [card("request:1", GUIDE)],
        lines: [recovered(1, 0)],
      },
    ],
  },
  {
    name: "stopping or ending a run without an open request still leaves its line, once",
    steps: [
      {
        step: "stop_asking",
        run: "run-a",
        lines: [{ op: OP, phase: "declined", surface: "chat", openCount: 0 }],
      },
      { step: "stop_asking", run: "run-a", lines: [] },
      {
        step: "end_run",
        run: "run-b",
        lines: [{ op: OP, phase: "run-ended", surface: "chat", openCount: 0 }],
      },
      // Ending a stopped run still writes its line; stopping an ended run writes none.
      {
        step: "end_run",
        run: "run-a",
        lines: [{ op: OP, phase: "run-ended", surface: "chat", openCount: 0 }],
      },
      { step: "stop_asking", run: "run-b", lines: [] },
    ],
  },
  {
    name: "a request is collected only on its own surface",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "resume",
        request: "request:1",
        surface: "workbench",
        result: { resumed: false, result: { status: "unknown_request", requestId: "request:1" } },
        lines: [unknownRequest("resume-refused", "workbench")],
      },
      {
        step: "respond",
        request: "request:1",
        surface: "workbench",
        response: { action: "decline" },
        result: { accepted: false, reason: "unknown_request" },
        lines: [unknownRequest("response-refused", "workbench")],
      },
      {
        step: "resume",
        request: "request:9",
        result: { resumed: false, result: { status: "unknown_request", requestId: "request:9" } },
        lines: [unknownRequest("resume-refused", "chat")],
      },
    ],
  },
  {
    name: "supplied material passes the credential floor and its bounds",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: {
          action: "answer",
          material: Array.from({ length: 9 }, () => ({ text: "page" })),
        },
        result: { accepted: false, reason: "material_rejected" },
        lines: [failed("material-rejected", "request:1", GUIDE.kind)],
      },
      {
        step: "respond",
        request: "request:1",
        response: {
          action: "answer",
          material: [{ title: "Mirror notes", text: CREDENTIAL_TEXT }],
        },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 0, { count: 1, redacted: 1 })],
      },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: answered("request:1", GUIDE.kind, {
            material: [
              {
                materialId: "<materialId>",
                provenance: "human-supplied",
                title: "Mirror notes",
                text: REDUCED_TEXT,
                suppliedAt: "<suppliedAt>",
                digest: "<digest>",
                bytes: encoder.encode(REDUCED_TEXT).byteLength,
                reduced: true,
              },
            ],
          }),
        },
        lines: [resumed("request:1", GUIDE.kind, 0)],
      },
    ],
  },
  {
    name: "model-written request text passes the credential floor before it is stored",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: MIRROR,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", FLOORED_MIRROR)],
        lines: [requested("request:1", MIRROR, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", optionIndex: 1 },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", MIRROR.kind, 0, { count: 0, redacted: 0 })],
      },
      {
        step: "resume",
        request: "request:1",
        result: {
          resumed: true,
          result: answered("request:1", MIRROR.kind, {
            option: { index: 1, label: redactContent(CREDENTIAL_OPTION, "preserve") },
            material: [],
          }),
        },
        lines: [resumed("request:1", MIRROR.kind, 0)],
      },
    ],
  },
  {
    name: "every outcome of a needs_permission request says that no permission was granted",
    steps: [
      ...settledRequest("run-a", "request:1", PERMISSION, {
        response: { action: "decline" },
        phase: "declined",
        withdrawn: "request:1 settled",
        outcome: {
          status: "declined",
          requestId: "request:1",
          reason: "person_declined",
          ...NO_PERMISSION_GO_ON,
        },
      }),
      ...settledRequest("run-b", "request:2", PERMISSION, {
        response: { action: "dismiss" },
        phase: "dismissed",
        withdrawn: "request:2 settled",
        outcome: { status: "dismissed", requestId: "request:2", ...NO_PERMISSION },
      }),
      ...settledRequest("run-c", "request:3", PERMISSION, {
        response: { action: "stop_asking" },
        phase: "declined",
        withdrawn: "request:3 stopped_asking",
        outcome: {
          status: "declined",
          requestId: "request:3",
          reason: "stopped_asking",
          ...NO_PERMISSION_GO_ON,
        },
      }),
      {
        step: "ask",
        run: "run-c",
        input: PERMISSION,
        result: { status: "declined", reason: "stopped_asking", ...NO_PERMISSION_GO_ON },
        lines: [
          { op: OP, phase: "declined", kind: PERMISSION.kind, surface: "chat", requestCount: 1 },
        ],
      },
      {
        step: "ask",
        run: "run-d",
        input: PERMISSION,
        result: { status: "pending", requestId: "request:4" },
        shown: [card("request:4", PERMISSION)],
        lines: [requested("request:4", PERMISSION, 1)],
      },
      {
        step: "end_run",
        run: "run-d",
        lines: [settled("run-ended", "request:4", PERMISSION.kind, 0)],
        withdrawn: ["request:4 run_ended"],
      },
      {
        step: "resume",
        request: "request:4",
        result: {
          resumed: true,
          result: { status: "run_ended", requestId: "request:4", ...NO_PERMISSION },
        },
        lines: [resumed("request:4", PERMISSION.kind, 0)],
      },
      {
        step: "ask",
        run: "run-d",
        input: PERMISSION,
        result: { status: "run_ended", ...NO_PERMISSION },
        lines: [
          { op: OP, phase: "run-ended", kind: PERMISSION.kind, surface: "chat", requestCount: 1 },
        ],
      },
    ],
  },
  {
    name: "the same question in another run or on another surface is asked again",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "Only for run a." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 0, { count: 0, redacted: 0 })],
      },
      {
        step: "ask",
        run: "run-b",
        input: GUIDE,
        result: { status: "pending", requestId: "request:2" },
        shown: [card("request:2", GUIDE)],
        lines: [requested("request:2", GUIDE, 1)],
      },
      {
        step: "ask",
        run: "run-a",
        surface: "workbench",
        input: GUIDE,
        result: { status: "pending", requestId: "request:3" },
        shown: [card("request:3", GUIDE, { surface: "workbench" })],
        lines: [requested("request:3", GUIDE, 1, "workbench")],
      },
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: {
          ...answered("request:1", GUIDE.kind, { text: "Only for run a.", material: [] }),
          repeat: true,
        },
        lines: [
          {
            op: OP,
            phase: "answered",
            kind: GUIDE.kind,
            surface: "chat",
            requestId: "request:1",
            repeat: true,
          },
        ],
      },
    ],
  },
  {
    name: "recover shows the open requests of its own surface, oldest first",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        asker: { clientLabel: "Example client 1.0", modelLabel: "Example model" },
        result: { status: "pending", requestId: "request:1" },
        shown: [
          card("request:1", FACT, {
            asker: { clientLabel: "Example client 1.0", modelLabel: "Example model" },
          }),
        ],
        lines: [requested("request:1", FACT, 1)],
      },
      {
        step: "ask",
        run: "run-b",
        input: GUIDE,
        result: { status: "pending", requestId: "request:2" },
        shown: [card("request:2", GUIDE)],
        lines: [requested("request:2", GUIDE, 1)],
      },
      {
        step: "ask",
        run: "run-c",
        surface: "workbench",
        input: READING,
        result: { status: "pending", requestId: "request:3" },
        shown: [card("request:3", READING, { surface: "workbench" })],
        lines: [requested("request:3", READING, 1, "workbench")],
      },
      {
        step: "ask",
        run: "run-d",
        input: PERMISSION,
        result: { status: "pending", requestId: "request:4" },
        shown: [card("request:4", PERMISSION)],
        lines: [requested("request:4", PERMISSION, 1)],
      },
      {
        step: "respond",
        request: "request:4",
        response: { action: "dismiss" },
        result: { accepted: true },
        withdrawn: ["request:4 settled"],
        lines: [settled("dismissed", "request:4", PERMISSION.kind, 0)],
      },
      { step: "restart" },
      {
        step: "recover",
        result: { presented: 2, failed: 0 },
        shown: [
          card("request:1", FACT, {
            asker: { clientLabel: "Example client 1.0", modelLabel: "Example model" },
          }),
          card("request:2", GUIDE),
        ],
        lines: [recovered(2, 0)],
      },
      {
        step: "recover",
        surface: "workbench",
        result: { presented: 1, failed: 0 },
        shown: [card("request:3", READING, { surface: "workbench" })],
        lines: [recovered(1, 0, "workbench")],
      },
    ],
  },
  {
    name: "after a restart a repeat, an open request and every kind of answer still hold",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "answer", text: "Version 5.2 renamed open() to connect()." },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("answered", "request:1", GUIDE.kind, 0, { count: 0, redacted: 0 })],
      },
      { step: "restart" },
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: {
          ...answered("request:1", GUIDE.kind, {
            text: "Version 5.2 renamed open() to connect().",
            material: [],
          }),
          repeat: true,
        },
        lines: [
          {
            op: OP,
            phase: "answered",
            kind: GUIDE.kind,
            surface: "chat",
            requestId: "request:1",
            repeat: true,
          },
        ],
      },
      {
        step: "ask",
        run: "run-a",
        input: READING,
        result: { status: "pending", requestId: "request:2" },
        shown: [card("request:2", READING)],
        lines: [requested("request:2", READING, 2)],
      },
      { step: "restart" },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: { status: "duplicate", openRequestId: "request:2" },
        lines: [{ op: OP, phase: "duplicate", kind: FACT.kind, surface: "chat", openCount: 1 }],
      },
      {
        step: "respond",
        request: "request:2",
        response: { action: "answer", optionIndex: 1 },
        result: { accepted: true },
        withdrawn: ["request:2 settled"],
        lines: [settled("answered", "request:2", READING.kind, 0, { count: 0, redacted: 0 })],
      },
      { step: "restart" },
      {
        step: "resume",
        request: "request:2",
        result: {
          resumed: true,
          result: answered("request:2", READING.kind, {
            option: { index: 1, label: "The whole year" },
            material: [],
          }),
        },
        lines: [resumed("request:2", READING.kind, 0)],
      },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: { status: "pending", requestId: "request:3" },
        shown: [card("request:3", FACT)],
        lines: [requested("request:3", FACT, 3)],
      },
      { step: "restart" },
      {
        step: "respond",
        request: "request:3",
        response: {
          action: "answer",
          material: [{ title: "Owners", text: "Billing: team Ledger." }],
        },
        result: { accepted: true },
        withdrawn: ["request:3 settled"],
        lines: [settled("answered", "request:3", FACT.kind, 0, { count: 1, redacted: 0 })],
      },
      { step: "restart" },
      {
        step: "resume",
        request: "request:3",
        result: {
          resumed: true,
          result: answered("request:3", FACT.kind, {
            material: [
              {
                materialId: "<materialId>",
                provenance: "human-supplied",
                title: "Owners",
                text: "Billing: team Ledger.",
                suppliedAt: "<suppliedAt>",
                digest: "<digest>",
                bytes: encoder.encode("Billing: team Ledger.").byteLength,
                reduced: false,
              },
            ],
          }),
        },
        lines: [resumed("request:3", FACT.kind, 0)],
      },
    ],
  },
  {
    name: "after a restart a stopped or ended run stays closed",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        shown: [card("request:1", GUIDE)],
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "stop_asking",
        run: "run-a",
        lines: [settled("declined", "request:1", GUIDE.kind, 0)],
        withdrawn: ["request:1 stopped_asking"],
      },
      {
        step: "end_run",
        run: "run-b",
        lines: [{ op: OP, phase: "run-ended", surface: "chat", openCount: 0 }],
      },
      { step: "restart" },
      {
        step: "ask",
        run: "run-a",
        input: FACT,
        result: STOPPED,
        lines: [{ op: OP, phase: "declined", kind: FACT.kind, surface: "chat", requestCount: 1 }],
      },
      {
        step: "ask",
        run: "run-b",
        input: FACT,
        result: { status: "run_ended" },
        lines: [{ op: OP, phase: "run-ended", kind: FACT.kind, surface: "chat", requestCount: 0 }],
      },
      { step: "stop_asking", run: "run-b", lines: [] },
      {
        step: "resume",
        request: "request:1",
        result: { resumed: true, result: declined("request:1", "stopped_asking") },
        lines: [resumed("request:1", GUIDE.kind, 0)],
      },
    ],
  },
];
