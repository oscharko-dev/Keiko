import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import { ApiError } from "@/lib/api";
import { savedCardAction, type SourceCard } from "./api";

// Storage and admission report at their own boundaries. The editor still needs the unavailable state.
export class ReportedDraftError extends Error {}

export interface DraftOwner extends SourceCard {
  readonly token?: string | undefined;
}
type Stage = "starting" | "editing" | "submitting" | "sent" | "release";
interface Mark {
  readonly phase: Stage;
  readonly edition: string;
}

// This tab stores one marker. The app's normal draft owns all human text.
function key(source: DraftOwner): string {
  return ["ask-human", source.surface, source.scopeId, source.requestId, source.token ?? ""]
    .map(encodeURIComponent)
    .join(":");
}

const STAGES: readonly Stage[] = ["starting", "editing", "submitting", "sent", "release"];

// A blocked read is distinct from a genuinely empty slot. Never overwrite an unreadable marker.
function read(source: DraftOwner): Mark | undefined | null {
  try {
    const [label, edition] = (sessionStorage.getItem(key(source)) ?? "").split(":");
    const phase = STAGES.find((candidate) => candidate === label);
    return phase !== undefined &&
      edition !== undefined &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(edition)
      ? { phase, edition }
      : undefined;
  } catch {
    reportClientDiagnostic("Ask Human draft read failed.", {
      kind: "other",
      errorKind: "unknown",
      correlationId: newClientCorrelationId(),
    });
    return null;
  }
}

export function ownsDraft(source: DraftOwner): boolean {
  return read(source)?.phase === "editing";
}

function store(source: DraftOwner, mark: Mark): boolean {
  try {
    const serialized = mark.phase + ":" + mark.edition;
    sessionStorage.setItem(key(source), serialized);
    return sessionStorage.getItem(key(source)) === serialized;
  } catch {
    reportClientDiagnostic("Ask Human draft store failed.", {
      kind: "other",
      errorKind: "unknown",
      correlationId: newClientCorrelationId(),
    });
    return false;
  }
}

// A second click must resolve the previous attempt before replacing its marker.
export function reconcilePreparation(source: DraftOwner): Promise<void> | undefined {
  const pending = read(source);
  if (pending === null) throw new ReportedDraftError("Cannot read the draft marker.");
  if (!pending) return;
  if (preparing.has(generation(source, pending.edition)))
    throw new Error("Preparation in progress.");
  if (pending.phase !== "starting" && pending.phase !== "release")
    throw new Error("Editor already bound.");
  return retryReceipt(source)?.then(
    () => undefined,
    (error: unknown) => {
      // A definitive miss means this preparation never acquired the offer or lost ownership.
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      if (read(source)?.edition === pending.edition) sessionStorage.removeItem(key(source));
    },
  );
}

// Browser recovery may see a server-side draft before admission returns to its editor.
// Observe that editor through insertion or the compensating release, even across a remount.
type Preparation = "editing" | "released" | "unavailable" | "unconfirmed";
const preparing = new Map<string, Promise<Preparation>>();

export async function registerDraft(
  source: DraftOwner,
  insert: () => Promise<boolean>,
): Promise<boolean> {
  const existing = read(source);
  if (existing === null) throw new ReportedDraftError("Cannot read the draft marker.");
  if (existing !== undefined) throw new Error("Preparation in progress.");
  const edition = crypto.randomUUID();
  if (!store(source, { edition, phase: "starting" }))
    throw new ReportedDraftError("Cannot identify this editor.");
  const identity = generation(source, edition);
  const preparation = admitDraft(source, edition, insert).finally(() => {
    preparing.delete(identity);
  });
  preparing.set(identity, preparation);
  const outcome = await preparation;
  if (outcome === "unconfirmed") throw new ReportedDraftError("Draft admission is unconfirmed.");
  if (outcome === "unavailable") throw new ReportedDraftError("Cannot bind this editor.");
  return outcome === "editing";
}

async function admitDraft(
  source: DraftOwner,
  edition: string,
  insert: () => Promise<boolean>,
): Promise<Preparation> {
  try {
    await savedCardAction(source, "draft", edition);
  } catch (error) {
    // Only this POST can have created a draft without reporting its admission to the editor.
    reportClientDiagnostic("Ask Human draft admission failed.", {
      kind: "other",
      errorKind: bffRequestErrorKind(error),
      correlationId: (error instanceof ApiError && error.correlationId) || newClientCorrelationId(),
    });
    return "unconfirmed";
  }
  if (!store(source, { edition, phase: "editing" })) {
    await savedCardAction(source, "release", edition);
    if (read(source)?.edition === edition) sessionStorage.removeItem(key(source));
    return "unavailable";
  }
  return (await insert()) ? "editing" : "released";
}

function generation(source: DraftOwner, edition: string): string {
  return `${key(source)}:${edition}`;
}

type ReceiptState = "sent" | "saved";

// A remount or an online event can see the terminal marker before its POST returns.
// Share just this editor's in-flight receipt. After a lost reply the saved marker can retry.
const pendingReceipts = new Map<string, Promise<ReceiptState>>();

function settle(
  source: DraftOwner,
  edition: string,
  step: "release" | "sent",
): Promise<ReceiptState> {
  const identity = `${generation(source, edition)}:${step}`;
  const pending = pendingReceipts.get(identity);
  if (pending) return pending;
  const receipt = acknowledge(source, edition, step).finally(() => {
    pendingReceipts.delete(identity);
  });
  pendingReceipts.set(identity, receipt);
  return receipt;
}

async function acknowledge(
  source: DraftOwner,
  edition: string,
  step: "release" | "sent",
): Promise<ReceiptState> {
  if (read(source)?.edition !== edition) throw new Error("Editor changed.");
  store(source, { edition, phase: step });
  await savedCardAction(source, step, edition);
  if (read(source)?.edition === edition) sessionStorage.removeItem(key(source));
  return step === "sent" ? "sent" : "saved";
}

/** Never retries, reclaims or delivers a message. Reconciles only a saved receipt. */
export function retryReceipt(source: DraftOwner): Promise<ReceiptState | undefined> | undefined {
  const mark = read(source);
  const preparation = mark && preparing.get(generation(source, mark.edition));
  if (mark && preparation)
    return preparation.then((outcome) => {
      if (outcome === "unconfirmed") {
        const current = read(source);
        if (current?.phase !== "starting" || current.edition !== mark.edition) return undefined;
        return settle(source, mark.edition, "release");
      }
      return outcome === "editing" ? undefined : "saved";
    });
  if (mark?.phase === "starting" || mark?.phase === "release")
    return settle(source, mark.edition, "release");
  if (mark?.phase === "sent") return settle(source, mark.edition, "sent");
  return undefined;
}

interface SubmissionReceipt {
  readonly sent: () => Promise<ReceiptState>;
  readonly rejected: () => void;
}

export function beginSubmission(source: DraftOwner): SubmissionReceipt | undefined {
  const mark = read(source);
  if (mark?.phase !== "editing" || !store(source, { ...mark, phase: "submitting" }))
    return undefined;
  return {
    sent: () => settle(source, mark.edition, "sent"),
    rejected: (): void => {
      store(source, mark);
    },
  };
}
export async function releaseDraft(source: DraftOwner): Promise<void> {
  const mark = read(source);
  if (mark?.phase === "editing") await settle(source, mark.edition, "release");
}
