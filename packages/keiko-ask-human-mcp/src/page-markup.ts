import type { AskHumanAnswerDraft, AskHumanRequestRecord } from "@oscharko-dev/keiko-ask-human";
import type { AskHumanLanguage } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { copy } from "./page-i18n.js";

type Copy = (typeof copy)[AskHumanLanguage];
type Notice =
  "closed" | "sent" | "refused" | "stopped" | "invalid" | "oversized" | "usedLink" | "failed";
type MessageLevel = "danger" | "warn" | "info" | "ok";

const noticeLevel: Readonly<Record<Notice, MessageLevel>> = {
  closed: "info",
  sent: "ok",
  refused: "info",
  stopped: "info",
  invalid: "warn",
  oversized: "warn",
  usedLink: "info",
  failed: "danger",
};

// Lift glyphs for messages, from design-system/lift-glyphs.js.
const ring = "M14.51 3.78 A8.6 8.6 0 1 1 9.49 3.78";
const messageIcon: Readonly<Record<MessageLevel, string>> = {
  danger: `${ring} M9 9 L15 15 M15 9 L9 15`,
  warn: "M12.85 6.2 L20 18.6 H4 L11.15 6.2 M12 9 V14 M12 16.8 h.01",
  info: `${ring} M12 8.2 h.01 M12 11.3 V16.3`,
  ok: `${ring} M8.1 12.2 l2.6 2.6 L16 9.2`,
};

function icon(path: string, size: number): string {
  const extent = String(size);
  return `<svg width="${extent}" height="${extent}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

function message(text: string, level: MessageLevel, status = true): string {
  return `<p class="c-msg c-msg--${level}"${status ? ' role="status"' : ""}>
    <span class="c-msg-ico">${icon(messageIcon[level], 26)}</span>
    <strong class="c-msg-tt">${text}</strong></p>`;
}

function escapeText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function document(language: AskHumanLanguage, css: string, body: string): string {
  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${copy[language].title}</title>
  <style>${css}</style>
</head>
<body><main><h1>${copy[language].title}</h1>${body}</main></body>
</html>`;
}

function requestDetails(request: AskHumanRequestRecord, text: Copy): string {
  return `<p class="metadata">${text.kinds[request.kind]}</p>
<h2 class="plain" dir="auto">${escapeText(request.question)}</h2>
<dl>
  <dt>${text.why}</dt><dd class="plain" dir="auto">${escapeText(request.why)}</dd>
  ${request.reference === undefined ? "" : `<dt>${text.reference}</dt><dd class="plain" dir="auto">${escapeText(request.reference)}</dd>`}
  ${request.asker?.clientLabel === undefined ? "" : `<dt>${text.asker}</dt><dd class="plain" dir="auto">${escapeText(request.asker.clientLabel)}</dd>`}
</dl>`;
}

interface PageForm {
  readonly language: AskHumanLanguage;
  readonly css: string;
  readonly request: AskHumanRequestRecord;
  readonly formToken: string;
  readonly notice?: "invalid" | "oversized" | "invalidMaterial";
  readonly draft?: AskHumanAnswerDraft;
}

function renderMaterial(
  text: Copy,
  draft: AskHumanAnswerDraft | undefined,
  rejected: boolean,
): string {
  const extra = draft?.material?.[0];
  const showMaterial = extra !== undefined || rejected;
  return `<details${showMaterial ? " open" : ""}>
      <summary>${text.material}</summary>
      <label for="title">${text.materialTitle}</label>
      <input class="c-field" id="title" name="title" dir="auto" value="${escapeText(extra?.title ?? "")}">
      <label for="material">${text.materialText}</label>
      <textarea class="c-field c-field--area" id="material" name="material" aria-describedby="credential-guidance" rows="4" dir="auto">\n${escapeText(extra?.text ?? "")}</textarea>
    </details>`;
}

export function renderPageForm(input: PageForm): string {
  const { language, css, request, formToken, notice, draft } = input;
  const text = copy[language];
  const feedback = notice === undefined ? "" : message(text[notice], "warn");
  return document(
    language,
    css,
    `<article>
  ${message(text.needsYou, "warn", false)}
  ${requestDetails(request, text)}
  <p id="credential-guidance">${text.credentials}</p>
  ${feedback}
  <form method="post" autocomplete="off">
    <input type="hidden" name="proof" value="${escapeText(formToken)}">
    <label for="text">${text.answer}</label>
    <textarea class="c-field c-field--area" id="text" name="text" aria-describedby="credential-guidance" rows="4" dir="auto">\n${escapeText(draft?.text ?? "")}</textarea>
    ${renderMaterial(text, draft, notice === "invalidMaterial")}
    <div class="actions">
      <button class="c-btn c-btn--primary" type="submit" name="action" value="answer">${text.send}</button>
      <button class="c-btn" type="submit" name="action" value="decline">${text.decline}</button>
      <button class="c-btn" type="submit" name="action" value="stop_asking">${text.stop}</button>
    </div>
  </form>
</article>`,
  );
}

export function renderPageNotice(language: AskHumanLanguage, css: string, notice: Notice): string {
  return document(language, css, message(copy[language][notice], noticeLevel[notice]));
}
