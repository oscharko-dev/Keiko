import { URL } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";
import { sealProviderApiKeys } from "@oscharko-dev/keiko-server/credential-vault";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import { connectPodFromPanel } from "../jira-chat-lab/browser-connections.mjs";
import { redeemWorkflowBrowserSession } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { BROWSER_MODEL_ID, withWorkbenchLabModel } from "./browser-model-fixture.mjs";
import { exactCheck, makeFixture } from "./coding-feedback-fixture.mjs";
import { checkout, withLaboratoryGit } from "./coding-feedback-git.mjs";
import { codingFeedbackModel, feedbackPrompts } from "./coding-feedback-model.mjs";
import { browserFailure, runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence, labModelEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { labSessionSecrets, LabError, loadLabSession, requireLab } from "./lab-session.mjs";
import { createPod } from "./pods-browser.mjs";
import { preflight } from "./preflight.mjs";
import { withResourceGuard } from "./resources.mjs";
import { selectPort, startProduct } from "./settings-browser.mjs";

const OPERATION = "github-everyday-browser";
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "taken-over", "recovery-required"]);
const MODE = "supervised-coding";

function pushTerminal(event) {
  return (
    event.op === "git.draft-delivery" &&
    event.phase === "pushed" &&
    event.sameBranch === true &&
    event.reason === "completed"
  );
}

function feedbackTerminal(event) {
  if (pushTerminal(event)) return "push";
  if (event.outcome !== "completed") return undefined;
  if (event.op === "github.operation.read" && event.operation === "github.review-threads")
    return "read";
  if (event.op === "github.review.workflow" && event.phase === "reply") return "reply";
  return event.op === "github.resolve-thread" ? "resolve" : undefined;
}

function feedbackTerminals(directory) {
  const found = new Set();
  for (const { path } of listActivityLogFiles(directory)) {
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
      const step = feedbackTerminal(JSON.parse(line));
      if (step !== undefined) found.add(step);
    }
  }
  return found;
}

async function select(workbench, controlName, name) {
  const box = workbench.getByRole("combobox", { name: controlName, exact: true });
  if (
    !(await box.isVisible()) ||
    !(await box.isEnabled()) ||
    (await box.textContent())?.trim() === name
  )
    return;
  await box.click();
  await workbench.page().getByRole("option", { name, exact: true }).click();
}

async function startRun(page, installation, fixture, prompt) {
  await redeemWorkflowBrowserSession(page, installation);
  const activation = await page.request.post("/api/gateway/readiness", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { modelId: BROWSER_MODEL_ID, options: { probes: ["chat"] } },
  });
  requireLab(activation.ok(), "feedback-model-not-active");
  await createPod(page, installation.session.reviewerToken, installation.session.repository);
  await page
    .getByRole("region", { name: /^Local Knowledge(?: —.*)?$/u })
    .getByRole("button", { name: "Minimize Local Knowledge window", exact: true })
    .press("Enter");
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const workbench = page.getByRole("region", { name: "Coding Workbench", exact: true });
  await select(workbench, "Choose coding repository", "workspace");
  await select(workbench, "Choose coding branch", fixture.branch);
  await select(workbench, "Work in", "Local");
  await connectPodFromPanel(page, workbench, "Browser GitHub");
  await workbench.getByRole("combobox", { name: "Run authority", exact: true }).click();
  await page.getByRole("option", { name: /^Supervised workspace/u }).click();
  await workbench.getByRole("textbox", { name: "Task instructions" }).fill(prompt);
  const response = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname === "/api/coding-workbench/runtime/runs",
  );
  await workbench.getByRole("button", { name: "Start coding run" }).click();
  const body = await (await response).json();
  const runId = body.runId ?? body.snapshot?.runId;
  requireLab(typeof runId === "string", "feedback-start-refused");
  return { page, workbench, runId, fixture, decided: new Set(), approvals: new Set() };
}

async function grantFixtureBuild(run, stage, snapshot) {
  const { workbench, fixture } = run;
  if (stage === "change" && snapshot.pauseReason === "workspace-script-trust") {
    const trust = workbench.getByRole("button", {
      name: "Trust this repository's build files",
      exact: true,
    });
    if ((await trust.isVisible()) && (await trust.isEnabled())) {
      requireLab(exactCheck(fixture.projectPath), "feedback-check-mismatch");
      await trust.click();
    }
  }
}

async function verifyApprovalTarget(run, stage, text) {
  const fixture = run.fixture;
  if (stage === "change")
    requireLab(
      !/merge pull|delete branch|resolve.thread|reply.to|force.push/iu.test(text) &&
        /commit|push|stage|verification/iu.test(text),
      "feedback-unexpected-git-approval",
    );
  else {
    const live = await fixture.inspect();
    requireLab(live.fixed && !live.resolved, "feedback-target-changed");
    if (stage === "reply")
      requireLab(
        live.replies === 0 && text.includes("addressed in the verified commit"),
        "feedback-unexpected-reply-approval",
      );
    else
      requireLab(
        live.replies === 1 &&
          text.includes(fixture.thread.toLowerCase()) &&
          text.includes(fixture.repo.full_name.toLowerCase()),
        "feedback-unexpected-resolution-approval",
      );
  }
}

async function confirm(run, stage, snapshot) {
  await grantFixtureBuild(run, stage, snapshot);
  const { workbench } = run;
  const permission = snapshot.pendingPermission;
  if (!permission || run.decided.has(permission.requestId)) return;
  const gate = workbench.locator('section[aria-labelledby="permission-title"]');
  const name = stage === "reply" ? "Publish reply" : "Approve once";
  const approve = gate.getByRole("button", { name, exact: true });
  if (!(await approve.isVisible()) || !(await approve.isEnabled())) return;
  const text = (await gate.innerText()).toLowerCase();
  await verifyApprovalTarget(run, stage, text);
  run.decided.add(permission.requestId);
  await approve.click();
  run.approvals.add(stage);
}

function reached(run, stage, live) {
  if (stage === "change") return live.fixed && live.sha !== run.fixture.initial;
  return run.approvals.has(stage) && live.replies === 1 && live.resolved === (stage === "resolve");
}

async function awaitEffect(run, stage) {
  const deadline = Date.now() + 12 * 60_000;
  for (let poll = 0; Date.now() < deadline; poll++) {
    run.fixture.signal.throwIfAborted();
    const response = await run.page.request.get("/api/coding-workbench/runtime/runs/" + run.runId);
    requireLab(response.ok(), "feedback-runtime-read-refused");
    const data = await response.json();
    const snapshot = data.snapshot ?? data;
    await confirm(run, stage, snapshot);
    if (poll % 8 === 0 || TERMINAL.has(snapshot.state)) {
      const live = await run.fixture.inspect();
      if (reached(run, stage, live)) return live.sha;
      requireLab(!TERMINAL.has(snapshot.state), "feedback-native-effect-missing");
    }
    await delay(1100, undefined, { signal: run.fixture.signal });
  }
  throw new LabError("feedback-native-effect-timeout");
}

async function follow(workbench, prompt) {
  // An inbox message joins the running turn. Pause to give the next operator request its own
  // native turn and mutation journal identity.
  await workbench.getByRole("button", { name: "Pause run", exact: true }).click();
  const send = workbench.getByRole("button", { name: "Send follow-up", exact: true });
  await send.waitFor({ state: "visible" });
  const area = workbench.getByRole("textbox", { name: "Task instructions" });
  await area.fill(prompt);
  await send.click();
}

async function walk(installation, fixture) {
  const { browser, page } = await openBrowser(undefined, installation.origin);
  const abort = () => void browser.close();
  fixture.signal.addEventListener("abort", abort, { once: true });
  try {
    fixture.signal.throwIfAborted();
    const prompts = feedbackPrompts(fixture);
    const run = await startRun(page, installation, fixture, prompts.change);
    const sha = await awaitEffect(run, "change");
    const change = feedbackTerminals(installation.directory);
    requireLab(change.has("read") && change.has("push"), "feedback-thread-read-or-push-missing");
    for (const stage of ["reply", "resolve"]) {
      await follow(run.workbench, prompts[stage]);
      requireLab((await awaitEffect(run, stage)) === sha, "feedback-head-drift");
    }
    const published = feedbackTerminals(installation.directory);
    requireLab(
      published.has("reply") && published.has("resolve"),
      "feedback-publication-terminal-missing",
    );
    return sha;
  } finally {
    fixture.signal.removeEventListener("abort", abort);
    await browser.close();
  }
}

async function launch(session, fixture, originGit, config) {
  const directory = mkdtempSync(join(session.directory, "coding-feedback-"));
  const projectPath = join(directory, "workspace");
  fixture.projectPath = projectPath;
  await checkout(directory, projectPath, originGit, fixture);
  const port = await selectPort();
  const secret = randomBytes(48).toString("hex");
  const configPath = join(directory, "keiko.config.json");
  const providers = sealProviderApiKeys({
    configPath,
    env: { KEIKO_OS_KEYCHAIN: "off" },
    raw: { providers: config.providers },
  });
  writeFileSync(configPath, JSON.stringify({ ...config, providers }), { flag: "wx", mode: 0o600 });
  const stop = await startProduct(directory, port, secret, { nativeCoding: true });
  try {
    return await walk(
      { origin: `http://127.0.0.1:${port}`, session, directory, projectPath, secret },
      fixture,
    );
  } finally {
    await stop();
  }
}

function writeReceipt(session, sha) {
  const evidence = checkedLabEvidence(
    {
      operation: OPERATION,
      passed: true,
      preflightComplete: true,
      ...labModelEvidence(BROWSER_MODEL_ID, BROWSER_MODEL_ID),
      cases: [
        {
          fixture: "coding-feedback",
          state: MODE,
          passed: true,
          persisted: true,
          headDigest: createHash("sha256").update(sha).digest("hex"),
        },
      ],
    },
    labSessionSecrets(session),
  );
  privateJson(join(session.directory, "release-2-4613-coding-feedback-evidence.json"), evidence);
  return evidence;
}

async function main([directory, ...rest]) {
  requireLab(
    typeof directory === "string" && rest.length === 0,
    "usage-coding-feedback-browser-session",
  );
  const session = loadLabSession(directory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      try {
        await preflight(session, { signal });
        const fixture = await makeFixture(session, signal);
        const credentials = [session.authorToken, session.reviewerToken];
        const sha = await withLaboratoryGit(fixture, session, (url) =>
          withWorkbenchLabModel(
            codingFeedbackModel(fixture),
            credentials,
            async (config, observations) => {
              const result = await launch(session, fixture, url, config);
              requireLab(
                observations.failures === 0 && observations.calls.length >= 12,
                "feedback-model-activity-mismatch",
              );
              return result;
            },
          ),
        );
        return writeReceipt(session, sha);
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    }),
  );
}
await runLabCommand(import.meta.url, OPERATION, main, browserFailure(import.meta.url, LabError));
