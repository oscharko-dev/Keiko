// Ask Human (#4839, #4954, ADR-0188): the wire contract of the one model-initiated request channel.
//
// A model asks the person to retrieve information it cannot access. This leaf module holds the shapes
// and constants every composition shares: the tool name, its input schema and description, the
// closed request kinds, surfaces, results, refusal issues and the person's response. The rules —
// validation, the per-run state machine, limits and the log line — live in the one owner,
// `@oscharko-dev/keiko-ask-human`. Keiko and the standalone MCP server (#4955) will compose that
// owner; `keiko-mcp` builds the MCP provider from these shapes without depending on the owner.

export const ASK_HUMAN_TOOL_NAME = "ask_human";

/** Collects a late answer by request id. */
export const ASK_HUMAN_STATUS_TOOL_NAME = "ask_human_status";
export const ASK_HUMAN_WORKBENCH_SERVER_NAME = "keiko-ask-human";

export const ASK_HUMAN_STATUS_TOOL_DESCRIPTION =
  "Collect the person's answer by the request id returned by ask_human. If it is pending, wait for the person before checking again.";

export const ASK_HUMAN_STATUS_INPUT_SCHEMA = {
  type: "object",
  required: ["requestId"],
  additionalProperties: false,
  properties: { requestId: { type: "string", minLength: 1, maxLength: 128 } },
} as const;

export const ASK_HUMAN_KINDS = ["needs_internet", "needs_source"] as const;
export type AskHumanKind = (typeof ASK_HUMAN_KINDS)[number];

/** Product release switch for Chat, Workbench and Settings. The standalone MCP is independent. */
export const ASK_HUMAN_PRODUCT_ENABLED = false as boolean;

export const ASK_HUMAN_PRODUCT_SURFACES = ["chat", "workbench"] as const;
export type AskHumanProductSurface = (typeof ASK_HUMAN_PRODUCT_SURFACES)[number];

export function isAskHumanProductSurface(value: unknown): value is AskHumanProductSurface {
  return value === "chat" || value === "workbench";
}

/** Window ownership follows the admitted conversation, including history, never a checkout or run. */
export function askHumanScopeId(
  source:
    | { readonly surface: "chat"; readonly chatId: string }
    | { readonly surface: "workbench"; readonly conversationId: string },
): string {
  return source.surface === "chat" ? source.chatId : source.conversationId;
}

/** The signed-in app's card projection. The information supplied by the person stays private. */
export interface AskHumanWindowCard {
  readonly requestId: string;
  readonly runId: string;
  readonly kind: AskHumanKind;
  readonly question: string;
  readonly why: string;
  readonly reference?: string;
  /** A receipt for an interrupted window. Never a continuation capability. */
  readonly restart?: "closed" | "manual" | "saved" | "draft" | "sent";
  readonly information?: string;
  readonly state: "open" | "sent" | "refused" | "dismissed" | "stopped" | "ended";
}

export type AskHumanLanguage = "en" | "de";

const LANGUAGE_TAG = /^(\*|[a-z]{2}(?:-[a-z0-9]{1,8})*)$/iu;
const QUALITY_PARAMETER = /^\s*q=([01](?:\.\d{0,3})?)$/iu;

type LanguageRange = AskHumanLanguage | "*";

interface LanguageWeight {
  readonly quality: number;
  readonly order: number;
}

function languageCandidate(
  entry: string,
  order: number,
): (LanguageWeight & { range: LanguageRange }) | undefined {
  const [tag = "", parameter, ...extra] = entry.trim().split(";");
  if (extra.length > 0) return undefined;
  const primary = LANGUAGE_TAG.exec(tag.trimEnd())?.[1]?.toLowerCase().split("-")[0];
  if (primary !== "de" && primary !== "en" && primary !== "*") return undefined;
  const quality = qualityParameter(parameter);
  return quality === undefined ? undefined : { range: primary, quality, order };
}

function qualityParameter(parameter: string | undefined): number | undefined {
  if (parameter === undefined) return 1;
  const value = QUALITY_PARAMETER.exec(parameter)?.[1];
  if (value === undefined) return undefined;
  const quality = Number(value);
  return quality <= 1 ? quality : undefined;
}

function languageWeights(preference: string): ReadonlyMap<LanguageRange, LanguageWeight> {
  const weights = new Map<LanguageRange, LanguageWeight>();
  for (const [order, entry] of preference.split(",").entries()) {
    const candidate = languageCandidate(entry, order);
    if (candidate === undefined) continue;
    const previous = weights.get(candidate.range);
    if (previous === undefined || candidate.quality > previous.quality)
      weights.set(candidate.range, candidate);
  }
  return weights;
}

/** Chooses a catalog from a bounded Accept-Language value supplied by a browser or MCP client. */
export function askHumanLanguage(preference: unknown): AskHumanLanguage {
  if (typeof preference !== "string" || preference.length > 1024) return "en";
  const weights = languageWeights(preference);
  const fallback = weights.get("*") ?? { quality: 0, order: Infinity };
  const german = weights.get("de") ?? fallback;
  const english = weights.get("en") ?? fallback;
  if (german.quality === 0) return "en";
  if (german.quality === english.quality) return german.order < english.order ? "de" : "en";
  return german.quality > english.quality ? "de" : "en";
}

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
  askerLabelMaxChars: 120,
  materialTitleMaxChars: 200,
  materialMaxItems: 8,
  materialMaxBytes: 2 * MIB,
  answerMaxBytes: 8 * MIB,
  defaultRequestsPerRun: 20,
} as const;

export const ASK_HUMAN_TOOL_DESCRIPTION =
  "Use this tool only to get information you need but cannot access, either on the internet or in a " +
  "document or system you cannot reach. First look with the tools you have, such as workspace files, " +
  "Knowledge Pods, and retrieval. Ask for one specific piece of information per call. Say exactly " +
  "what you need, where the person can probably find it, and why you need it. Never use this tool " +
  "to clarify a task, ask the person to choose, or get consent for an action. Never ask for " +
  "passwords, keys or tokens. Use the information you receive and say that the person supplied it.";

/**
 * The information request fields from ADR-0188. The owner and schema share the minimum and
 * maximum text lengths, the kind vocabulary, and the requirement for non-blank text. Lengths
 * count Unicode code points, as JSON Schema does.
 */
export const ASK_HUMAN_INPUT_SCHEMA = {
  type: "object",
  required: ["kind", "question", "why"],
  additionalProperties: false,
  properties: {
    kind: {
      type: "string",
      enum: ASK_HUMAN_KINDS,
      description:
        "Use needs_internet for information on the internet, or needs_source for an inaccessible document or system.",
    },
    question: {
      type: "string",
      minLength: 1,
      pattern: String.raw`\S`,
      maxLength: ASK_HUMAN_LIMITS.questionMaxChars,
      description: "The one piece of information you need the person to retrieve.",
    },
    why: {
      type: "string",
      minLength: 1,
      pattern: String.raw`\S`,
      maxLength: ASK_HUMAN_LIMITS.whyMaxChars,
      description: "Why the information is needed and what you already checked.",
    },
    reference: {
      type: "string",
      minLength: 1,
      pattern: String.raw`\S`,
      maxLength: ASK_HUMAN_LIMITS.referenceMaxChars,
      description: "Where to look, such as a package and version, a page, a document, or a system.",
    },
  },
} as const;

/** A call that passed structural validation. */
export interface AskHumanRequestInput {
  readonly kind: AskHumanKind;
  readonly question: string;
  readonly why: string;
  readonly reference?: string;
}

// ─── Structural refusal ──────────────────────────────────────────────────────

export const ASK_HUMAN_INPUT_FIELDS = ["input", "kind", "question", "why", "reference"] as const;
export type AskHumanInputField = (typeof ASK_HUMAN_INPUT_FIELDS)[number];

export const ASK_HUMAN_INPUT_PROBLEMS = [
  "missing",
  "wrong-type",
  "empty",
  "too-long",
  "unknown-field",
  "control-character",
  /** Text that is not well-formed Unicode (a lone surrogate), which no UTF-8 store keeps. */
  "malformed-text",
] as const;
export type AskHumanInputProblem = (typeof ASK_HUMAN_INPUT_PROBLEMS)[number];

export interface AskHumanInputIssue {
  readonly field: AskHumanInputField;
  readonly problem: AskHumanInputProblem;
}

export const ASK_HUMAN_REFUSAL_MESSAGE =
  "This ask_human call was refused before reaching the person. The listed fields explain why.";

/**
 * A malformed call: one issue per field. It never became a request and never reached the person.
 */
export interface AskHumanRefused extends AskHumanNoInformation {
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

export const ASK_HUMAN_NO_INFORMATION_INSTRUCTION =
  "Continue without the missing information. Say in your result what information is missing. Do not invent it or ask for it again, even in different words.";

/** An outcome that will supply no information. Pending requests can still be answered. */
interface AskHumanNoInformation {
  readonly instruction: typeof ASK_HUMAN_NO_INFORMATION_INSTRUCTION;
}

export interface AskHumanAnswer {
  /** The person's text after the credential floor. */
  readonly text?: string;
  readonly material: readonly AskHumanMaterial[];
}

export interface AskHumanPending {
  readonly status: "pending";
  readonly requestId: string;
}

export interface AskHumanAnswered {
  readonly status: "answered";
  readonly requestId: string;
  readonly kind: AskHumanKind;
  readonly answer: AskHumanAnswer;
  /** Consent is collected by the normal approval process. */
  readonly authority: "none";
  readonly repeat?: true;
}

export interface AskHumanDeclined extends AskHumanNoInformation {
  readonly status: "declined";
  readonly requestId?: string;
  readonly reason: "person_declined" | "stopped_asking";
  readonly repeat?: true;
}

export interface AskHumanDismissed extends AskHumanNoInformation {
  readonly status: "dismissed";
  readonly requestId: string;
  readonly repeat?: true;
}

export interface AskHumanBudgetExhausted extends AskHumanNoInformation {
  readonly status: "budget_exhausted";
  readonly limit: number;
}

export interface AskHumanDuplicate {
  readonly status: "duplicate";
  readonly openRequestId: string;
}

export interface AskHumanRunEnded extends AskHumanNoInformation {
  readonly status: "run_ended";
  readonly requestId?: string;
}

/** The closed outcomes of a request. */
export type AskHumanResult =
  | AskHumanPending
  | AskHumanAnswered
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
export interface AskHumanUnknownRequest extends AskHumanNoInformation {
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
  "authority_lost",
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
  readonly asker?: AskHumanAsker;
  /** ISO 8601 time the request was stored. */
  readonly createdAt: string;
}
