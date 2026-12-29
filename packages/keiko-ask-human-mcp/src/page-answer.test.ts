import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { pageResponse, readAnswerForm } from "./page-answer.js";
import { renderPageForm } from "./page-markup.js";
import { model, question } from "./_support.js";

function form(body: string): IncomingMessage {
  const request = new IncomingMessage(new Socket());
  request.headers["content-type"] = "application/x-www-form-urlencoded";
  request.push(Buffer.from(body));
  request.push(null);
  return request;
}

it("refuses malformed percent-encoded form fields instead of substituting characters", async () => {
  const refusal = vi.fn();
  await expect(readAnswerForm(form("action=answer&text=%C3%28"), refusal)).resolves.toEqual({
    ok: false,
    reason: "invalid-form",
  });
  const result = await readAnswerForm(
    form("action=answer&text=Gr%C3%BC%C3%9Fe+%2B+notiert"),
    refusal,
  );
  if (!result.ok) throw new Error("Expected a valid form.");
  expect(pageResponse(result.value)).toEqual({ action: "answer", text: "Grüße + notiert" });
  expect(refusal).toHaveBeenCalledExactlyOnceWith("invalid-form");
});

it("leaves title character counting to the owner rather than the browser's UTF-16 limit", () => {
  const html = renderPageForm({
    language: "en",
    css: "",
    formToken: "fixture-proof",
    request: {
      ...model,
      ...question,
      requestId: "fixture-id",
      revision: 1,
      createdAt: 0,
      repeatDigest: "fixture-digest",
      presentation: "shown",
      resumeClaimed: false,
    },
  });
  expect(html).toContain('id="title"');
  expect(html).not.toMatch(/<input[^>]*id="title"[^>]*maxlength/u);
});
