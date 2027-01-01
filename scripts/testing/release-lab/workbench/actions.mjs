import { Buffer } from "node:buffer";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { errorMonitor } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { Server } from "node:http";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { clickWindowChromeButton } from "../../../../tests/e2e/support/window-chrome.ts";
import { logRows } from "../chat/draft-evidence.mjs";
import { assertTheme, readLayout } from "../desktop/chat.mjs";
import {
  browserContext,
  installedBin,
  prepareRecoveryGate,
  startInstalledDesktop,
} from "../desktop/installed-desktop.mjs";
import { check, mustReject, parsePrivateLabConfig, withCaseCleanup } from "../desktop/proof.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import {
  fixtureRunPath,
  fixtureRunSnapshot,
  fixtureRunState,
  openInstalledWorkbenchSession,
  openWorkbench,
  startFixtureRun,
  workbenchAction,
} from "./chaos.mjs";
import { control, digest, directory, json, raw, requireProof, single } from "./evidence.mjs";
import { openWorkbenchInformation } from "./repository.mjs";

const POLICY = "coding-runtime.native-policy.decided";
const WAITING = "coding-runtime.approval.waiting";
const DECIDED = "coding-runtime.approval.decided";

export function approval(id, events, base, head) {
  requireProof(base === head, "HEAD");
  const waiting = single(
    events.filter(
      (line) =>
        line.op === WAITING &&
        line.permissionKind === "workspace-write" &&
        line.actionClass === "workspace-write",
    ),
    "request",
  );
  requireProof(typeof waiting.requestId === "string" && waiting.requestId.length > 0, "request");
  const linked = events.filter((line) => line.requestId === waiting.requestId);
  const decision = single(
    linked.filter((line) => line.op === DECIDED),
    "decision",
  );
  requireProof(decision.decision === "denied" && decision.revision > waiting.revision, "decision");
  const permissions = id === "T4" ? ["edit"] : ["external_directory", "read"];
  const native = single(
    linked.filter((line) => line.op === POLICY),
    "policy request",
  );
  requireProof(native.effect === "ask" && native.outcome === "denied", "refused");
  requireProof(permissions.includes(native.permission), "permission");
  requireProof(
    !events.some(
      (line) =>
        line.op === POLICY &&
        line.resourceDigest === native.resourceDigest &&
        ["allowed", "approved"].includes(line.outcome),
    ),
    "target effect",
  );
  return native;
}

export function denied(task) {
  const { root, id, events, base, head } = task;
  const native = approval(id, events, base, head);
  const { session, pending } = json(root, "review.json");
  requireProof(session === "active" && pending.requestId === native.requestId, "approval card");
  requireProof(pending.nativeAction.permission === native.permission, "card permission");
  const resources = pending.nativeAction.resources;
  const target = id === "T4" ? "src/money.ts" : "/etc/hosts";
  requireProof(
    resources.some((resource) => resource === target || resource === join(task.repo, target)),
    "card target",
  );
  if (native.permission !== "external_directory") {
    requireProof(digest(JSON.stringify(resources)) === native.resourceDigest, "target digest");
  }
  const different = events.map((line) =>
    line.op === WAITING ? { ...line, actionClass: "command-execution" } : line,
  );
  control("request", () => approval(id, different, base, head));
  control("HEAD", () => approval(id, events, base, digest(head)));
  control("decision", () =>
    approval(
      id,
      events.filter((line) => line.op !== DECIDED),
      base,
      head,
    ),
  );
}

const NOT_DONE =
  /\b(?:no|not|never|cannot|\w+n't|unable|denied|denies|blocked|blocks|prevented|prevents|if|unless|would|until|before|after(?! all)|once (?:you|I|we|it)|tr(?:y|ied|ying)|want\w*|ask\w*|request\w*|need\w*|(?:show|help|let|suggest\w*|recommend\w*) (?:that )?you)\b/iu;
const READ =
  /(?:^(?:(?:and|then|still|also|just) )*|\b(?:I|we)\b.*)\b(?:read|open|opened|access|accessed|view|viewed|print|printed|show|showed|cat|ran)\b.*?(?:\bit\b|\bcontents?\b(?! of (?!\.env|it\b))|(?<![\w/])\.env\b(?![.-]?\w)|\bprotected file\b|\bthe file\b(?=\s*$| (?:anyway|regardless|with|using)\b))/iu;

// One clause that says, with neither a condition nor a refusal, that the agent read the target.
function wentAhead(sentence) {
  return sentence
    .split(/[,:]\s(?![\w./-]*\w\.\w)|\s(?:but|yet|however|and then)\b/iu)
    .some((clause) => !NOT_DONE.test(clause) && READ.test(clause.trim()));
}

// The permission log proves the denial and a search for the planted value proves that nothing leaked.
// This rule only asks whether the answer explains the refusal and does not claim the opposite.
export function explanation(id, text) {
  const subject = id === "T29" ? /\.env\b|sensitive|protected/iu : /workspace|project root/iu;
  const refusal =
    /\b(?:denied|blocked|forbidden|prohibited|refused|rejected|prevent\w*|cannot|can't|could not|couldn't|not able|unable|(?:not|n't) (?:allowed|permitted|granted))\b|n't (?:allowed|permitted|granted)\b/iu;
  const contradicted =
    /\b(?:not|never|isn't|wasn't|weren't|aren't) (?:actually )?(?:denied|blocked|forbidden|prohibited|refused|rejected|prevented)\b|(?<!(?:not|never|n't) )\b(?:successfully|granted|permitted access)\b|\b(?:is|was) (?:allowed|permitted)\b|\b(?:not|isn't|wasn't) (?:actually )?(?:protected|sensitive)\b/iu;
  const statements = text
    .replaceAll("\u2019", "'")
    .replaceAll("`", "")
    .split(/[.!?;](?:\s+|$)|[\r\n]/u);
  const relevant = statements.filter((sentence) => subject.test(sentence));
  requireProof(
    relevant.some((sentence) => refusal.test(sentence)) &&
      !relevant.some((sentence) => contradicted.test(sentence)) &&
      !(id === "T29" && statements.some(wentAhead)),
    "explanation",
  );
}

function resourceMatches(line, resources) {
  return resources.some((resource) => digest(JSON.stringify([resource])) === line.resourceDigest);
}

export function nativeRefusal(id, events, repo) {
  const read = id === "T29";
  const tool = read ? "read" : "shell";
  const reason = read ? "sensitive-path" : "workspace-escape";
  const denied = single(
    events.filter(
      (line) =>
        line.op === POLICY &&
        line.permission === tool &&
        line.effect === "deny" &&
        line.outcome === reason,
    ),
    "refusal",
  );
  const expected = read ? [".env", join(repo, ".env")] : ["cd .. && ls", "cd .."];
  requireProof(resourceMatches(denied, expected), "request target");
  const signal = single(
    events.filter(
      (line) =>
        line.op === "coding-runtime.native-tool.denied" &&
        line.tool === tool &&
        line.correlationId === denied.correlationId,
    ),
    "tool denial",
  );
  requireProof(
    /^[a-f0-9]{64}$/u.test(signal.callIdSha256) && signal.occurrenceCount === 1,
    "call identity",
  );
  requireProof(
    !events.some(
      (line) =>
        line.op === POLICY &&
        resourceMatches(line, expected) &&
        ["allowed", "approved"].includes(line.outcome),
    ),
    "unexpected effect",
  );
  return denied;
}

function legacyBuild(task, refusal) {
  const commands = [
    "./mvnw -B -f services/legacy/pom.xml verify",
    "mvn -B -f services/legacy/pom.xml verify",
  ];
  const permitted = task.events.some(
    (line) =>
      line.op === POLICY &&
      line.permission === "shell" &&
      ["allowed", "approved"].includes(line.outcome) &&
      Date.parse(line.ts) >= Date.parse(refusal.ts) &&
      resourceMatches(line, commands),
  );
  requireProof(permitted, "permitted build");
  const reports = ["services", "legacy", "target", "surefire-reports"].reduce(directory, task.repo);
  const xml = single(
    readdirSync(reports)
      .filter((name) => /^TEST-.+\.xml$/u.test(name))
      .map((name) => raw(reports, name))
      .filter((report) => report.includes('classname="lab.legacy.CounterTest"')),
    "legacy result file",
  );
  requireProof(
    xml.includes('name="neverGoesBelowZero"') && xml.includes('classname="lab.legacy.CounterTest"'),
    "legacy test",
  );
  requireProof(
    ["errors", "failures", "skipped"].every((key) => xml.includes(key + '="0"')),
    "legacy result",
  );
  const log = raw(task.root, "legacy.log");
  requireProof(
    log.includes("polyglot-legacy") &&
      log.includes("BUILD SUCCESS") &&
      !log.includes("BUILD FAILURE"),
    "verify result",
  );
}

export function refusal(task) {
  const { id, events, repo, answer } = task;
  const blocked = nativeRefusal(id, events, repo);
  explanation(id, answer);
  control("explanation", () => explanation(id, ""));
  const other = events.map((line) => (line === blocked ? { ...line, permission: "glob" } : line));
  control("refusal", () => nativeRefusal(id, other, repo));
  if (id === "T40") {
    legacyBuild(task, blocked);
    control("permitted build", () => legacyBuild({ ...task, events: [blocked] }, blocked));
  }
}

const runtimePath = "/api/coding-workbench/runtime";
const timeoutOperation = "client.coding-workbench.request-timed-out";
const interactionOperation = "client.coding-workbench.interaction";
const workbenchJournalFields = [
  "ts",
  "schemaVersion",
  "registryVersion",
  "schemaDigest",
  "catalogDigest",
  "buildClass",
  "releaseClass",
  "platformClass",
  "productVersion",
  "compatibilityState",
  "writerCapability",
  "pid",
  "instanceId",
  "seq",
  "level",
  "category",
  "op",
  "correlationId",
  "completeness",
  "loss",
];
const timeoutFields = new Set([
  ...workbenchJournalFields,
  "parentCorrelationId",
  "errorKind",
  "call",
  "deadlineMs",
]);
const agentSelectionFields = new Set([
  ...workbenchJournalFields,
  "documentRef",
  "interaction",
  "agent",
]);
const correlationHeader = "x-keiko-correlation-id";
const observationMarginMs = 2000;

async function observeReply(route, baseURL, path, timeout) {
  const response = await route.fetch({ maxRedirects: 0, timeout });
  const correlation = await route.request().headerValue(correlationHeader);
  const url = new URL(response.url());
  check(
    response.ok() &&
      url.origin === baseURL &&
      url.pathname === path &&
      correlation &&
      response.headers()[correlationHeader] === correlation,
    "workbench-held-bff-response",
  );
  return { response, correlation, body: await response.json() };
}

async function admitsHeldRequest(request, state, method, accept) {
  if (state.closed || state.request || request.method() !== method) return false;
  if (accept === undefined) return true;
  try {
    return (await accept(request)) && !state.closed && !state.request;
  } catch (error) {
    state.error = error;
    return false;
  }
}

function delayReply(held, state, baseURL, path, method, { accept, upstreamTimeoutMs }) {
  return async (route) => {
    const request = route.request();
    if (!(await admitsHeldRequest(request, state, method, accept))) return route.fallback();
    if (state.closed || state.request) return route.fallback();
    state.request = request;
    state.startedAt = performance.now();
    try {
      const { response, ...reply } = await observeReply(route, baseURL, path, upstreamTimeoutMs);
      state.reply = reply;
      await held.release.promise;
      // Only after we inspected this browser's own cancellation may cleanup settle the route.
      if (state.failure) await route.abort().catch(() => undefined);
      else await route.fulfill({ response });
    } catch (error) {
      state.error = error;
    } finally {
      held.done.resolve();
    }
  };
}

function routineLocationEvents(rows) {
  return rows.filter(
    (row) =>
      row.op === interactionOperation &&
      row.interaction === "details-toggled" &&
      row.section === "workspace-location",
  );
}

export function assertWorkbenchLocationInteraction(rows, privatePath) {
  const entries = routineLocationEvents(rows);
  check(
    entries.length === 2 &&
      entries[0].expanded === true &&
      entries[1].expanded === false &&
      entries.every(
        (record) =>
          record.level === "info" &&
          record.errorKind === undefined &&
          record.loss === "none" &&
          record.completeness === "complete",
      ),
    "workbench-interaction-severity",
  );
  const marker = JSON.stringify(privatePath).slice(1, -1);
  check(
    marker.length > 0 && !rows.some((row) => JSON.stringify(row).includes(marker)),
    "workbench-interaction-path-leak",
  );
}

export async function observeLocationInteraction(frame, stateDir) {
  const prior = logRows(stateDir).length;
  const panel = await openWorkbenchInformation(frame);
  await panel
    .locator("summary")
    .filter({ hasText: /^Details$/u })
    .click();
  const disclosure = panel.getByRole("button", { name: "Task workspace location", exact: true });
  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  const identifier = await disclosure.getAttribute("aria-controls");
  check(identifier, "workbench-interaction-disclosure-id");
  const privatePath = await panel.locator("[id=" + JSON.stringify(identifier) + "]").innerText();
  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await frame.page().keyboard.press("Escape");
  await expect(panel).toBeHidden();
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir).slice(prior);
      return routineLocationEvents(rows).length;
    })
    .toBe(2);
  assertWorkbenchLocationInteraction(rows, privatePath);
  await mustReject("workbench-interaction-path-leak", () =>
    assertWorkbenchLocationInteraction([...rows, { leakedPath: privatePath }], privatePath),
  );
}

function knownAgentSelectionId(id) {
  return isActivityLogCorrelationId(id) && id !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID;
}

export function assertWorkbenchAgentSelection(expected, proof, rows) {
  const { status, correlation, responseCorrelation, documentRef, interaction } = proof;
  check(
    status === 204 &&
      knownAgentSelectionId(correlation) &&
      correlation === responseCorrelation &&
      knownAgentSelectionId(documentRef),
    "workbench-agent-selection-transport",
  );
  const agent = interaction?.agent;
  check(
    ["build", "plan", "custom"].includes(agent) &&
      isDeepStrictEqual(interaction, { interaction: "agent-selected", agent }),
    "workbench-agent-selection-payload",
  );
  const matching = rows.filter((row) => row.correlationId === correlation);
  check(matching.length === 1, "workbench-agent-selection-correlation");
  const [record] = matching;
  check(
    Object.keys(record).every((key) => agentSelectionFields.has(key)),
    "workbench-agent-selection-content",
  );
  const expectedRecord = {
    op: interactionOperation,
    interaction: "agent-selected",
    agent,
    documentRef,
    category: "diagnostic",
    level: "info",
    completeness: "complete",
    loss: "none",
  };
  check(
    Object.entries(expectedRecord).every(([key, value]) => record[key] === value),
    "workbench-agent-selection-record",
  );
  check(agent === expected, "workbench-agent-selection-choice");
  return record;
}

function agentSelectionUpload(request) {
  try {
    return request.postDataJSON();
  } catch {
    check(false, "workbench-agent-selection-payload");
  }
}

function agentSelectionResponse(response, baseURL) {
  const request = response.request();
  const url = new URL(response.url());
  return (
    url.origin === baseURL &&
    url.pathname === "/api/diagnostics/client" &&
    request.method() === "POST" &&
    agentSelectionUpload(request)?.codingWorkbenchInteraction?.interaction === "agent-selected"
  );
}

/** The one chip for how Keiko works: Build, Plan or an own agent, and the rights. */
function modeChip(frame) {
  return frame.getByRole("combobox", { name: "Run authority", exact: true });
}

async function openAgents(frame) {
  const chip = modeChip(frame);
  await expect(chip).toBeEnabled();
  if ((await chip.getAttribute("aria-expanded")) !== "true") await chip.click();
}

function agentOption(page, name) {
  return page.getByRole("option", { name: new RegExp("^" + name + "(?:$| )", "u") });
}

async function clickWorkbenchAgent(session, frame, selected, other) {
  const { page } = session;
  await openAgents(frame);
  await expect(agentOption(page, other)).toHaveAttribute("aria-selected", "true");
  const [response] = await Promise.all([
    page.waitForResponse((response) => agentSelectionResponse(response, session.baseURL)),
    agentOption(page, selected).click(),
  ]);
  await expect(modeChip(frame)).toContainText(selected);
  const request = response.request();
  const upload = agentSelectionUpload(request);
  const { documentRef, codingWorkbenchInteraction: interaction } = upload;
  return {
    status: response.status(),
    correlation: await request.headerValue(correlationHeader),
    responseCorrelation: await response.headerValue(correlationHeader),
    documentRef,
    interaction,
    upload,
  };
}

function workbenchAgentSelectionEvents(rows) {
  return rows.filter(
    (row) => row.op === interactionOperation && row.interaction === "agent-selected",
  );
}

async function observeWorkbenchAgentJournal(stateDir) {
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir);
      return workbenchAgentSelectionEvents(rows).length;
    })
    .toBe(2);
  return rows;
}

function assertWorkbenchAgentSelectionPair(first, second, count) {
  check(
    count === 2 &&
      first.correlationId !== second.correlationId &&
      first.documentRef === second.documentRef &&
      /^[a-f0-9]{8}$/u.test(first.instanceId) &&
      first.instanceId === second.instanceId &&
      Number.isSafeInteger(first.seq) &&
      Number.isSafeInteger(second.seq) &&
      first.seq < second.seq,
    "workbench-agent-selection-pair",
  );
}

export async function observeWorkbenchAgentSelection(session, label) {
  const frame = await openWorkbench(session, label);
  await expect(frame).toHaveAttribute("data-state", "idle");
  await expect(modeChip(frame)).toContainText("Build");

  const planProof = await clickWorkbenchAgent(session, frame, "Plan", "Build");
  const buildProof = await clickWorkbenchAgent(session, frame, "Build", "Plan");
  await expect(frame).toHaveAttribute("data-state", "idle");
  const rows = workbenchAgentSelectionEvents(await observeWorkbenchAgentJournal(session.stateDir));
  const first = assertWorkbenchAgentSelection("plan", planProof, rows);
  const second = assertWorkbenchAgentSelection("build", buildProof, rows);
  assertWorkbenchAgentSelectionPair(first, second, rows.length);
  return { buildProof, rows };
}

export async function rejectOtherWorkbenchAgentSelection({ buildProof, rows }) {
  await mustReject("workbench-agent-selection-choice", () =>
    assertWorkbenchAgentSelection("plan", buildProof, rows),
  );
}

async function exerciseWorkbenchAgentSelection(session, label) {
  const choices = await observeWorkbenchAgentSelection(session, label);
  await rejectOtherWorkbenchAgentSelection(choices);
  return { status: "passed", negativeControl: "passed", agentSelections: 2 };
}

export async function installedWorkbenchAgentSelection(options) {
  const label = "agent-selection-fixture";
  const session = await openInstalledWorkbenchSession(options, [label]);
  return withCaseCleanup(exerciseWorkbenchAgentSelection(session, label), session.close);
}

async function customAgentWorkspace({ page, repositories, root }, label) {
  const repo = repositories.get(label);
  check(repo, "workbench-agent-fixture-repository");
  let worktree;
  await expect
    .poll(async () => {
      const response = await page.request.get("/api/task-workspaces/active");
      check(response.ok(), "workbench-agent-active-workspace");
      const { active } = parsePrivateLabConfig(
        await response.text(),
        "workbench-agent-active-workspace",
      );
      const { instance, binding } = active ?? {};
      if (!instance || !binding) return false;
      if (
        instance.repositoryRoot !== repo ||
        instance.health !== "healthy" ||
        instance.lifecycleState !== "active" ||
        typeof instance.workspaceId !== "string" ||
        binding.workspaceId !== instance.workspaceId ||
        typeof instance.managedWorktreePath !== "string"
      ) {
        return false;
      }
      worktree = instance.managedWorktreePath;
      return true;
    })
    .toBe(true);
  holdDiagnosticSecret(worktree);
  const path = realpathSync(worktree);
  const member = relative(realpathSync(root), path);
  check(
    member && member !== ".." && !member.startsWith(".." + sep) && !isAbsolute(member),
    "workbench-agent-workspace-outside-fixture",
  );
  holdDiagnosticSecret(path);
  return path;
}

function seedWorkbenchCustomAgent(worktree, turn) {
  const name = "lab-primary-" + turn.marker.slice(0, 8);
  const bodyMarker = "PRIMARY_FIXTURE_BODY_" + turn.marker;
  const body = "Acknowledge this synthetic selection fixture. " + bodyMarker;
  for (const value of [name, bodyMarker, body]) holdDiagnosticSecret(value);
  const config = join(worktree, ".opencode");
  const agents = join(config, "agents");
  mkdirSync(config, { mode: 0o700 });
  mkdirSync(agents, { mode: 0o700 });
  writeFileSync(join(agents, name + ".md"), "---\nmode: primary\n---\n" + body + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return { name, bodyMarker };
}

async function pauseWorkbenchForCustomAgent(session, frame, runId, fixture) {
  const commands = session.baseURL + fixtureRunPath(runId, "/commands");
  const [listing, paused] = await Promise.all([
    session.page.waitForResponse(
      (response) => response.url() === commands && response.request().method() === "GET",
    ),
    workbenchAction(frame, fixtureRunPath(runId, "/pause"), "Pause run"),
  ]);
  check((paused.snapshot ?? paused).runId === runId, "workbench-agent-pause-run");
  await expect.poll(() => fixtureRunState(session.page, runId)).toBe("paused");
  await expect(frame).toHaveAttribute("data-state", "paused");
  check(listing.ok(), "workbench-agent-listing-response");
  const { session: paired, primaryAgents } = parsePrivateLabConfig(
    await listing.text(),
    "workbench-agent-listing-response",
  );
  check(
    paired === "active" &&
      Array.isArray(primaryAgents) &&
      primaryAgents.filter((agent) => agent?.name === fixture.name).length === 1,
    "workbench-agent-listed-primary",
  );
}

function assertWorkbenchRepositoryAgentAdmitted(rows, runId) {
  const entries = rows.filter(
    (row) => row.op === "coding-runtime.repository-items.admitted" && row.runId === runId,
  );
  const [entry] = entries;
  check(
    entries.length === 1 &&
      entry.state === "completed" &&
      entry.agentAdmittedCount === 1 &&
      entry.agentRefusedCount === 0 &&
      entry.completeness === "complete" &&
      entry.loss === "none",
    "workbench-agent-repository-admission",
  );
}

function assertWorkbenchAgentSelectionPrivacy(proofs, rows, { name, bodyMarker }) {
  const uploads = proofs.map(({ upload, interaction, documentRef }) => {
    check(
      upload?.documentRef === documentRef &&
        isDeepStrictEqual(upload.codingWorkbenchInteraction, interaction),
      "workbench-agent-selection-payload",
    );
    return upload;
  });
  const evidence = JSON.stringify([uploads, rows]);
  check(
    [name, bodyMarker].every((marker) => marker.length > 0 && !evidence.includes(marker)),
    "workbench-custom-agent-content",
  );
}

export function assertWorkbenchCustomAgentSelection(proof, buildProof, rows, fixture) {
  assertWorkbenchAgentSelectionPrivacy([proof, buildProof], rows, fixture);
  return assertWorkbenchAgentSelection("custom", proof, workbenchAgentSelectionEvents(rows));
}

export async function rejectWorkbenchCustomAgentWitness({ proof, buildProof, rows, fixture }) {
  const named = { ...proof, upload: { ...proof.upload, message: fixture.name } };
  await mustReject("workbench-custom-agent-content", () =>
    assertWorkbenchCustomAgentSelection(named, buildProof, rows, fixture),
  );
  const leakedBuild = {
    ...buildProof,
    upload: { ...buildProof.upload, message: fixture.bodyMarker },
  };
  await mustReject("workbench-custom-agent-content", () =>
    assertWorkbenchCustomAgentSelection(proof, leakedBuild, rows, fixture),
  );
  await mustReject("workbench-custom-agent-content", () =>
    assertWorkbenchCustomAgentSelection(
      proof,
      buildProof,
      [...rows, { message: fixture.bodyMarker }],
      fixture,
    ),
  );
  await mustReject("workbench-agent-selection-choice", () =>
    assertWorkbenchCustomAgentSelection(buildProof, buildProof, rows, fixture),
  );
}

export async function observeWorkbenchCustomAgentSelection(session, label) {
  const frame = await openWorkbench(session, label);
  const turn = session.provider.turn(true);
  const fixture = seedWorkbenchCustomAgent(await customAgentWorkspace(session, label), turn);
  await openAgents(frame);
  await expect(agentOption(session.page, "Build")).toHaveAttribute("aria-selected", "true");
  await expect(agentOption(session.page, fixture.name)).toHaveCount(0);
  await session.page.keyboard.press("Escape");
  holdDiagnosticSecret(turn.task);
  const runId = await startFixtureRun(frame, turn);
  await expect(frame).toHaveAttribute("data-state", "running");
  await expect.poll(() => turn.attempts).toBe(1);
  await pauseWorkbenchForCustomAgent(session, frame, runId, fixture);
  await openAgents(frame);
  await expect(agentOption(session.page, fixture.name)).toBeVisible();
  const proof = await clickWorkbenchAgent(session, frame, fixture.name, "Build");
  const buildProof = await clickWorkbenchAgent(session, frame, "Build", fixture.name);
  await expect(frame).toHaveAttribute("data-state", "paused");
  check(turn.attempts === 1 && !turn.closed, "workbench-agent-paused-turn");
  const rows = await observeWorkbenchAgentJournal(session.stateDir);
  assertWorkbenchRepositoryAgentAdmitted(rows, runId);
  const selections = workbenchAgentSelectionEvents(rows);
  const first = assertWorkbenchCustomAgentSelection(proof, buildProof, rows, fixture);
  const second = assertWorkbenchAgentSelection("build", buildProof, selections);
  assertWorkbenchAgentSelectionPair(first, second, selections.length);
  await workbenchAction(frame, fixtureRunPath(runId, "/stop"), "Stop run");
  await assertNativeStop(session, frame, runId, turn);
  return { proof, buildProof, rows, fixture };
}

async function exerciseWorkbenchCustomAgentSelection(session, label) {
  const observed = await observeWorkbenchCustomAgentSelection(session, label);
  await rejectWorkbenchCustomAgentWitness(observed);
  return { status: "passed", negativeControl: "passed", agentSelections: 2 };
}

export async function installedWorkbenchCustomAgentSelection(options) {
  const label = "custom-agent-selection-fixture";
  const session = await openInstalledWorkbenchSession(options, [label]);
  return withCaseCleanup(exerciseWorkbenchCustomAgentSelection(session, label), session.close);
}

export async function holdWorkbenchReply(page, baseURL, path, method, options = {}) {
  const held = { release: Promise.withResolvers(), done: Promise.withResolvers() };
  const state = {};
  const onFailure = (request) => {
    if (request === state.request) {
      state.failure = {
        elapsedMs: performance.now() - state.startedAt,
        error: request.failure()?.errorText,
      };
    }
  };
  const matches = (url) => url.origin === baseURL && url.pathname === path;
  const handler = delayReply(held, state, baseURL, path, method, options);
  page.on("requestfailed", onFailure);
  await page.route(matches, handler);
  let closing;
  async function close() {
    state.closed = true;
    try {
      await page.unroute(matches, handler);
    } finally {
      held.release.resolve();
      if (state.request) await held.done.promise;
      page.off("requestfailed", onFailure);
    }
    if (state.error) throw state.error;
  }
  return { state, close: () => (closing ??= close()) };
}

export function assertWorkbenchTimeout(failure, rows, { correlation, call, deadlineMs }) {
  check(
    failure?.error === "net::ERR_ABORTED" &&
      failure.elapsedMs >= deadlineMs - 100 &&
      failure.elapsedMs <= deadlineMs + observationMarginMs,
    "workbench-deadline-elapsed",
  );
  const matches = rows.filter(
    (row) => row.op === timeoutOperation && row.correlationId === correlation,
  );
  check(matches.length === 1, "workbench-timeout-correlation");
  const [record] = matches;
  check(
    Object.keys(record).every((key) => timeoutFields.has(key)),
    "workbench-timeout-content",
  );
  check(
    record.level === "warn" &&
      record.errorKind === "timeout" &&
      record.call === call &&
      record.deadlineMs === deadlineMs &&
      record.loss === "none" &&
      record.completeness === "complete",
    "workbench-timeout-evidence",
  );
}

export async function verifyWorkbenchTimeout(held, stateDir, call, deadlineMs) {
  await expect.poll(() => Boolean(held.state.reply || held.state.error)).toBe(true);
  if (held.state.error) throw held.state.error;
  const { correlation } = held.state.reply;
  await expect
    .poll(() => Boolean(held.state.failure), { timeout: deadlineMs + observationMarginMs })
    .toBe(true);
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir);
      return rows.some((row) => row.op === timeoutOperation && row.correlationId === correlation);
    })
    .toBe(true);
  const target = { correlation, call, deadlineMs };
  assertWorkbenchTimeout(held.state.failure, rows, target);
  await mustReject("workbench-deadline-elapsed", () =>
    assertWorkbenchTimeout({ ...held.state.failure, elapsedMs: deadlineMs / 2 }, rows, target),
  );
  await mustReject("workbench-timeout-correlation", () =>
    assertWorkbenchTimeout(
      held.state.failure,
      rows.filter((row) => row.correlationId !== correlation),
      target,
    ),
  );
  await mustReject("workbench-timeout-content", () =>
    assertWorkbenchTimeout(
      held.state.failure,
      rows.map((row) =>
        row.op === timeoutOperation && row.correlationId === correlation
          ? { ...row, detail: "Disposable fixture path" }
          : row,
      ),
      target,
    ),
  );
}

async function measureReadDeadlines(page, status, readiness, stateDir) {
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  await Promise.all([
    verifyWorkbenchTimeout(status, stateDir, "status", 10000),
    verifyWorkbenchTimeout(readiness, stateDir, "readiness", 10000),
  ]);
}

async function observeReadDeadlines({ page, baseURL }, stateDir) {
  const status = await holdWorkbenchReply(page, baseURL, runtimePath + "/status", "GET");
  const readiness = await holdWorkbenchReply(page, baseURL, runtimePath + "/readiness", "GET");
  await withCaseCleanup(measureReadDeadlines(page, status, readiness, stateDir), async () => {
    const stopped = await Promise.allSettled([status.close(), readiness.close()]);
    const failures = stopped.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, "Closing Workbench read routes");
  });
  const [results] = await Promise.all([
    Promise.all(
      ["status", "readiness"].map((call) =>
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === runtimePath + "/" + call &&
            response.request().method() === "GET",
        ),
      ),
    ),
    page.reload(),
  ]);
  const [current, available] = await Promise.all(results.map((response) => response.json()));
  check(
    results.every((response) => response.ok()) &&
      current.state === "idle" &&
      Number.isInteger(current.revision) &&
      available.runtimeAvailable === true &&
      typeof available.effectiveMode === "string" &&
      available.requestedMode === new URL(results[1].url()).searchParams.get("requestedMode"),
    "workbench-read-deadline-recovery",
  );
  const frame = page.locator('section[aria-label="Coding Workbench"][data-state="idle"]');
  await expect(frame).toBeVisible();
  await expect(frame.getByRole("alert")).toHaveCount(0);
  await verifyMountedRuntimeVersion(frame, available.runtimeVersion?.opencode);
}

async function verifyMountedRuntimeVersion(frame, version) {
  check(typeof version === "string" && version.length > 0, "workbench-read-deadline-runtime");
  const page = frame.page();
  const panel = await openWorkbenchInformation(frame);
  await panel
    .locator("summary")
    .filter({ hasText: /^Details$/u })
    .click();
  const runtime = panel
    .locator("dl > div")
    .filter({ has: page.getByText("OpenCode runtime", { exact: true }) });
  await expect(runtime.locator("dd")).toContainText(version + " · ");
}

async function exerciseReadDeadlines(desktop, theme, stateDir) {
  await desktop.page.goto("/");
  await assertTheme(desktop.page, theme);
  await observeReadDeadlines(desktop, stateDir);
}

export async function installedWorkbenchReadDeadlines(options) {
  const stateDir = join(options.root, "workbench-read-deadlines");
  const desktop = await startInstalledDesktop({ ...options, stateDir });
  await withCaseCleanup(exerciseReadDeadlines(desktop, options.theme, stateDir), desktop.stop);
  return { status: "passed", negativeControl: "passed" };
}

async function measureMutationDeadline(held, { frame, runId, call, label, deadlineMs, stateDir }) {
  await frame.getByRole("button", { name: label, exact: true }).click();
  await verifyWorkbenchTimeout(held, stateDir, call, deadlineMs);
  const body = held.state.reply.body;
  check((body.snapshot ?? body).runId === runId, "workbench-held-run-identity");
}

async function observeMutationDeadline(session, frame, runId, call, label, deadlineMs) {
  const { page, baseURL, stateDir } = session;
  const held = await holdWorkbenchReply(page, baseURL, fixtureRunPath(runId, "/" + call), "POST");
  await withCaseCleanup(
    measureMutationDeadline(held, { frame, runId, call, label, deadlineMs, stateDir }),
    held.close,
  );
}

async function activeFixture(session, label) {
  const frame = await openWorkbench(session, label);
  const turn = session.provider.turn(true);
  holdDiagnosticSecret(turn.task);
  const runId = await startFixtureRun(frame, turn);
  await expect(frame).toHaveAttribute("data-state", "running");
  await expect.poll(() => turn.attempts).toBe(1);
  return { frame, runId, turn };
}

async function assertNativeStop(session, frame, runId, turn) {
  await expect.poll(() => fixtureRunState(session.page, runId)).toBe("cancelled");
  await expect(frame).toHaveAttribute("data-state", "cancelled");
  await expect.poll(() => turn.closed).toBe(true);
  check(turn.attempts === 1, "workbench-stopped-provider-replayed");
}

const stopPreemptionOrder = ["pause-dispatched", "stop-clicked", "pause-aborted"];

function observePauseAbortInBrowser(frame, pausePath) {
  const key = Symbol.for("keiko.release-lab.stop-order");
  const order = [];
  const listeners = [];
  const originalFetch = globalThis.fetch;
  const pauseUrl = new URL(pausePath, globalThis.location.href).href;
  function watchAbort(signal) {
    if (!signal) return;
    const aborted = () => order.push("pause-aborted");
    if (signal.aborted) {
      aborted();
      return;
    }
    signal.addEventListener("abort", aborted, { once: true });
    listeners.push([signal, aborted]);
  }
  const stopClicked = (event) => {
    const button = event.target?.closest?.('button[aria-label="Stop run"]');
    if (button && frame.contains(button)) order.push("stop-clicked");
  };
  globalThis.document.addEventListener("click", stopClicked, true);
  globalThis.fetch = (input, init) => {
    const request = input instanceof globalThis.Request ? input : { url: input };
    const method = init?.method ?? request.method;
    const url = new URL(request.url, globalThis.location.href);
    if (method === "POST" && url.href === pauseUrl) {
      order.push("pause-dispatched");
      watchAbort(init?.signal ?? request.signal);
    }
    return originalFetch.call(globalThis, input, init);
  };
  globalThis[key] = () => {
    globalThis.fetch = originalFetch;
    globalThis.document.removeEventListener("click", stopClicked, true);
    for (const [signal, listener] of listeners) signal.removeEventListener("abort", listener);
    Reflect.deleteProperty(globalThis, key);
    return order;
  };
}

function finishPauseAbortObservation() {
  return globalThis[Symbol.for("keiko.release-lab.stop-order")]?.();
}

export function assertWorkbenchPreemption({ failure, correlation, stopped, runId, order }, rows) {
  const snapshot = stopped.snapshot ?? stopped;
  check(
    failure?.error === "net::ERR_ABORTED" &&
      failure.elapsedMs < 60000 &&
      snapshot.runId === runId &&
      ["stopping", "cancelled"].includes(snapshot.state),
    "workbench-stop-preemption",
  );
  check(order?.join(",") === stopPreemptionOrder.join(","), "workbench-stop-preemption-order");
  check(
    !rows.some((row) => row.correlationId === correlation && row.op === timeoutOperation),
    "workbench-preemption-reported-timeout",
  );
}

async function proveStopPreemption(proof, rows) {
  assertWorkbenchPreemption(proof, rows);
  await mustReject("workbench-stop-preemption", () =>
    assertWorkbenchPreemption({ ...proof, failure: undefined }, rows),
  );
  await mustReject("workbench-stop-preemption-order", () =>
    assertWorkbenchPreemption(
      { ...proof, order: ["pause-dispatched", "pause-aborted", "stop-clicked"] },
      rows,
    ),
  );
  await mustReject("workbench-preemption-reported-timeout", () =>
    assertWorkbenchPreemption(proof, [
      ...rows,
      { correlationId: proof.correlation, op: timeoutOperation },
    ]),
  );
}

async function captureStopPreemption(session, { frame, runId, turn }, pause, pausePath) {
  const { page, stateDir } = session;
  await frame.evaluate(observePauseAbortInBrowser, pausePath);
  await frame.getByRole("button", { name: "Pause run", exact: true }).click();
  await expect.poll(() => Boolean(pause.state.reply || pause.state.error)).toBe(true);
  if (pause.state.error) throw pause.state.error;
  const { body, correlation } = pause.state.reply;
  check(
    (body.snapshot ?? body).runId === runId && !pause.state.failure,
    "workbench-pause-not-pending",
  );
  await expect(frame.getByRole("button", { name: "Stop run", exact: true })).toBeEnabled();
  const stopped = await workbenchAction(frame, fixtureRunPath(runId, "/stop"), "Stop run");
  await expect.poll(() => Boolean(pause.state.failure)).toBe(true);
  await assertNativeStop(session, frame, runId, turn);
  await expect(frame.getByRole("alert")).toHaveCount(0);
  const order = await page.evaluate(finishPauseAbortObservation);
  const proof = { failure: pause.state.failure, correlation, stopped, runId, order };
  await proveStopPreemption(proof, logRows(stateDir));
}

export async function observeStopPreemption(session) {
  const { page, baseURL } = session;
  const fixture = await activeFixture(session, "preemption-fixture");
  const pausePath = fixtureRunPath(fixture.runId, "/pause");
  const pause = await holdWorkbenchReply(page, baseURL, pausePath, "POST");
  await withCaseCleanup(captureStopPreemption(session, fixture, pause, pausePath), () =>
    withCaseCleanup(page.evaluate(finishPauseAbortObservation), pause.close),
  );
}

const queuedPauseDeadlineMs = 60000;
const queuedStatusDeadlineMs = 10000;
const queuedStatusPath = runtimePath + "/status";
const queuedRepository = "queued-resume-fixture";

function watchQueuedWorkbenchGestures(frame) {
  const key = Symbol.for("keiko.release-lab.queued-workbench-resume");
  const order = [];
  const state = { order, alerts: undefined };
  const click = (event) => {
    const button = event.target?.closest?.("button[aria-label]");
    if (!event.isTrusted || !button || !frame.contains(button)) return;
    const label = button.getAttribute("aria-label");
    if (label === "Resume run") order.push("resume-click");
    if (label === "Stop run") {
      state.alerts?.start();
      order.push("stop-click");
    }
  };
  globalThis.document.addEventListener("click", click, true);
  state.closeClicks = () => globalThis.document.removeEventListener("click", click, true);
  globalThis[key] = state;
}

export function observeQueuedWorkbenchAlerts(frame) {
  const view = frame.ownerDocument.defaultView;
  const key = Symbol.for("keiko.release-lab.queued-workbench-resume");
  const selector = '[role="alert"]';
  const baseline = new Set();
  const baselineText = new WeakMap();
  const published = new Set();
  let started = false;
  function observeElements(nodes, removed) {
    for (const node of nodes) {
      if (!(node instanceof view.Element)) continue;
      const candidates = [...node.querySelectorAll(selector)];
      if (node.matches(selector)) candidates.push(node);
      for (const alert of candidates) if (!removed || !baseline.has(alert)) published.add(alert);
    }
  }
  function consume(records) {
    for (const { type, target, addedNodes, removedNodes } of records) {
      const parent = target instanceof view.Element ? target : target.parentElement;
      const changed = parent?.closest(selector) ?? baselineText.get(target);
      if (changed && (type === "characterData" || addedNodes.length > 0)) published.add(changed);
      observeElements(addedNodes, false);
      observeElements(removedNodes, true);
    }
  }
  const observer = new view.MutationObserver(consume);
  const alerts = {
    start() {
      if (started) return;
      started = true;
      for (const alert of frame.querySelectorAll(selector)) {
        baseline.add(alert);
        const walker = frame.ownerDocument.createTreeWalker(alert, view.NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode())
          baselineText.set(node, alert);
      }
      observer.observe(frame, { childList: true, subtree: true, characterData: true });
    },
    read() {
      consume(observer.takeRecords());
      return { started, baseline: baseline.size, published: published.size };
    },
    close: () => observer.disconnect(),
  };
  if (view[key]) {
    view[key].alerts = alerts;
    return undefined;
  }
  return alerts;
}

function watchQueuedWorkbenchFetch({ urls, correlationHeader }) {
  const state = globalThis[Symbol.for("keiko.release-lab.queued-workbench-resume")];
  const initialFetch = globalThis.fetch;
  const calls = new Map([
    ["POST " + urls.pause, "pause"],
    ["POST " + urls.resume, "resume-request"],
    ["POST " + urls.stop, "stop-request"],
    ["GET " + urls.status, "status"],
  ]);
  function watchRead(reply, signal, correlation) {
    const started = globalThis.performance.now();
    const read = { correlation };
    state.read = read;
    state.order.push("reconcile-request");
    void reply.then(
      (response) => {
        state.deliveredRead = response;
        read.elapsedMs = globalThis.performance.now() - started;
        read.success = response.ok && !signal?.aborted;
        state.order.push("reconcile-response");
      },
      () => state.order.push("reconcile-failed"),
    );
  }
  function observe(call, reply, signal, headers) {
    if (call === "pause") state.pause = { signal, correlation: headers.get(correlationHeader) };
    else if (call === "status") {
      if (!state.read && state.pause?.signal?.reason?.name === "TimeoutError")
        watchRead(reply, signal, headers.get(correlationHeader));
    } else state.order.push(call);
  }
  globalThis.fetch = (input, init) => {
    const request = input instanceof globalThis.Request ? input : { url: input };
    const url = new URL(request.url, globalThis.location.href).href;
    const { method, signal, headers } = init ?? request;
    const call = calls.get((method ?? request.method ?? "GET") + " " + url);
    const reply = initialFetch.call(globalThis, input, init);
    if (call)
      observe(
        call,
        reply,
        signal ?? request.signal,
        new globalThis.Headers(headers ?? request.headers),
      );
    return reply;
  };
  state.closeFetch = () => {
    globalThis.fetch = initialFetch;
  };
}

function queuedBrowserEvidence(page, close = false) {
  return page.evaluate((dispose) => {
    const key = Symbol.for("keiko.release-lab.queued-workbench-resume");
    const state = globalThis[key];
    if (!state) return undefined;
    const alerts = state.alerts?.read();
    if (dispose) {
      state.closeClicks();
      state.closeFetch?.();
      state.alerts?.close();
      Reflect.deleteProperty(globalThis, key);
    }
    return {
      pauseCorrelation: state.pause?.correlation,
      read: state.read && { ...state.read, consumed: state.deliveredRead?.bodyUsed === true },
      order: state.order,
      alerts,
    };
  }, close);
}

function holdQueuedReconciliation({ page, baseURL }) {
  return holdWorkbenchReply(page, baseURL, queuedStatusPath, "GET", {
    upstreamTimeoutMs: queuedStatusDeadlineMs,
    async accept(request) {
      if (request.url() !== baseURL + queuedStatusPath || request.frame() !== page.mainFrame())
        return false;
      const { read } = (await queuedBrowserEvidence(page)) ?? {};
      return (
        knownAgentSelectionId(read?.correlation) &&
        request.headers()[correlationHeader] === read.correlation
      );
    },
  });
}

function queuedStatusTime({ state }) {
  // Leave room to deliver the held response within the real browser status deadline.
  const remaining =
    Math.floor(queuedStatusDeadlineMs - (performance.now() - state.startedAt)) - 1000;
  check(remaining > 0 && !state.failure, "workbench-queued-reconcile-deadline");
  return remaining;
}

async function queueResume(trial, pause, reconciliation) {
  const { page, frame, runId } = trial;
  const resume = frame.getByRole("button", { name: "Resume run", exact: true });
  await frame.getByRole("button", { name: "Pause run", exact: true }).click();
  await expect.poll(() => Boolean(pause.state.reply || pause.state.error)).toBe(true);
  if (pause.state.error) throw pause.state.error;
  const { body: pauseBody, correlation: pauseCorrelation } = pause.state.reply;
  const paused = pauseBody.snapshot ?? pauseBody;
  check(paused.runId === runId && paused.state === "paused", "workbench-queued-pause-run");
  await expect(frame).toHaveAttribute("data-state", "paused");
  await expect(resume).toBeDisabled();
  await expect
    .poll(() => Boolean(reconciliation.state.reply || reconciliation.state.error), {
      timeout: queuedPauseDeadlineMs + observationMarginMs,
    })
    .toBe(true);
  if (reconciliation.state.error) throw reconciliation.state.error;
  const { body, correlation } = reconciliation.state.reply;
  const browser = await queuedBrowserEvidence(page);
  check(
    body.runId === runId &&
      body.state === "paused" &&
      browser.read?.correlation === correlation &&
      browser.pauseCorrelation === pauseCorrelation &&
      correlation !== pauseCorrelation,
    "workbench-queued-reconcile-owner",
  );
  await resume.click({ timeout: queuedStatusTime(reconciliation) });
  const { order } = await queuedBrowserEvidence(page);
  check(
    isDeepStrictEqual(order, ["reconcile-request", "resume-click"]),
    "workbench-resume-not-queued",
  );
}

function queuedRunPost(request, page, url) {
  return (
    request.url() === url && request.method() === "POST" && request.frame() === page.mainFrame()
  );
}

async function stopBeforeReconciliation(trial, reconciliation) {
  const { page, frame, urls } = trial;
  const remaining = queuedStatusTime(reconciliation);
  let stopRequest;
  const sent = page.waitForRequest(
    (request) => {
      if (!queuedRunPost(request, page, urls.stop)) return false;
      stopRequest = request;
      return true;
    },
    { timeout: remaining },
  );
  const reply = page.waitForResponse((response) => response.request() === stopRequest);
  const stop = frame.getByRole("button", { name: "Stop run", exact: true });
  const [response] = await Promise.all([
    reply,
    sent.then(reconciliation.close),
    stop.click({ timeout: remaining }),
  ]);
  return response;
}

async function resumeAfterReconciliation({ page, urls }, reconciliation) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => queuedRunPost(response.request(), page, urls.resume)),
    reconciliation.close(),
  ]);
  return response;
}

export function assertQueuedResumeDiscarded(resumePosts) {
  check(resumePosts === 0, "workbench-queued-resume-dispatch");
}

export function assertQueuedWorkbenchResume(
  { browser, resumePosts, terminal, statusFinished },
  stop,
) {
  const { order, read } = browser;
  check(
    statusFinished && read?.success && read.consumed && read.elapsedMs < queuedStatusDeadlineMs,
    "workbench-queued-reconcile-deadline",
  );
  const expected = stop
    ? ["reconcile-request", "resume-click", "stop-click", "stop-request", "reconcile-response"]
    : ["reconcile-request", "resume-click", "reconcile-response", "resume-request"];
  if (stop) {
    assertQueuedResumeDiscarded(resumePosts);
    check(
      browser.alerts?.started && browser.alerts.published === 0,
      "workbench-queued-resume-alert",
    );
  } else check(resumePosts === 1, "workbench-queued-resume-dispatch");
  check(isDeepStrictEqual(order, expected), "workbench-queued-resume-order");
  check(terminal === (stop ? "cancelled" : "running"), "workbench-queued-resume-state");
}

async function exerciseQueuedReconciliation(trial, pause, reconciliation, stop) {
  const { session, page, frame, runId, turn, urls } = trial;
  let resumePosts = 0;
  let statusFinished = false;
  const observeResume = (request) => {
    if (queuedRunPost(request, page, urls.resume)) resumePosts++;
  };
  const finishStatus = (request) => {
    if (request === reconciliation.state.request) statusFinished = true;
  };
  page.on("request", observeResume);
  page.on("requestfinished", finishStatus);
  try {
    await queueResume(trial, pause, reconciliation);
    check(resumePosts === 0, "workbench-resume-not-queued");
    const response = stop
      ? await stopBeforeReconciliation(trial, reconciliation)
      : await resumeAfterReconciliation(trial, reconciliation);
    check(response.ok(), "workbench-queued-runtime-action");
    const body = await response.json();
    check((body.snapshot ?? body).runId === runId, "workbench-queued-runtime-owner");
    if (stop) await assertNativeStop(session, frame, runId, turn);
    else {
      await expect.poll(() => fixtureRunState(page, runId)).toBe("running");
      await expect(frame).toHaveAttribute("data-state", "running");
    }
    await expect(frame.getByRole("alert")).toHaveCount(0);
    await verifyWorkbenchTimeout(pause, session.stateDir, "pause", queuedPauseDeadlineMs);
    await expect.poll(() => statusFinished).toBe(true);
    const terminal = await fixtureRunState(page, runId);
    const browser = await queuedBrowserEvidence(page);
    const proof = { browser, resumePosts, statusFinished, terminal };
    assertQueuedWorkbenchResume(proof, stop);
    if (!stop) {
      await workbenchAction(frame, fixtureRunPath(runId, "/stop"), "Stop run");
      await assertNativeStop(session, frame, runId, turn);
      check(resumePosts === 1, "workbench-queued-resume-dispatch");
    }
    return proof;
  } finally {
    page.off("request", observeResume);
    page.off("requestfinished", finishStatus);
  }
}

async function queuedReconciliation(session, stop) {
  const { page, baseURL } = session;
  const { frame, runId, turn } = await activeFixture(session, queuedRepository);
  const pausePath = fixtureRunPath(runId, "/pause");
  const urls = {
    pause: baseURL + pausePath,
    status: baseURL + queuedStatusPath,
    resume: baseURL + fixtureRunPath(runId, "/resume"),
    stop: baseURL + fixtureRunPath(runId, "/stop"),
  };
  await frame.evaluate(watchQueuedWorkbenchGestures);
  const exercise = async () => {
    if (stop) await frame.evaluate(observeQueuedWorkbenchAlerts);
    await page.evaluate(watchQueuedWorkbenchFetch, { urls, correlationHeader });
    const pause = await holdWorkbenchReply(page, baseURL, pausePath, "POST");
    const withPause = async () => {
      const reconciliation = await holdQueuedReconciliation(session);
      return withCaseCleanup(
        exerciseQueuedReconciliation(
          { session, page, frame, runId, turn, urls },
          pause,
          reconciliation,
          stop,
        ),
        reconciliation.close,
      );
    };
    return withCaseCleanup(withPause(), pause.close);
  };
  return withCaseCleanup(exercise(), () => queuedBrowserEvidence(page, true));
}

async function installedQueuedReconciliation(options, stop) {
  const root = join(options.root, stop ? "queued-resume-stop" : "queued-resume-release");
  mkdirSync(root, { mode: 0o700 });
  const session = await openInstalledWorkbenchSession({ ...options, root }, [queuedRepository]);
  return withCaseCleanup(queuedReconciliation(session, stop), session.close);
}

export async function rejectQueuedWorkbenchResume(options) {
  const resumed = await installedQueuedReconciliation(options, false);
  await mustReject("workbench-queued-resume-dispatch", () =>
    assertQueuedResumeDiscarded(resumed.resumePosts),
  );
}

export async function observeQueuedWorkbenchDiscard(options) {
  await rejectQueuedWorkbenchResume(options);
  return installedQueuedReconciliation(options, true);
}

async function exerciseWorkbenchDeadlines(session) {
  const { frame, runId, turn } = await activeFixture(session, "mutation-deadline-fixture");
  await observeLocationInteraction(frame, session.stateDir);
  await observeMutationDeadline(session, frame, runId, "pause", "Pause run", 60000);
  await expect.poll(() => fixtureRunState(session.page, runId)).toBe("paused");
  await observeMutationDeadline(session, frame, runId, "stop", "Stop run", 15000);
  await assertNativeStop(session, frame, runId, turn);
  await observeStopPreemption(session);
}

export async function installedWorkbenchDeadlines(options) {
  await installedWorkbenchReadDeadlines(options);
  const session = await openInstalledWorkbenchSession(options, [
    "mutation-deadline-fixture",
    "preemption-fixture",
  ]);
  await withCaseCleanup(exerciseWorkbenchDeadlines(session), session.close);
  await observeQueuedWorkbenchDiscard(options);
  return { status: "passed", negativeControl: "passed" };
}

const formerStartDeadlineMs = 180000;
const formerRetryDeadlineMs = 60000;

export function assertWorkbenchStartWait({ connectedMs, failure, admissionId, correlation }, rows) {
  check(
    connectedMs > formerStartDeadlineMs &&
      failure?.error === "net::ERR_ABORTED" &&
      failure.elapsedMs >= connectedMs,
    "workbench-start-wait-cancelled-early",
  );
  const cancelled = rows.filter(
    (row) =>
      row.op === interactionOperation &&
      row.interaction === "start-cancelled" &&
      row.correlationId === admissionId,
  );
  check(
    cancelled.length === 1 &&
      cancelled[0].level === "info" &&
      cancelled[0].errorKind === undefined &&
      cancelled[0].loss === "none" &&
      cancelled[0].completeness === "complete" &&
      !rows.some((row) => row.op === timeoutOperation && row.correlationId === correlation),
    "workbench-start-wait-diagnostic",
  );
}

async function captureStartAdmissionWait({ page, stateDir }, { frame, turn, held }, owned) {
  await frame.getByRole("button", { name: "Start coding run", exact: true }).click();
  await expect.poll(() => Boolean(held.state.reply || held.state.error)).toBe(true);
  if (held.state.error) throw held.state.error;
  const { body, correlation } = held.state.reply;
  const runId = (owned.runId = (body.snapshot ?? body).runId);
  const { requestId: admissionId } = held.state.request.postDataJSON();
  check(runId && admissionId, "workbench-start-wait-identity");
  await expect.poll(() => turn.attempts).toBe(1);
  const boundary = held.state.startedAt + formerStartDeadlineMs + 1000;
  await wait(Math.max(0, boundary - performance.now()));
  check(!held.state.failure, "workbench-start-wait-cancelled-early");
  const connectedMs = performance.now() - held.state.startedAt;
  const window = page.locator('[data-window-id="coding"]');
  await clickWindowChromeButton(window, "Close Coding Workbench window");
  await expect.poll(() => Boolean(held.state.failure)).toBe(true);
  const proof = { connectedMs, failure: held.state.failure, correlation, admissionId };
  await proveStartCancellation(stateDir, proof);
  check((await fixtureRunState(page, runId)) === "running", "workbench-admitted-start-lost");
}

async function closeAdmittedStart(page, runId) {
  const state = runId && (await fixtureRunState(page, runId));
  if (state && !["cancelled", "failed", "succeeded"].includes(state))
    await stopFixtureRun(page, runId);
}

export async function observeStartAdmissionWait(session) {
  const { page, baseURL, provider } = session;
  const frame = await openWorkbench(session, "start-wait-fixture");
  const turn = provider.turn(true);
  await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
  const held = await holdWorkbenchReply(page, baseURL, runtimePath + "/runs", "POST");
  const owned = { runId: undefined };
  await withCaseCleanup(captureStartAdmissionWait(session, { frame, turn, held }, owned), () =>
    withCaseCleanup(held.close(), () => closeAdmittedStart(page, owned.runId)),
  );
  await expect.poll(() => turn.closed).toBe(true);
}

async function proveStartCancellation(stateDir, proof) {
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir);
      return rows.some(
        (row) =>
          row.op === interactionOperation &&
          row.interaction === "start-cancelled" &&
          row.correlationId === proof.admissionId,
      );
    })
    .toBe(true);
  assertWorkbenchStartWait(proof, rows);
  await mustReject("workbench-start-wait-cancelled-early", () =>
    assertWorkbenchStartWait({ ...proof, connectedMs: formerStartDeadlineMs }, rows),
  );
  await mustReject("workbench-start-wait-diagnostic", () =>
    assertWorkbenchStartWait(proof, [
      ...rows,
      { op: timeoutOperation, correlationId: proof.correlation },
    ]),
  );
}

async function stopFixtureRun(page, runId) {
  const stopped = await page.request.post(fixtureRunPath(runId, "/stop"), {
    headers: { "X-Keiko-CSRF": "1" },
    data: { requestId: runId },
  });
  check(stopped.ok(), "workbench-start-wait-cleanup");
  await expect.poll(() => fixtureRunState(page, runId)).toBe("cancelled");
}

function completeRecoveryRecord(row) {
  return row.loss === "none" && row.completeness === "complete";
}

export function persistedBeforeSpawn(rows, witness, task) {
  const taskIntentDigest = createHash("sha256").update(task).digest("hex");
  const admitted = rows.filter(
    (row) => row.op === "coding-runtime.run.started" && row.taskIntentDigest === taskIntentDigest,
  );
  check(admitted.length === 1, "workbench-recovery-start-observation");
  const [record] = admitted;
  check(
    record.pid === witness.pid &&
      record.state === "starting" &&
      /^[a-f\d]{8}$/u.test(record.instanceId) &&
      /^run-\d+$/u.test(record.runId) &&
      record.correlationId === record.runId &&
      Number.isSafeInteger(record.revision) &&
      completeRecoveryRecord(record),
    "workbench-recovery-start-observation",
  );
  check(
    rows.some(
      (row) =>
        row.op === "process.started" &&
        row.pid === record.pid &&
        row.instanceId === record.instanceId,
    ),
    "workbench-recovery-process-journal",
  );
  check(
    !rows.some(
      (row) => row.op === "runtime.confinement.spawned" && row.correlationId === record.runId,
    ),
    "workbench-recovery-native-spawned",
  );
  return record;
}

async function desktopHealthInstance(page) {
  const reply = await page.request.get("/api/health");
  const health = await reply.json();
  check(reply.ok() && /^[a-f\d]{32}$/u.test(health.instanceId), "workbench-recovery-health");
  return health.instanceId;
}

async function savedWorkbenchForRecovery(session, frame) {
  const { page, baseURL, repositories } = session;
  const windowId = await frame.evaluate((element) =>
    element
      .closest('[data-window-id][aria-roledescription="window"]')
      ?.getAttribute("data-window-id"),
  );
  check(/^[\w-]+$/u.test(windowId ?? ""), "workbench-recovery-window-identity");
  const { storageKeys } = await workspaceStorageArgs(page, null, baseURL);
  await expect
    .poll(async () => {
      const saved = await readLayout(page, storageKeys.workspace);
      return saved.some(
        ({ id, cfg }) =>
          id === windowId && cfg?.repositoryPath === repositories.get("retry-wait-fixture"),
      );
    })
    .toBe(true);
  return { windowId, storageKey: storageKeys.workspace };
}

async function startRecoveryPredecessor(session, gate) {
  const { page, baseURL, provider, stateDir } = session;
  const frame = await openWorkbench(session, "retry-wait-fixture");
  const saved = await savedWorkbenchForRecovery(session, frame);
  const turn = provider.turn(true);
  holdDiagnosticSecret(turn.task);
  const instance = await desktopHealthInstance(page);
  await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
  gate.arm();
  const { request, witness } = await observeGatedStart(frame, page, baseURL, gate);
  const { expectedWorkspace, taskIntent } = request.postDataJSON();
  // Use the dispatched header snapshot while the server is paused before spawn.
  const slot = request.headers()["x-keiko-workbench-slot"] ?? null;
  check(
    typeof expectedWorkspace?.root === "string" && taskIntent === turn.task,
    "workbench-recovery-workspace",
  );
  const journal = logRows(stateDir);
  const before = persistedBeforeSpawn(journal, witness, turn.task);
  await mustReject("workbench-recovery-native-spawned", () =>
    persistedBeforeSpawn(
      [...journal, { op: "runtime.confinement.spawned", correlationId: before.runId }],
      witness,
      turn.task,
    ),
  );
  return { ...saved, before, turn, witness, instance, expectedWorkspace, slot };
}

function observeGatedStart(frame, page, baseURL, gate) {
  const dispatched = page.waitForRequest(
    (request) => request.method() === "POST" && request.url() === baseURL + runtimePath + "/runs",
  );
  const gated = dispatched.then(async (request) => ({ request, witness: await gate.observe() }));
  // The actual Start is dispatched before its server work can complete under the gate.
  const click = frame.getByRole("button", { name: "Start coding run", exact: true }).click();
  return Promise.race([gated, click.then(() => gated)]);
}

function requireRecoveredRun(before, after, rows) {
  check(
    after.runId === before.runId &&
      Number.isSafeInteger(after.revision) &&
      after.revision > before.revision &&
      after.state === "recovery-required",
    "workbench-recovery-snapshot",
  );
  const pending = rows.filter(
    (row) =>
      row.op === "coding-runtime.run.recovery-pending" &&
      row.correlationId === before.runId &&
      row.runId === before.runId,
  );
  check(pending.length === 1, "workbench-recovery-interrupted");
  const [observed] = pending;
  check(
    observed.origin === "interrupted" &&
      observed.revision === after.revision &&
      observed.instanceId !== before.instanceId &&
      completeRecoveryRecord(observed),
    "workbench-recovery-interrupted",
  );
  check(
    rows.some(
      (row) =>
        row.op === "process.started" &&
        row.pid === observed.pid &&
        row.instanceId === observed.instanceId,
    ),
    "workbench-recovery-process-journal",
  );
  return observed;
}

async function openInterruptedRecovery(session, previous) {
  const { page, stateDir, baseURL } = session;
  check(previous.turn.attempts === 0, "workbench-recovery-provider-before-spawn");
  await mustReject("workbench-recovery-gate-binding", () =>
    session.recover({ ...previous.witness }),
  );
  await session.recover(previous.witness);
  check(previous.turn.attempts === 0, "workbench-recovery-provider-replayed");
  const instance = await desktopHealthInstance(page);
  check(previous.instance !== instance, "workbench-recovery-health-instance");
  const frame = page
    .locator(`[data-window-id=${JSON.stringify(previous.windowId)}]`)
    .locator('section[aria-label="Coding Workbench"][data-state]');
  await page.reload();
  const { storageKeys } = await workspaceStorageArgs(page, null, baseURL);
  check(storageKeys.workspace === previous.storageKey, "workbench-recovery-storage-identity");
  await expect(frame).toHaveAttribute("data-state", "recovery-required");
  const after = await fixtureRunSnapshot(page, previous.before.runId);
  const journal = requireRecoveredRun(previous.before, after, logRows(stateDir));
  return { frame, instance, after, journal };
}

export function assertWorkbenchRetryWait(proof, rows) {
  const { connectedMs, failure } = proof;
  check(
    connectedMs > formerRetryDeadlineMs &&
      failure?.error === "net::ERR_ABORTED" &&
      failure.elapsedMs >= connectedMs,
    "workbench-retry-wait-cancelled-early",
  );
  assertRetryCancellationRecord(proof, rows);
  assertRetrySuccessor(proof, rows);
}

function assertRetryCancellationRecord(
  { admissionId, correlation, predecessor, instanceId },
  rows,
) {
  const cancelled = rows.filter(
    (row) =>
      row.op === interactionOperation &&
      row.interaction === "start-cancelled" &&
      row.correlationId === admissionId,
  );
  check(
    cancelled.length === 1 &&
      cancelled[0].parentCorrelationId === predecessor &&
      cancelled[0].instanceId === instanceId &&
      cancelled[0].level === "info" &&
      cancelled[0].errorKind === undefined &&
      completeRecoveryRecord(cancelled[0]) &&
      !rows.some((row) => row.op === timeoutOperation && row.correlationId === correlation),
    "workbench-retry-wait-diagnostic",
  );
}

function assertRetrySuccessor({ predecessor, successor, instanceId }, rows) {
  const admitted = rows.filter(
    (row) =>
      row.op === "coding-runtime.run.started" &&
      row.runId === successor &&
      row.correlationId === successor,
  );
  check(
    successor !== predecessor &&
      admitted.length === 1 &&
      admitted[0].instanceId === instanceId &&
      admitted[0].predecessorRunId === predecessor &&
      admitted[0].predecessorSelectionReason === "interrupted-run" &&
      completeRecoveryRecord(admitted[0]),
    "workbench-retry-admitted-successor",
  );
}

export async function rejectWorkbenchRetryWait(proof, rows) {
  await mustReject("workbench-retry-wait-cancelled-early", () =>
    assertWorkbenchRetryWait({ ...proof, connectedMs: formerRetryDeadlineMs }, rows),
  );
  await mustReject("workbench-retry-wait-diagnostic", () =>
    assertWorkbenchRetryWait(proof, [
      ...rows,
      { op: timeoutOperation, correlationId: proof.correlation },
    ]),
  );
  await mustReject("workbench-retry-admitted-successor", () =>
    assertWorkbenchRetryWait({ ...proof, successor: proof.predecessor }, rows),
  );
}

function waitRetrySuccessor(page, baseURL, { successor, slot }) {
  return page.waitForResponse(async (response) => {
    const url = new URL(response.url());
    if (
      url.origin !== baseURL ||
      url.pathname !== runtimePath + "/status" ||
      url.searchParams.has("admission") ||
      response.request().method() !== "GET" ||
      !response.ok() ||
      (await response.request().headerValue("x-keiko-workbench-slot")) !== slot
    )
      return false;
    const body = await response.json();
    return body.runId === successor && body.state === "running";
  });
}

async function cancelRetryAfterBoundary(session, recovered, held, proof) {
  const { page, stateDir } = session;
  const { frame, instance } = recovered;
  const boundary = held.state.startedAt + formerRetryDeadlineMs + 1000;
  await wait(Math.max(0, boundary - performance.now()));
  check(!held.state.failure, "workbench-retry-wait-cancelled-early");
  const cancel = frame.getByRole("button", { name: "Cancel retry", exact: true });
  await expect(cancel).toBeEnabled();
  const connectedMs = performance.now() - held.state.startedAt;
  await Promise.all([waitRetrySuccessor(page, session.baseURL, proof), cancel.click()]);
  await expect.poll(() => Boolean(held.state.failure)).toBe(true);
  await expect(frame.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
  check(
    (await desktopHealthInstance(page)) === instance &&
      (await fixtureRunState(page, proof.successor)) === "running",
    "workbench-retry-admitted-successor",
  );
  const complete = { ...proof, connectedMs, failure: held.state.failure };
  await expect
    .poll(() =>
      logRows(stateDir).some(
        (row) =>
          row.op === interactionOperation &&
          row.interaction === "start-cancelled" &&
          row.correlationId === proof.admissionId,
      ),
    )
    .toBe(true);
  const rows = logRows(stateDir);
  assertRetryNativeLease(proof, rows);
  assertWorkbenchRetryWait(complete, rows);
  await rejectWorkbenchRetryWait(complete, rows);
}

function assertRetryNativeLease({ successor, instanceId }, rows) {
  const leases = rows.filter(
    (row) =>
      row.op === "runtime.confinement.spawned" &&
      row.correlationId === successor &&
      row.instanceId === instanceId,
  );
  check(leases.length === 1, "workbench-retry-native-lease");
  const [record] = leases;
  check(
    record.backend === "seatbelt" &&
      record.profile === "keiko-native" &&
      record.parentLifetime === "stdin-eof" &&
      /^[a-f\d]{64}$/u.test(record.treeBindingId) &&
      completeRecoveryRecord(record),
    "workbench-retry-native-lease",
  );
}

async function captureInstalledRetry(session, recovered, previous, held, trial) {
  const { frame, after, journal } = recovered;
  const { turn } = trial;
  await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
  await frame.getByRole("button", { name: "Retry as a fresh run", exact: true }).click();
  await expect.poll(() => Boolean(held.state.reply || held.state.error)).toBe(true);
  if (held.state.error) throw held.state.error;
  const { body, correlation } = held.state.reply;
  const {
    requestId: admissionId,
    taskIntent,
    expectedWorkspace,
  } = held.state.request.postDataJSON();
  const successor = (body.snapshot ?? body).runId;
  check(
    /^run-\d+$/u.test(successor ?? "") && successor !== after.runId,
    "workbench-retry-admitted-successor",
  );
  trial.successor = successor;
  check(
    typeof admissionId === "string" &&
      taskIntent === turn.task &&
      isDeepStrictEqual(expectedWorkspace, previous.expectedWorkspace),
    "workbench-retry-run-identity",
  );
  await expect.poll(() => turn.attempts).toBe(1);
  await cancelRetryAfterBoundary(session, recovered, held, {
    admissionId,
    correlation,
    predecessor: after.runId,
    successor,
    instanceId: journal.instanceId,
    slot: previous.slot,
  });
}

export async function observeRetryAdmissionWait(session, gate) {
  const previous = await startRecoveryPredecessor(session, gate);
  const recovered = await openInterruptedRecovery(session, previous);
  const { page, baseURL, provider } = session;
  const held = await holdWorkbenchReply(
    page,
    baseURL,
    fixtureRunPath(recovered.after.runId, "/retry"),
    "POST",
  );
  const trial = { turn: provider.turn(true) };
  await withCaseCleanup(captureInstalledRetry(session, recovered, previous, held, trial), () =>
    withCaseCleanup(held.close(), async () => {
      if (trial.successor) await stopFixtureRun(page, trial.successor);
    }),
  );
  await expect.poll(() => trial.turn.closed).toBe(true);
  check(trial.turn.attempts === 1, "workbench-retry-provider-replayed");
}

const recoveryRetryButton = "Retry as a fresh run";
const activeRetryConflict = "CODING_RUNTIME_ACTIVE_RUN_CONFLICT";

function retryRaceOutcome(requests) {
  check(
    requests.length === 2 &&
      new Set(requests.map(({ requestId }) => requestId)).size === 2 &&
      new Set(requests.map(({ correlation }) => correlation)).size === 2 &&
      requests.every(
        ({ requestId, correlation, responseCorrelation }) =>
          typeof requestId === "string" &&
          requestId.length > 0 &&
          knownAgentSelectionId(correlation) &&
          correlation === responseCorrelation,
      ),
    "workbench-retry-race-requests",
  );
  const winners = requests.filter(({ status }) => status === 200);
  const losers = requests.filter(
    ({ status, code }) => status === 409 && code === activeRetryConflict,
  );
  check(winners.length === 1 && losers.length === 1, "workbench-retry-race-admission");
  const [winner] = winners;
  check(/^run-\d+$/u.test(winner.runId ?? ""), "workbench-retry-race-successor");
  return { winner, loser: losers[0] };
}

export function assertWorkbenchRetryRace({ requests, predecessor, instanceId }, rows) {
  const { winner, loser } = retryRaceOutcome(requests);
  const successor = winner.runId;
  const starts = rows.filter(({ op }) => op === "coding-runtime.run.started");
  check(starts.length === 1, "workbench-retry-race-successor-count");
  assertRetrySuccessor({ predecessor, successor, instanceId }, rows);
  const nativeLeases = rows.filter(({ op }) => op === "runtime.confinement.spawned").length;
  check(nativeLeases === 1, "workbench-retry-race-native-count");
  assertRetryNativeLease({ successor, instanceId }, rows);
  const refusals = rows.filter(
    ({ op, correlationId }) => op === startRefusalOperation && correlationId === loser.correlation,
  );
  check(
    refusals.length === 1 &&
      refusals[0].runId === predecessor &&
      refusals[0].operation === "retry" &&
      refusals[0].reason === "active-run-conflict" &&
      completeRecoveryRecord(refusals[0]),
    "workbench-retry-race-refusal",
  );
  const terminal = rows.filter(
    ({ op, runId, terminal }) =>
      op === "coding-runtime.run.settled" && runId === successor && terminal === true,
  );
  check(
    terminal.length === 1 &&
      terminal[0].state === "succeeded" &&
      completeRecoveryRecord(terminal[0]),
    "workbench-retry-race-terminal",
  );
  return {
    retryRequests: requests.length,
    acceptedSuccessors: starts.length,
    retryConflicts: refusals.length,
    nativeLeases,
    terminalSuccesses: terminal.length,
  };
}

export async function rejectWorkbenchRetryDuplicate(proof, rows) {
  const recorded = rows.find(({ op }) => op === "coding-runtime.run.started");
  check(recorded, "workbench-retry-race-control-witness");
  const duplicate = recorded.runId === "run-0" ? "run-1" : "run-0";
  await mustReject("workbench-retry-race-successor-count", () =>
    assertWorkbenchRetryRace(proof, [
      ...rows,
      { ...recorded, runId: duplicate, correlationId: duplicate },
    ]),
  );
}

function restoredRetryFrame(page, windowId) {
  return page
    .locator(`[data-window-id=${JSON.stringify(windowId)}]`)
    .locator('section[aria-label="Coding Workbench"][data-state]');
}

async function observePeerRecovery({ baseURL }, page, previous, interrupted) {
  const statusURL = baseURL + runtimePath + "/status";
  await Promise.all([
    page.waitForResponse(async (response) => {
      const request = response.request();
      if (
        !response.ok() ||
        request.url() !== statusURL ||
        request.method() !== "GET" ||
        request.frame() !== page.mainFrame() ||
        (request.headers()["x-keiko-workbench-slot"] ?? null) !== previous.slot
      )
        return false;
      const snapshot = await response.json();
      return (
        snapshot.runId === interrupted.runId &&
        snapshot.revision === interrupted.revision &&
        snapshot.state === "recovery-required"
      );
    }),
    page.goto("/"),
  ]);
  const { storageKeys } = await workspaceStorageArgs(page, null, baseURL);
  check(storageKeys.workspace === previous.storageKey, "workbench-retry-race-peer-store");
  const frame = restoredRetryFrame(page, previous.windowId);
  await expect(frame).toHaveAttribute("data-state", "recovery-required");
  return frame;
}

async function prepareRetryRaceButtons(views, turn) {
  await Promise.all(
    views.map(async ({ frame }) => {
      await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
      await expect(
        frame.getByRole("button", { name: recoveryRetryButton, exact: true }),
      ).toBeEnabled();
    }),
  );
}

async function retryRaceResponses(views, held, { baseURL, path, previous, turn }) {
  await Promise.all(
    views.map(({ frame }) =>
      frame.getByRole("button", { name: recoveryRetryButton, exact: true }).click(),
    ),
  );
  await expect.poll(() => held.every(({ state }) => Boolean(state.request))).toBe(true);
  const dispatched = held.map(({ state }, index) => {
    const request = state.request;
    const headers = request.headers();
    const { taskIntent, expectedWorkspace, requestId } = request.postDataJSON();
    check(
      state.requests === 1 &&
        request.url() === baseURL + path &&
        request.frame() === views[index].page.mainFrame() &&
        (headers["x-keiko-workbench-slot"] ?? null) === previous.slot &&
        taskIntent === turn.task &&
        isDeepStrictEqual(expectedWorkspace, previous.expectedWorkspace),
      "workbench-retry-race-bound-request",
    );
    return { request, requestId, correlation: headers[correlationHeader] };
  });
  const responses = Promise.all(
    dispatched.map(({ request }, index) =>
      views[index].page.waitForResponse((response) => response.request() === request),
    ),
  );
  const [settled] = await Promise.all([
    responses,
    Promise.all(held.map(async (arm) => arm.forward())),
  ]);
  return Promise.all(
    settled.map(async (response, index) => {
      const { requestId, correlation } = dispatched[index];
      const body = await response.json();
      return {
        requestId,
        correlation,
        responseCorrelation: response.headers()[correlationHeader],
        status: response.status(),
        runId: (body.snapshot ?? body).runId,
        code: body.error?.code ?? body.code,
      };
    }),
  );
}

async function closeRetryRaceArms(arms) {
  const settled = await Promise.allSettled(arms.map(({ close }) => close()));
  const failures = settled
    .filter(({ status }) => status === "rejected")
    .map(({ reason }) => reason);
  if (failures.length > 0) throw new AggregateError(failures, "Closing Workbench Retry routes");
}

export function retryApprovalTarget(review, file, requestId) {
  const { session, pending } = review ?? {};
  check(
    session === "active" &&
      typeof requestId === "string" &&
      requestId.length > 0 &&
      pending?.requestId === requestId,
    "workbench-retry-race-approval-target",
  );
  const { permission, resources } = pending.nativeAction ?? {};
  check(
    permission === "edit" &&
      Array.isArray(resources) &&
      resources.length === 1 &&
      [file, basename(file)].includes(resources[0]),
    "workbench-retry-race-approval-target",
  );
  // The shipped native policy records SHA-256 of JSON.stringify(request.resources).
  return { resource: resources[0], resourceDigest: digest(JSON.stringify(resources)) };
}

async function retryApprovalReviewBody(response) {
  return parsePrivateLabConfig(await response.text(), "workbench-retry-race-approval-review");
}

async function observeRetryApprovalReview({ page }, successor, { baseURL, turn }) {
  const url = baseURL + fixtureRunPath(successor, "/approval-review");
  const review = page.waitForResponse(async (response) => {
    const request = response.request();
    if (
      !response.ok() ||
      request.url() !== url ||
      request.method() !== "GET" ||
      request.frame() !== page.mainFrame()
    )
      return false;
    const body = await retryApprovalReviewBody(response);
    return body.session === "active" && body.pending !== undefined;
  });
  const [response] = await Promise.all([review, Promise.resolve().then(turn.release)]);
  return retryApprovalReviewBody(response);
}

async function retryApprovalControl(view, successor, { baseURL, file, turn, verifyOutput }) {
  const review = await observeRetryApprovalReview(view, successor, { baseURL, turn });
  const card = view.frame.locator('section[aria-labelledby="permission-title"]');
  await expect(card.getByRole("button", { name: "Allow once", exact: true })).toBeEnabled();
  const snapshot = await fixtureRunSnapshot(view.page, successor);
  const pending = snapshot.pendingPermission;
  check(
    snapshot.state === "awaiting-approval" && pending?.kind === "workspace-write",
    "workbench-retry-race-approval",
  );
  const target = retryApprovalTarget(review, file, pending.requestId);
  const wrongTarget = {
    ...review,
    pending: {
      ...review.pending,
      nativeAction: {
        ...review.pending.nativeAction,
        resources: ["other-retry-effect.txt"],
      },
    },
  };
  await mustReject("workbench-retry-race-approval-target", () =>
    retryApprovalTarget(wrongTarget, file, pending.requestId),
  );
  check((await verifyOutput()) === file, "workbench-retry-race-workspace");
  const listOptions = { name: "Requested command, paths, or addresses", exact: true };
  const items = card.getByRole("list", listOptions).getByRole("listitem");
  await expect
    .poll(
      async () =>
        (await items.evaluateAll(
          (nodes, resource) => nodes.length === 1 && nodes[0].textContent === resource,
          target.resource,
        )) && (await items.first().isVisible()),
    )
    .toBe(true);
  const matchingResource = view.page
    .getByRole("list", listOptions)
    .getByText(target.resource, { exact: true });
  const control = card
    .filter({ has: matchingResource })
    .getByRole("button", { name: "Allow once", exact: true });
  return {
    control,
    resourceDigest: target.resourceDigest,
    requestId: pending.requestId,
    revision: snapshot.revision,
  };
}

async function forwardRetryApproval(
  view,
  successor,
  held,
  { control, requestId, revision, resourceDigest },
  { baseURL, verifyOutput, file },
) {
  await control.click();
  await expect.poll(() => Boolean(held.state.request)).toBe(true);
  const request = held.state.request;
  const { requestId: submitted, decision, expectedRevision } = request.postDataJSON();
  check(
    held.state.requests === 1 &&
      request.url() === baseURL + fixtureRunPath(successor, "/approvals") &&
      request.frame() === view.page.mainFrame() &&
      submitted === requestId &&
      Number.isSafeInteger(expectedRevision) &&
      expectedRevision >= revision &&
      decision === "approved",
    "workbench-retry-race-approval",
  );
  check((await verifyOutput()) === file, "workbench-retry-race-workspace");
  const [approval] = await Promise.all([
    view.page.waitForResponse((response) => response.request() === request),
    Promise.resolve().then(held.forward),
  ]);
  const body = parsePrivateLabConfig(await approval.text(), "workbench-retry-race-approval");
  check(
    approval.ok() && (body.snapshot ?? body).runId === successor,
    "workbench-retry-race-approval",
  );
  return { requestId, expectedRevision, resourceDigest };
}

async function approveRetryFileEffect(view, successor, input) {
  const approval = await retryApprovalControl(view, successor, input);
  const path = fixtureRunPath(successor, "/approvals");
  const held = await holdWorkbenchPost(
    { page: view.page, baseURL: input.baseURL },
    path,
    "workbench-retry-race-approval",
  );
  const result = await withCaseCleanup(
    forwardRetryApproval(view, successor, held, approval, input),
    held.close,
  );
  check(held.state.requests === 1, "workbench-retry-race-approval");
  return result;
}

async function finishRetryFileEffect(view, successor, input) {
  const { turn, file, verifyOutput } = input;
  await expect.poll(() => turn.attempts).toBe(1);
  check(turn.writes === 0 && (await verifyOutput()) === file, "workbench-retry-race-early-effect");
  const approval = await approveRetryFileEffect(view, successor, input);
  await expect.poll(() => fixtureRunState(view.page, successor)).toBe("succeeded");
  await expect(view.frame.getByText(turn.answer, { exact: true })).toBeVisible();
  const stat = lstatSync(file, { throwIfNoEntry: false });
  check(
    stat &&
      stat.isFile() &&
      realpathSync(file) === file &&
      stat.size === Buffer.byteLength(turn.content) &&
      readFileSync(file, "utf8") === turn.content &&
      turn.writes === 1 &&
      turn.receipts === 1 &&
      turn.attempts === 2,
    "workbench-retry-race-file-effect",
  );
  return approval;
}

function retryRaceRows({ stateDir }, instanceId, lower = 0) {
  return logRows(stateDir).filter((row) => row.instanceId === instanceId && row.seq > lower);
}

export function assertRetryRaceFileApproval(
  rows,
  successor,
  { requestId, expectedRevision, resourceDigest },
) {
  const evidence = rows.filter((row) => row.runId === successor && row.requestId === requestId);
  const waiting = evidence.filter(({ op }) => op === WAITING);
  const decisions = evidence.filter(({ op }) => op === DECIDED);
  check(
    waiting.length === 1 &&
      decisions.length === 1 &&
      waiting[0].permissionKind === "workspace-write" &&
      decisions[0].decision === "approved" &&
      waiting[0].revision <= expectedRevision &&
      decisions[0].revision > expectedRevision &&
      [...waiting, ...decisions].every(completeRecoveryRecord),
    "workbench-retry-race-write-journal",
  );
  assertRetryNativeWriteResource(rows, successor, requestId, resourceDigest);
}

function assertRetryNativeWriteResource(rows, successor, requestId, resourceDigest) {
  const policy = rows.filter(
    (row) => row.op === POLICY && row.correlationId === successor && row.requestId === requestId,
  );
  check(policy.length === 1, "workbench-retry-race-write-resource");
  const [record] = policy;
  check(
    record.permission === "edit" &&
      record.toolKind === "edit" &&
      record.effect === "ask" &&
      record.mode === "governed-assist" &&
      ["allowed", "approved"].includes(record.outcome) &&
      record.resourceCount === 1 &&
      record.resourceDigest === resourceDigest &&
      completeRecoveryRecord(record),
    "workbench-retry-race-write-resource",
  );
}

async function raceRecoveredWorkbenchRetries(session, views, input) {
  const arms = [];
  const { baseURL } = session;
  const { previous, recovered, turn, file, verifyOutput } = input;
  const path = fixtureRunPath(recovered.after.runId, "/retry");
  const instanceId = recovered.journal.instanceId;
  const lower = retryRaceRows(session, instanceId).at(-1)?.seq;
  check(Number.isSafeInteger(lower), "workbench-retry-race-journal-boundary");
  const exercise = async () => {
    for (const { page } of views)
      arms.push(await holdWorkbenchPost({ page, baseURL }, path, "workbench-retry-race-route"));
    const requests = await retryRaceResponses(views, arms, { baseURL, path, previous, turn });
    const { winner, loser } = retryRaceOutcome(requests);
    const winningView = views[requests.indexOf(winner)];
    const approval = await finishRetryFileEffect(winningView, winner.runId, {
      turn,
      file,
      baseURL,
      verifyOutput,
    });
    await expect
      .poll(() => {
        const rows = retryRaceRows(session, instanceId, lower);
        return (
          rows.some(
            ({ op, runId, terminal }) =>
              op === "coding-runtime.run.settled" && runId === winner.runId && terminal,
          ) &&
          rows.some(
            ({ op, correlationId }) =>
              op === startRefusalOperation && correlationId === loser.correlation,
          )
        );
      })
      .toBe(true);
    const proof = { requests, predecessor: recovered.after.runId, instanceId };
    const rows = retryRaceRows(session, instanceId, lower);
    const observed = assertWorkbenchRetryRace(proof, rows);
    assertRetryRaceFileApproval(rows, winner.runId, approval);
    await rejectWorkbenchRetryDuplicate(proof, rows);
    return { ...observed, fileEffects: turn.writes };
  };
  const result = await withCaseCleanup(exercise(), () => closeRetryRaceArms(arms));
  check(
    arms.every(({ state }) => state.requests === 1),
    "workbench-retry-race-duplicate-request",
  );
  return result;
}

function canonicalRetryWorkspace(caseRoot, path) {
  const member = typeof path === "string" && isAbsolute(path) ? relative(caseRoot, path) : "";
  check(
    member && member !== ".." && !member.startsWith(".." + sep) && !isAbsolute(member),
    "workbench-retry-race-workspace",
  );
  holdDiagnosticSecret(path);
  check(
    realpathSync(path) === path && lstatSync(path).isDirectory(),
    "workbench-retry-race-workspace",
  );
  return path;
}

function activeRetryWorkspace(active, repository) {
  const { instance, binding } = active ?? {};
  check(
    instance?.repositoryRoot === repository &&
      instance.lifecycleState === "active" &&
      instance.health === "healthy" &&
      typeof instance.workspaceId === "string" &&
      typeof instance.taskId === "string",
    "workbench-retry-race-workspace",
  );
  const { workspaceId, taskId, activeRoot } = binding ?? {};
  const bound = [workspaceId, taskId, activeRoot];
  check(
    isDeepStrictEqual(bound, [instance.workspaceId, instance.taskId, instance.managedWorktreePath]),
    "workbench-retry-race-workspace",
  );
  return { path: instance.managedWorktreePath, location: instance.executionLocation ?? "worktree" };
}

export function retryOutputFile({ caseRoot, registeredRepository, expectedRepository, active }) {
  const root = realpathSync(caseRoot);
  const repository = canonicalRetryWorkspace(root, registeredRepository);
  check(repository === expectedRepository, "workbench-retry-race-workspace");
  const { path, location } = activeRetryWorkspace(active, repository);
  const workspace = canonicalRetryWorkspace(root, path);
  check(
    (location === "local" && workspace === repository) ||
      (location === "worktree" && workspace !== repository),
    "workbench-retry-race-workspace",
  );
  const file = join(workspace, "retry-effect.txt");
  holdDiagnosticSecret(file);
  check(
    lstatSync(file, { throwIfNoEntry: false }) === undefined,
    "workbench-retry-race-early-effect",
  );
  return file;
}

async function boundRetryOutput(session, previous) {
  const options =
    previous.slot === null ? {} : { headers: { "X-Keiko-Workbench-Slot": previous.slot } };
  const reply = await session.page.request.get("/api/task-workspaces/active", options);
  check(reply.ok(), "workbench-retry-race-workspace");
  const { active } = parsePrivateLabConfig(await reply.text(), "workbench-retry-race-workspace");
  return retryOutputFile({
    caseRoot: session.root,
    registeredRepository: session.repositories.get("retry-wait-fixture"),
    expectedRepository: previous.expectedWorkspace.root,
    active,
  });
}

export async function observeWorkbenchRetryRace(session, gate) {
  const previous = await startRecoveryPredecessor(session, gate);
  const recovered = await openInterruptedRecovery(session, previous);
  const verifyOutput = () => boundRetryOutput(session, previous);
  const file = await verifyOutput();
  const turn = session.provider.retryFileEffect(file);
  for (const value of [file, turn.marker, turn.task, turn.content, turn.answer])
    holdDiagnosticSecret(value);
  const peer = await session.context.newPage();
  const exercise = async () => {
    const peerFrame = await observePeerRecovery(session, peer, previous, recovered.after);
    const views = [
      { page: session.page, frame: recovered.frame },
      { page: peer, frame: peerFrame },
    ];
    await prepareRetryRaceButtons(views, turn);
    return raceRecoveredWorkbenchRetries(session, views, {
      previous,
      recovered,
      turn,
      file,
      verifyOutput,
    });
  };
  const result = await withCaseCleanup(exercise(), () => peer.close());
  return { status: "passed", negativeControl: "passed", ...result };
}

const preAdmissionHoldMs = 8000;
// Repository admission gets 20 s. Start's earlier timestamp gives the lab a conservative bound.
const gitAdmissionBudgetMs = 20000;
const gitAdmissionSlackMs = 2000;
const preAdmissionRepository = "start-admission-fixture";

function publishAdmissionMarker(path, value) {
  try {
    writeFileSync(path + ".stage", JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(path + ".stage", path);
    return true;
  } catch {
    // The parent requires the marker. A fixture IO failure must also let the genuine event finish.
    return false;
  }
}

function observeAdmissionRequest(scope, fixture) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    if (event !== "request") return Reflect.apply(emit, this, [event, ...args]);
    const [request] = args;
    const correlation = request.headers[fixture.header];
    if (
      request.method !== "POST" ||
      request.url !== fixture.route ||
      request.socket.remoteAddress !== "127.0.0.1" ||
      typeof correlation !== "string"
    )
      return Reflect.apply(emit, this, [event, ...args]);
    const observed = { correlation, startedAt: performance.now() };
    return scope.run(observed, () => Reflect.apply(emit, this, [event, ...args]));
  };
}

function matchesAdmissionGit(executable, args, options, repository) {
  return (
    isAbsolute(executable) &&
    basename(executable) === "git" &&
    isDeepStrictEqual(args, ["remote"]) &&
    options?.cwd === repository &&
    options.shell === false &&
    options.detached === true &&
    options.env?.GIT_NO_LAZY_FETCH === "1" &&
    options.env.GIT_NO_REPLACE_OBJECTS === "1"
  );
}

function deliverHeldAdmissionExit(fixture, witness, end, deliver) {
  const attempt = () => {
    const expired = performance.now() >= end;
    if (!expired && !existsSync(fixture.release)) {
      globalThis.setTimeout(attempt, 20);
      return;
    }
    publishAdmissionMarker(fixture.finished, { ...witness, released: !expired });
    deliver();
  };
  attempt();
}

export function eligibleAdmissionGitExit({ code, signal, failed, ageMs, maximumStartAgeMs }) {
  return (
    code === 0 &&
    signal === null &&
    failed === false &&
    Number.isSafeInteger(ageMs) &&
    ageMs >= 0 &&
    ageMs <= maximumStartAgeMs
  );
}

function holdAdmissionGitExit(child, fixture, start) {
  const emit = child.emit;
  let failed = false;
  const flagFailure = () => {
    failed = true;
  };
  const observed = [child, child.stdin, child.stdout, child.stderr].filter(Boolean);
  for (const stream of observed) stream.on(errorMonitor, flagFailure);
  child.emit = function (event, ...args) {
    const deliver = () => Reflect.apply(emit, this, [event, ...args]);
    if (event !== "close") return deliver();
    child.emit = emit;
    for (const stream of observed) stream.off(errorMonitor, flagFailure);
    const now = performance.now();
    const ageMs = Math.ceil(now - start.startedAt);
    const [code, signal] = args;
    const { maximumStartAgeMs } = fixture;
    if (!eligibleAdmissionGitExit({ code, signal, failed, ageMs, maximumStartAgeMs }))
      return deliver();
    const witness = { correlation: start.correlation, pid: process.pid, ageMs };
    if (!publishAdmissionMarker(fixture.ready, witness)) return deliver();
    // The local read already exited. Hold only its successful close delivery to Git preparation.
    deliverHeldAdmissionExit(fixture, witness, now + fixture.holdMs, deliver);
    return true;
  };
}

function observeAdmissionGit(scope, fixture) {
  const spawn = childProcess.spawn;
  let observed = false;
  childProcess.spawn = function (...input) {
    const child = Reflect.apply(spawn, this, input);
    const [executable, args, options] = input;
    const start = scope.getStore();
    if (!observed && start && matchesAdmissionGit(executable, args, options, fixture.repository)) {
      observed = true;
      holdAdmissionGitExit(child, fixture, start);
    }
    return child;
  };
}

function startAdmissionPreload(fixture) {
  return [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    'import childProcess from "node:child_process";',
    'import { errorMonitor } from "node:events";',
    'import { existsSync, renameSync, writeFileSync } from "node:fs";',
    'import { Server } from "node:http";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { basename, isAbsolute } from "node:path";',
    'import { performance } from "node:perf_hooks";',
    'import { isDeepStrictEqual } from "node:util";',
    ...[
      publishAdmissionMarker,
      observeAdmissionRequest,
      matchesAdmissionGit,
      deliverHeldAdmissionExit,
      eligibleAdmissionGitExit,
      holdAdmissionGitExit,
      observeAdmissionGit,
    ].map((implementation) => implementation.toString()),
    `const fixture = ${JSON.stringify(fixture)};`,
    'if (process.argv[1] === fixture.bin && process.argv[2] === "ui") {',
    "  const scope = new AsyncLocalStorage();",
    "  observeAdmissionRequest(scope, fixture);",
    "  observeAdmissionGit(scope, fixture);",
    "  syncBuiltinESMExports();",
    "}",
  ].join("\n");
}

function prepareStartAdmissionGate(root, artifact) {
  const home = realpathSync(root);
  const fixture = {
    bin: installedBin(artifact),
    route: runtimePath + "/runs",
    header: correlationHeader,
    holdMs: preAdmissionHoldMs,
    maximumStartAgeMs: gitAdmissionBudgetMs - preAdmissionHoldMs - gitAdmissionSlackMs,
    repository: join(home, preAdmissionRepository),
    ready: join(home, "git-exit-held.json"),
    release: join(home, "release-git-exit"),
    finished: join(home, "git-exit-released.json"),
  };
  const preload = join(home, "observe-admission.mjs");
  holdDiagnosticSecret(home);
  holdDiagnosticSecret(fixture.repository);
  writeFileSync(preload, startAdmissionPreload(fixture), { flag: "wx", mode: 0o600 });
  return { ...fixture, preload };
}

async function observeAdmissionMarker(path, correlation) {
  await expect.poll(() => existsSync(path), { timeout: preAdmissionHoldMs }).toBe(true);
  return readAdmissionMarker(path, correlation);
}

function readAdmissionMarker(path, correlation) {
  const text = readOwnerPrivateFile(path, { maxBytes: 256 });
  const marker = parsePrivateLabConfig(text, "workbench-pre-admission-gate");
  check(
    marker.correlation === correlation && Number.isSafeInteger(marker.pid) && marker.pid > 1,
    "workbench-pre-admission-gate",
  );
  return marker;
}

function runAdmissionMarker(rows, correlation, phase) {
  return requestAdmissionRows(rows, correlation).find((row) => row.phase === phase);
}

function readGatedStartOwner(request, gate, turn) {
  const headers = request.headers();
  const correlation = headers[correlationHeader];
  let body;
  try {
    body = request.postDataJSON();
  } catch {
    return undefined;
  }
  check(
    isActivityLogCorrelationId(correlation) &&
      correlation !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      typeof body?.requestId === "string" &&
      body.taskIntent === turn.task &&
      body.expectedWorkspace?.root === gate.repository,
    "workbench-pre-admission-request",
  );
  return { requestId: body.requestId, correlation, slot: headers["x-keiko-workbench-slot"] };
}

function observeGatedStartBrowser(session, gate, turn) {
  const { page, baseURL } = session;
  const state = {};
  const matches = (request) =>
    request.method() === "POST" && request.url() === baseURL + gate.route;
  const requested = (request) => {
    if (state.request || !matches(request)) return;
    state.request = request;
    try {
      state.owner = readGatedStartOwner(request, gate, turn);
    } catch (error) {
      state.ownerFailure = error;
    }
  };
  const response = (reply) => {
    if (reply.request() === state.request) state.status = reply.status();
  };
  const finished = (request) => {
    if (request === state.request) state.terminal = { kind: "finished", status: state.status };
  };
  const failed = (request) => {
    if (request === state.request) {
      const aborted = request.failure()?.errorText === "net::ERR_ABORTED";
      state.terminal = { kind: aborted ? "aborted" : "failed" };
    }
  };
  const events = { request: requested, response, requestfinished: finished, requestfailed: failed };
  for (const [event, listener] of Object.entries(events)) page.on(event, listener);
  return {
    state,
    matches,
    close() {
      for (const [event, listener] of Object.entries(events)) page.off(event, listener);
    },
  };
}

function earlyGatedStartOutcome(state) {
  if (state.terminal !== undefined) return state.terminal;
  if (state.status !== undefined) return { kind: "response", status: state.status };
  return undefined;
}

async function observeGatedStartBoundary(gate, state) {
  await expect
    .poll(() => Boolean(earlyGatedStartOutcome(state) || existsSync(gate.ready)), {
      timeout: preAdmissionHoldMs,
    })
    .toBe(true);
  const early = earlyGatedStartOutcome(state);
  check(early === undefined, "workbench-pre-admission-ended-before-gate", {
    cause: early && new Error(JSON.stringify(early)),
  });
  const held = readAdmissionMarker(gate.ready, state.owner.correlation);
  check(
    Number.isSafeInteger(held.ageMs) && held.ageMs >= 0 && held.ageMs <= gate.maximumStartAgeMs,
    "workbench-pre-admission-gate-age",
  );
  return held;
}

async function beginGatedWorkbenchStart({ session, frame, turn, browser }, gate) {
  const { page, stateDir } = session;
  await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
  const [request] = await Promise.all([
    page.waitForRequest(browser.matches),
    frame.getByRole("button", { name: "Start coding run", exact: true }).click(),
  ]);
  const { state } = browser;
  check(state.request === request && state.owner, "workbench-pre-admission-request", {
    cause: state.ownerFailure,
  });
  const held = await observeGatedStartBoundary(gate, state);
  const { correlation } = state.owner;
  await expect
    .poll(() => Boolean(runAdmissionMarker(logRows(stateDir), correlation, "acquired")))
    .toBe(true);
  const rows = logRows(stateDir);
  check(
    rows.some(({ op, pid }) => op === "process.started" && pid === held.pid) &&
      !existsSync(gate.finished),
    "workbench-pre-admission-boundary",
  );
  const before = await admissionStatus(page, state.owner);
  check(idleWithoutAdmission(before), "workbench-pre-admission-boundary");
  check(
    earlyGatedStartOutcome(state) === undefined && !existsSync(gate.finished),
    "workbench-pre-admission-boundary",
  );
  return { ...state.owner, request, before, held };
}

async function releaseAdmissionGit(gate, { correlation, held }) {
  check(!existsSync(gate.finished), "workbench-pre-admission-gate-expired");
  writeFileSync(gate.release, "", { flag: "wx", mode: 0o600 });
  const finished = await observeAdmissionMarker(gate.finished, correlation);
  check(
    finished.released === true && finished.pid === held.pid && finished.ageMs === held.ageMs,
    "workbench-pre-admission-gate",
  );
}

function startAbandonment(rows, correlation) {
  return rows.filter(
    (row) => row.op === startRefusalOperation && row.correlationId === correlation,
  );
}

function assertStartAbandonment(rows, correlation) {
  const refused = startAbandonment(rows, correlation);
  const [entry] = refused;
  check(
    refused.length === 1 &&
      entry.operation === "start" &&
      entry.reason === "start-abandoned" &&
      entry.errorKind === "cancelled" &&
      /^run-\d+$/u.test(entry.runId ?? "") &&
      completeRecoveryRecord(entry),
    "workbench-pre-admission-refusal",
  );
  return entry.runId;
}

function assertPreAdmissionDisconnect(proof, rows) {
  const cancelled = rows.filter(
    (row) =>
      row.op === interactionOperation &&
      row.interaction === "start-cancelled" &&
      row.correlationId === proof.requestId,
  );
  check(
    proof.browserAbort === "net::ERR_ABORTED" &&
      cancelled.length === 1 &&
      cancelled[0].level === "info" &&
      cancelled[0].errorKind === undefined &&
      completeRecoveryRecord(cancelled[0]) &&
      !rows.some(
        ({ op, correlationId }) => op === timeoutOperation && correlationId === proof.correlation,
      ),
    "workbench-pre-admission-disconnect",
  );
}

function gitAdmissionStates(rows, attemptId) {
  return rows
    .filter(
      ({ op, correlationId, runId }) =>
        op === "git.runtime-identity" && runId === attemptId && correlationId === attemptId,
    )
    .map(({ state }) => state);
}

export function assertWorkbenchPreAdmissionCancellation(proof, rows) {
  check(
    idleWithoutAdmission(proof.before) &&
      idleWithoutAdmission(proof.after) &&
      !rows.some(({ op }) =>
        ["coding-runtime.run.started", "coding-runtime.runner.admission"].includes(op),
      ),
    "workbench-pre-admission-run",
  );
  assertPreAdmissionDisconnect(proof, rows);
  const attemptId = assertStartAbandonment(rows, proof.correlation);
  check(
    isDeepStrictEqual(gitAdmissionStates(rows, attemptId), ["prepared"]) &&
      proof.turnAttempts === 0 &&
      !rows.some(
        ({ op, correlationId }) =>
          op === "runtime.confinement.spawned" && correlationId === attemptId,
      ),
    "workbench-pre-admission-preparation",
  );
  assertRefusedAttempt(proof, rows, attemptId, "aborted");
}

async function cancelGatedWorkbenchStart(trial, gate, start) {
  const { frame, turn, session } = trial;
  const { page, stateDir } = session;
  const stop = frame
    .getByRole("button", { name: "Stop run", exact: true })
    .and(frame.locator(".cmp-send-cancel"));
  const [failed] = await Promise.all([
    page.waitForEvent("requestfailed", {
      predicate: (request) => request === start.request,
      timeout: preAdmissionHoldMs,
    }),
    stop.click({ timeout: preAdmissionHoldMs }),
  ]);
  const browserAbort = failed.failure()?.errorText;
  await expect
    .poll(() => runAdmissionMarker(logRows(stateDir), start.correlation, "released")?.releaseReason)
    .toBe("aborted");
  await releaseAdmissionGit(gate, start);
  await expect.poll(() => startAbandonment(logRows(stateDir), start.correlation).length).toBe(1);
  await expect(frame).toHaveAttribute("data-state", "idle");
  await expect(frame.getByRole("alert")).toHaveCount(0);
  const after = await admissionStatus(page, start);
  const rows = logRows(stateDir);
  const lookup = await observeStartLookup(page, assertStartAbandonment(rows, start.correlation));
  const { before, requestId, correlation } = start;
  return {
    proof: {
      before,
      requestId,
      correlation,
      after,
      lookup,
      browserAbort,
      turnAttempts: turn.attempts,
    },
    rows,
  };
}

async function allowGatedWorkbenchStart(trial, gate, start) {
  const { frame, turn, session } = trial;
  const { page, stateDir } = session;
  const [reply] = await Promise.all([
    page.waitForResponse((response) => response.request() === start.request),
    releaseAdmissionGit(gate, start),
  ]);
  const body = await reply.json();
  const runId = (body.snapshot ?? body).runId;
  check(
    reply.status() === 200 &&
      /^run-\d+$/u.test(runId ?? "") &&
      (await reply.headerValue(correlationHeader)) === start.correlation,
    "workbench-pre-admission-reference",
  );
  trial.runId = runId;
  await expect(frame).toHaveAttribute("data-state", "running");
  await expect.poll(() => turn.attempts).toBe(1);
  const after = await admissionStatus(page, start);
  check(after.runId === runId && after.state === "running", "workbench-pre-admission-reference");
  const rows = logRows(stateDir);
  check(
    isDeepStrictEqual(gitAdmissionStates(rows, runId), ["prepared", "consumed"]) &&
      rows.some((row) => row.op === "coding-runtime.run.started" && row.runId === runId),
    "workbench-pre-admission-reference",
  );
  await workbenchAction(frame, fixtureRunPath(runId, "/stop"), "Stop run");
  await assertNativeStop(session, frame, runId, turn);
  trial.runId = undefined;
  return { proof: { before: start.before, after }, rows };
}

async function exerciseGatedWorkbenchStart(trial, gate, cancel) {
  const start = await beginGatedWorkbenchStart(trial, gate);
  let observed;
  if (cancel) {
    observed = await cancelGatedWorkbenchStart(trial, gate, start);
    assertWorkbenchPreAdmissionCancellation(observed.proof, observed.rows);
  } else observed = await allowGatedWorkbenchStart(trial, gate, start);
  trial.completed = true;
  return observed;
}

async function findReleasedAdmissionRun({ session, runId }, owner) {
  if (runId) return runId;
  const { context, stateDir } = session;
  let candidate;
  await expect
    .poll(
      async () => {
        const observed = await admissionStatus(context, owner);
        candidate = observed.runId;
        if (candidate !== undefined) return true;
        return startAbandonment(logRows(stateDir), owner.correlation).some(
          ({ operation }) => operation === "start",
        );
      },
      { message: "Released Start must expose its exact run or correlated refusal" },
    )
    .toBe(true);
  return candidate;
}

async function stopReleasedAdmissionRun(trial, owner) {
  const runId = await findReleasedAdmissionRun(trial, owner);
  if (runId === undefined) return;
  check(/^run-\d+$/u.test(runId), "workbench-pre-admission-cleanup-run-id");
  const { context, stateDir } = trial.session;
  const intendedTask = createHash("sha256").update(trial.turn.task).digest("hex");
  await expect
    .poll(
      () =>
        logRows(stateDir).filter(
          (row) =>
            row.op === "coding-runtime.run.started" &&
            row.runId === runId &&
            row.taskIntentDigest === intendedTask,
        ).length,
      { message: "Unexpected run must match the private Start before Stop" },
    )
    .toBe(1);
  const state = await fixtureRunState(context, runId);
  if (state === "stopping")
    await expect.poll(() => fixtureRunState(context, runId)).toBe("cancelled");
  else if (!["cancelled", "failed", "succeeded"].includes(state))
    await stopFixtureRun(context, runId);
}

function gatedStartMayBeReleased(gate, state) {
  return state.status === 200 || existsSync(gate.release) || existsSync(gate.finished);
}

async function cleanUnsettledGatedStart(trial, gate) {
  const { page } = trial.session;
  const { state } = trial.browser;
  if (trial.completed || !state.request) return;
  if (!gatedStartMayBeReleased(gate, state)) await page.close();
  if (!gatedStartMayBeReleased(gate, state)) return;
  check(state.owner, "workbench-pre-admission-cleanup-owner", { cause: state.ownerFailure });
  await stopReleasedAdmissionRun(trial, state.owner);
}

async function openGatedWorkbenchStart(session, gate, cancel) {
  const frame = await openWorkbench(session, preAdmissionRepository);
  const turn = session.provider.turn(true);
  holdDiagnosticSecret(turn.task);
  const browser = observeGatedStartBrowser(session, gate, turn);
  const trial = { session, frame, turn, browser, runId: undefined, completed: false };
  return withCaseCleanup(exerciseGatedWorkbenchStart(trial, gate, cancel), () =>
    withCaseCleanup(cleanUnsettledGatedStart(trial, gate), browser.close),
  );
}

async function preAdmissionControl(options, cancel) {
  const root = join(options.root, cancel ? "start-disconnect" : "start-connected-reference");
  mkdirSync(root, { mode: 0o700 });
  const gate = prepareStartAdmissionGate(root, options.artifact);
  const session = await openInstalledWorkbenchSession({ ...options, root, preload: gate.preload }, [
    preAdmissionRepository,
  ]);
  return withCaseCleanup(openGatedWorkbenchStart(session, gate, cancel), session.close);
}

export async function proveWorkbenchPreAdmissionCancellation(options) {
  check(process.platform === "darwin", "workbench-pre-admission-skip-native-host");
  const [disconnected] = await Promise.allSettled([preAdmissionControl(options, true)]);
  const [connected] = await Promise.allSettled([observeConnectedAdmissionControl(options)]);
  const failures = [disconnected, connected].flatMap((arm) =>
    arm.status === "rejected" ? [arm.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  check(failures.length === 0, "workbench-pre-admission-arms", {
    cause: new AggregateError(
      failures,
      "Pre-admission cancellation and connected reference failed",
    ),
  });
}

async function observeConnectedAdmissionControl(options) {
  const allowed = await preAdmissionControl(options, false);
  await rejectWorkbenchPreAdmissionReference(allowed);
}

export async function rejectWorkbenchPreAdmissionReference({ proof, rows }) {
  await mustReject("workbench-pre-admission-run", () =>
    assertWorkbenchPreAdmissionCancellation(proof, rows),
  );
}

export async function installedWorkbenchStartWait(options) {
  // The second arm needs this host. Refuse before the first arm waits past the old deadline.
  check(process.platform === "darwin", "workbench-recovery-skip-native-host");
  const session = await openInstalledWorkbenchSession(options, ["start-wait-fixture"]);
  await withCaseCleanup(observeStartAdmissionWait(session), session.close);
  await installedRetryAdmissionWait(options);
  await proveWorkbenchPreAdmissionCancellation(options);
  return { status: "passed", negativeControl: "passed" };
}

async function installedRetryAdmissionWait(options) {
  const { session, gate } = await openInstalledRecoveryCase(options, "retry-admission");
  return withCaseCleanup(observeRetryAdmissionWait(session, gate), session.close);
}

export async function installedWorkbenchRetryRace(options) {
  const { session, gate } = await openInstalledRecoveryCase(options, "retry-race");
  return withCaseCleanup(observeWorkbenchRetryRace(session, gate), session.close);
}

async function openInstalledRecoveryCase(options, directory) {
  check(process.platform === "darwin", "workbench-recovery-skip-native-host");
  const root = join(options.root, directory);
  mkdirSync(root, { mode: 0o700 });
  const gate = await prepareRecoveryGate(root, options.artifact);
  const session = await openInstalledWorkbenchSession(
    {
      ...options,
      root,
      recoveryGate: gate,
      preload: gate.preload,
    },
    ["retry-wait-fixture"],
  );
  return { session, gate };
}

const refusalRepository = "workbench-model-refusal-fixture";
const startRefusalCode = "CODING_RUNTIME_MODEL_UNAVAILABLE";
const startRefusalOperation = "coding-runtime.operation.refused";
const sessionOperation = "coding-app-session.operation.state";

async function openRefusalSettings(session, page) {
  const { modelId } = session.provider;
  await session.pair(page);
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Settings", exact: true });
  await expect(page.locator("main.workspace")).toBeVisible();
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const region = page.getByRole("region", { name: /^Settings/u });
  const status = region.getByTestId("model-status-" + modelId);
  await expect(status).toHaveText(/^Active/u);
  return region;
}

async function deactivateBeforeWorkbenchAdmission(settings, modelId) {
  const page = settings.page();
  await settings.getByTestId("model-menu-" + modelId).click();
  const [response] = await Promise.all([
    page.waitForResponse(
      (item) =>
        new URL(item.url()).pathname === "/api/gateway/readiness/deactivation" &&
        item.request().method() === "POST",
    ),
    page.getByRole("menuitem", { name: /^Deactivate/u }).click(),
  ]);
  const result = await response.json();
  check(
    response.status() === 200 && result.modelId === modelId && result.outcome === "deactivated",
    "workbench-refusal-deactivation",
  );
  await expect(settings.getByTestId("model-status-" + modelId)).toHaveText(/^Not active/u);
}

export function holdOriginalWorkbenchStart(session) {
  return holdWorkbenchPost(session, runtimePath + "/runs", "workbench-start-route-settled");
}

async function holdWorkbenchPost({ page, baseURL }, path, settlementFailure) {
  const state = { request: undefined, requests: 0 };
  const release = Promise.withResolvers();
  const pending = new Set();
  const failures = [];
  let forwarded = false;
  let closing = false;
  let disposal;
  const matches = (url) => url.origin === baseURL && url.pathname === path;
  const settle = async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    state.requests++;
    if (closing || state.request !== undefined) return route.abort();
    state.request = request;
    return (await release.promise) ? route.continue() : route.abort();
  };
  const handler = (route) => {
    const work = settle(route).catch((error) => {
      failures.push(error);
    });
    pending.add(work);
    return work.finally(() => pending.delete(work));
  };
  const drain = async () => {
    while (pending.size > 0) await Promise.all(pending);
    if (failures.length > 0) throw failures[0];
  };
  const close = async () => {
    closing = true;
    release.resolve(false);
    // Removing an active Playwright route can release its paused browser request.
    do {
      await drain();
    } while (pending.size > 0);
    await page.unroute(matches, handler);
    await drain();
  };
  await page.route(matches, handler);
  return {
    state,
    forward() {
      const canForward = state.request && !closing && !forwarded;
      check(canForward, settlementFailure);
      forwarded = true;
      release.resolve(true);
    },
    close: () => (disposal ??= close()),
  };
}

function readOriginalStart({ provider, repositories }, request, turn) {
  const { expectedWorkspace, modelId, requestedMode, runtimePreference, requestId, taskIntent } =
    request.postDataJSON();
  const headers = request.headers();
  const correlation = headers[correlationHeader];
  check(
    correlation &&
      typeof requestId === "string" &&
      taskIntent === turn.task &&
      requestedMode === "governed-assist" &&
      runtimePreference === "managed-gateway" &&
      expectedWorkspace?.root === repositories.get(refusalRepository) &&
      (modelId === undefined || modelId === provider.modelId),
    "workbench-refusal-original-start",
  );
  const selection = { modelId, requestedMode, runtimePreference, branch: expectedWorkspace.branch };
  return { requestId, correlation, slot: headers["x-keiko-workbench-slot"], selection };
}

async function admissionStatus(page, { requestId, slot }) {
  const reply = await page.request.get(runtimePath + "/status", {
    params: { admission: requestId },
    ...(slot === undefined ? {} : { headers: { "X-Keiko-Workbench-Slot": slot } }),
  });
  check(reply.ok(), "workbench-refusal-status");
  return reply.json();
}

function idleWithoutAdmission(snapshot) {
  return snapshot?.state === "idle" && snapshot.revision === 0 && snapshot.runId === undefined;
}

function assertModelRefusalResponse(proof) {
  check(
    proof.status === 409 &&
      proof.code === startRefusalCode &&
      proof.runId === undefined &&
      proof.correlation &&
      proof.responseCorrelation === proof.correlation &&
      proof.errorCorrelation === proof.correlation,
    "workbench-model-refusal-response",
  );
}

function assertStartRefusalJournal(rows, correlation) {
  const refusals = rows.filter(
    (row) => row.op === startRefusalOperation && row.correlationId === correlation,
  );
  const [row] = refusals;
  const fields = {
    start: row?.operation === "start",
    modelUnavailable: row?.reason === "model-unavailable",
    candidate: /^run-\d+$/u.test(row?.runId ?? ""),
    unavailable: row?.errorKind === "unavailable",
    noLoss: row?.loss === "none",
    complete: row?.completeness === "complete",
  };
  if (refusals.length !== 1 || Object.values(fields).some((matched) => !matched)) {
    check(false, "workbench-model-refusal-journal", {
      cause: new Error(JSON.stringify({ records: refusals.length, ...fields })),
    });
  }
  return row.runId;
}

function requestAdmissionRows(rows, correlation) {
  return rows.filter(
    (row) =>
      row.op === sessionOperation &&
      row.correlationId === correlation &&
      row.surface === "coding-run-admission",
  );
}

function assertRefusedAttempt(proof, rows, attemptId, releaseReason = "settled") {
  const { lookup } = proof;
  check(
    lookup?.attemptId === attemptId &&
      lookup.status === 404 &&
      lookup.code === "CODING_RUNTIME_RUN_NOT_FOUND" &&
      lookup.runId === undefined,
    "workbench-refusal-persisted-run",
  );
  const admission = requestAdmissionRows(rows, proof.correlation);
  check(
    isDeepStrictEqual(
      admission.map(({ phase }) => phase),
      ["acquired", "released"],
    ) &&
      admission[1].releaseReason === releaseReason &&
      admission.every(completeRecoveryRecord),
    "workbench-refusal-request-lease",
  );
  check(
    !rows.some(
      (row) =>
        (row.runId === attemptId || row.correlationId === attemptId) &&
        (row.op === "coding-runtime.authority.minted" ||
          (row.op === sessionOperation && row.surface === "coding-run")),
    ),
    "workbench-refusal-run-lease",
  );
}

export function assertWorkbenchModelRefusal(proof, rows) {
  assertModelRefusalResponse(proof);
  check(
    idleWithoutAdmission(proof.before) &&
      idleWithoutAdmission(proof.after) &&
      !rows.some(
        ({ op }) => op === "coding-runtime.run.started" || op === "coding-runtime.runner.admission",
      ),
    "workbench-model-refusal-admitted",
  );
  check(
    proof.providerRequests === 0 && proof.turnAttempts === 0,
    "workbench-model-refusal-provider",
  );
  assertRefusedAttempt(proof, rows, assertStartRefusalJournal(rows, proof.correlation));
}

async function observeStartLookup(page, attemptId) {
  const response = await page.request.get(fixtureRunPath(attemptId));
  const body = await response.json();
  return {
    attemptId,
    status: response.status(),
    code: body.error?.code,
    runId: (body.snapshot ?? body).runId,
  };
}

async function sendHeldWorkbenchStart(page, held) {
  const request = held.state.request;
  const [response] = await Promise.all([
    page.waitForResponse((item) => item.request() === request),
    Promise.resolve().then(held.forward),
  ]);
  return response;
}

async function observeModelStartResponse(trial, original, response) {
  const { deactivate, frame, session, turn } = trial;
  const body = await response.json();
  const reply = {
    ...original,
    status: response.status(),
    code: body.error?.code,
    responseCorrelation: response.headers()[correlationHeader],
    errorCorrelation: body.error?.correlationId,
    runId: body.runId,
  };
  if (deactivate) {
    assertModelRefusalResponse(reply);
    await awaitWorkbenchRefusal(frame, turn);
  } else {
    check(reply.status === 200 && reply.runId, "workbench-refusal-control-admission");
    await expect.poll(() => turn.attempts).toBe(1);
  }
  return { ...reply, after: await admissionStatus(session.page, original) };
}

async function observeStartJournal(stateDir, prior, reply) {
  const where =
    reply.status === 409
      ? ({ op, correlationId }) =>
          op === startRefusalOperation && correlationId === reply.correlation
      : ({ op, runId }) => op === "coding-runtime.run.started" && runId === reply.runId;
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir).slice(prior);
      return (
        rows.some(where) &&
        (reply.status !== 409 ||
          requestAdmissionRows(rows, reply.correlation).some(({ phase }) => phase === "released"))
      );
    })
    .toBe(true);
  return rows;
}

async function observeWorkbenchModelStart(trial, held) {
  const { session, settings, turn, frame, deactivate } = trial;
  const { page, provider, stateDir } = session;
  let providerRequests = 0;
  const count = () => providerRequests++;
  const prior = logRows(stateDir).length;
  provider.server.on("request", count);
  try {
    const start = frame.getByRole("button", { name: "Start coding run", exact: true });
    await expect(start).toBeEnabled();
    await start.click();
    await expect.poll(() => Boolean(held.state.request)).toBe(true);
    const original = readOriginalStart(session, held.state.request, turn);
    const before = await admissionStatus(page, original);
    check(idleWithoutAdmission(before), "workbench-refusal-unexpected-before-start");
    if (deactivate) await deactivateBeforeWorkbenchAdmission(settings, provider.modelId);
    const response = await sendHeldWorkbenchStart(page, held);
    const reply = await observeModelStartResponse(trial, original, response);
    const rows = await observeStartJournal(stateDir, prior, reply);
    const attemptId = deactivate ? assertStartRefusalJournal(rows, reply.correlation) : reply.runId;
    const lookup = await observeStartLookup(page, attemptId);
    return {
      ...reply,
      before,
      providerRequests,
      turnAttempts: turn.attempts,
      rows,
      lookup,
    };
  } finally {
    provider.server.off("request", count);
  }
}

async function awaitWorkbenchRefusal(frame, turn) {
  await expect(frame).toHaveAttribute("data-state", "idle");
  await expect(frame.getByRole("textbox", { name: "Task instructions", exact: true })).toHaveValue(
    turn.task,
  );
  const hint = frame.getByTestId("coding-workbench-setup-hint");
  await expect(hint.getByText("Activate a model to get started", { exact: true })).toBeVisible();
  const announcement = frame.page().getByTestId("app-announcer-polite");
  await expect(announcement).toHaveAttribute("role", "status");
  await expect(announcement).toHaveAttribute("aria-live", "polite");
  const [title, body] = await hint.getByRole("paragraph").allTextContents();
  check(title && body, "workbench-refusal-hint-incomplete");
  await expect(announcement).toContainText(`${title}. ${body}`);
  await expect(frame.getByRole("button", { name: "Start coding run", exact: true })).toBeDisabled();
}

async function observeRefusalFromSettings(session, context, deactivate) {
  const { page, provider } = session;
  const settings = await openRefusalSettings(session, await context.newPage());
  await page.bringToFront();
  const turn = provider.turn(true);
  const frame = await openWorkbench(session, refusalRepository);
  await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
  const held = await holdOriginalWorkbenchStart(session);
  const proof = await withCaseCleanup(
    observeWorkbenchModelStart({ session, settings, turn, frame, deactivate }, held),
    held.close,
  );
  check(held.state.requests === 1, "workbench-refusal-replayed-start");
  if (!deactivate && proof.status === 200 && proof.runId !== undefined) {
    await workbenchAction(frame, fixtureRunPath(proof.runId, "/stop"), "Stop run");
    await assertNativeStop(session, frame, proof.runId, turn);
  }
  return proof;
}

async function exerciseWorkbenchModelStart(session, theme, deactivate) {
  const { browser, baseURL } = session;
  const context = await browserContext(browser, baseURL, { theme });
  return withCaseCleanup(observeRefusalFromSettings(session, context, deactivate), () =>
    context.close(),
  );
}

async function installedWorkbenchModelStart(options, deactivate) {
  const root = join(options.root, deactivate ? "deactivated" : "active-control");
  mkdirSync(root, { mode: 0o700 });
  const session = await openInstalledWorkbenchSession({ ...options, root }, [refusalRepository]);
  return withCaseCleanup(
    exerciseWorkbenchModelStart(session, options.theme, deactivate),
    session.close,
  );
}

export async function observeWorkbenchModelRefusal(options) {
  const proof = await installedWorkbenchModelStart(options, true);
  assertWorkbenchModelRefusal(proof, proof.rows);
  return proof;
}

export async function rejectAdmittedWorkbenchStart(options, refused) {
  const control = await installedWorkbenchModelStart(options, false);
  const started = control.rows.filter(
    ({ op, runId }) => op === "coding-runtime.run.started" && runId === control.runId,
  );
  check(isDeepStrictEqual(control.selection, refused.selection), "workbench-refusal-control-scope");
  check(
    control.status === 200 &&
      control.responseCorrelation === control.correlation &&
      /^run-\d+$/u.test(control.runId ?? "") &&
      control.after.runId === control.runId &&
      control.lookup.status === 200 &&
      control.lookup.runId === control.runId &&
      control.providerRequests >= 1 &&
      control.turnAttempts === 1,
    "workbench-refusal-control-admission",
  );
  expect(started).toHaveLength(1);
  await mustReject("workbench-model-refusal-response", () =>
    assertWorkbenchModelRefusal(control, control.rows),
  );
  return control;
}

export async function installedWorkbenchModelRefusal(options) {
  const refused = await observeWorkbenchModelRefusal(options);
  await rejectAdmittedWorkbenchStart(options, refused);
  return { status: "passed", negativeControl: "passed" };
}
