import { URL, URLSearchParams } from "node:url";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  createProviderSecretResolver,
  providerSecretRef,
  sealProviderApiKeys,
} from "@oscharko-dev/keiko-server/credential-vault";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import { readPrivateFile } from "../jira-chat-lab/lab-client.mjs";
import { selectAccessMode } from "../jira-chat-lab/browser-connections.mjs";
import { enterComposerText, isChatSendRequest } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { privateLabRoot, requireLab, LabError } from "./lab-session.mjs";
import { BROWSER_MODEL_ID, withScriptedBrowserModel } from "./browser-model-fixture.mjs";
import { chatMessages, setupChat } from "./reads-browser.mjs";
import { selectPort, startProduct } from "./settings-browser.mjs";

function localModel(configPath, model, destination) {
  privateLabRoot(dirname(resolve(configPath)));
  const config = JSON.parse(readPrivateFile(configPath));
  const provider = config.providers?.find(({ modelId }) => modelId === model);
  requireLab(
    provider && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(provider.baseUrl).hostname),
    "local-model-required",
  );
  requireLab(
    config.capabilities?.some(
      (entry) => entry.id === model && entry.toolCallingVerification?.status === "verified",
    ),
    "verified-local-model-required",
  );
  const ref = providerSecretRef(model);
  requireLab(provider.apiKeySecretRef === ref, "verified-model-vault-required");
  const env = { KEIKO_OS_KEYCHAIN: "off" };
  const secret = createProviderSecretResolver({ configPath, env })(ref);
  requireLab(typeof secret === "string" && secret.length > 0, "lab-model-credential-unavailable");
  const providers = sealProviderApiKeys({
    configPath: destination,
    env,
    raw: { providers: [{ ...provider, apiKey: secret }] },
  });
  return { providers, capabilities: config.capabilities.filter((entry) => entry.id === model) };
}

/** Start the ordinary product on this checkout's static build and the operator's verified model.
 * The caller owns the session lock, preflight and host resource guard. */
export async function withGitHubLabBrowser(options, run) {
  const { session, configPath, model } = options;
  const state = mkdtempSync(join(privateLabRoot(session.directory), "everyday-browser-"));
  const launch = (config, modelTurns) =>
    withProduct({ ...options, state, config, modelTurns }, run);
  if (model === BROWSER_MODEL_ID) {
    const turns = new Map();
    const tokens = [session.reviewerToken, session.authorToken, options.jiraSession?.token].filter(
      Boolean,
    );
    return withScriptedBrowserModel(turns, tokens, async (config, observations) => {
      const result = await launch(config, turns);
      requireLab(
        observations.failures === 0 && observations.calls.length > 0,
        "unexpected-browser-model-activity",
      );
      return result;
    });
  }
  return launch(localModel(configPath, model, join(state, "keiko.config.json")));
}

async function verifyAccessMode(page, projectPath, id, mode) {
  const query = new URLSearchParams({ projectPath, id });
  const response = await page.request.get(`/api/chats?${query.toString()}`);
  requireLab(response.ok(), "chat-access-mode-unavailable");
  const { chats } = await response.json();
  requireLab(chats[0]?.effectiveToolMode === mode, "chat-access-mode-mismatch");
}

async function withProduct(
  { session, model, mode = "governed-assist", jiraSession, config, state, modelTurns },
  run,
) {
  if (jiraSession)
    config.egress = { caBundlePath: join(jiraSession.directory, "secrets", "tls", "ca.pem") };
  writeFileSync(join(state, "keiko.config.json"), JSON.stringify(config), {
    flag: "wx",
    mode: 0o600,
  });
  const port = await selectPort();
  const context = {
    origin: `http://127.0.0.1:${String(port)}`,
    secret: randomBytes(48).toString("hex"),
    projectPath: join(state, "workspace"),
  };
  const stop = await startProduct(state, port, context.secret);
  try {
    const { browser, page } = await openBrowser(undefined, context.origin);
    try {
      const selection = await setupChat(
        page,
        context,
        session.reviewerToken,
        session.repository,
        model,
      );
      await selectAccessMode(page, selection.region, mode);
      await verifyAccessMode(page, context.projectPath, selection.chat.id, mode);
      return await run({
        page,
        context,
        ...selection,
        repository: session.repository,
        state,
        modelTurns,
      });
    } finally {
      await browser.close();
    }
  } finally {
    await stop();
  }
}

function expectedApproval(exchange, scenario, repository) {
  const changed = exchange.approval?.githubMutation;
  requireLab(
    changed?.operation === scenario.operation && changed.repository === repository,
    "unexpected-pending-operation",
  );
  const { repository: selector, operation, ...fields } = exchange.call.arguments;
  requireLab(selector === undefined || selector === repository, "unexpected-pending-repository");
  requireLab(isDeepStrictEqual(fields, scenario.fields), "unexpected-pending-fields");
}

/**
 * The card's details must appear; when they do not, the reason is named and, with
 * `LAB_CAPTURE_DIR` set, the chat region is captured for the operator.
 */
async function detailsShown(run, preview) {
  try {
    await preview.waitFor();
  } catch {
    const directory = process.env.LAB_CAPTURE_DIR;
    if (directory)
      await run.region.screenshot({ path: join(directory, "confirmation-missing.png") });
    throw new LabError("confirmation-details-missing");
  }
}

async function decide(run, scenario, exchange) {
  expectedApproval(exchange, scenario, run.repository);
  const caption = scenario.decline ? "Decline this action" : "Approve this action";
  const card = run.region
    .getByRole("region", { name: "Confirm GitHub change", exact: true })
    .filter({ has: run.page.getByRole("button", { name: caption, exact: true }) });
  const preview = card.getByRole("group", { name: "Proposed action details", exact: true });
  await detailsShown(run, preview);
  requireLab((await preview.innerText()).includes(run.repository), "confirmation-target-hidden");
  await scenario.beforeDecision?.({ preview, exchange });
  await card.getByRole("button", { name: caption, exact: true }).click();
}

const CARD_HEADINGS = {
  "github.issue": "GitHub issue",
  "github.pull-request": "GitHub pull request",
  "github.search-issues": "GitHub issue search",
  "github.search-pulls": "GitHub pull request search",
  "github.search-code": "GitHub code search",
  "github.branches": "GitHub branches",
  "github.commits": "GitHub commit history",
  "github.compare": "Commit comparison",
  "github.review-threads": "GitHub review threads",
  "github.create-issue": "Create issue",
  "github.update-issue": "Update issue or pull request",
  "github.comment-issue": "Add a comment",
  "github.create-pull-request": "Create pull request",
  "github.update-pull-request": "Update pull request",
  "github.mark-ready": "Mark pull request ready for review",
  "github.request-reviewers": "Request reviewers",
  "github.remove-reviewers": "Remove reviewers",
  "github.create-branch": "Create remote branch",
  "github.delete-branch": "Delete remote branch",
  "github.resolve-thread": "Resolve review thread",
  "github.reopen-thread": "Reopen review thread",
  "github.merge-pull-request": "Merge pull request",
  "github.releases": "GitHub releases",
  "github.release": "GitHub release",
  "github.check-failures": "Failed checks",
  "github.review-audit": "Review audit",
  "github.create-release": "Create draft release",
  "github.publish-release": "Publish release (public)",
};

/** The result cards one operation has rendered in the Chat so far, oldest first. */
function resultCards(region, operation) {
  return region.getByRole("region", { name: CARD_HEADINGS[operation], exact: true });
}

/**
 * The card this turn rendered: the first after the `cardsBefore` an earlier turn of the same
 * operation left in the Chat. A turn whose card never appears fails, never reads an older card.
 */
export async function turnResultCard(region, operation, cardsBefore, timeout = 30_000) {
  const card = resultCards(region, operation).nth(cardsBefore);
  try {
    await card.waitFor({ timeout });
  } catch {
    throw new LabError("turn-result-card-missing");
  }
  return card;
}

/** With `LAB_CAPTURE_DIR` set, every result card is kept for the visual check of the walk. */
async function captureCard(card, operation) {
  const directory = process.env.LAB_CAPTURE_DIR;
  if (directory)
    await card.screenshot({ path: join(directory, `${operation}-${String(Date.now())}.png`) });
}

async function observe(run, scenario, turn, timeoutMs, signal) {
  const { prior, cardsBefore } = turn;
  const deadline = Date.now() + timeoutMs;
  const decided = new Set();
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const rows = await chatMessages(run.page, run.context, run.chat.id);
    const user = rows.find((x) => x.role === "user" && !prior.has(x.id));
    const exchanges = user?.toolTranscript?.exchanges ?? [];
    await decidePending(run, scenario, exchanges, decided);
    if (user && ["completed", "failed", "cancelled"].includes(user.turnState)) {
      const data = completedResult(exchanges, scenario, decided.size);
      const card = await turnResultCard(run.region, scenario.operation, cardsBefore);
      await captureCard(card, scenario.operation);
      if (scenario.refusalText)
        requireLab(
          scenario.refusalText.test(await card.innerText()),
          "branch-refusal-reason-hidden",
        );
      return { data, decisionCount: decided.size };
    }
    await delay(250);
  }
  throw new LabError("everyday-turn-timeout");
}

export async function walkGitHubTurn(run, scenario, signal) {
  const before = await chatMessages(run.page, run.context, run.chat.id);
  const prior = new Set(before.map(({ id }) => id));
  const cardsBefore = await resultCards(run.region, scenario.operation).count();
  const prompt = scenario.prompt;
  if (run.modelTurns && !run.modelTurns.has(prompt)) {
    run.modelTurns.set(prompt, {
      id: scenario.operation,
      reply: "Done.",
      calls: [
        {
          name: scenario.write ? "github_write" : "github_read",
          args: { operation: scenario.operation, ...scenario.fields },
        },
      ],
    });
  }
  await enterComposerText(
    run.page,
    run.region.getByRole("textbox", { name: "Chat message", exact: true }),
    prompt,
  );
  const request = run.page.waitForRequest(isChatSendRequest);
  await run.region.getByRole("button", { name: "Send message", exact: true }).click();
  requireLab((await request).postDataJSON().chatId === run.chat.id, "everyday-turn-wrong-chat");
  return observe(run, scenario, { prior, cardsBefore }, 240000, signal);
}

async function decidePending(run, scenario, exchanges, decided) {
  for (const entry of exchanges) {
    const approval = entry.approval;
    if (approval?.state === "pending" && !decided.has(approval.approvalId)) {
      requireLab(
        scenario.write && !scenario.expectNoApproval && decided.size === 0,
        "unexpected-additional-approval",
      );
      await decide(run, scenario, entry);
      decided.add(approval.approvalId);
    }
  }
}

function completedResult(exchanges, scenario, decisionCount) {
  const found = exchanges.filter((entry) => entry.result?.data?.operation === scenario.operation);
  requireLab(
    found.length === 1 && decisionCount === (scenario.write && !scenario.expectNoApproval ? 1 : 0),
    "expected-operation-missing",
  );
  const [exchange] = found;
  if (scenario.exactRead) {
    const { operation, ...fields } = exchange.call.arguments;
    requireLab(isDeepStrictEqual(fields, scenario.fields), "read-arguments-changed");
  }
  const data = exchange.result.data;
  requireLab(
    data.outcome ===
      (scenario.refusal || scenario.decline
        ? "refused"
        : scenario.write
          ? "completed"
          : "succeeded"),
    "operation-result-mismatch",
  );
  return data;
}

export { decide as decideGitHubLabWrite };
