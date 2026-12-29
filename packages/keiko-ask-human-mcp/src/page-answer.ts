import type { IncomingMessage } from "node:http";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanResponse,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";

// URL form encoding may use three ASCII bytes per UTF-8 byte. The form carries the owner's answer,
// one material piece and its title, plus a bounded fixed set of fields.
const FORM_BYTES =
  3 * (2 * ASK_HUMAN_LIMITS.materialMaxBytes + 4 * ASK_HUMAN_LIMITS.materialTitleMaxChars + 1024);
const FIELDS = new Set(["proof", "text", "title", "material", "action"]);

type FormRefusalReason = "body-too-large" | "invalid-form";
interface FormRefusal {
  readonly ok: false;
  readonly reason: FormRefusalReason;
}
type RefusalReporter = (reason: FormRefusalReason) => void;

export type FormBody = { readonly ok: true; readonly value: URLSearchParams } | FormRefusal;

function recordFormRefusal(report: RefusalReporter, reason: FormRefusalReason): FormRefusal {
  report(reason);
  return { ok: false, reason };
}

export async function readAnswerForm(
  request: IncomingMessage,
  reportRefusal: RefusalReporter,
): Promise<FormBody> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded")
    return recordFormRefusal(reportRefusal, "invalid-form");
  if (Number(request.headers["content-length"]) > FORM_BYTES)
    return recordFormRefusal(reportRefusal, "body-too-large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > FORM_BYTES) return recordFormRefusal(reportRefusal, "body-too-large");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  try {
    const encoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // URLSearchParams is lenient with malformed percent escapes and UTF-8. Reject them before it
    // interprets the field separators, so the owner receives what the browser actually sent.
    decodeURIComponent(encoded);
    return { ok: true, value: new URLSearchParams(encoded) };
  } catch {
    return recordFormRefusal(reportRefusal, "invalid-form");
  }
}

function uniqueFields(form: URLSearchParams): boolean {
  const fields = new Set<string>();
  for (const [name] of form) {
    if (!FIELDS.has(name) || fields.has(name)) return false;
    fields.add(name);
  }
  return true;
}

function materialFields(
  form: URLSearchParams,
): readonly { readonly text: string; readonly title?: string }[] {
  const text = form.get("material");
  if (text === null || text === "") return [];
  const title = form.get("title");
  return [title === null || title === "" ? { text } : { text, title }];
}

function answerFields(form: URLSearchParams): AskHumanResponse {
  const answer: {
    action: "answer";
    text?: string;
    material?: ReturnType<typeof materialFields>;
  } = { action: "answer" };
  const text = form.get("text");
  if (text !== null && text !== "") answer.text = text;
  const material = materialFields(form);
  if (material.length > 0) answer.material = material;
  return answer;
}

export function pageResponse(form: URLSearchParams): AskHumanResponse | undefined {
  if (!uniqueFields(form)) return undefined;
  const action = form.get("action");
  if (action === "decline" || action === "stop_asking") return { action };
  return action === "answer" ? answerFields(form) : undefined;
}
