import { join } from "node:path";
import { URL } from "node:url";
import { expectGitHub, graphql } from "./lab-api.mjs";
import { LabError, requireLab } from "./lab-session.mjs";
import { walkLog } from "./release2-walk-support.mjs";

const THREAD_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved}}}}}";
const THREAD_ID = /^[A-Za-z0-9_+=/-]{1,256}$/u;
const START_TIMEOUT_MS = 15_000;
const CARD_TIMEOUT_MS = 240_000;
const DENIAL_SETTLE_MS = 60_000;

const isRunStart = (request) =>
  request.method() === "POST" &&
  new URL(request.url()).pathname === "/api/coding-workbench/runtime/runs";

async function threadStates(c) {
  const [owner, name] = c.session.repository.split("/");
  const data = await graphql(
    c.api,
    THREAD_QUERY,
    { owner, name, number: c.pull },
    "workbench-thread-read-unavailable",
  );
  return data.repository?.pullRequest?.reviewThreads?.nodes ?? [];
}

const approvalOf = (c) => c.workbench.locator('section[aria-labelledby="permission-title"]');

/** Starts the Workbench run in the selected mode and checks the request carried that mode. */
async function startInMode(c, prompt, startPhase, onBlocked = () => undefined) {
  c.tracker.phase = startPhase;
  await c.composer.fill(prompt);
  if (!(await c.start.isEnabled())) {
    await onBlocked(c);
    throw new LabError("ordinary-workbench-start-disabled");
  }
  const started = c.page.waitForRequest(isRunStart, { timeout: START_TIMEOUT_MS });
  await c.start.click();
  requireLab(
    (await started).postDataJSON().requestedMode === c.mode,
    "workbench-start-mode-mismatch",
  );
}

async function captureAndLogMissingCard(c, name) {
  const approval = approvalOf(c);
  const title = approval.locator("#permission-title");
  await c.page.screenshot({ path: join(c.shots, name), fullPage: true }).catch(() => undefined);
  walkLog({
    phase: c.tracker.phase,
    approvalVisible: await approval.isVisible(),
    approvalTitle: ((await title.textContent({ timeout: 2000 }).catch(() => null)) ?? "").slice(
      0,
      160,
    ),
    approvalButtons: await approval
      .getByRole("button")
      .allTextContents()
      .catch(() => []),
  });
}

/** The thread card of a Coding run: titled as Chat names it, the target as facts, declined without effect. */
export async function threadWalk(c) {
  const { page, mode, session, pull } = c;
  c.tracker.phase = `workbench-thread-target-${mode}`;
  const open = (await threadStates(c)).find(
    (thread) => thread.isResolved === false && THREAD_ID.test(thread.id),
  );
  requireLab(open !== undefined, "workbench-thread-fixture-missing");
  await startInMode(
    c,
    `Resolve the review thread with id ${open.id} on pull request #${pull} of ${session.repository}. Use the offered GitHub connector tool described as Resolve a review thread on a pull request, with number ${pull}, threadId ${open.id} and repository ${session.repository}. Invoke it before writing any reply and wait for Keiko to open the approval dialog. Do not edit files or use shell commands.`,
    `workbench-thread-start-${mode}`,
  );
  c.tracker.phase = `workbench-thread-confirm-${mode}`;
  const approval = approvalOf(c);
  try {
    await approval
      .locator("#permission-title")
      .filter({ hasText: "Resolve review thread" })
      .waitFor({ timeout: CARD_TIMEOUT_MS });
  } catch {
    await captureAndLogMissingCard(c, `m2-workbench-thread-${mode}.png`);
    throw new LabError("ordinary-workbench-thread-card-missing");
  }
  const checks = await inspectThreadCard(c, approval, open);
  await page
    .screenshot({ path: join(c.shots, `m2-workbench-thread-${mode}.png`), fullPage: true })
    .catch(() => undefined);
  requireLab(
    checks.factsExact && checks.noRawResources && checks.helpShown && checks.unchangedBefore,
    "workbench-thread-card-not-exact",
  );
  await approval.getByRole("button", { name: "Deny", exact: true }).click();
  await approval.waitFor({ state: "hidden", timeout: DENIAL_SETTLE_MS }).catch(() => undefined);
  const after = (await threadStates(c)).find((thread) => thread.id === open.id);
  requireLab(after?.isResolved === false, "workbench-thread-denial-changed-thread");
  walkLog({
    phase: c.tracker.phase,
    mode,
    ordinaryUI: true,
    localModel: true,
    titleNamesThread: true,
    factsExact: checks.factsExact,
    noRawResources: checks.noRawResources,
    helpShown: checks.helpShown,
    declined: true,
    noRemoteEffect: true,
  });
}

async function inspectThreadCard(c, approval, open) {
  const facts = await approval
    .locator("dl > div")
    .evaluateAll((rows) =>
      rows.map((row) => [
        row.querySelector("dt")?.textContent ?? "",
        row.querySelector("dd")?.textContent ?? "",
      ]),
    );
  const expected = [
    ["Repository", c.session.repository],
    ["Pull request", `#${c.pull}`],
    ["Review thread", open.id],
  ];
  const text = (await approval.textContent()) ?? "";
  const unchanged = (await threadStates(c)).find((thread) => thread.id === open.id);
  return {
    factsExact: JSON.stringify(facts) === JSON.stringify(expected),
    noRawResources: !text.includes("github.resolve-thread") && !text.includes("keiko-github"),
    helpShown: text.includes("Marks exactly this review thread as resolved on GitHub"),
    unchangedBefore: unchanged?.isResolved === false,
  };
}

const readReviewCount = async (c) =>
  expectGitHub(
    await c.api(`/repos/${c.session.repository}/pulls/${c.pull}/reviews?per_page=100`),
    200,
    "workbench-review-read-unavailable",
  ).length;

const BLOCKED_WORDS =
  /choose|branch|folder|repository|workspace|model|source|pairing|paired|runtime|setup|launcher|availability|connected|recovery|permission|empty|look|checking|supply|install/giu;

async function logStartBlocked(c) {
  await c.start.press("Enter");
  const feedbackId = await c.start.getAttribute("aria-describedby");
  const feedback =
    feedbackId === null
      ? ""
      : ((await c.page.locator(`[id="${feedbackId}"]`).textContent({ timeout: 4000 })) ?? "");
  const ready = await c.page.request.get(
    `/api/coding-workbench/runtime/readiness?requestedMode=${c.mode}`,
  );
  const snapshot = await ready.json();
  walkLog({
    phase: "workbench-start-blocked",
    enabled: false,
    feedbackMatches: [
      ...new Set((feedback.match(BLOCKED_WORDS) ?? []).map((w) => w.toLowerCase())),
    ],
    feedbackLength: feedback.length,
    readinessStatus: ready.status(),
    ready: snapshot.runtimeAvailable,
    readiness: snapshot.runtimeUnavailableReason,
    keys: Object.keys(snapshot).filter((key) =>
      /status|ready|runtime|server|mode|reason|source/iu.test(key),
    ),
  });
}

async function logMissingConfirmation(c, before) {
  const approval = approvalOf(c);
  const title = await approval
    .locator("#permission-title")
    .textContent({ timeout: 2000 })
    .catch(() => null);
  await c.page
    .screenshot({ path: join(c.shots, `m2-workbench-${c.mode}-approval.png`), fullPage: true })
    .catch(() => undefined);
  walkLog({
    phase: c.tracker.phase,
    state: await c.workbench.getAttribute("data-state"),
    approvalVisible: await approval.isVisible(),
    approvalTitle: title?.slice(0, 160) ?? null,
    approvalButtons: await approval
      .getByRole("button")
      .allTextContents()
      .catch(() => []),
    startVisible: await c.start.isVisible(),
    nativeUnchanged: (await readReviewCount(c)) === before,
  });
}

const REVIEW_PROMPT = (pull) =>
  `Publish a review on pull request #${pull} as a comment. Use the actual offered GitHub connector tools. First invoke the tool described as Stage a Keiko review draft, with summary Synthetic Workbench review and no template. Then invoke the offered tool described as Ask the person to confirm publication of one staged GitHub review. Use the returned draft id and digest and event COMMENT. Invoke both tools before writing any reply. Wait for Keiko to open the approval dialog. Do not edit files or use shell commands.`;

async function reviewCardChecks(c, approval, publish, before) {
  await approval.getByText("Review details", { exact: true }).click();
  const digestShown = await approval
    .getByText("Content digest", { exact: true })
    .waitFor({ state: "visible", timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
  const beforeConfirm = (await readReviewCount(c)) === before;
  const title = ((await approval.locator("#permission-title").textContent()) ?? "").trim();
  const text = (await approval.locator("pre").first().textContent()) ?? "";
  const exact =
    (await approval.getByText("Comment only (no approval)", { exact: true }).count()) === 1 &&
    text.includes("Prepared with Keiko") &&
    digestShown &&
    (await publish.isEnabled());
  return { digestShown, beforeConfirm, exact, titleNamesReview: title === "Publish this review?" };
}

/** The GitHub review card of a Coding run: publish preview exact, declined without remote effect. */
export async function reviewWalk(c) {
  const { mode, pull } = c;
  const before = await readReviewCount(c);
  await startInMode(c, REVIEW_PROMPT(pull), `workbench-start-${mode}`, logStartBlocked);
  c.tracker.phase = `workbench-confirm-${mode}`;
  const approval = approvalOf(c);
  // The exact GitHub review card: Publish review / Do not publish; the digest sits under Review details.
  const publish = approval.getByRole("button", { name: "Publish review", exact: true });
  try {
    await publish.waitFor({ timeout: CARD_TIMEOUT_MS });
  } catch {
    await logMissingConfirmation(c, before);
    throw new LabError("ordinary-workbench-github-confirmation-missing");
  }
  const checks = await reviewCardChecks(c, approval, publish, before);
  requireLab(checks.beforeConfirm && checks.exact, "workbench-github-confirmation-not-exact");
  requireLab(
    checks.titleNamesReview || process.env.KEIKO_LAB_REQUIRE_REVIEW_TITLE !== "1",
    "workbench-github-confirmation-title-generic",
  );
  await approval.getByRole("button", { name: "Do not publish", exact: true }).click();
  requireLab((await readReviewCount(c)) === before, "workbench-denial-changed-review-count");
  walkLog({
    phase: c.tracker.phase,
    mode,
    ordinaryUI: true,
    localModel: true,
    previewExact: checks.exact,
    digestShown: checks.digestShown,
    titleNamesReview: checks.titleNamesReview,
    noEffectBefore: checks.beforeConfirm,
    declined: true,
    noRemoteEffect: true,
  });
}
