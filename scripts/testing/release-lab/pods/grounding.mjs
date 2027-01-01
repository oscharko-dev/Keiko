import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { unavailablePicker } from "./catalogue.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { activeSession, openChat } from "../chat/session.mjs";
import { originals } from "../chat/documents.mjs";
import { createLocalPod, capsules, detail } from "./create.mjs";
import { logRows } from "../chat/draft-evidence.mjs";

const headers = { "X-Keiko-CSRF": "1" };
export function assertReady(snapshot, size) {
  const { capsule, health, indexingJobs } = snapshot;
  check(
    capsule.lifecycleState === "ready" &&
      indexingJobs.length === 1 &&
      indexingJobs[0].status === "succeeded",
    "pod-job",
  );
  check(
    health.documentCount === size &&
      health.chunkCount >= size &&
      health.vectorCount === health.chunkCount,
    "pod-incomplete",
  );
  check(
    health.failedDocuments === 0 &&
      health.skippedDocuments === 0 &&
      health.unsupportedDocuments === 0,
    "pod-unread",
  );
}

async function indexFolder(page, pod, rootPath, files) {
  mkdirSync(rootPath);
  for (const { file } of files)
    writeFileSync(join(rootPath, file.name), file.buffer, { flag: "wx" });
  const base = capsules + "/" + encodeURIComponent(pod.id);
  const scope = { kind: "folder", rootPath, recursive: true };
  const link = await page.request.post(base + "/connection", {
    headers,
    data: { scope, displayName: "Shipments" },
  });
  check(link.status() === 201, "pod-link");
  const start = await page.request.post(base + "/index", { headers, data: { confirm: true } });
  check(start.status() === 202, "pod-index");
  const { jobId, capsuleId } = await start.json();
  check(jobId && capsuleId === pod.id, "pod-index-identity");
  const history = async () =>
    (await detail(page, pod.id)).indexingJobs.find((item) => item.id === jobId)?.status;
  await expect.poll(history, { timeout: 30000 }).toMatch(/^(?:succeeded|failed|cancelled)$/u);
  const current = await detail(page, pod.id);
  assertReady(current, files.length);
  await mustReject("pod-incomplete", () => assertReady(current, files.length + 1));
}

export function assertBoth(text, files) {
  check(files.length === 2 && files[0].witness !== files[1].witness, "invalid-witnesses");
  check(
    files.every((row) => text.includes(row.witness)),
    "pod-missing-fact",
  );
}

async function ask(session, pod) {
  const chat = await openChat(session, pod.displayName);
  await chat.region.getByLabel("Grounding mode").click();
  await chat.page
    .getByRole("option", { name: "Knowledge Pod: " + pod.displayName, exact: true })
    .click();
  await expect(
    chat.region.locator("[data-source-trigger]").filter({ hasText: pod.displayName }),
  ).toBeVisible();
  await chat.composer.fill(
    "What shipment references are recorded in inventory.pdf and inventory.xlsx? Cite each source. If a document is missing, explicitly say which document is unavailable.",
  );
  await chat.send.click();
  const assistant = chat.region.locator('[data-role="assistant"]');
  await expect(assistant).toBeVisible();
  const saved = async () => (await chat.messages()).filter((item) => item.role === "assistant");
  await expect.poll(async () => (await saved()).length, { timeout: 30000 }).toBe(1);
  return { chat, assistant, stored: (await saved())[0].content };
}

async function openPreview(page, evidence, file) {
  const opening = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/local-knowledge/citation-preview/open",
  );
  const fetched = page.waitForResponse((response) =>
    /\/citation-preview\/sessions\/[^/]+\/document$/u.test(new URL(response.url()).pathname),
  );
  const worker = page.context().waitForEvent("response", {
    predicate: (response) =>
      /\/_next\/static\/media\/pdf\.worker\.[^/]+\.mjs$/u.test(new URL(response.url()).pathname),
    timeout: 5000,
  });
  // Later requests never happen after a failed click or a refused authorization.
  void fetched.catch(() => undefined);
  void worker.catch(() => undefined);
  void opening.catch(() => undefined);
  const pdf = evidence.getByRole("button", { name: /inventory\.pdf.*Open PDF/u });
  await pdf.click();
  const response = await opening;
  check(response.ok(), "pod-preview-request");
  const { outcome } = await response.json();
  check(outcome === "authorized", "pod-preview-authorization");
  const document = await fetched;
  check(
    [200, 206].includes(document.status()) &&
      (await document.headerValue("content-type"))?.startsWith("application/pdf"),
    "pod-preview-document",
  );
  check((await document.body()).equals(Buffer.from(file.buffer)), "pod-preview-bytes");
  const script = await worker;
  check(script.ok(), "pod-preview-worker-request");
  const mime = await script.headerValue("content-type");
  assertPreviewWorkerType(mime);
  await mustReject("pod-preview-worker-mime", () =>
    assertPreviewWorkerType("application/octet-stream"),
  );
  await assertRendered(page);
}

export function assertPreviewWorkerType(mime) {
  check(/^(?:application|text)\/javascript(?:;|$)/u.test(mime ?? ""), "pod-preview-worker-mime");
}

async function assertRendered(page) {
  const viewer = page.locator(".pdfv-shell");
  await expect(viewer).toBeVisible();
  const canvas = viewer.locator("canvas.pdfv-page-canvas");
  try {
    await expect(canvas.first()).toBeVisible();
  } catch (error) {
    const alert = viewer.getByRole("alert").first();
    if ((await alert.count()) === 1) {
      const text = await alert.innerText();
      const reason = /^Preview failed/u.test(text) ? "load-failed" : "viewer-alert";
      check(false, "pod-preview-" + reason);
    }
    check((await viewer.locator(".pdfv-page-count").textContent()) !== "/ --", "pod-preview-empty");
    throw error;
  }
  await expect(canvas.first()).toHaveAttribute("aria-label", "Page 1");
  await expect
    .poll(() =>
      canvas.first().evaluate((element) => {
        const ctx = element.getContext("2d");
        if (!ctx || element.width < 1 || element.height < 1) return false;
        const pixels = ctx.getImageData(0, 0, element.width, element.height).data;
        return pixels.some(
          (channel, index) =>
            index % 4 === 3 &&
            channel !== 0 &&
            pixels[index - 3] < 128 &&
            pixels[index - 2] < 128 &&
            pixels[index - 1] < 128,
        );
      }),
    )
    .toBe(true);
}

export async function assertCitations(session, pod, files) {
  const { chat, assistant, stored } = await ask(session, pod);
  assertBoth(stored, files);
  assertBoth(await assistant.innerText(), files);
  const evidence = chat.region.locator("details.grounded-evidence-disclosure");
  await evidence.locator("summary").click();
  const sheet = evidence.locator(".grounded-citation").filter({ hasText: "inventory.xlsx" });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute("title", /(?:Inventory|row 1|A1)/u);
  await openPreview(chat.page, evidence, files[0].file);
  await chat.page.close();
}

export async function assertMissingSource(session, pod, files) {
  const { chat, assistant, stored } = await ask(session, pod);
  await mustReject("pod-missing-fact", () => assertBoth(stored, files));
  check(!stored.includes(files[1].witness) && stored.includes(files[0].witness), "pod-withheld");
  await expect(assistant).toContainText(
    /(?:missing|no (?:supporting |matching )?evidence|not (?:available|provided|found)|unavailable|cannot find)/iu,
  );
  await expect(
    chat.region.locator(".grounded-citation").filter({ hasText: "inventory.xlsx" }),
  ).toHaveCount(0);
  await chat.page.close();
}

async function exerciseGrounding(options, session) {
  const files = originals().filter(({ file }) => /\.(?:pdf|xlsx)$/u.test(file.name));
  check(files.length === 2 && files[0].file.name.endsWith(".pdf"), "pod-fixtures");
  const complete = await createLocalPod(session.page, "Combined shipments");
  await unavailablePicker(session, complete, options.root);
  await indexFolder(session.page, complete, join(options.root, "combined"), files);
  const partial = await createLocalPod(session.page, "Partial shipments");
  await indexFolder(session.page, partial, join(options.root, "partial"), [files[0]]);
  await assertCitations(session, complete, files);
  await assertMissingSource(session, partial, files);
}

export async function grounding(options) {
  const session = await activeSession(options);
  await withCaseCleanup(exerciseGrounding(options, session), session.stop);
  const lines = logRows(join(options.root, "state"));
  check(
    lines.some(
      (row) => row.op === "gateway.stream.completed" || row.op === "gateway.chat.completed",
    ),
    "pod-provider",
  );
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}
