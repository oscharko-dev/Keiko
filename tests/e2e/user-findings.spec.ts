// All-round release lab (#4857): customer-reported defects as permanent regression cases. Each test
// is named `uf-<issue>` after the public issue it guards and states the customer's expectation, not
// the fix's mechanics. A case runs against the installed artifact in Tier 1 and must be red on the
// last release that still had the defect (the lab's negative control) and green after the fix.
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import {
  artifactServerCommand,
  artifactUnderTest,
  assertArtifactShell,
} from "./support/artifact-under-test.js";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import { devServerEnv } from "./support/dev-server-env.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./support/file-history-2531.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const CHAT_MODEL_ID = E2E_CHAT_MODEL_ID;
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const tempProjects: string[] = [];

interface CreatedChat {
  readonly id: string;
  readonly title: string;
}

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
  await activateChatModel(request);
  const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-uf-4757-")));
  tempProjects.push(projectPath);
  mkdirSync(join(projectPath, "handbook"));
  writeFileSync(join(projectPath, "handbook", "manual.pdf"), textPdf("KEIKO_E2E_PDF_WITNESS"));
  const chat = await chatInProject(request, projectPath, "Handbook PDF");
  const window = await askAboutPdf(page, request, chat, "directory", "handbook");
  await expect(
    window.getByText("The handbook PDF was read: it carries the PDF witness."),
  ).toBeVisible();

  await test.step("cite a single PDF selected directly", async () => {
    const single = await newPdfChat(
      request,
      "Selected PDF",
      textPdf("KEIKO_E2E_SINGLE_PDF_WITNESS"),
    );
    const region = await askAboutPdf(
      await page.context().newPage(),
      request,
      single,
      "files",
      "manual.pdf",
    );
    await expect(region.getByText(/The selected PDF carries the file witness/u)).toBeVisible();
    await region.locator("summary").filter({ hasText: "Evidence" }).click();
    await expect(region.getByRole("list", { name: "Evidence citations" })).toContainText(
      "manual.pdf",
    );
  });

  await test.step("name the unreadable file and the extraction failure", async () => {
    const broken = await newPdfChat(request, "Damaged PDF", "%PDF-1.4\nno objects\n%%EOF\n");
    const region = await askAboutPdf(
      await page.context().newPage(),
      request,
      broken,
      "files",
      "manual.pdf",
    );
    await region.locator("summary").filter({ hasText: "Evidence" }).click();
    const reason = /manual\.pdf: it is damaged/u;
    const details = region.locator("details").filter({
      has: region.page().locator(":scope > p").filter({ hasText: reason }),
    });
    await details.locator(":scope > summary").click();
    await expect(details.getByText(reason)).toBeVisible();
    await expect(region.getByRole("list", { name: "Evidence citations" })).toHaveCount(0);
  });
});

async function newPdfChat(
  request: APIRequestContext,
  title: string,
  content: Buffer | string,
): Promise<CreatedChat> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-pdf-")));
  tempProjects.push(root);
  writeFileSync(join(root, "manual.pdf"), content);
  return chatInProject(request, root, title);
}

async function askAboutPdf(
  page: Page,
  request: APIRequestContext,
  chat: CreatedChat,
  kind: "files" | "directory",
  path: string,
): Promise<Locator> {
  const bound = await request.patch(`/api/chats?id=${encodeURIComponent(chat.id)}`, {
    headers: MUTATION_HEADERS,
    data: {
      connectedScopes: [{ kind, relativePaths: [path], connectedAtMs: 1 }],
    },
  });
  expect(bound.ok()).toBe(true);
  await openChatWindow(page, chat);
  const window = page.getByRole("region", { name: `Chat — ${chat.title}` });
  await window.getByRole("textbox", { name: "Chat message" }).fill("Summarize the PDF file.");
  const response = page.waitForResponse(
    (reply) =>
      reply.url().endsWith("/api/chats/messages/grounded") && reply.request().method() === "POST",
  );
  await window.getByRole("button", { name: "Send message" }).click();
  // The page's own stream carries the answer; the turn's request is only accepted (chat-turn-page).
  expect((await response).status()).toBe(202);
  return window;
}

const PROFILE = "/api/coding-sidecar/gateway/profile";
const DAY_MS = 24 * 60 * 60 * 1_000;
const FIVE_MINUTES_MS = 5 * 60 * 1_000;

function answerReadiness(response: ServerResponse, probe: boolean, stream: boolean): void {
  const call = {
    index: 0,
    id: "call-readiness",
    type: "function",
    function: { name: "report_readiness", arguments: '{"status":"ok"}' },
  };
  const message = {
    role: "assistant",
    ...(probe ? { tool_calls: [call] } : { content: "OK" }),
  };
  const finish = probe ? "tool_calls" : "stop";
  const base = { id: "chatcmpl-readiness", model: CHAT_MODEL_ID, created: 1 };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: finish }],
      }),
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [
    { index: 0, delta: message, finish_reason: null },
    { index: 0, delta: {}, finish_reason: finish },
  ]) {
    const chunk = { ...base, object: "chat.completion.chunk", choices: [choice] };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

// The other smoke server serves plain Chat. This isolated provider also answers the actual gateway
// readiness challenge. Count requests at the provider so an optimistic UI cannot pass the test.
function readinessProvider(probes: { count: number }): Server {
  return createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    request.setEncoding("utf8").on("data", (chunk: string) => {
      raw += chunk;
    });
    request.once("end", () => {
      let payload: {
        model?: string;
        stream?: boolean;
        tools?: ({ function?: { name?: string } } | null)[];
      } | null;
      try {
        payload = JSON.parse(raw) as typeof payload;
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (payload?.model !== CHAT_MODEL_ID) {
        response.writeHead(400).end();
        return;
      }
      const probe =
        Array.isArray(payload.tools) &&
        payload.tools.some((tool) => tool?.function?.name === "report_readiness");
      if (probe) probes.count += 1;
      answerReadiness(response, probe, payload.stream === true);
    });
  });
}

async function listenOnLoopback(server: Server): Promise<number> {
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test listener");
  return address.port;
}

async function availableBffPort(): Promise<number> {
  const reservation = createServer();
  const port = await listenOnLoopback(reservation);
  const closed = once(reservation, "close");
  reservation.close();
  await closed;
  return port;
}

function prepareClockConfig(stateDir: string, modelPort: number): string {
  const runtimeConfigPath = join(stateDir, "keiko.e2e.config.json");
  const runtime = JSON.parse(readFileSync("tests/e2e/fixtures/keiko.e2e.config.json", "utf8")) as {
    providers: { baseUrl: string }[];
    capabilities: { contextWindow: number }[];
  };
  for (const provider of runtime.providers)
    provider.baseUrl = `http://127.0.0.1:${String(modelPort)}/v1`;
  // The shared Chat model's 8K context is below the Workbench's 32K input minimum.
  for (const model of runtime.capabilities) model.contextWindow = 131_072;
  writeFileSync(runtimeConfigPath, JSON.stringify(runtime), { mode: 0o600 });
  return runtimeConfigPath;
}

function launchClockBff(stateDir: string, modelPort: number, publicPort: number): ChildProcess {
  const runtimeConfigPath = prepareClockConfig(stateDir, modelPort);
  const artifact = artifactUnderTest();
  const launcherSecret = FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET;
  const common = { publicPort, stateDir, runtimeConfigPath };
  const installed =
    artifact === undefined
      ? undefined
      : artifactServerCommand({ ...common, artifact, launcherSecret });
  const env = installed?.env ?? {
    ...devServerEnv({ ...common, bffPort: publicPort, nextPort: publicPort }),
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: launcherSecret,
    KEIKO_DEV_UI_STATIC_ROOT: join(process.cwd(), "dist", "ui", "static"),
  };
  const clock = join(process.cwd(), "tests/e2e/support/workbench-proof-clock.mjs");
  const args =
    artifact === undefined ? [] : ["ui", "--host", "127.0.0.1", "--port", String(publicPort)];
  return fork(artifact?.bin ?? "scripts/dev-bff.mjs", args, {
    cwd: installed?.cwd ?? process.cwd(),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: stateDir,
      USERPROFILE: stateDir,
      ...env,
    },
    execArgv: ["--import", pathToFileURL(clock).href],
    stdio: ["ignore", "pipe", "ignore", "ipc"],
  });
}

async function waitForBff(child: ChildProcess, port: number): Promise<void> {
  if (child.stdout === null) throw new Error("Missing BFF startup stream");
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    if (line.includes("listening on http://") && line.includes(`:${String(port)}`)) return;
  }
  throw new Error("The time-advance BFF exited during startup");
}

async function setBffTime(child: ChildProcess, now: number): Promise<void> {
  const acknowledged = once(child, "message");
  child.send(now);
  expect((await acknowledged)[0]).toBe(now);
}

async function pairAt(context: BrowserContext, origin: string, issuedAtMs: number): Promise<void> {
  const { mintLauncherPairingAttestation } = await import("@oscharko-dev/keiko-server");
  const response = await context.request.post("/api/coding-workbench/app-session/pair", {
    headers: { Origin: origin, ...MUTATION_HEADERS },
    data: mintLauncherPairingAttestation({
      secret: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
      requestId: `req_proof_${String(issuedAtMs)}`,
      issuedAtMs,
    }),
  });
  expect(response.ok(), "pairing the isolated browser").toBe(true);
  expect((await context.cookies()).some((cookie) => cookie.path === "/api/workspace")).toBe(true);
}

async function proofTime(request: APIRequestContext): Promise<number> {
  const response = await request.get("/api/models");
  expect(response.ok()).toBe(true);
  const catalog = (await response.json()) as { models: ModelCapability[] };
  const model = catalog.models.find((entry) => entry.id === CHAT_MODEL_ID);
  expect(model?.conversationReady).toBe(true);
  expect(model?.toolCallingVerification?.status).toBe("verified");
  return Date.parse(model?.toolCallingVerification?.checkedAt ?? "");
}

async function verifyModel(
  context: BrowserContext,
  origin: string,
  child: ChildProcess,
): Promise<number> {
  const first = Date.now();
  await setBffTime(child, first);
  await pairAt(context, origin, first);
  await activateChatModel(context.request);
  const response = await context.request.get(`${PROFILE}?modelId=${CHAT_MODEL_ID}&check=1`);
  expect(await response.json()).toMatchObject({ status: "available", verification: "verified" });
  expect(await proofTime(context.request)).toBe(first);
  // A separate fresh session isolates the proof's 24 h lifetime from the 12 h session ceiling.
  await context.clearCookies();
  await setBffTime(child, first + DAY_MS - FIVE_MINUTES_MS);
  await pairAt(context, origin, first + DAY_MS - FIVE_MINUTES_MS);
  return first;
}

async function renewInOpenWorkbench(
  page: Page,
  child: ChildProcess,
  first: number,
  probes: { count: number },
): Promise<void> {
  const boundary = first + DAY_MS;
  await page.clock.install({ time: boundary - FIVE_MINUTES_MS });
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  // The smoke harness supplies the repository and native runner. Pairing, model selection,
  // verification and the source profile must all use the dedicated BFF, including every reread.
  await page.route(
    (url) => [PROFILE, "/api/models", "/api/workspaces"].includes(url.pathname),
    (route) => route.continue(),
  );
  await fixture.open();
  const draft = page.getByLabel("Task instructions");
  const start = page.getByRole("button", { name: "Start coding run" });
  await draft.fill("Read the test file");
  await expect(start).toBeEnabled();
  const initial = probes.count;
  expect(initial).toBeGreaterThan(0);
  // The proof remains valid through the full day. Drain pending timers up to that instant,
  // then run the first expired millisecond without input, focus changes or a catalog refresh.
  await setBffTime(child, boundary);
  await page.clock.pauseAt(boundary);
  const current = await page.request.get(`${PROFILE}?modelId=${CHAT_MODEL_ID}`);
  expect(await current.json()).toMatchObject({ status: "available", verification: "verified" });
  await expect(start).toBeEnabled();
  const after = boundary + 1;
  await setBffTime(child, after);
  await page.clock.runFor(1);
  // Independent HTTP read, never passed to the tab. Its source is still the formerly ready one.
  const expired = await page.request.get(`${PROFILE}?modelId=${CHAT_MODEL_ID}`);
  expect(await expired.json()).toMatchObject({
    status: "unavailable",
    reason: "tool-calling-unverified",
  });
  await expect(start).toBeDisabled();
  const check = page.getByRole("button", { name: "Check tool calling" });
  await expect(check).toBeVisible();
  const reason = fixture.workbench
    .getByRole("status")
    .filter({ hasText: /Choose Check tool calling/u });
  await expect(reason).toBeVisible();
  await expect(draft).toHaveValue("Read the test file");
  await page.clock.resume();
  await draft.fill("Read the test file.");
  await expect(start).toBeDisabled();
  await expect(check).toBeVisible();
  expect(probes.count).toBe(initial);
  const rechecked = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === PROFILE &&
      url.searchParams.get("check") === "1" &&
      url.searchParams.get("modelId") === CHAT_MODEL_ID
    );
  });
  await check.press("Enter");
  expect(await (await rechecked).json()).toMatchObject({
    status: "available",
    verification: "verified",
  });
  expect(probes.count).toBe(initial + 1);
  expect(await proofTime(page.request)).toBe(after);
  await expect(check).toBeHidden();
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("Read the test file.");
  await expect(start).toBeEnabled();
  const submitted = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/coding-workbench/runtime/runs",
  );
  await start.click();
  expect((await submitted).postDataJSON()).toMatchObject({
    taskIntent: "Read the test file.",
    modelId: CHAT_MODEL_ID,
  });
  await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");
  fixture.assertValidRequests();
}

test("uf-4630 when time advances past tool check expiry I can recheck and start the same Workbench draft @smoke", async ({
  browser,
}) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-uf-4630-")));
  tempProjects.push(stateDir);
  const probes = { count: 0 };
  const provider = readinessProvider(probes);
  let child: ChildProcess | undefined;
  try {
    const modelPort = await listenOnLoopback(provider);
    const port = await availableBffPort();
    const origin = `http://localhost:${String(port)}`;
    child = launchClockBff(stateDir, modelPort, port);
    await waitForBff(child, port);
    const context = await browser.newContext({ baseURL: origin, serviceWorkers: "block" });
    try {
      await assertArtifactShell(context.request);
      const first = await verifyModel(context, origin, child);
      await renewInOpenWorkbench(await context.newPage(), child, first, probes);
    } finally {
      await context.close();
    }
  } finally {
    provider.closeAllConnections();
    provider.close();
    if (child?.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGTERM");
      await closed;
    }
  }
});
