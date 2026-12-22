// The cases of the shared scenario table. Results use `request:N` for the N-th request and
// `<digest>`, `<suppliedAt>`, `<materialId>` for values that differ between stores. Expected log
// lines are projected to the fields every composition must write identically.

import {
  ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
  ASK_HUMAN_LIMITS,
  ASK_HUMAN_PERMISSION_INSTRUCTION,
  ASK_HUMAN_REFUSAL_MESSAGE,
  type AskHumanKind,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { redactContent } from "@oscharko-dev/keiko-security";
import type {
  AskHumanScenario,
  AskHumanScenarioStep,
  ExpectedLine,
  ScenarioRequestRef,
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
): ExpectedLine {
  return {
    op: OP,
    phase: "requested",
    kind: input.kind,
    surface: "chat",
    requestId: ref,
    openCount: 1,
    requestCount,
    optionCount: input.options?.length ?? 0,
    questionChars: codePointCount(input.question),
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

function recovered(openCount: number, unshownCount: number): ExpectedLine {
  return { op: OP, phase: "recovered", surface: "chat", openCount, unshownCount };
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

const STOPPED = {
  status: "declined",
  reason: "stopped_asking",
  instruction: ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
} as const;

const REDUCED_TEXT = redactContent(CREDENTIAL_TEXT, "preserve");

export const ASK_HUMAN_SCENARIOS: readonly AskHumanScenario[] = [
  {
    name: "an answered request resumes exactly once",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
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
        lines: [responseRefused("request:1", GUIDE.kind, "already_settled")],
      },
    ],
  },
  {
    name: "declined and dismissed requests return their closed results",
    steps: [
      {
        step: "ask",
        run: "run-a",
        input: GUIDE,
        result: { status: "pending", requestId: "request:1" },
        lines: [requested("request:1", GUIDE, 1)],
      },
      {
        step: "respond",
        request: "request:1",
        response: { action: "decline" },
        result: { accepted: true },
        withdrawn: ["request:1 settled"],
        lines: [settled("declined", "request:1", GUIDE.kind, 0)],
      },
      {
        step: "resume",
        request: "request:1",
        result: { resumed: true, result: declined("request:1", "person_declined") },
        lines: [resumed("request:1", GUIDE.kind, 0)],
      },
      {
        step: "ask",
        run: "run-b",
        input: FACT,
        result: { status: "pending", requestId: "request:2" },
        lines: [requested("request:2", FACT, 1)],
      },
      {
        step: "respond",
        request: "request:2",
        response: { action: "dismiss" },
        result: { accepted: true },
        withdrawn: ["request:2 settled"],
        lines: [settled("dismissed", "request:2", FACT.kind, 0)],
      },
      {
        step: "resume",
        request: "request:2",
        result: { resumed: true, result: { status: "dismissed", requestId: "request:2" } },
        lines: [resumed("request:2", FACT.kind, 0)],
      },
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
      {
        step: "ask",
        run: "run-a",
        input: { ...GUIDE, reference: "bar 2.0" },
        result: { status: "pending", requestId: "request:2" },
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
        run: "run-b",
        input: READING,
        result: { status: "pending", requestId: requestRef(LIMIT + 1) },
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
        lines: [requested("request:1", GUIDE, 1)],
      },
      { step: "restart" },
      { step: "recover", result: { presented: 1, failed: 0 }, lines: [recovered(1, 0)] },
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
        lines: [{ op: OP, phase: "duplicate", kind: FACT.kind, surface: "chat", openCount: 1 }],
      },
      { step: "recover", result: { presented: 1, failed: 0 }, lines: [recovered(1, 0)] },
    ],
  },
  {
    name: "stopping or ending a run without an open request still leaves its line",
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
];
