// Ask Human (#4839, #4954, ADR-0188): the wire contract of the one model-initiated request channel.
//
// A model that is stuck asks the person instead of guessing. This leaf module holds only the shapes
// and constants every composition shares: the tool name, its input schema and description, the
// closed request kinds, surfaces, results, refusal issues and the person's response. The rules —
// validation, the per-run state machine, limits and the log line — live in the one owner,
// `@oscharko-dev/keiko-ask-human`. Keiko and the standalone MCP server (#4955) will compose that
// owner; `keiko-mcp` builds the MCP provider from these shapes without depending on the owner.

export const ASK_HUMAN_TOOL_NAME = "ask_human";

/** Reserved for the standalone server (#4955): collects a late answer by request id. */
export const ASK_HUMAN_STATUS_TOOL_NAME = "ask_human_status";

export const ASK_HUMAN_KINDS = [
  "missing_knowledge",
  "needs_internet",
  "needs_permission",
  "unclear_request",
] as const;
export type AskHumanKind = (typeof ASK_HUMAN_KINDS)[number];

/** Where the asking model runs. `standalone` is the MCP server of #4955. */
export const ASK_HUMAN_SURFACES = ["chat", "workbench", "project-pod", "standalone"] as const;
export type AskHumanSurface = (typeof ASK_HUMAN_SURFACES)[number];

const MIB = 1024 * 1024;

/**
 * Lengths count Unicode code points, as JSON Schema `maxLength` does. Byte bounds protect memory
 * only (owner decision "no work-ending limits"); `defaultRequestsPerRun` guards a runaway loop and
 * a composition may raise it.
 */
export const ASK_HUMAN_LIMITS = {
  questionMaxChars: 500,
  whyMaxChars: 1000,
  referenceMaxChars: 300,
  optionsMaxItems: 4,
  optionMaxChars: 80,
  askerLabelMaxChars: 120,
  materialTitleMaxChars: 200,
  materialMaxItems: 8,
  materialMaxBytes: 2 * MIB,
  answerMaxBytes: 8 * MIB,
  defaultRequestsPerRun: 20,
} as const;

export const ASK_HUMAN_TOOL_DESCRIPTION =
  "Ask the person instead of guessing. Call this when (1) you need information that is newer than " +
  "your knowledge or only on the internet, such as current docs, a changelog or an error page for a " +
  "specific package version; (2) an action needs a permission you do not have; (3) the request can " +
  "be read in more than one way and the readings lead to different results. First use the tools you " +
  "have (files, Knowledge Pods, retrieval). Ask one specific thing per call and say exactly what you " +
  "need and why. Never ask for passwords, keys or tokens. When the answer arrives, use it and cite it.";

/**
 * The tool's input schema: the fields, kinds and maximum lengths of #4839 section 1, plus
 * `type: "string"` on `kind`, the minimum lengths and a non-space `pattern` the owner enforces, so a
 * call that matches the schema is never refused as empty. Lengths count code points, as JSON Schema
 * does.
 */
export const ASK_HUMAN_INPUT_SCHEMA = {
  type: "object",
  required: ["kind", "question", "why"],
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ASK_HUMAN_KINDS },
    question: {
      type: "string",
      minLength: 1,
      pattern: String.raw`\S`,
      maxLength: ASK_HUMAN_LIMITS.questionMaxChars,
      description: "One specific thing you need from the person.",
    },
    why: {
      type: "string",
      minLength: 1,
      pattern: String.raw`\S`,
      maxLength: ASK_HUMAN_LIMITS.whyMaxChars,
      description: "What you tried and why you cannot continue without it.",
    },
    reference: {
      type: "string",
      minLength: 1,
      pattern: String.raw`\S`,
      maxLength: ASK_HUMAN_LIMITS.referenceMaxChars,
      description: "Optional: package and version, URL, file or error the person should look up.",
    },
    options: {
      type: "array",
      minItems: 1,
      maxItems: ASK_HUMAN_LIMITS.optionsMaxItems,
      items: {
        type: "string",
        minLength: 1,
        pattern: String.raw`\S`,
        maxLength: ASK_HUMAN_LIMITS.optionMaxChars,
      },
      description:
        "Optional: up to 4 short answers the person can pick. Not for needs_permission: a permission is never granted by picking an answer.",
    },
  },
} as const;

/** A call that passed structural validation. */
export interface AskHumanRequestInput {
  readonly kind: AskHumanKind;
  readonly question: string;
  readonly why: string;
  readonly reference?: string;
  readonly options?: readonly string[];
}

// ─── Structural refusal ──────────────────────────────────────────────────────

export const ASK_HUMAN_INPUT_FIELDS = [
  "input",
  "kind",
  "question",
  "why",
  "reference",
  "options",
] as const;
export type AskHumanInputField = (typeof ASK_HUMAN_INPUT_FIELDS)[number];

export const ASK_HUMAN_INPUT_PROBLEMS = [
  "missing",
  "wrong-type",
  "empty",
  "too-long",
  "too-many",
  "unknown-field",
  "control-character",
  /** Text that is not well-formed Unicode (a lone surrogate), which no UTF-8 store keeps. */
  "malformed-text",
  /** A field the call's kind does not allow: `options` on `needs_permission`. */
  "not-for-kind",
] as const;
export type AskHumanInputProblem = (typeof ASK_HUMAN_INPUT_PROBLEMS)[number];

export interface AskHumanInputIssue {
  readonly field: AskHumanInputField;
  readonly problem: AskHumanInputProblem;
}

export const ASK_HUMAN_REFUSAL_MESSAGE =
  "This ask_human call was refused, so nothing was shown to the person. Fix the listed issues and call again.";

/**
 * A malformed call: one issue per field. It never became a request and never reached the person.
 */
export interface AskHumanRefused {
  readonly status: "refused";
  readonly issues: readonly AskHumanInputIssue[];
  readonly message: typeof ASK_HUMAN_REFUSAL_MESSAGE;
}

// ─── Supplied material ───────────────────────────────────────────────────────

/** Text a person supplies with an answer. Untrusted content: it reaches the model as data. */
export interface AskHumanMaterialInput {
  readonly title?: string;
  readonly text: string;
}

/** Supplied material after the credential floor, with its provenance. */
export interface AskHumanMaterial {
  readonly materialId: string;
  readonly provenance: "human-supplied";
  readonly title?: string;
  /** The text after the credential floor; never the unreduced text. */
  readonly text: string;
  /** ISO 8601 time the person supplied it. */
  readonly suppliedAt: string;
  /** Lower-case SHA-256 hex of `text`. */
  readonly digest: string;
  /** UTF-8 byte size of `text`. */
  readonly bytes: number;
  /** Whether the credential floor changed the text, the title or both. */
  readonly reduced: boolean;
}

// ─── Results ─────────────────────────────────────────────────────────────────

export const ASK_HUMAN_ASSUMPTIONS_INSTRUCTION =
  "Continue without asking again, and state the assumptions you make in your answer.";

export const ASK_HUMAN_PERMISSION_INSTRUCTION =
  "No permission was granted. An action that needs a permission still goes through the existing approval path.";

/** For a `needs_permission` request that ends without an answer: no permission, and go on. */
export const ASK_HUMAN_PERMISSION_ASSUMPTIONS_INSTRUCTION =
  `${ASK_HUMAN_PERMISSION_INSTRUCTION} ${ASK_HUMAN_ASSUMPTIONS_INSTRUCTION}` as const;

/**
 * Every outcome of a `needs_permission` request says that no permission was granted, whether the
 * person answered, declined, dismissed it, stopped asking, or the limit or the run's end came first.
 */
export interface AskHumanPermissionNotice<Instruction extends string> {
  readonly permission: "not_granted";
  readonly instruction: Instruction;
}

export interface AskHumanAnswer {
  /** The person's text after the credential floor. */
  readonly text?: string;
  /** The option the person picked, with its label as the model offered it. */
  readonly option?: { readonly index: number; readonly label: string };
  readonly material: readonly AskHumanMaterial[];
}

export interface AskHumanPending {
  readonly status: "pending";
  readonly requestId: string;
}

/**
 * The answer to a `needs_permission` request: text and material only. Such a request never offers
 * options, so no picked answer exists that could be read as consent.
 */
export type AskHumanPermissionAnswer = Omit<AskHumanAnswer, "option">;

interface AskHumanAnsweredBase {
  readonly status: "answered";
  readonly requestId: string;
  /** An answer never grants authority, whatever its text or option says. */
  readonly authority: "none";
  readonly repeat?: true;
}

export interface AskHumanAnswered extends AskHumanAnsweredBase {
  readonly kind: Exclude<AskHumanKind, "needs_permission">;
  readonly answer: AskHumanAnswer;
}

/** The answer to a `needs_permission` request: information, never consent. */
export interface AskHumanPermissionAnswered
  extends AskHumanAnsweredBase, AskHumanPermissionNotice<typeof ASK_HUMAN_PERMISSION_INSTRUCTION> {
  readonly kind: "needs_permission";
  readonly answer: AskHumanPermissionAnswer;
}

/** The instruction of an outcome without an answer: assumptions, plus the notice for permission. */
export type AskHumanAssumptionsNotice =
  | { readonly permission?: never; readonly instruction: typeof ASK_HUMAN_ASSUMPTIONS_INSTRUCTION }
  | AskHumanPermissionNotice<typeof ASK_HUMAN_PERMISSION_ASSUMPTIONS_INSTRUCTION>;

/** No instruction of its own; only a `needs_permission` request carries the notice. */
export type AskHumanOptionalPermissionNotice =
  | { readonly permission?: never; readonly instruction?: never }
  | AskHumanPermissionNotice<typeof ASK_HUMAN_PERMISSION_INSTRUCTION>;

export type AskHumanDeclined = {
  readonly status: "declined";
  readonly requestId?: string;
  readonly reason: "person_declined" | "stopped_asking";
  readonly repeat?: true;
} & AskHumanAssumptionsNotice;

export type AskHumanDismissed = {
  readonly status: "dismissed";
  readonly requestId: string;
  readonly repeat?: true;
} & AskHumanOptionalPermissionNotice;

export type AskHumanBudgetExhausted = {
  readonly status: "budget_exhausted";
  readonly limit: number;
} & AskHumanAssumptionsNotice;

export interface AskHumanDuplicate {
  readonly status: "duplicate";
  readonly openRequestId: string;
}

export type AskHumanRunEnded = {
  readonly status: "run_ended";
  readonly requestId?: string;
} & AskHumanOptionalPermissionNotice;

/** The closed outcomes of a request. */
export type AskHumanResult =
  | AskHumanPending
  | AskHumanAnswered
  | AskHumanPermissionAnswered
  | AskHumanDeclined
  | AskHumanDismissed
  | AskHumanBudgetExhausted
  | AskHumanDuplicate
  | AskHumanRunEnded;

export const ASK_HUMAN_RESULT_STATUSES = [
  "pending",
  "answered",
  "declined",
  "dismissed",
  "budget_exhausted",
  "duplicate",
  "run_ended",
] as const satisfies readonly AskHumanResult["status"][];

/** What one `ask_human` call returns: a closed outcome, or a structural refusal. */
export type AskHumanCallResult = AskHumanResult | AskHumanRefused;

/** `resume` found no request of this surface under the id. */
export interface AskHumanUnknownRequest {
  readonly status: "unknown_request";
  readonly requestId: string;
}

/**
 * What collecting a request by id returns. At most one caller gets `resumed: true` for a settled
 * request, none once a repeated question has handed the result over; every other caller gets the
 * same result with `resumed: false`, so a run continues once.
 */
export interface AskHumanResumption {
  readonly resumed: boolean;
  readonly result: AskHumanResult | AskHumanUnknownRequest;
}

// ─── The person's response ───────────────────────────────────────────────────

export type AskHumanResponse =
  | {
      readonly action: "answer";
      readonly text?: string;
      readonly optionIndex?: number;
      readonly material?: readonly AskHumanMaterialInput[];
      /** Also hand the material to the composition's `MaterialSink` (a Knowledge Pod in Keiko). */
      readonly saveMaterial?: boolean;
    }
  | { readonly action: "decline" }
  | { readonly action: "dismiss" }
  | { readonly action: "stop_asking" };

export const ASK_HUMAN_RESPONSE_REFUSALS = [
  "unknown_request",
  "already_settled",
  "invalid_response",
  "material_rejected",
] as const;
export type AskHumanResponseRefusal = (typeof ASK_HUMAN_RESPONSE_REFUSALS)[number];

export type AskHumanRespondOutcome =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: AskHumanResponseRefusal };

// ─── What a human channel shows ──────────────────────────────────────────────

/**
 * Labels for the card, chosen by the client or model: untrusted display text, shown only as plain
 * text, never logged and never used for a decision.
 */
export interface AskHumanAsker {
  readonly clientLabel?: string;
  readonly modelLabel?: string;
}

/** A request as a human channel shows it. `reference` is plain text, never fetched or opened. */
export interface AskHumanPresentedRequest {
  readonly requestId: string;
  readonly surface: AskHumanSurface;
  readonly kind: AskHumanKind;
  readonly question: string;
  readonly why: string;
  readonly reference?: string;
  readonly options?: readonly string[];
  readonly asker?: AskHumanAsker;
  /** ISO 8601 time the request was stored. */
  readonly createdAt: string;
}
