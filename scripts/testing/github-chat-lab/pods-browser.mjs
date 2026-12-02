import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { URL, URLSearchParams } from "node:url";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import {
  focusWorkflowChat,
  redeemWorkflowBrowserSession,
} from "../jira-chat-lab/browser-workflow-turn.mjs";
import {
  closeConnectors,
  connectPodFromPanel,
  openConnectors,
} from "../jira-chat-lab/browser-connections.mjs";
import { assertLabDirectoryOutsideTemporary } from "../jira-chat-lab/lab-directory.mjs";
import { readPrivateFile } from "../jira-chat-lab/lab-client.mjs";
import { BROWSER_MODEL_ID, withScriptedBrowserModel } from "./browser-model-fixture.mjs";
import { browserFailure, runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { labRepositoryName, privateLabRoot, readLabJson } from "./lab-session.mjs";
import { openSettings, saveFromSettings, selectPort, startProduct } from "./settings-browser.mjs";

const POD_LABEL = "Browser GitHub";
const OPERATION = "github-pod-browser";
const SCOPES_ENDPOINT = "/api/github-connectors/pods";
const CASES = ["Hub", "Context management", "Lasso"];

class PodProofError extends Error {}

function requireProof(condition, reason) {
  if (!condition) throw new PodProofError(reason);
}

function sessionRepository(directory) {
  const descriptor = readLabJson(directory, "session.json", "invalid-private-session");
  requireProof(descriptor.syntheticOnly === true, "invalid-private-session");
  return labRepositoryName(descriptor.repository);
}

async function setupChats(page, projectPath) {
  const chats = [];
  for (const title of CASES) {
    const response = await page.request.post("/api/chats", {
      headers: { "X-Keiko-CSRF": "1" },
      data: { projectPath, title, selectedModel: BROWSER_MODEL_ID },
    });
    requireProof(response.status() === 201, "chat-setup-refused");
    const { chat } = await response.json();
    requireProof(
      typeof chat.id === "string" &&
        chat.selectedModel === BROWSER_MODEL_ID &&
        chat.githubPodBinding === undefined,
      "chat-setup-invalid",
    );
    chats.push(chat);
  }
  await page.reload();
  return chats;
}

function hubRail(page) {
  return page.getByRole("button", { name: "Local Knowledge", exact: true });
}

export async function openPodHub(page) {
  await hubRail(page).click();
  const panel = page.getByRole("region", { name: "GitHub Pods", exact: true });
  await panel.waitFor();
  return panel;
}

async function selectRepository(form, repository) {
  const option = form.getByRole("checkbox", { name: repository, exact: true });
  const next = form.getByRole("button", { name: "Load more repositories" });
  await option.or(next).first().waitFor();
  for (let page = 1; !(await option.isVisible()) && page < 100; page += 1) {
    requireProof(await next.isVisible(), "lab-repository-not-listed");
    const picker = form.getByRole("group", { name: "Repositories" });
    await next.click();
    await picker.and(picker.page().locator('[aria-busy="false"]')).waitFor();
  }
  requireProof(await option.isVisible(), "lab-repository-not-listed");
  await option.check();
}

export async function createPod(page, panel, connectionId, repository) {
  await panel.getByRole("button", { name: "Create GitHub Pod", exact: true }).click();
  const form = panel.getByRole("form", { name: "Create GitHub Pod", exact: true });
  await form.getByLabel("Name", { exact: true }).fill(POD_LABEL);
  await form.getByLabel("GitHub connection", { exact: true }).selectOption(connectionId);
  await selectRepository(form, repository);
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === SCOPES_ENDPOINT,
    ),
    form.getByRole("button", { name: "Save GitHub Pod", exact: true }).click(),
  ]);
  const result = await response.json();
  requireProof(response.ok() && result.status === "saved", "pod-create-failed");
  const { pod } = result;
  requireProof(
    pod.repositories.length === 1 &&
      pod.defaultRepositoryId === pod.repositories[0].id &&
      pod.repositories[0].permissions.pull_requests === "verified-read" &&
      pod.repositories[0].permissions.pullRequestWrite === "not-yet-verified",
    "pod-repository-read-proof-missing",
  );
  const card = panel.getByTestId("github-pod").filter({ hasText: POD_LABEL });
  await card.waitFor();
  return { podId: pod.id, card };
}

async function bindFromHub(card, chat) {
  const connect = card.getByRole("button", { name: `Connect ${POD_LABEL} to Chat`, exact: true });
  await connect.click();
  await card.getByLabel("Choose an open Chat", { exact: true }).selectOption(chat.id);
  await connect.click();
  await card.getByText("GitHub Pod connected to Chat.", { exact: true }).waitFor();
}

async function bindByLasso(page, card, chat, context) {
  await card
    .getByRole("button", { name: `Add ${POD_LABEL} to workspace`, exact: true })
    .press("Enter");
  await page
    .getByRole("region", { name: /^Local Knowledge(?: —.*)?$/u })
    .getByRole("button", { name: "Minimize Local Knowledge window", exact: true })
    .press("Enter");
  const node = page.locator(".window").filter({
    has: page.getByTestId("knowledge-connector-node").filter({ hasText: POD_LABEL }),
  });
  await node.waitFor();
  const { region } = await focusWorkflowChat(page, context, chat.id);
  const from = node.getByRole("button", { name: /^Connect .* from right edge$/u });
  const to = region.getByRole("button", { name: /^Connect .* from left edge$/u });
  await from.press("Enter");
  await region.and(page.locator('[data-conn="valid"]')).waitFor();
  await to.press("Enter");
  await page.locator(".conn-path:not(.conn-temp)").waitFor({ state: "attached" });
}

async function currentBindings(page, context, chats, podId) {
  const query = new URLSearchParams({ projectPath: context.projectPath });
  const response = await page.request.get(`/api/chats?${query.toString()}`);
  requireProof(response.ok(), "chat-readback-refused");
  const stored = (await response.json()).chats;
  for (const { id } of chats) {
    const chat = stored.find((candidate) => candidate.id === id);
    requireProof(chat?.githubPodBinding?.podId === podId, "chat-binding-missing");
    requireProof(chat.githubBindingGeneration > 0, "chat-generation-missing");
  }
}

async function verifyContextAfterReload(page, context, chat, podId) {
  const { region } = await focusWorkflowChat(page, context, chat.id);
  const menu = await openConnectors(page, region);
  const podSwitch = menu.getByRole("switch", { name: POD_LABEL, exact: true });
  await podSwitch.and(page.locator('[aria-checked="true"]')).waitFor();
  await closeConnectors(region);
  await region
    .getByText(
      "GitHub tools are unavailable until this model passes the tool-calling check in Settings.",
      {
        exact: true,
      },
    )
    .waitFor();
  await currentBindings(page, context, [chat], podId);
}

async function activateUnverifiedModel(page) {
  const settled = await page.request.get("/api/models?settleStartup=1");
  requireProof(settled.ok(), "model-startup-not-settled");
  const activation = await page.request.post("/api/gateway/readiness", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { modelId: BROWSER_MODEL_ID, options: { probes: ["chat"] } },
  });
  requireProof(activation.ok(), "unverified-model-chat-activation-refused");
  const readiness = await activation.json();
  requireProof(
    readiness.modelId === BROWSER_MODEL_ID && readiness.overallStatus === "ready",
    "unverified-model-chat-not-ready",
  );
  const catalog = await page.request.get("/api/models?settleStartup=1");
  requireProof(catalog.ok(), "unverified-model-catalog-refused");
  const { models } = await catalog.json();
  const model = models.find(({ id }) => id === BROWSER_MODEL_ID);
  requireProof(
    model?.conversationReady === true && model.toolCallingVerification?.status !== "verified",
    "model-catalog-unverified-chat-missing",
  );
}

async function runBrowserWalk(page, context, token, repository) {
  await redeemWorkflowBrowserSession(page, context);
  await activateUnverifiedModel(page);
  const connectionId = await saveFromSettings(page, await openSettings(page), token);
  const [fromHub, fromContext, fromLasso] = await setupChats(page, context.projectPath);
  const panel = await openPodHub(page);
  const { podId, card } = await createPod(page, panel, connectionId, repository);
  await bindFromHub(card, fromHub);
  await currentBindings(page, context, [fromHub], podId);
  await hubRail(page).click();

  const { region } = await focusWorkflowChat(page, context, fromContext.id);
  await connectPodFromPanel(page, region, POD_LABEL);
  await currentBindings(page, context, [fromContext], podId);

  const hub = await openPodHub(page);
  await bindByLasso(
    page,
    hub.getByTestId("github-pod").filter({ hasText: POD_LABEL }),
    fromLasso,
    context,
  );
  await page.reload();
  await currentBindings(page, context, [fromHub, fromContext, fromLasso], podId);
  await verifyContextAfterReload(page, context, fromLasso, podId);
  await page.locator(".conn-path:not(.conn-temp)").waitFor({ state: "attached" });
}

async function main([statePath, tokenPath, sessionPath]) {
  requireProof(
    Boolean(statePath && tokenPath && sessionPath),
    "private-state-token-session-required",
  );
  const directory = assertLabDirectoryOutsideTemporary(resolve(statePath));
  const credentials = resolve(tokenPath);
  privateLabRoot(dirname(credentials));
  const token = readPrivateFile(credentials);
  const repository = sessionRepository(sessionPath);
  mkdirSync(directory, { mode: 0o700 });
  privateLabRoot(directory);
  return withScriptedBrowserModel(
    new Map(),
    token,
    async (config, observations) => {
      writeFileSync(join(directory, "keiko.config.json"), JSON.stringify(config), {
        mode: 0o600,
        flag: "wx",
      });
      const port = await selectPort();
      const origin = `http://127.0.0.1:${port}`;
      const secret = randomBytes(48).toString("hex");
      const stop = await startProduct(directory, port, secret);
      try {
        const { browser, page } = await openBrowser(undefined, origin);
        try {
          await runBrowserWalk(
            page,
            { origin, secret, projectPath: join(directory, "workspace") },
            token,
            repository,
          );
        } finally {
          await browser.close();
        }
      } finally {
        await stop();
      }
      requireProof(observations.failures === 0, "unverified-model-transport-failed");
      return checkedLabEvidence(
        { operation: OPERATION, bindings: 3, persisted: true, modelNotice: true, passed: true },
        [directory, token, origin, secret, repository],
      );
    },
    { verifyToolCalling: false },
  );
}

async function runLocked([statePath, tokenPath, sessionPath]) {
  requireProof(typeof sessionPath === "string", "private-state-token-session-required");
  const session = privateLabRoot(sessionPath);
  return withLabLock(session, () => main([statePath, tokenPath, session]));
}

await runLabCommand(
  import.meta.url,
  OPERATION,
  runLocked,
  browserFailure(import.meta.url, PodProofError),
);
