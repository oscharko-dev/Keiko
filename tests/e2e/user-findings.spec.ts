// All-round release lab (#4857): customer-reported defects as permanent regression cases. Each test
// is named `uf-<issue>` after the public issue it guards and states the customer's expectation, not
// the fix's mechanics. A case runs against the installed artifact in Tier 1 and must be red on the
// last release that still had the defect (the lab's negative control) and green after the fix.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const CHAT_MODEL_ID = E2E_CHAT_MODEL_ID;
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const tempProjects: string[] = [];

interface CreatedChat {
  readonly id: string;
  readonly title: string;
}

test.beforeEach(async ({ request }): Promise<void> => {
  await activateChatModel(request);
});

test.afterEach(() => {
  for (const root of tempProjects.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A one-page PDF whose text layer carries `text` in a standard font. The page stream is
 * Flate-compressed, as in real PDFs, so the text is readable only through a PDF reader and never
 * from the file's raw bytes.
 */
function textPdf(text: string): Buffer {
  const stream = deflateSync(Buffer.from(`BT /F1 14 Tf 12 40 Td (${text}) Tj ET`, "latin1"));
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${String(stream.length)} /Filter /FlateDecode >>\nstream\n${stream.toString("latin1")}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  const rows = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `);
  body +=
    `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${rows.join("\n")}\n` +
    `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\n` +
    `startxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

async function chatInProject(
  request: APIRequestContext,
  projectPath: string,
  title: string,
): Promise<CreatedChat> {
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: projectPath, name: "Keiko user findings E2E" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title, selectedModel: CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  return ((await created.json()) as { readonly chat: CreatedChat }).chat;
}

async function openChatWindow(page: Page, chat: CreatedChat): Promise<void> {
  await page.addInitScript(
    ({ argument: { chatId, title }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "e2e-user-finding-chat",
            type: "chat",
            x: 64,
            y: 40,
            w: 900,
            h: Math.min(760, Math.max(400, window.innerHeight - 230)),
            z: 10,
            cfg: { chatId, title },
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { chatId: chat.id, title: chat.title }),
  );
  await page.goto("/");
}

test("uf-4757 a connected folder that holds only a PDF answers from the PDF's text @smoke", async ({
  page,
  request,
}) => {
  const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-uf-4757-")));
  tempProjects.push(projectPath);
  mkdirSync(join(projectPath, "handbook"));
  writeFileSync(join(projectPath, "handbook", "manual.pdf"), textPdf("KEIKO_E2E_PDF_WITNESS"));
  const chat = await chatInProject(request, projectPath, "Handbook PDF");
  const bound = await request.patch(`/api/chats?id=${encodeURIComponent(chat.id)}`, {
    headers: MUTATION_HEADERS,
    data: {
      connectedScopes: [{ kind: "directory", relativePaths: ["handbook"], connectedAtMs: 1 }],
    },
  });
  expect(bound.ok()).toBe(true);
  await openChatWindow(page, chat);
  const window = page.getByRole("region", { name: "Chat — Handbook PDF" });
  await window.getByRole("textbox", { name: "Chat message" }).fill("Summarize the PDF file.");
  const response = page.waitForResponse(
    (reply) =>
      reply.url().endsWith("/api/chats/messages/grounded") && reply.request().method() === "POST",
  );
  await window.getByRole("button", { name: "Send message" }).click();
  expect((await response).status()).toBe(200);
  await expect(
    window.getByText("The handbook PDF was read: it carries the PDF witness."),
  ).toBeVisible();
});
