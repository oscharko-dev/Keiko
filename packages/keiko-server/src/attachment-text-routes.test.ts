import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_TEXT_MAX_BYTES,
  MAX_ATTACHMENT_BYTES,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { buildRedactor } from "./index.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import {
  APP_SESSION_COOKIE_NAME,
  APP_SESSION_DESKTOP_COOKIE_PATH,
} from "./coding-app-session/sessionCookie.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { handleAttachmentText } from "./attachment-text-routes.js";
import type { UiHandlerDeps } from "./deps.js";
import { API_ROUTES, type RouteContext } from "./routes.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { zipTextEntries } from "../../../tests/support/zip-fixture.js";

// Owner decision 2026-11-29: Chat and the Coding Workbench accept every format; a file the
// browser cannot read itself is read here, and its text, never the file, reaches the model.

const CORRELATION_ID = "attachment-text-test";
const SECRET = "sk-ant-api03-" + "Q".repeat(40);

function docxOf(text: string): Uint8Array {
  const namespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"; // NOSONAR typescript:S5332 an identifier, never fetched
  const content = `<w:document xmlns:w="${namespace}"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`;
  return zipTextEntries([{ name: "word/document.xml", content }]);
}

function request(rawBody: string, cookie?: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  if (cookie !== undefined) req.headers.cookie = cookie;
  req.push(rawBody);
  req.push(null);
  return req;
}

function context(req: IncomingMessage): RouteContext {
  return {
    req,
    res: new ServerResponse(req),
    params: {},
    url: new URL("http://localhost/api/desktop/chat/attachments/text"),
    correlationId: CORRELATION_ID,
  };
}

function fixture(redactor?: UiHandlerDeps["redactor"]): {
  readonly deps: UiHandlerDeps;
  readonly cookie: string;
  readonly sink: ReturnType<typeof createBufferedServerLogSink>;
} {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("pairing fixture failed");
  const sink = createBufferedServerLogSink();
  return {
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    sink,
    deps: {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: redactor ?? buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: createInMemoryUiStore(),
      codingAppSessionChannel: channel,
      activityLog: sink,
    },
  };
}

function body(name: string, mimeType: string, bytes: Uint8Array | string): string {
  return JSON.stringify({ name, mimeType, contentBase64: Buffer.from(bytes).toString("base64") });
}

async function read(
  name: string,
  mimeType: string,
  bytes: Uint8Array | string,
): Promise<{
  readonly status: number;
  readonly body: unknown;
  readonly fx: ReturnType<typeof fixture>;
}> {
  const fx = fixture();
  const result = await handleAttachmentText(
    context(request(body(name, mimeType, bytes), fx.cookie)),
    fx.deps,
  );
  return { status: result.status, body: result.body, fx };
}

function lines(fx: ReturnType<typeof fixture>): readonly Record<string, unknown>[] {
  return fx.sink.events
    .filter((event) => event.op === "desktop.attachment.text")
    .map((event) => {
      expectActivityLogProof(
        "desktop.attachment.text.emitted-line",
        formatActivityLogProofLine(event),
      );
      expect(event.correlationId).toBe(CORRELATION_ID);
      return event.extra ?? {};
    });
}

describe("POST /api/desktop/chat/attachments/text", () => {
  it("is registered as a route", () => {
    expect(
      API_ROUTES.some(
        (route) =>
          route.method === "POST" &&
          route.pattern === "/api/desktop/chat/attachments/text" &&
          route.handler === handleAttachmentText,
      ),
    ).toBe(true);
  });

  // Lab walk 2026-11-29: under /api/desktop/attachments the browser never sent the session cookie,
  // whose path is the desktop chat's, so every paired read answered 404.
  it("lies under the path the browser sends the desktop session cookie to", () => {
    expect(
      API_ROUTES.find((route) => route.handler === handleAttachmentText)?.pattern.startsWith(
        `${APP_SESSION_DESKTOP_COOKIE_PATH}/`,
      ),
    ).toBe(true);
  });

  it("answers an unpaired request with 404 before reading the body", async () => {
    const fx = fixture();
    const result = await handleAttachmentText(
      context(request(body("a.txt", "text/plain", "x"))),
      fx.deps,
    );
    expect(result.status).toBe(404);
    expect(lines(fx)).toEqual([]);
  });

  it("reads an HTML page's text with the Local Knowledge parser", async () => {
    const page =
      "<html><body><h1>Policy</h1><p>Encrypt backups.</p><script>x()</script></body></html>";
    const { status, body: answer, fx } = await read("policy.html", "text/html", page);
    expect(status).toBe(200);
    expect(answer).toMatchObject({ outcome: "extracted", format: "html", truncated: false });
    const text = (answer as { text: string }).text;
    expect(text).toContain("Policy");
    expect(text).toContain("Encrypt backups.");
    expect(text).not.toContain("<h1>");
    expect(lines(fx)).toEqual([
      expect.objectContaining({
        outcome: "extracted",
        format: "html",
        inputBytes: Buffer.byteLength(page),
        truncated: false,
      }),
    ]);
  });

  // A file no parser reads is text when it is valid UTF-8 without NUL bytes (`.ts`, `.log`).
  it("takes a file of no known format as text when it is text", async () => {
    const { body: answer, fx } = await read("main.ts", "application/octet-stream", "const a = 1;");
    expect(answer).toEqual({
      outcome: "extracted",
      format: "text",
      text: "const a = 1;",
      truncated: false,
    });
    expect(lines(fx)[0]).toMatchObject({
      outcome: "extracted",
      format: "text",
      extractedBytes: 12,
    });
  });

  it("cuts a long text to the attachment text bound and says so", async () => {
    const long = "é".repeat(ATTACHMENT_TEXT_MAX_BYTES);
    const { body: answer } = await read("long.log", "application/octet-stream", long);
    const text = (answer as { text: string }).text;
    expect(answer).toMatchObject({ outcome: "extracted", truncated: true });
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(ATTACHMENT_TEXT_MAX_BYTES);
    expect(text.endsWith("é")).toBe(true);
  });

  it.each([
    ["binary bytes", new Uint8Array([0x00, 0xff, 0x10, 0x00]), "unsupported-format"],
    ["invalid UTF-8", new Uint8Array([0xc3, 0x28, 0x41]), "unsupported-format"],
    ["only white space", "  \n\t ", "empty"],
  ])("refuses %s with a closed outcome", async (_label, bytes, outcome) => {
    const { status, body: answer, fx } = await read("blob.bin", "application/octet-stream", bytes);
    expect(status).toBe(200);
    expect(answer).toEqual({ outcome });
    expect(lines(fx)).toEqual([expect.objectContaining({ outcome })]);
  });

  it("names a malformed document as malformed, not as text", async () => {
    const { body: answer } = await read(
      "broken.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "this is not a zip container",
    );
    expect(answer).toEqual({ outcome: "malformed" });
  });

  // FU-1223-01.3: repeated content deflates beyond 100:1; only its unpacked size decides.
  it.each([
    ["within the size ceiling", 400_000, { outcome: "extracted", format: "docx" }],
    ["above the size ceiling", 17 * 1024 * 1024, { outcome: "oversized" }],
  ])("answers and logs a highly compressed document %s", async (_label, characters, expected) => {
    const { body: answer, fx } = await read(
      "repeated.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      docxOf("A".repeat(characters)),
    );
    expect(answer).toMatchObject(expected);
    expect(lines(fx)).toEqual([expect.objectContaining(expected)]);
  });

  it("refuses a file above the attachment bound without parsing it", async () => {
    const fx = fixture();
    const result = await handleAttachmentText(
      context(
        request(
          body("big.bin", "application/octet-stream", new Uint8Array(MAX_ATTACHMENT_BYTES + 1)),
          fx.cookie,
        ),
      ),
      fx.deps,
    );
    expect(result).toEqual({ status: 200, body: { outcome: "oversized" } });
    expect(lines(fx)).toEqual([
      expect.objectContaining({ outcome: "oversized", inputBytes: MAX_ATTACHMENT_BYTES + 1 }),
    ]);
  });

  // Audit 2026-11-29: a body above any attachment's encoding was answered as a malformed request.
  it("names a body too large for any attachment as oversized, not as an invalid request", async () => {
    const fx = fixture();
    const huge = "x".repeat(Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 8_192);
    const result = await handleAttachmentText(
      context(
        request(JSON.stringify({ name: "a.bin", mimeType: "", contentBase64: huge }), fx.cookie),
      ),
      fx.deps,
    );
    expect(result).toEqual({ status: 200, body: { outcome: "oversized" } });
    const [line] = lines(fx);
    expect(line).toMatchObject({ outcome: "oversized" });
    expect(line).not.toHaveProperty("inputBytes");
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["a missing content", JSON.stringify({ name: "a.txt", mimeType: "text/plain" })],
    ["an overlong name", body("a".repeat(256), "text/plain", "x")],
    ["an overlong type", body("a.txt", "a".repeat(256), "x")],
    ["an empty file", body("a.txt", "text/plain", "")],
  ])("answers %s with 400 and a correlated invalid-request line", async (_label, raw) => {
    const fx = fixture();
    const result = await handleAttachmentText(context(request(raw, fx.cookie)), fx.deps);
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain(CORRELATION_ID);
    expect(lines(fx)).toEqual([expect.objectContaining({ outcome: "invalid-request" })]);
  });

  // Review 2026-11-29: the text was cut to its bound before it was redacted, and a configured secret
  // matches only whole, so a secret across the cut came back as an unredacted prefix.
  it("redacts a configured secret the attachment text bound cuts through", async () => {
    const configured = "configured-" + "S".repeat(40);
    const fx = fixture((value) =>
      typeof value === "string" ? value.replaceAll(configured, "[REDACTED]") : value,
    );
    const text = "a".repeat(ATTACHMENT_TEXT_MAX_BYTES - 20) + configured + " tail";
    const result = await handleAttachmentText(
      context(request(body("notes.log", "application/octet-stream", text), fx.cookie)),
      fx.deps,
    );
    const answer = result.body as { text: string; truncated: boolean };
    expect(answer.text).toContain("[REDACTED]");
    expect(answer.text).not.toContain("configured-");
    expect(answer.truncated).toBe(false);
    expect(Buffer.byteLength(answer.text, "utf8")).toBeLessThanOrEqual(ATTACHMENT_TEXT_MAX_BYTES);
  });

  it("stops reading once the browser left and records the cancelled read", async () => {
    const fx = fixture();
    const ctx = context(
      request(
        body(
          "broken.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "x",
        ),
        fx.cookie,
      ),
    );
    const pending = handleAttachmentText(ctx, fx.deps);
    ctx.res.emit("close");
    const result = await pending;
    expect(result.status).toBe(499);
    expect(lines(fx)).toEqual([expect.objectContaining({ outcome: "cancelled", inputBytes: 1 })]);
    expect(fx.sink.events.find((event) => event.op === "desktop.attachment.text")?.level).toBe(
      "info",
    );
  });

  // The text keeps the deployment's content projection: the credential floor by default.
  it("never returns or logs a credential the file holds, nor the file's text", async () => {
    const { body: answer, fx } = await read(
      "notes.txt",
      "application/octet-stream",
      `token ${SECRET} end`,
    );
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect((answer as { text: string }).text).toContain("end");
    const logged = JSON.stringify(fx.sink.events);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("notes.txt");
    expect(logged).not.toContain("token");
  });
});
